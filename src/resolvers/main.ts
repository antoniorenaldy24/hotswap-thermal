/**
 * Main UI Resolver (`main-resolver`: `rack-wall-page`, `wave-custody-panel`, `hotswap-admin`, `04` §5.11).
 *
 * Implements EVERY resolver in `04` §5.11 with:
 * - Strict Stage-A (`BROWSE_PROJECTS` / `EDIT_ISSUES` / `ADMINISTER`) and Stage-B (`waveCages(W)` / cage projects) authz.
 * - Zero secret leakage (`06` §7.2): secrets NEVER returned except `secretOnce` once on `rotateHmac`.
 * - Byte-identical `mcpConsoleExecute` parity directly invoking `MCP_HANDLER_MAP` (`asUser` only, `L-08`).
 * - Packed 4-byte/cell `getHallView` encoding (`05` §6.3, <= 64 KiB).
 * - `simulatePortalScan` executing `submitPortalScan` with hashed `channel = 'NOC_SIMULATED'` (B8).
 */
import Resolver from '@forge/resolver';
import { webTrigger } from '@forge/api';
import { z } from 'zod';
import {
  AdminBindBridgeIssueInputSchema,
  AdminCreateBridgeIssueInputSchema,
  ApproveSubstitutionInputSchema,
  BayTransitionInputSchema,
  CommitWaveInputSchema,
  DRIFT_VERDICTS,
  FAULT_AXES,
  GetHallViewInputSchema,
  HotswapError,
  McpConsoleExecuteInputSchema,
  NocConfirmPowerOnInputSchema,
  ReserveSpareInputSchema,
  RunCascadeInputSchema,
  ScanSubmissionV1Schema,
  SeedDemoInputSchema,
  SignalV1Schema,
  SolveResolverInputSchema,
  SpareCapModeSchema,
  SlotPathSchema,
  UlidSchema,
  type BayState,
  type CoolingClass,
  type DriftVerdict,
  type FaultAxis,
  type LotStatus,
  type SlotState,
  type SpareCapMode,
} from '../contracts/index';
import { verifyCageChain } from '../core/custodyCrypto';
import {
  explainSpareCoverDays,
  formatPpmPercent,
} from '../core/explain';
import { BAD_BAY_WINDOW_MS, computeLotPosterior, evaluateBadBay } from '../core/hazardEngine';
import { computeFleetImpact, computeSlotImpact } from '../core/impactModel';
import { compareAscii } from '../core/ports';
import type { RmaEvent } from '../core/rmaMachine';
import { generateUlid, type PrngPort } from '../core/ulid';
import { AuthzSession } from '../app/authz/authzService';
import { HEADER_PROP_KEY, patchPartPropKey } from '../app/bridge/bridgeService';
import { executeCaptainAsk } from '../app/captain/captainRouter';
import {
  createEpochSealForCage,
  exportSealedCustodyBundle,
} from '../app/custody/custodyQueryService';
import {
  approveDispatchHold as approveDispatchHoldService,
  rejectDispatchHold as rejectDispatchHoldService,
} from '../app/dispatch/dispatchApprovalService';
import { approveUnrecordedSwapReconcile } from '../app/drift/driftService';
import {
  ingestSignals,
  overrideLotQuarantine,
  parseLogDryRun,
  transitionBayHuman,
} from '../app/faults/faultService';
import { enqueueCoalescedFromMcp, type McpQueuePushLike } from '../app/jobs/enqueueFromMcp';
import {
  loadPlanningContextFromDb,
  MAX_SYNC_SOLVE_FAULTS,
  planSwapWave,
  runRandomCascadeAndPlan,
  verifyWaveCertificateFromDb,
} from '../app/planning/wavePlanService';
import {
  cancelWave as cancelWaveService,
  commitWave as commitWaveService,
  reserveSpareFromRetryPlan,
} from '../app/waves/waveCommitService';
import {
  approveCrossCageSubstitution,
  confirmPowerOn,
  submitPortalScan,
} from '../app/portal/portalCutSheetService';
import { runSpike0Probes } from '../app/probes/spike0';
import {
  generateLemonEscalationPack,
  recordBurnInResult,
  transitionRmaCase,
} from '../app/rma/rmaService';
import {
  adminRotateHmacKey,
  adminRotateSigningKey,
  bindExistingBridgeIssue,
  createCageBridgeIssue,
  getValidatorHeartbeat,
  probeValidatorLive,
} from '../app/setup/setupService';
import {
  listDispatchApprovals as listDispatchApprovalsRepo,
  listRecentAgentCalls,
} from '../db/agentLedgerRepo';
import { buildInPlaceholders, DbClient } from '../db/client';
import {
  getCageLedgerHead,
  getCustodySeal,
  listAllCanonicalLegsForCage,
  listSigningKeys,
} from '../db/custodyRepo';
import type { FaultEventRow } from '../db/faultRepo';
import { getSerialUnit, listLotHealths } from '../db/inventoryRepo';
import { enqueueJobRow, listUiEventsSince } from '../db/jobRepo';
import { listLineageRmaCasesInWindow } from '../db/rmaRepo';
import {
  computeIdempotencyHash,
  getIdempotencyRecord,
  insertAuditLog,
  putIdempotencyRecord,
  resolveIntegrityFinding,
} from '../db/securityRepo';
import {
  getSlotByPath,
  listSpareCages,
  listUnclaimedFaultedSlots,
  upsertSpareCage,
} from '../db/topoRepo';
import { getWaveById, getWaveByIssueKey } from '../db/waveRepo';
import { MCP_LAST_INVOKED_KVS_KEY } from '../mcp/compose';
import { MCP_HANDLER_MAP } from '../mcp/handlers';
import { importTopologyFromAssets } from '../app/assets/assetsTopologyService';
import { AUTOMATION_RULE_PACK } from '../app/automation/rulePack';
import { exploreDemoHallOneClick, getHallTimeline } from '../app/cinema/hallTimelineService';
import { publishEvidenceDossier, resolveProofCard } from '../app/evidence/dossierService';
import { planPrePositioningFromDb } from '../app/planning/prepositionService';
import {
  getTamperSandboxBundle,
  runTamperMutationMatrix,
} from '../app/tamper/tamperTheaterService';
import { getHallThermalTwinState, runHallCduWhatIf } from '../app/thermal/thermalService';
import {
  computeIndustryImpactProjection,
  INDUSTRY_LENSES,
  type IndustryLensId,
} from '../core/industryLenses';
import {
  ConfluenceRestClient,
  createAsUserConfluencePort,
  type AsUserConfluencePort,
} from '../platform/confluence/confluenceClient';
import { createCryptoPrngPort, verifyEd25519 } from '../platform/crypto';
import { createAsAppJiraPort, type AsAppJiraPort } from '../platform/jira/asAppPort';
import { createAsUserJiraPort, type AsUserJiraPort } from '../platform/jira/asUserPort';
import { JiraRestClient } from '../platform/jira/routes';
import {
  AppConfigV1Schema,
  CAPABILITY_PROBE_CACHE_KEY,
  createForgeKvsPort,
  createKvsSigner,
  getAppConfigV1,
  getUserSpareCapMode,
  saveAppConfigV1,
  setUserSpareCapMode,
  type KvsPort,
  type KvsSignerPort,
} from '../platform/kvs';
import { LlmAdapter } from '../platform/llm';
import { createForgeLlmAdapter } from '../platform/llmForge';
import { createForgeQueuePort, type QueuePort } from '../platform/queue';
import {
  createForgeRealtimeTransport,
  RealtimePublisher,
  type RealtimePublisherPort,
} from '../platform/realtime';
import { getDetectiveHealthStatus } from '../workers/detective';
import { ensureSchemaReady } from '../workers/migrate';
import { pollPropertyMailboxAcks } from '../workers/jobs/propertyMailbox';

export interface MainResolverRuntimeDeps {
  db?: DbClient;
  jiraAsUser?: AsUserJiraPort;
  jiraAsApp?: AsAppJiraPort;
  confluenceAsUser?: AsUserConfluencePort;
  kvs?: KvsPort;
  signer?: KvsSignerPort;
  realtime?: RealtimePublisherPort;
  queue?: QueuePort;
  llm?: LlmAdapter | null;
  prng?: PrngPort;
  nowMs?: () => number;
  getWebTriggerUrl?: (key: string) => Promise<string | null>;
}

const MAX_PARSE_LOG_BYTES = 262_144;
const MAX_PARSE_LOG_LINES = 5_000;

async function withResolverIdempotency<T extends Record<string, unknown>>(params: {
  db: DbClient;
  actorAaid: string;
  scope: string;
  clientRequestId?: string;
  execute: () => Promise<T>;
}): Promise<T & { replayed?: boolean }> {
  const key = params.clientRequestId?.trim();
  if (!key) {
    return params.execute();
  }
  const idemHash = computeIdempotencyHash(params.scope, params.actorAaid, key);
  const existing = await getIdempotencyRecord(params.db, idemHash);
  if (existing !== null) {
    return {
      ...(JSON.parse(existing) as T),
      replayed: true,
    };
  }
  const result = await params.execute();
  await putIdempotencyRecord(params.db, {
    idemHash,
    tool: params.scope,
    responseJson: JSON.stringify(result),
  });
  return result;
}

const SLOT_STATE_PACK: Record<SlotState, number> = {
  HEALTHY: 0,
  WARN: 1,
  FAULTED: 2,
  SWAP_IN_PROGRESS: 3,
  EMPTY: 4,
};

const BAY_STATE_PACK: Record<BayState, number> = {
  OK: 0,
  QUARANTINED: 1,
  INSPECTION: 2,
};

const LOT_STATUS_PACK: Record<LotStatus, number> = {
  OK: 0,
  RELEASED_OVERRIDE: 0,
  INSUFFICIENT_N: 1,
  WATCH: 2,
  QUARANTINED: 3,
};

function adaptQueueToMcpPush(queue: QueuePort): McpQueuePushLike {
  return {
    async push(ev) {
      return queue.pushOne({
        body: ev.body,
        ...(ev.delayInSeconds ? { delayInSeconds: ev.delayInSeconds } : {}),
      });
    },
  };
}

function buildRuntime(deps?: MainResolverRuntimeDeps) {
  const nowMs = deps?.nowMs ?? (() => Date.now());
  const prng = deps?.prng ?? createCryptoPrngPort();
  const db = deps?.db ?? new DbClient({ clock: { nowMs } });
  const kvs = deps?.kvs ?? createForgeKvsPort();
  const jiraAsUser = deps?.jiraAsUser ?? createAsUserJiraPort();
  const jiraAsApp = deps?.jiraAsApp ?? createAsAppJiraPort();
  const confluenceAsUser = deps?.confluenceAsUser ?? createAsUserConfluencePort();
  const signer = deps?.signer ?? createKvsSigner(kvs);
  const realtime =
    deps?.realtime ?? new RealtimePublisher(createForgeRealtimeTransport(), nowMs);
  const queue = deps?.queue ?? createForgeQueuePort();
  const mcpQueue = adaptQueueToMcpPush(queue);
  const authz = new AuthzSession(jiraAsUser, kvs, nowMs);
  const getWebTriggerUrl =
    deps?.getWebTriggerUrl ??
    (async (key: string) => {
      try {
        return await webTrigger.getUrl(key);
      } catch {
        return null;
      }
    });
  const getLlm = (): LlmAdapter | null => {
    if (deps?.llm !== undefined) return deps.llm;
    try {
      return createForgeLlmAdapter(kvs, nowMs);
    } catch {
      return null;
    }
  };
  return {
    db,
    kvs,
    jiraAsUser,
    jiraAsApp,
    confluenceAsUser,
    signer,
    realtime,
    queue,
    mcpQueue,
    authz,
    prng,
    nowMs,
    getWebTriggerUrl,
    getLlm,
  };
}

const SaveSetupInputSchema = z.object({
  opsProjectKey: z.string().regex(/^[A-Z][A-Z0-9_]{1,15}$/).optional(),
  serviceDeskId: z.string().min(1).max(32).optional(),
  waveRequestTypeId: z.string().min(1).max(32).optional(),
  jsmAvailable: z.boolean().optional(),
  assetsWriteBack: z.boolean().optional(),
  assetsWorkspaceId: z.string().min(1).max(128).optional(),
  netboxTargetKind: z.enum(['MODULE', 'INVENTORY_ITEM']).optional(),
  swapPowerOnWindowMin: z.number().int().min(1).max(1440).optional(),
  idleRateCentsGpuHr: z.number().int().min(0).optional(),
  xid63EscalateThreshold: z.number().int().min(2).max(20).optional(),
  burnInSoakHours: z.number().int().min(1).max(168).optional(),
  burnInAllowedSkips: z.array(z.string().min(1).max(128)).optional(),
  rmaDefaultRemedy: z.string().min(1).max(500).optional(),
  custodyMinRetentionDays: z.number().int().min(1).max(3650).optional(),
  custodyPruneAtQuotaPct: z.number().int().min(10).max(99).optional(),
  driftDeltasViaMcpOnlyConfirmed: z.boolean().optional(),
  rovoDisabledOverride: z.boolean().optional(),
  dispatchHoldTtlMin: z.number().int().min(5).max(1440).optional(),
  singleAdminDemoMode: z.boolean().optional(),
});

const SaveCagesInputSchema = z.object({
  cages: z
    .array(
      z.object({
        cageId: z.string().min(1).max(32),
        siteCode: z.string().min(1).max(32),
        hall: z.string().min(1).max(32),
        projectKey: z.string().regex(/^[A-Z][A-Z0-9_]{1,15}$/),
        techCapSwaps: z.number().int().min(1).max(64),
        laborCents: z.number().int().min(0),
        remoteHandsAaids: z.array(z.string().min(1).max(128)),
        bridgeIssueKey: z.string().min(1).max(32).nullable().optional(),
      }),
    )
    .min(1)
    .max(64),
});

export interface MainResolverContext {
  accountId?: string;
  accountType?: string;
  extension?: {
    issue?: { key?: string };
    project?: { key?: string };
  };
}

const WAVE_BIGINT_KEYS = [
  'optimal_obj60',
  'greedy_obj60',
  'optimal_cash60',
  'greedy_cash60',
  'max_violation',
  'expires_at',
  'created_at',
  'updated_at',
] as const;

const ASSIGN_BIGINT_KEYS = ['edge_obj60', 'edge_cash60', 'installed_at', 'verified_at'] as const;
const LEG_BIGINT_KEYS = ['created_at'] as const;
const RETRY_BIGINT_KEYS = ['expires_at', 'consumed_at'] as const;

function coerceNumericRow<T extends Record<string, unknown>>(row: T, keys: readonly string[]): T {
  const out: Record<string, unknown> = { ...row };
  for (const k of keys) {
    if (k in out && out[k] !== null && out[k] !== undefined && typeof out[k] !== 'number') {
      const n = Number(out[k]);
      if (Number.isFinite(n)) out[k] = n;
    }
  }
  return out as T;
}

async function resolveCagesForLocations(
  db: DbClient,
  locationRefs: readonly string[],
): Promise<string[]> {
  const cages = new Set<string>();
  const slotPaths: string[] = [];
  for (const raw of locationRefs) {
    const loc = String(raw ?? '');
    if (loc.startsWith('slot:')) {
      const sp = loc.slice(5);
      if (sp) slotPaths.push(sp);
    } else {
      const m = /^(?:cage|bench|burnin|unknown):([^:]+)|^resv:([^:]+):/.exec(loc);
      const cid = m?.[1] ?? m?.[2];
      if (cid) cages.add(cid);
    }
  }
  if (slotPaths.length > 0) {
    const uniq = [...new Set(slotPaths)];
    const rows = await db.queryLimited<{ home_cage_id: string }>(
      `SELECT DISTINCT home_cage_id FROM topo_slot WHERE slot_path IN ${buildInPlaceholders(uniq.length)} LIMIT ?`,
      uniq,
      Math.max(50, uniq.length),
    );
    for (const r of rows) {
      if (r.home_cage_id) cages.add(String(r.home_cage_id));
    }
  }
  return [...cages].sort(compareAscii);
}

