/**
 * Portal Remote-Hands Cut-Sheet, Scan Execution (Class M1 <= 24 SQL Statements), Power-On Window,
 * DOA Outbox & Repeat-DOA Bay Quarantine, Atomic Same-Cage & Held Cross-Cage Substitutions
 * (`02` §3.3.4/§3.3.5, `04` §5.11, `05` §6.9, T-PORTAL-01..12, T-PERF-09..10).
 *
 * CRITICAL STATEMENT BUDGET (Class M1 <= 24 statements):
 * - Single `NOW(3)` threaded everywhere (`nowDbMs`).
 * - Single JOIN query reading wave + latest assignment + slot + chassis.
 * - Single batched `serial_unit` `IN (...)` query.
 * - `executeCustodyMove` (10 stmts) + `onProjections` (`topo_slot`, `swap_assignment`, `netbox_delta`,
 *   coalesced `PUBLISH_PROPERTIES`, `tryTransitionWaveToVerified`, 1 `ui_event`).
 */
import type {
  AckState,
  CustodyChannel,
  NetboxTargetKind,
  ScanState,
  SpareCapMode,
  VerifyEvidence,
} from '../../contracts/enums';
import { HotswapError } from '../../contracts/errors';
import type { ScanOutcomeV1, ScanSubmissionV1 } from '../../contracts/resolvers';
import { DEFAULT_IDLE_RATE_CENTS_GPU_HR } from '../../core/impactModel';
import { compileNetboxPatch } from '../../core/netboxPatch';
import { compareAscii } from '../../core/ports';
import { normalizeSerial } from '../../core/smiParser';
import { evaluateUnexpectedSubstitution } from '../../core/stateMachines';
import { generateUlid, type PrngPort } from '../../core/ulid';
import { isIntentCommitted, type CustodyRootSignerPort } from '../../db/append';
import { insertNetboxDeltaWithSupersession, type PriorLiveDeltaHint } from '../../db/bridgeRepo';
import { buildInPlaceholders, type DbClient } from '../../db/client';
import { insertDriftFindingsBatch } from '../../db/driftRepo';
import { insertFaultEventIgnore } from '../../db/faultRepo';
import type { SerialUnitRow } from '../../db/inventoryRepo';
import { executeCustodyMove, type MoveExecutionItem, type StoredMoveIntentPayload } from '../../db/move';
import { insertRmaCase } from '../../db/rmaRepo';
import {
  computeIdempotencyHash,
  getIdempotencyRecord,
  insertAuditLog,
  putIdempotencyRecord,
} from '../../db/securityRepo';
import { casUpdateSlotState } from '../../db/topoRepo';
import {
  fenceWaveActive,
  insertSwapAssignment,
  tryTransitionWaveToVerified,
} from '../../db/waveRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { enqueueCoalescedFromMcp, type McpQueuePushLike } from '../jobs/enqueueFromMcp';
import { solveAndStoreRetryPlanLean } from '../planning/wavePlanService';
import { emitUiHint } from '../shared/hintEmitter';
import { computeFaultDedupeHash } from '../../core/logParser';

export interface PortalCutSheetDeps {
  db: DbClient;
  signer?: CustodyRootSignerPort;
  realtime?: RealtimePublisherPort;
  mcpQueue?: McpQueuePushLike;
  prng?: PrngPort;
  netboxTargetKind?: NetboxTargetKind;
  /** Optional override for fault injection testing (`T-PORTAL-08`). */
  crashAfterStep?: 'M1' | 'M2' | 'A4' | 'A5' | 'M4';
}

interface JoinedScanContextRow extends Record<string, unknown> {
  wave_id: string;
  wave_status: string;
  wave_version: number;
  jira_issue_key: string | null;
  demo_batch_id: string | null;
  attempt: number;
  assign_kind: string;
  pulled_serial_expected: string | null;
  pulled_serial_scanned: string | null;
  assigned_serial: string | null;
  installed_serial_scanned: string | null;
  substitution_of: string | null;
  source_cage_id: string | null;
  scan_state: ScanState;
  exception_code: string | null;
  pull_intent_id: string | null;
  custody_intent_id: string | null;
  verify_evidence: VerifyEvidence | null;
  assign_version: number;
  home_cage_id: string;
  node_path: string;
  gpu_index: number;
  required_sku: string;
  cooling_class: 'AIR' | 'LIQUID_CDU';
  compat_bits: number;
  min_vbios_int: number;
  slot_state: string;
  bay_state: string;
  slot_version: number;
  installed_sn: string | null;
  live_expedite_count: number | string;
  prior_nd_order_key: string | null;
  prior_nd_ack_state: AckState | null;
  prior_nd_new_serial: string | null;
  prior_nd_alt_serial: string | null;
}

interface SerialUnitWithLotRow extends SerialUnitRow {
  lot_status: string | null;
}

function extractPrefetchedPriorLive(row: {
  prior_nd_order_key: string | null;
  prior_nd_ack_state: AckState | null;
  prior_nd_new_serial: string | null;
  prior_nd_alt_serial: string | null;
}): PriorLiveDeltaHint[] {
  if (!row.prior_nd_order_key || !row.prior_nd_ack_state) return [];
  return [
    {
      order_key: String(row.prior_nd_order_key),
      ack_state: row.prior_nd_ack_state,
      new_serial: row.prior_nd_new_serial ? String(row.prior_nd_new_serial) : null,
      precondition_alt_serial: row.prior_nd_alt_serial ? String(row.prior_nd_alt_serial) : null,
    },
  ];
}

function moveIntentTargetsSlot(itemsJson: string, slotPath: string): boolean {
  const slotLoc = `slot:${slotPath}`;
  try {
    const payload = JSON.parse(itemsJson) as StoredMoveIntentPayload;
    return Array.isArray(payload.items) && payload.items.some((it) => it.fromLoc === slotLoc || it.toLoc === slotLoc);
  } catch {
    return false;
  }
}

async function tryReplayPortalScan(
  db: DbClient,
  params: {
    waveId: string;
    actorAaid: string;
    submission: ScanSubmissionV1;
    nowDb: number;
  },
  ctx: JoinedScanContextRow,
): Promise<ScanOutcomeV1 | null> {
  const reqId = params.submission.clientRequestId;
  if (!reqId) return null;

  // 1. Check completed custody move_intent scoped strictly to (client_request_id, wave_id, slotPath)
  const miRows = await db.query<{ intent_id: string; cage_id: string; items_json: string; status: string }>(
    'SELECT intent_id, cage_id, items_json, status FROM move_intent WHERE client_request_id = ? AND wave_id = ? LIMIT 1',
    [reqId, params.waveId],
  );
  const mi = miRows[0];
  if (
    mi &&
    (mi.status === 'DONE' || mi.status === 'ROLLED_FORWARD') &&
    moveIntentTargetsSlot(String(mi.items_json), params.submission.slotPath)
  ) {
    const commitInfo = await isIntentCommitted(db, String(mi.cage_id), String(mi.intent_id));
    const seq = commitInfo.seq ?? 0;
    let headHash = '';
    if (seq > 0) {
      const legRows = await db.query<{ entry_hash: string }>(
        'SELECT entry_hash FROM custody_leg WHERE cage_id = ? AND seq = ? AND intent_id = ? ORDER BY leg DESC LIMIT 1',
        [mi.cage_id, seq, mi.intent_id],
      );
      headHash = String(legRows[0]?.entry_hash ?? '');
    }
    const isPullOnlyReplay =
      Boolean(ctx.pull_intent_id && String(ctx.pull_intent_id) === String(mi.intent_id)) &&
      String(ctx.custody_intent_id ?? '') !== String(mi.intent_id);
    const outcome: ScanOutcomeV1['outcome'] = isPullOnlyReplay
      ? 'PULLED'
      : params.submission.powerOn === 'OK' &&
          (ctx.scan_state === 'VERIFIED' || ctx.verify_evidence === 'PORTAL_POWER_ON_OK')
        ? 'VERIFIED'
        : 'INSTALLED_PENDING_POWER_ON';
    return {
      outcome,
      custody: { cageId: String(mi.cage_id), seq, headHash },
    };
  }

  // 2. Check HELD_FOR_NOC idempotency record scoped strictly to (waveId, slotPath, actorAaid, reqId)
  const heldHash = computeIdempotencyHash(
    `portal-scan-held:${params.waveId}:${params.submission.slotPath}`,
    params.actorAaid,
    reqId,
  );
  const heldJson = await getIdempotencyRecord(db, heldHash, params.nowDb);
  if (heldJson) {
    return JSON.parse(heldJson) as ScanOutcomeV1;
  }

  return null;
}

function buildSelectorForSlot(nodePath: string, gpuIndex: number, kind: NetboxTargetKind) {
  const device = nodePath.toLowerCase().replace(/\./g, '-');
  const label = `GPU${gpuIndex}`;
  return kind === 'MODULE' ? { device, module_bay: label } : { device, inventory_item: label };
}

/**
 * Loads ONLY request-scoped wave cut-sheet data for the portal customer (`05` §6.9 privacy rule).
 * Zero fleet-wide data ever crosses TB-3.
 */
