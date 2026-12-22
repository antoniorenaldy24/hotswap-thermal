/**
 * Swap Waves, Assignments, Chunked Certificates, `latestOpen(W)`, Write-Then-Fence,
 * `waveCages(W)` & Certified `retry_plan` Repository (`02` §3.3.4 & §3.3.5, `03` §4.4.5/§4.4.7).
 */
import type {
  AssignmentReason,
  AssignKind,
  RetryReason,
  ScanState,
  SpareCapMode,
  VerifyEvidence,
  WaveStatus,
} from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import { compareAscii, sha256Hex } from '../core/ports';
import { runWithCasRetry, type RetrySleepOptions } from './cas';
import type { DbClient } from './client';

export const CERT_CHUNK_MAX_CHARS = 250_000; // <= 256 KiB UTF-8 per chunk (`03` §4.4.5)

export interface SwapWaveRow {
  wave_id: string;
  status: WaveStatus;
  scope_path: string | null;
  spare_cap_mode: SpareCapMode;
  input_digest: string;
  plan_digest: string;
  cert_sha256: string;
  cert_chunks: number;
  cert_verified: number;
  max_violation: number;
  residual_arcs: number;
  optimal_obj60: number;
  greedy_obj60: number;
  optimal_cash60: number;
  greedy_cash60: number;
  fault_count: number;
  expedite_count: number;
  blocked_bay_count: number;
  pinned_count: number;
  solver_ms: number;
  jira_issue_key: string | null;
  jira_project_key: string | null;
  expires_at: number;
  created_by: string;
  created_at: number;
  updated_at: number;
  version: number;
  demo_batch_id: string | null;
  commit_lease_owner?: string | null;
  commit_lease_until?: number;
  commit_lease_epoch?: number;
}

export interface SwapAssignmentRow extends Record<string, unknown> {
  wave_id: string;
  slot_path: string;
  attempt: number;
  assign_kind: AssignKind;
  pulled_serial_expected: string | null;
  pulled_serial_scanned: string | null;
  assigned_serial: string | null;
  installed_serial_scanned: string | null;
  substitution_of: string | null;
  source_cage_id: string | null;
  eta_min: number;
  edge_obj60: number;
  edge_cash60: number;
  plan_digest: string | null;
  scan_state: ScanState;
  exception_code: AssignmentReason | null;
  scanned_by: string | null;
  pull_intent_id: string | null;
  custody_intent_id: string | null;
  installed_at: number;
  verified_at: number;
  verify_evidence: VerifyEvidence | null;
  version: number;
  demo_batch_id: string | null;
  commit_lease_owner?: string | null;
  commit_lease_until?: number;
  commit_lease_epoch?: number;
}

export interface RetryPlanRow {
  wave_id: string;
  slot_path: string;
  for_attempt: number;
  reason: RetryReason;
  assign_kind: AssignKind;
  serial: string | null;
  source_cage_id: string | null;
  eta_min: number;
  edge_obj60: number;
  edge_cash60: number;
  input_digest: string;
  plan_digest: string;
  cert_sha256: string;
  cert_json: string;
  cert_verified: number;
  expires_at: number;
  consumed_at: number;
  version: number;
  created_at: number;
  demo_batch_id: string | null;
}

export interface LatestOpenSlotRow extends Record<string, unknown> {
  slot_path: string;
  attempt: number;
  scan_state: ScanState;
}

export async function insertWaveWithCertificate(
  db: DbClient,
  wave: Omit<SwapWaveRow, 'cert_chunks' | 'version'>,
  canonicalCertJson: string,
): Promise<{ certChunks: number }> {
  const chunks: string[] = [];
  for (let i = 0; i < canonicalCertJson.length; i += CERT_CHUNK_MAX_CHARS) {
    chunks.push(canonicalCertJson.slice(i, i + CERT_CHUNK_MAX_CHARS));
  }
  if (chunks.length === 0) chunks.push('{}');

  // Write chunks one INSERT per chunk (`03` §4.4.5)
  for (let i = 0; i < chunks.length; i++) {
    await db.execute(
      'INSERT INTO wave_cert_chunk (wave_id, chunk_no, body, demo_batch_id) VALUES (?, ?, ?, ?)',
      [wave.wave_id, i, chunks[i]!, wave.demo_batch_id],
    );
  }

  await db.execute(
    'INSERT INTO swap_wave (wave_id, status, scope_path, spare_cap_mode, input_digest, plan_digest, cert_sha256, cert_chunks, cert_verified, max_violation, residual_arcs, optimal_obj60, greedy_obj60, optimal_cash60, greedy_cash60, fault_count, expedite_count, blocked_bay_count, pinned_count, solver_ms, jira_issue_key, jira_project_key, expires_at, created_by, created_at, updated_at, version, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
    [
      wave.wave_id,
      wave.status,
      wave.scope_path,
      wave.spare_cap_mode,
      wave.input_digest,
      wave.plan_digest,
      wave.cert_sha256,
      chunks.length,
      wave.cert_verified,
      wave.max_violation,
      wave.residual_arcs,
      wave.optimal_obj60,
      wave.greedy_obj60,
      wave.optimal_cash60,
      wave.greedy_cash60,
      wave.fault_count,
      wave.expedite_count,
      wave.blocked_bay_count,
      wave.pinned_count,
      wave.solver_ms,
      wave.jira_issue_key,
      wave.jira_project_key,
      wave.expires_at,
      wave.created_by,
      wave.created_at,
      wave.updated_at,
      wave.demo_batch_id,
    ],
  );

  return { certChunks: chunks.length };
}

