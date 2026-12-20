import { Queue } from '@forge/events';
import {
  HotswapError,
  McpEnqueueParamsSchemas,
  type McpEnqueueable,
  type McpJobParams,
} from '../../contracts/index';
import { generateUlid, type PrngPort } from '../../core/ulid';
import type { DbClient } from '../../db/client';
import { enqueueJobRow } from '../../db/jobRepo';
import { createCryptoPrngPort } from '../../platform/crypto';

/**
 * Audited MCP background-job enqueue allowlist (`04` §5.5 item 7, H4-P2, T-SEC-21).
 *
 * The ONLY file in the `src/mcp/**` transitive closure allowed to import `@forge/events`.
 * Enforces strict ID-only Zod validation so callers can never pass arbitrary account IDs
 * or free text to `asApp` consumers (confused-deputy defense).
 */
export interface McpQueuePushLike {
  push(event: {
    body: { jobId?: string; jobType: McpEnqueueable; params: Record<string, unknown> };
    delayInSeconds?: number;
  }): Promise<string | { jobId?: string }>;
}

const defaultQueue = new Queue({ key: 'hotswap-jobs' });

function parseAllowedMcpParams<T extends McpEnqueueable>(
  type: T,
  params: McpJobParams[T],
): McpJobParams[T] {
  const schema = McpEnqueueParamsSchemas[type];
  if (!schema) {
    throw new HotswapError('E_VALIDATION', `Job type '${String(type)}' is not permitted from MCP`);
  }
  const parsed = schema.safeParse(params);
  if (!parsed.success) {
    throw new HotswapError('E_VALIDATION', `Invalid MCP enqueue payload for ${type}`, {
      issues: parsed.error.issues,
    });
  }
  return parsed.data as McpJobParams[T];
}

export async function enqueueFromMcp<T extends McpEnqueueable>(
  type: T,
  params: McpJobParams[T],
  options?: { delayInSeconds?: number; queue?: McpQueuePushLike; jobId?: string },
): Promise<{ jobId: string }> {
  const validated = parseAllowedMcpParams(type, params);
  const targetQueue: McpQueuePushLike = options?.queue ?? (defaultQueue as unknown as McpQueuePushLike);
  const res = await targetQueue.push({
    body: {
      ...(options?.jobId ? { jobId: options.jobId } : {}),
      jobType: type,
      params: validated as Record<string, unknown>,
    },
    ...(options?.delayInSeconds ? { delayInSeconds: options.delayInSeconds } : {}),
  });
  const jobId = typeof res === 'string' ? res : String(res?.jobId ?? options?.jobId ?? '');
  return { jobId };
}

/**
 * Coalesced MCP-safe enqueue (`04` §5.9 M10-P1, T-JOB-01/02, T-APP-JSM-02):
 * Inserts into `job` table using `uk_coalesce (job_type, coalesce_key, queued_marker=1)` first;
 * pushes to `@forge/events` ONLY if this call won the coalesce slot (`affectedRows === 1`).
 */
export async function enqueueCoalescedFromMcp<T extends McpEnqueueable>(
  db: DbClient,
  type: T,
  params: McpJobParams[T],
  options: {
    coalesceKey: string;
    createdBy: string;
    delayInSeconds?: number;
    demoBatchId?: string | null;
    nowDbMs?: number;
    prng?: PrngPort;
    queue?: McpQueuePushLike;
  },
): Promise<{ enqueued: boolean; jobId: string }> {
  const validated = parseAllowedMcpParams(type, params);
  const nowDb = options.nowDbMs ?? (await db.nowDbMs());
  const jobId = generateUlid({ nowMs: () => nowDb }, options.prng ?? createCryptoPrngPort());

  const rowRes = await enqueueJobRow(db, {
    jobId,
    jobType: type,
    coalesceKey: options.coalesceKey,
    paramsJson: JSON.stringify(validated),
    createdBy: options.createdBy,
    demoBatchId: options.demoBatchId ?? null,
    nowDbMs: nowDb,
  });

  if (!rowRes.enqueued) {
    return { enqueued: false, jobId };
  }

  await enqueueFromMcp(type, validated, {
    delayInSeconds: options.delayInSeconds,
    queue: options.queue,
    jobId,
  });
  return { enqueued: true, jobId };
}