export async function getPortalCutSheet(
  db: DbClient,
  waveId: string,
): Promise<{
  waveId: string;
  jiraIssueKey: string | null;
  status: string;
  certSha256: string;
  verifiedCount: number;
  totalCount: number;
  assignments: Array<{
    slotPath: string;
    attempt: number;
    assignKind: string;
    scanState: ScanState;
    chassisType: string;
    coolingClass: string;
    homeCageId: string;
    sourceCageId: string | null;
    etaMin: number;
    pulledExpectedSuffix: string | null;
    assignedSuffix: string | null;
    installedScanned: string | null;
    exceptionCode: string | null;
  }>;
}> {
  const rows = await db.queryLimited<{
    wave_id: string;
    wave_status: string;
    jira_issue_key: string | null;
    cert_sha256: string | null;
    slot_path: string;
    attempt: number;
    assign_kind: string;
    scan_state: ScanState;
    chassis_type: string;
    cooling_class: string;
    home_cage_id: string;
    source_cage_id: string | null;
    eta_min: number;
    pulled_serial_expected: string | null;
    assigned_serial: string | null;
    installed_serial_scanned: string | null;
    exception_code: string | null;
  }>(
    'SELECT w.wave_id, w.status AS wave_status, w.jira_issue_key, w.cert_sha256, a.slot_path, a.attempt, a.assign_kind, a.scan_state, s.chassis_type, s.cooling_class, s.home_cage_id, a.source_cage_id, a.eta_min, a.pulled_serial_expected, a.assigned_serial, a.installed_serial_scanned, a.exception_code FROM swap_wave w JOIN swap_assignment a ON a.wave_id = w.wave_id JOIN topo_slot s ON s.slot_path = a.slot_path WHERE w.wave_id = ? AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = w.wave_id AND b.slot_path = a.slot_path) ORDER BY a.slot_path ASC LIMIT ?',
    [waveId],
    200,
  );
  if (rows.length === 0) {
    throw new HotswapError('E_NOT_FOUND', `Cut-sheet wave ${waveId} not found`);
  }

  const head = rows[0]!;
  let verifiedCount = 0;
  const assignments = rows.map((r) => {
    if (r.scan_state === 'VERIFIED') verifiedCount++;
    const pulled = r.pulled_serial_expected ? String(r.pulled_serial_expected) : null;
    const assigned = r.assigned_serial ? String(r.assigned_serial) : null;
    return {
      slotPath: String(r.slot_path),
      attempt: Number(r.attempt),
      assignKind: String(r.assign_kind),
      scanState: r.scan_state,
      chassisType: String(r.chassis_type),
      coolingClass: String(r.cooling_class),
      homeCageId: String(r.home_cage_id),
      sourceCageId: r.source_cage_id ? String(r.source_cage_id) : null,
      etaMin: Number(r.eta_min),
      pulledExpectedSuffix: pulled ? pulled.slice(-5) : null,
      assignedSuffix: assigned ? assigned.slice(-5) : null,
      installedScanned: r.installed_serial_scanned ? String(r.installed_serial_scanned) : null,
      exceptionCode: r.exception_code ? String(r.exception_code) : null,
    };
  });

  return {
    waveId: String(head.wave_id),
    jiraIssueKey: head.jira_issue_key ? String(head.jira_issue_key) : null,
    status: String(head.wave_status),
    certSha256: head.cert_sha256 ? String(head.cert_sha256) : '0'.repeat(64),
    verifiedCount,
    totalCount: assignments.length,
    assignments,
  };
}

/**
 * Helper to record a synthetic `drift_finding(UNRECORDED_SWAP)` on scan mismatches or illegal substitutions.
 */
async function recordScanDriftFinding(
  db: DbClient,
  params: {
    slotPath: string;
    ledgerSn: string | null;
    observedSn: string | null;
    nowDb: number;
    demoBatchId: string | null;
    prng: PrngPort;
  },
): Promise<void> {
  const runId = generateUlid({ nowMs: () => params.nowDb }, params.prng);
  await insertDriftFindingsBatch(db, [
    {
      finding_id: generateUlid({ nowMs: () => params.nowDb }, params.prng),
      run_id: runId,
      slot_path: params.slotPath,
      ledger_sn: params.ledgerSn,
      netbox_sn: params.observedSn,
      telemetry_sn: params.observedSn,
      t_covered: 1,
      verdict: 'UNRECORDED_SWAP',
      resolution: 'OPEN',
      delta_id: null,
      created_at: params.nowDb,
      demo_batch_id: params.demoBatchId,
    },
  ]);
}

/**
 * Executes a portal or NOC-simulated scan submission (`02` §3.3.5 rows 3–6 & B1, `04` §5.11, T-PORTAL-01..11, T-PERF-09..10).
 * Engineered strictly for Class M1 (`<= 24` SQL statements total on the full pull+install+powerOn:OK+VERIFIED path).
 */