async function resolveRmaTargetCages(
  db: DbClient,
  target: { rmaId?: string; serial?: string; lineageId?: string; targetCageId?: string },
): Promise<string[]> {
  const locs: string[] = [];
  const extraCages = new Set<string>();
  if (target.targetCageId) extraCages.add(target.targetCageId);

  let lineageId = target.lineageId;
  let serial = target.serial;
  if (target.rmaId) {
    const rmaRows = await db.query<{ serial: string; lineage_id: string; replacement_serial: string | null }>(
      'SELECT serial, lineage_id, replacement_serial FROM rma_case WHERE rma_id = ? LIMIT 1',
      [target.rmaId],
    );
    const r = rmaRows[0];
    if (r) {
      if (!serial) serial = String(r.serial);
      if (!lineageId) lineageId = String(r.lineage_id);
      if (r.replacement_serial) {
        const repRows = await db.query<{ location_ref: string }>(
          'SELECT location_ref FROM serial_unit WHERE serial = ? LIMIT 1',
          [String(r.replacement_serial)],
        );
        if (repRows[0]?.location_ref) locs.push(String(repRows[0].location_ref));
      }
    }
  }
  if (serial) {
    const uRows = await db.query<{ location_ref: string; lineage_id: string }>(
      'SELECT location_ref, lineage_id FROM serial_unit WHERE serial = ? LIMIT 1',
      [serial],
    );
    if (uRows[0]) {
      locs.push(String(uRows[0].location_ref));
      if (!lineageId) lineageId = String(uRows[0].lineage_id);
    }
  }
  if (lineageId) {
    const linUnits = await db.queryLimited<{ location_ref: string }>(
      'SELECT location_ref FROM serial_unit WHERE lineage_id = ? LIMIT ?',
      [lineageId],
      50,
    );
    for (const u of linUnits) locs.push(String(u.location_ref));
  }
  const fromLocs = await resolveCagesForLocations(db, locs);
  for (const c of fromLocs) extraCages.add(c);
  return [...extraCages].sort(compareAscii);
}

/**
 * Pure injectable factory for ALL `main-resolver` endpoints (`04` §5.11).
 */
