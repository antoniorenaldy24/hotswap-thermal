/**
 * RMA Lineage Lifecycle, Burn-In Verification, Archive Sealing & Lemon x2 Escalation Pack Service
 * (`02` §3.3.6 & §3.5, `03` §4.5, T-RMA-01..08, F-18/19).
 */
import type { CustodySealV1, EpochSealRef } from '../../contracts/custody';
import type { CoolingClass, RmaState } from '../../contracts/enums';
import { HotswapError } from '../../contracts/errors';
import { DEFAULT_BURN_IN_SOAK_HOURS, evaluateBurnIn, type BurnInHardwareEvent } from '../../core/burnIn';
import { parseCageFromLastCustodyRef } from '../../core/custody/shardRouter';
import { prepareArchiveSerialSeal, verifyCageChain } from '../../core/custodyCrypto';
import { parseDcgmDiagJson } from '../../core/dcgmParser';
import { buildEscalationPack, DEFAULT_RMA_REMEDY } from '../../core/escalationPack';
import { evaluateLemonLevel, LEMON_WINDOW_MS } from '../../core/hazardEngine';
import { compareAscii } from '../../core/ports';
import { deriveReplacementLineage, nextRmaState, type RmaEvent, type RmaTransitionEvidence } from '../../core/rmaMachine';
import { generateUlid, type PrngPort } from '../../core/ulid';
import type { CustodyRootSignerPort } from '../../db/append';
import type { DbClient } from '../../db/client';
import {
  getCageLedgerHead,
  getCustodySeal,
  insertCustodySeal,
  listAllCanonicalLegsForCage,
  listCanonicalLegsForSerial,
  listSigningKeys,
} from '../../db/custodyRepo';
import {
  getLotHealth,
  getSerialUnit,
  incrementSerialNtfCount,
} from '../../db/inventoryRepo';
import { executeCustodyMove } from '../../db/move';
import {
  casMarkRmaPendingTransition,
  casTransitionRmaCase,
  clearRmaPendingTransition,
  insertBurnInResult,
  insertEscalationPack,
  insertRmaCase,
  listLineageRmaCasesInWindow,
  upsertLineage,
  type RmaCaseRow,
} from '../../db/rmaRepo';
import { getSlotByPath } from '../../db/topoRepo';
import { createCryptoPrngPort, verifyEd25519 } from '../../platform/crypto';
import type { JiraRestPort } from '../../platform/jira/routes';
import { JiraRestClient } from '../../platform/jira/routes';
import type { KvsSignerPort } from '../../platform/kvs';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { emitUiHint } from '../shared/hintEmitter';

export interface RmaServiceDeps {
  db: DbClient;
  signer?: CustodyRootSignerPort & Partial<KvsSignerPort>;
  jiraForDelivery?: JiraRestPort;
  realtime?: RealtimePublisherPort;
  prng?: PrngPort;
  burnInSoakHours?: number;
  burnInAllowedSkips?: readonly string[];
  defaultRemedy?: string;
}

async function recomputeLineageLemon(
  db: DbClient,
  lineageId: string,
  rootSerialFallback: string,
  nowDb: number,
  demoBatchId: string | null,
): Promise<{ lemonLevel: 0 | 2 | 3; rmaCount365d: number }> {
  const cases = await listLineageRmaCasesInWindow(db, lineageId, 0, 200);
  const units = await db.queryLimited<{ serial: string; generation: number }>(
    'SELECT serial, generation FROM serial_unit WHERE lineage_id = ? ORDER BY generation ASC LIMIT ?',
    [lineageId],
    200,
  );
  const existing = await db.query<{ root_serial: string; lemon_level: number; escalation_pack_id: string | null }>(
    'SELECT root_serial, lemon_level, escalation_pack_id FROM lineage WHERE lineage_id = ? LIMIT 1',
    [lineageId],
  );
  const rootSerial = existing[0]?.root_serial ? String(existing[0].root_serial) : rootSerialFallback;
  const prevRaw = Number(existing[0]?.lemon_level ?? 0);
  const prevLemon: 0 | 2 | 3 = prevRaw >= 3 ? 3 : prevRaw >= 2 ? 2 : 0;
  const lemon = evaluateLemonLevel({
    lineageId,
    nowMs: nowDb,
    previousLemonLevel: prevLemon,
    cases: cases.map((c) => ({
      rmaId: String(c.rma_id),
      state: c.state,
      openedAtMs: Number(c.opened_at),
    })),
  });

  const maxGen = units.reduce((m, u) => Math.max(m, Number(u.generation)), 0);
  await upsertLineage(db, {
    lineage_id: lineageId,
    root_serial: rootSerial,
    generations: maxGen + 1,
    rma_count_365d: lemon.rmaCount365d,
    lemon_level: lemon.lemonLevel,
    escalation_pack_id: existing[0]?.escalation_pack_id ? String(existing[0].escalation_pack_id) : null,
    updated_at: nowDb,
    demo_batch_id: demoBatchId,
  });
  return { lemonLevel: lemon.lemonLevel, rmaCount365d: lemon.rmaCount365d };
}

