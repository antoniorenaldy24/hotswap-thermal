/**
 * Heavy-Job SQL Budget Governor & `job_mutex` Lease Coordinator (`06_SECURITY_RESILIENCE_VERIFICATION.md` §7.4).
 *
 * - Self-limits heavy jobs to `30,000 ms` of SQL time per rolling 60 s window (leaving >= 32.5 s/min for interactive work)
 *   and `600,000 ms` wall time per invocation.
 * - On budget/wall exhaustion, instructs caller to checkpoint `cursor_json`, set `PAUSED_BUDGET`, and re-enqueue with 60 s delay.
 * - Provides exponential backoff `15 s -> 240 s` on `E_SQL_BUDGET`.
 * - Enforces interactive budget classes R / M1 / M2 assertion helpers (`T-PERF-10`).
 */
import { HotswapError } from '../contracts/errors';
import { sha256Hex } from '../core/ports';
import type { DbClient, DbClock } from './client';

/**
 * Normalizes any mutex/lease owner identifier to <= 26 ASCII chars so TiDB `CHAR(26)`
 * (`job_mutex.owner`, `job.lease_owner`) never truncates on write and breaks `WHERE owner = ?`.
 */
export function normalizeOwnerId(ownerId: string): string {
  if (ownerId.length <= 26) return ownerId;
  return sha256Hex(ownerId).slice(0, 26);
}

export const HEAVY_JOB_SQL_MS_PER_60S = 30_000;
export const HEAVY_JOB_WINDOW_MS = 60_000;
export const HEAVY_JOB_MAX_WALL_MS = 600_000;
export const HEAVY_JOB_PAUSE_DELAY_SEC = 60;
export const SQL_BUDGET_BACKOFF_MIN_SEC = 15;
export const SQL_BUDGET_BACKOFF_MAX_SEC = 240;

export const HEAVY_MUTEX_KEY = 'heavy';
export const MIGRATE_MUTEX_KEY = 'migrate';

export type BudgetClass = 'R' | 'M1' | 'M2';

export function computeBudgetMaxStatements(
  budgetClass: BudgetClass,
  sourceCageCount = 1,
): number {
  if (budgetClass === 'R') return 12;
  if (budgetClass === 'M1') return 24;
  return 8 + 20 * (sourceCageCount + 1);
}

/** Exponential backoff 15 s -> 30 s -> 60 s -> 120 s -> 240 s (`06` §7.4). */
export function computeSqlBudgetBackoffSeconds(attempt: number): number {
  const safeAttempt = Math.max(0, Math.trunc(attempt));
  const raw = SQL_BUDGET_BACKOFF_MIN_SEC * Math.pow(2, safeAttempt);
  return Math.min(SQL_BUDGET_BACKOFF_MAX_SEC, raw);
}

export interface GovernorPauseDecision {
  shouldPause: boolean;
  delayInSeconds: number;
  rollingSqlMs: number;
  wallElapsedMs: number;
  reason?: 'SQL_WINDOW_BUDGET' | 'WALL_TIME_BUDGET';
}

/**
 * Rolling-window SQL budget governor for heavy async jobs (`SEED_DEMO`, `CLEANUP_DEMO`,
 * `SOLVE_LARGE`, `DRIFT_RUN`, `PRUNE_CUSTODY`, chain verify/seal).
 */
export class SqlJobGovernor {
  private readonly clock: DbClock;
  private readonly startedAtMs: number;
  private readonly maxSqlMsPer60s: number;
  private readonly maxWallMs: number;
  private readonly windowSamples: Array<{ atMs: number; sqlMs: number }> = [];

  constructor(options: {
    clock?: DbClock;
    maxSqlMsPer60s?: number;
    maxWallMs?: number;
  } = {}) {
    this.clock = options.clock ?? { nowMs: () => Date.now() };
    this.startedAtMs = this.clock.nowMs();
    this.maxSqlMsPer60s = options.maxSqlMsPer60s ?? HEAVY_JOB_SQL_MS_PER_60S;
    this.maxWallMs = options.maxWallMs ?? HEAVY_JOB_MAX_WALL_MS;
  }

  recordSqlMs(sqlMs: number): void {
    const now = this.clock.nowMs();
    if (sqlMs > 0) {
      this.windowSamples.push({ atMs: now, sqlMs });
    }
    this.pruneOldSamples(now);
  }

