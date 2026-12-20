import type { AsyncEvent } from '@forge/events';

/**
 * Async queue consumer (`heavy-worker-consumer`, queue `hotswap-jobs`, timeout 900s).
 * Full job dispatcher (`SEED_DEMO`, `CLEANUP_DEMO`, `PUBLISH_PROPERTIES`, `SYNC_PORTAL_PARTICIPANTS`,
 * `PRUNE_CUSTODY`, `DRIFT_RUN`, `SOLVE_LARGE`, `LLM_DRAFT`, etc.) wires in WP-09.
 */
export async function handler(events: AsyncEvent | AsyncEvent[]): Promise<void> {
  const list = Array.isArray(events) ? events : [events];
  for (const evt of list) {
    const body = (evt.body ?? {}) as { jobType?: string };
    console.log(`[async-worker] WP-01 skeleton received jobType=${String(body.jobType ?? 'unknown')}`);
  }
}
