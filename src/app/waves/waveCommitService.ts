/**
 * Wave Commit (`J0–J4`, Atomic Slot Claims, Per-Cage Batched `RESERVE`, Pinned Re-Solve),
 * Certified `reserve-spare` (`ACTIVE` Waves Only + Write-Then-Fence), & Wave Cancellation
 * (`02` §3.3.4/§3.3.5, `03` §4.4.7, `04` §5.2/§5.5, T-APP-WAVE-01..06, T-APP-JSM-01..04).
 *
 * CRITICAL (INV-02 / `no-asapp-in-mcp`):
 * Accepts injected `AsUserJiraPort` ONLY (never imports `asAppPort.ts`) and enqueues
 * `SYNC_PORTAL_PARTICIPANTS` strictly via audited `enqueueCoalescedFromMcp`.
 */
import type { DualCertificateV1 } from '../../contracts/certificate';
import type { CustodyChannel, ScanState } from '../../contracts/enums';
import { HotswapError } from '../../contracts/errors';
import type { SolverPinned } from '../../contracts/solver';
import { verifyDualCertificate } from '../../core/dualCertificate';
import { canonicalizeJson } from '../../core/jcs';
import { solveWavePlan } from '../../core/mcfSolver';
import { compareAscii, sha256Hex } from '../../core/ports';
import { generateUlid, type PrngPort } from '../../core/ulid';
import type { CustodyRootSignerPort } from '../../db/append';
import { buildInPlaceholders, type DbClient } from '../../db/client';
import { executeCustodyMove, type MoveExecutionItem } from '../../db/move';
import {
  computeIdempotencyHash,
  getIdempotencyRecord,
  putIdempotencyRecord,
} from '../../db/securityRepo';
import {
  claimSlotsForWave,
  clearWaveSlotClaims,
  getSlotByPath,
  type TopoSlotRow,
} from '../../db/topoRepo';
import {
  CERT_CHUNK_MAX_CHARS,
  consumeRetryPlanAtomic,
  fenceWaveActive,
  getWaveById,
  insertSwapAssignment,
  loadVerifiedWaveCertJson,
  queryLatestOpenAssignments,
  unconsumeRetryPlanAtomic,
  type RetryPlanRow,
  type SwapAssignmentRow,
} from '../../db/waveRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { AsUserJiraPort } from '../../platform/jira/asUserPort';
import { JiraRestClient } from '../../platform/jira/routes';
import { getAppConfigV1, type KvsPort } from '../../platform/kvs';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { computeWaveRemoteHands } from '../authz/authzService';
import { enqueueCoalescedFromMcp, type McpQueuePushLike } from '../jobs/enqueueFromMcp';
import {
  buildSolverFaultsForSlots,
  buildSolverInputFromContext,
  loadPlanningContextFromDb,
} from '../planning/wavePlanService';
import { emitUiHint } from '../shared/hintEmitter';

export const MAX_PINNED_RESOLVE_ROUNDS = 3;
export const COMMIT_LEASE_MS = 30_000;
export const COMMIT_WAVE_MAX_JIRA_CALLS = 10;

export interface WaveCommitDeps {
  db: DbClient;
  jiraAsUser: AsUserJiraPort;
  kvs: KvsPort;
  signer?: CustodyRootSignerPort;
  realtime?: RealtimePublisherPort;
  mcpQueue?: McpQueuePushLike;
  prng?: PrngPort;
}

export interface CommitWaveResult {
  waveId: string;
  status: 'ACTIVE';
  jiraIssueKey: string;
  jsmTier: 'J0' | 'J1' | 'J2';
  participantsSyncEnqueued: boolean;
  reserved: number;
  expedites: number;
  rounds: number;
  pinnedCount: number;
  replayed?: boolean;
  certificate: {
    verified: boolean;
    maxViolation: number;
    residualArcsChecked: number;
    certSha256: string;
    pinned: number;
  };
}

async function listWaveAttempt0Assignments(db: DbClient, waveId: string): Promise<SwapAssignmentRow[]> {
  return db.queryLimited<SwapAssignmentRow>(
    'SELECT wave_id, slot_path, attempt, assign_kind, pulled_serial_expected, pulled_serial_scanned, assigned_serial, installed_serial_scanned, substitution_of, source_cage_id, eta_min, edge_obj60, edge_cash60, plan_digest, scan_state, exception_code, scanned_by, pull_intent_id, custody_intent_id, installed_at, verified_at, verify_evidence, version, demo_batch_id FROM swap_assignment WHERE wave_id = ? AND attempt = 0 ORDER BY slot_path ASC LIMIT ?',
    [waveId],
    500,
  );
}

/**
 * Releases all `RESERVED` assignments for wave `W` via per-cage `RELEASE` blocks and reverts
 * slot state `SWAP_IN_PROGRESS -> FAULTED` + clears `claim_wave_id` (used by J3 compensation & `cancelWave`).
 */
async function releaseReservedAssignmentsForWave(
  deps: Pick<WaveCommitDeps, 'db' | 'signer' | 'prng'>,
  params: {
    waveId: string;
    actorAaid: string;
    channel: CustodyChannel;
    targetScanState: 'PLANNED' | 'RELEASED';
    exceptionCode: 'COMMIT_REVERTED' | 'WAVE_CANCELLED' | null;
    nowDb: number;
  },
): Promise<number> {
  const { db } = deps;
  const prng = deps.prng ?? createCryptoPrngPort();
  const reservedRows = await db.queryLimited<{
    slot_path: string;
    attempt: number;
    assigned_serial: string | null;
    source_cage_id: string | null;
  }>(
    "SELECT slot_path, attempt, assigned_serial, source_cage_id FROM swap_assignment WHERE wave_id = ? AND scan_state = 'RESERVED' ORDER BY source_cage_id ASC, slot_path ASC LIMIT ?",
    [params.waveId],
    500,
  );

  const byCage = new Map<string, Array<{ slotPath: string; attempt: number; serial: string }>>();
  for (const r of reservedRows) {
    if (!r.assigned_serial || !r.source_cage_id) continue;
    const cage = String(r.source_cage_id);
    const list = byCage.get(cage) ?? [];
    list.push({ slotPath: String(r.slot_path), attempt: Number(r.attempt), serial: String(r.assigned_serial) });
    byCage.set(cage, list);
  }

  let releasedCount = 0;
  for (const cageId of [...byCage.keys()].sort(compareAscii)) {
    const entries = byCage.get(cageId)!;
    const serials = entries.map((e) => e.serial);
    const unitRows = await db.queryLimited<{
      serial: string;
      version: number;
      state: string;
      location_ref: string;
      pending_intent: string | null;
    }>(
      `SELECT serial, version, state, location_ref, pending_intent FROM serial_unit WHERE serial IN ${buildInPlaceholders(serials.length)} LIMIT ?`,
      serials,
      serials.length,
    );
    const unitMap = new Map(unitRows.map((u) => [String(u.serial), u]));
    const moveItems: MoveExecutionItem[] = [];
    for (const e of entries) {
      const u = unitMap.get(e.serial);
      if (!u || u.state !== 'RESERVED' || u.location_ref !== `resv:${cageId}:${params.waveId}` || u.pending_intent !== null) {
        continue;
      }
      moveItems.push({
        serial: e.serial,
        expectedVersion: Number(u.version),
        fromState: 'RESERVED',
        toState: 'SPARE_AVAIL',
        fromLoc: `resv:${cageId}:${params.waveId}`,
        toLoc: `cage:${cageId}`,
        eventType: 'RELEASE',
      });
    }

    if (moveItems.length > 0) {
      await executeCustodyMove(db, {
        intentId: generateUlid({ nowMs: () => params.nowDb }, prng),
        kind: 'RELEASE',
        channel: params.channel,
        actorAaid: params.actorAaid,
        waveId: params.waveId,
        items: moveItems,
        routingContext: { homeCageOfSlot: () => undefined },
        signer: deps.signer,
        nowDbMs: params.nowDb,
      });
      releasedCount += moveItems.length;
    }

    const slotPaths = entries.map((e) => e.slotPath);
    if (slotPaths.length > 0) {
      await db.execute(
        `UPDATE topo_slot SET slot_state = 'FAULTED', claim_wave_id = NULL, version = version + 1, updated_at = ? WHERE slot_path IN ${buildInPlaceholders(slotPaths.length)} AND claim_wave_id = ? AND slot_state = 'SWAP_IN_PROGRESS'`,
        [params.nowDb, ...slotPaths, params.waveId],
      );
    }
    for (const e of entries) {
      await db.execute(
        "UPDATE swap_assignment SET scan_state = ?, exception_code = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'RESERVED'",
        [params.targetScanState, params.exceptionCode, params.waveId, e.slotPath, e.attempt],
      );
    }
  }

  await clearWaveSlotClaims(db, params.waveId);
  return releasedCount;
}

