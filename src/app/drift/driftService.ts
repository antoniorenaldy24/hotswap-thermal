/**
 * 3-Way Drift Reconciliation & Human-Approved `RECONCILE` Service (`03` §4.6, T-DRIFT-01..10, F-20).
 */
import type { CoolingClass, DriftVerdict, NetboxTargetKind } from '../../contracts/enums';
import { HotswapError } from '../../contracts/errors';
import {
  buildUnrecordedSwapProposal,
  extractNodePathFromSlotPath,
  reconcileDriftStream,
  type DriftFindingRecord,
} from '../../core/driftReconciler';
import { compileNetboxPatch } from '../../core/netboxPatch';
import { generateUlid, type PrngPort } from '../../core/ulid';
import type { CustodyRootSignerPort } from '../../db/append';
import { insertNetboxDeltaWithSupersession } from '../../db/bridgeRepo';
import type { DbClient } from '../../db/client';
import { getCageLedgerHead } from '../../db/custodyRepo';
import {
  checkpointDriftRun,
  insertDriftFindingsBatch,
  insertDriftRun,
  listSnapshotRowsKeyset,
  type DriftFindingDbRow,
} from '../../db/driftRepo';
import type { SqlJobGovernor } from '../../db/governor';
import { getSerialUnit } from '../../db/inventoryRepo';
import { executeCustodyMove, type MoveExecutionItem } from '../../db/move';
import { insertAuditLog } from '../../db/securityRepo';
import {
  casUpdateSlotState,
  getSlotByPath,
  listSlotsKeyset,
  listSpareCages,
} from '../../db/topoRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { enqueueCoalescedFromMcp, type McpQueuePushLike } from '../jobs/enqueueFromMcp';
import { emitUiHint } from '../shared/hintEmitter';

export const DRIFT_KEYSET_PAGE_SIZE = 2000;

export interface DriftServiceDeps {
  db: DbClient;
  signer?: CustodyRootSignerPort;
  realtime?: RealtimePublisherPort;
  mcpQueue?: McpQueuePushLike;
  prng?: PrngPort;
  netboxTargetKind?: NetboxTargetKind;
}

export interface DriftRunResult {
  runId: string;
  status: 'DONE' | 'PAUSED_BUDGET';
  cursorPath: string | null;
  counts: Record<DriftVerdict, number>;
  deltasQueued: number;
}

function emptyCounts(): Record<DriftVerdict, number> {
  return {
    IN_FLIGHT: 0,
    CONVERGED: 0,
    NETBOX_STALE: 0,
    UNRECORDED_SWAP: 0,
    WALKDOWN_REQ: 0,
    CONFLICT_3WAY: 0,
    CONVERGED_UNOBSERVED: 0,
    UNVERIFIED_DIVERGENCE: 0,
  };
}

/**
 * Runs a keyset-paged O(n) 3-way sorted-merge drift reconciliation (`03` §4.6).
 * Generates `drift_finding` rows and compiles idempotent `DRIFT` NetBox patches (`D|<runId>|<slotPath>`)
 * with monotone `order_key` supersession & coalesced `PUBLISH_PROPERTIES` enqueue.
 */
