/**
 * `@forge/events` Async Queue Adapter with <= 50 Events & <= 200 KB Push Chunking (`06` §7.4).
 *
 * CRITICAL (INV-02 / `no-asapp-in-mcp`):
 * This module imports `@forge/events` directly and MUST NEVER be imported by any file reachable
 * from `src/mcp/**`. MCP handlers enqueue exclusively via `src/app/jobs/enqueueFromMcp.ts`.
 */
import { Queue } from '@forge/events';
import type { JobType } from '../contracts/enums';

export const HOTSWAP_QUEUE_KEY = 'hotswap-jobs';
export const MAX_EVENTS_PER_PUSH = 50; // `06` §7.4
export const MAX_BYTES_PER_PUSH = 200 * 1024; // 200 KB (`06` §7.4)

export interface QueueEventEnvelope {
  body: {
    jobId?: string;
    jobType: JobType;
    params: Record<string, unknown>;
  };
  delayInSeconds?: number;
}

export interface QueuePushDriver {
  push(events: QueueEventEnvelope[]): Promise<{ jobId: string }>;
}

export interface QueuePort {
  pushOne(event: QueueEventEnvelope): Promise<{ jobId: string }>;
  pushBatch(events: readonly QueueEventEnvelope[]): Promise<{ batchCount: number; jobIds: string[] }>;
}

/** Splits an event array into chunks respecting both `<= 50` events and `<= 200 KB` UTF-8 per push. */
export function chunkQueueEvents(events: readonly QueueEventEnvelope[]): QueueEventEnvelope[][] {
  const chunks: QueueEventEnvelope[][] = [];
  let current: QueueEventEnvelope[] = [];
  let currentBytes = 2; // '[]'

  for (const ev of events) {
    const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1;
    if (
      current.length > 0 &&
      (current.length >= MAX_EVENTS_PER_PUSH || currentBytes + evBytes > MAX_BYTES_PER_PUSH)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 2;
    }
    current.push(ev);
    currentBytes += evBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function createQueuePort(driver: QueuePushDriver): QueuePort {
  return {
    async pushOne(event) {
      return driver.push([event]);
    },
    async pushBatch(events) {
      const chunks = chunkQueueEvents(events);
      const jobIds: string[] = [];
      for (const ch of chunks) {
        const res = await driver.push(ch);
        jobIds.push(res.jobId);
      }
      return { batchCount: chunks.length, jobIds };
    },
  };
}

export function createForgeQueuePort(queueKey = HOTSWAP_QUEUE_KEY): QueuePort {
  const queue = new Queue({ key: queueKey });
  return createQueuePort({
    async push(events) {
      const res = await queue.push(events);
      const jobId = typeof res === 'string' ? res : String((res as { jobId?: string }).jobId ?? '');
      return { jobId };
    },
  });
}