export async function submitPortalScan(
  deps: PortalCutSheetDeps,
  params: {
    waveId: string;
    submission: ScanSubmissionV1;
    actorAaid: string;
    channel: Extract<CustodyChannel, 'PORTAL' | 'NOC_SIMULATED'>;
    nowDbMs?: number;
  },
): Promise<ScanOutcomeV1> {
  const { db } = deps;
  const prng = deps.prng ?? createCryptoPrngPort();
  const targetKind: NetboxTargetKind = deps.netboxTargetKind ?? 'MODULE';

  const pulledNorm = params.submission.pulledSerial ? normalizeSerial(params.submission.pulledSerial) : undefined;
  const installedNorm = params.submission.installedSerial ? normalizeSerial(params.submission.installedSerial) : undefined;
  if (params.submission.pulledSerial && !pulledNorm) {
    throw new HotswapError('E_VALIDATION', 'Invalid pulledSerial format');
  }
  if (params.submission.installedSerial && !installedNorm) {
    throw new HotswapError('E_VALIDATION', 'Invalid installedSerial format');
  }

  // Statement 1: Single shared DB timestamp
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());

  // Statement 2: Single JOIN fetching wave + latest assignment + slot + live expedite count + latest live netbox_delta
  const ctxRows = await db.query<JoinedScanContextRow>(
    "SELECT w.wave_id, w.status AS wave_status, w.version AS wave_version, w.jira_issue_key, w.demo_batch_id, a.attempt, a.assign_kind, a.pulled_serial_expected, a.pulled_serial_scanned, a.assigned_serial, a.installed_serial_scanned, a.substitution_of, a.source_cage_id, a.scan_state, a.exception_code, a.pull_intent_id, a.custody_intent_id, a.verify_evidence, a.version AS assign_version, s.home_cage_id, s.node_path, s.gpu_index, s.required_sku, s.cooling_class, s.compat_bits, s.min_vbios_int, s.slot_state, s.bay_state, s.version AS slot_version, s.installed_sn, (SELECT COUNT(*) FROM swap_assignment ex WHERE ex.wave_id = w.wave_id AND ex.scan_state = 'EXPEDITE_PENDING') AS live_expedite_count, (SELECT nd.order_key FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_order_key, (SELECT nd.ack_state FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_ack_state, (SELECT nd.new_serial FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_new_serial, (SELECT nd.precondition_alt_serial FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_alt_serial FROM swap_wave w JOIN swap_assignment a ON a.wave_id = w.wave_id JOIN topo_slot s ON s.slot_path = a.slot_path WHERE w.wave_id = ? AND a.slot_path = ? ORDER BY a.attempt DESC LIMIT 1",
    [params.waveId, params.submission.slotPath],
  );
  const ctx = ctxRows[0];
  if (!ctx) {
    throw new HotswapError('E_NOT_FOUND', `No assignment found for wave ${params.waveId} slot ${params.submission.slotPath}`);
  }
  if (ctx.wave_status !== 'ACTIVE') {
    const replay = await tryReplayPortalScan(
      db,
      { waveId: params.waveId, actorAaid: params.actorAaid, submission: params.submission, nowDb },
      ctx,
    );
    if (replay) return replay;
    throw new HotswapError('E_WAVE_NOT_ACTIVE', `Wave ${params.waveId} is ${ctx.wave_status}, not ACTIVE`);
  }

  const slotPath = params.submission.slotPath;
  const homeCage = String(ctx.home_cage_id);
  const sourceCage = ctx.source_cage_id ? String(ctx.source_cage_id) : null;
  const expectedPull = ctx.pulled_serial_expected ? String(ctx.pulled_serial_expected) : null;
  const assignedSerial = ctx.assigned_serial ? String(ctx.assigned_serial) : null;

  // Validate transition eligibility — check clientRequestId replay BEFORE rejecting retries! (B5)
  const isPullOnly = Boolean(pulledNorm && !installedNorm);
  const isInstallOnly = Boolean(!pulledNorm && installedNorm);
  const isCombined = Boolean(pulledNorm && installedNorm);

  if (isPullOnly && ctx.scan_state !== 'RESERVED') {
    const replay = await tryReplayPortalScan(
      db,
      { waveId: params.waveId, actorAaid: params.actorAaid, submission: params.submission, nowDb },
      ctx,
    );
    if (replay) return replay;
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Pull-only scan requires RESERVED, found ${ctx.scan_state}`);
  }
  if (isCombined && ctx.scan_state !== 'RESERVED') {
    const replay = await tryReplayPortalScan(
      db,
      { waveId: params.waveId, actorAaid: params.actorAaid, submission: params.submission, nowDb },
      ctx,
    );
    if (replay) return replay;
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Combined scan requires RESERVED, found ${ctx.scan_state}`);
  }
  if (isInstallOnly) {
    if (ctx.scan_state === 'RESERVED' && expectedPull !== null) {
      // T-PORTAL-03: install-only from RESERVED accepted IFF pulled_serial_expected IS NULL
      throw new HotswapError(
        'E_ILLEGAL_TRANSITION',
        `Install-only scan from RESERVED rejected because slot ${slotPath} expects pulled serial ${expectedPull}`,
      );
    }
    if (ctx.scan_state !== 'PULLED_SCANNED' && ctx.scan_state !== 'RESERVED') {
      const replay = await tryReplayPortalScan(
      db,
      { waveId: params.waveId, actorAaid: params.actorAaid, submission: params.submission, nowDb },
      ctx,
    );
      if (replay) return replay;
      throw new HotswapError('E_ILLEGAL_TRANSITION', `Install scan requires RESERVED or PULLED_SCANNED, found ${ctx.scan_state}`);
    }
  }

  // Pull mismatch check (`02` §3.3.5 row 8, T-PORTAL-07)
  if (pulledNorm && expectedPull !== null && pulledNorm !== expectedPull) {
    const updMis = await db.execute(
      "UPDATE swap_assignment SET scan_state = 'EXCEPTION', exception_code = 'PULLED_MISMATCH', pulled_serial_scanned = ?, scanned_by = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = ? AND version = ?",
      [pulledNorm, params.actorAaid, params.waveId, slotPath, ctx.attempt, ctx.scan_state, ctx.assign_version],
    );
    if (updMis.affectedRows !== 1) {
      throw new HotswapError('E_CONFLICT_CAS', `Concurrent state change on ${slotPath}`);
    }
    await recordScanDriftFinding(db, {
      slotPath,
      ledgerSn: expectedPull,
      observedSn: pulledNorm,
      nowDb,
      demoBatchId: ctx.demo_batch_id,
      prng,
    });
    throw new HotswapError(
      'E_SCAN_PULLED_MISMATCH',
      `Pulled serial ${pulledNorm} does not match expected ${expectedPull}; EXCEPTION opened`,
      { expected: expectedPull, scanned: pulledNorm },
    );
  }
  if (pulledNorm && expectedPull === null) {
    throw new HotswapError(
      'E_SCAN_PULLED_MISMATCH',
      `Slot ${slotPath} has no expected pulled serial, but ${pulledNorm} was scanned`,
    );
  }

  // Statement 3: Single batched serial_unit LEFT JOIN lot_health lookup (eliminates extra lot_health query on substitution, B7)
  const serialsToFetch = Array.from(
    new Set([pulledNorm, installedNorm, assignedSerial].filter((s): s is string => Boolean(s))),
  ).sort(compareAscii);

  const unitRows =
    serialsToFetch.length > 0
      ? await db.queryLimited<SerialUnitWithLotRow>(
          `SELECT su.serial, su.gpu_uuid, su.sku_class, su.lot_id, su.vbios_int, su.cooling_class, su.compat_bits, su.location_ref, su.state, su.lineage_id, su.generation, su.ntf_count, su.card_suspect, su.first_install_at, su.burn_in_started_at, su.pending_intent, su.last_custody_ref, su.assets_object_id, su.version, su.updated_at, su.demo_batch_id, lh.status AS lot_status FROM serial_unit su LEFT JOIN lot_health lh ON lh.sku_class = su.sku_class AND lh.lot_id = su.lot_id WHERE su.serial IN ${buildInPlaceholders(serialsToFetch.length)} LIMIT ?`,
          serialsToFetch,
          serialsToFetch.length,
        )
      : [];
  const unitMap = new Map(unitRows.map((u) => [String(u.serial), u]));

  const moveItems: MoveExecutionItem[] = [];
  let substitutionOf: string | null = null;
  let substitutionAuditDetails: Record<string, unknown> | null = null;

  // Add pull leg pair if pulling in this call
  if (pulledNorm) {
    const pUnit = unitMap.get(pulledNorm);
    if (!pUnit) {
      throw new HotswapError('E_NOT_FOUND', `Expected pulled serial ${pulledNorm} missing from inventory`);
    }
    moveItems.push({
      serial: pulledNorm,
      expectedVersion: Number(pUnit.version),
      fromState: 'INSTALLED',
      toState: 'PULLED',
      fromLoc: `slot:${slotPath}`,
      toLoc: `bench:${homeCage}`,
      eventType: 'SWAP_PULL',
    });
  }

  // Add install leg pair (+ substitution legs if installedNorm !== assignedSerial)
  if (installedNorm) {
    if (!assignedSerial || !sourceCage) {
      throw new HotswapError('E_ILLEGAL_TRANSITION', `Assignment for ${slotPath} has no reserved spare to install`);
    }
    if (installedNorm === assignedSerial) {
      const aUnit = unitMap.get(assignedSerial);
      if (!aUnit) {
        throw new HotswapError('E_NOT_FOUND', `Assigned serial ${assignedSerial} missing from inventory`);
      }
      moveItems.push({
        serial: assignedSerial,
        expectedVersion: Number(aUnit.version),
        fromState: 'RESERVED',
        toState: 'INSTALLED',
        fromLoc: `resv:${sourceCage}:${params.waveId}`,
        toLoc: `slot:${slotPath}`,
        eventType: 'SWAP_INSTALL',
      });
    } else {
      // Unexpected-serial substitution matrix (`02` §3.3.5 B1, T-PORTAL-08/09/10)
      const actualUnit = unitMap.get(installedNorm) ?? null;
      const lotQuarantined = actualUnit?.lot_status === 'QUARANTINED';
      const decision = evaluateUnexpectedSubstitution(
        actualUnit
          ? {
              serial: String(actualUnit.serial),
              state: actualUnit.state,
              locationRef: String(actualUnit.location_ref),
              skuClass: String(actualUnit.sku_class),
              coolingClass: actualUnit.cooling_class,
              compatBits: Number(actualUnit.compat_bits),
              vbiosInt: Number(actualUnit.vbios_int),
              lotQuarantined,
              ntfCount: Number(actualUnit.ntf_count),
              pendingIntent: actualUnit.pending_intent ? String(actualUnit.pending_intent) : null,
            }
          : null,
        {
          requiredSku: String(ctx.required_sku),
          coolingClass: ctx.cooling_class,
          compatBits: Number(ctx.compat_bits),
          minVbiosInt: Number(ctx.min_vbios_int),
          sourceCageId: sourceCage,
        },
      );

      if (decision.decision === 'REJECT') {
        const updRej = await db.execute(
          "UPDATE swap_assignment SET scan_state = 'EXCEPTION', exception_code = 'SUBSTITUTION_REJECTED', installed_serial_scanned = ?, scanned_by = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = ? AND version = ?",
          [installedNorm, params.actorAaid, params.waveId, slotPath, ctx.attempt, ctx.scan_state, ctx.assign_version],
        );
        if (updRej.affectedRows !== 1) {
          throw new HotswapError('E_CONFLICT_CAS', `Concurrent state change on ${slotPath}`);
        }
        if (decision.raisesDriftOnSlot) {
          await recordScanDriftFinding(db, {
            slotPath,
            ledgerSn: assignedSerial,
            observedSn: installedNorm,
            nowDb,
            demoBatchId: ctx.demo_batch_id,
            prng,
          });
        }
        if (decision.raisesDriftOnOtherSlot) {
          await recordScanDriftFinding(db, {
            slotPath: decision.raisesDriftOnOtherSlot,
            ledgerSn: installedNorm,
            observedSn: null,
            nowDb,
            demoBatchId: ctx.demo_batch_id,
            prng,
          });
        }
        throw new HotswapError(
          'E_SCAN_SUBSTITUTION_INVALID',
          `Replacement serial ${installedNorm} rejected: ${decision.reason}`,
          { reason: decision.reason, assignedSerial, scannedSerial: installedNorm },
        );
      }

      if (decision.decision === 'HELD_FOR_NOC') {
        // Cross-cage valid spare -> HELD_FOR_NOC, ZERO custody legs until approveSubstitution (`02` §3.3.5 B1, T-PORTAL-09)
        const updHeld = await db.execute(
          "UPDATE swap_assignment SET scan_state = 'EXCEPTION', exception_code = 'SUBSTITUTION_CROSS_CAGE', pulled_serial_scanned = COALESCE(?, pulled_serial_scanned), installed_serial_scanned = ?, scanned_by = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = ? AND version = ?",
          [
            pulledNorm ?? null,
            installedNorm,
            params.actorAaid,
            params.waveId,
            slotPath,
            ctx.attempt,
            ctx.scan_state,
            ctx.assign_version,
          ],
        );
        if (updHeld.affectedRows !== 1) {
          throw new HotswapError('E_CONFLICT_CAS', `Concurrent state change on ${slotPath}`);
        }
        const heldOutcome: ScanOutcomeV1 = {
          outcome: 'HELD_FOR_NOC',
          exceptionCode: 'SUBSTITUTION_CROSS_CAGE',
        };
        if (params.submission.clientRequestId) {
          await putIdempotencyRecord(db, {
            idemHash: computeIdempotencyHash(
              `portal-scan-held:${params.waveId}:${slotPath}`,
              params.actorAaid,
              params.submission.clientRequestId,
            ),
            tool: 'portal-scan-held',
            responseJson: JSON.stringify(heldOutcome),
            nowDbMs: nowDb,
          });
        }
        return heldOutcome;
      }

      // ACCEPT_SAME_CAGE: atomic single SWAP block in shard H (`slot:P->bench:H`, `resv:S:W->cage:S`, `cage:S->slot:P`)
      const assignedUnit = unitMap.get(assignedSerial);
      if (!assignedUnit || !actualUnit) {
        throw new HotswapError('E_NOT_FOUND', 'Substitution serials missing from inventory');
      }
      substitutionOf = assignedSerial;
      substitutionAuditDetails = {
        waveId: params.waveId,
        slotPath,
        assignedSerial,
        substitutedSerial: installedNorm,
        sourceCageId: sourceCage,
        costDeltaCents: 0,
      };
      moveItems.push(
        {
          serial: assignedSerial,
          expectedVersion: Number(assignedUnit.version),
          fromState: 'RESERVED',
          toState: 'SPARE_AVAIL',
          fromLoc: `resv:${sourceCage}:${params.waveId}`,
          toLoc: `cage:${sourceCage}`,
          eventType: 'RELEASE',
        },
        {
          serial: installedNorm,
          expectedVersion: Number(actualUnit.version),
          fromState: 'SPARE_AVAIL',
          toState: 'INSTALLED',
          fromLoc: `cage:${sourceCage}`,
          toLoc: `slot:${slotPath}`,
          eventType: 'SWAP_INSTALL',
        },
      );
    }
  }

  const intentId = generateUlid({ nowMs: () => nowDb }, prng);
  const verifyNow = Boolean(installedNorm && params.submission.powerOn === 'OK');
  const nextScanState: ScanState = isPullOnly
    ? 'PULLED_SCANNED'
    : verifyNow
      ? 'VERIFIED'
      : 'INSTALLED_SCANNED';
  const nextSlotState = isPullOnly ? 'EMPTY' : verifyNow ? 'HEALTHY' : 'SWAP_IN_PROGRESS';
  const nextInstalledSn = isPullOnly ? null : installedNorm!;
  const verifyEvidence: VerifyEvidence | null = verifyNow ? 'PORTAL_POWER_ON_OK' : null;
  const issueKey = ctx.jira_issue_key ? String(ctx.jira_issue_key) : null;

  let waveVerified = false;
  const moveRes = await executeCustodyMove(db, {
    intentId,
    kind: 'SWAP',
    channel: params.channel,
    actorAaid: params.actorAaid,
    issueKey,
    waveId: params.waveId,
    clientRequestId: params.submission.clientRequestId,
    items: moveItems,
    routingContext: { homeCageOfSlot: (p) => (p === slotPath ? homeCage : undefined) },
    signer: deps.signer,
    nowDbMs: nowDb,
    demoBatchId: ctx.demo_batch_id,
    crashAfterStep: deps.crashAfterStep,
    projectionSpec: {
      kind: 'PORTAL_SWAP',
      waveId: params.waveId,
      slotPath,
      attempt: Number(ctx.attempt),
      nextScanState,
      nextSlotState,
      nextInstalledSn,
      pulledSerial: pulledNorm ?? null,
      installedSerial: installedNorm ?? null,
      substitutionOf,
      verifyNow,
      verifyEvidence,
      actorAaid: params.actorAaid,
    },
    onProjections: async (appendRes) => {
      // M5.1: Update topo_slot (strict CAS check, M3)
      const slotUpdated = await casUpdateSlotState(db, {
        slotPath,
        expectedVersion: Number(ctx.slot_version),
        nextSlotState,
        installedSn: nextInstalledSn,
        clearClaim: verifyNow,
        nowDbMs: nowDb,
      });
      if (!slotUpdated) {
        throw new HotswapError('E_CONFLICT_CAS', `Concurrent slot mutation on ${slotPath}`);
      }

      // M5.2: Update swap_assignment (strict CAS on scan_state + version, M3)
      const assignUpdated = await db.execute(
        'UPDATE swap_assignment SET scan_state = ?, pulled_serial_scanned = COALESCE(?, pulled_serial_scanned), installed_serial_scanned = COALESCE(?, installed_serial_scanned), substitution_of = COALESCE(?, substitution_of), scanned_by = ?, pull_intent_id = COALESCE(?, pull_intent_id), custody_intent_id = COALESCE(?, custody_intent_id), installed_at = CASE WHEN ? > 0 THEN ? ELSE installed_at END, verified_at = CASE WHEN ? > 0 THEN ? ELSE verified_at END, verify_evidence = COALESCE(?, verify_evidence), version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = ? AND version = ?',
        [
          nextScanState,
          pulledNorm ?? null,
          installedNorm ?? null,
          substitutionOf,
          params.actorAaid,
          pulledNorm ? intentId : null,
          installedNorm ? intentId : null,
          installedNorm ? nowDb : 0,
          nowDb,
          verifyNow ? nowDb : 0,
          nowDb,
          verifyEvidence,
          params.waveId,
          slotPath,
          ctx.attempt,
          ctx.scan_state,
          ctx.assign_version,
        ],
      );
      if (assignUpdated.affectedRows !== 1) {
        throw new HotswapError('E_CONFLICT_CAS', `Concurrent assignment mutation on ${params.waveId}/${slotPath}`);
      }

      // M5.3: Emit NetBox CUSTODY delta + coalesced PUBLISH_PROPERTIES (2 stmts via prefetched priorLive, never sync Jira props!)
      const deltaId = generateUlid({ nowMs: () => nowDb }, prng);
      const selector = buildSelectorForSlot(String(ctx.node_path), Number(ctx.gpu_index), targetKind);
      const compiled = compileNetboxPatch({
        deltaId,
        cageId: homeCage,
        custodySeq: appendRes.seq,
        slotPath,
        origin: 'CUSTODY',
        targetKind,
        netboxObjectId: null,
        selector,
        preconditionSerial: ctx.installed_sn ? String(ctx.installed_sn) : null,
        newSerial: nextInstalledSn,
        hotswapRef: issueKey ?? params.waveId,
      });
      await insertNetboxDeltaWithSupersession(
        db,
        {
          delta_id: deltaId,
          cage_id: homeCage,
          custody_seq: appendRes.seq,
          slot_path: slotPath,
          origin: 'CUSTODY',
          dedupe_key: compiled.dedupeKey,
          order_key: compiled.orderKey,
          wave_id: params.waveId,
          jira_issue_key: issueKey,
          target_kind: targetKind,
          netbox_object_id: null,
          selector_json: JSON.stringify(selector),
          precondition_serial: ctx.installed_sn ? String(ctx.installed_sn) : null,
          precondition_alt_serial: null,
          new_serial: nextInstalledSn,
          patch_json: JSON.stringify(compiled.patch),
          created_at: nowDb,
          demo_batch_id: ctx.demo_batch_id,
        },
        { prefetchedPriorLive: extractPrefetchedPriorLive(ctx), verifyEffectiveAckState: false },
      );

      if (issueKey) {
        await enqueueCoalescedFromMcp(
          db,
          'PUBLISH_PROPERTIES',
          { issueKey },
          {
            coalesceKey: `bridge:${issueKey}`,
            createdBy: params.actorAaid,
            delayInSeconds: 2,
            demoBatchId: ctx.demo_batch_id,
            nowDbMs: nowDb,
            prng,
            queue: deps.mcpQueue,
          },
        );
      }

      if (substitutionAuditDetails) {
        await insertAuditLog(db, {
          auditId: generateUlid({ nowMs: () => nowDb }, prng),
          actorAaid: params.actorAaid,
          action: 'SAME_CAGE_SUBSTITUTION',
          subject: `${params.waveId}:${slotPath}`,
          detailsJson: JSON.stringify(substitutionAuditDetails),
          nowDbMs: nowDb,
        });
      }

      // M5.4: Evaluate wave VERIFIED using pre-read wave.version (`02` §3.3.4)
      if (verifyNow) {
        const wRes = await tryTransitionWaveToVerified(db, params.waveId, {
          nowDbMs: nowDb,
          knownVersion: Number(ctx.wave_version),
          skipClaimClear: Number(ctx.live_expedite_count ?? 0) === 0,
        });
        waveVerified = wRes.transitioned;
      }

      // M5.5: Single ui_event + realtime hint
      await emitUiHint(
        db,
        deps.realtime,
        waveVerified ? 'WAVE_VERIFIED' : 'ASSIGNMENT_SCANNED',
        { waveId: params.waveId, slotPaths: [slotPath] },
        { nowDbMs: nowDb, prng },
      );
    },
  });

  const outcome: 'PULLED' | 'INSTALLED_PENDING_POWER_ON' | 'VERIFIED' = isPullOnly
    ? 'PULLED'
    : verifyNow
      ? 'VERIFIED'
      : 'INSTALLED_PENDING_POWER_ON';

  return {
    outcome,
    custody: {
      cageId: moveRes.cageId,
      seq: moveRes.seq,
      headHash: moveRes.headHash,
    },
  };
}