/**
 * Replaces stored certificate chunks and wave plan summary after a pinned re-solve (`03` §4.4.7 step 3).
 */
async function replaceWaveCertificateAndPlan(
  db: DbClient,
  waveId: string,
  solved: ReturnType<typeof solveWavePlan>,
  pinnedCount: number,
  nowDb: number,
  demoBatchId: string | null,
): Promise<void> {
  const certJson = canonicalizeJson(solved.certificate);
  const chunks: string[] = [];
  for (let i = 0; i < certJson.length; i += CERT_CHUNK_MAX_CHARS) {
    chunks.push(certJson.slice(i, i + CERT_CHUNK_MAX_CHARS));
  }
  if (chunks.length === 0) chunks.push('{}');

  await db.execute('DELETE FROM wave_cert_chunk WHERE wave_id = ?', [waveId]);
  for (let i = 0; i < chunks.length; i++) {
    await db.execute(
      'INSERT INTO wave_cert_chunk (wave_id, chunk_no, body, demo_batch_id) VALUES (?, ?, ?, ?)',
      [waveId, i, chunks[i]!, demoBatchId],
    );
  }
  await db.execute(
    'UPDATE swap_wave SET input_digest = ?, plan_digest = ?, cert_sha256 = ?, cert_chunks = ?, cert_verified = 1, max_violation = ?, residual_arcs = ?, optimal_obj60 = ?, greedy_obj60 = ?, optimal_cash60 = ?, greedy_cash60 = ?, expedite_count = ?, pinned_count = ?, updated_at = ?, version = version + 1 WHERE wave_id = ?',
    [
      solved.inputDigest,
      solved.planDigest,
      solved.verification.certSha256,
      chunks.length,
      solved.verification.maxViolation,
      solved.verification.residualArcsChecked,
      solved.optimalObj60,
      solved.greedy.greedyObj60,
      solved.optimalCash60,
      solved.greedy.greedyCash60,
      solved.expediteCount,
      pinnedCount,
      nowDb,
      waveId,
    ],
  );
}

/**
 * Full `commit-wave` implementation (`03` §4.4.7, `04` §5.2, T-APP-WAVE-05..06, T-APP-JSM-01..04).
 */
