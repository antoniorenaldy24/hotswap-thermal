import { migrationRunner } from '@forge/sql';
import { HotswapError } from '../contracts/errors';
import {
  V000_S0_APP_CONFIG_MIGRATION,
  V001_MIGRATIONS,
  V002_MIGRATIONS,
  V003_MIGRATIONS,
} from '../db/migrationsData';
import type { DbClient } from '../db/client';
import { acquireJobMutex, MIGRATE_MUTEX_KEY, releaseJobMutex } from '../db/governor';

/**
 * Lifecycle DDL migration trigger (`lifecycle-migrate`, `avi:forge:installed:app`, `avi:forge:upgraded:app`, `02` §3.2).
 * Enqueues `v000_s0_app_config`, all 41 V001 TiDB-legal tables, and all V002 elevation statements (fencing columns + X8 tables).
 */
export async function run(): Promise<{ ok: true; applied: string[]; totalEnqueued: number }> {
  let chain = migrationRunner.enqueue(
    V000_S0_APP_CONFIG_MIGRATION.name,
    V000_S0_APP_CONFIG_MIGRATION.sql,
  );
  for (const m of V001_MIGRATIONS) {
    chain = chain.enqueue(m.name, m.sql);
  }
  for (const m of V002_MIGRATIONS) {
    chain = chain.enqueue(m.name, m.sql);
  }
  for (const m of V003_MIGRATIONS) {
    chain = chain.enqueue(m.name, m.sql);
  }

  const applied = await chain.run();
  return {
    ok: true,
    applied,
    totalEnqueued: 1 + V001_MIGRATIONS.length + V002_MIGRATIONS.length + V003_MIGRATIONS.length,
  };
}

export const SCHEMA_V001_READY_KVS_KEY = 'schema:v001:ready';
export const SCHEMA_V002_READY_KVS_KEY = 'schema:v002:ready';
export const SCHEMA_V003_READY_KVS_KEY = 'schema:v003:ready';

export interface SchemaReadyKvsLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

function isDuplicateColumnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const low = msg.toLowerCase();
  return low.includes('duplicate column') || low.includes('errno=1060') || low.includes('errno: 1060') || low.includes('er_dup_field');
}

/**
 * Fast-path idempotent schema readiness check (`02` §3.2 lazy fallback, `I-NS-3`).
 * Probes the final V001 table (`demo_artifact`), the V002 fencing column (`cage_ledger_head.lease_epoch`),
 * and the new last V002 table (`dispatch_approval`) before caching `schema:v002:ready`.
 */
export async function ensureSchemaReady(
  db: DbClient,
  kvs: SchemaReadyKvsLike | undefined,
  ownerId: string,
): Promise<{ ready: boolean; migratedNow: boolean }> {
  const cached = kvs ? await kvs.get<number>(SCHEMA_V003_READY_KVS_KEY).catch(() => undefined) : undefined;
  if (cached === 1) {
    return { ready: true, migratedNow: false };
  }

  try {
    // I-NS-3: Probe final tables across V001, V002, and V003 before caching readiness
    await db.query('SELECT 1 AS ok FROM demo_artifact LIMIT 1');
    await db.query('SELECT lease_epoch FROM cage_ledger_head LIMIT 1');
    await db.query('SELECT 1 AS ok FROM dispatch_approval LIMIT 1');
    await db.query('SELECT pending_target_state FROM rma_case LIMIT 1');
    await db.query('SELECT 1 AS ok FROM thermal_rollup LIMIT 1');
    await db.query('SELECT 1 AS ok FROM snapshot_chunk_log LIMIT 1');
    if (kvs) {
      await kvs.set(SCHEMA_V003_READY_KVS_KEY, 1).catch(() => undefined);
      await kvs.set(SCHEMA_V002_READY_KVS_KEY, 1).catch(() => undefined);
      await kvs.set(SCHEMA_V001_READY_KVS_KEY, 1).catch(() => undefined);
    }
    return { ready: true, migratedNow: false };
  } catch {
    const totalExpected = V001_MIGRATIONS.length + V002_MIGRATIONS.length + V003_MIGRATIONS.length;
    const res = await ensureMigrationsLazy(db, ownerId, 120_000);
    if (res.skippedBecauseLocked || res.appliedTables < totalExpected) {
      throw new HotswapError(
        'E_CONFLICT_BUSY',
        'Setting up database schema — please retry in 60 seconds.',
        {
          retryAfterMs: 10_000,
          skippedBecauseLocked: res.skippedBecauseLocked,
          appliedTables: res.appliedTables,
          expectedTables: totalExpected,
        },
      );
    }
    if (kvs) {
      await kvs.set(SCHEMA_V003_READY_KVS_KEY, 1).catch(() => undefined);
      await kvs.set(SCHEMA_V002_READY_KVS_KEY, 1).catch(() => undefined);
      await kvs.set(SCHEMA_V001_READY_KVS_KEY, 1).catch(() => undefined);
    }
    return { ready: true, migratedNow: true };
  }
}

/**
 * Lazy migration fallback (`02_DATA_STATE_CONCURRENCY.md` §3.2):
 * Applies all V001 idempotent `CREATE TABLE IF NOT EXISTS` statements followed by V002 elevation statements
 * under `job_mutex('migrate')`, safely ignoring `1060 Duplicate column` on already-altered V002 columns.
 */
export async function ensureMigrationsLazy(
  db: DbClient,
  ownerId: string,
  leaseMs = 60_000,
): Promise<{ appliedTables: number; skippedBecauseLocked: boolean }> {
  const mutexMigration = V001_MIGRATIONS.find((m) => m.table === 'job_mutex');
  if (mutexMigration) {
    await db.executeDDL(mutexMigration.sql);
  }

  const acquired = await acquireJobMutex(db, MIGRATE_MUTEX_KEY, ownerId, leaseMs);
  if (!acquired) {
    return { appliedTables: 0, skippedBecauseLocked: true };
  }

  try {
    let appliedTables = 0;
    const BATCH = 6;
    for (let i = 0; i < V001_MIGRATIONS.length; i += BATCH) {
      const slice = V001_MIGRATIONS.slice(i, i + BATCH);
      await Promise.all(slice.map((m) => db.executeDDL(m.sql)));
      appliedTables += slice.length;
    }
    // Apply V002 + V003 sequentially so multiple ALTER TABLEs on the same table never race in TiDB online DDL
    for (const m of [...V002_MIGRATIONS, ...V003_MIGRATIONS]) {
      try {
        await db.executeDDL(m.sql);
      } catch (err) {
        if (!isDuplicateColumnError(err)) {
          throw err;
        }
      }
      appliedTables += 1;
    }
    return { appliedTables, skippedBecauseLocked: false };
  } finally {
    await releaseJobMutex(db, MIGRATE_MUTEX_KEY, ownerId);
  }
}