/**
 * Confirms power-on (`INSTALLED_SCANNED -> VERIFIED`, `02` §3.3.5 row 6, T-PORTAL-11).
 * Idempotent: repeating on an already-`VERIFIED` latest row succeeds cleanly without error.
 */
export async function confirmPowerOn(
  deps: Pick<PortalCutSheetDeps, 'db' | 'realtime' | 'prng'>,
  params: {
    waveId: string;
    slotPath: string;
    actorAaid: string;
    evidence: 'PORTAL_POWER_ON_OK' | 'NOC_CONFIRM';
    nowDbMs?: number;
  },
): Promise<{ verified: true; alreadyVerified: boolean; waveVerified: boolean }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());

  const rows = await db.query<{
    wave_status: string;
    wave_version: number;
    attempt: number;
    scan_state: ScanState;
    installed_serial_scanned: string | null;
    assign_version: number;
    slot_version: number;
    live_expedite_count: number | string;
  }>(
    "SELECT w.status AS wave_status, w.version AS wave_version, a.attempt, a.scan_state, a.installed_serial_scanned, a.version AS assign_version, s.version AS slot_version, (SELECT COUNT(*) FROM swap_assignment ex WHERE ex.wave_id = w.wave_id AND ex.scan_state = 'EXPEDITE_PENDING') AS live_expedite_count FROM swap_wave w JOIN swap_assignment a ON a.wave_id = w.wave_id JOIN topo_slot s ON s.slot_path = a.slot_path WHERE w.wave_id = ? AND a.slot_path = ? ORDER BY a.attempt DESC LIMIT 1",
    [params.waveId, params.slotPath],
  );
  const row = rows[0];
  if (!row) throw new HotswapError('E_NOT_FOUND', `Assignment not found for ${params.waveId}/${params.slotPath}`);

  if (row.scan_state === 'VERIFIED') {
    return { verified: true, alreadyVerified: true, waveVerified: row.wave_status === 'VERIFIED' };
  }
  if (row.wave_status !== 'ACTIVE') {
    throw new HotswapError('E_WAVE_NOT_ACTIVE', `Wave ${params.waveId} is ${row.wave_status}`);
  }
  if (row.scan_state !== 'INSTALLED_SCANNED') {
    throw new HotswapError(
      'E_ILLEGAL_TRANSITION',
      `confirmPowerOn requires INSTALLED_SCANNED, found ${row.scan_state}`,
    );
  }

  const upd = await db.execute(
    "UPDATE swap_assignment SET scan_state = 'VERIFIED', verified_at = ?, verify_evidence = ?, scanned_by = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'INSTALLED_SCANNED' AND version = ?",
    [nowDb, params.evidence, params.actorAaid, params.waveId, params.slotPath, row.attempt, row.assign_version],
  );
  if (upd.affectedRows !== 1) {
    throw new HotswapError('E_CONFLICT_CAS', `Concurrent state change on ${params.slotPath}`);
  }

  const slotUpdated = await casUpdateSlotState(db, {
    slotPath: params.slotPath,
    expectedVersion: Number(row.slot_version),
    nextSlotState: 'HEALTHY',
    installedSn: row.installed_serial_scanned ? String(row.installed_serial_scanned) : undefined,
    clearClaim: true,
    nowDbMs: nowDb,
  });
  if (!slotUpdated) {
    throw new HotswapError('E_CONFLICT_CAS', `Concurrent slot mutation on ${params.slotPath}`);
  }

  const wRes = await tryTransitionWaveToVerified(db, params.waveId, {
    nowDbMs: nowDb,
    knownVersion: Number(row.wave_version),
    skipClaimClear: Number(row.live_expedite_count ?? 0) === 0,
  });

  await emitUiHint(
    db,
    deps.realtime,
    wRes.transitioned ? 'WAVE_VERIFIED' : 'ASSIGNMENT_SCANNED',
    { waveId: params.waveId, slotPaths: [params.slotPath] },
    { nowDbMs: nowDb, prng: deps.prng },
  );

  return { verified: true, alreadyVerified: false, waveVerified: wRes.transitioned };
}

interface JoinedDoaContextRow extends Record<string, unknown> {
  wave_id: string;
  wave_status: string;
  wave_version: number;
  spare_cap_mode: SpareCapMode;
  jira_issue_key: string | null;
  demo_batch_id: string | null;
  attempt: number;
  assign_kind: string;
  installed_serial_scanned: string | null;
  scan_state: ScanState;
  exception_code: string | null;
  assign_version: number;
  home_cage_id: string;
  node_path: string;
  rack_path: string;
  gpu_index: number;
  required_sku: string;
  cooling_class: 'AIR' | 'LIQUID_CDU';
  compat_bits: number;
  min_vbios_int: number;
  slot_state: string;
  bay_state: string;
  slot_version: number;
  installed_sn: string | null;
  unit_version: number | null;
  unit_gpu_uuid: string | null;
  unit_lineage_id: string | null;
  swap_min: number | null;
  lead_time_days: number | null;
  expedite_cents: number | null;
  expedite_eta_min: number | null;
  lambda_prior_fail: number | null;
  lambda_prior_gpu_days: number | null;
  prior_doa_count: number | string;
  live_expedite_count: number | string;
  prior_nd_order_key: string | null;
  prior_nd_ack_state: AckState | null;
  prior_nd_new_serial: string | null;
  prior_nd_alt_serial: string | null;
  node_slot_count: number | string;
  unalloc_node_slots: number | string;
  dom_id: string | null;
  dom_kind: 'SYNC_TRAIN' | 'ELASTIC_INF' | null;
  dom_gpu_count: number | null;
  dom_replica_gpus: number | null;
  dom_rate: number | null;
  dom_member_slot: string | null;
}