export async function commitWave(
  deps: WaveCommitDeps,
  params: {
    waveId: string;
    planDigest: string;
    actorAaid: string;
    channel: CustodyChannel;
    idempotencyKey?: string;
    permittedCages?: ReadonlySet<string>;
    assertWaveCagesEditable?: (waveId: string) => Promise<void>;
    existingJiraIssueKey?: string | null;
    nowDbMs?: number;
  },
): Promise<CommitWaveResult> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  // P-IDEMP check (`02` §3.4)
  const effectiveIdemKey =
    params.idempotencyKey ??
    sha256Hex(
      canonicalizeJson({
        waveId: params.waveId,
        planDigest: params.planDigest,
        bucket60s: Math.floor(nowDb / 60_000),
      }),
    );
  const idemHash = computeIdempotencyHash('commit-wave', params.actorAaid, effectiveIdemKey);
  const existingIdem = await getIdempotencyRecord(db, idemHash, nowDb);
  if (existingIdem) {
    const parsed = JSON.parse(existingIdem) as CommitWaveResult;
    return { ...parsed, replayed: true };
  }

  const wave = await getWaveById(db, params.waveId);
  if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${params.waveId} not found`);

  const isResume = wave.status === 'COMMITTING';
  if (wave.status !== 'PLANNED' && !isResume) {
    throw new HotswapError(
      'E_STALE_PLAN',
      `Wave ${params.waveId} cannot be committed from status ${wave.status}`,
      { status: wave.status },
    );
  }
  if (!isResume && Number(wave.expires_at) > 0 && nowDb > Number(wave.expires_at)) {
    throw new HotswapError('E_STALE_PLAN', `Wave ${params.waveId} plan has expired; re-plan required`);
  }
  // Verify planDigest on fresh commits AND unmodified COMMITTING resumes (allow digest change only if resume follows pinned re-solve)
  if (String(wave.plan_digest) !== params.planDigest && !(isResume && Number(wave.pinned_count) > 0)) {
    throw new HotswapError('E_STALE_PLAN', `planDigest mismatch for wave ${params.waveId}`);
  }

  // INV-08: Verify stored dual certificate before committing
  const loadedCert = await loadVerifiedWaveCertJson(db, params.waveId);
  if (!loadedCert.ok || !loadedCert.certJson) {
    throw new HotswapError('E_CERT_INVALID', `Stored wave certificate invalid: ${loadedCert.reason ?? 'missing'}`);
  }
  let parsedCert: DualCertificateV1;
  try {
    parsedCert = JSON.parse(loadedCert.certJson) as DualCertificateV1;
  } catch {
    throw new HotswapError('E_CERT_INVALID', 'Stored wave certificate JSON is corrupt');
  }
  const certCheck = verifyDualCertificate(parsedCert);
  if (!certCheck.verified || certCheck.maxViolation !== 0) {
    throw new HotswapError('E_CERT_INVALID', 'Dual certificate verification failed (INV-08)', {
      maxViolation: certCheck.maxViolation,
    });
  }
  // ARM-11: Verify stored certificate inputDigest matches the wave row before committing
  if (parsedCert.inputDigest !== String(wave.input_digest)) {
    throw new HotswapError('E_CERT_INVALID', 'Stored dual certificate inputDigest does not match swap_wave.input_digest (ARM-11)', {
      certInputDigest: parsedCert.inputDigest,
      waveInputDigest: String(wave.input_digest),
    });
  }

  // Stage-B authorization on waveCages(W) BEFORE any mutation
  if (params.assertWaveCagesEditable) {
    await params.assertWaveCagesEditable(params.waveId);
  }

  // ARM-4 (AB-03): Acquire epoch-fenced commit lease on PLANNED -> COMMITTING or expired COMMITTING resume
  const commitOwner = generateUlid({ nowMs: () => nowDb }, prng);
  if (!isResume) {
    const casCommit = await db.execute(
      "UPDATE swap_wave SET status = 'COMMITTING', commit_lease_owner = ?, commit_lease_until = ?, commit_lease_epoch = commit_lease_epoch + 1, version = version + 1, updated_at = ? WHERE wave_id = ? AND status = 'PLANNED' AND version = ?",
      [commitOwner, nowDb + COMMIT_LEASE_MS, nowDb, params.waveId, Number(wave.version)],
    );
    if (casCommit.affectedRows !== 1) {
      throw new HotswapError('E_CONFLICT_CAS', `Concurrent commit detected on wave ${params.waveId}`);
    }
  } else {
    const resumeLease = await db.execute(
      "UPDATE swap_wave SET commit_lease_owner = ?, commit_lease_until = ?, commit_lease_epoch = commit_lease_epoch + 1, version = version + 1, updated_at = ? WHERE wave_id = ? AND status = 'COMMITTING' AND (commit_lease_owner IS NULL OR commit_lease_until < ?)",
      [commitOwner, nowDb + COMMIT_LEASE_MS, nowDb, params.waveId, nowDb],
    );
    if (resumeLease.affectedRows !== 1) {
      throw new HotswapError(
        'E_CONFLICT_BUSY',
        `Another commit attempt holds an active commit lease on wave ${params.waveId}; retry shortly`,
        { waveId: params.waveId },
      );
    }
  }

  const leaseRows = await db.query<{ commit_lease_epoch: number }>(
    'SELECT commit_lease_epoch FROM swap_wave WHERE wave_id = ? AND commit_lease_owner = ? LIMIT 1',
    [params.waveId, commitOwner],
  );
  if (leaseRows.length !== 1) {
    throw new HotswapError('E_LEASE_LOST', `Lost commit lease on wave ${params.waveId}`);
  }
  const commitEpoch = Number(leaseRows[0]!.commit_lease_epoch ?? 0);

  const releaseCommitLeaseBestEffort = async () => {
    await db
      .execute(
        'UPDATE swap_wave SET commit_lease_owner = NULL, commit_lease_until = 0 WHERE wave_id = ? AND commit_lease_owner = ? AND commit_lease_epoch = ?',
        [params.waveId, commitOwner, commitEpoch],
      )
      .catch(() => undefined);
  };

  // Step 1: Atomic slot ownership claims (B3) — preserve slots already claimed by this wave (crash-resume)
  let assignments = await listWaveAttempt0Assignments(db, params.waveId);
  const activeSlotPaths = assignments
    .filter((a) => a.scan_state !== 'RELEASED')
    .map((a) => String(a.slot_path));

  const alreadyClaimedRows =
    activeSlotPaths.length > 0
      ? await db.queryLimited<{ slot_path: string }>(
          `SELECT slot_path FROM topo_slot WHERE claim_wave_id = ? AND slot_path IN ${buildInPlaceholders(activeSlotPaths.length)} LIMIT ?`,
          [params.waveId, ...activeSlotPaths],
          activeSlotPaths.length,
        )
      : [];
  const alreadyClaimedSet = new Set(alreadyClaimedRows.map((r) => String(r.slot_path)));
  const needClaim = activeSlotPaths.filter((p) => !alreadyClaimedSet.has(p));

  const claimRes = needClaim.length > 0 ? await claimSlotsForWave(db, params.waveId, needClaim) : { won: [], lost: [] };
  const wonSlots = new Set<string>([...alreadyClaimedSet, ...claimRes.won]);

  // Mark slots lost to concurrent waves as RELEASED(SLOT_CLAIMED_ELSEWHERE) (`03` §4.4.7 step 1, T-APP-WAVE-06)
  if (claimRes.lost.length > 0) {
    await db.execute(
      `UPDATE swap_assignment SET scan_state = 'RELEASED', exception_code = 'SLOT_CLAIMED_ELSEWHERE', version = version + 1 WHERE wave_id = ? AND attempt = 0 AND slot_path IN ${buildInPlaceholders(claimRes.lost.length)} AND scan_state = 'PLANNED'`,
      [params.waveId, ...claimRes.lost],
    );
  }

  // M1: Never create an empty 0-slot ACTIVE Jira issue when 100% of slot claims were lost to concurrent waves
  if (wonSlots.size === 0) {
    await db.execute(
      "UPDATE swap_wave SET status = 'CANCELLED', version = version + 1, updated_at = ? WHERE wave_id = ? AND status = 'COMMITTING'",
      [nowDb, params.waveId],
    );
    throw new HotswapError(
      'E_CONFLICT_CAS',
      `All faulted slots in wave ${params.waveId} were already claimed by concurrent waves`,
      { lostSlots: claimRes.lost },
    );
  }

  // Supersede any prior wave's EXPEDITE_PENDING rows on won slots (`03` §4.4.7 step 1)
  // ARM-4 (`AGY-B H4`): Snapshot exact superseded rows so J0/J3 403 compensation restores them cleanly!
  let supersededExpedites: Array<{ wave_id: string; slot_path: string; attempt: number }> = [];
  if (wonSlots.size > 0) {
    const wonArr = [...wonSlots].sort(compareAscii);
    supersededExpedites = await db.queryLimited<{ wave_id: string; slot_path: string; attempt: number }>(
      `SELECT wave_id, slot_path, attempt FROM swap_assignment WHERE wave_id <> ? AND slot_path IN ${buildInPlaceholders(wonArr.length)} AND scan_state = 'EXPEDITE_PENDING' LIMIT ?`,
      [params.waveId, ...wonArr],
      500,
    );
    if (supersededExpedites.length > 0) {
      await db.execute(
        `UPDATE swap_assignment SET scan_state = 'RELEASED', exception_code = 'EXPEDITE_SUPERSEDED', version = version + 1 WHERE wave_id <> ? AND slot_path IN ${buildInPlaceholders(wonArr.length)} AND scan_state = 'EXPEDITE_PENDING'`,
        [params.waveId, ...wonArr],
      );
    }
  }

  const restoreSupersededExpedites = async () => {
    for (const row of supersededExpedites) {
      await db.execute(
        "UPDATE swap_assignment SET scan_state = 'EXPEDITE_PENDING', exception_code = NULL, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'RELEASED' AND exception_code = 'EXPEDITE_SUPERSEDED'",
        [row.wave_id, row.slot_path, row.attempt],
      );
    }
  };

  let latestCertSummary = {
    verified: certCheck.verified,
    maxViolation: certCheck.maxViolation,
    residualArcsChecked: certCheck.residualArcsChecked,
    certSha256: certCheck.certSha256,
    pinned: Number(wave.pinned_count),
  };

  // If any slot was lost, immediately re-solve over remaining won slots (pinned re-solve, T-APP-WAVE-06)
  if (claimRes.lost.length > 0 && wonSlots.size > 0) {
    const ctx = await loadPlanningContextFromDb(db, { permittedCages: params.permittedCages, nowDbMs: nowDb });
    const wonSlotRows: TopoSlotRow[] = [];
    for (const sp of [...wonSlots].sort(compareAscii)) {
      const s = await getSlotByPath(db, sp);
      if (s) wonSlotRows.push(s);
    }
    const solverFaults = await buildSolverFaultsForSlots(db, ctx, wonSlotRows, wave.spare_cap_mode, nowDb);
    const reSolved = solveWavePlan(buildSolverInputFromContext(ctx, { mode: wave.spare_cap_mode, faults: solverFaults }));
    if (!reSolved.verification.verified || reSolved.verification.maxViolation !== 0) {
      throw new HotswapError('E_CERT_INVALID', 'Re-solved wave after slot claim loss failed certification');
    }
    await replaceWaveCertificateAndPlan(db, params.waveId, reSolved, 0, nowDb, wave.demo_batch_id);
    for (const a of reSolved.assignments) {
      await db.execute(
        "UPDATE swap_assignment SET assign_kind = ?, assigned_serial = ?, source_cage_id = ?, eta_min = ?, edge_obj60 = ?, edge_cash60 = ?, plan_digest = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = 0 AND scan_state = 'PLANNED'",
        [
          a.kind,
          a.serial ?? null,
          a.sourceCage ?? null,
          a.etaMin,
          a.edgeObj60,
          a.edgeCash60,
          reSolved.planDigest,
          params.waveId,
          a.slotPath,
        ],
      );
    }
    latestCertSummary = {
      verified: reSolved.verification.verified,
      maxViolation: reSolved.verification.maxViolation,
      residualArcsChecked: reSolved.verification.residualArcsChecked,
      certSha256: reSolved.verification.certSha256,
      pinned: 0,
    };
  }

  // Step 2 & 3: Per-source-cage batched RESERVE blocks with pinned re-solve (max 3 rounds)
  let rounds = 0;
  let pinnedCount = Number(wave.pinned_count);

  for (let round = 1; round <= MAX_PINNED_RESOLVE_ROUNDS; round++) {
    rounds = round;
    assignments = await listWaveAttempt0Assignments(db, params.waveId);
      // Accept BOTH PLANNED and HOLD (when approving a Two-Person Rule dispatch hold -> RESERVED!)
      const pendingSpares = assignments.filter(
        (a) =>
          a.assign_kind === 'SPARE' &&
          (a.scan_state === 'PLANNED' || a.scan_state === 'HOLD') &&
          a.assigned_serial &&
          a.source_cage_id &&
          wonSlots.has(String(a.slot_path)),
      );
    if (pendingSpares.length === 0) break;

    // Group by source_cage_id in canonical ASCII order (1 batched RESERVE block per cage -> Class M2)
    const byCage = new Map<string, SwapAssignmentRow[]>();
    for (const a of pendingSpares) {
      const cage = String(a.source_cage_id);
      const list = byCage.get(cage) ?? [];
      list.push(a);
      byCage.set(cage, list);
    }

    const failedSlots: string[] = [];
    for (const cageId of [...byCage.keys()].sort(compareAscii)) {
      const cageAssignments = byCage.get(cageId)!;
      const serials = cageAssignments.map((a) => String(a.assigned_serial));
      const unitRows = await db.queryLimited<{
        serial: string;
        version: number;
        state: string;
        location_ref: string;
        pending_intent: string | null;
      }>(
        `SELECT serial, version, state, location_ref, pending_intent FROM serial_unit WHERE serial IN ${buildInPlaceholders(serials.length)} LIMIT ?`,
        serials,
        serials.length,
      );
      const unitMap = new Map(unitRows.map((u) => [String(u.serial), u]));

      const alreadyReservedForThisWave: SwapAssignmentRow[] = [];
      const needReserve: Array<{ assign: SwapAssignmentRow; unit: typeof unitRows[number] }> = [];
      let cageHasConflict = false;

      for (const a of cageAssignments) {
        const sn = String(a.assigned_serial);
        const u = unitMap.get(sn);
        // Crash-resume idempotence (`03` §4.4.7 step 2, T-APP-WAVE-05):
        // Serial already at resv:<C>:<W> counts as already reserved -> ZERO CAS issued!
        if (u && u.state === 'RESERVED' && u.location_ref === `resv:${cageId}:${params.waveId}`) {
          alreadyReservedForThisWave.push(a);
        } else if (
          u &&
          u.state === 'SPARE_AVAIL' &&
          u.location_ref === `cage:${cageId}` &&
          u.pending_intent === null
        ) {
          needReserve.push({ assign: a, unit: u });
        } else {
          cageHasConflict = true;
        }
      }

      // Project already-reserved rows (crash-resume recovery)
      if (alreadyReservedForThisWave.length > 0) {
        const resSlots = alreadyReservedForThisWave.map((a) => String(a.slot_path));
        await db.execute(
          `UPDATE swap_assignment SET scan_state = 'RESERVED', version = version + 1 WHERE wave_id = ? AND attempt = 0 AND slot_path IN ${buildInPlaceholders(resSlots.length)} AND scan_state IN ('PLANNED', 'HOLD')`,
          [params.waveId, ...resSlots],
        );
        await db.execute(
          `UPDATE topo_slot SET slot_state = 'SWAP_IN_PROGRESS', version = version + 1, updated_at = ? WHERE slot_path IN ${buildInPlaceholders(resSlots.length)} AND claim_wave_id = ? AND slot_state = 'FAULTED'`,
          [nowDb, ...resSlots, params.waveId],
        );
      }

      if (cageHasConflict) {
        for (const a of cageAssignments) {
          if (!alreadyReservedForThisWave.includes(a)) {
            failedSlots.push(String(a.slot_path));
          }
        }
        continue;
      }

      if (needReserve.length === 0) continue;

      const moveItems: MoveExecutionItem[] = needReserve.map(({ assign, unit }) => ({
        serial: String(assign.assigned_serial),
        expectedVersion: Number(unit.version),
        fromState: 'SPARE_AVAIL',
        toState: 'RESERVED',
        fromLoc: `cage:${cageId}`,
        toLoc: `resv:${cageId}:${params.waveId}`,
        eventType: 'RESERVE',
      }));

      try {
        const resSlots = needReserve.map(({ assign }) => String(assign.slot_path));
        await executeCustodyMove(db, {
          intentId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'RESERVE',
          channel: params.channel,
          actorAaid: params.actorAaid,
          waveId: params.waveId,
          items: moveItems,
          routingContext: { homeCageOfSlot: () => undefined },
          signer: deps.signer,
          nowDbMs: nowDb,
          demoBatchId: wave.demo_batch_id,
          projectionSpec: {
            kind: 'WAVE_RESERVE',
            waveId: params.waveId,
            slotPaths: resSlots,
          },
          onProjections: async () => {
            await db.execute(
              `UPDATE swap_assignment SET scan_state = 'RESERVED', version = version + 1 WHERE wave_id = ? AND attempt = 0 AND slot_path IN ${buildInPlaceholders(resSlots.length)} AND scan_state IN ('PLANNED', 'HOLD')`,
              [params.waveId, ...resSlots],
            );
            await db.execute(
              `UPDATE topo_slot SET slot_state = 'SWAP_IN_PROGRESS', version = version + 1, updated_at = ? WHERE slot_path IN ${buildInPlaceholders(resSlots.length)} AND claim_wave_id = ? AND slot_state = 'FAULTED'`,
              [nowDb, ...resSlots, params.waveId],
            );
          },
        });
      } catch (err) {
        if (err instanceof HotswapError && err.code === 'E_CONFLICT_CAS') {
          for (const { assign } of needReserve) {
            failedSlots.push(String(assign.slot_path));
          }
        } else {
          throw err;
        }
      }
    }

    if (failedSlots.length === 0) break;

    if (round >= MAX_PINNED_RESOLVE_ROUNDS) {
      // Max rounds reached -> remaining unreserved slots become EXPEDITE_PENDING (`03` §4.4.7 step 3)
      await db.execute(
        `UPDATE swap_assignment SET assign_kind = 'EXPEDITE_RMA', assigned_serial = NULL, source_cage_id = NULL, scan_state = 'EXPEDITE_PENDING', version = version + 1 WHERE wave_id = ? AND attempt = 0 AND slot_path IN ${buildInPlaceholders(failedSlots.length)} AND scan_state = 'PLANNED'`,
        [params.waveId, ...failedSlots],
      );
      break;
    }

    // Pinned re-solve over all won slots with already-RESERVED pairs pinned (`03` §4.4.7 step 3, INV-08, B9)
    const refreshed = await listWaveAttempt0Assignments(db, params.waveId);
    const reservedRows = refreshed.filter((a) => a.scan_state === 'RESERVED' && a.assigned_serial);
    const pinned: SolverPinned[] = reservedRows.map((a) => ({
      slotPath: String(a.slot_path),
      serial: String(a.assigned_serial),
    }));
    pinnedCount = pinned.length;

    // Subtract already-pinned reservations from each cage's `tech_cap_swaps` so pinned re-solve never oversubscribes (B9.1)
    const pinnedByCage = new Map<string, number>();
    for (const r of reservedRows) {
      if (r.source_cage_id) {
        const cid = String(r.source_cage_id);
        pinnedByCage.set(cid, (pinnedByCage.get(cid) ?? 0) + 1);
      }
    }

    const ctx = await loadPlanningContextFromDb(db, { permittedCages: params.permittedCages, nowDbMs: nowDb });
    const cageTechCapOverride = new Map<string, number>();
    for (const c of ctx.cages) {
      const cid = String(c.cage_id);
      cageTechCapOverride.set(cid, Math.max(0, Number(c.tech_cap_swaps) - (pinnedByCage.get(cid) ?? 0)));
    }

    const allWonSlotRows: TopoSlotRow[] = [];
    for (const sp of [...wonSlots].sort(compareAscii)) {
      const s = await getSlotByPath(db, sp);
      if (s) allWonSlotRows.push(s);
    }
    const solverFaults = await buildSolverFaultsForSlots(db, ctx, allWonSlotRows, wave.spare_cap_mode, nowDb);
    const reSolved = solveWavePlan(
      buildSolverInputFromContext(ctx, {
        mode: wave.spare_cap_mode,
        faults: solverFaults,
        pinned,
        cageTechCapOverride,
      }),
    );
    if (!reSolved.verification.verified || reSolved.verification.maxViolation !== 0) {
      throw new HotswapError('E_CERT_INVALID', 'Pinned re-solve failed dual certificate verification (INV-08)');
    }
    await replaceWaveCertificateAndPlan(db, params.waveId, reSolved, pinnedCount, nowDb, wave.demo_batch_id);

    // Update ALL unpinned PLANNED assignments (including previously-EXPEDITE_RMA rows that changed) so rows match DualCertificateV1 (B9.2)
    const pinnedSlotSet = new Set(pinned.map((p) => p.slotPath));
    for (const a of reSolved.assignments) {
      if (pinnedSlotSet.has(a.slotPath)) continue;
      await db.execute(
        "UPDATE swap_assignment SET assign_kind = ?, assigned_serial = ?, source_cage_id = ?, eta_min = ?, edge_obj60 = ?, edge_cash60 = ?, plan_digest = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = 0 AND scan_state = 'PLANNED'",
        [
          a.kind,
          a.serial ?? null,
          a.sourceCage ?? null,
          a.etaMin,
          a.edgeObj60,
          a.edgeCash60,
          reSolved.planDigest,
          params.waveId,
          a.slotPath,
        ],
      );
    }
    latestCertSummary = {
      verified: reSolved.verification.verified,
      maxViolation: reSolved.verification.maxViolation,
      residualArcsChecked: reSolved.verification.residualArcsChecked,
      certSha256: reSolved.verification.certSha256,
      pinned: pinnedCount,
    };
  }

  // Transition any PLANNED/HOLD EXPEDITE_RMA rows to EXPEDITE_PENDING
  await db.execute(
    "UPDATE swap_assignment SET scan_state = 'EXPEDITE_PENDING', version = version + 1 WHERE wave_id = ? AND attempt = 0 AND assign_kind = 'EXPEDITE_RMA' AND scan_state IN ('PLANNED', 'HOLD')",
    [params.waveId],
  );

  const finalAssigns = await listWaveAttempt0Assignments(db, params.waveId);
  const reservedCount = finalAssigns.filter((a) => a.scan_state === 'RESERVED').length;
  const expediteCount = finalAssigns.filter((a) => a.scan_state === 'EXPEDITE_PENDING').length;

  // Step 4: Tiered JSM wave request creation (`J0–J4`, `03` §4.4.7, T-APP-JSM-01..04, ARM-4 JQL dedupe)
  // NEVER sends `raiseOnBehalfOf`!
  const cfg = await getAppConfigV1(deps.kvs);
  const opsProjectKey = cfg?.opsProjectKey ?? 'OPS';
  const jira = new JiraRestClient(deps.jiraAsUser, { maxCalls: COMMIT_WAVE_MAX_JIRA_CALLS });
  const { waveCages, remoteHandsAaids } = await computeWaveRemoteHands(db, params.waveId);

  const summary = `HOTSWAP Wave ${params.waveId.slice(0, 10)} — ${reservedCount} spare swap(s), ${expediteCount} expedite(s)`;
  const description = [
    `Wave ID: ${params.waveId}`,
    `Reserved swaps: ${reservedCount} | Expedite RMAs: ${expediteCount} | Pinned: ${pinnedCount}`,
    `Certificate SHA-256: ${latestCertSummary.certSha256} (verified=${latestCertSummary.verified}, maxViolation=${latestCertSummary.maxViolation})`,
  ].join('\n');

  let jiraIssueKey = wave.jira_issue_key
    ? String(wave.jira_issue_key)
    : params.existingJiraIssueKey
      ? String(params.existingJiraIssueKey)
      : '';
  let jsmTier: 'J0' | 'J1' | 'J2' = 'J1';
  let needParticipantsSync = false;
  let participantsSyncEnqueued = false;

  // ARM-4 (`AB-03`): On COMMITTING resume with no persisted jira_issue_key, de-duplicate via JQL on
  // `issue.property[hotswap_dcim].waveId` BEFORE creating a Jira issue so retry-after-crash never duplicates tickets!
  if (!jiraIssueKey && isResume) {
    const dedupeJql = `project = "${opsProjectKey}" AND issue.property[hotswap_dcim].waveId = "${params.waveId}"`;
    const found = await jira.searchIssuesJql(dedupeJql, 5).catch(() => ({ ok: false as const, status: 500, issues: [] }));
    if (found.ok && found.issues.length > 0 && found.issues[0]?.key) {
      jiraIssueKey = found.issues[0].key;
    }
  }

  let createdFreshIssue = false;
  if (!jiraIssueKey) {
    const useJsm = Boolean(cfg?.jsmAvailable && cfg.serviceDeskId && cfg.waveRequestTypeId);
    if (!useJsm) {
      // J0: JSM absent -> standard Jira issue
      jsmTier = 'J0';
      const r0 = await jira.createJiraIssue({
        projectKey: opsProjectKey,
        summary,
        descriptionText: description,
        labels: ['hotswap-wave'],
      });
      if (r0.ok && r0.issueKey) {
        jiraIssueKey = r0.issueKey;
        createdFreshIssue = true;
      } else if (r0.status === 403) {
        await releaseReservedAssignmentsForWave(deps, {
          waveId: params.waveId,
          actorAaid: params.actorAaid,
          channel: params.channel,
          targetScanState: 'PLANNED',
          exceptionCode: null,
          nowDb,
        });
        await restoreSupersededExpedites();
        // B9.3: revert EXPEDITE_PENDING -> PLANNED identically to J3
        await db.execute(
          "UPDATE swap_assignment SET scan_state = 'PLANNED', version = version + 1 WHERE wave_id = ? AND attempt = 0 AND scan_state = 'EXPEDITE_PENDING'",
          [params.waveId],
        );
        await db.execute(
          "UPDATE swap_wave SET status = 'PLANNED', commit_lease_owner = NULL, commit_lease_until = 0, version = version + 1, updated_at = ? WHERE wave_id = ? AND status = 'COMMITTING'",
          [nowDb, params.waveId],
        );
        throw new HotswapError(
          'E_JSM_CREATE_FORBIDDEN',
          `Caller lacks permission to create wave issue on ${opsProjectKey}`,
          {
            projectKey: opsProjectKey,
            remediation: `Grant this user issue creation permission on ${opsProjectKey}, then retry commit-wave`,
          },
        );
      } else {
        // J4 transient error -> stays COMMITTING, release commit lease immediately for fast retry
        await releaseCommitLeaseBestEffort();
        throw new HotswapError(
          r0.status === 429 ? 'E_RATE_LIMITED' : 'E_INTERNAL',
          `Transient Jira issue creation failure (${r0.status}); wave remains COMMITTING for idempotent retry`,
          { status: r0.status },
        );
      }
    } else {
      // J1: asUser POST /rest/servicedeskapi/request WITH requestParticipants (NO raiseOnBehalfOf)
      const r1 = await jira.createJsmRequest({
        serviceDeskId: cfg!.serviceDeskId!,
        requestTypeId: cfg!.waveRequestTypeId!,
        summary,
        description,
        requestParticipants: remoteHandsAaids,
      });

      if (r1.ok && r1.issueKey) {
        jsmTier = 'J1';
        jiraIssueKey = r1.issueKey;
        createdFreshIssue = true;
        await jira.addIssueLabels(jiraIssueKey, ['hotswap-wave']).catch(() => undefined);
      } else if (r1.status === 400 || r1.status === 403) {
        // J2: retry WITHOUT requestParticipants (enqueue SYNC_PORTAL_PARTICIPANTS *after* ACTIVE + jira_issue_key commit, B8)
        const r2 = await jira.createJsmRequest({
          serviceDeskId: cfg!.serviceDeskId!,
          requestTypeId: cfg!.waveRequestTypeId!,
          summary,
          description,
        });
        if (r2.ok && r2.issueKey) {
          jsmTier = 'J2';
          jiraIssueKey = r2.issueKey;
          createdFreshIssue = true;
          await jira.addIssueLabels(jiraIssueKey, ['hotswap-wave']).catch(() => undefined);
          needParticipantsSync = true;
        } else if (r2.status === 403) {
          // J3: synchronous compensation -> RELEASE blocks, restore superseded expedites, clear claims, COMMITTING -> PLANNED, E_JSM_CREATE_FORBIDDEN
          await releaseReservedAssignmentsForWave(deps, {
            waveId: params.waveId,
            actorAaid: params.actorAaid,
            channel: params.channel,
            targetScanState: 'PLANNED',
            exceptionCode: null,
            nowDb,
          });
          await restoreSupersededExpedites();
          await db.execute(
            "UPDATE swap_assignment SET scan_state = 'PLANNED', version = version + 1 WHERE wave_id = ? AND attempt = 0 AND scan_state = 'EXPEDITE_PENDING'",
            [params.waveId],
          );
          await db.execute(
            "UPDATE swap_wave SET status = 'PLANNED', commit_lease_owner = NULL, commit_lease_until = 0, version = version + 1, updated_at = ? WHERE wave_id = ? AND status = 'COMMITTING'",
            [nowDb, params.waveId],
          );
          throw new HotswapError(
            'E_JSM_CREATE_FORBIDDEN',
            `Caller lacks customer/agent permission to create a JSM request on ${opsProjectKey}`,
            {
              projectKey: opsProjectKey,
              remediation: `Grant this user customer access or the JSM agent role on ${opsProjectKey}, then retry commit-wave`,
            },
          );
        } else if (r2.status === 400) {
          // J2b: Some JSM Request Types omit `description` from the portal form -> retry with `summary` only,
          // and if JSM still rejects the Request Type schema (400), degrade cleanly to J0 Jira Ops issue creation.
          const r2b = await jira.createJsmRequest({
            serviceDeskId: cfg!.serviceDeskId!,
            requestTypeId: cfg!.waveRequestTypeId!,
            summary,
          });
          if (r2b.ok && r2b.issueKey) {
            jsmTier = 'J2';
            jiraIssueKey = r2b.issueKey;
            createdFreshIssue = true;
            await jira.addIssueLabels(jiraIssueKey, ['hotswap-wave']).catch(() => undefined);
            needParticipantsSync = true;
          } else if (r2b.status === 400) {
            const r0Fallback = await jira.createJiraIssue({
              projectKey: opsProjectKey,
              summary,
              descriptionText: description,
              labels: ['hotswap-wave'],
            });
            if (r0Fallback.ok && r0Fallback.issueKey) {
              jsmTier = 'J0';
              jiraIssueKey = r0Fallback.issueKey;
              createdFreshIssue = true;
            } else {
              await releaseCommitLeaseBestEffort();
              throw new HotswapError(
                r0Fallback.status === 429 ? 'E_RATE_LIMITED' : 'E_INTERNAL',
                `JSM request (400: ${r2b.errorBody ?? r2.errorBody ?? 'bad request'}) and J0 fallback (${r0Fallback.status}: ${r0Fallback.errorBody ?? 'failed'}) failed; wave remains COMMITTING for idempotent retry`,
                { status: r0Fallback.status, jsmError: r2b.errorBody ?? r2.errorBody },
              );
            }
          } else {
            await releaseCommitLeaseBestEffort();
            throw new HotswapError(
              r2b.status === 429 ? 'E_RATE_LIMITED' : 'E_INTERNAL',
              `Transient JSM request creation failure (${r2b.status}${r2b.errorBody ? `: ${r2b.errorBody}` : ''}); wave remains COMMITTING for idempotent retry`,
              { status: r2b.status },
            );
          }
        } else {
          // J4: 5xx / 429 / other transient -> leave COMMITTING, release commit lease
          await releaseCommitLeaseBestEffort();
          throw new HotswapError(
            r2.status === 429 ? 'E_RATE_LIMITED' : 'E_INTERNAL',
            `Transient JSM request creation failure (${r2.status}${r2.errorBody ? `: ${r2.errorBody}` : ''}); wave remains COMMITTING for idempotent retry`,
            { status: r2.status },
          );
        }
      } else {
        // J4: 5xx / 429 on J1 -> leave COMMITTING for idempotent retry / 10-min reaper revert
        await releaseCommitLeaseBestEffort();
        throw new HotswapError(
          r1.status === 429 ? 'E_RATE_LIMITED' : 'E_INTERNAL',
          `Transient JSM request creation failure (${r1.status}${r1.errorBody ? `: ${r1.errorBody}` : ''}); wave remains COMMITTING for idempotent retry`,
          { status: r1.status },
        );
      }
    }
  }

  // Stamp `hotswap_dcim` entity property with `waveId` so crash-resume JQL deduplication finds this exact ticket (`ARM-4`)
  if (createdFreshIssue && jiraIssueKey) {
    await jira
      .putIssueProperty(jiraIssueKey, 'hotswap_dcim', {
        v: 1,
        waveId: params.waveId,
        ackState: 'NONE',
        deltaSeq: 0,
        cageId: waveCages[0] ?? 'SPC-Z',
        pendingCount: 0,
        bundleParts: 0,
        bundleSha256: '0'.repeat(64),
        updatedAt: nowDb,
      })
      .catch(() => undefined);
  }

  // Transition COMMITTING -> ACTIVE fenced on `(commit_lease_owner, commit_lease_epoch)` (`ARM-4`)
  // Persist jira_issue_key FIRST so async SYNC_PORTAL_PARTICIPANTS worker sees ACTIVE + jira_issue_key (B8)
  const activateRes = await db.execute(
    "UPDATE swap_wave SET status = 'ACTIVE', jira_issue_key = ?, jira_project_key = ?, commit_lease_owner = NULL, commit_lease_until = 0, version = version + 1, updated_at = ? WHERE wave_id = ? AND status = 'COMMITTING' AND commit_lease_owner = ? AND commit_lease_epoch = ?",
    [jiraIssueKey, opsProjectKey, nowDb, params.waveId, commitOwner, commitEpoch],
  );
  if (activateRes.affectedRows !== 1) {
    throw new HotswapError(
      'E_LEASE_LOST',
      `Lost commit lease (epoch=${commitEpoch}) on wave ${params.waveId} before COMMITTING -> ACTIVE`,
    );
  }

  if (needParticipantsSync) {
    // Enqueue single idempotent SYNC_PORTAL_PARTICIPANTS via audited allowlist (`04` §5.5 item 7) AFTER ACTIVE commit
    const enq = await enqueueCoalescedFromMcp(
      db,
      'SYNC_PORTAL_PARTICIPANTS',
      { waveId: params.waveId },
      {
        coalesceKey: `sync_participants:${params.waveId}`,
        createdBy: params.actorAaid,
        demoBatchId: wave.demo_batch_id,
        nowDbMs: nowDb,
        prng,
        queue: deps.mcpQueue,
      },
    );
    participantsSyncEnqueued = enq.enqueued;
  }

  await emitUiHint(db, deps.realtime, 'WAVE_COMMITTED', { waveId: params.waveId }, { nowDbMs: nowDb, prng });

  const result: CommitWaveResult = {
    waveId: params.waveId,
    status: 'ACTIVE',
    jiraIssueKey,
    jsmTier,
    participantsSyncEnqueued,
    reserved: reservedCount,
    expedites: expediteCount,
    rounds,
    pinnedCount,
    certificate: latestCertSummary,
  };

  await putIdempotencyRecord(db, {
    idemHash,
    tool: 'commit-wave',
    responseJson: JSON.stringify(result),
    nowDbMs: nowDb,
  });

  return result;
}

/**
 * Executes certified `retry_plan` for one slot of an `ACTIVE` wave (`04` §5.2 `reserve-spare`, T-APP-WAVE-01..04).
 * Uses write-then-fence (`02` §3.3.4) to linearize cleanly against concurrent `ACTIVE -> VERIFIED`.
 */
export async function reserveSpareFromRetryPlan(
  deps: Pick<WaveCommitDeps, 'db' | 'signer' | 'realtime' | 'prng'>,
  params: {
    waveId: string;
    slotPath: string;
    planDigest: string;
    actorAaid: string;
    channel: CustodyChannel;
    assertCagesEditable?: (cageIds: readonly string[]) => Promise<void>;
    nowDbMs?: number;
  },
): Promise<{
  slotPath: string;
  attempt: number;
  outcome: 'RESERVED' | 'EXPEDITE_PENDING';
  serial?: string;
  custody?: { cageId: string; seq: number; headHash: string };
}> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  // 1. Strict ACTIVE wave check BEFORE any custody legs (`T-APP-WAVE-01`)
  const wave = await getWaveById(db, params.waveId);
  if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${params.waveId} not found`);
  if (wave.status !== 'ACTIVE') {
    throw new HotswapError(
      'E_WAVE_NOT_ACTIVE',
      `reserve-spare only permitted on ACTIVE waves (wave ${params.waveId} is ${wave.status})`,
      { status: wave.status },
    );
  }

  // 2. Load & validate retry_plan matching planDigest (ORDER BY for_attempt DESC so for_attempt >= 2 works, B3)
  const planRows = await db.query<RetryPlanRow>(
    'SELECT wave_id, slot_path, for_attempt, reason, assign_kind, serial, source_cage_id, eta_min, edge_obj60, edge_cash60, input_digest, plan_digest, cert_sha256, cert_json, cert_verified, expires_at, consumed_at, version, created_at, demo_batch_id FROM retry_plan WHERE wave_id = ? AND slot_path = ? AND plan_digest = ? ORDER BY for_attempt DESC LIMIT 1',
    [params.waveId, params.slotPath, params.planDigest],
  );
  const plan = planRows[0];
  if (
    !plan ||
    String(plan.plan_digest) !== params.planDigest ||
    Number(plan.consumed_at) > 0 ||
    Number(plan.expires_at) <= nowDb
  ) {
    throw new HotswapError('E_STALE_PLAN', `No valid unexpired unconsumed retry_plan matching planDigest for ${params.slotPath}`);
  }

  // 3. INV-08: Independently re-verify retry_plan.cert_json BEFORE reserving (`T-APP-WAVE-03`)
  let cert: DualCertificateV1;
  try {
    cert = JSON.parse(String(plan.cert_json)) as DualCertificateV1;
  } catch {
    throw new HotswapError('E_CERT_INVALID', 'retry_plan certificate JSON is malformed');
  }
  const certCheck = verifyDualCertificate(cert);
  if (!certCheck.verified || certCheck.maxViolation !== 0 || certCheck.certSha256 !== String(plan.cert_sha256)) {
    throw new HotswapError('E_CERT_INVALID', 'retry_plan dual certificate verification failed (INV-08)', {
      maxViolation: certCheck.maxViolation,
    });
  }

  const slot = await getSlotByPath(db, params.slotPath);
  if (!slot) throw new HotswapError('E_NOT_FOUND', `Slot ${params.slotPath} not found`);
  if (slot.bay_state !== 'OK') {
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Cannot reserve spare into non-OK bay ${params.slotPath}`);
  }

  // Stage-B authz on home_cage_id(P) and source_cage_id
  const cagesToCheck = [String(slot.home_cage_id)];
  if (plan.source_cage_id) cagesToCheck.push(String(plan.source_cage_id));
  if (params.assertCagesEditable) {
    await params.assertCagesEditable(cagesToCheck);
  }

  // 4. Atomically consume retry_plan (rolled back if spare CAS fails before any custody commit, B4)
  const consumed = await consumeRetryPlanAtomic(db, {
    waveId: params.waveId,
    slotPath: params.slotPath,
    forAttempt: Number(plan.for_attempt),
    planDigest: params.planDigest,
    nowDbMs: nowDb,
  });
  if (!consumed) {
    throw new HotswapError('E_STALE_PLAN', 'retry_plan was concurrently consumed or expired');
  }

  let custodySummary: { cageId: string; seq: number; headHash: string } | undefined;
  const attempt = Number(plan.for_attempt);

  if (plan.assign_kind === 'SPARE' && plan.serial && plan.source_cage_id) {
    const sn = String(plan.serial);
    const srcCage = String(plan.source_cage_id);
    const unitRows = await db.query<{ version: number; state: string; location_ref: string; pending_intent: string | null }>(
      'SELECT version, state, location_ref, pending_intent FROM serial_unit WHERE serial = ? LIMIT 1',
      [sn],
    );
    const unit = unitRows[0];
    if (!unit || unit.state !== 'SPARE_AVAIL' || unit.location_ref !== `cage:${srcCage}` || unit.pending_intent !== null) {
      // Unconsume retry_plan so caller can re-plan for_attempt without permanent E_STALE_PLAN wedge (B4)
      await unconsumeRetryPlanAtomic(db, {
        waveId: params.waveId,
        slotPath: params.slotPath,
        forAttempt: attempt,
        expectedConsumedAt: nowDb,
      });
      throw new HotswapError('E_CONFLICT_CAS', `Spare ${sn} is no longer available in cage ${srcCage}`, {
        replan: true,
      });
    }

    try {
      const moveRes = await executeCustodyMove(db, {
        intentId: generateUlid({ nowMs: () => nowDb }, prng),
        kind: 'RESERVE',
        channel: params.channel,
        actorAaid: params.actorAaid,
        issueKey: wave.jira_issue_key,
        waveId: params.waveId,
        items: [
          {
            serial: sn,
            expectedVersion: Number(unit.version),
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: `cage:${srcCage}`,
            toLoc: `resv:${srcCage}:${params.waveId}`,
            eventType: 'RESERVE',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer: deps.signer,
        nowDbMs: nowDb,
        demoBatchId: wave.demo_batch_id,
      });
      custodySummary = { cageId: moveRes.cageId, seq: moveRes.seq, headHash: moveRes.headHash };
    } catch (err) {
      if (err instanceof HotswapError && err.code === 'E_CONFLICT_CAS') {
        await unconsumeRetryPlanAtomic(db, {
          waveId: params.waveId,
          slotPath: params.slotPath,
          forAttempt: attempt,
          expectedConsumedAt: nowDb,
        });
        throw new HotswapError('E_CONFLICT_CAS', `Concurrent reservation race on ${sn}; re-plan retry`, {
          replan: true,
        });
      }
      throw err;
    }
  }

  // Insert attempt = for_attempt, supersede prior EXPEDITE_PENDING (`T-APP-WAVE-04`), update slot
  const outcome: 'RESERVED' | 'EXPEDITE_PENDING' =
    plan.assign_kind === 'SPARE' ? 'RESERVED' : 'EXPEDITE_PENDING';

  await insertSwapAssignment(db, {
    wave_id: params.waveId,
    slot_path: params.slotPath,
    attempt,
    assign_kind: plan.assign_kind,
    pulled_serial_expected: slot.installed_sn ? String(slot.installed_sn) : null,
    pulled_serial_scanned: null,
    assigned_serial: plan.serial ? String(plan.serial) : null,
    installed_serial_scanned: null,
    substitution_of: null,
    source_cage_id: plan.source_cage_id ? String(plan.source_cage_id) : null,
    eta_min: Number(plan.eta_min),
    edge_obj60: Number(plan.edge_obj60),
    edge_cash60: Number(plan.edge_cash60),
    plan_digest: params.planDigest,
    scan_state: outcome,
    exception_code: null,
    scanned_by: null,
    pull_intent_id: null,
    custody_intent_id: null,
    installed_at: 0,
    verified_at: 0,
    verify_evidence: null,
    version: 0,
    demo_batch_id: wave.demo_batch_id,
  });

  // Supersede prior EXPEDITE_PENDING row on this slot (`02` §3.3.5 row 11, T-APP-WAVE-04)
  await db.execute(
    "UPDATE swap_assignment SET scan_state = 'RELEASED', exception_code = 'EXPEDITE_SUPERSEDED', version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt < ? AND scan_state = 'EXPEDITE_PENDING'",
    [params.waveId, params.slotPath, attempt],
  );

  if (outcome === 'RESERVED') {
    await db.execute(
      "UPDATE topo_slot SET slot_state = 'SWAP_IN_PROGRESS', claim_wave_id = ?, version = version + 1, updated_at = ? WHERE slot_path = ? AND slot_state = 'FAULTED' AND (claim_wave_id = ? OR claim_wave_id IS NULL)",
      [params.waveId, nowDb, params.slotPath, params.waveId],
    );
  }

  // 5. Write-then-fence linearization (`02` §3.3.4, T-PORTAL-12):
  // If wave transitioned to VERIFIED concurrently, compensate cleanly and return E_WAVE_NOT_ACTIVE!
  const fenced = await fenceWaveActive(db, params.waveId, nowDb);
  if (!fenced) {
    if (outcome === 'RESERVED' && plan.serial && plan.source_cage_id) {
      const sn = String(plan.serial);
      const srcCage = String(plan.source_cage_id);
      const uRows = await db.query<{ version: number; state: string; location_ref: string }>(
        'SELECT version, state, location_ref FROM serial_unit WHERE serial = ? LIMIT 1',
        [sn],
      );
      const u = uRows[0];
      if (u && u.state === 'RESERVED' && u.location_ref === `resv:${srcCage}:${params.waveId}`) {
        await executeCustodyMove(db, {
          intentId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'RELEASE',
          channel: params.channel,
          actorAaid: params.actorAaid,
          issueKey: wave.jira_issue_key,
          waveId: params.waveId,
          items: [
            {
              serial: sn,
              expectedVersion: Number(u.version),
              fromState: 'RESERVED',
              toState: 'SPARE_AVAIL',
              fromLoc: `resv:${srcCage}:${params.waveId}`,
              toLoc: `cage:${srcCage}`,
              eventType: 'RELEASE',
            },
          ],
          routingContext: { homeCageOfSlot: () => undefined },
          signer: deps.signer,
          nowDbMs: nowDb,
        });
      }
      await db.execute(
        "UPDATE topo_slot SET slot_state = 'FAULTED', claim_wave_id = NULL, version = version + 1, updated_at = ? WHERE slot_path = ? AND claim_wave_id = ? AND slot_state = 'SWAP_IN_PROGRESS'",
        [nowDb, params.slotPath, params.waveId],
      );
    }
    await db.execute(
      "UPDATE swap_assignment SET scan_state = 'RELEASED', exception_code = 'WAVE_NOT_ACTIVE', version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ?",
      [params.waveId, params.slotPath, attempt],
    );
    throw new HotswapError(
      'E_WAVE_NOT_ACTIVE',
      `Wave ${params.waveId} transitioned out of ACTIVE concurrently; reservation compensated cleanly`,
    );
  }

  await emitUiHint(
    db,
    deps.realtime,
    'SLOT_STATE_CHANGED',
    { waveId: params.waveId, slotPaths: [params.slotPath] },
    { nowDbMs: nowDb, prng },
  );

  return {
    slotPath: params.slotPath,
    attempt,
    outcome,
    ...(plan.serial ? { serial: String(plan.serial) } : {}),
    ...(custodySummary ? { custody: custodySummary } : {}),
  };
}

/**
 * Cancels a `PLANNED` or `ACTIVE` wave (`02` §3.3.4).
 * Refuses if any latest row is in `{PULLED_SCANNED, INSTALLED_SCANNED, EXCEPTION}`.
 */
export async function cancelWave(
  deps: Pick<WaveCommitDeps, 'db' | 'signer' | 'realtime' | 'prng'>,
  params: {
    waveId: string;
    actorAaid: string;
    channel: CustodyChannel;
    nowDbMs?: number;
  },
): Promise<{ waveId: string; status: 'CANCELLED'; releasedCount: number }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());

  const wave = await getWaveById(db, params.waveId);
  if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${params.waveId} not found`);
  if (wave.status !== 'PLANNED' && wave.status !== 'ACTIVE') {
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Cannot cancel wave in status ${wave.status}`);
  }

  const blocked = await db.query<{ slot_path: string; scan_state: ScanState }>(
    "SELECT a.slot_path, a.scan_state FROM swap_assignment a WHERE a.wave_id = ? AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = ? AND b.slot_path = a.slot_path) AND a.scan_state IN ('PULLED_SCANNED', 'INSTALLED_SCANNED', 'EXCEPTION', 'FAILED_DOA') LIMIT 1",
    [params.waveId, params.waveId],
  );
  if (blocked.length > 0) {
    throw new HotswapError(
      'E_ILLEGAL_TRANSITION',
      `Cannot cancel wave ${params.waveId}: slot ${blocked[0]!.slot_path} is already ${blocked[0]!.scan_state}`,
    );
  }

  // ARM-4 (`AGY-B H4`): Version-fenced CAS on swap_wave BEFORE releasing reservations so concurrent
  // commit/scan transitions fail cleanly with E_CONFLICT_CAS (and if crash occurs after CAS, reaper 4b cleans up!)
  const casCancel = await db.execute(
    "UPDATE swap_wave SET status = 'CANCELLED', commit_lease_owner = NULL, commit_lease_until = 0, version = version + 1, updated_at = ? WHERE wave_id = ? AND status = ? AND version = ?",
    [nowDb, params.waveId, wave.status, Number(wave.version)],
  );
  if (casCancel.affectedRows !== 1) {
    throw new HotswapError(
      'E_CONFLICT_CAS',
      `Concurrent modification detected while cancelling wave ${params.waveId}`,
    );
  }

  const releasedCount = await releaseReservedAssignmentsForWave(deps, {
    waveId: params.waveId,
    actorAaid: params.actorAaid,
    channel: params.channel,
    targetScanState: 'RELEASED',
    exceptionCode: 'WAVE_CANCELLED',
    nowDb,
  });

  await db.execute(
    "UPDATE swap_assignment SET scan_state = 'RELEASED', exception_code = 'WAVE_CANCELLED', version = version + 1 WHERE wave_id = ? AND scan_state IN ('PLANNED', 'HOLD', 'EXPEDITE_PENDING')",
    [params.waveId],
  );

  // Cancel any pending two-person dispatch approval holds tied to this wave
  await db.execute(
    "UPDATE dispatch_approval SET status = 'REJECTED', decided_by = ?, decided_at = ?, decision_reason = 'Wave cancelled', version = version + 1 WHERE wave_id = ? AND status = 'PENDING'",
    [params.actorAaid, nowDb, params.waveId],
  );

  await emitUiHint(db, deps.realtime, 'WAVE_CLOSED', { waveId: params.waveId }, { nowDbMs: nowDb, prng: deps.prng });
  return { waveId: params.waveId, status: 'CANCELLED', releasedCount };
}

/**
 * Transitions a `VERIFIED` wave to `CLOSED` (`02` §3.3.4, `02` §3.3.5 row 11, P-PRUNE Guard G5):
 * - Idempotent: returns `{ closed: false, expeditesHandedOff: 0 }` if already `CLOSED` or not `VERIFIED`.
 * - Re-checks `latestOpen(W) = ∅` before CAS `VERIFIED -> CLOSED`.
 * - Transitions latest `EXPEDITE_PENDING` assignments to `RELEASED(EXPEDITE_HANDED_OFF)`.
 * - Clears any remaining `topo_slot.claim_wave_id` claims and emits `WAVE_CLOSED`.
 */
export async function closeVerifiedWave(
  deps: { db: DbClient; realtime?: RealtimePublisherPort; prng?: PrngPort },
  params: { waveId: string; nowDbMs?: number },
): Promise<{ closed: boolean; expeditesHandedOff: number }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const wave = await getWaveById(db, params.waveId);
  if (!wave || wave.status !== 'VERIFIED') {
    return { closed: false, expeditesHandedOff: 0 };
  }

  const open = await queryLatestOpenAssignments(db, params.waveId);
  if (open.length > 0) {
    return { closed: false, expeditesHandedOff: 0 };
  }

  const upd = await db.execute(
    "UPDATE swap_wave SET status = 'CLOSED', updated_at = ?, version = version + 1 WHERE wave_id = ? AND status = 'VERIFIED' AND version = ?",
    [nowDb, params.waveId, wave.version],
  );
  if (upd.affectedRows !== 1) {
    return { closed: false, expeditesHandedOff: 0 };
  }

  // Transition latest EXPEDITE_PENDING rows -> RELEASED(EXPEDITE_HANDED_OFF) (`02` §3.3.4)
  const latestExpedites = await db.queryLimited<{ slot_path: string; attempt: number }>(
    "SELECT a.slot_path, a.attempt FROM swap_assignment a WHERE a.wave_id = ? AND a.scan_state = 'EXPEDITE_PENDING' AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = ? AND b.slot_path = a.slot_path) LIMIT ?",
    [params.waveId, params.waveId],
    500,
  );
  let expeditesHandedOff = 0;
  for (const row of latestExpedites) {
    const res = await db.execute(
      "UPDATE swap_assignment SET scan_state = 'RELEASED', exception_code = 'EXPEDITE_HANDED_OFF', version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'EXPEDITE_PENDING'",
      [params.waveId, row.slot_path, row.attempt],
    );
    if (res.affectedRows === 1) expeditesHandedOff++;
  }

  await clearWaveSlotClaims(db, params.waveId);
  await emitUiHint(db, deps.realtime, 'WAVE_CLOSED', { waveId: params.waveId }, { nowDbMs: nowDb, prng: deps.prng });
  return { closed: true, expeditesHandedOff };
}