export async function runDriftReconciliation(
  deps: DriftServiceDeps,
  params: {
    runId?: string;
    netboxSnapshotId: string;
    telemetrySnapshotId?: string | null;
    actorAaid: string;
    resumeCursorPath?: string | null;
    governor?: SqlJobGovernor;
    demoBatchId?: string | null;
    nowDbMs?: number;
  },
): Promise<DriftRunResult> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const targetKind: NetboxTargetKind = deps.netboxTargetKind ?? 'MODULE';

  const runId = params.runId ?? generateUlid({ nowMs: () => nowDb }, prng);

  // Load telemetry coverage set (node paths or hostnames mapped via host_alias)
  const coveredNodes = new Set<string>();
  if (params.telemetrySnapshotId) {
    const snapRows = await db.query<{ coverage_json: string | null }>(
      'SELECT coverage_json FROM snapshot WHERE snapshot_id = ? LIMIT 1',
      [params.telemetrySnapshotId],
    );
    const covJson = snapRows[0]?.coverage_json;
    if (covJson) {
      try {
        const parsed = JSON.parse(String(covJson));
        if (Array.isArray(parsed)) {
          const aliases = await db.queryLimited<{ hostname: string; node_path: string }>(
            'SELECT hostname, node_path FROM host_alias LIMIT ?',
            [],
            5000,
          );
          const hostToNode = new Map(aliases.map((a) => [String(a.hostname).toLowerCase(), String(a.node_path)]));
          for (const item of parsed) {
            const s = String(item);
            coveredNodes.add(s);
            const mapped = hostToNode.get(s.toLowerCase());
            if (mapped) coveredNodes.add(mapped);
          }
        }
      } catch {
        // ignore malformed coverage json
      }
    }
  }

  const cages = await listSpareCages(db, 200);
  const cageBridgeIssue = new Map<string, string | null>(
    cages.map((c) => [String(c.cage_id), c.bridge_issue_key ? String(c.bridge_issue_key) : null]),
  );
  const cageSeqMap = new Map<string, number>();
  for (const c of cages) {
    const head = await getCageLedgerHead(db, String(c.cage_id));
    cageSeqMap.set(String(c.cage_id), head?.seq ?? 0);
  }

  const counts = emptyCounts();
  if (!params.resumeCursorPath) {
    await insertDriftRun(db, {
      run_id: runId,
      netbox_snapshot_id: params.netboxSnapshotId,
      telemetry_snapshot_id: params.telemetrySnapshotId ?? null,
      status: 'RUNNING',
      cursor_path: null,
      counts_json: JSON.stringify(counts),
      started_at: nowDb,
      finished_at: 0,
      created_by: params.actorAaid,
      demo_batch_id: params.demoBatchId ?? null,
    });
  } else {
    // Hydrate prior pages' persisted verdict counts on resume so PAUSED_BUDGET -> resume preserves full totals (B14)
    const prevRunRows = await db.query<{ counts_json: string }>(
      'SELECT counts_json FROM drift_run WHERE run_id = ? LIMIT 1',
      [runId],
    );
    if (prevRunRows[0]?.counts_json) {
      try {
        const parsed = JSON.parse(String(prevRunRows[0].counts_json)) as Partial<Record<DriftVerdict, number>>;
        for (const k of Object.keys(counts) as DriftVerdict[]) {
          if (typeof parsed[k] === 'number' && Number.isFinite(parsed[k])) {
            counts[k] = parsed[k]!;
          }
        }
      } catch {
        // ignore malformed persisted counts_json
      }
    }
  }

  let cursor: string | null = params.resumeCursorPath ?? null;
  let deltasQueued = 0;
  const touchedBridgeIssues = new Set<string>();
  let paused = false;

  for (;;) {
    if (params.governor?.checkPause().shouldPause) {
      paused = true;
      break;
    }

    const [lPage, nPage, tPage] = await Promise.all([
      listSlotsKeyset(db, cursor, DRIFT_KEYSET_PAGE_SIZE),
      listSnapshotRowsKeyset(db, params.netboxSnapshotId, cursor, DRIFT_KEYSET_PAGE_SIZE),
      params.telemetrySnapshotId
        ? listSnapshotRowsKeyset(db, params.telemetrySnapshotId, cursor, DRIFT_KEYSET_PAGE_SIZE)
        : Promise.resolve([]),
    ]);

    if (lPage.length === 0 && nPage.length === 0 && tPage.length === 0) {
      break;
    }

    // Bound this merge window cleanly at the minimum last key among full pages so cross-page alignment is exact!
    const fullPageEnds: string[] = [];
    if (lPage.length === DRIFT_KEYSET_PAGE_SIZE) fullPageEnds.push(String(lPage[lPage.length - 1]!.slot_path));
    if (nPage.length === DRIFT_KEYSET_PAGE_SIZE) fullPageEnds.push(String(nPage[nPage.length - 1]!.slot_path));
    if (tPage.length === DRIFT_KEYSET_PAGE_SIZE) fullPageEnds.push(String(tPage[tPage.length - 1]!.slot_path));

    let windowMax: string | null = null;
    for (const endKey of fullPageEnds) {
      if (windowMax === null || endKey < windowMax) windowMax = endKey;
    }

    const trim = <T extends { slot_path: string }>(arr: T[]): T[] =>
      windowMax === null ? arr : arr.filter((r) => String(r.slot_path) <= windowMax!);

    const lTrim = trim(lPage);
    const nTrim = trim(nPage);
    const tTrim = trim(tPage);

    const slotMetaMap = new Map(lTrim.map((s) => [String(s.slot_path), s]));

    const findingsBatch: DriftFindingDbRow[] = [];
    let lastProcessedPath: string | null = cursor;

    const merged: DriftFindingRecord[] = Array.from(
      reconcileDriftStream({
        ledger: lTrim.map((s) => ({
          slotPath: String(s.slot_path),
          installedSn: s.installed_sn ? String(s.installed_sn) : null,
          slotState: s.slot_state,
        })),
        netbox: nTrim.map((r) => ({
          slotPath: String(r.slot_path),
          serial: r.serial ? String(r.serial) : null,
          extId: r.ext_id !== null ? Number(r.ext_id) : null,
          extSelector: r.ext_selector ? String(r.ext_selector) : null,
        })),
        telemetry: tTrim.map((r) => ({
          slotPath: String(r.slot_path),
          serial: r.serial ? String(r.serial) : null,
        })),
        telemetryCoveredHosts: coveredNodes,
      }),
    );

    for (const rec of merged) {
      lastProcessedPath = rec.slotPath;
      counts[rec.verdict] = (counts[rec.verdict] ?? 0) + 1;

      if (rec.verdict === 'CONVERGED' || rec.verdict === 'CONVERGED_UNOBSERVED' || rec.verdict === 'IN_FLIGHT') {
        continue;
      }

      let deltaId: string | null = null;
      if (rec.verdict === 'NETBOX_STALE') {
        const slotMeta = slotMetaMap.get(rec.slotPath);
        const homeCage = slotMeta ? String(slotMeta.home_cage_id) : 'SPC-Z';
        const custodySeq = cageSeqMap.get(homeCage) ?? 0;
        const bridgeIssue = cageBridgeIssue.get(homeCage) ?? null;

        deltaId = generateUlid({ nowMs: () => nowDb }, prng);
        const nodePath = slotMeta ? String(slotMeta.node_path) : extractNodePathFromSlotPath(rec.slotPath);
        const gpuIdx = slotMeta ? Number(slotMeta.gpu_index) : 1;
        let selector: { device: string; module_bay?: string; inventory_item?: string } =
          targetKind === 'MODULE'
            ? { device: nodePath.toLowerCase().replace(/\./g, '-'), module_bay: `GPU${gpuIdx}` }
            : { device: nodePath.toLowerCase().replace(/\./g, '-'), inventory_item: `GPU${gpuIdx}` };

        if (rec.netboxExtSelector) {
          try {
            const parsedSel = JSON.parse(rec.netboxExtSelector);
            if (parsedSel && typeof parsedSel === 'object' && typeof parsedSel.device === 'string') {
              selector = parsedSel;
            }
          } catch {
            // keep default selector
          }
        }

        const compiled = compileNetboxPatch({
          deltaId,
          cageId: homeCage,
          custodySeq,
          slotPath: rec.slotPath,
          origin: 'DRIFT',
          driftRunId: runId,
          targetKind,
          netboxObjectId: rec.netboxExtId,
          selector,
          preconditionSerial: rec.netboxSn,
          newSerial: rec.ledgerSn,
          hotswapRef: bridgeIssue ?? runId,
        });

        await insertNetboxDeltaWithSupersession(db, {
          delta_id: deltaId,
          cage_id: homeCage,
          custody_seq: custodySeq,
          slot_path: rec.slotPath,
          origin: 'DRIFT',
          dedupe_key: compiled.dedupeKey,
          order_key: compiled.orderKey,
          wave_id: null,
          jira_issue_key: bridgeIssue,
          target_kind: targetKind,
          netbox_object_id: rec.netboxExtId,
          selector_json: JSON.stringify(selector),
          precondition_serial: rec.netboxSn,
          precondition_alt_serial: null,
          new_serial: rec.ledgerSn,
          patch_json: JSON.stringify(compiled.patch),
          created_at: nowDb,
          demo_batch_id: params.demoBatchId ?? null,
        });
        deltasQueued++;
        if (bridgeIssue) touchedBridgeIssues.add(bridgeIssue);
      }

      findingsBatch.push({
        finding_id: generateUlid({ nowMs: () => nowDb }, prng),
        run_id: runId,
        slot_path: rec.slotPath,
        ledger_sn: rec.ledgerSn,
        netbox_sn: rec.netboxSn,
        telemetry_sn: rec.telemetrySn,
        t_covered: rec.tCovered ? 1 : 0,
        verdict: rec.verdict,
        resolution: 'OPEN',
        delta_id: deltaId,
        created_at: nowDb,
        demo_batch_id: params.demoBatchId ?? null,
      });
    }

    if (findingsBatch.length > 0) {
      await insertDriftFindingsBatch(db, findingsBatch);
    }

    cursor = windowMax ?? lastProcessedPath;
    await checkpointDriftRun(db, {
      runId,
      cursorPath: cursor,
      countsJson: JSON.stringify(counts),
      status: 'RUNNING',
    });

    if (windowMax === null) {
      break;
    }
  }

  for (const issueKey of touchedBridgeIssues) {
    await enqueueCoalescedFromMcp(
      db,
      'PUBLISH_PROPERTIES',
      { issueKey },
      {
        coalesceKey: `bridge:${issueKey}`,
        createdBy: params.actorAaid,
        delayInSeconds: 2,
        demoBatchId: params.demoBatchId ?? null,
        nowDbMs: nowDb,
        prng,
        queue: deps.mcpQueue,
      },
    );
  }

  const finalStatus = paused ? 'PAUSED_BUDGET' : 'DONE';
  await checkpointDriftRun(db, {
    runId,
    cursorPath: cursor,
    countsJson: JSON.stringify(counts),
    status: finalStatus,
    finishedAt: paused ? 0 : nowDb,
  });

  await emitUiHint(db, deps.realtime, 'DRIFT_RUN_PROGRESS', { jobId: runId }, { nowDbMs: nowDb, prng });
  return { runId, status: finalStatus, cursorPath: cursor, counts, deltasQueued };
}