export async function getWaveById(db: DbClient, waveId: string): Promise<SwapWaveRow | null> {
  const rows = await db.query<SwapWaveRow>(
    'SELECT wave_id, status, scope_path, spare_cap_mode, input_digest, plan_digest, cert_sha256, cert_chunks, cert_verified, max_violation, residual_arcs, optimal_obj60, greedy_obj60, optimal_cash60, greedy_cash60, fault_count, expedite_count, blocked_bay_count, pinned_count, solver_ms, jira_issue_key, jira_project_key, expires_at, created_by, created_at, updated_at, version, demo_batch_id, commit_lease_owner, commit_lease_until, commit_lease_epoch FROM swap_wave WHERE wave_id = ? LIMIT 1',
    [waveId],
  );
  return rows[0] ?? null;
}

export async function getWaveByIssueKey(db: DbClient, issueKey: string): Promise<SwapWaveRow | null> {
  const rows = await db.query<SwapWaveRow>(
    'SELECT wave_id, status, scope_path, spare_cap_mode, input_digest, plan_digest, cert_sha256, cert_chunks, cert_verified, max_violation, residual_arcs, optimal_obj60, greedy_obj60, optimal_cash60, greedy_cash60, fault_count, expedite_count, blocked_bay_count, pinned_count, solver_ms, jira_issue_key, jira_project_key, expires_at, created_by, created_at, updated_at, version, demo_batch_id, commit_lease_owner, commit_lease_until, commit_lease_epoch FROM swap_wave WHERE jira_issue_key = ? LIMIT 1',
    [issueKey],
  );
  return rows[0] ?? null;
}

/** Reassembles `wave_cert_chunk` rows and verifies chunk count & `cert_sha256` (`03` §4.4.5). */
export async function loadVerifiedWaveCertJson(
  db: DbClient,
  waveId: string,
): Promise<{ ok: boolean; certJson: string | null; reason?: string }> {
  const wave = await getWaveById(db, waveId);
  if (!wave) return { ok: false, certJson: null, reason: 'Wave not found' };

  const rows = await db.queryLimited<{ chunk_no: number; body: string }>(
    'SELECT chunk_no, body FROM wave_cert_chunk WHERE wave_id = ? ORDER BY chunk_no ASC LIMIT ?',
    [waveId],
    Math.max(1, Number(wave.cert_chunks) + 5),
  );
  if (rows.length !== Number(wave.cert_chunks)) {
    return { ok: false, certJson: null, reason: `Expected ${wave.cert_chunks} cert chunks, found ${rows.length}` };
  }
  const certJson = rows.map((r) => String(r.body)).join('');
  const actualSha = sha256Hex(certJson);
  if (actualSha !== String(wave.cert_sha256)) {
    return { ok: false, certJson: null, reason: 'Certificate chunk SHA-256 mismatch' };
  }
  return { ok: true, certJson };
}

export async function insertSwapAssignment(db: DbClient, row: SwapAssignmentRow): Promise<void> {
  await db.execute(
    'INSERT INTO swap_assignment (wave_id, slot_path, attempt, assign_kind, pulled_serial_expected, pulled_serial_scanned, assigned_serial, installed_serial_scanned, substitution_of, source_cage_id, eta_min, edge_obj60, edge_cash60, plan_digest, scan_state, exception_code, scanned_by, pull_intent_id, custody_intent_id, installed_at, verified_at, verify_evidence, version, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      row.wave_id,
      row.slot_path,
      row.attempt,
      row.assign_kind,
      row.pulled_serial_expected,
      row.pulled_serial_scanned,
      row.assigned_serial,
      row.installed_serial_scanned,
      row.substitution_of,
      row.source_cage_id,
      row.eta_min,
      row.edge_obj60,
      row.edge_cash60,
      row.plan_digest,
      row.scan_state,
      row.exception_code,
      row.scanned_by,
      row.pull_intent_id,
      row.custody_intent_id,
      row.installed_at,
      row.verified_at,
      row.verify_evidence,
      row.version,
      row.demo_batch_id,
    ],
  );
}

