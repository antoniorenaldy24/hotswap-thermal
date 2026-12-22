import { migrationRunner } from '@forge/sql';
import { HotswapError } from '../contracts/errors';
import { V000_S0_APP_CONFIG_MIGRATION, V001_MIGRATIONS } from '../db/migrationsData';
import type { DbClient } from '../db/client';
import { acquireJobMutex, MIGRATE_MUTEX_KEY, releaseJobMutex } from '../db/governor';

/**
 * Lifecycle DDL migration trigger (`lifecycle-migrate`, `avi:forge:installed:app`, `avi:forge:upgraded:app`, `02` §3.2).
 * Enqueues `v000_s0_app_config` (idempotent Spike-0 migration) plus all 41 TiDB-legal tables from `v001_init.sql`.
 */
export async function run(): Promise<{ ok: true; applied: string[]; totalEnqueued: number }> {
  let chain = migrationRunner.enqueue(
    V000_S0_APP_CONFIG_MIGRATION.name,
    V000_S0_APP_CONFIG_MIGRATION.sql,
  );
  for (const m of V001_MIGRATIONS) {
    chain = chain.enqueue(m.name, m.sql);
  }

  const applied = await chain.run();
  return {
    ok: true,
    applied,
    totalEnqueued: 1 + V001_MIGRATIONS.length,
  };
}

export const SCHEMA_V001_READY_KVS_KEY = 'schema:v001:ready';

export interface SchemaReadyKvsLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

/**
 * Fast-path idempotent schema readiness check for live Forge installations upgraded across minor
 * versions where `avi:forge:installed:app` did not re-fire (`02` §3.2 lazy fallback).
 *
 * - Hot path (once migrated): 1 KVS read (~5 ms), 0 SQL statements.
 * - Warm path (tables already exist, KVS key missing): 1 cheap probe `SELECT 1 FROM ui_event LIMIT 1`, caches flag.
 * - Cold path (tables absent): runs `ensureMigrationsLazy` under `job_mutex('migrate')` to create all 41 tables.
 */
export async function ensureSchemaReady(
  db: DbClient,
  kvs: SchemaReadyKvsLike | undefined,
  ownerId: string,
): Promise<{ ready: boolean; migratedNow: boolean }> {
  const cached = kvs ? await kvs.get<number>(SCHEMA_V001_READY_KVS_KEY).catch(() => undefined) : undefined;
  if (cached === 1) {
    return { ready: true, migratedNow: false };
  }

  try {
    // Probe the final V001 table (#41 `demo_artifact`) so partial migrations never cache `ready=1`.
    await db.query('SELECT 1 AS ok FROM demo_artifact LIMIT 1');
    if (kvs) {
      await kvs.set(SCHEMA_V001_READY_KVS_KEY, 1).catch(() => undefined);
    }
    return { ready: true, migratedNow: false };
  } catch {
    // Table absent — create all 41 TiDB-legal tables lazily under `job_mutex('migrate')`
    const res = await ensureMigrationsLazy(db, ownerId, 120_000);
    if (res.skippedBecauseLocked || res.appliedTables < V001_MIGRATIONS.length) {
      throw new HotswapError(
        'E_CONFLICT_BUSY',
        'Setting up database schema — please retry in 60 seconds.',
        {
          retryAfterMs: 10_000,
          skippedBecauseLocked: res.skippedBecauseLocked,
          appliedTables: res.appliedTables,
          expectedTables: V001_MIGRATIONS.length,
        },
      );
    }
    if (kvs) {
      await kvs.set(SCHEMA_V001_READY_KVS_KEY, 1).catch(() => undefined);
    }
    return { ready: true, migratedNow: true };
  }
}

/**
 * Lazy migration fallback (`02_DATA_STATE_CONCURRENCY.md` §3.2):
 * If the lifecycle trigger did not run, callers invoke this under `job_mutex('migrate')` lease
 * to apply all 41 idempotent `CREATE TABLE IF NOT EXISTS` DDL statements cleanly.
 */
export async function ensureMigrationsLazy(
  db: DbClient,
  ownerId: string,
  leaseMs = 60_000,
): Promise<{ appliedTables: number; skippedBecauseLocked: boolean }> {
  // Ensure job_mutex itself exists before acquiring the migrate lease
  const mutexMigration = V001_MIGRATIONS.find((m) => m.table === 'job_mutex');
  if (mutexMigration) {
    await db.executeDDL(mutexMigration.sql);
  }

  const acquired = await acquireJobMutex(db, MIGRATE_MUTEX_KEY, ownerId, leaseMs);
  if (!acquired) {
    return { appliedTables: 0, skippedBecauseLocked: true };
  }

  try {
    // All 41 tables have zero foreign keys (INV-03), so 6-way parallel DDL batches finish in ~2-3s on Forge TiDB.
    let appliedTables = 0;
    const BATCH = 6;
    for (let i = 0; i < V001_MIGRATIONS.length; i += BATCH) {
      const slice = V001_MIGRATIONS.slice(i, i + BATCH);
      await Promise.all(slice.map((m) => db.executeDDL(m.sql)));
      appliedTables += slice.length;
    }
    return { appliedTables, skippedBecauseLocked: false };
  } finally {
    await releaseJobMutex(db, MIGRATE_MUTEX_KEY, ownerId);
  }
}
