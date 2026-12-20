/**
 * Hourly scheduled reaper (`hourly-reaper`, `02` §3.4 P-REAPER).
 * Full intent roll-forward/rollback, orphan PENDING leg cleanup, DOA outbox repair,
 * stale claim cleanup, and TTL pruning (`ui_event.created_at`) wires in WP-05/WP-09.
 */
export async function run(): Promise<{ ok: true; stage: 'WP-01' }> {
  return { ok: true, stage: 'WP-01' };
}