/**
 * Records a `dcgmi diag -r 3 -j` burn-in evaluation (`03` §4.5, T-RMA-02/03).
 */
export async function recordBurnInResult(
  deps: RmaServiceDeps,
  params: {
    serial: string;
    rmaId?: string | null;
    diagJson: Record<string, unknown>;
    startedAtMs: number;
    finishedAtMs?: number;
    actorAaid: string;
    nowDbMs?: number;
  },
): Promise<{ resultId: string; verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE'; level: number; reasons: string[] }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const unit = await getSerialUnit(db, params.serial);
  if (!unit) throw new HotswapError('E_NOT_FOUND', `Serial ${params.serial} not found`);

  const parsedDiag = parseDcgmDiagJson(params.diagJson, nowDb);
  const soakHours = deps.burnInSoakHours ?? DEFAULT_BURN_IN_SOAK_HOURS;
  const hwRows = await db.queryLimited<{ signal_code: string; fault_axis: 'CARD_HW' | 'SLOT_HW'; observed_at: number }>(
    "SELECT signal_code, fault_axis, observed_at FROM fault_event WHERE serial = ? AND fault_axis IN ('CARD_HW', 'SLOT_HW') AND observed_at >= ? ORDER BY observed_at ASC LIMIT ?",
    [params.serial, params.startedAtMs],
    200,
  );
  const hwEvents: BurnInHardwareEvent[] = hwRows.map((r) => ({
    serial: params.serial,
    signalCode: String(r.signal_code),
    axis: r.fault_axis,
    observedAtMs: Number(r.observed_at),
  }));

  const evalRes = evaluateBurnIn({
    serial: params.serial,
    diag: parsedDiag,
    burnInStartedAtMs: params.startedAtMs,
    nowMs: params.finishedAtMs ?? nowDb,
    soakHours,
    allowedSkips: deps.burnInAllowedSkips,
    events: hwEvents,
  });

  const reasons = [
    ...evalRes.failedTests.map((t) => `Failed test: ${t}`),
    ...evalRes.unallowedSkips.map((t) => `Unallowed skip: ${t}`),
    ...evalRes.soakHardwareEvents.map((e) => `Soak hardware event: ${e}`),
  ];

  const resultId = generateUlid({ nowMs: () => nowDb }, prng);
  await insertBurnInResult(db, {
    result_id: resultId,
    serial: params.serial,
    rma_id: params.rmaId ?? null,
    source: 'DCGMI_DIAG',
    level: evalRes.diagLevel,
    verdict: evalRes.verdict,
    details_json: JSON.stringify({
      reasons,
      soakElapsed: evalRes.soakElapsed,
      tests: parsedDiag.tests,
    }),
    started_at: params.startedAtMs,
    finished_at: params.finishedAtMs ?? nowDb,
    recorded_by: params.actorAaid,
    demo_batch_id: unit.demo_batch_id,
  });

  await emitUiHint(db, deps.realtime, 'RMA_CHANGED', { serial: params.serial }, { nowDbMs: nowDb, prng });
  return { resultId, verdict: evalRes.verdict, level: evalRes.diagLevel, reasons };
}

/**
 * Transitions an RMA case through `rmaMachine.next` and executes all required custody side effects
 * (`02` §3.3.6, `03` §4.5, T-RMA-01..06).
 */
