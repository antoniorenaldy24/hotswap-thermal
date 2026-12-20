import { migrationRunner } from '@forge/sql';
import { V000_S0_APP_CONFIG_MIGRATION, V001_MIGRATIONS } from '../db/migrationsData';
import type { DbClient } from '../db/client';
import { acquireJobMutex, MIGRATE_MUTEX_KEY, releaseJobMutex } from '../db/governor';

/**
 * Lifecycle DDL migration trigger (`lifecycle-migrate`, `avi:forge:installed:app`, `avi:forge:upgraded:app`, `02` §3.2).
 * Enqueues `v000_s0_app_config` (idempotent Spike-0 migration) plus all 41 TiDB-legal tables from `v001_init.sql`.
 */
export async function run(): Promise<{ ok: true; applied: string[]; totalEnqueued: number }> {
  await migrationRunner.initialize();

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
    let appliedTables = 0;
    for (const m of V001_MIGRATIONS) {
      await db.executeDDL(m.sql);
      appliedTables++;
    }
    return { appliedTables, skippedBecauseLocked: false };
  } finally {
    await releaseJobMutex(db, MIGRATE_MUTEX_KEY, ownerId);
  }
}
