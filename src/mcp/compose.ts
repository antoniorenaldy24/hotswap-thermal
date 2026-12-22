/**
 * MCP Dependency Composition Root (`04` §5.5 item 6, INV-02).
 *
 * CRITICAL SECURITY INVARIANT (`no-asapp-in-mcp` + `mcp-closure-report`):
 * - Accepts ONLY branded `AsUserJiraPort` (NEVER `asAppPort.ts`).
 * - Background enqueueing goes EXCLUSIVELY through audited `src/app/jobs/enqueueFromMcp.ts`
 *   (NEVER imports `@forge/events` or `src/platform/queue.ts`).
 */
import type { AgentCallSource } from '../contracts/enums';
import { generateUlid, type PrngPort } from '../core/ulid';
import { DbClient } from '../db/client';
import { enqueueFromMcp, type McpQueuePushLike } from '../app/jobs/enqueueFromMcp';
import { createCryptoPrngPort } from '../platform/crypto';
import { createAsUserJiraPort, type AsUserJiraPort } from '../platform/jira/asUserPort';
import {
  createForgeKvsPort,
  createKvsSigner,
  type KvsPort,
  type KvsSignerPort,
} from '../platform/kvs';
import {
  createForgeRealtimeTransport,
  RealtimePublisher,
  type RealtimePublisherPort,
} from '../platform/realtime';

export const MCP_LAST_INVOKED_KVS_KEY = 'mcp:lastInvokedAt:v1';

export interface McpRuntimeDeps {
  db: DbClient;
  jira: AsUserJiraPort;
  kvs: KvsPort;
  signer: KvsSignerPort;
  realtime: RealtimePublisherPort;
  enqueueFromMcp: typeof enqueueFromMcp;
  mcpQueue?: McpQueuePushLike;
  prng: PrngPort;
  nowMs: () => number;
  newRequestId: () => string;
  /** Distinguishes external MCP/Rovo/Automation calls from in-app Console/UI calls (`05` §6.8, `X8` ATC). */
  source: AgentCallSource;
}

function isForgeInvocationContext(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== 'object') return false;
  return (
    'cloudId' in candidate ||
    'installContext' in candidate ||
    'localId' in candidate ||
    'moduleKey' in candidate ||
    'contextToken' in candidate ||
    'accountId' in candidate
  );
}

export function composeMcpDeps(overrides?: Partial<McpRuntimeDeps>): McpRuntimeDeps {
  const safeOverrides = isForgeInvocationContext(overrides) ? undefined : overrides;
  const nowMs = safeOverrides?.nowMs ?? (() => Date.now());
  const prng = safeOverrides?.prng ?? createCryptoPrngPort();
  const kvs = safeOverrides?.kvs ?? createForgeKvsPort();
  const db = safeOverrides?.db ?? new DbClient({ clock: { nowMs } });
  const signer = safeOverrides?.signer ?? createKvsSigner(kvs);
  const realtime =
    safeOverrides?.realtime ?? new RealtimePublisher(createForgeRealtimeTransport(), nowMs);

  return {
    db,
    jira: safeOverrides?.jira ?? createAsUserJiraPort(),
    kvs,
    signer,
    realtime,
    enqueueFromMcp: safeOverrides?.enqueueFromMcp ?? enqueueFromMcp,
    ...(safeOverrides?.mcpQueue ? { mcpQueue: safeOverrides.mcpQueue } : {}),
    prng,
    nowMs,
    newRequestId: safeOverrides?.newRequestId ?? (() => generateUlid({ nowMs }, prng)),
    source: safeOverrides?.source ?? 'MCP',
  };
}