/**
 * Shared verbatim `latestOpen(W)` SQL (`02_DATA_STATE_CONCURRENCY.md` §3.3.4, `06` §7.3).
 * Used identically by the wave VERIFIED evaluator AND `validate-swap-closure`.
 */
export async function queryLatestOpenAssignments(
  db: DbClient,
  waveId: string,
): Promise<LatestOpenSlotRow[]> {
  return db.query<LatestOpenSlotRow>(
    "SELECT a.slot_path, a.attempt, a.scan_state FROM swap_assignment a WHERE a.wave_id = ? AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = ? AND b.slot_path = a.slot_path) AND NOT (a.scan_state IN ('VERIFIED', 'EXPEDITE_PENDING') OR (a.scan_state = 'RELEASED' AND a.exception_code IS NOT NULL)) ORDER BY a.slot_path ASC LIMIT 6",
    [waveId, waveId],
  );
}

/**
 * Write-then-fence (`02_DATA_STATE_CONCURRENCY.md` §3.3.4):
 * Linearizes attempt insertion / open-state mutation against concurrent `ACTIVE -> VERIFIED` CAS.
 * Returns `true` iff the wave was still `ACTIVE` and its version was bumped; `false` triggers compensation + `E_WAVE_NOT_ACTIVE`.
 */
export async function fenceWaveActive(
  db: DbClient,
  waveId: string,
  nowDbMs?: number,
): Promise<boolean> {
  const nowDb = nowDbMs ?? (await db.nowDbMs());
  const res = await db.execute(
    "UPDATE swap_wave SET version = version + 1, updated_at = ? WHERE wave_id = ? AND status = 'ACTIVE'",
    [nowDb, waveId],
  );
  return res.affectedRows === 1;
}

/**
 * Evaluates wave `ACTIVE -> VERIFIED` transition (`02` §3.3.4, `ARM-3` / `AGY-B B3`):
 * Reads `version` BEFORE `latestOpen(W)` (or uses caller's pre-mutation `knownVersion` on attempt 0),
 * then CASes `ACTIVE -> VERIFIED` on that exact version so any concurrent write-then-fence operation
 * either serialized before `latestOpen` or fails its fence.
 *
 * ARM-3 Liveness: On CAS loss (`affectedRows === 0` with `open.length === 0`), re-reads fresh wave
 * status & version BEFORE re-evaluating `latestOpen(W)` for up to `maxRetries` (default 3) retries.
 * Zero extra SQL statements on the uncontended fast path!
 */
export async function tryTransitionWaveToVerified(
  db: DbClient,
  waveId: string,
  options: { nowDbMs?: number; knownVersion?: number; skipClaimClear?: boolean; maxRetries?: number } = {},
): Promise<{ transitioned: boolean; openCount: number }> {
  const maxRetries = options.maxRetries ?? 3;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let versionBefore: number;
    if (attempt === 0 && options.knownVersion !== undefined) {
      versionBefore = options.knownVersion;
    } else {
      const wave = await getWaveById(db, waveId);
      if (!wave || wave.status !== 'ACTIVE') {
        return { transitioned: false, openCount: -1 };
      }
      versionBefore = Number(wave.version);
    }

    const open = await queryLatestOpenAssignments(db, waveId);
    if (open.length > 0) {
      return { transitioned: false, openCount: open.length };
    }

    const nowDb = attempt === 0 && options.nowDbMs !== undefined ? options.nowDbMs : await db.nowDbMs();
    const res = await db.execute(
      "UPDATE swap_wave SET status = 'VERIFIED', version = version + 1, updated_at = ? WHERE wave_id = ? AND status = 'ACTIVE' AND version = ?",
      [nowDb, waveId, versionBefore],
    );
    if (res.affectedRows === 1) {
      // Clear remaining claims (especially EXPEDITE_PENDING slots) so still-FAULTED slots enter the next wave solve (`02` §3.3.1 & §3.3.4)
      if (!options.skipClaimClear) {
        await db.execute(
          'UPDATE topo_slot SET claim_wave_id = NULL, version = version + 1, updated_at = ? WHERE claim_wave_id = ?',
          [nowDb, waveId],
        );
      }
      return { transitioned: true, openCount: 0 };
    }
  }

  return { transitioned: false, openCount: 0 };
}

/**
 * `waveCages(W)` SQL union (`00` §1.8): `{home_cage_id(slot)} U {source_cage_id}` across all assignments in W.
 */
export async function listWaveCages(db: DbClient, waveId: string): Promise<string[]> {
  const rows = await db.query<{ cage_id: string }>(
    'SELECT DISTINCT s.home_cage_id AS cage_id FROM swap_assignment a JOIN topo_slot s ON s.slot_path = a.slot_path WHERE a.wave_id = ? UNION SELECT DISTINCT a.source_cage_id AS cage_id FROM swap_assignment a WHERE a.wave_id = ? AND a.source_cage_id IS NOT NULL',
    [waveId, waveId],
  );
  return rows.map((r) => String(r.cage_id)).sort(compareAscii);
}