function computeNodeRateFromDoaRows(rows: readonly JoinedDoaContextRow[], mode: SpareCapMode): number {
  const first = rows[0]!;
  const nodeSlotCount = Math.max(1, Number(first.node_slot_count ?? 1));
  const unallocCount = Math.max(0, Number(first.unalloc_node_slots ?? 0));

  const domMap = new Map<
    string,
    { kind: 'SYNC_TRAIN' | 'ELASTIC_INF'; gpuCount: number; replicaGpus: number; rate: number; slots: Set<string> }
  >();
  for (const r of rows) {
    if (!r.dom_id || !r.dom_kind) continue;
    const did = String(r.dom_id);
    let entry = domMap.get(did);
    if (!entry) {
      entry = {
        kind: r.dom_kind,
        gpuCount: Number(r.dom_gpu_count ?? 0),
        replicaGpus: Math.max(1, Number(r.dom_replica_gpus ?? 1)),
        rate: Number(r.dom_rate ?? DEFAULT_IDLE_RATE_CENTS_GPU_HR),
        slots: new Set<string>(),
      };
      domMap.set(did, entry);
    }
    if (r.dom_member_slot) entry.slots.add(String(r.dom_member_slot));
  }

  if (mode === 'CHECKPOINT_RESTART') {
    let maxRate = 0;
    for (const d of domMap.values()) {
      if (d.rate > maxRate) maxRate = d.rate;
    }
    return nodeSlotCount * (maxRate > 0 ? maxRate : DEFAULT_IDLE_RATE_CENTS_GPU_HR);
  }

  let total = unallocCount * DEFAULT_IDLE_RATE_CENTS_GPU_HR;
  for (const d of domMap.values()) {
    if (d.kind === 'SYNC_TRAIN') {
      total += d.gpuCount * d.rate;
    } else {
      const replicasTouched = Math.ceil(Math.max(1, d.slots.size) / d.replicaGpus);
      total += replicasTouched * d.replicaGpus * d.rate;
    }
  }
  return total;
}

async function tryReplayPortalDoa(
  db: DbClient,
  params: { waveId: string; slotPath: string; clientRequestId: string },
  ctx: JoinedDoaContextRow,
): Promise<{
  outcome: 'DOA_RECORDED';
  doaSerial: string;
  rmaId: string;
  bayQuarantined: boolean;
  retryPlan?: { forAttempt: number; planDigest: string; kind: string; serial?: string };
} | null> {
  // Scope strictly to (client_request_id, wave_id, kind='DOA_PULL', slotPath)
  const miRows = await db.query<{ items_json: string; status: string }>(
    "SELECT items_json, status FROM move_intent WHERE client_request_id = ? AND wave_id = ? AND kind = 'DOA_PULL' LIMIT 1",
    [params.clientRequestId, params.waveId],
  );
  const mi = miRows[0];
  if (
    !mi ||
    (mi.status !== 'DONE' && mi.status !== 'ROLLED_FORWARD') ||
    !moveIntentTargetsSlot(String(mi.items_json), params.slotPath)
  ) {
    return null;
  }

  let doaSerial = ctx.installed_serial_scanned ? String(ctx.installed_serial_scanned) : '';
  try {
    const parsed = JSON.parse(String(mi.items_json)) as StoredMoveIntentPayload;
    if (parsed.items?.[0]?.serial) doaSerial = String(parsed.items[0].serial);
  } catch {
    // keep fallback
  }
  const rmaRows = await db.query<{ rma_id: string }>(
    'SELECT rma_id FROM rma_case WHERE serial = ? ORDER BY opened_at DESC LIMIT 1',
    [doaSerial],
  );
  const rmaId = String(rmaRows[0]?.rma_id ?? '');

  // Resolve exact FAILED_DOA attempt for this DOA serial so stale replays after later attempts match the original retry_plan
  const doaAssignRows = await db.query<{ attempt: number }>(
    "SELECT attempt FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND installed_serial_scanned = ? AND scan_state = 'FAILED_DOA' ORDER BY attempt DESC LIMIT 1",
    [params.waveId, params.slotPath, doaSerial],
  );
  const doaAttempt = doaAssignRows[0] !== undefined ? Number(doaAssignRows[0].attempt) : Number(ctx.attempt);

  const nextAssignRows = await db.query<{ scan_state: string; exception_code: string | null }>(
    'SELECT scan_state, exception_code FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND attempt = ? LIMIT 1',
    [params.waveId, params.slotPath, doaAttempt + 1],
  );
  const nextAssign = nextAssignRows[0];
  const bayQuarantined =
    nextAssign?.scan_state === 'RELEASED' && nextAssign.exception_code === 'BAY_QUARANTINED_REPEAT_DOA';
  if (bayQuarantined) {
    return { outcome: 'DOA_RECORDED', doaSerial, rmaId, bayQuarantined: true };
  }

  const rpRows = await db.query<{ for_attempt: number; plan_digest: string; assign_kind: string; serial: string | null }>(
    'SELECT for_attempt, plan_digest, assign_kind, serial FROM retry_plan WHERE wave_id = ? AND slot_path = ? AND for_attempt = ? LIMIT 1',
    [params.waveId, params.slotPath, doaAttempt + 1],
  );
  const rp = rpRows[0];
  return {
    outcome: 'DOA_RECORDED',
    doaSerial,
    rmaId,
    bayQuarantined: false,
    ...(rp
      ? {
          retryPlan: {
            forAttempt: Number(rp.for_attempt),
            planDigest: String(rp.plan_digest),
            kind: String(rp.assign_kind),
            ...(rp.serial ? { serial: String(rp.serial) } : {}),
          },
        }
      : {}),
  };
}

/**
 * Reports DOA during the `INSTALLED_SCANNED` power-on window (`02` §3.3.5 row 7 + DOA outbox, T-PORTAL-04..07).
 * Strictly forbidden from `VERIFIED` (prevents re-opening after validator ALLOW, D17).
 * Engineered strictly for Class M1 (`<= 24` SQL statements total on BOTH 1st DOA + inline `planRetry` AND 2nd DOA `REPEAT_DOA`).
 */