export async function transitionRmaCase(
  deps: RmaServiceDeps,
  params: {
    rmaId: string;
    event: RmaEvent;
    evidence?: RmaTransitionEvidence;
    replacementMeta?: {
      lotId: string;
      vbiosInt?: number;
      gpuUuid?: string | null;
      targetCageId?: string;
    };
    actorAaid: string;
    nowDbMs?: number;
  },
): Promise<{ rmaId: string; from: RmaState; to: RmaState; lemonLevel: 0 | 2 | 3 }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  const rows = await db.query<RmaCaseRow>(
    'SELECT rma_id, serial, lineage_id, state, trigger_event_id, fault_axis, oem_rma_ref, jira_issue_key, replacement_serial, opened_at, updated_at, closed_at, version, demo_batch_id FROM rma_case WHERE rma_id = ? LIMIT 1',
    [params.rmaId],
  );
  const rma = rows[0];
  if (!rma) throw new HotswapError('E_NOT_FOUND', `RMA case ${params.rmaId} not found`);

  const unit = await getSerialUnit(db, String(rma.serial));
  if (!unit) throw new HotswapError('E_NOT_FOUND', `Serial ${rma.serial} not found`);

  const evidence: RmaTransitionEvidence = { ...(params.evidence ?? {}) };

  // Auto-hydrate latest burn-in verdict/level & remap failure for OPEN_BENCH transitions
  if (params.event === 'BENCH_DIAG_PASS' || params.event === 'BENCH_DIAG_FAIL') {
    if (!evidence.burnInVerdict || evidence.diagLevel === undefined) {
      const biRows = await db.query<{ verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE'; level: number }>(
        'SELECT verdict, level FROM burn_in_result WHERE serial = ? ORDER BY finished_at DESC LIMIT 1',
        [rma.serial],
      );
      if (biRows[0]) {
        if (!evidence.burnInVerdict) evidence.burnInVerdict = biRows[0].verdict;
        if (evidence.diagLevel === undefined) evidence.diagLevel = Number(biRows[0].level);
      }
    }
    if (params.event === 'BENCH_DIAG_PASS' && evidence.hasRemapFailure === undefined) {
      const remapRows = await db.query<{ cnt: number | string }>(
        "SELECT COUNT(*) AS cnt FROM fault_event WHERE serial = ? AND signal_code IN ('XID:64', 'SMI:REMAP_FAILURE')",
        [rma.serial],
      );
      evidence.hasRemapFailure = Number(remapRows[0]?.cnt ?? 0) > 0;
    }
  }

  // Auto-hydrate flagged RMA events (XID 64/95 or SMI:REMAP_FAILURE) for OPEN_BENCH -> BENCH_FAIL
  if (params.event === 'BENCH_DIAG_FAIL' && evidence.hasFlaggedRmaEvent === undefined) {
    const flagged = await db.query<{ cnt: number | string }>(
      "SELECT COUNT(*) AS cnt FROM fault_event WHERE serial = ? AND signal_code IN ('XID:64', 'XID:95', 'SMI:REMAP_FAILURE')",
      [rma.serial],
    );
    evidence.hasFlaggedRmaEvent = Number(flagged[0]?.cnt ?? 0) > 0;
  }

  // Auto-hydrate soak elapsed & latest burn-in verdict for RESTOCK_REPLACEMENT and REPLACEMENT_DOA_FAIL
  if (params.event === 'RESTOCK_REPLACEMENT' || params.event === 'REPLACEMENT_DOA_FAIL') {
    const targetSn = rma.replacement_serial ? String(rma.replacement_serial) : String(rma.serial);
    if (params.event === 'RESTOCK_REPLACEMENT' && evidence.soakElapsed === undefined) {
      const repUnit = await getSerialUnit(db, targetSn);
      const soakMs = (deps.burnInSoakHours ?? DEFAULT_BURN_IN_SOAK_HOURS) * 3_600_000;
      if (repUnit) {
        evidence.soakElapsed =
          Number(repUnit.burn_in_started_at) > 0 && nowDb >= Number(repUnit.burn_in_started_at) + soakMs;
      }
    }
    if (!evidence.burnInVerdict) {
      const biRows = await db.query<{ verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' }>(
        'SELECT verdict FROM burn_in_result WHERE serial = ? ORDER BY finished_at DESC LIMIT 1',
        [targetSn],
      );
      evidence.burnInVerdict = biRows[0]?.verdict;
    }
  }

  const outcome = nextRmaState(rma.state, params.event, evidence);

  // ARM-6 Ledger-First RMA: Lock row with CAS `pending_target_state` BEFORE writing custody blocks!
  // If custody append succeeds and process crashes before final CAS, Detective reconciles from ledger.
  const hasCustodySideEffects = outcome.sideEffects.some(
    (fx) =>
      fx === 'SERIAL_TO_BURN_IN' ||
      fx === 'CUSTODY_RMA_OUT' ||
      fx === 'CUSTODY_RMA_RECEIVE_INHERIT_LINEAGE' ||
      fx === 'CUSTODY_RESTOCK' ||
      fx === 'OPEN_REPLACEMENT_RMA_CASE' ||
      fx === 'CUSTODY_ARCHIVE_SERIAL',
  );
  let activeVersion = Number(rma.version);
  if (hasCustodySideEffects) {
    const marked = await casMarkRmaPendingTransition(db, {
      rmaId: rma.rma_id,
      expectedVersion: activeVersion,
      expectedState: rma.state,
      pendingTargetState: outcome.to,
    });
    if (!marked) {
      throw new HotswapError(
        'E_CONFLICT_CAS',
        `Concurrent or pending RMA transition already active on ${rma.rma_id}`,
      );
    }
    activeVersion += 1;
  }

  const cageFromLoc = (): string => {
    const m = /^(?:bench|burnin|cage):([^:]+)/.exec(String(unit.location_ref));
    return m?.[1] ?? parseCageFromLastCustodyRef(unit.last_custody_ref) ?? 'SPC-Z';
  };

  let custodyCommitted = false;
  try {
  for (const fx of outcome.sideEffects) {
    switch (fx) {
      case 'SERIAL_TO_BURN_IN': {
        const cage = cageFromLoc();
        await executeCustodyMove(db, {
          intentId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'BURN_IN_START',
          channel: 'UI',
          actorAaid: params.actorAaid,
          issueKey: rma.jira_issue_key,
          items: [
            {
              serial: String(unit.serial),
              expectedVersion: Number(unit.version),
              fromState: 'QUARANTINED',
              toState: 'BURN_IN',
              fromLoc: `bench:${cage}`,
              toLoc: `burnin:${cage}`,
              eventType: 'BURN_IN_START',
            },
          ],
          routingContext: { homeCageOfSlot: () => undefined },
          signer: deps.signer,
          nowDbMs: nowDb,
          demoBatchId: rma.demo_batch_id,
        });
        await db.execute('UPDATE serial_unit SET burn_in_started_at = ?, updated_at = ? WHERE serial = ?', [
          nowDb,
          nowDb,
          unit.serial,
        ]);
        custodyCommitted = true;
        break;
      }

      case 'INCREMENT_NTF_COUNT':
        await incrementSerialNtfCount(db, String(unit.serial));
        break;

      case 'CUSTODY_RMA_OUT': {
        const cage = cageFromLoc();
        await executeCustodyMove(db, {
          intentId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'RMA_OUT',
          channel: 'UI',
          actorAaid: params.actorAaid,
          issueKey: rma.jira_issue_key,
          items: [
            {
              serial: String(unit.serial),
              expectedVersion: Number(unit.version),
              fromState: 'QUARANTINED',
              toState: 'RMA_SHIPPED',
              fromLoc: `bench:${cage}`,
              toLoc: `oem:${rma.rma_id}`,
              eventType: 'RMA_OUT',
            },
          ],
          routingContext: { homeCageOfSlot: () => undefined },
          signer: deps.signer,
          nowDbMs: nowDb,
          demoBatchId: rma.demo_batch_id,
        });
        custodyCommitted = true;
        break;
      }

      case 'CUSTODY_RMA_RECEIVE_INHERIT_LINEAGE': {
        const repSerial = evidence.replacementSerial!;
        const inherited = deriveReplacementLineage({
          originalLineageId: String(unit.lineage_id),
          originalGeneration: Number(unit.generation),
          replacementSerial: repSerial,
          replacementLotId: params.replacementMeta?.lotId ?? String(unit.lot_id),
        });
        const targetCage = params.replacementMeta?.targetCageId ?? cageFromLoc();
        await executeCustodyMove(db, {
          intentId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'RMA_RECEIVE',
          channel: 'UI',
          actorAaid: params.actorAaid,
          issueKey: rma.jira_issue_key,
          items: [
            {
              serial: repSerial,
              expectedVersion: 0,
              fromState: null,
              toState: 'BURN_IN',
              fromLoc: 'external:genesis',
              toLoc: `burnin:${targetCage}`,
              eventType: 'RMA_RECEIVE',
              genesis: {
                gpuUuid: params.replacementMeta?.gpuUuid ?? null,
                skuClass: String(unit.sku_class),
                lotId: inherited.lotId,
                vbiosInt: params.replacementMeta?.vbiosInt ?? Number(unit.vbios_int),
                coolingClass: unit.cooling_class as CoolingClass,
                compatBits: Number(unit.compat_bits),
                lineageId: inherited.lineageId,
                generation: inherited.generation,
              },
            },
          ],
          routingContext: { homeCageOfSlot: () => undefined },
          signer: deps.signer,
          nowDbMs: nowDb,
          demoBatchId: rma.demo_batch_id,
        });
        await db.execute('UPDATE serial_unit SET burn_in_started_at = ?, updated_at = ? WHERE serial = ?', [
          nowDb,
          nowDb,
          repSerial,
        ]);
        custodyCommitted = true;
        break;
      }

      case 'CUSTODY_RESTOCK': {
        const repSerial = rma.replacement_serial ? String(rma.replacement_serial) : String(unit.serial);
        const repUnit = await getSerialUnit(db, repSerial);
        if (!repUnit) throw new HotswapError('E_NOT_FOUND', `Replacement serial ${repSerial} not found`);
        const burnCage = repUnit.location_ref.startsWith('burnin:') ? repUnit.location_ref.slice(7) : cageFromLoc();
        await executeCustodyMove(db, {
          intentId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'RESTOCK',
          channel: 'UI',
          actorAaid: params.actorAaid,
          issueKey: rma.jira_issue_key,
          items: [
            {
              serial: repSerial,
              expectedVersion: Number(repUnit.version),
              fromState: 'BURN_IN',
              toState: 'SPARE_AVAIL',
              fromLoc: `burnin:${burnCage}`,
              toLoc: `cage:${burnCage}`,
              eventType: 'RESTOCK',
            },
          ],
          routingContext: { homeCageOfSlot: () => undefined },
          signer: deps.signer,
          nowDbMs: nowDb,
          demoBatchId: rma.demo_batch_id,
        });
        custodyCommitted = true;
        break;
      }

      case 'OPEN_REPLACEMENT_RMA_CASE': {
        const repSerial = rma.replacement_serial ? String(rma.replacement_serial) : null;
        if (repSerial) {
          const repUnit = await getSerialUnit(db, repSerial);
          if (repUnit && repUnit.state === 'BURN_IN') {
            const burnCage = repUnit.location_ref.startsWith('burnin:') ? repUnit.location_ref.slice(7) : cageFromLoc();
            await executeCustodyMove(db, {
              intentId: generateUlid({ nowMs: () => nowDb }, prng),
              kind: 'BURN_IN_FAIL',
              channel: 'UI',
              actorAaid: params.actorAaid,
              issueKey: rma.jira_issue_key,
              items: [
                {
                  serial: repSerial,
                  expectedVersion: Number(repUnit.version),
                  fromState: 'BURN_IN',
                  toState: 'QUARANTINED',
                  fromLoc: `burnin:${burnCage}`,
                  toLoc: `bench:${burnCage}`,
                  eventType: 'BURN_IN_FAIL',
                },
              ],
              routingContext: { homeCageOfSlot: () => undefined },
              signer: deps.signer,
              nowDbMs: nowDb,
              demoBatchId: rma.demo_batch_id,
            });
          }
          await insertRmaCase(db, {
            rma_id: generateUlid({ nowMs: () => nowDb }, prng),
            serial: repSerial,
            lineage_id: String(rma.lineage_id),
            state: 'OPEN_BENCH',
            trigger_event_id: rma.trigger_event_id,
            fault_axis: 'CARD_HW',
            oem_rma_ref: null,
            jira_issue_key: rma.jira_issue_key,
            replacement_serial: null,
            opened_at: nowDb,
            updated_at: nowDb,
            closed_at: 0,
            demo_batch_id: rma.demo_batch_id,
          });
        }
        break;
      }

      case 'CUSTODY_ARCHIVE_SERIAL': {
        const prevShard = parseCageFromLastCustodyRef(unit.last_custody_ref) ?? cageFromLoc();
        const moveRes = await executeCustodyMove(db, {
          intentId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'ARCHIVE',
          channel: 'UI',
          actorAaid: params.actorAaid,
          issueKey: rma.jira_issue_key,
          items: [
            {
              serial: String(unit.serial),
              expectedVersion: Number(unit.version),
              fromState: unit.state,
              toState: 'RETIRED_ARCHIVE',
              fromLoc: String(unit.location_ref),
              toLoc: 'external:archive',
              eventType: 'ARCHIVE',
            },
          ],
          routingContext: {
            homeCageOfSlot: () => undefined,
            lastCustodyRefOfSerial: (s) => (s === String(unit.serial) ? unit.last_custody_ref : undefined),
          },
          signer: deps.signer,
          nowDbMs: nowDb,
          demoBatchId: rma.demo_batch_id,
        });

        // Create ARCHIVE_SERIAL seal capturing epoch_refs for every pruned shard (`02` §3.5 C2-P2)
        const prunedHeads = await db.queryLimited<{ cage_id: string; pruned_through_seq: number; pruned_seal_id: string }>(
          'SELECT cage_id, pruned_through_seq, pruned_seal_id FROM cage_ledger_head WHERE pruned_through_seq > 0 AND pruned_seal_id IS NOT NULL ORDER BY cage_id ASC LIMIT ?',
          [],
          200,
        );
        const epochRefs: EpochSealRef[] = prunedHeads.map((h) => ({
          cageId: String(h.cage_id),
          prunedThroughSeq: Number(h.pruned_through_seq),
          sealId: String(h.pruned_seal_id),
        }));
        const serialLegs = await listCanonicalLegsForSerial(db, String(unit.serial), 5000);
        const prepared = prepareArchiveSerialSeal({
          serial: String(unit.serial),
          retainedLegs: serialLegs,
          lineageSummary: { serial: unit.serial, lineageId: unit.lineage_id, generation: unit.generation },
          epochRefs,
        });
        const signed = deps.signer?.signCustodySealPayload
          ? await deps.signer.signCustodySealPayload(prepared.signPayload)
          : null;
        if (signed) {
          const seal: CustodySealV1 = {
            sealId: generateUlid({ nowMs: () => nowDb }, prng),
            cageId: prevShard,
            kind: 'ARCHIVE_SERIAL',
            serial: String(unit.serial),
            fromSeq: moveRes.seq,
            toSeq: moveRes.seq,
            legCount: prepared.legCount,
            merkleRoot: prepared.merkleRoot,
            toHeadHash: null,
            toHeadIntentId: null,
            epochRefs: prepared.sortedEpochRefs,
            sigB64: signed.signatureB64,
            sigKeyId: signed.keyId,
            sealedAt: nowDb,
            exportedAt: 0,
            exportSha256: null,
          };
          await insertCustodySeal(db, seal, rma.demo_batch_id);
        }
        custodyCommitted = true;
        break;
      }

      default:
        break;
    }
  }
  } catch (err) {
    if (hasCustodySideEffects && !custodyCommitted) {
      await clearRmaPendingTransition(db, rma.rma_id, activeVersion).catch(() => undefined);
    }
    throw err;
  }

  const isClosing = outcome.to.startsWith('CLOSED_');
  const updated = await casTransitionRmaCase(db, {
    rmaId: rma.rma_id,
    expectedVersion: activeVersion,
    expectedState: rma.state,
    nextState: outcome.to,
    oemRmaRef: evidence.oemRmaRef,
    replacementSerial: evidence.replacementSerial,
    closedAt: isClosing ? nowDb : undefined,
  });
  if (!updated) throw new HotswapError('E_CONFLICT_CAS', `Concurrent RMA transition on ${rma.rma_id}`);

  const { lemonLevel } = await recomputeLineageLemon(db, String(rma.lineage_id), String(rma.serial), nowDb, rma.demo_batch_id);
  await emitUiHint(db, deps.realtime, 'RMA_CHANGED', { serial: String(rma.serial) }, { nowDbMs: nowDb, prng });
  return { rmaId: rma.rma_id, from: rma.state, to: outcome.to, lemonLevel };
}