  private pruneOldSamples(nowMs: number): void {
    const cutoff = nowMs - HEAVY_JOB_WINDOW_MS;
    while (this.windowSamples.length > 0 && this.windowSamples[0]!.atMs < cutoff) {
      this.windowSamples.shift();
    }
  }

  getRollingSqlMs(): number {
    const now = this.clock.nowMs();
    this.pruneOldSamples(now);
    let sum = 0;
    for (const s of this.windowSamples) sum += s.sqlMs;
    return sum;
  }

  checkPause(): GovernorPauseDecision {
    const now = this.clock.nowMs();
    const rollingSqlMs = this.getRollingSqlMs();
    const wallElapsedMs = Math.max(0, now - this.startedAtMs);

    if (rollingSqlMs >= this.maxSqlMsPer60s) {
      return {
        shouldPause: true,
        delayInSeconds: HEAVY_JOB_PAUSE_DELAY_SEC,
        rollingSqlMs,
        wallElapsedMs,
        reason: 'SQL_WINDOW_BUDGET',
      };
    }
    if (wallElapsedMs >= this.maxWallMs) {
      return {
        shouldPause: true,
        delayInSeconds: HEAVY_JOB_PAUSE_DELAY_SEC,
        rollingSqlMs,
        wallElapsedMs,
        reason: 'WALL_TIME_BUDGET',
      };
    }
    return {
      shouldPause: false,
      delayInSeconds: 0,
      rollingSqlMs,
      wallElapsedMs,
    };
  }
}

/**
 * Atomic single-statement `job_mutex` lease acquisition (`02` §3.2, `06` §7.4).
 * Ensures at most one heavy job (or lazy migration) runs at any moment.
 */
export async function acquireJobMutex(
  db: DbClient,
  mutexKey: string,
  ownerId: string,
  leaseMs: number,
): Promise<boolean> {
  const safeOwner = normalizeOwnerId(ownerId);
  const nowDb = await db.nowDbMs();
  // Seed row idempotently if absent
  await db.execute(
    'INSERT IGNORE INTO job_mutex (mutex_key, owner, lease_until) VALUES (?, NULL, 0)',
    [mutexKey],
  );
  const res = await db.execute(
    'UPDATE job_mutex SET owner = ?, lease_until = ? WHERE mutex_key = ? AND (owner IS NULL OR lease_until < ? OR owner = ?)',
    [safeOwner, nowDb + leaseMs, mutexKey, nowDb, safeOwner],
  );
  return res.affectedRows === 1;
}

export async function renewJobMutex(
  db: DbClient,
  mutexKey: string,
  ownerId: string,
  leaseMs: number,
): Promise<boolean> {
  const safeOwner = normalizeOwnerId(ownerId);
  const nowDb = await db.nowDbMs();
  const nextUntil = nowDb + leaseMs;
  // Strictly advance lease_until so TiDB/MySQL affectedRows (changed rows) is 1 even within the same ms
  const res = await db.execute(
    'UPDATE job_mutex SET lease_until = CASE WHEN ? > lease_until THEN ? ELSE lease_until + 1 END WHERE mutex_key = ? AND owner = ?',
    [nextUntil, nextUntil, mutexKey, safeOwner],
  );
  return res.affectedRows === 1;
}

export async function releaseJobMutex(
  db: DbClient,
  mutexKey: string,
  ownerId: string,
): Promise<void> {
  const safeOwner = normalizeOwnerId(ownerId);
  await db.execute(
    'UPDATE job_mutex SET owner = NULL, lease_until = 0 WHERE mutex_key = ? AND owner = ?',
    [mutexKey, safeOwner],
  );
}

/**
 * Runs a callback while holding `job_mutex(mutexKey)`, throwing `E_CONFLICT_BUSY` if another
 * worker currently owns an unexpired lease.
 */
export async function withJobMutex<T>(
  db: DbClient,
  mutexKey: string,
  ownerId: string,
  leaseMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const acquired = await acquireJobMutex(db, mutexKey, ownerId, leaseMs);
  if (!acquired) {
    throw new HotswapError('E_CONFLICT_BUSY', `job_mutex('${mutexKey}') is held by another worker`);
  }
  try {
    return await fn();
  } finally {
    await releaseJobMutex(db, mutexKey, ownerId);
  }
}