/**
 * Human-approved NetBox -> Ledger `RECONCILE` move for `UNRECORDED_SWAP` findings (`03` §4.6, T-DRIFT-05).
 * NEVER runs automatically; requires `EDIT_ISSUES`.
 */
export async function approveUnrecordedSwapReconcile(
  deps: DriftServiceDeps,
  params: {
    findingId: string;
    actorAaid: string;
    hasEditIssues: boolean;
    clientRequestId: string;
    nowDbMs?: number;
  },
): Promise<{
  findingId: string;
  slotPath: string;
  custody: { cageId: string; seq: number; headHash: string };
}> {
  if (!params.hasEditIssues) {
    throw new HotswapError('E_AUTHZ_FORBIDDEN', 'RECONCILE approval requires EDIT_ISSUES');
  }
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  const fRows = await db.query<DriftFindingDbRow>(
    'SELECT finding_id, run_id, slot_path, ledger_sn, netbox_sn, telemetry_sn, t_covered, verdict, resolution, delta_id, created_at, demo_batch_id FROM drift_finding WHERE finding_id = ? LIMIT 1',
    [params.findingId],
  );
  const finding = fRows[0];
  if (!finding) throw new HotswapError('E_NOT_FOUND', `Drift finding ${params.findingId} not found`);
  if (finding.verdict !== 'UNRECORDED_SWAP') {
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Cannot RECONCILE finding with verdict ${finding.verdict}`);
  }
  if (finding.resolution !== 'OPEN') {
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Finding ${params.findingId} is already ${finding.resolution}`);
  }

  const slot = await getSlotByPath(db, String(finding.slot_path));
  if (!slot) throw new HotswapError('E_NOT_FOUND', `Slot ${finding.slot_path} not found`);
  const homeCage = String(slot.home_cage_id);

  const fromSerial = finding.ledger_sn ? String(finding.ledger_sn) : null;
  const toSerial = finding.netbox_sn ? String(finding.netbox_sn) : null;
  const toUnit = toSerial ? await getSerialUnit(db, toSerial) : null;
  const fromUnit = fromSerial ? await getSerialUnit(db, fromSerial) : null;

  const proposal = buildUnrecordedSwapProposal({
    finding: {
      slotPath: slot.slot_path,
      ledgerSn: fromSerial,
      netboxSn: toSerial,
      telemetrySn: finding.telemetry_sn ? String(finding.telemetry_sn) : toSerial,
      tCovered: Boolean(finding.t_covered),
      slotState: slot.slot_state,
      verdict: 'UNRECORDED_SWAP',
      netboxExtId: null,
      netboxExtSelector: null,
    },
    homeCageId: homeCage,
    observedSerialCurrentLoc: toUnit ? String(toUnit.location_ref) : null,
  });
  if (!proposal) {
    throw new HotswapError('E_ILLEGAL_TRANSITION', 'Unable to build RECONCILE proposal for finding');
  }

  const moveItems: MoveExecutionItem[] = [];
  for (const m of proposal.moves) {
    if (m.serial === fromSerial && fromUnit) {
      moveItems.push({
        serial: fromSerial,
        expectedVersion: Number(fromUnit.version),
        fromState: fromUnit.state,
        toState: 'QUARANTINED',
        fromLoc: String(fromUnit.location_ref),
        toLoc: `unknown:${homeCage}`,
        eventType: 'RECONCILE',
      });
    } else if (m.serial === toSerial) {
      if (toUnit) {
        moveItems.push({
          serial: toSerial,
          expectedVersion: Number(toUnit.version),
          fromState: toUnit.state,
          toState: 'INSTALLED',
          fromLoc: String(toUnit.location_ref),
          toLoc: `slot:${slot.slot_path}`,
          eventType: 'RECONCILE',
        });
      } else {
        moveItems.push({
          serial: toSerial,
          expectedVersion: 0,
          fromState: null,
          toState: 'INSTALLED',
          fromLoc: 'external:genesis',
          toLoc: `slot:${slot.slot_path}`,
          eventType: 'RECONCILE',
          genesis: {
            gpuUuid: null,
            skuClass: String(slot.required_sku),
            lotId: 'LOT-RECONCILED',
            vbiosInt: Number(slot.min_vbios_int),
            coolingClass: slot.cooling_class as CoolingClass,
            compatBits: Number(slot.compat_bits),
            lineageId: generateUlid({ nowMs: () => nowDb }, prng),
            generation: 0,
          },
        });
      }
    }
  }

  if (moveItems.length === 0) {
    throw new HotswapError('E_ILLEGAL_TRANSITION', 'Reconcile proposal has no executable custody moves');
  }

  const moveRes = await executeCustodyMove(db, {
    intentId: generateUlid({ nowMs: () => nowDb }, prng),
    kind: 'RECONCILE',
    channel: 'UI',
    actorAaid: params.actorAaid,
    clientRequestId: params.clientRequestId,
    items: moveItems,
    routingContext: { homeCageOfSlot: (p) => (p === slot.slot_path ? homeCage : undefined) },
    signer: deps.signer,
    nowDbMs: nowDb,
    demoBatchId: finding.demo_batch_id,
    onProjections: async () => {
      await casUpdateSlotState(db, {
        slotPath: slot.slot_path,
        expectedVersion: Number(slot.version),
        nextSlotState: toSerial ? 'HEALTHY' : 'EMPTY',
        installedSn: toSerial,
        nowDbMs: nowDb,
      });
      await db.execute("UPDATE drift_finding SET resolution = 'RECONCILED' WHERE finding_id = ?", [
        params.findingId,
      ]);
      await insertAuditLog(db, {
        auditId: generateUlid({ nowMs: () => nowDb }, prng),
        actorAaid: params.actorAaid,
        action: 'DRIFT_RECONCILE_APPROVED',
        subject: slot.slot_path,
        detailsJson: JSON.stringify({ findingId: params.findingId, fromSerial, toSerial }),
      });
    },
  });

  await emitUiHint(
    db,
    deps.realtime,
    'SLOT_STATE_CHANGED',
    { slotPaths: [slot.slot_path] },
    { nowDbMs: nowDb, prng },
  );

  return {
    findingId: params.findingId,
    slotPath: slot.slot_path,
    custody: { cageId: moveRes.cageId, seq: moveRes.seq, headHash: moveRes.headHash },
  };
}