export async function reportPortalDoa(
  deps: PortalCutSheetDeps,
  params: {
    waveId: string;
    slotPath: string;
    doaSerialScanned: string;
    clientRequestId: string;
    actorAaid: string;
    channel: Extract<CustodyChannel, 'PORTAL' | 'NOC_SIMULATED'>;
    nowDbMs?: number;
  },
): Promise<{
  outcome: 'DOA_RECORDED';
  doaSerial: string;
  rmaId: string;
  bayQuarantined: boolean;
  retryPlan?: { forAttempt: number; planDigest: string; kind: string; serial?: string };
}> {
  const { db } = deps;
  const prng = deps.prng ?? createCryptoPrngPort();
  const targetKind: NetboxTargetKind = deps.netboxTargetKind ?? 'MODULE';
  const doaNorm = normalizeSerial(params.doaSerialScanned);
  if (!doaNorm) throw new HotswapError('E_VALIDATION', 'Invalid doaSerialScanned format');

  // Statement 1: Single shared DB timestamp
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());

  // Statement 2: Single joined context query (wave + latest assignment + slot + serial + chassis + sku + node domains + prior DOA/delta)
  const rows = await db.queryLimited<JoinedDoaContextRow>(
    "SELECT w.wave_id, w.status AS wave_status, w.version AS wave_version, w.spare_cap_mode, w.jira_issue_key, w.demo_batch_id, a.attempt, a.assign_kind, a.installed_serial_scanned, a.scan_state, a.exception_code, a.version AS assign_version, s.home_cage_id, s.node_path, s.rack_path, s.gpu_index, s.required_sku, s.cooling_class, s.compat_bits, s.min_vbios_int, s.slot_state, s.bay_state, s.version AS slot_version, s.installed_sn, su.version AS unit_version, su.gpu_uuid AS unit_gpu_uuid, su.lineage_id AS unit_lineage_id, cp.swap_min, sp.lead_time_days, sp.expedite_cents, sp.expedite_eta_min, sp.lambda_prior_fail, sp.lambda_prior_gpu_days, (SELECT COUNT(*) FROM swap_assignment fd WHERE fd.wave_id = w.wave_id AND fd.slot_path = a.slot_path AND fd.scan_state = 'FAILED_DOA') AS prior_doa_count, (SELECT COUNT(*) FROM swap_assignment ex WHERE ex.wave_id = w.wave_id AND ex.scan_state = 'EXPEDITE_PENDING') AS live_expedite_count, (SELECT nd.order_key FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_order_key, (SELECT nd.ack_state FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_ack_state, (SELECT nd.new_serial FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_new_serial, (SELECT nd.precondition_alt_serial FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_alt_serial, (SELECT COUNT(*) FROM topo_slot ns WHERE ns.node_path = s.node_path) AS node_slot_count, (SELECT COUNT(*) FROM topo_slot ns WHERE ns.node_path = s.node_path AND NOT EXISTS (SELECT 1 FROM domain_member dm0 WHERE dm0.slot_path = ns.slot_path)) AS unalloc_node_slots, d.domain_id AS dom_id, d.domain_kind AS dom_kind, d.gpu_count AS dom_gpu_count, d.replica_gpus AS dom_replica_gpus, d.rate_cents_gpu_hr AS dom_rate, ns_m.slot_path AS dom_member_slot FROM swap_wave w JOIN swap_assignment a ON a.wave_id = w.wave_id JOIN topo_slot s ON s.slot_path = a.slot_path LEFT JOIN serial_unit su ON su.serial = a.installed_serial_scanned LEFT JOIN chassis_profile cp ON cp.chassis_type = s.chassis_type LEFT JOIN sku_profile sp ON sp.sku_class = s.required_sku LEFT JOIN topo_slot ns_m ON ns_m.node_path = s.node_path LEFT JOIN domain_member dm ON dm.slot_path = ns_m.slot_path LEFT JOIN job_domain d ON d.domain_id = dm.domain_id WHERE w.wave_id = ? AND a.slot_path = ? AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = w.wave_id AND b.slot_path = a.slot_path) LIMIT ?",
    [params.waveId, params.slotPath],
    64,
  );
  const ctx = rows[0];
  if (!ctx) throw new HotswapError('E_NOT_FOUND', `Assignment not found for ${params.waveId}/${params.slotPath}`);

  if (ctx.scan_state !== 'INSTALLED_SCANNED' || ctx.wave_status !== 'ACTIVE') {
    const replay = await tryReplayPortalDoa(db, params, ctx);
    if (replay) return replay;
    if (ctx.scan_state !== 'INSTALLED_SCANNED') {
      throw new HotswapError(
        'E_ILLEGAL_TRANSITION',
        `reportDoa only legal from INSTALLED_SCANNED (found ${ctx.scan_state}); VERIFIED assignments can never be re-opened`,
        { from: ctx.scan_state, event: 'REPORT_DOA' },
      );
    }
    throw new HotswapError('E_WAVE_NOT_ACTIVE', `Wave ${params.waveId} is ${ctx.wave_status}`);
  }

  const installedSn = ctx.installed_serial_scanned ? String(ctx.installed_serial_scanned) : null;
  if (!installedSn || doaNorm !== installedSn) {
    throw new HotswapError(
      'E_SCAN_PULLED_MISMATCH',
      `DOA serial ${doaNorm} does not match installed serial ${installedSn ?? 'NONE'}`,
      { expected: installedSn, scanned: doaNorm },
    );
  }
  if (ctx.unit_version === null || ctx.unit_lineage_id === null) {
    throw new HotswapError('E_NOT_FOUND', `DOA serial ${doaNorm} missing from serial_unit`);
  }

  const homeCage = String(ctx.home_cage_id);
  const issueKey = ctx.jira_issue_key ? String(ctx.jira_issue_key) : null;
  const newDoaCount = Number(ctx.prior_doa_count ?? 0) + 1;
  const isRepeatDoa = newDoaCount >= 2;

  // Statement 3: Atomic CAS INSTALLED_SCANNED -> FAILED_DOA guarded on ACTIVE wave BEFORE touching custody (linearizes against confirmPowerOn, B6!)
  const casAssign = await db.execute(
    "UPDATE swap_assignment SET scan_state = 'FAILED_DOA', scanned_by = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'INSTALLED_SCANNED' AND version = ? AND EXISTS (SELECT 1 FROM swap_wave WHERE wave_id = ? AND status = 'ACTIVE')",
    [params.actorAaid, params.waveId, params.slotPath, ctx.attempt, ctx.assign_version, params.waveId],
  );
  if (casAssign.affectedRows !== 1) {
    const replay = await tryReplayPortalDoa(db, params, ctx);
    if (replay) return replay;
    throw new HotswapError(
      'E_CONFLICT_CAS',
      `Concurrent state change on ${params.waveId}/${params.slotPath} (confirmPowerOn, wave status change, or DOA already applied)`,
    );
  }

  // Statement 4 (1st DOA only): Write-then-fence check on ACTIVE wave BEFORE committing custody (B6!).
  // On 2nd DOA (`isRepeatDoa`), `casAssign` keeps this slot OPEN (`FAILED_DOA`) until step 21 closes it with `RELEASED`,
  // and `tryTransitionWaveToVerified` directly CASes on `ctx.wave_version` — keeping 2nd DOA <= 24 stmts even with live expedites!
  let waveVersionForVerify = Number(ctx.wave_version);
  if (!isRepeatDoa) {
    const fenced = await fenceWaveActive(db, params.waveId, nowDb);
    if (!fenced) {
      await db.execute(
        "UPDATE swap_assignment SET scan_state = 'INSTALLED_SCANNED', version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'FAILED_DOA' AND version = ?",
        [params.waveId, params.slotPath, ctx.attempt, Number(ctx.assign_version) + 1],
      );
      throw new HotswapError('E_WAVE_NOT_ACTIVE', `Wave ${params.waveId} is no longer ACTIVE`);
    }
    waveVersionForVerify = Number(ctx.wave_version) + 1;
  }

  const intentId = generateUlid({ nowMs: () => nowDb }, prng);
  const doaEventId = generateUlid({ nowMs: () => nowDb }, prng);
  const rmaId = generateUlid({ nowMs: () => nowDb }, prng);

  // Statements 5..20: Custody block DOA_PULL (slot:P -> bench:H, crash-atomic state -> QUARANTINED with 0 extra legs for BENCH_IN)
  // + projections (fault_event, rma_case, topo_slot CAS, CUSTODY netbox_delta, coalesced PUBLISH_PROPERTIES)
  let custodyCommitted = false;
  try {
    await executeCustodyMove(db, {
      intentId,
      kind: 'DOA_PULL',
      channel: params.channel,
      actorAaid: params.actorAaid,
      issueKey,
      waveId: params.waveId,
      clientRequestId: params.clientRequestId,
      items: [
        {
          serial: doaNorm,
          expectedVersion: Number(ctx.unit_version),
          fromState: 'INSTALLED',
          toState: 'QUARANTINED',
          fromLoc: `slot:${params.slotPath}`,
          toLoc: `bench:${homeCage}`,
          eventType: 'SWAP_PULL',
        },
      ],
      routingContext: { homeCageOfSlot: (p) => (p === params.slotPath ? homeCage : undefined) },
      signer: deps.signer,
      nowDbMs: nowDb,
      demoBatchId: ctx.demo_batch_id,
      projectionSpec: {
        kind: 'DOA_PULL',
        waveId: params.waveId,
        slotPath: params.slotPath,
        attempt: Number(ctx.attempt),
        isRepeatDoa,
      },
      onProjections: async (appendRes) => {
        // Custody block A5 + M4 unlock have committed; NEVER revert swap_assignment back to INSTALLED_SCANNED after this point!
        custodyCommitted = true;
        // Statement 15: INSERT IGNORE fault_event PORTAL:DOA_POWER_ON (counts as CARD_HW early failure for lot posterior!)
        const doaDedupe = computeFaultDedupeHash({
          slotPath: params.slotPath,
          serial: doaNorm,
          signalCode: 'PORTAL:DOA_POWER_ON',
          observedAtMs: nowDb,
        });
        await insertFaultEventIgnore(db, {
          dedupe_hash: doaDedupe,
          event_id: doaEventId,
          slot_path: params.slotPath,
          serial: doaNorm,
          gpu_uuid: ctx.unit_gpu_uuid ? String(ctx.unit_gpu_uuid) : null,
          signal_code: 'PORTAL:DOA_POWER_ON',
          xid_code: null,
          fault_axis: 'CARD_HW',
          policy: 'RECORD_ONLY',
          observed_at: nowDb,
          observed_src: 'INGEST_TIME',
          ingest_channel: 'PORTAL',
          raw_excerpt: `DOA power-on failure on ${doaNorm} in ${params.slotPath}`,
          reporter: params.actorAaid,
          applied_at: nowDb,
          demo_batch_id: ctx.demo_batch_id,
        });

        // Statement 16: Open rma_case(OPEN_BENCH)
        await insertRmaCase(db, {
          rma_id: rmaId,
          serial: doaNorm,
          lineage_id: String(ctx.unit_lineage_id),
          state: 'OPEN_BENCH',
          trigger_event_id: doaEventId,
          fault_axis: 'CARD_HW',
          oem_rma_ref: null,
          jira_issue_key: issueKey,
          replacement_serial: null,
          opened_at: nowDb,
          updated_at: nowDb,
          closed_at: 0,
          demo_batch_id: ctx.demo_batch_id,
        });

        // Statement 17: Atomic CAS on topo_slot (on 2nd DOA also quarantines bay -> REPEAT_DOA and clears claim_wave_id!)
        if (isRepeatDoa) {
          const slotUpd = await db.execute(
            "UPDATE topo_slot SET slot_state = 'FAULTED', installed_sn = NULL, claim_wave_id = NULL, bay_state = CASE WHEN bay_state = 'OK' THEN 'QUARANTINED' ELSE bay_state END, bay_reason = CASE WHEN bay_state = 'OK' THEN 'REPEAT_DOA' ELSE bay_reason END, version = version + 1, updated_at = ? WHERE slot_path = ? AND version = ?",
            [nowDb, params.slotPath, Number(ctx.slot_version)],
          );
          if (slotUpd.affectedRows !== 1) {
            throw new HotswapError('E_CONFLICT_CAS', `Concurrent slot mutation on ${params.slotPath}`);
          }
        } else {
          const slotUpd = await casUpdateSlotState(db, {
            slotPath: params.slotPath,
            expectedVersion: Number(ctx.slot_version),
            nextSlotState: 'FAULTED',
            installedSn: null,
            clearClaim: false,
            nowDbMs: nowDb,
          });
          if (!slotUpd) {
            throw new HotswapError('E_CONFLICT_CAS', `Concurrent slot mutation on ${params.slotPath}`);
          }
        }

        // Statements 18..19: Emit NetBox CUSTODY delta for DOA_PULL (newSerial = null, B6!) using prefetched priorLive
        const deltaId = generateUlid({ nowMs: () => nowDb }, prng);
        const selector = buildSelectorForSlot(String(ctx.node_path), Number(ctx.gpu_index), targetKind);
        const compiled = compileNetboxPatch({
          deltaId,
          cageId: homeCage,
          custodySeq: appendRes.seq,
          slotPath: params.slotPath,
          origin: 'CUSTODY',
          targetKind,
          netboxObjectId: null,
          selector,
          preconditionSerial: doaNorm,
          newSerial: null,
          hotswapRef: issueKey ?? params.waveId,
        });
        await insertNetboxDeltaWithSupersession(
          db,
          {
            delta_id: deltaId,
            cage_id: homeCage,
            custody_seq: appendRes.seq,
            slot_path: params.slotPath,
            origin: 'CUSTODY',
            dedupe_key: compiled.dedupeKey,
            order_key: compiled.orderKey,
            wave_id: params.waveId,
            jira_issue_key: issueKey,
            target_kind: targetKind,
            netbox_object_id: null,
            selector_json: JSON.stringify(selector),
            precondition_serial: doaNorm,
            precondition_alt_serial: null,
            new_serial: null,
            patch_json: JSON.stringify(compiled.patch),
            created_at: nowDb,
            demo_batch_id: ctx.demo_batch_id,
          },
          { prefetchedPriorLive: extractPrefetchedPriorLive(ctx), verifyEffectiveAckState: false },
        );

        // Statement 20: Coalesced PUBLISH_PROPERTIES enqueue (B6)
        if (issueKey) {
          await enqueueCoalescedFromMcp(
            db,
            'PUBLISH_PROPERTIES',
            { issueKey },
            {
              coalesceKey: `bridge:${issueKey}`,
              createdBy: params.actorAaid,
              delayInSeconds: 2,
              demoBatchId: ctx.demo_batch_id,
              nowDbMs: nowDb,
              prng,
              queue: deps.mcpQueue,
            },
          );
        }
      },
    });
  } catch (err) {
    // Revert swap_assignment ONLY if custody block did NOT commit (e.g., M2 CAS shortfall, lease lost, or busy);
    // NEVER revert after A5+M4 custody commit (`custodyCommitted === true`)!
    if (
      !custodyCommitted &&
      err instanceof HotswapError &&
      (err.code === 'E_CONFLICT_CAS' || err.code === 'E_CONFLICT_BUSY' || err.code === 'E_LEASE_LOST')
    ) {
      await db.execute(
        "UPDATE swap_assignment SET scan_state = 'INSTALLED_SCANNED', version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'FAILED_DOA' AND version = ?",
        [params.waveId, params.slotPath, ctx.attempt, Number(ctx.assign_version) + 1],
      );
    }
    throw err;
  }

  if (isRepeatDoa) {
    // Statement 20: Insert attempt+1 RELEASED(BAY_QUARANTINED_REPEAT_DOA)
    await insertSwapAssignment(db, {
      wave_id: params.waveId,
      slot_path: params.slotPath,
      attempt: Number(ctx.attempt) + 1,
      assign_kind: 'EXPEDITE_RMA',
      pulled_serial_expected: null,
      pulled_serial_scanned: null,
      assigned_serial: null,
      installed_serial_scanned: null,
      substitution_of: null,
      source_cage_id: null,
      eta_min: 0,
      edge_obj60: 0,
      edge_cash60: 0,
      plan_digest: null,
      scan_state: 'RELEASED',
      exception_code: 'BAY_QUARANTINED_REPEAT_DOA',
      scanned_by: params.actorAaid,
      pull_intent_id: null,
      custody_intent_id: null,
      installed_at: 0,
      verified_at: 0,
      verify_evidence: null,
      version: 0,
      demo_batch_id: ctx.demo_batch_id,
    });
    // Statements 21..23: Evaluate wave VERIFIED (<= 24 stmts total even when live_expedite_count > 0!)
    await tryTransitionWaveToVerified(db, params.waveId, {
      nowDbMs: nowDb,
      knownVersion: waveVersionForVerify,
      skipClaimClear: Number(ctx.live_expedite_count ?? 0) === 0,
    });
    // Statement 24: Single ui_event + realtime hint
    await emitUiHint(
      db,
      deps.realtime,
      'BAY_STATE_CHANGED',
      { waveId: params.waveId, slotPaths: [params.slotPath] },
      { nowDbMs: nowDb, prng },
    );
    return { outcome: 'DOA_RECORDED', doaSerial: doaNorm, rmaId, bayQuarantined: true };
  }

  // Statements 21..24: Lean 4-statement certified planRetry(W, P) (`T-PORTAL-04/05`, `T-PERF-10 <= 24 stmts!`)
  const rateCentsHr = computeNodeRateFromDoaRows(rows, ctx.spare_cap_mode);
  const retry = await solveAndStoreRetryPlanLean(
    { db, realtime: deps.realtime, prng },
    {
      waveId: params.waveId,
      mode: ctx.spare_cap_mode,
      demoBatchId: ctx.demo_batch_id,
      forAttempt: Number(ctx.attempt) + 1,
      reason: 'DOA_RETRY',
      slotPath: params.slotPath,
      rackPath: String(ctx.rack_path),
      requiredSku: String(ctx.required_sku),
      cooling: ctx.cooling_class,
      compatBits: Number(ctx.compat_bits),
      minVbios: Number(ctx.min_vbios_int),
      swapMin: Number(ctx.swap_min ?? 120),
      rateCentsHr,
      skuProfile: {
        leadTimeDays: Number(ctx.lead_time_days ?? 14),
        expediteCents: Number(ctx.expedite_cents ?? 500_000),
        expediteEtaMin: Number(ctx.expedite_eta_min ?? 1440),
        lambdaPriorFail: Number(ctx.lambda_prior_fail ?? 1),
        lambdaPriorGpuDays: Number(ctx.lambda_prior_gpu_days ?? 4000),
      },
      nowDbMs: nowDb,
    },
  );

  return {
    outcome: 'DOA_RECORDED',
    doaSerial: doaNorm,
    rmaId,
    bayQuarantined: false,
    retryPlan: retry,
  };
}

