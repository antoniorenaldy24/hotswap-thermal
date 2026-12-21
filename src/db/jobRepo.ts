/**
 * Async Jobs (`uk_coalesce` via `queued_marker`), `job_mutex`, and `ui_event` Repository (`02` §3.2, B7).
 */
import type { HintType, JobStatus, JobType } from '../contracts/enums';
import type { DbClient } from './client';
import { acquireJobMutex, normalizeOwnerId, releaseJobMutex, renewJobMutex } from './governor';

export { acquireJobMutex, releaseJobMutex, renewJobMutex };

export interface JobRow extends Record<string, unknown> {
  job_id: string;
  job_type: JobType;
  status: JobStatus;
  coalesce_key: string | null;
  queued_marker: number | null;
  lease_owner: string | null;
  lease_until: number;
  cursor_json: string;
  params_json: string;
  progress_ppm: number;
  sql_ms_total: number;
  attempts: number;
  last_error: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  demo_batch_id: string | null;
}

/**
 * Enqueues a job with optional `coalesce_key` deduplication (`uk_coalesce = (job_type, coalesce_key, queued_marker)`).
 * When `coalesceKey` is provided, sets `queued_marker = 1` so concurrent duplicate enqueues collapse cleanly
 * into a single QUEUED row until the consumer claims it (`queued_marker -> NULL`).
 */
export async function enqueueJobRow(
  db: DbClient,
  params: {
    jobId: string;
    jobType: JobType;
    coalesceKey?: string | null;
    paramsJson: string;
    cursorJson?: string;
    createdBy: string;
    demoBatchId?: string | null;
    nowDbMs?: number;
    /** When true, resolves and returns the existing queued job_id on coalesce (1 extra SELECT; leave false on Class M1 hot paths). */
    resolveExistingOnCoalesce?: boolean;
  },
): Promise<{ enqueued: boolean; jobId: string }> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const coalesceKey = params.coalesceKey ?? null;
  const queuedMarker = coalesceKey !== null ? 1 : null;

  const res = await db.execute(
    "INSERT IGNORE INTO job (job_id, job_type, status, coalesce_key, queued_marker, lease_owner, lease_until, cursor_json, params_json, progress_ppm, sql_ms_total, attempts, last_error, created_by, created_at, updated_at, demo_batch_id) VALUES (?, ?, 'QUEUED', ?, ?, NULL, 0, ?, ?, 0, 0, 0, NULL, ?, ?, ?, ?)",
    [
      params.jobId,
      params.jobType,
      coalesceKey,
      queuedMarker,
      params.cursorJson ?? '{}',
      params.paramsJson,
      params.createdBy,
      nowDb,
      nowDb,
      params.demoBatchId ?? null,
    ],
  );
  if (res.affectedRows === 1) {
    return { enqueued: true, jobId: params.jobId };
  }
  if (params.resolveExistingOnCoalesce && coalesceKey !== null) {
    const existing = await db.query<{ job_id: string }>(
      'SELECT job_id FROM job WHERE job_type = ? AND coalesce_key = ? AND queued_marker = 1 LIMIT 1',
      [params.jobType, coalesceKey],
    );
    if (existing[0]?.job_id) {
      return { enqueued: false, jobId: String(existing[0].job_id) };
    }
  }
  return { enqueued: false, jobId: params.jobId };
}

/**
 * Atomically claims a QUEUED, PAUSED_BUDGET, or lease-expired RUNNING job for execution,
 * clearing `queued_marker = NULL` so new work arriving mid-run can coalesce into the next queued job (`T-JOB-01/02`).
 */
export async function claimJobForExecution(
  db: DbClient,
  jobId: string,
  workerId: string,
  leaseMs = 120_000,
): Promise<boolean> {
  const safeWorker = normalizeOwnerId(workerId);
  const nowDb = await db.nowDbMs();
  const res = await db.execute(
    "UPDATE job SET status = 'RUNNING', queued_marker = NULL, lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE job_id = ? AND (status IN ('QUEUED', 'PAUSED_BUDGET') OR (status = 'RUNNING' AND lease_until < ?)) AND (lease_owner IS NULL OR lease_until < ?)",
    [safeWorker, nowDb + leaseMs, nowDb, jobId, nowDb, nowDb],
  );
  return res.affectedRows === 1;
}

export async function checkpointJobProgress(
  db: DbClient,
  params: {
    jobId: string;
    workerId: string;
    status: 'RUNNING' | 'PAUSED_BUDGET' | 'DONE' | 'FAILED' | 'CANCELLED';
    cursorJson: string;
    progressPpm: number;
    sqlMsDelta: number;
    lastError?: string | null;
    extendLeaseMs?: number;
  },
): Promise<boolean> {
  const safeWorker = normalizeOwnerId(params.workerId);
  const nowDb = await db.nowDbMs();
  const clearLease = params.status !== 'RUNNING';
  const res = await db.execute(
    clearLease
      ? 'UPDATE job SET status = ?, queued_marker = NULL, lease_owner = NULL, lease_until = 0, cursor_json = ?, progress_ppm = ?, sql_ms_total = sql_ms_total + ?, last_error = ?, updated_at = ? WHERE job_id = ? AND lease_owner = ?'
      : 'UPDATE job SET status = ?, lease_until = ?, cursor_json = ?, progress_ppm = ?, sql_ms_total = sql_ms_total + ?, last_error = ?, updated_at = ? WHERE job_id = ? AND lease_owner = ?',
    clearLease
      ? [
          params.status,
          params.cursorJson,
          params.progressPpm,
          params.sqlMsDelta,
          params.lastError ?? null,
          nowDb,
          params.jobId,
          safeWorker,
        ]
      : [
          params.status,
          nowDb + (params.extendLeaseMs ?? 120_000),
          params.cursorJson,
          params.progressPpm,
          params.sqlMsDelta,
          params.lastError ?? null,
          nowDb,
          params.jobId,
          safeWorker,
        ],
  );
  return res.affectedRows === 1;
}

export async function insertUiEvent(
  db: DbClient,
  params: { eventId: string; type: HintType; refsJson: string; createdAtMs?: number },
): Promise<void> {
  const nowDb = params.createdAtMs ?? (await db.nowDbMs());
  await db.execute(
    'INSERT IGNORE INTO ui_event (event_id, type, refs_json, created_at) VALUES (?, ?, ?, ?)',
    [params.eventId, params.type, params.refsJson, nowDb],
  );
}

export async function listUiEventsSince(
  db: DbClient,
  sinceMs: number,
  limit = 200,
): Promise<Array<{ event_id: string; type: HintType; refs_json: string; created_at: number }>> {
  return db.queryLimited<{ event_id: string; type: HintType; refs_json: string; created_at: number }>(
    'SELECT event_id, type, refs_json, created_at FROM ui_event WHERE created_at > ? ORDER BY created_at ASC LIMIT ?',
    [sinceMs],
    limit,
  );
}