export function createMainResolverHandlers(deps?: MainResolverRuntimeDeps) {
  const listAllCageIds = async (db: DbClient): Promise<string[]> => {
    const cages = await listSpareCages(db, 200);
    return cages.map((c) => String(c.cage_id)).sort(compareAscii);
  };

  return {
    // -------------------------------------------------------------------------
    // Bootstrap, KPI strip & User Prefs
    // -------------------------------------------------------------------------
    async getBootstrap() {
      const rt = buildRuntime(deps);
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      if (!cfg?.opsProjectKey) {
        return {
          ok: true,
          configured: false,
          opsProjectKey: null,
          capabilities: null,
          kpi: null,
          activeDemoBatch: null,
          spareCapMode: 'HARD_STALL' as SpareCapMode,
        };
      }

      const stageA = await rt.authz.requireStageA('BROWSE_PROJECTS');
      await ensureSchemaReady(rt.db, rt.kvs, `bootstrap:${stageA.accountId}`);
      const [
        spareCapMode,
        capCache,
        mcpLast,
        demoRows,
        faultCounts,
        quarBays,
        quarLots,
        netboxPending,
        hallsRows,
        faultedSlots,
      ] = await Promise.all([
        getUserSpareCapMode(rt.kvs, stageA.accountId).catch(() => 'HARD_STALL' as SpareCapMode),
        rt.kvs.get<Record<string, unknown>>(CAPABILITY_PROBE_CACHE_KEY).catch(() => undefined),
        rt.kvs.get<{ at?: number; tool?: string }>(MCP_LAST_INVOKED_KVS_KEY).catch(() => undefined),
        rt.db.query<{ batch_id: string; seed: number; profile: string; status: string; created_at: number }>(
          "SELECT batch_id, seed, profile, status, created_at FROM demo_batch WHERE status IN ('SEEDING', 'ACTIVE') ORDER BY created_at DESC LIMIT 1",
        ),
        rt.db.queryLimited<{ fault_axis: string; cnt: number | string }>(
          "SELECT f.fault_axis, COUNT(DISTINCT f.slot_path) AS cnt FROM fault_event f JOIN topo_slot s ON s.slot_path = f.slot_path WHERE s.slot_state IN ('FAULTED', 'SWAP_IN_PROGRESS', 'WARN') AND f.fault_axis IN ('CARD_HW', 'SLOT_HW', 'UNMAPPED') GROUP BY f.fault_axis LIMIT ?",
          [],
          10,
        ),
        rt.db.query<{ cnt: number | string }>(
          "SELECT COUNT(*) AS cnt FROM topo_slot WHERE bay_state = 'QUARANTINED'",
        ),
        rt.db.query<{ cnt: number | string }>(
          "SELECT COUNT(*) AS cnt FROM lot_health WHERE status = 'QUARANTINED'",
        ),
        rt.db.query<{ cnt: number | string }>(
          "SELECT COUNT(*) AS cnt FROM netbox_delta WHERE ack_state IN ('PENDING', 'PUBLISHED')",
        ),
        rt.db.queryLimited<{ hall: string }>('SELECT DISTINCT hall FROM topo_slot ORDER BY hall ASC LIMIT ?', [], 32),
        rt.db.queryLimited<{ slot_path: string }>(
          "SELECT slot_path FROM topo_slot WHERE slot_state IN ('FAULTED', 'SWAP_IN_PROGRESS') ORDER BY slot_path ASC LIMIT ?",
          [],
          500,
        ),
      ]);

      // Compute KPI strip impact & spare cover days per SKU (`05` §6.2, INV-15)
      const planCtx = await loadPlanningContextFromDb(rt.db, {
        idleRateCentsGpuHr: cfg.idleRateCentsGpuHr,
      });
      const fleetImpact = computeFleetImpact(
        planCtx.impactWorld,
        faultedSlots.map((s) => String(s.slot_path)),
        spareCapMode,
      );

      const onHandBySku = new Map<string, number>();
      for (const u of planCtx.units) {
        if (!u.lotQuarantined && u.ntfCount < 2) {
          onHandBySku.set(u.sku, (onHandBySku.get(u.sku) ?? 0) + 1);
        }
      }
      const spareCover = [...planCtx.skuMap.values()]
        .sort((a, b) => compareAscii(a.sku_class, b.sku_class))
        .map((s) => {
          const sku = String(s.sku_class);
          const onHand = onHandBySku.get(sku) ?? 0;
          const installedCount = planCtx.installedBySku.get(sku) ?? 0;
          const fail90 = planCtx.failures90dBySku.get(sku) ?? 0;
          const lambdaHat =
            (Number(s.lambda_prior_fail) + fail90) /
            Math.max(1, Number(s.lambda_prior_gpu_days) + installedCount * 90);
          const dailyDemand = lambdaHat * installedCount;
          const coverDays = dailyDemand > 0 ? Math.round((onHand / dailyDemand) * 10) / 10 : null;
          const explain = explainSpareCoverDays({
            cageId: 'FLEET',
            skuClass: sku,
            onHandUnits: onHand,
            installedCount,
            trailingFailures90d: fail90,
            trailingGpuDays90d: Math.max(1, installedCount * 90),
            priorFail: Number(s.lambda_prior_fail),
            priorGpuDays: Number(s.lambda_prior_gpu_days),
            leadTimeDays: Number(s.lead_time_days),
          });
          return { sku, onHand, coverDays, explain };
        });

      const openFaultsByAxis: Record<string, number> = { CARD_HW: 0, SLOT_HW: 0, UNMAPPED: 0 };
      for (const r of faultCounts) {
        openFaultsByAxis[String(r.fault_axis)] = Number(r.cnt);
      }

      const mcpActive = Boolean(mcpLast?.at && rt.nowMs() - Number(mcpLast.at) <= 7 * 86_400_000);
      const demo = demoRows[0];

      return {
        ok: true,
        configured: true,
        opsProjectKey: cfg.opsProjectKey,
        serviceDeskId: cfg.serviceDeskId ?? null,
        jsmAvailable: cfg.jsmAvailable,
        rovoDisabledOverride: cfg.rovoDisabledOverride,
        halls: hallsRows.map((h) => String(h.hall)),
        spareCapMode,
        permissions: stageA.permissions,
        capabilities: {
          ...(capCache ?? {}),
          mcpActive,
          mcpLastInvokedAt: mcpLast?.at ?? null,
        },
        kpi: {
          capacityOfflineRateCentsHr: fleetImpact.totalRateCentsHr,
          capacityOfflineOneTimeCents: fleetImpact.totalCkptPenaltyCents,
          capacityOfflineHeadline: fleetImpact.displayHeadline,
          capacityOfflineExplain: fleetImpact.explain,
          openFaultsByAxis,
          baysQuarantined: Number(quarBays[0]?.cnt ?? 0),
          lotsOnHold: Number(quarLots[0]?.cnt ?? 0),
          netboxPending: Number(netboxPending[0]?.cnt ?? 0),
          spareCover,
        },
        activeDemoBatch: demo
          ? {
              batchId: String(demo.batch_id),
              seed: Number(demo.seed),
              profile: String(demo.profile),
              status: String(demo.status),
              createdAt: Number(demo.created_at),
            }
          : null,
      };
    },

    async setSpareCapMode({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ mode: SpareCapModeSchema }).safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid spareCapMode', { issues: parsed.error.issues });
      }
      await setUserSpareCapMode(rt.kvs, stageA.accountId, parsed.data.mode);
      return { ok: true, mode: parsed.data.mode };
    },

    // -------------------------------------------------------------------------
    // Rack Wall Packed Hall View & Slot Detail (`05` §6.3)
    // -------------------------------------------------------------------------
    async getHallView({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = GetHallViewInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid hall parameter', { issues: parsed.error.issues });
      }
      const hall = parsed.data.hall;

      const allCages = await listSpareCages(rt.db, 200);
      const allCageIds = allCages.map((c) => String(c.cage_id)).sort(compareAscii);
      const sb = await rt.authz.checkStageBCages(rt.db, allCageIds, 'BROWSE_PROJECTS', 'FILTER');

      const [slots, serialsInHall, lots, openDrifts, domMembers, activeWaveSlots, activeFaultAxes, jobDomains] = await Promise.all([
        rt.db.queryLimited<{
          slot_path: string;
          row_code: string;
          rack_path: string;
          cooling_class: CoolingClass;
          required_sku: string;
          home_cage_id: string;
          installed_sn: string | null;
          slot_state: SlotState;
          bay_state: BayState;
          updated_at: number;
        }>(
          'SELECT slot_path, row_code, rack_path, cooling_class, required_sku, home_cage_id, installed_sn, slot_state, bay_state, updated_at FROM topo_slot WHERE hall = ? ORDER BY slot_path ASC LIMIT ?',
          [hall],
          3000,
        ),
        rt.db.queryLimited<{ serial: string; sku_class: string; lot_id: string; card_suspect: number }>(
          "SELECT serial, sku_class, lot_id, card_suspect FROM serial_unit WHERE location_ref LIKE ? LIMIT ?",
          [`slot:${hall}.%`],
          3000,
        ),
        listLotHealths(rt.db, undefined, 500),
        rt.db.queryLimited<{ slot_path: string; verdict: DriftVerdict }>(
          "SELECT slot_path, verdict FROM drift_finding WHERE resolution = 'OPEN' AND slot_path LIKE ? LIMIT ?",
          [`${hall}.%`],
          3000,
        ),
        rt.db.queryLimited<{ slot_path: string; domain_id: string }>(
          'SELECT slot_path, domain_id FROM domain_member WHERE slot_path LIKE ? AND job_marker = 1 ORDER BY slot_path ASC LIMIT ?',
          [`${hall}.%`],
          2048,
        ),
        rt.db.queryLimited<{ slot_path: string }>(
          "SELECT DISTINCT a.slot_path FROM swap_assignment a JOIN swap_wave w ON w.wave_id = a.wave_id WHERE w.status IN ('PLANNED', 'COMMITTING', 'ACTIVE') AND a.slot_path LIKE ? LIMIT ?",
          [`${hall}.%`],
          1000,
        ),
        rt.db.queryLimited<{ slot_path: string; fault_axis: FaultAxis }>(
          "SELECT f.slot_path, f.fault_axis FROM fault_event f JOIN topo_slot s ON s.slot_path = f.slot_path WHERE s.hall = ? AND s.slot_state IN ('FAULTED', 'SWAP_IN_PROGRESS', 'WARN') AND f.fault_axis IN ('CARD_HW', 'SLOT_HW', 'UNMAPPED') ORDER BY f.observed_at DESC LIMIT ?",
          [hall],
          1000,
        ),
        rt.db.queryLimited<{
          domain_id: string;
          domain_kind: string;
          gpu_count: number;
          replica_gpus: number;
          rate_cents_gpu_hr: number;
        }>(
          "SELECT domain_id, domain_kind, gpu_count, replica_gpus, rate_cents_gpu_hr FROM job_domain WHERE domain_kind <> 'NVLINK' LIMIT ?",
          [],
          200,
        ),
      ]);

      const visibleSlots = slots.filter((s) => sb.permittedCages.has(String(s.home_cage_id)));

      const serialMap = new Map(serialsInHall.map((u) => [String(u.serial), u]));
      const lotStatusMap = new Map(lots.map((l) => [`${l.sku_class}|${l.lot_id}`, l.status]));
      const driftVerdictBySlot = new Map<string, DriftVerdict>();
      for (const d of openDrifts) {
        const sp = String(d.slot_path);
        if (!driftVerdictBySlot.has(sp)) driftVerdictBySlot.set(sp, d.verdict);
      }
      const axisBySlot = new Map<string, FaultAxis>();
      for (const fa of activeFaultAxes) {
        const sp = String(fa.slot_path);
        if (!axisBySlot.has(sp)) axisBySlot.set(sp, fa.fault_axis);
      }
      const inWaveSet = new Set(activeWaveSlots.map((a) => String(a.slot_path)));
      const slotDomainMap = new Map<string, string>();
      for (const m of domMembers) {
        if (!slotDomainMap.has(String(m.slot_path))) {
          slotDomainMap.set(String(m.slot_path), String(m.domain_id));
        }
      }

      const skus: string[] = [];
      const skuToIdx = new Map<string, number>();
      const domains: string[] = ['']; // index 0 = unassigned
      const domainToIdx = new Map<string, number>();

      const buf = new Uint8Array(visibleSlots.length * 4);
      const serialSuffixParts: string[] = new Array<string>(visibleSlots.length);
      const faultAxisCodeChars: string[] = new Array<string>(visibleSlots.length);
      const driftCodeChars: string[] = new Array<string>(visibleSlots.length);
      const axisToChar = new Map<FaultAxis, string>(FAULT_AXES.map((a, idx) => [a, String(idx)]));
      const driftToChar = new Map<DriftVerdict, string>(DRIFT_VERDICTS.map((v, idx) => [v, String(idx)]));
      const racksMap = new Map<
        string,
        {
          row: string;
          rack: string;
          startIdx: number;
          count: number;
          cooling: CoolingClass;
          homeCageId: string;
          firstSlot: string;
        }
      >();
      const legendCounts = {
        HEALTHY: 0,
        WARN: 0,
        FAULTED: 0,
        SWAP_IN_PROGRESS: 0,
        EMPTY: 0,
        BAY_QUARANTINED: 0,
        BAY_INSPECTION: 0,
        DRIFT: 0,
      };
      let version = 0;

      for (let i = 0; i < visibleSlots.length; i++) {
        const s = visibleSlots[i]!;
        const sp = String(s.slot_path);
        const upd = Number(s.updated_at);
        if (upd > version) version = upd;

        legendCounts[s.slot_state]++;
        if (s.bay_state === 'QUARANTINED') legendCounts.BAY_QUARANTINED++;
        if (s.bay_state === 'INSPECTION') legendCounts.BAY_INSPECTION++;

        const driftVerdict = driftVerdictBySlot.get(sp);
        const hasDrift = driftVerdict !== undefined;
        if (hasDrift) {
          legendCounts.DRIFT++;
          driftCodeChars[i] = driftToChar.get(driftVerdict) ?? '.';
        } else {
          driftCodeChars[i] = '.';
        }
        const ax = axisBySlot.get(sp);
        faultAxisCodeChars[i] = ax ? (axisToChar.get(ax) ?? '.') : '.';

        const sn = s.installed_sn ? String(s.installed_sn) : '';
        serialSuffixParts[i] = sn.length >= 5 ? sn.slice(-5) : sn.padStart(5, '-');

        const rkKey = String(s.rack_path);
        const existingRack = racksMap.get(rkKey);
        if (existingRack) {
          existingRack.count++;
        } else {
          const rackCode = rkKey.split('.')[2] ?? rkKey;
          racksMap.set(rkKey, {
            row: String(s.row_code),
            rack: rackCode,
            startIdx: i,
            count: 1,
            cooling: s.cooling_class,
            homeCageId: String(s.home_cage_id),
            firstSlot: sp,
          });
        }

        const unit = s.installed_sn ? serialMap.get(String(s.installed_sn)) : undefined;
        const cardSuspect = unit && Number(unit.card_suspect) === 1 ? 1 : 0;
        const inWave = inWaveSet.has(sp) ? 1 : 0;

        const b0 =
          (SLOT_STATE_PACK[s.slot_state] & 0x07) |
          ((BAY_STATE_PACK[s.bay_state] & 0x03) << 3) |
          ((hasDrift ? 1 : 0) << 5) |
          (cardSuspect << 6) |
          (inWave << 7);

        const sku = String(s.required_sku);
        let skuIdx = skuToIdx.get(sku);
        if (skuIdx === undefined) {
          skuIdx = skus.length;
          skus.push(sku);
          skuToIdx.set(sku, skuIdx);
        }

        const lotStatus: LotStatus = unit
          ? (lotStatusMap.get(`${unit.sku_class}|${unit.lot_id}`) ?? 'OK')
          : 'OK';
        const domId = slotDomainMap.get(sp);
        let domIdx = 0;
        if (domId) {
          const existingIdx = domainToIdx.get(domId);
          if (existingIdx !== undefined) {
            domIdx = existingIdx;
          } else {
            domIdx = domains.length;
            domains.push(domId);
            domainToIdx.set(domId, domIdx);
          }
        }

        const b2 = ((LOT_STATUS_PACK[lotStatus] & 0x03) << 6) | ((domIdx >> 8) & 0x3f);
        const b3 = domIdx & 0xff;

        const base = i * 4;
        buf[base] = b0;
        buf[base + 1] = skuIdx & 0xff;
        buf[base + 2] = b2;
        buf[base + 3] = b3;
      }

      // Cage dock summaries with techCapSwaps for INV-15 popover (`05` §6.2 M8-P4)
      const spareCounts = await rt.db.queryLimited<{ location_ref: string; sku_class: string; cnt: number | string }>(
        "SELECT location_ref, sku_class, COUNT(*) AS cnt FROM serial_unit WHERE state = 'SPARE_AVAIL' AND pending_intent IS NULL GROUP BY location_ref, sku_class LIMIT ?",
        [],
        500,
      );
      const cageSparesMap = new Map<string, Record<string, number>>();
      for (const sc of spareCounts) {
        const loc = String(sc.location_ref);
        if (!loc.startsWith('cage:')) continue;
        const cid = loc.slice(5);
        const entry = cageSparesMap.get(cid) ?? {};
        entry[String(sc.sku_class)] = Number(sc.cnt);
        cageSparesMap.set(cid, entry);
      }

      const hallCages = allCages
        .filter((c) => sb.permittedCages.has(String(c.cage_id)) && (String(c.hall) === hall || String(c.cage_id).endsWith('SPC-Z')))
        .map((c) => ({
          cageId: String(c.cage_id),
          hall: String(c.hall),
          techCapSwaps: Number(c.tech_cap_swaps),
          techCapLabel: `Tech capacity: ${Number(c.tech_cap_swaps)} swaps per wave (admin-set)`,
          laborCents: Number(c.labor_cents),
          onHandBySku: cageSparesMap.get(String(c.cage_id)) ?? {},
        }));

      const domainRateLookup = new Map<string, number>();
      for (const jd of jobDomains) {
        const gpus =
          jd.domain_kind === 'SYNC_TRAIN'
            ? Number(jd.gpu_count)
            : Math.max(1, Number(jd.replica_gpus));
        domainRateLookup.set(String(jd.domain_id), gpus * Number(jd.rate_cents_gpu_hr));
      }
      const domainRatesCentsHr = domains.map((d) => (d ? (domainRateLookup.get(d) ?? 0) : 0));

      return {
        ok: true,
        hall,
        version,
        slotCount: visibleSlots.length,
        cells: Buffer.from(buf).toString('base64'),
        serialSuffixes: serialSuffixParts.join(''),
        racks: [...racksMap.values()],
        faultAxisCodes: faultAxisCodeChars.join(''),
        driftCodes: driftCodeChars.join(''),
        skus,
        domains,
        domainRatesCentsHr,
        legendCounts,
        cages: hallCages,
        ...(sb.filteredCages.length > 0 ? { filteredCages: sb.filteredCages } : {}),
      };
    },

    async getSlotDetail({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ slotPath: SlotPathSchema }).safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid slotPath', { issues: parsed.error.issues });
      }
      const slot = await getSlotByPath(rt.db, parsed.data.slotPath);
      if (!slot) throw new HotswapError('E_NOT_FOUND', `Slot ${parsed.data.slotPath} not found`);

      await rt.authz.checkStageBCages(rt.db, [String(slot.home_cage_id)], 'BROWSE_PROJECTS', 'REQUIRE_ALL');

      const nowDb = await rt.db.nowDbMs();
      const since30d = Math.max(0, nowDb - BAD_BAY_WINDOW_MS);
      const [unit, faults30d, mode, cfg, activeAssigns] = await Promise.all([
        slot.installed_sn ? getSerialUnit(rt.db, String(slot.installed_sn)) : Promise.resolve(null),
        rt.db.queryLimited<FaultEventRow>(
          'SELECT dedupe_hash, event_id, slot_path, serial, gpu_uuid, signal_code, xid_code, fault_axis, policy, observed_at, observed_src, ingest_channel, raw_excerpt, reporter, applied_at, demo_batch_id FROM fault_event WHERE slot_path = ? AND observed_at >= ? ORDER BY observed_at DESC LIMIT ?',
          [slot.slot_path, since30d],
          100,
        ),
        getUserSpareCapMode(rt.kvs, stageA.accountId).catch(() => 'HARD_STALL' as SpareCapMode),
        getAppConfigV1(rt.kvs).catch(() => null),
        rt.db.queryLimited<{ wave_id: string; attempt: number; scan_state: string; assigned_serial: string | null }>(
          "SELECT a.wave_id, a.attempt, a.scan_state, a.assigned_serial FROM swap_assignment a JOIN swap_wave w ON w.wave_id = a.wave_id WHERE a.slot_path = ? AND w.status IN ('PLANNED', 'COMMITTING', 'ACTIVE') ORDER BY a.attempt DESC LIMIT ?",
          [slot.slot_path],
          5,
        ),
      ]);

      const bayEval = evaluateBadBay({
        slotPath: slot.slot_path,
        cooling: slot.cooling_class,
        currentBayState: slot.bay_state,
        bayClearedAtMs: Number(slot.bay_cleared_at),
        nowMs: nowDb,
        events: faults30d
          .filter((f) => f.fault_axis === 'SLOT_HW')
          .map((f) => ({
            serial: f.serial ? String(f.serial) : null,
            axis: f.fault_axis,
            signalCode: String(f.signal_code),
            observedAtMs: Number(f.observed_at),
          })),
      });

      const planCtx = await loadPlanningContextFromDb(rt.db, {
        idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
        nowDbMs: nowDb,
      });
      const impact = computeSlotImpact(planCtx.impactWorld, slot.slot_path, mode);
      const singleSlotFleetImpact = computeFleetImpact(planCtx.impactWorld, [slot.slot_path], mode);

      return {
        ok: true,
        slot,
        unit,
        faults30d,
        bayEvaluation: bayEval,
        bayExplain: bayEval.explain,
        impact: {
          ...impact,
          affectedDomainIds: [...impact.touchedSyncDomainIds, ...impact.touchedElasticDomainIds],
        },
        impactExplain: singleSlotFleetImpact.explain,
        activeAssignments: activeAssigns,
      };
    },

    // -------------------------------------------------------------------------
    // Solve, Plan, Certificate Chunks & Waves
    // -------------------------------------------------------------------------
    async solve({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = SolveResolverInputSchema.safeParse(payload ?? {});
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid solve payload', { issues: parsed.error.issues });
      }
      const allCageIds = await listAllCageIds(rt.db);
      const sb = await rt.authz.checkStageBCages(rt.db, allCageIds, 'BROWSE_PROJECTS', 'FILTER');
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);

      const faultedProbe = await listUnclaimedFaultedSlots(rt.db, parsed.data.scopePath, MAX_SYNC_SOLVE_FAULTS + 1);
      const visibleFaulted = faultedProbe.filter((s) => sb.permittedCages.has(String(s.home_cage_id)));
      if (visibleFaulted.length > MAX_SYNC_SOLVE_FAULTS) {
        const nowDb = await rt.db.nowDbMs();
        const jobId = generateUlid({ nowMs: () => nowDb }, rt.prng);
        const paramsObj = {
          scopePath: parsed.data.scopePath,
          mode: parsed.data.mode,
          createdBy: stageA.accountId,
          permittedCages: [...sb.permittedCages].sort(compareAscii),
        };
        const enq = await enqueueJobRow(rt.db, {
          jobId,
          jobType: 'SOLVE_LARGE',
          paramsJson: JSON.stringify(paramsObj),
          createdBy: stageA.accountId,
          nowDbMs: nowDb,
        });
        if (enq.enqueued) {
          await rt.queue.pushOne({ body: { jobId: enq.jobId, jobType: 'SOLVE_LARGE', params: paramsObj } });
        }
        return { ok: true, asyncJobId: enq.jobId, coalesced: !enq.enqueued, faultCount: visibleFaulted.length };
      }

      const plan = await planSwapWave(
        {
          db: rt.db,
          realtime: rt.realtime,
          prng: rt.prng,
          idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
        },
        {
          scopePath: parsed.data.scopePath,
          mode: parsed.data.mode,
          createdBy: stageA.accountId,
          permittedCages: sb.permittedCages,
          filteredCages: sb.filteredCages,
        },
      );
      const { rawPlan: _omit, ...summary } = plan;
      return { ok: true, ...summary, greedyAssignments: plan.rawPlan.greedy.assignments };
    },

    async getPlan({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ waveId: UlidSchema }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid waveId');
      const wave = await getWaveById(rt.db, parsed.data.waveId);
      if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${parsed.data.waveId} not found`);
      await rt.authz.checkStageBWave(rt.db, parsed.data.waveId, 'BROWSE_PROJECTS', 'REQUIRE_ALL');

      const [assignments, custodyLegs, retryPlans] = await Promise.all([
        rt.db.queryLimited<Record<string, unknown>>(
          'SELECT a.wave_id, a.slot_path, a.attempt, a.assign_kind, a.pulled_serial_expected, a.pulled_serial_scanned, a.assigned_serial, a.installed_serial_scanned, a.substitution_of, a.source_cage_id, a.eta_min, a.edge_obj60, a.edge_cash60, a.plan_digest, a.scan_state, a.exception_code, a.scanned_by, a.installed_at, a.verified_at, a.verify_evidence, s.chassis_type, s.cooling_class, s.home_cage_id FROM swap_assignment a LEFT JOIN topo_slot s ON s.slot_path = a.slot_path WHERE a.wave_id = ? ORDER BY a.slot_path ASC, a.attempt ASC LIMIT ?',
          [parsed.data.waveId],
          500,
        ),
        rt.db.queryLimited<Record<string, unknown>>(
          'SELECT cage_id, seq, leg, serial, loc_ref, delta, event_type, channel, actor_aaid, entry_hash, created_at FROM custody_leg WHERE wave_id = ? ORDER BY seq ASC, leg ASC LIMIT ?',
          [parsed.data.waveId],
          300,
        ),
        rt.db.queryLimited<Record<string, unknown>>(
          'SELECT wave_id, slot_path, for_attempt, reason, assign_kind, serial, source_cage_id, eta_min, plan_digest, expires_at, consumed_at FROM retry_plan WHERE wave_id = ? AND consumed_at = 0 ORDER BY slot_path ASC LIMIT ?',
          [parsed.data.waveId],
          100,
        ),
      ]);

      const legCages = [...new Set(custodyLegs.map((l) => String(l.cage_id ?? '')).filter(Boolean))];
      const cageSignatures: Record<string, { signed: boolean; keyId: string | null }> = {};
      if (legCages.length > 0) {
        const heads = await rt.db.queryLimited<{
          cage_id: string;
          signed_root_b64: string | null;
          sig_key_id: string | null;
        }>(
          `SELECT cage_id, signed_root_b64, sig_key_id FROM cage_ledger_head WHERE cage_id IN ${buildInPlaceholders(legCages.length)} LIMIT ?`,
          legCages,
          50,
        );
        for (const h of heads) {
          cageSignatures[String(h.cage_id)] = {
            signed: Boolean(h.signed_root_b64 && h.sig_key_id),
            keyId: h.sig_key_id ? String(h.sig_key_id) : null,
          };
        }
      }

      return {
        ok: true,
        wave: coerceNumericRow(wave as unknown as Record<string, unknown>, WAVE_BIGINT_KEYS),
        assignments: assignments.map((a) => coerceNumericRow(a, ASSIGN_BIGINT_KEYS)),
        custodyLegs: custodyLegs.map((l) => coerceNumericRow(l, LEG_BIGINT_KEYS)),
        retryPlans: retryPlans.map((r) => coerceNumericRow(r, RETRY_BIGINT_KEYS)),
        cageSignatures,
      };
    },

    async getCertChunk({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ waveId: UlidSchema, n: z.number().int().min(0).max(100) }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid cert chunk request');
      const wave = await getWaveById(rt.db, parsed.data.waveId);
      if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${parsed.data.waveId} not found`);
      await rt.authz.checkStageBWave(rt.db, parsed.data.waveId, 'BROWSE_PROJECTS', 'REQUIRE_ALL');

      const rows = await rt.db.query<{ chunk_no: number; body: string }>(
        'SELECT chunk_no, body FROM wave_cert_chunk WHERE wave_id = ? AND chunk_no = ? LIMIT 1',
        [parsed.data.waveId, parsed.data.n],
      );
      if (!rows[0]) throw new HotswapError('E_NOT_FOUND', `Certificate chunk ${parsed.data.n} not found`);
      return {
        ok: true,
        waveId: parsed.data.waveId,
        chunkNo: Number(rows[0].chunk_no),
        totalChunks: Number(wave.cert_chunks),
        certSha256: String(wave.cert_sha256),
        body: String(rows[0].body),
      };
    },

    async listWaves() {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const allCageIds = await listAllCageIds(rt.db);
      const sb = await rt.authz.checkStageBCages(rt.db, allCageIds, 'BROWSE_PROJECTS', 'FILTER');
      const rawWaves = await rt.db.queryLimited<Record<string, unknown>>(
        'SELECT wave_id, status, scope_path, spare_cap_mode, fault_count, expedite_count, blocked_bay_count, optimal_obj60, greedy_obj60, optimal_cash60, greedy_cash60, jira_issue_key, cert_verified, max_violation, created_by, created_at, updated_at, expires_at FROM swap_wave ORDER BY created_at DESC LIMIT ?',
        [],
        100,
      );
      if (rawWaves.length === 0) {
        return { ok: true, waves: [] };
      }

      // Load latest-attempt assignment state + cages for progress bar counts & Stage-B filtering (`05` §6.5, B5/M9)
      const waveIds = rawWaves.map((w) => String(w.wave_id));
      const waveAssignRows = await rt.db.queryLimited<{
        wave_id: string;
        slot_path: string;
        attempt: number;
        scan_state: string;
        source_cage_id: string | null;
        home_cage_id: string | null;
      }>(
        `SELECT a.wave_id, a.slot_path, a.attempt, a.scan_state, a.source_cage_id, s.home_cage_id FROM swap_assignment a LEFT JOIN topo_slot s ON s.slot_path = a.slot_path WHERE a.wave_id IN ${buildInPlaceholders(waveIds.length)} ORDER BY a.wave_id ASC, a.slot_path ASC, a.attempt ASC LIMIT ?`,
        waveIds,
        4000,
      );

      const cagesByWave = new Map<string, Set<string>>();
      const latestByWaveSlot = new Map<string, Map<string, string>>();
      for (const r of waveAssignRows) {
        const wid = String(r.wave_id);
        let cSet = cagesByWave.get(wid);
        if (!cSet) {
          cSet = new Set<string>();
          cagesByWave.set(wid, cSet);
        }
        if (r.home_cage_id) cSet.add(String(r.home_cage_id));
        if (r.source_cage_id) cSet.add(String(r.source_cage_id));

        let slotMap = latestByWaveSlot.get(wid);
        if (!slotMap) {
          slotMap = new Map<string, string>();
          latestByWaveSlot.set(wid, slotMap);
        }
        slotMap.set(String(r.slot_path), String(r.scan_state));
      }

      const enrichWave = (w: Record<string, unknown>) => {
        const wid = String(w.wave_id);
        const slotMap = latestByWaveSlot.get(wid);
        let verifiedCount = 0;
        const totalCount = slotMap ? slotMap.size : Number(w.fault_count ?? 0);
        if (slotMap) {
          for (const st of slotMap.values()) {
            if (st === 'VERIFIED') verifiedCount++;
          }
        }
        return {
          ...coerceNumericRow(w, WAVE_BIGINT_KEYS),
          verified_count: verifiedCount,
          total_count: totalCount,
        };
      };

      if (sb.filteredCages.length === 0) {
        return { ok: true, waves: rawWaves.map(enrichWave) };
      }

      const waves = rawWaves
        .filter((w) => {
          const cages = cagesByWave.get(String(w.wave_id));
          if (!cages || cages.size === 0) return true;
          for (const c of cages) {
            if (!sb.permittedCages.has(c)) return false;
          }
          return true;
        })
        .map(enrichWave);
      return {
        ok: true,
        waves,
        filteredCages: sb.filteredCages,
      };
    },

    async getIssuePanelData({
      payload,
      context,
    }: {
      payload?: unknown;
      context?: MainResolverContext;
    }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      // On live Forge (`context !== undefined`), derive issueKey strictly from trusted Forge extension context
      let issueKey: string;
      if (context !== undefined) {
        const ctxKey = context.extension?.issue?.key;
        if (typeof ctxKey !== 'string' || ctxKey.length < 1 || ctxKey.length > 32) {
          throw new HotswapError('E_NOT_FOUND', 'No Jira issue key found in issue panel context');
        }
        issueKey = ctxKey;
      } else {
        const parsed = z.object({ issueKey: z.string().min(1).max(32) }).safeParse(payload);
        if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid issueKey');
        issueKey = parsed.data.issueKey;
      }
      const wave = await getWaveByIssueKey(rt.db, issueKey);
      if (wave) {
        await rt.authz.checkStageBWave(rt.db, String(wave.wave_id), 'BROWSE_PROJECTS', 'REQUIRE_ALL');
        const [assignments, legs, deltaRows] = await Promise.all([
          rt.db.queryLimited<Record<string, unknown>>(
            'SELECT slot_path, attempt, assign_kind, assigned_serial, installed_serial_scanned, source_cage_id, scan_state, exception_code, verify_evidence FROM swap_assignment WHERE wave_id = ? ORDER BY slot_path ASC, attempt ASC LIMIT ?',
            [wave.wave_id],
            200,
          ),
          rt.db.queryLimited<Record<string, unknown>>(
            'SELECT cage_id, seq, leg, serial, loc_ref, delta, event_type, channel, actor_aaid, entry_hash, created_at FROM custody_leg WHERE wave_id = ? ORDER BY seq ASC, leg ASC LIMIT ?',
            [wave.wave_id],
            200,
          ),
          rt.db.queryLimited<{ ack_state: string }>(
            "SELECT ack_state FROM netbox_delta WHERE jira_issue_key = ? AND ack_state <> 'SUPERSEDED' LIMIT ?",
            [issueKey],
            200,
          ),
        ]);
        let pendingCount = 0;
        let publishedCount = 0;
        let ackedCount = 0;
        let rejectedCount = 0;
        for (const d of deltaRows) {
          const st = String(d.ack_state);
          if (st === 'PENDING') pendingCount++;
          else if (st === 'PUBLISHED') publishedCount++;
          else if (st === 'ACKED') ackedCount++;
          else if (st === 'REJECTED') rejectedCount++;
        }
        const ackState: 'REJECTED' | 'PENDING' | 'ACKED' | 'NONE' =
          rejectedCount > 0
            ? 'REJECTED'
            : pendingCount + publishedCount > 0
              ? 'PENDING'
              : ackedCount > 0
                ? 'ACKED'
                : 'NONE';
        return {
          ok: true,
          kind: 'WAVE' as const,
          wave: coerceNumericRow(wave as unknown as Record<string, unknown>, WAVE_BIGINT_KEYS),
          assignments,
          custodyLegs: legs.map((l) => coerceNumericRow(l, LEG_BIGINT_KEYS)),
          bridgeState: {
            ackState,
            pendingCount,
            publishedCount,
            ackedCount,
            rejectedCount,
            totalCount: deltaRows.length,
          },
        };
      }
      const rmaRows = await rt.db.queryLimited<Record<string, unknown>>(
        'SELECT rma_id, serial, lineage_id, state, fault_axis, oem_rma_ref, replacement_serial, opened_at FROM rma_case WHERE jira_issue_key = ? LIMIT ?',
        [issueKey],
        20,
      );
      if (rmaRows.length > 0) {
        const lineageId = String(rmaRows[0]!.lineage_id ?? '');
        const rmaCages = await resolveRmaTargetCages(rt.db, {
          rmaId: String(rmaRows[0]!.rma_id ?? ''),
          serial: String(rmaRows[0]!.serial ?? ''),
          lineageId: lineageId || undefined,
        });
        if (rmaCages.length > 0) {
          await rt.authz.checkStageBCages(rt.db, rmaCages, 'BROWSE_PROJECTS', 'REQUIRE_ALL');
        }
        let lineage: Record<string, unknown> | null = null;
        let units: Array<Record<string, unknown>> = [];
        let escalationPack: Record<string, unknown> | null = null;
        if (lineageId) {
          const [linRows, unitRows, packRows] = await Promise.all([
            rt.db.query<Record<string, unknown>>(
              'SELECT lineage_id, root_serial, generations, rma_count_365d, lemon_level, escalation_pack_id, updated_at FROM lineage WHERE lineage_id = ? LIMIT 1',
              [lineageId],
            ),
            rt.db.queryLimited<Record<string, unknown>>(
              'SELECT serial, sku_class, lot_id, state, location_ref, generation, ntf_count, first_install_at, burn_in_started_at FROM serial_unit WHERE lineage_id = ? ORDER BY generation ASC LIMIT ?',
              [lineageId],
              50,
            ),
            rt.db.query<Record<string, unknown>>(
              'SELECT pack_id, lineage_id, lemon_level, sha256, created_at FROM escalation_pack WHERE lineage_id = ? ORDER BY created_at DESC LIMIT 1',
              [lineageId],
            ),
          ]);
          lineage = linRows[0] ?? null;
          units = unitRows;
          escalationPack = packRows[0] ?? null;
        }
        return { ok: true, kind: 'RMA' as const, rmaCases: rmaRows, lineage, units, escalationPack };
      }
      return { ok: true, kind: 'NONE' as const };
    },

    async commitWave({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = CommitWaveInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid commitWave input', { issues: parsed.error.issues });
      }
      const allCageIds = await listAllCageIds(rt.db);
      const editablePool = await rt.authz.checkStageBCages(rt.db, allCageIds, 'EDIT_ISSUES', 'FILTER');
      const res = await commitWaveService(
        {
          db: rt.db,
          jiraAsUser: rt.jiraAsUser,
          kvs: rt.kvs,
          signer: rt.signer,
          realtime: rt.realtime,
          mcpQueue: rt.mcpQueue,
          prng: rt.prng,
        },
        {
          waveId: parsed.data.waveId,
          planDigest: parsed.data.planDigest,
          actorAaid: stageA.accountId,
          channel: 'UI',
          idempotencyKey: parsed.data.idempotencyKey,
          permittedCages: editablePool.permittedCages,
          assertWaveCagesEditable: async (wid) => {
            await rt.authz.checkStageBWave(rt.db, wid, 'EDIT_ISSUES', 'REQUIRE_ALL');
          },
        },
      );
      return { ok: true, ...res };
    },

    async cancelWave({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = z
        .object({ waveId: UlidSchema, clientRequestId: z.string().min(1).max(64).optional() })
        .safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid waveId');
      await rt.authz.checkStageBWave(rt.db, parsed.data.waveId, 'EDIT_ISSUES', 'REQUIRE_ALL');
      return withResolverIdempotency({
        db: rt.db,
        actorAaid: stageA.accountId,
        scope: 'ui:cancelWave',
        clientRequestId: parsed.data.clientRequestId,
        execute: async () => {
          const res = await cancelWaveService(
            { db: rt.db, signer: rt.signer, realtime: rt.realtime, prng: rt.prng },
            { waveId: parsed.data.waveId, actorAaid: stageA.accountId, channel: 'UI' },
          );
          return { ok: true as const, ...res };
        },
      });
    },

    async reserveSpare({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = ReserveSpareInputSchema.extend({
        clientRequestId: z.string().min(1).max(64).optional(),
      }).safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid reserveSpare input', { issues: parsed.error.issues });
      }
      return withResolverIdempotency({
        db: rt.db,
        actorAaid: stageA.accountId,
        scope: 'ui:reserveSpare',
        clientRequestId: parsed.data.clientRequestId,
        execute: async () => {
          const res = await reserveSpareFromRetryPlan(
            { db: rt.db, signer: rt.signer, realtime: rt.realtime, prng: rt.prng },
            {
              waveId: parsed.data.waveId,
              slotPath: parsed.data.slotPath,
              planDigest: parsed.data.planDigest,
              actorAaid: stageA.accountId,
              channel: 'UI',
              assertCagesEditable: async (cages) => {
                await rt.authz.checkStageBCages(rt.db, cages, 'EDIT_ISSUES', 'REQUIRE_ALL');
              },
            },
          );
          return { ok: true as const, ...res };
        },
      });
    },

    async verifyCertificate({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ waveId: UlidSchema }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid waveId');
      const wave = await getWaveById(rt.db, parsed.data.waveId);
      if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${parsed.data.waveId} not found`);
      await rt.authz.checkStageBWave(rt.db, parsed.data.waveId, 'BROWSE_PROJECTS', 'REQUIRE_ALL');
      const res = await verifyWaveCertificateFromDb(rt.db, parsed.data.waveId);
      return { ok: true, ...res };
    },

    async confirmPowerOn({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = NocConfirmPowerOnInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid confirmPowerOn input', { issues: parsed.error.issues });
      }
      await rt.authz.checkStageBWave(rt.db, parsed.data.waveId, 'EDIT_ISSUES', 'REQUIRE_ALL');
      const res = await confirmPowerOn(
        { db: rt.db, realtime: rt.realtime, prng: rt.prng },
        {
          waveId: parsed.data.waveId,
          slotPath: parsed.data.slotPath,
          actorAaid: stageA.accountId,
          evidence: 'NOC_CONFIRM',
        },
      );
      return { ok: true, ...res };
    },

    async approveSubstitution({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = ApproveSubstitutionInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid approveSubstitution input', { issues: parsed.error.issues });
      }
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      const res = await approveCrossCageSubstitution(
        {
          db: rt.db,
          signer: rt.signer,
          realtime: rt.realtime,
          mcpQueue: rt.mcpQueue,
          prng: rt.prng,
          netboxTargetKind: cfg?.netboxTargetKind ?? 'MODULE',
        },
        {
          waveId: parsed.data.waveId,
          slotPath: parsed.data.slotPath,
          actorAaid: stageA.accountId,
          clientRequestId: parsed.data.clientRequestId,
          assertCagesEditable: async (cages) => {
            await rt.authz.checkStageBCages(rt.db, cages, 'EDIT_ISSUES', 'REQUIRE_ALL');
          },
        },
      );
      return { ok: true, ...res };
    },

    async simulatePortalScan({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const schema = z.object({
        waveId: UlidSchema,
        submission: ScanSubmissionV1Schema,
      });
      const parsed = schema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid simulatePortalScan input', { issues: parsed.error.issues });
      }
      await rt.authz.checkStageBWave(rt.db, parsed.data.waveId, 'EDIT_ISSUES', 'REQUIRE_ALL');
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      const outcome = await submitPortalScan(
        {
          db: rt.db,
          signer: rt.signer,
          realtime: rt.realtime,
          mcpQueue: rt.mcpQueue,
          prng: rt.prng,
          netboxTargetKind: cfg?.netboxTargetKind ?? 'MODULE',
        },
        {
          waveId: parsed.data.waveId,
          submission: parsed.data.submission,
          actorAaid: stageA.accountId,
          channel: 'NOC_SIMULATED',
        },
      );
      return { ok: true, ...outcome };
    },

    async runCascade({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = RunCascadeInputSchema.extend({
        clientRequestId: z.string().min(1).max(64).optional(),
      }).safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid runCascade input', { issues: parsed.error.issues });
      }
      const allCageIds = await listAllCageIds(rt.db);
      const sb = await rt.authz.checkStageBCages(rt.db, allCageIds, 'EDIT_ISSUES', 'FILTER');
      const mode = await getUserSpareCapMode(rt.kvs, stageA.accountId).catch(() => 'HARD_STALL' as SpareCapMode);
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      return withResolverIdempotency({
        db: rt.db,
        actorAaid: stageA.accountId,
        scope: 'ui:runCascade',
        clientRequestId: parsed.data.clientRequestId,
        execute: async () => {
          const res = await runRandomCascadeAndPlan(
            {
              db: rt.db,
              realtime: rt.realtime,
              prng: rt.prng,
              idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
            },
            {
              seed: parsed.data.seed,
              count: parsed.data.count,
              actorAaid: stageA.accountId,
              mode,
              permittedCages: sb.permittedCages,
            },
          );
          const { rawPlan: _omit, ...planSummary } = res.plan;
          return {
            ok: true as const,
            cascade: res.cascade,
            plan: {
              ...planSummary,
              greedyAssignments: res.plan.rawPlan.greedy.assignments,
            },
          };
        },
      });
    },

    // -------------------------------------------------------------------------
    // Log Drop, Bay Lifecycle & Lots
    // -------------------------------------------------------------------------
    async parseLog({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const rawObj = (payload && typeof payload === 'object' ? payload : {}) as { text?: unknown };
      if (typeof rawObj.text === 'string') {
        if (
          Buffer.byteLength(rawObj.text, 'utf8') > MAX_PARSE_LOG_BYTES ||
          rawObj.text.split(/\r?\n/).length > MAX_PARSE_LOG_LINES
        ) {
          throw new HotswapError(
            'E_INPUT_TOO_LARGE',
            `Log text exceeds bounds (${MAX_PARSE_LOG_BYTES} bytes / ${MAX_PARSE_LOG_LINES} lines max)`,
          );
        }
      }
      const parsed = z
        .object({
          text: z.string().min(1),
          bootTimeMs: z.number().int().min(0).optional(),
          nodeContext: z.string().min(1).max(160).optional(),
        })
        .safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid parseLog input', { issues: parsed.error.issues });
      }
      const allCageIds = await listAllCageIds(rt.db);
      const sb = await rt.authz.checkStageBCages(rt.db, allCageIds, 'BROWSE_PROJECTS', 'FILTER');
      const result = await parseLogDryRun(rt.db, {
        rawLog: parsed.data.text,
        bootTimeMs: parsed.data.bootTimeMs,
        defaultNodePath: parsed.data.nodeContext,
        permittedCages: sb.permittedCages,
      });
      return { ok: true, ...result };
    },

    async commitSignals({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = z
        .object({
          signals: z.array(SignalV1Schema).min(1).max(500),
          clientRequestId: z.string().min(1).max(64).optional(),
        })
        .safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid commitSignals input', { issues: parsed.error.issues });
      }
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      return withResolverIdempotency({
        db: rt.db,
        actorAaid: stageA.accountId,
        scope: 'ui:commitSignals',
        clientRequestId: parsed.data.clientRequestId,
        execute: async () => {
          const res = await ingestSignals(
            {
              db: rt.db,
              realtime: rt.realtime,
              prng: rt.prng,
              xid63EscalateThreshold: cfg?.xid63EscalateThreshold,
            },
            {
              ingestChannel: 'LOG_DROP',
              reporter: stageA.accountId,
              structuredSignals: parsed.data.signals,
              assertSlotCagesPermitted: async (cages) => {
                await rt.authz.checkStageBCages(rt.db, cages, 'EDIT_ISSUES', 'REQUIRE_ALL');
              },
            },
          );
          return { ok: true as const, ...res };
        },
      });
    },

    async bayTransition({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = BayTransitionInputSchema.extend({
        clientRequestId: z.string().min(1).max(64).optional(),
      }).safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid bayTransition input', { issues: parsed.error.issues });
      }
      const slot = await getSlotByPath(rt.db, parsed.data.slotPath);
      if (!slot) throw new HotswapError('E_NOT_FOUND', `Slot ${parsed.data.slotPath} not found`);
      await rt.authz.checkStageBCages(rt.db, [String(slot.home_cage_id)], 'EDIT_ISSUES', 'REQUIRE_ALL');

      let hasAdminister = false;
      if (slot.bay_state === 'QUARANTINED' && parsed.data.to === 'OK') {
        await rt.authz.requireAdmin();
        hasAdminister = true;
      }

      return withResolverIdempotency({
        db: rt.db,
        actorAaid: stageA.accountId,
        scope: 'ui:bayTransition',
        clientRequestId: parsed.data.clientRequestId,
        execute: async () => {
          const res = await transitionBayHuman(
            { db: rt.db, realtime: rt.realtime, prng: rt.prng },
            {
              slotPath: parsed.data.slotPath,
              to: parsed.data.to,
              actorAaid: stageA.accountId,
              hasEditIssues: stageA.permissions.EDIT_ISSUES,
              hasAdminister,
              checklist: parsed.data.checklist,
              reason: parsed.data.reason,
            },
          );
          return { ok: true as const, ...res };
        },
      });
    },

    async getLots({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          skuClass: z.string().min(1).max(64).optional(),
          lotId: z.string().min(1).max(48).optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid getLots filter');

      const rows = await listLotHealths(rt.db, parsed.data, 200);
      return {
        ok: true,
        lots: rows.map((r) => ({
          skuClass: String(r.sku_class),
          lotId: String(r.lot_id),
          nEff: Number(r.n_eff),
          kFail: Number(r.k_fail),
          pMeanPpm: Number(r.p_mean_ppm),
          pLoPpm: Number(r.p_lo_ppm),
          pHiPpm: Number(r.p_hi_ppm),
          status: r.status,
          overrideBy: r.override_by,
          overrideReason: r.override_reason,
          display: `${r.k_fail}/${r.n_eff} (${formatPpmPercent(Number(r.p_mean_ppm))}, 95% CrI ${formatPpmPercent(Number(r.p_lo_ppm))}–${formatPpmPercent(Number(r.p_hi_ppm))})`,
          explain: computeLotPosterior({
            skuClass: String(r.sku_class),
            lotId: String(r.lot_id),
            nEff: Number(r.n_eff),
            kFail: Number(r.k_fail),
            previousStatus: r.status,
          }).explain,
        })),
      };
    },

    async overrideLot({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = z
        .object({
          skuClass: z.string().min(1).max(64),
          lotId: z.string().min(1).max(48),
          reason: z.string().min(20).max(500),
        })
        .safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid overrideLot input (reason >= 20 chars required)', {
          issues: parsed.error.issues,
        });
      }
      const res = await overrideLotQuarantine(
        { db: rt.db, realtime: rt.realtime, prng: rt.prng },
        {
          skuClass: parsed.data.skuClass,
          lotId: parsed.data.lotId,
          actorAaid: admin.accountId,
          hasAdminister: true,
          reason: parsed.data.reason,
        },
      );
      return { ok: true, ...res };
    },

    // -------------------------------------------------------------------------
    // RMA Lineage, Burn-In & Lemon x2 Pack
    // -------------------------------------------------------------------------
    async getLineage({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ lineageId: z.string().min(1).max(40) }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid lineageId');

      const [linRows, units, rmaCases] = await Promise.all([
        rt.db.query<Record<string, unknown>>(
          'SELECT lineage_id, root_serial, generations, rma_count_365d, lemon_level, escalation_pack_id, updated_at FROM lineage WHERE lineage_id = ? LIMIT 1',
          [parsed.data.lineageId],
        ),
        rt.db.queryLimited<Record<string, unknown>>(
          'SELECT serial, sku_class, lot_id, state, location_ref, generation, ntf_count, first_install_at, burn_in_started_at FROM serial_unit WHERE lineage_id = ? ORDER BY generation ASC LIMIT ?',
          [parsed.data.lineageId],
          100,
        ),
        listLineageRmaCasesInWindow(rt.db, parsed.data.lineageId, 0, 100),
      ]);
      if (!linRows[0]) throw new HotswapError('E_NOT_FOUND', `Lineage ${parsed.data.lineageId} not found`);
      const linCages = await resolveCagesForLocations(
        rt.db,
        units.map((u) => String(u.location_ref ?? '')),
      );
      if (linCages.length > 0) {
        await rt.authz.checkStageBCages(rt.db, linCages, 'BROWSE_PROJECTS', 'REQUIRE_ALL');
      }
      return { ok: true, lineage: linRows[0], units, rmaCases };
    },

    async listRmaCases() {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const cases = await rt.db.queryLimited<Record<string, unknown>>(
        'SELECT r.rma_id, r.serial, r.lineage_id, r.state, r.fault_axis, r.oem_rma_ref, r.jira_issue_key, r.replacement_serial, r.opened_at, r.updated_at, l.lemon_level, l.generations FROM rma_case r LEFT JOIN lineage l ON l.lineage_id = r.lineage_id ORDER BY r.opened_at DESC LIMIT ?',
        [],
        200,
      );
      return { ok: true, cases };
    },

    async rmaTransition({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = z
        .object({
          rmaId: UlidSchema,
          event: z.enum([
            'BENCH_DIAG_PASS',
            'BENCH_DIAG_FAIL',
            'START_NTF_BURN_IN',
            'REQUEST_OEM_RMA',
            'SHIP_TO_OEM',
            'RECEIVE_REPLACEMENT',
            'RESTOCK_REPLACEMENT',
            'REPLACEMENT_DOA_FAIL',
            'CLOSE_CREDIT',
            'CLOSE_SCRAP',
          ]),
          evidence: z
            .object({
              oemRmaRef: z.string().max(64).optional(),
              replacementSerial: z.string().max(64).optional(),
              reason: z.string().max(500).optional(),
            })
            .optional(),
          replacementMeta: z
            .object({
              lotId: z.string().min(1).max(48),
              vbiosInt: z.number().int().min(0).optional(),
              gpuUuid: z.string().max(64).nullable().optional(),
              targetCageId: z.string().max(32).optional(),
            })
            .optional(),
          clientRequestId: z.string().min(1).max(64).optional(),
        })
        .safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid rmaTransition payload', { issues: parsed.error.issues });
      }
      const rmaCages = await resolveRmaTargetCages(rt.db, {
        rmaId: parsed.data.rmaId,
        targetCageId: parsed.data.replacementMeta?.targetCageId,
      });
      if (rmaCages.length > 0) {
        await rt.authz.checkStageBCages(rt.db, rmaCages, 'EDIT_ISSUES', 'REQUIRE_ALL');
      }
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      return withResolverIdempotency({
        db: rt.db,
        actorAaid: stageA.accountId,
        scope: 'ui:rmaTransition',
        clientRequestId: parsed.data.clientRequestId,
        execute: async () => {
          const res = await transitionRmaCase(
            {
              db: rt.db,
              signer: rt.signer,
              realtime: rt.realtime,
              prng: rt.prng,
              burnInSoakHours: cfg?.burnInSoakHours,
              burnInAllowedSkips: cfg?.burnInAllowedSkips,
            },
            {
              rmaId: parsed.data.rmaId,
              event: parsed.data.event as RmaEvent,
              evidence: parsed.data.evidence,
              replacementMeta: parsed.data.replacementMeta,
              actorAaid: stageA.accountId,
            },
          );
          return { ok: true as const, ...res };
        },
      });
    },

    async recordBurnIn({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = z
        .object({
          serial: z.string().min(1).max(64),
          rmaId: UlidSchema.nullable().optional(),
          diagJson: z.record(z.string(), z.unknown()),
          startedAtMs: z.number().int().min(0),
          finishedAtMs: z.number().int().min(0).optional(),
          clientRequestId: z.string().min(1).max(64).optional(),
        })
        .safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid recordBurnIn input', { issues: parsed.error.issues });
      }
      const burnInCages = await resolveRmaTargetCages(rt.db, {
        serial: parsed.data.serial,
        rmaId: parsed.data.rmaId ?? undefined,
      });
      if (burnInCages.length > 0) {
        await rt.authz.checkStageBCages(rt.db, burnInCages, 'EDIT_ISSUES', 'REQUIRE_ALL');
      }
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      return withResolverIdempotency({
        db: rt.db,
        actorAaid: stageA.accountId,
        scope: 'ui:recordBurnIn',
        clientRequestId: parsed.data.clientRequestId,
        execute: async () => {
          const res = await recordBurnInResult(
            {
              db: rt.db,
              realtime: rt.realtime,
              prng: rt.prng,
              burnInSoakHours: cfg?.burnInSoakHours,
              burnInAllowedSkips: cfg?.burnInAllowedSkips,
            },
            {
              serial: parsed.data.serial,
              rmaId: parsed.data.rmaId,
              diagJson: parsed.data.diagJson,
              startedAtMs: parsed.data.startedAtMs,
              finishedAtMs: parsed.data.finishedAtMs,
              actorAaid: stageA.accountId,
            },
          );
          return { ok: true as const, ...res };
        },
      });
    },

    async getEscalationPack({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const parsed = z
        .object({
          lineageId: z.string().min(1).max(40),
          jiraIssueKey: z.string().min(1).max(32).nullable().optional(),
        })
        .safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid lineageId');

      // Read-only lookup permitted under BROWSE_PROJECTS if an escalation pack already exists and no Jira delivery requested;
      // generating/persisting a new pack or delivering to Jira requires EDIT_ISSUES (M5).
      if (!parsed.data.jiraIssueKey) {
        await rt.authz.requireStageA('BROWSE_PROJECTS');
        const packReadCages = await resolveRmaTargetCages(rt.db, { lineageId: parsed.data.lineageId });
        if (packReadCages.length > 0) {
          await rt.authz.checkStageBCages(rt.db, packReadCages, 'BROWSE_PROJECTS', 'REQUIRE_ALL');
        }
        const existing = await rt.db.query<Record<string, unknown>>(
          'SELECT pack_id, lineage_id, lemon_level, sha256, markdown, bundle_json, cover_letter, cover_source, created_at, created_by FROM escalation_pack WHERE lineage_id = ? ORDER BY created_at DESC LIMIT 1',
          [parsed.data.lineageId],
        );
        if (existing[0]) {
          return {
            ok: true,
            packId: String(existing[0].pack_id),
            lineageId: String(existing[0].lineage_id),
            lemonLevel: Number(existing[0].lemon_level),
            sha256: String(existing[0].sha256),
            markdown: String(existing[0].markdown),
            bundleJson: String(existing[0].bundle_json),
            coverLetter: existing[0].cover_letter ? String(existing[0].cover_letter) : null,
            coverSource: String(existing[0].cover_source),
            existing: true,
          };
        }
      }

      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const packWriteCages = await resolveRmaTargetCages(rt.db, { lineageId: parsed.data.lineageId });
      if (packWriteCages.length > 0) {
        await rt.authz.checkStageBCages(rt.db, packWriteCages, 'EDIT_ISSUES', 'REQUIRE_ALL');
      }
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      const res = await generateLemonEscalationPack(
        {
          db: rt.db,
          signer: rt.signer,
          jiraForDelivery: parsed.data.jiraIssueKey ? rt.jiraAsUser : undefined,
          realtime: rt.realtime,
          prng: rt.prng,
          defaultRemedy: cfg?.rmaDefaultRemedy,
        },
        {
          lineageId: parsed.data.lineageId,
          actorAaid: stageA.accountId,
          jiraIssueKey: parsed.data.jiraIssueKey,
        },
      );
      return { ok: true, ...res };
    },

    // -------------------------------------------------------------------------
    // Drift Reconciliation & NetBox Bridge
    // -------------------------------------------------------------------------
    async startDriftRun({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      // ARM-10: Require admin + Stage-B editable check across cages before initiating fleet-wide drift job
      const admin = await rt.authz.requireAdmin();
      const allCages = await listAllCageIds(rt.db);
      if (allCages.length > 0) {
        await rt.authz.checkStageBCages(rt.db, allCages, 'EDIT_ISSUES', 'REQUIRE_ALL');
      }
      const parsed = z
        .object({
          netboxSnapshotId: UlidSchema.optional(),
          telemetrySnapshotId: UlidSchema.nullable().optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid startDriftRun input', { issues: parsed.error.issues });
      }
      let netboxSnapshotId = parsed.data.netboxSnapshotId;
      let telemetrySnapshotId = parsed.data.telemetrySnapshotId;
      if (!netboxSnapshotId) {
        const nbRows = await rt.db.query<{ snapshot_id: string }>(
          "SELECT snapshot_id FROM snapshot WHERE kind = 'NETBOX' AND status = 'READY' ORDER BY created_at DESC LIMIT 1",
        );
        if (!nbRows[0]?.snapshot_id) {
          throw new HotswapError(
            'E_NOT_FOUND',
            'No ready NetBox snapshot found. Seed the demo hall or upload a NetBox snapshot before running a drift check.',
          );
        }
        netboxSnapshotId = String(nbRows[0].snapshot_id);
      }
      if (telemetrySnapshotId === undefined) {
        const telRows = await rt.db.query<{ snapshot_id: string }>(
          "SELECT snapshot_id FROM snapshot WHERE kind = 'TELEMETRY' AND status = 'READY' ORDER BY created_at DESC LIMIT 1",
        );
        telemetrySnapshotId = telRows[0]?.snapshot_id ? String(telRows[0].snapshot_id) : null;
      }
      const nowDb = await rt.db.nowDbMs();
      const jobId = generateUlid({ nowMs: () => nowDb }, rt.prng);
      const runId = generateUlid({ nowMs: () => nowDb }, rt.prng);
      const paramsObj = {
        runId,
        netboxSnapshotId,
        telemetrySnapshotId: telemetrySnapshotId ?? null,
        actorAaid: admin.accountId,
      };
      const enq = await enqueueJobRow(rt.db, {
        jobId,
        jobType: 'DRIFT_RUN',
        paramsJson: JSON.stringify(paramsObj),
        createdBy: admin.accountId,
        nowDbMs: nowDb,
      });
      if (enq.enqueued) {
        await rt.queue.pushOne({ body: { jobId: enq.jobId, jobType: 'DRIFT_RUN', params: paramsObj } });
      }
      return { ok: true, jobId: enq.jobId, coalesced: !enq.enqueued, runId };
    },

    async getDriftRun({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ runId: UlidSchema.optional() }).safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid runId');

      const allCageIds = await listAllCageIds(rt.db);
      const sb = await rt.authz.checkStageBCages(rt.db, allCageIds, 'BROWSE_PROJECTS', 'FILTER');

      const runRows = parsed.data.runId
        ? await rt.db.query<Record<string, unknown>>(
            'SELECT run_id, netbox_snapshot_id, telemetry_snapshot_id, status, cursor_path, counts_json, started_at, finished_at, created_by FROM drift_run WHERE run_id = ? LIMIT 1',
            [parsed.data.runId],
          )
        : await rt.db.queryLimited<Record<string, unknown>>(
            'SELECT run_id, netbox_snapshot_id, telemetry_snapshot_id, status, cursor_path, counts_json, started_at, finished_at, created_by FROM drift_run ORDER BY started_at DESC LIMIT ?',
            [],
            1,
          );
      const run = runRows[0];
      if (!run) {
        return {
          ok: true,
          run: null,
          findings: [],
          ...(sb.filteredCages.length > 0 ? { filteredCages: sb.filteredCages } : {}),
        };
      }

      const rawFindings = await rt.db.queryLimited<Record<string, unknown>>(
        'SELECT f.finding_id, f.run_id, f.slot_path, f.ledger_sn, f.netbox_sn, f.telemetry_sn, f.t_covered, f.verdict, f.resolution, f.delta_id, f.created_at, s.home_cage_id, nd.patch_json, nd.jira_issue_key AS delta_jira_issue_key FROM drift_finding f LEFT JOIN topo_slot s ON s.slot_path = f.slot_path LEFT JOIN netbox_delta nd ON nd.delta_id = f.delta_id WHERE f.run_id = ? ORDER BY f.slot_path ASC LIMIT ?',
        [String(run.run_id)],
        500,
      );
      const findings = rawFindings
        .filter((f) => {
          const cage = f.home_cage_id ? String(f.home_cage_id) : null;
          return !cage || sb.permittedCages.has(cage);
        })
        .map((f) => ({ ...f, cage_id: f.home_cage_id ?? null }));

      return {
        ok: true,
        run,
        findings,
        ...(sb.filteredCages.length > 0 ? { filteredCages: sb.filteredCages } : {}),
      };
    },

    async approveReconcile({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = z
        .object({
          findingId: UlidSchema,
          clientRequestId: z.string().min(1).max(64),
        })
        .safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid approveReconcile input');

      const fRows = await rt.db.query<{ slot_path: string }>(
        'SELECT slot_path FROM drift_finding WHERE finding_id = ? LIMIT 1',
        [parsed.data.findingId],
      );
      if (!fRows[0]) throw new HotswapError('E_NOT_FOUND', `Drift finding ${parsed.data.findingId} not found`);
      const slot = await getSlotByPath(rt.db, String(fRows[0].slot_path));
      if (slot) {
        await rt.authz.checkStageBCages(rt.db, [String(slot.home_cage_id)], 'EDIT_ISSUES', 'REQUIRE_ALL');
      }

      const res = await approveUnrecordedSwapReconcile(
        { db: rt.db, signer: rt.signer, realtime: rt.realtime, mcpQueue: rt.mcpQueue, prng: rt.prng },
        {
          findingId: parsed.data.findingId,
          actorAaid: stageA.accountId,
          hasEditIssues: stageA.permissions.EDIT_ISSUES,
          clientRequestId: parsed.data.clientRequestId,
        },
      );
      return { ok: true, ...res };
    },

    async dismissFinding({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = z
        .object({
          findingId: UlidSchema,
          reason: z.string().max(500).default(''),
          clientRequestId: z.string().min(1).max(64).optional(),
        })
        .safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid dismissFinding input');

      // Stage-B cage authorization (`04` §5.4, B7)
      const fRows = await rt.db.query<{ slot_path: string }>(
        'SELECT slot_path FROM drift_finding WHERE finding_id = ? LIMIT 1',
        [parsed.data.findingId],
      );
      if (!fRows[0]) {
        throw new HotswapError('E_NOT_FOUND', `Drift finding ${parsed.data.findingId} not found`);
      }
      const slot = await getSlotByPath(rt.db, String(fRows[0].slot_path));
      if (slot) {
        await rt.authz.checkStageBCages(rt.db, [String(slot.home_cage_id)], 'EDIT_ISSUES', 'REQUIRE_ALL');
      }

      return withResolverIdempotency({
        db: rt.db,
        actorAaid: stageA.accountId,
        scope: 'ui:dismissFinding',
        clientRequestId: parsed.data.clientRequestId,
        execute: async () => {
          const upd = await rt.db.execute(
            "UPDATE drift_finding SET resolution = 'DISMISSED' WHERE finding_id = ? AND resolution = 'OPEN'",
            [parsed.data.findingId],
          );
          if (upd.affectedRows !== 1) {
            throw new HotswapError('E_NOT_FOUND', `Open drift finding ${parsed.data.findingId} not found`);
          }
          const nowDb = await rt.db.nowDbMs();
          await insertAuditLog(rt.db, {
            auditId: generateUlid({ nowMs: () => nowDb }, rt.prng),
            actorAaid: stageA.accountId,
            action: 'DRIFT_FINDING_DISMISSED',
            subject: parsed.data.findingId,
            detailsJson: JSON.stringify({ reason: parsed.data.reason }),
            nowDbMs: nowDb,
          });
          return { ok: true as const, findingId: parsed.data.findingId, resolution: 'DISMISSED' as const };
        },
      });
    },

    async getBridgeState({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ issueKey: z.string().min(1).max(32).optional() }).safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid issueKey');

      const allCages = await listSpareCages(rt.db, 200);
      const sb = await rt.authz.checkStageBCages(
        rt.db,
        allCages.map((c) => String(c.cage_id)),
        'BROWSE_PROJECTS',
        'FILTER',
      );
      const visibleCages = allCages.filter((c) => sb.permittedCages.has(String(c.cage_id)));

      const activeIssueKey =
        parsed.data.issueKey ?? visibleCages.find((c) => c.bridge_issue_key)?.bridge_issue_key ?? null;

      const deltas = activeIssueKey
        ? await rt.db.queryLimited<Record<string, unknown>>(
            "SELECT delta_id, cage_id, custody_seq, slot_path, origin, jira_issue_key, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at FROM netbox_delta WHERE jira_issue_key = ? AND ack_state <> 'SUPERSEDED' ORDER BY order_key DESC LIMIT ?",
            [activeIssueKey],
            200,
          )
        : await rt.db.queryLimited<Record<string, unknown>>(
            "SELECT delta_id, cage_id, custody_seq, slot_path, origin, jira_issue_key, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at FROM netbox_delta WHERE ack_state <> 'SUPERSEDED' ORDER BY created_at DESC LIMIT ?",
            [],
            200,
          );

      const jira = new JiraRestClient(rt.jiraAsUser, { maxCalls: 36 });
      let headerProperty: Record<string, unknown> | null = null;
      const parts: Array<{
        partKey: string;
        part: number;
        bytes: number;
        deltaCount: number;
        keyId: string | null;
        signed: boolean;
      }> = [];
      let signatureState: { signed: boolean; keyId: string | null } = { signed: false, keyId: null };

      if (activeIssueKey) {
        const hdr = await jira.getIssueProperty(activeIssueKey, HEADER_PROP_KEY).catch(() => ({
          ok: false,
          value: null,
        }));
        if (hdr.ok && hdr.value && typeof hdr.value === 'object') {
          headerProperty = hdr.value as Record<string, unknown>;
          const bundleParts = Math.min(32, Math.max(0, Number(headerProperty.bundleParts ?? 0)));
          for (let p = 1; p <= bundleParts; p++) {
            const pk = patchPartPropKey(p);
            const partRes = await jira.getIssueProperty(activeIssueKey, pk).catch(() => ({ ok: false, value: null }));
            if (partRes.ok && partRes.value && typeof partRes.value === 'object') {
              const pv = partRes.value as Record<string, unknown>;
              const bytes = Buffer.byteLength(JSON.stringify(pv), 'utf8');
              const deltaCount = Array.isArray(pv.deltas) ? pv.deltas.length : 0;
              const keyId = typeof pv.keyId === 'string' ? pv.keyId : null;
              const signed = Boolean(keyId && typeof pv.sig === 'string' && pv.sig.length > 0);
              parts.push({ partKey: pk, part: p, bytes, deltaCount, keyId, signed });
              if (signed && !signatureState.signed) {
                signatureState = { signed: true, keyId };
              }
            }
          }
        }
      }

      const lastAckRows = await rt.db.query<{ max_acked: number | null }>(
        'SELECT MAX(acked_at) AS max_acked FROM netbox_delta WHERE acked_at > 0',
      );

      return {
        ok: true,
        jql: 'issue.property[hotswap_dcim].ackState = "PENDING"',
        selectedIssueKey: activeIssueKey,
        cages: visibleCages.map((c) => ({
          cageId: String(c.cage_id),
          bridgeIssueKey: c.bridge_issue_key,
        })),
        headerProperty,
        parts,
        signatureState,
        deltas: deltas.filter((d) => sb.permittedCages.has(String(d.cage_id))),
        lastAckAt: Number(lastAckRows[0]?.max_acked ?? 0) || null,
      };
    },

    async queueBridgePublish({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = z.object({ issueKey: z.string().min(1).max(32) }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid issueKey');

      const cageMatches = await rt.db.query<{ cage_id: string }>(
        'SELECT cage_id FROM spare_cage WHERE bridge_issue_key = ? LIMIT 10',
        [parsed.data.issueKey],
      );
      if (cageMatches.length > 0) {
        await rt.authz.checkStageBCages(
          rt.db,
          cageMatches.map((c) => String(c.cage_id)),
          'EDIT_ISSUES',
          'REQUIRE_ALL',
        );
      } else {
        const wave = await getWaveByIssueKey(rt.db, parsed.data.issueKey);
        if (!wave) {
          throw new HotswapError(
            'E_NOT_FOUND',
            `Issue ${parsed.data.issueKey} is not a configured HOTSWAP bridge or wave issue`,
          );
        }
        await rt.authz.checkStageBWave(rt.db, String(wave.wave_id), 'EDIT_ISSUES', 'REQUIRE_ALL');
      }

      const enq = await enqueueCoalescedFromMcp(
        rt.db,
        'PUBLISH_PROPERTIES',
        { issueKey: parsed.data.issueKey },
        {
          coalesceKey: `bridge:${parsed.data.issueKey}`,
          createdBy: stageA.accountId,
          queue: rt.mcpQueue,
          prng: rt.prng,
        },
      );
      return { ok: true, issueKey: parsed.data.issueKey, jobId: enq.jobId, coalesced: !enq.enqueued };
    },

    async syncMailboxNow({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      // ARM-10: Require admin + per-cage Stage-B verification before any app-level mailbox fan-out!
      await rt.authz.requireAdmin();
      const parsed = z.object({ issueKey: z.string().min(1).max(32).optional() }).safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid issueKey');

      // Validate explicit issueKey belongs to a configured bridge or wave issue and passes Stage-B (M5)
      if (parsed.data.issueKey) {
        const cageMatches = await rt.db.query<{ cage_id: string }>(
          'SELECT cage_id FROM spare_cage WHERE bridge_issue_key = ? LIMIT 10',
          [parsed.data.issueKey],
        );
        if (cageMatches.length > 0) {
          await rt.authz.checkStageBCages(
            rt.db,
            cageMatches.map((c) => String(c.cage_id)),
            'EDIT_ISSUES',
            'REQUIRE_ALL',
          );
        } else {
          const wave = await getWaveByIssueKey(rt.db, parsed.data.issueKey);
          if (!wave) {
            throw new HotswapError(
              'E_NOT_FOUND',
              `Issue ${parsed.data.issueKey} is not a configured HOTSWAP bridge or wave issue`,
            );
          }
          await rt.authz.checkStageBWave(rt.db, String(wave.wave_id), 'EDIT_ISSUES', 'REQUIRE_ALL');
        }
      } else {
        const allCages = await listAllCageIds(rt.db);
        if (allCages.length > 0) {
          await rt.authz.checkStageBCages(rt.db, allCages, 'EDIT_ISSUES', 'REQUIRE_ALL');
        }
      }

      const res = await pollPropertyMailboxAcks({
        db: rt.db,
        jiraAsApp: rt.jiraAsApp,
        kvs: rt.kvs,
        realtime: rt.realtime,
        mcpQueue: rt.mcpQueue,
        prng: rt.prng,
        ...(parsed.data.issueKey ? { issueKeys: [parsed.data.issueKey] } : {}),
        nowMs: rt.nowMs,
      });
      return { ok: true, ...res };
    },

    // -------------------------------------------------------------------------
    // Custody Verification, Sealed Export, MCP Console, Captain & Events
    // -------------------------------------------------------------------------
    async verifyWaveChain({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ waveId: UlidSchema }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid waveId');
      await rt.authz.checkStageBWave(rt.db, parsed.data.waveId, 'BROWSE_PROJECTS', 'REQUIRE_ALL');

      const [cageRows, keys] = await Promise.all([
        rt.db.queryLimited<{ cage_id: string }>(
          'SELECT DISTINCT cage_id FROM custody_leg WHERE wave_id = ? ORDER BY cage_id ASC LIMIT ?',
          [parsed.data.waveId],
          50,
        ),
        listSigningKeys(rt.db, 'CUSTODY'),
      ]);
      const pubKeyMap = new Map(keys.map((k) => [String(k.key_id), String(k.public_key_b64)]));
      const cages = [];
      let allOk = true;

      for (const r of cageRows) {
        const cid = String(r.cage_id);
        const head = await getCageLedgerHead(rt.db, cid);
        if (!head) {
          allOk = false;
          cages.push({ cageId: cid, ok: false, reason: 'head missing' });
          continue;
        }
        const { legs } = await listAllCanonicalLegsForCage(rt.db, cid, head.pruned_through_seq, head.seq);
        const anchorSeal = head.pruned_seal_id ? await getCustodySeal(rt.db, head.pruned_seal_id) : null;
        const vRes = verifyCageChain({
          head: {
            cageId: head.cage_id,
            seq: head.seq,
            headHash: head.head_hash,
            headIntentId: head.head_intent_id,
            prunedThroughSeq: head.pruned_through_seq,
            prunedAnchorHash: head.pruned_anchor_hash,
            prunedSealId: head.pruned_seal_id,
            signedRootB64: head.signed_root_b64,
            sigKeyId: head.sig_key_id,
          },
          legs,
          prunedSeal: anchorSeal,
          publicKeysById: pubKeyMap,
          verifyPort: { ed25519Verify: verifyEd25519 },
        });
        if (!vRes.ok || vRes.rootSignatureStatus === 'INVALID') allOk = false;
        cages.push({
          cageId: cid,
          verifiedLegs: vRes.legsVerified,
          headSeq: Number(head.seq),
          ...vRes,
        });
      }

      return { ok: true, waveId: parsed.data.waveId, verified: allOk, cages };
    },

    async exportCustodyBundle({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({ cageId: z.string().min(1).max(32), fromSeq: z.number().int().min(0).optional() })
        .safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid exportCustodyBundle input');
      await rt.authz.checkStageBCages(rt.db, [parsed.data.cageId], 'BROWSE_PROJECTS', 'REQUIRE_ALL');
      const res = await exportSealedCustodyBundle(rt.db, parsed.data);
      return { ok: true, ...res };
    },

    /** Executes identical `src/mcp/handlers.ts` code path (`asUser` only, byte-identical `data`, `L-08`). */
    async mcpConsoleExecute({ payload }: { payload?: unknown }) {
      const parsed = McpConsoleExecuteInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid MCP console request', {
          issues: parsed.error.issues,
        });
      }
      const rt = buildRuntime(deps);
      const fn = MCP_HANDLER_MAP[parsed.data.tool];
      return fn(parsed.data.input, {
        db: rt.db,
        jira: rt.jiraAsUser,
        kvs: rt.kvs,
        signer: rt.signer,
        realtime: rt.realtime,
        mcpQueue: rt.mcpQueue,
        prng: rt.prng,
        nowMs: rt.nowMs,
        source: 'CONSOLE',
      });
    },

    async captainAsk({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ question: z.string().min(1).max(20_000) }).safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid captainAsk question', { issues: parsed.error.issues });
      }
      const res = await executeCaptainAsk({
        db: rt.db,
        llm: rt.getLlm(),
        question: parsed.data.question,
        executeMcpTool: (tool, input) =>
          MCP_HANDLER_MAP[tool](input, {
            db: rt.db,
            jira: rt.jiraAsUser,
            kvs: rt.kvs,
            signer: rt.signer,
            realtime: rt.realtime,
            mcpQueue: rt.mcpQueue,
            prng: rt.prng,
            nowMs: rt.nowMs,
            source: 'CONSOLE',
          }),
      });
      return { ok: true, ...res };
    },

    async getEventsSince({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          sinceMs: z.number().int().min(0).optional(),
          eventId: UlidSchema.optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid getEventsSince input');

      let sinceMs = parsed.data.sinceMs ?? 0;
      if (parsed.data.eventId && sinceMs === 0) {
        const refRow = await rt.db.query<{ created_at: number }>(
          'SELECT created_at FROM ui_event WHERE event_id = ? LIMIT 1',
          [parsed.data.eventId],
        );
        if (refRow[0]) {
          // 5 s overlap window per `05` §6.11
          sinceMs = Math.max(0, Number(refRow[0].created_at) - 5_000);
        }
      }
      const events = await listUiEventsSince(rt.db, sinceMs, 200);
      return {
        ok: true,
        events: events.map((e) => ({
          v: 1 as const,
          eventId: String(e.event_id),
          type: e.type,
          refs: JSON.parse(String(e.refs_json || '{}')) as Record<string, unknown>,
          at: Number(e.created_at),
        })),
      };
    },

    async getJob({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z.object({ jobId: UlidSchema }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid jobId');
      const rows = await rt.db.query<Record<string, unknown>>(
        'SELECT job_id, job_type, status, progress_ppm, sql_ms_total, attempts, last_error, created_by, created_at, updated_at FROM job WHERE job_id = ? LIMIT 1',
        [parsed.data.jobId],
      );
      if (!rows[0]) throw new HotswapError('E_NOT_FOUND', `Job ${parsed.data.jobId} not found`);
      return { ok: true, job: rows[0] };
    },

    // -------------------------------------------------------------------------
    // Admin Setup Wizard, Keys, Probes, Seeder, Cleanup & Maintenance
    // -------------------------------------------------------------------------
    async seedDemo({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      await ensureSchemaReady(rt.db, rt.kvs, `seed:${admin.accountId}`);
      const parsed = SeedDemoInputSchema.safeParse(payload ?? {});
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid seedDemo input', { issues: parsed.error.issues });
      }
      const cfg = await getAppConfigV1(rt.kvs);
      if (!cfg?.opsProjectKey) {
        throw new HotswapError('E_NOT_CONFIGURED', 'Configure opsProjectKey in Step 1 before seeding');
      }
      const nowDb = await rt.db.nowDbMs();
      const jobId = generateUlid({ nowMs: () => nowDb }, rt.prng);
      const paramsObj = {
        seed: parsed.data.seed,
        profile: parsed.data.profile,
        opsProjectKey: cfg.opsProjectKey,
        actorAaid: admin.accountId,
        ...(parsed.data.remoteHandsAaids && parsed.data.remoteHandsAaids.length > 0
          ? { remoteHandsAaids: parsed.data.remoteHandsAaids }
          : {}),
      };
      const enq = await enqueueJobRow(rt.db, {
        jobId,
        jobType: 'SEED_DEMO',
        coalesceKey: 'seed-demo',
        paramsJson: JSON.stringify(paramsObj),
        createdBy: admin.accountId,
        nowDbMs: nowDb,
        resolveExistingOnCoalesce: true,
      });
      if (enq.enqueued) {
        await rt.queue.pushOne({ body: { jobId: enq.jobId, jobType: 'SEED_DEMO', params: paramsObj } });
      }
      return { ok: true, jobId: enq.jobId, coalesced: !enq.enqueued };
    },

    async cleanupDemo({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = z.object({ batchId: UlidSchema.optional() }).safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid batchId');

      let batchId = parsed.data.batchId;
      if (!batchId) {
        const rows = await rt.db.query<{ batch_id: string }>(
          "SELECT batch_id FROM demo_batch WHERE status IN ('SEEDING', 'ACTIVE') ORDER BY created_at DESC LIMIT 1",
        );
        batchId = rows[0]?.batch_id ? String(rows[0].batch_id) : undefined;
      }
      if (!batchId) throw new HotswapError('E_NOT_FOUND', 'No active demo batch found to clean up');

      const nowDb = await rt.db.nowDbMs();
      const jobId = generateUlid({ nowMs: () => nowDb }, rt.prng);
      const paramsObj = { batchId, actorAaid: admin.accountId };
      const enq = await enqueueJobRow(rt.db, {
        jobId,
        jobType: 'CLEANUP_DEMO',
        coalesceKey: `cleanup:${batchId}`,
        paramsJson: JSON.stringify(paramsObj),
        createdBy: admin.accountId,
        nowDbMs: nowDb,
        resolveExistingOnCoalesce: true,
      });
      if (enq.enqueued) {
        await rt.queue.pushOne({ body: { jobId: enq.jobId, jobType: 'CLEANUP_DEMO', params: paramsObj } });
      }
      return { ok: true, jobId: enq.jobId, coalesced: !enq.enqueued, batchId };
    },

    async 'admin.getSetup'() {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      await ensureSchemaReady(rt.db, rt.kvs, `setup-read:${admin.accountId}`);

      const jira = new JiraRestClient(rt.jiraAsUser, { maxCalls: 2 });
      const [cfg, cages, custodyKeys, bridgeKeys, heartbeat, ingestUrl, ackUrl, findings, desksRes] = await Promise.all([
        getAppConfigV1(rt.kvs).catch(() => null),
        listSpareCages(rt.db, 200),
        listSigningKeys(rt.db, 'CUSTODY'),
        listSigningKeys(rt.db, 'BRIDGE'),
        getValidatorHeartbeat(rt.db),
        rt.getWebTriggerUrl('telemetry-ingest-wt'),
        rt.getWebTriggerUrl('netbox-ack-wt'),
        rt.db.queryLimited<Record<string, unknown>>(
          "SELECT finding_id, kind, subject_ref, severity, status, details_json, detected_at FROM integrity_finding WHERE status = 'OPEN' ORDER BY detected_at DESC LIMIT ?",
          [],
          100,
        ),
        jira.getServiceDesks().catch(() => ({ ok: false, status: 500, desks: [] })),
      ]);

      // NEVER return secret material (`06` §7.2): only key IDs, public keys, and metadata!
      return {
        ok: true,
        config: cfg ?? AppConfigV1Schema.parse({}),
        cages,
        availableDesks: desksRes.desks,
        publicKeys: {
          custody: custodyKeys,
          bridge: bridgeKeys,
        },
        webtriggerUrls: {
          telemetryIngest: ingestUrl,
          netboxAck: ackUrl,
        },
        validatorHeartbeat: heartbeat,
        openIntegrityFindings: findings,
      };
    },

    async 'admin.searchUsers'({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireAdmin();
      const parsed = z.object({ query: z.string().trim().min(2).max(120) }).safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Enter at least 2 characters to search Jira users');
      }
      const jira = new JiraRestClient(rt.jiraAsUser, { maxCalls: 2 });
      const res = await jira.searchUsers(parsed.data.query, 10);
      return { ok: true, users: res.users };
    },

    async 'admin.addRemoteHandsCustomer'({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = z.object({ accountId: z.string().trim().min(1).max(128) }).safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid customer accountId');
      }
      const cages = await listSpareCages(rt.db, 200);
      let updated = 0;
      for (const c of cages) {
        let aaids: string[] = [];
        try {
          const arr = JSON.parse(String(c.remote_hands_aaids ?? '[]'));
          if (Array.isArray(arr)) aaids = arr.filter((x): x is string => typeof x === 'string' && x.length > 0);
        } catch {
          aaids = [];
        }
        if (!aaids.includes(parsed.data.accountId)) {
          aaids.push(parsed.data.accountId);
          await rt.db.execute(
            'UPDATE spare_cage SET remote_hands_aaids = ?, version = version + 1 WHERE cage_id = ?',
            [JSON.stringify(aaids), String(c.cage_id)],
          );
          updated++;
        }
      }
      const nowDb = await rt.db.nowDbMs();
      await insertAuditLog(rt.db, {
        auditId: generateUlid({ nowMs: () => nowDb }, rt.prng),
        actorAaid: admin.accountId,
        action: 'ADMIN_REMOTE_HANDS_ADDED',
        subject: parsed.data.accountId,
        detailsJson: JSON.stringify({ updatedCages: updated, totalCages: cages.length }),
        nowDbMs: nowDb,
      });
      return { ok: true, accountId: parsed.data.accountId, updatedCages: updated, totalCages: cages.length };
    },

    async saveSetup({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      await ensureSchemaReady(rt.db, rt.kvs, `setup-save:${admin.accountId}`);
      const parsed = SaveSetupInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid setup configuration', { issues: parsed.error.issues });
      }
      const patch = { ...parsed.data };
      if (patch.opsProjectKey) {
        const jira = new JiraRestClient(rt.jiraAsUser, { maxCalls: 3 });
        const proj = await jira.getProject(patch.opsProjectKey).catch(() => ({ ok: false, status: 502 }));
        if (!proj.ok) {
          throw new HotswapError(
            'E_VALIDATION',
            `Jira project '${patch.opsProjectKey}' was not found or is not accessible (HTTP ${proj.status}). Select an existing project key.`,
            { projectKey: patch.opsProjectKey, status: proj.status },
          );
        }
        if (!patch.serviceDeskId) {
          const desks = await jira.getServiceDesks().catch(() => ({ ok: false, status: 500, desks: [] }));
          const match = desks.desks.find(
            (d) => d.projectKey.toUpperCase() === patch.opsProjectKey!.toUpperCase(),
          );
          if (match?.id) {
            patch.serviceDeskId = match.id;
          }
        }
      }
      const next = await saveAppConfigV1(rt.kvs, patch);
      const nowDb = await rt.db.nowDbMs();
      await insertAuditLog(rt.db, {
        auditId: generateUlid({ nowMs: () => nowDb }, rt.prng),
        actorAaid: admin.accountId,
        action: 'ADMIN_SETUP_SAVED',
        subject: next.opsProjectKey ?? 'config:v1',
        detailsJson: JSON.stringify({ updatedKeys: Object.keys(patch) }),
        nowDbMs: nowDb,
      });
      return { ok: true, config: next };
    },

    async saveCages({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = SaveCagesInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid cages configuration', { issues: parsed.error.issues });
      }
      for (const c of parsed.data.cages) {
        await upsertSpareCage(rt.db, {
          cage_id: c.cageId,
          site_code: c.siteCode,
          hall: c.hall,
          project_key: c.projectKey,
          tech_cap_swaps: c.techCapSwaps,
          labor_cents: c.laborCents,
          remote_hands_aaids: JSON.stringify(c.remoteHandsAaids),
          bridge_issue_key: c.bridgeIssueKey ?? null,
          demo_batch_id: null,
        });
      }
      const nowDb = await rt.db.nowDbMs();
      await insertAuditLog(rt.db, {
        auditId: generateUlid({ nowMs: () => nowDb }, rt.prng),
        actorAaid: admin.accountId,
        action: 'ADMIN_CAGES_SAVED',
        subject: `${parsed.data.cages.length}_cages`,
        detailsJson: JSON.stringify({ cageIds: parsed.data.cages.map((c) => c.cageId) }),
        nowDbMs: nowDb,
      });
      return { ok: true, saved: parsed.data.cages.length };
    },

    async deleteCage({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = z.object({ cageId: z.string().min(1).max(32) }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid cageId');
      const cageId = parsed.data.cageId;

      const [slots, heads, deltas] = await Promise.all([
        rt.db.query<{ cnt: number | string }>('SELECT COUNT(*) AS cnt FROM topo_slot WHERE home_cage_id = ?', [cageId]),
        rt.db.query<{ cnt: number | string }>(
          'SELECT COUNT(*) AS cnt FROM cage_ledger_head WHERE cage_id = ? AND seq > 0',
          [cageId],
        ),
        rt.db.query<{ cnt: number | string }>('SELECT COUNT(*) AS cnt FROM netbox_delta WHERE cage_id = ?', [cageId]),
      ]);
      if (Number(slots[0]?.cnt ?? 0) > 0 || Number(heads[0]?.cnt ?? 0) > 0 || Number(deltas[0]?.cnt ?? 0) > 0) {
        throw new HotswapError(
          'E_ILLEGAL_TRANSITION',
          `Cannot delete cage ${cageId}: it is referenced by active topology, custody blocks, or NetBox deltas.`,
        );
      }

      const del = await rt.db.execute('DELETE FROM spare_cage WHERE cage_id = ?', [cageId]);
      const nowDb = await rt.db.nowDbMs();
      await insertAuditLog(rt.db, {
        auditId: generateUlid({ nowMs: () => nowDb }, rt.prng),
        actorAaid: admin.accountId,
        action: 'ADMIN_CAGE_DELETED',
        subject: cageId,
        detailsJson: JSON.stringify({ deletedRows: del.affectedRows }),
        nowDbMs: nowDb,
      });
      return { ok: true, cageId, deleted: del.affectedRows > 0 };
    },

    async createBridgeIssue({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = AdminCreateBridgeIssueInputSchema.safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid createBridgeIssue input');
      const res = await createCageBridgeIssue(
        { db: rt.db, kvs: rt.kvs, jiraAsUser: rt.jiraAsUser, prng: rt.prng },
        { cageId: parsed.data.cageId, actorAaid: admin.accountId },
      );
      return { ok: true, ...res };
    },

    async bindBridgeIssue({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = AdminBindBridgeIssueInputSchema.safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid bindBridgeIssue input');
      const res = await bindExistingBridgeIssue(
        { db: rt.db, kvs: rt.kvs, jiraAsUser: rt.jiraAsUser, prng: rt.prng },
        { cageId: parsed.data.cageId, issueKey: parsed.data.issueKey, actorAaid: admin.accountId },
      );
      return { ok: true, ...res };
    },

    async rotateHmac() {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const res = await adminRotateHmacKey(
        { db: rt.db, kvs: rt.kvs, prng: rt.prng },
        { actorAaid: admin.accountId },
      );
      return { ok: true, ...res };
    },

    async rotateSigningKey({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = z.object({ purpose: z.enum(['CUSTODY', 'BRIDGE']) }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'purpose must be CUSTODY or BRIDGE');
      const res = await adminRotateSigningKey(
        { db: rt.db, kvs: rt.kvs, prng: rt.prng },
        { purpose: parsed.data.purpose, actorAaid: admin.accountId },
      );
      return { ok: true, ...res };
    },

    async probeCapabilities() {
      const rt = buildRuntime(deps);
      await rt.authz.requireAdmin();
      const jira = new JiraRestClient(rt.jiraAsUser, { maxCalls: 6 });
      const [desksRes, assetsRes, llmModel] = await Promise.all([
        jira.getServiceDesks().catch(() => ({ ok: false, status: 500, desks: [] })),
        jira.probeAssetsWorkspaces().catch(() => ({ available: false, workspaceIds: [], status: 500 })),
        rt.getLlm()?.resolveModel().catch(() => null) ?? Promise.resolve(null),
      ]);
      const caps = {
        probedAt: rt.nowMs(),
        jsmAvailable: desksRes.ok && desksRes.desks.length > 0,
        serviceDesks: desksRes.desks,
        assetsAvailable: assetsRes.available,
        assetsWorkspaceIds: assetsRes.workspaceIds,
        llmAvailable: Boolean(llmModel),
        llmModel,
      };
      await rt.kvs.set(CAPABILITY_PROBE_CACHE_KEY, caps).catch(() => undefined);
      await saveAppConfigV1(rt.kvs, {
        jsmAvailable: caps.jsmAvailable,
        ...(caps.assetsWorkspaceIds[0] ? { assetsWorkspaceId: caps.assetsWorkspaceIds[0] } : {}),
      }).catch(() => undefined);
      return { ok: true, capabilities: caps };
    },

    async probeValidatorLive() {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const res = await probeValidatorLive(
        { db: rt.db, kvs: rt.kvs, jiraAsUser: rt.jiraAsUser, prng: rt.prng },
        { actorAaid: admin.accountId },
      );
      return { ok: true, ...res };
    },

    async getValidatorHeartbeat() {
      const rt = buildRuntime(deps);
      await rt.authz.requireAdmin();
      const heartbeat = await getValidatorHeartbeat(rt.db);
      return { ok: true, heartbeat };
    },

    async runDetectiveNow({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = z.object({ fullSweep: z.boolean().optional() }).safeParse(payload ?? {});
      const fullSweep = parsed.success ? Boolean(parsed.data.fullSweep) : false;
      // ARM-9: Enqueue DETECTIVE_SWEEP onto 900s consumer under job_mutex('heavy') instead of synchronous resolver run
      const nowDb = await rt.db.nowDbMs();
      const jobId = generateUlid({ nowMs: () => nowDb }, rt.prng);
      const paramsObj = { fullSweep, actorAaid: admin.accountId };
      const enq = await enqueueJobRow(rt.db, {
        jobId,
        jobType: 'DETECTIVE_SWEEP',
        coalesceKey: fullSweep ? 'detective:full' : 'detective:recent',
        paramsJson: JSON.stringify(paramsObj),
        createdBy: admin.accountId,
        nowDbMs: nowDb,
        resolveExistingOnCoalesce: true,
      });
      if (enq.enqueued) {
        await rt.queue.pushOne({
          body: { jobId: enq.jobId, jobType: 'DETECTIVE_SWEEP', params: paramsObj },
        });
      }
      return { ok: true, queued: true, jobId: enq.jobId, coalesced: !enq.enqueued, fullSweep };
    },

    async getDetectiveHealth() {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const health = await getDetectiveHealthStatus(rt.db);
      return { ok: true, ...health };
    },

    async createEpochSeal({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireAdmin();
      const parsed = z.object({ cageId: z.string().min(1).max(32) }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid cageId');
      const seal = await createEpochSealForCage(rt.db, rt.signer, {
        cageId: parsed.data.cageId,
        prng: rt.prng,
      });
      return { ok: true, seal };
    },

    async pruneCustody({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = z
        .object({
          cageId: z.string().min(1).max(32),
          toSeq: z.number().int().min(1),
          adminExplicit: z.boolean().default(true),
        })
        .safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid pruneCustody input');
      const nowDb = await rt.db.nowDbMs();
      const jobId = generateUlid({ nowMs: () => nowDb }, rt.prng);
      const paramsObj = {
        cageId: parsed.data.cageId,
        toSeq: parsed.data.toSeq,
        adminExplicit: parsed.data.adminExplicit,
        actorAaid: admin.accountId,
      };
      const enq = await enqueueJobRow(rt.db, {
        jobId,
        jobType: 'PRUNE_CUSTODY',
        coalesceKey: `prune:${parsed.data.cageId}`,
        paramsJson: JSON.stringify(paramsObj),
        createdBy: admin.accountId,
        nowDbMs: nowDb,
        resolveExistingOnCoalesce: true,
      });
      if (enq.enqueued) {
        await rt.queue.pushOne({ body: { jobId: enq.jobId, jobType: 'PRUNE_CUSTODY', params: paramsObj } });
      }
      return { ok: true, jobId: enq.jobId, coalesced: !enq.enqueued };
    },

    async resolveIntegrityFinding({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = z.object({ findingId: UlidSchema }).safeParse(payload);
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid findingId');
      const resolved = await resolveIntegrityFinding(rt.db, parsed.data.findingId, admin.accountId);
      if (!resolved) throw new HotswapError('E_NOT_FOUND', `Open integrity finding ${parsed.data.findingId} not found`);
      return { ok: true, findingId: parsed.data.findingId, resolved: true };
    },

    // Kept for live Spike-0 verification & quick smoke config (admin-only)
    async probeSpike0({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireAdmin();
      const raw = (payload ?? {}) as { probeId?: string };
      const probeId =
        typeof raw.probeId === 'string' && raw.probeId.length > 0
          ? raw.probeId.slice(0, 32)
          : `s0-${rt.nowMs()}`;
      const gates = await runSpike0Probes(rt.jiraAsUser, probeId);
      return { ok: gates.every((g) => g.ok), probeId, gates };
    },

    async saveQuickOpsConfig({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireAdmin();
      const raw = (payload ?? {}) as { opsProjectKey?: string };
      const opsProjectKey =
        typeof raw.opsProjectKey === 'string' ? raw.opsProjectKey.trim().toUpperCase() : '';
      if (!/^[A-Z][A-Z0-9_]{1,15}$/.test(opsProjectKey)) {
        throw new HotswapError('E_VALIDATION', 'opsProjectKey must be a valid Jira project key (e.g. ITO)');
      }
      await saveAppConfigV1(rt.kvs, { opsProjectKey });
      return { ok: true, opsProjectKey };
    },

    // -------------------------------------------------------------------------
    // X8: Agent Air-Traffic Control (ATC) Feed & Two-Person Human Approval Actions
    // -------------------------------------------------------------------------
    async getAgentAtcFeed({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({ limit: z.number().int().min(1).max(200).default(50) })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid getAgentAtcFeed input');
      const receipts = await listRecentAgentCalls(rt.db, parsed.data.limit);
      return { ok: true, receipts };
    },

    async listDispatchApprovals({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED']).optional(),
          waveId: UlidSchema.optional(),
          limit: z.number().int().min(1).max(200).default(50),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid listDispatchApprovals input');
      const approvals = await listDispatchApprovalsRepo(rt.db, parsed.data);
      return { ok: true, approvals };
    },

    async approveDispatchHold({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = z
        .object({
          approvalId: UlidSchema,
          reason: z.string().min(1).max(500).optional(),
        })
        .safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid approveDispatchHold input', { issues: parsed.error.issues });
      }
      const allCageIds = await listAllCageIds(rt.db);
      const editablePool = await rt.authz.checkStageBCages(rt.db, allCageIds, 'EDIT_ISSUES', 'FILTER');
      const res = await approveDispatchHoldService(
        {
          db: rt.db,
          jiraAsUser: rt.jiraAsUser,
          kvs: rt.kvs,
          signer: rt.signer,
          realtime: rt.realtime,
          mcpQueue: rt.mcpQueue,
          prng: rt.prng,
        },
        {
          approvalId: parsed.data.approvalId,
          approverAaid: stageA.accountId,
          reason: parsed.data.reason,
          permittedCages: editablePool.permittedCages,
          assertWaveCagesEditable: async (wid) => {
            await rt.authz.checkStageBWave(rt.db, wid, 'EDIT_ISSUES', 'REQUIRE_ALL');
          },
          assertCagesEditable: async (cages) => {
            await rt.authz.checkStageBCages(rt.db, cages, 'EDIT_ISSUES', 'REQUIRE_ALL');
          },
        },
      );
      return { ok: true, ...res };
    },

    async rejectDispatchHold({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('EDIT_ISSUES');
      const parsed = z
        .object({
          approvalId: UlidSchema,
          reason: z.string().min(3).max(500),
        })
        .safeParse(payload);
      if (!parsed.success) {
        throw new HotswapError('E_VALIDATION', 'Invalid rejectDispatchHold input', { issues: parsed.error.issues });
      }
      const res = await rejectDispatchHoldService(
        { db: rt.db, realtime: rt.realtime, prng: rt.prng },
        {
          approvalId: parsed.data.approvalId,
          approverAaid: stageA.accountId,
          reason: parsed.data.reason,
          assertWaveCagesEditable: async (wid) => {
            await rt.authz.checkStageBWave(rt.db, wid, 'EDIT_ISSUES', 'REQUIRE_ALL');
          },
        },
      );
      return { ok: true, ...res };
    },

    // -------------------------------------------------------------------------
    // Batch E3 Frontier Resolvers (`X1`, `X2`, `X3`, `X4a/b`, `X5`, `X6`, `X7`, `X9`)
    // -------------------------------------------------------------------------
    async getHallTimeline({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          hall: z.string().min(1).max(16).default('H1'),
          fromMs: z.number().int().min(0).optional(),
          toMs: z.number().int().min(0).optional(),
          cursor: z.string().max(128).nullable().optional(),
          limit: z.number().int().min(1).max(2000).optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid getHallTimeline input');
      const allCages = await listAllCageIds(rt.db);
      const sb = await rt.authz.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');
      const page = await getHallTimeline(rt.db, {
        ...parsed.data,
        permittedCages: sb.permittedCages,
      });
      return { ok: true, ...page };
    },

    async exploreDemoHallOneClick({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const admin = await rt.authz.requireAdmin();
      const parsed = z
        .object({
          seed: z.number().int().min(1).max(2_147_483_647).optional(),
          profile: z.enum(['S', 'L']).optional(),
          fallbackProjectKey: z.string().regex(/^[A-Z][A-Z0-9_]{1,15}$/).optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid exploreDemoHallOneClick input');
      return exploreDemoHallOneClick(
        {
          db: rt.db,
          jiraAsUser: rt.jiraAsUser,
          kvs: rt.kvs,
          queue: rt.queue,
          realtime: rt.realtime,
          prng: rt.prng,
        },
        {
          actorAaid: admin.accountId,
          ...parsed.data,
        },
      );
    },

    async getThermalTwinState({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          hall: z.string().min(1).max(16).default('H1'),
          seedFallback: z.boolean().optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid getThermalTwinState input');
      const allCages = await listAllCageIds(rt.db);
      const sb = await rt.authz.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');
      const twin = await getHallThermalTwinState(rt.db, {
        hall: parsed.data.hall,
        permittedCages: sb.permittedCages,
        seedFallback: parsed.data.seedFallback,
      });
      return { ok: true, ...twin };
    },

    async simulateCduFailure({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          hall: z.string().min(1).max(16).default('H1'),
          targetRows: z.array(z.string().min(1).max(16)).min(1).max(16).default(['C4']),
          residualFlowFraction: z.number().min(0.05).max(1).default(0.15),
          horizonSec: z.number().int().min(30).max(3600).default(600),
          spareCapMode: SpareCapModeSchema.optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid simulateCduFailure input');
      const allCages = await listAllCageIds(rt.db);
      const sb = await rt.authz.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');
      const res = await runHallCduWhatIf(rt.db, {
        ...parsed.data,
        permittedCages: sb.permittedCages,
      });
      return { ok: true, ...res };
    },

    async computeParetoFrontier({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const res = await MCP_HANDLER_MAP['pareto-frontier'](payload ?? {}, {
        db: rt.db,
        jira: rt.jiraAsUser,
        kvs: rt.kvs,
        signer: rt.signer,
        realtime: rt.realtime,
        mcpQueue: rt.mcpQueue,
        prng: rt.prng,
        nowMs: rt.nowMs,
        source: 'UI',
      });
      if (!res.ok) throw new HotswapError(res.error.code, res.error.message, res.error.details);
      return { ok: true, ...(res.data as Record<string, unknown>), proof: res.proof };
    },

    async runCounterfactualOracle({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const res = await MCP_HANDLER_MAP['simulate-counterfactual'](payload ?? {}, {
        db: rt.db,
        jira: rt.jiraAsUser,
        kvs: rt.kvs,
        signer: rt.signer,
        realtime: rt.realtime,
        mcpQueue: rt.mcpQueue,
        prng: rt.prng,
        nowMs: rt.nowMs,
        source: 'UI',
      });
      if (!res.ok) throw new HotswapError(res.error.code, res.error.message, res.error.details);
      return { ok: true, ...(res.data as Record<string, unknown>), proof: res.proof };
    },

    async planPrePositioningWave({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          hall: z.string().min(1).max(16).default('H1'),
          defaultTransferCents: z.number().int().min(0).max(5_000_000).optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid planPrePositioningWave input');
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      const allCages = await listAllCageIds(rt.db);
      const sb = await rt.authz.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');
      const res = await planPrePositioningFromDb(rt.db, {
        hall: parsed.data.hall,
        permittedCages: sb.permittedCages,
        idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
        defaultTransferCents: parsed.data.defaultTransferCents,
      });
      return { ok: true, ...res };
    },

    async getTamperSandboxBundle({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          cageId: z.string().min(1).max(32).optional(),
          waveId: UlidSchema.optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid getTamperSandboxBundle input');
      const bundle = await getTamperSandboxBundle(rt.db, parsed.data);
      return { ok: true, bundle };
    },

    async runTamperMutationMatrix() {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      return runTamperMutationMatrix({ db: rt.db });
    },

    async resolveProofCard({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          waveId: UlidSchema.optional(),
          serial: z.string().min(1).max(64).optional(),
          cageId: z.string().min(1).max(32).optional(),
          sealId: UlidSchema.optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid resolveProofCard input');
      const card = await resolveProofCard(rt.db, {
        ...parsed.data,
        assertWaveBrowsable: async (wid) => {
          await rt.authz.checkStageBWave(rt.db, wid, 'BROWSE_PROJECTS', 'REQUIRE_ALL');
        },
        assertCageBrowsable: async (cid) => {
          await rt.authz.checkStageBCages(rt.db, [cid], 'BROWSE_PROJECTS', 'REQUIRE_ALL');
        },
      });
      return { ok: true, card };
    },

    async probeConfluenceSpaces() {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const client = new ConfluenceRestClient(rt.confluenceAsUser);
      const res = await client.probeSpaces(25);
      return { ok: true, ...res };
    },

    async publishEvidenceDossier({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      const stageA = await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          kind: z.enum(['POSTMORTEM_DOSSIER', 'OEM_RMA_DOSSIER']),
          spaceId: z.string().min(1).max(64).optional(),
          waveId: UlidSchema.optional(),
          serial: z.string().min(1).max(64).optional(),
          cageId: z.string().min(1).max(32).optional(),
          dryPreviewOnly: z.boolean().optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid publishEvidenceDossier input');
      if (parsed.data.waveId) {
        await rt.authz.checkStageBWave(rt.db, parsed.data.waveId, 'BROWSE_PROJECTS', 'REQUIRE_ALL');
      }
      if (parsed.data.cageId) {
        await rt.authz.checkStageBCages(rt.db, [parsed.data.cageId], 'BROWSE_PROJECTS', 'REQUIRE_ALL');
      }
      return publishEvidenceDossier(
        {
          db: rt.db,
          confluence: rt.confluenceAsUser,
          llm: rt.getLlm(),
          realtime: rt.realtime,
          prng: rt.prng,
        },
        {
          ...parsed.data,
          actorAaid: stageA.accountId,
        },
      );
    },

    async importTopologyFromAssets({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireAdmin();
      const parsed = z
        .object({
          aqlQuery: z.string().min(1).max(500).optional(),
          workspaceId: z.string().min(1).max(64).optional(),
          maxResults: z.number().int().min(1).max(500).optional(),
        })
        .safeParse(payload ?? {});
      if (!parsed.success) throw new HotswapError('E_VALIDATION', 'Invalid importTopologyFromAssets input');
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      return importTopologyFromAssets(
        { db: rt.db, jira: rt.jiraAsUser, prng: rt.prng },
        {
          opsProjectKey: cfg?.opsProjectKey ?? 'ITO',
          ...parsed.data,
        },
      );
    },

    async getAutomationRulePack() {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      return { ok: true, rules: AUTOMATION_RULE_PACK };
    },

    async getIndustryLenses({ payload }: { payload?: unknown }) {
      const rt = buildRuntime(deps);
      await rt.authz.requireStageA('BROWSE_PROJECTS');
      const parsed = z
        .object({
          lensId: z
            .enum(['AI_GPU_CLUSTER', 'MEDICAL_MRI_CRYO', 'TELECOM_5G_BASEBAND', 'OFFSHORE_WIND_CONVERTER'])
            .optional(),
          fleetUnits: z.number().int().min(10).max(100_000).optional(),
          monthlyFaultRatePct: z.number().min(0.1).max(10).optional(),
          solverSavingsPct: z.number().min(1).max(50).optional(),
        })
        .safeParse(payload ?? {});
      const data = parsed.success ? parsed.data : {};
      const projection = computeIndustryImpactProjection({
        lensId: (data.lensId ?? 'AI_GPU_CLUSTER') as IndustryLensId,
        fleetUnits: data.fleetUnits ?? 2048,
        monthlyFaultRatePct: data.monthlyFaultRatePct,
        solverSavingsPct: data.solverSavingsPct,
      });
      return { ok: true, lenses: INDUSTRY_LENSES, projection };
    },
  };
}

const resolver = new Resolver();
const liveHandlers = createMainResolverHandlers();

for (const [name, fn] of Object.entries(liveHandlers)) {
  resolver.define(name, async (req) =>
    (fn as (arg: { payload?: unknown; context?: MainResolverContext }) => Promise<unknown>)({
      payload: req.payload,
      context: req.context as MainResolverContext | undefined,
    }),
  );
}

export const handler = resolver.getDefinitions();