/**
 * NOC approval of a cross-cage substitution (`HELD_FOR_NOC` -> `INSTALLED_SCANNED`, `02` §3.3.5 B1, T-PORTAL-09).
 * Caller MUST have `EDIT_ISSUES` on `waveCages(W)` AND the replacement spare's cage `Y`.
 */
export async function approveCrossCageSubstitution(
  deps: PortalCutSheetDeps,
  params: {
    waveId: string;
    slotPath: string;
    actorAaid: string;
    clientRequestId: string;
    assertCagesEditable?: (cageIds: readonly string[]) => Promise<void>;
    nowDbMs?: number;
  },
): Promise<{
  outcome: 'INSTALLED_PENDING_POWER_ON';
  substitutedSerial: string;
  actualCageId: string;
  custody: { cageId: string; seq: number; headHash: string };
}> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const targetKind: NetboxTargetKind = deps.netboxTargetKind ?? 'MODULE';

  const rows = await db.query<JoinedScanContextRow>(
    "SELECT w.wave_id, w.status AS wave_status, w.version AS wave_version, w.jira_issue_key, w.demo_batch_id, a.attempt, a.assign_kind, a.pulled_serial_expected, a.pulled_serial_scanned, a.assigned_serial, a.installed_serial_scanned, a.substitution_of, a.source_cage_id, a.scan_state, a.exception_code, a.pull_intent_id, a.custody_intent_id, a.verify_evidence, a.version AS assign_version, s.home_cage_id, s.node_path, s.gpu_index, s.required_sku, s.cooling_class, s.compat_bits, s.min_vbios_int, s.slot_state, s.bay_state, s.version AS slot_version, s.installed_sn, (SELECT COUNT(*) FROM swap_assignment ex WHERE ex.wave_id = w.wave_id AND ex.scan_state = 'EXPEDITE_PENDING') AS live_expedite_count, (SELECT nd.order_key FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_order_key, (SELECT nd.ack_state FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_ack_state, (SELECT nd.new_serial FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_new_serial, (SELECT nd.precondition_alt_serial FROM netbox_delta nd WHERE nd.slot_path = s.slot_path AND nd.ack_state IN ('PENDING','PUBLISHED','ACKED') ORDER BY nd.order_key DESC LIMIT 1) AS prior_nd_alt_serial FROM swap_wave w JOIN swap_assignment a ON a.wave_id = w.wave_id JOIN topo_slot s ON s.slot_path = a.slot_path WHERE w.wave_id = ? AND a.slot_path = ? ORDER BY a.attempt DESC LIMIT 1",
    [params.waveId, params.slotPath],
  );
  const ctx = rows[0];
  if (!ctx) throw new HotswapError('E_NOT_FOUND', `Assignment not found for ${params.waveId}/${params.slotPath}`);

  // B5: Check clientRequestId replay scoped strictly to (waveId, slotPath) BEFORE throwing E_WAVE_NOT_ACTIVE / E_ILLEGAL_TRANSITION
  if (ctx.wave_status !== 'ACTIVE' || ctx.scan_state !== 'EXCEPTION' || ctx.exception_code !== 'SUBSTITUTION_CROSS_CAGE') {
    const miRows = await db.query<{ intent_id: string; cage_id: string; items_json: string; status: string }>(
      "SELECT intent_id, cage_id, items_json, status FROM move_intent WHERE client_request_id = ? AND wave_id = ? AND kind = 'SWAP' LIMIT 1",
      [params.clientRequestId, params.waveId],
    );
    const mi = miRows[0];
    if (
      mi &&
      (mi.status === 'DONE' || mi.status === 'ROLLED_FORWARD') &&
      moveIntentTargetsSlot(String(mi.items_json), params.slotPath)
    ) {
      const commitInfo = await isIntentCommitted(db, String(mi.cage_id), String(mi.intent_id));
      const seq = commitInfo.seq ?? 0;
      let headHash = '';
      if (seq > 0) {
        const legRows = await db.query<{ entry_hash: string }>(
          'SELECT entry_hash FROM custody_leg WHERE cage_id = ? AND seq = ? AND intent_id = ? ORDER BY leg DESC LIMIT 1',
          [mi.cage_id, seq, mi.intent_id],
        );
        headHash = String(legRows[0]?.entry_hash ?? '');
      }
      let substitutedSerial = ctx.installed_serial_scanned ? String(ctx.installed_serial_scanned) : '';
      let actualCageId = String(ctx.source_cage_id ?? ctx.home_cage_id);
      try {
        const payload = JSON.parse(String(mi.items_json)) as StoredMoveIntentPayload;
        const installItem = payload.items?.find((it) => it.eventType === 'SWAP_INSTALL');
        if (installItem) {
          substitutedSerial = installItem.serial;
          if (installItem.fromLoc.startsWith('cage:')) actualCageId = installItem.fromLoc.slice(5);
        }
      } catch {
        // keep fallback
      }
      return {
        outcome: 'INSTALLED_PENDING_POWER_ON',
        substitutedSerial,
        actualCageId,
        custody: { cageId: String(mi.cage_id), seq, headHash },
      };
    }
    if (ctx.wave_status !== 'ACTIVE') {
      throw new HotswapError('E_WAVE_NOT_ACTIVE', `Wave ${params.waveId} is ${ctx.wave_status}`);
    }
    throw new HotswapError(
      'E_ILLEGAL_TRANSITION',
      `approveSubstitution requires EXCEPTION(SUBSTITUTION_CROSS_CAGE), found ${ctx.scan_state}(${ctx.exception_code})`,
    );
  }

  const assignedSerial = ctx.assigned_serial ? String(ctx.assigned_serial) : null;
  const actualSerial = ctx.installed_serial_scanned ? String(ctx.installed_serial_scanned) : null;
  const pulledSerial = ctx.pulled_serial_scanned
    ? String(ctx.pulled_serial_scanned)
    : ctx.pulled_serial_expected
      ? String(ctx.pulled_serial_expected)
      : null;
  const sourceCage = ctx.source_cage_id ? String(ctx.source_cage_id) : null;
  const homeCage = String(ctx.home_cage_id);

  if (!assignedSerial || !actualSerial || !sourceCage) {
    throw new HotswapError('E_ILLEGAL_TRANSITION', 'Cross-cage substitution missing serial or source cage context');
  }

  const serials = Array.from(new Set([assignedSerial, actualSerial, ...(pulledSerial ? [pulledSerial] : [])])).sort(
    compareAscii,
  );
  const units = await db.queryLimited<SerialUnitWithLotRow>(
    `SELECT su.serial, su.gpu_uuid, su.sku_class, su.lot_id, su.vbios_int, su.cooling_class, su.compat_bits, su.location_ref, su.state, su.lineage_id, su.generation, su.ntf_count, su.card_suspect, su.first_install_at, su.burn_in_started_at, su.pending_intent, su.last_custody_ref, su.assets_object_id, su.version, su.updated_at, su.demo_batch_id, lh.status AS lot_status FROM serial_unit su LEFT JOIN lot_health lh ON lh.sku_class = su.sku_class AND lh.lot_id = su.lot_id WHERE su.serial IN ${buildInPlaceholders(serials.length)} LIMIT ?`,
    serials,
    serials.length,
  );
  const uMap = new Map(units.map((u) => [String(u.serial), u]));
  const actualUnit = uMap.get(actualSerial);
  const assignedUnit = uMap.get(assignedSerial);
  if (!actualUnit || !assignedUnit) {
    throw new HotswapError('E_NOT_FOUND', 'Substitution serials no longer present');
  }

  const decision = evaluateUnexpectedSubstitution(
    {
      serial: String(actualUnit.serial),
      state: actualUnit.state,
      locationRef: String(actualUnit.location_ref),
      skuClass: String(actualUnit.sku_class),
      coolingClass: actualUnit.cooling_class,
      compatBits: Number(actualUnit.compat_bits),
      vbiosInt: Number(actualUnit.vbios_int),
      lotQuarantined: actualUnit.lot_status === 'QUARANTINED',
      ntfCount: Number(actualUnit.ntf_count),
      pendingIntent: actualUnit.pending_intent ? String(actualUnit.pending_intent) : null,
    },
    {
      requiredSku: String(ctx.required_sku),
      coolingClass: ctx.cooling_class,
      compatBits: Number(ctx.compat_bits),
      minVbiosInt: Number(ctx.min_vbios_int),
      sourceCageId: sourceCage,
    },
  );
  if (decision.decision === 'REJECT') {
    throw new HotswapError('E_SCAN_SUBSTITUTION_INVALID', `Cross-cage spare no longer valid: ${decision.reason}`, {
      reason: decision.reason,
    });
  }
  const actualCageId = decision.actualCageId;

  // Stage-B authz on H, S, AND Y (`02` §3.3.5 B1)
  if (params.assertCagesEditable) {
    await params.assertCagesEditable([homeCage, sourceCage, actualCageId]);
  }

  const moveItems: MoveExecutionItem[] = [];
  if (pulledSerial) {
    const pUnit = uMap.get(pulledSerial);
    if (pUnit && pUnit.state === 'INSTALLED' && pUnit.location_ref === `slot:${params.slotPath}`) {
      moveItems.push({
        serial: pulledSerial,
        expectedVersion: Number(pUnit.version),
        fromState: 'INSTALLED',
        toState: 'PULLED',
        fromLoc: `slot:${params.slotPath}`,
        toLoc: `bench:${homeCage}`,
        eventType: 'SWAP_PULL',
      });
    }
  }
  moveItems.push(
    {
      serial: assignedSerial,
      expectedVersion: Number(assignedUnit.version),
      fromState: 'RESERVED',
      toState: 'SPARE_AVAIL',
      fromLoc: `resv:${sourceCage}:${params.waveId}`,
      toLoc: `cage:${sourceCage}`,
      eventType: 'RELEASE',
    },
    {
      serial: actualSerial,
      expectedVersion: Number(actualUnit.version),
      fromState: 'SPARE_AVAIL',
      toState: 'INSTALLED',
      fromLoc: `cage:${actualCageId}`,
      toLoc: `slot:${params.slotPath}`,
      eventType: 'SWAP_INSTALL',
    },
  );

  const intentId = generateUlid({ nowMs: () => nowDb }, prng);
  const issueKey = ctx.jira_issue_key ? String(ctx.jira_issue_key) : null;
  const moveRes = await executeCustodyMove(db, {
    intentId,
    kind: 'SWAP',
    channel: 'UI',
    actorAaid: params.actorAaid,
    issueKey,
    waveId: params.waveId,
    clientRequestId: params.clientRequestId,
    items: moveItems,
    routingContext: { homeCageOfSlot: (p) => (p === params.slotPath ? homeCage : undefined) },
    signer: deps.signer,
    nowDbMs: nowDb,
    demoBatchId: ctx.demo_batch_id,
    projectionSpec: {
      kind: 'PORTAL_SWAP',
      waveId: params.waveId,
      slotPath: params.slotPath,
      attempt: Number(ctx.attempt),
      nextScanState: 'INSTALLED_SCANNED',
      nextSlotState: 'SWAP_IN_PROGRESS',
      nextInstalledSn: actualSerial,
      pulledSerial,
      installedSerial: actualSerial,
      substitutionOf: assignedSerial,
      verifyNow: false,
      verifyEvidence: null,
      actorAaid: params.actorAaid,
    },
    onProjections: async (appendRes) => {
      const slotUpd = await casUpdateSlotState(db, {
        slotPath: params.slotPath,
        expectedVersion: Number(ctx.slot_version),
        nextSlotState: 'SWAP_IN_PROGRESS',
        installedSn: actualSerial,
        nowDbMs: nowDb,
      });
      if (!slotUpd) {
        throw new HotswapError('E_CONFLICT_CAS', `Concurrent slot mutation on ${params.slotPath}`);
      }
      const assignUpd = await db.execute(
        "UPDATE swap_assignment SET scan_state = 'INSTALLED_SCANNED', exception_code = NULL, substitution_of = ?, custody_intent_id = ?, installed_at = ?, scanned_by = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'EXCEPTION' AND version = ?",
        [
          assignedSerial,
          intentId,
          nowDb,
          params.actorAaid,
          params.waveId,
          params.slotPath,
          ctx.attempt,
          ctx.assign_version,
        ],
      );
      if (assignUpd.affectedRows !== 1) {
        throw new HotswapError('E_CONFLICT_CAS', `Concurrent assignment mutation on ${params.waveId}/${params.slotPath}`);
      }
      const deltaId = generateUlid({ nowMs: () => nowDb }, prng);
      const selector = buildSelectorForSlot(String(ctx.node_path), Number(ctx.gpu_index), targetKind);
      const compiled = compileNetboxPatch({
        deltaId,
        cageId: homeCage,
        custodySeq: appendRes.seq,
        slotPath: params.slotPath,
        origin: 'CUSTODY',
        targetKind,
        netboxObjectId: null,
        selector,
        preconditionSerial: ctx.installed_sn ? String(ctx.installed_sn) : null,
        newSerial: actualSerial,
        hotswapRef: issueKey ?? params.waveId,
      });
      await insertNetboxDeltaWithSupersession(
        db,
        {
          delta_id: deltaId,
          cage_id: homeCage,
          custody_seq: appendRes.seq,
          slot_path: params.slotPath,
          origin: 'CUSTODY',
          dedupe_key: compiled.dedupeKey,
          order_key: compiled.orderKey,
          wave_id: params.waveId,
          jira_issue_key: issueKey,
          target_kind: targetKind,
          netbox_object_id: null,
          selector_json: JSON.stringify(selector),
          precondition_serial: ctx.installed_sn ? String(ctx.installed_sn) : null,
          precondition_alt_serial: null,
          new_serial: actualSerial,
          patch_json: JSON.stringify(compiled.patch),
          created_at: nowDb,
          demo_batch_id: ctx.demo_batch_id,
        },
        { prefetchedPriorLive: extractPrefetchedPriorLive(ctx), verifyEffectiveAckState: false },
      );
      if (issueKey) {
        await enqueueCoalescedFromMcp(
          db,
          'PUBLISH_PROPERTIES',
          { issueKey },
          {
            coalesceKey: `bridge:${issueKey}`,
            createdBy: params.actorAaid,
            delayInSeconds: 2,
            demoBatchId: ctx.demo_batch_id,
            nowDbMs: nowDb,
            prng,
            queue: deps.mcpQueue,
          },
        );
      }
      await insertAuditLog(db, {
        auditId: generateUlid({ nowMs: () => nowDb }, prng),
        actorAaid: params.actorAaid,
        action: 'CROSS_CAGE_SUBSTITUTION_APPROVED',
        subject: `${params.waveId}:${params.slotPath}`,
        detailsJson: JSON.stringify({
          assignedSerial,
          substitutedSerial: actualSerial,
          sourceCageId: sourceCage,
          actualCageId,
          homeCageId: homeCage,
        }),
        nowDbMs: nowDb,
      });
    },
  });

  await emitUiHint(
    db,
    deps.realtime,
    'ASSIGNMENT_SCANNED',
    { waveId: params.waveId, slotPaths: [params.slotPath] },
    { nowDbMs: nowDb, prng },
  );

  return {
    outcome: 'INSTALLED_PENDING_POWER_ON',
    substitutedSerial: actualSerial,
    actualCageId,
    custody: { cageId: moveRes.cageId, seq: moveRes.seq, headHash: moveRes.headHash },
  };
}