/**
 * Inserts or refreshes a certified `retry_plan` via P-CAS while `consumed_at = 0` (`02` §3.3.4 H5).
 * Refuses with `E_STALE_PLAN` if the plan for `(wave_id, slot_path, for_attempt)` has already been consumed.
 */
export async function upsertRetryPlan(
  db: DbClient,
  row: Omit<RetryPlanRow, 'version'>,
  casOptions?: RetrySleepOptions,
): Promise<void> {
  if (row.cert_verified !== 1) {
    throw new HotswapError('E_CERT_INVALID', 'retry_plan requires cert_verified = 1 (INV-08)');
  }

  const ins = await db.execute(
    'INSERT IGNORE INTO retry_plan (wave_id, slot_path, for_attempt, reason, assign_kind, serial, source_cage_id, eta_min, edge_obj60, edge_cash60, input_digest, plan_digest, cert_sha256, cert_json, cert_verified, expires_at, consumed_at, version, created_at, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 0, ?, ?)',
    [
      row.wave_id,
      row.slot_path,
      row.for_attempt,
      row.reason,
      row.assign_kind,
      row.serial,
      row.source_cage_id,
      row.eta_min,
      row.edge_obj60,
      row.edge_cash60,
      row.input_digest,
      row.plan_digest,
      row.cert_sha256,
      row.cert_json,
      row.expires_at,
      row.created_at,
      row.demo_batch_id,
    ],
  );
  if (ins.affectedRows === 1) return;

  await runWithCasRetry(
    `retry_plan(${row.wave_id}:${row.slot_path}:${row.for_attempt})`,
    async () => {
      const existing = await db.query<{ version: number; consumed_at: number }>(
        'SELECT version, consumed_at FROM retry_plan WHERE wave_id = ? AND slot_path = ? AND for_attempt = ? LIMIT 1',
        [row.wave_id, row.slot_path, row.for_attempt],
      );
      const cur = existing[0];
      if (!cur) {
        return { ok: false, reason: 'retry_plan disappeared concurrently' };
      }
      if (Number(cur.consumed_at) > 0) {
        throw new HotswapError(
          'E_STALE_PLAN',
          `Cannot overwrite already-consumed retry_plan (${row.wave_id}, ${row.slot_path}, attempt=${row.for_attempt})`,
        );
      }
      const upd = await db.execute(
        'UPDATE retry_plan SET reason = ?, assign_kind = ?, serial = ?, source_cage_id = ?, eta_min = ?, edge_obj60 = ?, edge_cash60 = ?, input_digest = ?, plan_digest = ?, cert_sha256 = ?, cert_json = ?, cert_verified = 1, expires_at = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND for_attempt = ? AND version = ? AND consumed_at = 0',
        [
          row.reason,
          row.assign_kind,
          row.serial,
          row.source_cage_id,
          row.eta_min,
          row.edge_obj60,
          row.edge_cash60,
          row.input_digest,
          row.plan_digest,
          row.cert_sha256,
          row.cert_json,
          row.expires_at,
          row.wave_id,
          row.slot_path,
          row.for_attempt,
          Number(cur.version),
        ],
      );
      return upd.affectedRows === 1
        ? { ok: true, value: undefined }
        : { ok: false, reason: 'version or consumed_at changed concurrently' };
    },
    casOptions,
  );
}

export async function consumeRetryPlanAtomic(
  db: DbClient,
  params: { waveId: string; slotPath: string; forAttempt: number; planDigest: string; nowDbMs?: number },
): Promise<boolean> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const res = await db.execute(
    'UPDATE retry_plan SET consumed_at = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND for_attempt = ? AND plan_digest = ? AND cert_verified = 1 AND consumed_at = 0 AND expires_at >= ?',
    [nowDb, params.waveId, params.slotPath, params.forAttempt, params.planDigest, nowDb],
  );
  return res.affectedRows === 1;
}

/**
 * Releases a previously consumed `retry_plan` if spare CAS failed before any custody block committed,
 * allowing `planRetryForSlot` to refresh `for_attempt` instead of permanently wedging (`E_STALE_PLAN`).
 */
export async function unconsumeRetryPlanAtomic(
  db: DbClient,
  params: { waveId: string; slotPath: string; forAttempt: number; expectedConsumedAt: number },
): Promise<boolean> {
  const res = await db.execute(
    'UPDATE retry_plan SET consumed_at = 0, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND for_attempt = ? AND consumed_at = ?',
    [params.waveId, params.slotPath, params.forAttempt, params.expectedConsumedAt],
  );
  return res.affectedRows === 1;
}