/**
 * Generates, persists, and delivers a deterministic Lemon x2/x3 vendor escalation pack (`03` §4.5, F-19, S0-G11).
 * Includes `prunedHistory` EPOCH seal references whenever any touched shard has `pruned_through_seq > 0` (C2-P6).
 */
export async function generateLemonEscalationPack(
  deps: RmaServiceDeps,
  params: {
    lineageId: string;
    actorAaid: string;
    jiraIssueKey?: string | null;
    nowDbMs?: number;
  },
): Promise<{
  packId: string;
  sha256: string;
  lemonLevel: 2 | 3;
  markdown: string;
  bundleJson: string;
  prunedHistoryCount: number;
  jiraCommentPosted: boolean;
  jiraAttachmentUploaded: boolean;
}> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  const lineageRows = await db.query<{ root_serial: string; lemon_level: number; demo_batch_id: string | null }>(
    'SELECT root_serial, lemon_level, demo_batch_id FROM lineage WHERE lineage_id = ? LIMIT 1',
    [params.lineageId],
  );
  const lineage = lineageRows[0];
  if (!lineage) throw new HotswapError('E_NOT_FOUND', `Lineage ${params.lineageId} not found`);

  const cases = await listLineageRmaCasesInWindow(db, params.lineageId, 0, 200);
  const prevLvlRaw = Number(lineage.lemon_level ?? 0);
  const prevLvl: 0 | 2 | 3 = prevLvlRaw >= 3 ? 3 : prevLvlRaw >= 2 ? 2 : 0;
  const lemonEval = evaluateLemonLevel({
    lineageId: params.lineageId,
    nowMs: nowDb,
    previousLemonLevel: prevLvl,
    cases: cases.map((c) => ({ rmaId: String(c.rma_id), state: c.state, openedAtMs: Number(c.opened_at) })),
  });
  const effectiveLemon: 2 | 3 =
    lemonEval.lemonLevel >= 3 ? 3 : lemonEval.lemonLevel === 2 || Number(lineage.lemon_level) >= 2 ? 2 : 2;
  if (lemonEval.lemonLevel < 2 && Number(lineage.lemon_level) < 2) {
    throw new HotswapError(
      'E_ILLEGAL_TRANSITION',
      `Lineage ${params.lineageId} is below Lemon x2 threshold (365d RMA count = ${lemonEval.rmaCount365d})`,
      { windowMs: LEMON_WINDOW_MS },
    );
  }

  const units = await db.queryLimited<{
    serial: string;
    sku_class: string;
    lot_id: string;
    generation: number;
    first_install_at: number;
    location_ref: string;
    last_custody_ref: string | null;
  }>(
    'SELECT serial, sku_class, lot_id, generation, first_install_at, location_ref, last_custody_ref FROM serial_unit WHERE lineage_id = ? ORDER BY generation ASC, serial ASC LIMIT ?',
    [params.lineageId],
    100,
  );
  const rmaBySerial = new Map(cases.map((c) => [String(c.serial), c]));

  const allLegs = [];
  const allFaults = [];
  const allBurnIns = [];
  const touchedCages = new Set<string>();
  const lotKeys = new Set<string>();
  const prunedHistoryMap = new Map<string, EpochSealRef>();

  for (const u of units) {
    const sn = String(u.serial);
    lotKeys.add(`${u.sku_class}|${u.lot_id}`);

    // Include cage refs even if 100% of this serial's legs were pruned (`03` §4.5, M5)
    const lastCage = parseCageFromLastCustodyRef(u.last_custody_ref);
    if (lastCage) touchedCages.add(lastCage);
    const loc = String(u.location_ref);
    if (loc.startsWith('slot:')) {
      const slot = await getSlotByPath(db, loc.slice(5));
      if (slot) touchedCages.add(String(slot.home_cage_id));
    } else {
      const locMatch = /^(?:cage|bench|burnin|unknown):([^:]+)|^resv:([^:]+):/.exec(loc);
      const locCage = locMatch?.[1] ?? locMatch?.[2];
      if (locCage) touchedCages.add(locCage);
    }

    // Collect ARCHIVE_SERIAL seal epoch_refs if this generation was archived (`02` §3.5)
    const archiveSeals = await db.queryLimited<{ epoch_refs_json: string | null }>(
      "SELECT epoch_refs_json FROM custody_seal WHERE kind = 'ARCHIVE_SERIAL' AND serial = ? LIMIT ?",
      [sn],
      20,
    );
    for (const asRow of archiveSeals) {
      if (!asRow.epoch_refs_json) continue;
      try {
        const refs = JSON.parse(String(asRow.epoch_refs_json)) as EpochSealRef[];
        if (Array.isArray(refs)) {
          for (const ref of refs) {
            if (ref && typeof ref.cageId === 'string' && typeof ref.sealId === 'string') {
              touchedCages.add(ref.cageId);
              prunedHistoryMap.set(`${ref.cageId}|${ref.sealId}`, ref);
            }
          }
        }
      } catch {
        // ignore malformed epoch_refs_json
      }
    }

    const legs = await listCanonicalLegsForSerial(db, sn, 500);
    for (const l of legs) {
      allLegs.push(l);
      touchedCages.add(l.cageId);
    }
    const fRows = await db.queryLimited<{
      event_id: string;
      serial: string | null;
      slot_path: string;
      signal_code: string;
      observed_at: number;
      raw_excerpt: string | null;
    }>(
      'SELECT event_id, serial, slot_path, signal_code, observed_at, raw_excerpt FROM fault_event WHERE serial = ? ORDER BY observed_at ASC LIMIT ?',
      [sn],
      200,
    );
    for (const f of fRows) {
      allFaults.push({
        eventId: String(f.event_id),
        serial: f.serial ? String(f.serial) : null,
        slotPath: String(f.slot_path),
        signalCode: String(f.signal_code),
        observedAtMs: Number(f.observed_at),
        rawExcerpt: String(f.raw_excerpt ?? ''),
      });
    }
    const biRows = await db.queryLimited<{
      result_id: string;
      serial: string;
      level: number;
      verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
      started_at: number;
      finished_at: number;
      details_json: string;
    }>(
      'SELECT result_id, serial, level, verdict, started_at, finished_at, details_json FROM burn_in_result WHERE serial = ? ORDER BY finished_at ASC LIMIT ?',
      [sn],
      100,
    );
    for (const b of biRows) {
      allBurnIns.push({
        resultId: String(b.result_id),
        serial: String(b.serial),
        level: Number(b.level),
        verdict: b.verdict,
        startedAtMs: Number(b.started_at),
        finishedAtMs: Number(b.finished_at),
        summary: String(b.details_json).slice(0, 200),
      });
    }
  }

  // Real cryptographic verification per touched cage (`INV-09`, B12)
  const signingKeys = await listSigningKeys(db, 'CUSTODY');
  const pubKeyMap = new Map(signingKeys.map((k) => [String(k.key_id), String(k.public_key_b64)]));

  const chainRoots = [];
  for (const cageId of [...touchedCages].sort(compareAscii)) {
    const head = await getCageLedgerHead(db, cageId);
    if (!head) continue;

    // Composite (seq, leg) keyset-paged load of all canonical legs for this cage
    const { legs: cageLegs } = await listAllCanonicalLegsForCage(db, cageId, head.pruned_through_seq, head.seq);

    const anchorSeal = head.pruned_seal_id ? await getCustodySeal(db, head.pruned_seal_id) : null;
    const verifyRes = verifyCageChain({
      head: {
        cageId: head.cage_id,
        seq: head.seq,
        headHash: head.head_hash,
        headIntentId: head.head_intent_id,
        prunedThroughSeq: head.pruned_through_seq,
        prunedAnchorHash: head.pruned_anchor_hash,
        prunedSealId: head.pruned_seal_id,
        signedRootB64: head.signed_root_b64,
        sigKeyId: head.sig_key_id,
      },
      legs: cageLegs,
      prunedSeal: anchorSeal,
      publicKeysById: pubKeyMap,
      verifyPort: { ed25519Verify: verifyEd25519 },
    });

    const honestSigStatus: 'VALID' | 'UNSIGNED' | 'INVALID' = !verifyRes.ok
      ? 'INVALID'
      : verifyRes.rootSignatureStatus === 'VALID'
        ? 'VALID'
        : verifyRes.rootSignatureStatus === 'INVALID'
          ? 'INVALID'
          : 'UNSIGNED';

    chainRoots.push({
      cageId,
      seq: head.seq,
      headHash: head.head_hash,
      verified: verifyRes.ok,
      rootSignatureStatus: honestSigStatus,
    });
    if (head.pruned_through_seq > 0 && head.pruned_seal_id) {
      const ref: EpochSealRef = {
        cageId,
        prunedThroughSeq: head.pruned_through_seq,
        sealId: head.pruned_seal_id,
      };
      prunedHistoryMap.set(`${ref.cageId}|${ref.sealId}`, ref);
    }
  }
  const prunedHistory: EpochSealRef[] = [...prunedHistoryMap.values()].sort(
    (a, b) => compareAscii(a.cageId, b.cageId) || a.prunedThroughSeq - b.prunedThroughSeq,
  );

  const lots = [];
  for (const lk of [...lotKeys].sort(compareAscii)) {
    const [skuClass, lotId] = lk.split('|') as [string, string];
    const row = await getLotHealth(db, skuClass, lotId);
    if (row) {
      lots.push({
        skuClass,
        lotId,
        kFail: Number(row.k_fail),
        nEff: Number(row.n_eff),
        pMeanPpm: Number(row.p_mean_ppm),
        pLoPpm: Number(row.p_lo_ppm),
        pHiPpm: Number(row.p_hi_ppm),
        status: row.status,
      });
    }
  }

  const pack = buildEscalationPack({
    lineageId: params.lineageId,
    rootSerial: String(lineage.root_serial),
    lemonLevel: effectiveLemon,
    generatedAtMs: nowDb,
    generations: units.map((u) => {
      const rma = rmaBySerial.get(String(u.serial));
      return {
        generation: Number(u.generation),
        serial: String(u.serial),
        skuClass: String(u.sku_class),
        lotId: String(u.lot_id),
        installedAtMs: Number(u.first_install_at) > 0 ? Number(u.first_install_at) : null,
        pulledAtMs: rma ? Number(rma.opened_at) : null,
        ...(rma ? { rmaId: String(rma.rma_id), rmaState: rma.state, oemRmaRef: rma.oem_rma_ref } : {}),
      };
    }),
    faults: allFaults,
    burnInResults: allBurnIns,
    custodyLegs: allLegs,
    chainRoots,
    ...(prunedHistory.length > 0 ? { prunedHistory } : {}),
    lots,
    remedy: deps.defaultRemedy ?? DEFAULT_RMA_REMEDY,
  });

  const packId = generateUlid({ nowMs: () => nowDb }, prng);
  await insertEscalationPack(db, {
    pack_id: packId,
    lineage_id: params.lineageId,
    lemon_level: effectiveLemon,
    sha256: pack.sha256,
    markdown: pack.markdown,
    bundle_json: pack.bundleJson,
    cover_letter: null,
    cover_source: 'TEMPLATE',
    created_at: nowDb,
    created_by: params.actorAaid,
    demo_batch_id: lineage.demo_batch_id,
  });
  await db.execute('UPDATE lineage SET escalation_pack_id = ?, updated_at = ? WHERE lineage_id = ?', [
    packId,
    nowDb,
    params.lineageId,
  ]);

  let jiraCommentPosted = false;
  let jiraAttachmentUploaded = false;
  const targetIssue = params.jiraIssueKey ?? cases.find((c) => c.jira_issue_key)?.jira_issue_key ?? null;
  if (targetIssue && deps.jiraForDelivery) {
    const jira = new JiraRestClient(deps.jiraForDelivery, { maxCalls: 6 });
    const commentRes = await jira
      .addComment(
        String(targetIssue),
        `HOTSWAP Lemon ×${effectiveLemon} Escalation Pack (${packId}) — SHA-256: ${pack.sha256}\n\n${pack.markdown.slice(0, 4000)}`,
      )
      .catch(() => ({ ok: false }));
    jiraCommentPosted = commentRes.ok;

    const attRes = await jira
      .uploadAttachment(
        String(targetIssue),
        `hotswap-lemon-${params.lineageId}-${pack.sha256.slice(0, 12)}.json`,
        pack.bundleJson,
      )
      .catch(() => ({ ok: false }));
    jiraAttachmentUploaded = attRes.ok;
  }

  return {
    packId,
    sha256: pack.sha256,
    lemonLevel: effectiveLemon,
    markdown: pack.markdown,
    bundleJson: pack.bundleJson,
    prunedHistoryCount: pack.prunedHistoryCount,
    jiraCommentPosted,
    jiraAttachmentUploaded,
  };
}