/**
 * Portal remote-hands manual exception reporting (`WRONG_CARD_IN_SLOT`, `LABEL_UNREADABLE`, `OTHER`).
 */
export async function reportPortalException(
  deps: Pick<PortalCutSheetDeps, 'db' | 'realtime' | 'prng'>,
  params: {
    waveId: string;
    slotPath: string;
    code: 'WRONG_CARD_IN_SLOT' | 'LABEL_UNREADABLE' | 'OTHER';
    note: string;
    actorAaid: string;
    nowDbMs?: number;
  },
): Promise<{ ok: true; scanState: 'EXCEPTION'; exceptionCode: string }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  const rows = await db.query<{
    wave_status: string;
    attempt: number;
    scan_state: ScanState;
    exception_code: string | null;
    version: number;
  }>(
    'SELECT w.status AS wave_status, a.attempt, a.scan_state, a.exception_code, a.version FROM swap_wave w JOIN swap_assignment a ON a.wave_id = w.wave_id WHERE w.wave_id = ? AND a.slot_path = ? ORDER BY a.attempt DESC LIMIT 1',
    [params.waveId, params.slotPath],
  );
  const row = rows[0];
  if (!row) throw new HotswapError('E_NOT_FOUND', `Assignment not found for ${params.waveId}/${params.slotPath}`);
  if (row.wave_status !== 'ACTIVE') {
    throw new HotswapError('E_WAVE_NOT_ACTIVE', `Wave ${params.waveId} is ${row.wave_status}, not ACTIVE`);
  }
  const canReclassifyException =
    row.scan_state === 'EXCEPTION' &&
    (row.exception_code === 'PULLED_MISMATCH' || row.exception_code === 'SUBSTITUTION_REJECTED');
  if (row.scan_state !== 'RESERVED' && row.scan_state !== 'PULLED_SCANNED' && !canReclassifyException) {
    throw new HotswapError(
      'E_ILLEGAL_TRANSITION',
      `reportException only legal from RESERVED, PULLED_SCANNED, or mismatch EXCEPTION, found ${row.scan_state}`,
    );
  }

  const upd = await db.execute(
    "UPDATE swap_assignment SET scan_state = 'EXCEPTION', exception_code = ?, scanned_by = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = ? AND version = ?",
    [params.code, params.actorAaid, params.waveId, params.slotPath, row.attempt, row.scan_state, row.version],
  );
  if (upd.affectedRows !== 1) {
    throw new HotswapError('E_CONFLICT_CAS', `Concurrent state change on ${params.waveId}/${params.slotPath}`);
  }
  await insertAuditLog(db, {
    auditId: generateUlid({ nowMs: () => nowDb }, prng),
    actorAaid: params.actorAaid,
    action: 'PORTAL_EXCEPTION',
    subject: `${params.waveId}:${params.slotPath}`,
    detailsJson: JSON.stringify({ code: params.code, note: params.note }),
    nowDbMs: nowDb,
  });
  await emitUiHint(
    db,
    deps.realtime,
    'ASSIGNMENT_SCANNED',
    { waveId: params.waveId, slotPaths: [params.slotPath] },
    { nowDbMs: nowDb, prng },
  );
  return { ok: true, scanState: 'EXCEPTION', exceptionCode: params.code };
}
