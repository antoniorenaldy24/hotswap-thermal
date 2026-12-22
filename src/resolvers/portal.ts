/**
 * Free JSM Portal Remote-Hands Cut-Sheet Resolver (`portalRequestDetail`, `04` §5.11, `05` §6.9, TB-3, S0-G07).
 *
 * STRICT SECURITY & PRIVACY INVARIANTS:
 * - Derives `issueKey` EXCLUSIVELY from `context.extension.request.key` — never accepts arbitrary `waveId`/`issueKey` from client payload.
 * - Verifies `AuthzSession.requirePortalAccess(db, issueKey, wave.wave_id)` on EVERY call:
 *   `asUser GET /rest/servicedeskapi/request/{issueKey}` 2xx AND (`accountId ∈ waveRemoteHands(W)` OR `EDIT_ISSUES` preview).
 * - Returns ONLY request-scoped wave cut-sheet data — zero fleet-wide data ever crosses TB-3.
 * - Exposes all 5 portal actions: `getCutSheet`, `submitScan`, `confirmPowerOn`, `reportDoa`, `reportException`.
 */
import Resolver from '@forge/resolver';
import { z } from 'zod';
import {
  HotswapError,
  PortalConfirmPowerOnInputSchema,
  PortalReportDoaInputSchema,
  PortalReportExceptionInputSchema,
  ScanSubmissionV1Schema,
} from '../contracts/index';
import type { PrngPort } from '../core/ulid';
import { AuthzSession } from '../app/authz/authzService';
import type { McpQueuePushLike } from '../app/jobs/enqueueFromMcp';
import {
  confirmPowerOn as confirmPowerOnService,
  getPortalCutSheet,
  reportPortalDoa,
  reportPortalException,
  submitPortalScan,
} from '../app/portal/portalCutSheetService';
import { DbClient } from '../db/client';
import {
  computeIdempotencyHash,
  getIdempotencyRecord,
  putIdempotencyRecord,
} from '../db/securityRepo';
import { getWaveByIssueKey } from '../db/waveRepo';
import { createCryptoPrngPort } from '../platform/crypto';
import { createAsUserJiraPort, type AsUserJiraPort } from '../platform/jira/asUserPort';
import {
  createForgeKvsPort,
  createKvsSigner,
  getAppConfigV1,
  type KvsPort,
  type KvsSignerPort,
} from '../platform/kvs';
import {
  createForgeRealtimeTransport,
  RealtimePublisher,
  type RealtimePublisherPort,
} from '../platform/realtime';

export interface PortalResolverContext {
  accountId?: string;
  accountType?: string;
  extension?: {
    request?: { key?: string };
  };
}

export interface PortalResolverRuntimeDeps {
  db?: DbClient;
  jiraAsUser?: AsUserJiraPort;
  kvs?: KvsPort;
  signer?: KvsSignerPort;
  realtime?: RealtimePublisherPort;
  mcpQueue?: McpQueuePushLike;
  prng?: PrngPort;
  nowMs?: () => number;
}

interface ResolvedPortalRequest {
  db: DbClient;
  kvs: KvsPort;
  signer: KvsSignerPort;
  realtime: RealtimePublisherPort;
  prng: PrngPort;
  issueKey: string;
  waveId: string;
  accountId: string;
  isLicensedAgentPreview: boolean;
  netboxTargetKind: 'MODULE' | 'INVENTORY_ITEM';
}

async function authorizePortalCall(
  context: PortalResolverContext | undefined,
  deps?: PortalResolverRuntimeDeps,
): Promise<ResolvedPortalRequest> {
  const issueKey = context?.extension?.request?.key;
  if (!issueKey || typeof issueKey !== 'string') {
    throw new HotswapError('E_NOT_FOUND', 'No JSM request key found in portal context');
  }

  const nowMs = deps?.nowMs ?? (() => Date.now());
  const db = deps?.db ?? new DbClient({ clock: { nowMs } });
  const jiraAsUser = deps?.jiraAsUser ?? createAsUserJiraPort();
  const kvs = deps?.kvs ?? createForgeKvsPort();
  const signer = deps?.signer ?? createKvsSigner(kvs);
  const realtime =
    deps?.realtime ?? new RealtimePublisher(createForgeRealtimeTransport(), nowMs);
  const prng = deps?.prng ?? createCryptoPrngPort();

  const wave = await getWaveByIssueKey(db, issueKey);
  if (!wave) {
    throw new HotswapError('E_NOT_FOUND', `No HOTSWAP swap wave is linked to request ${issueKey}`);
  }

  const authz = new AuthzSession(jiraAsUser, kvs, nowMs);
  const callerAccountId =
    typeof context?.accountId === 'string' && context.accountId.trim().length > 0
      ? context.accountId.trim()
      : undefined;
  const portalCtx = await authz.requirePortalAccess(db, issueKey, String(wave.wave_id), callerAccountId);
  const cfg = await getAppConfigV1(kvs).catch(() => null);

  return {
    db,
    kvs,
    signer,
    realtime,
    prng,
    issueKey,
    waveId: String(wave.wave_id),
    accountId: portalCtx.accountId,
    isLicensedAgentPreview: portalCtx.isLicensedAgentPreview,
    netboxTargetKind: cfg?.netboxTargetKind ?? 'MODULE',
  };
}

/**
 * Pure injectable factory for all 5 Portal Resolver handlers (tested directly in Vitest for TB-3 / T-SEC-24 / T-PORTAL-*).
 */
export function createPortalResolverHandlers(deps?: PortalResolverRuntimeDeps) {
  return {
    async getCutSheet({ context }: { payload?: unknown; context?: PortalResolverContext }) {
      const req = await authorizePortalCall(context, deps);
      const cutSheet = await getPortalCutSheet(req.db, req.waveId);
      return {
        ok: true,
        ...cutSheet,
        isLicensedAgentPreview: req.isLicensedAgentPreview,
      };
    },

    async submitScan({ payload, context }: { payload?: unknown; context?: PortalResolverContext }) {
      const req = await authorizePortalCall(context, deps);
      const parsed = ScanSubmissionV1Schema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid scan submission payload', {
          issues: parsed.error.issues,
        });
      }
      const outcome = await submitPortalScan(
        {
          db: req.db,
          signer: req.signer,
          realtime: req.realtime,
          mcpQueue: deps?.mcpQueue,
          prng: req.prng,
          netboxTargetKind: req.netboxTargetKind,
        },
        {
          waveId: req.waveId,
          submission: parsed.data,
          actorAaid: req.accountId,
          channel: 'PORTAL',
        },
      );
      return { ok: true, ...outcome };
    },

    async confirmPowerOn({ payload, context }: { payload?: unknown; context?: PortalResolverContext }) {
      const req = await authorizePortalCall(context, deps);
      const parsed = PortalConfirmPowerOnInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid confirmPowerOn payload', {
          issues: parsed.error.issues,
        });
      }
      const res = await confirmPowerOnService(
        { db: req.db, realtime: req.realtime, prng: req.prng },
        {
          waveId: req.waveId,
          slotPath: parsed.data.slotPath,
          actorAaid: req.accountId,
          evidence: 'PORTAL_POWER_ON_OK',
        },
      );
      return { ok: true, ...res };
    },

    async reportDoa({ payload, context }: { payload?: unknown; context?: PortalResolverContext }) {
      const req = await authorizePortalCall(context, deps);
      const parsed = PortalReportDoaInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid reportDoa payload', {
          issues: parsed.error.issues,
        });
      }
      const res = await reportPortalDoa(
        {
          db: req.db,
          signer: req.signer,
          realtime: req.realtime,
          mcpQueue: deps?.mcpQueue,
          prng: req.prng,
          netboxTargetKind: req.netboxTargetKind,
        },
        {
          waveId: req.waveId,
          slotPath: parsed.data.slotPath,
          doaSerialScanned: parsed.data.doaSerialScanned,
          clientRequestId: parsed.data.clientRequestId,
          actorAaid: req.accountId,
          channel: 'PORTAL',
        },
      );
      return { ok: true, ...res };
    },

    async reportException({ payload, context }: { payload?: unknown; context?: PortalResolverContext }) {
      const req = await authorizePortalCall(context, deps);
      const parsed = PortalReportExceptionInputSchema.extend({
        clientRequestId: z.string().min(1).max(64).optional(),
      }).safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid reportException payload', {
          issues: parsed.error.issues,
        });
      }
      const key = parsed.data.clientRequestId?.trim();
      const idemHash = key ? computeIdempotencyHash('portal:reportException', req.accountId, key) : null;
      if (idemHash) {
        const existing = await getIdempotencyRecord(req.db, idemHash);
        if (existing !== null) {
          return {
            ...(JSON.parse(existing) as Record<string, unknown>),
            replayed: true,
          };
        }
      }
      const res = await reportPortalException(
        { db: req.db, realtime: req.realtime, prng: req.prng },
        {
          waveId: req.waveId,
          slotPath: parsed.data.slotPath,
          code: parsed.data.code,
          note: parsed.data.note,
          actorAaid: req.accountId,
        },
      );
      if (idemHash) {
        await putIdempotencyRecord(req.db, {
          idemHash,
          tool: 'portal:reportException',
          responseJson: JSON.stringify(res),
        });
      }
      return res;
    },
  };
}

const resolver = new Resolver();
const liveHandlers = createPortalResolverHandlers();

resolver.define('getCutSheet', (req) =>
  liveHandlers.getCutSheet({ payload: req.payload, context: req.context as PortalResolverContext }),
);
resolver.define('submitScan', (req) =>
  liveHandlers.submitScan({ payload: req.payload, context: req.context as PortalResolverContext }),
);
resolver.define('confirmPowerOn', (req) =>
  liveHandlers.confirmPowerOn({ payload: req.payload, context: req.context as PortalResolverContext }),
);
resolver.define('reportDoa', (req) =>
  liveHandlers.reportDoa({ payload: req.payload, context: req.context as PortalResolverContext }),
);
resolver.define('reportException', (req) =>
  liveHandlers.reportException({ payload: req.payload, context: req.context as PortalResolverContext }),
);

export const handler = resolver.getDefinitions();
