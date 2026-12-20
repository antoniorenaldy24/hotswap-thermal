/**
 * All 9 `rovo:mcp` / `rovo:agent` Action Handlers (`04_INTEGRATIONS_MCP_AGENT_LLM_NETBOX.md` §5.1–§5.5).
 *
 * Strict execution invariant on EVERY handler:
 *   1. Stage-A `asUser()` authz BEFORE any Forge SQL access (INV-02, T-SEC-10..13)
 *   2. Input size bounds (`<= 256 KiB`, `<= 5,000` lines -> `E_INPUT_TOO_LARGE`) + Zod schema validation
 *   3. Stage-B cage/wave project authorization (`waveCages(W)` / `FILTER` / `REQUIRE_ALL`)
 *   4. Service execution (`P-IDEMP` on mutations, INV-08 certificate guard, zero `asApp` reachability)
 *   5. Canonical `1.0` envelope strictly `<= 200 KiB` UTF-8
 *
 * Shared directly by `main-resolver.mcpConsoleExecute` for byte-identical `data` parity (`L-08`).
 */
import { z } from 'zod';
import {
  CommitWaveInputSchema,
  HotswapError,
  LotHealthInputSchema,
  NetboxChangesetInputSchema,
  ParseNvidiaLogInputSchema,
  PlanWaveInputSchema,
  ReportFaultInputSchema,
  ReserveSpareInputSchema,
  VerifyCertificateInputSchema,
  WhereIsSerialInputSchema,
  type AuthzCheckRecord,
  type McpEnvelope,
  type McpToolName,
  type SignalV1,
} from '../contracts/index';
import { formatPpmPercent } from '../core/explain';
import { LOT_ALPHA_0, LOT_BETA_0, LOT_N_MIN, LOT_THETA } from '../core/hazardEngine';
import { canonicalizeJson } from '../core/jcs';
import { compareAscii, sha256Hex } from '../core/ports';
import { exportNetboxChangeset } from '../app/bridge/bridgeService';
import { whereIsSerial as queryWhereIsSerial } from '../app/custody/custodyQueryService';
import { ingestSignals, parseLogDryRun } from '../app/faults/faultService';
import {
  MAX_SYNC_SOLVE_FAULTS,
  planRetryForSlot,
  planSwapWave,
  verifyWaveCertificateFromDb,
} from '../app/planning/wavePlanService';
import { commitWave as commitWaveService, reserveSpareFromRetryPlan } from '../app/waves/waveCommitService';
import { listLotHealths } from '../db/inventoryRepo';
import {
  computeIdempotencyHash,
  getIdempotencyRecord,
  putIdempotencyRecord,
} from '../db/securityRepo';
import { listSpareCages, listUnclaimedFaultedSlots } from '../db/topoRepo';
import { getWaveById } from '../db/waveRepo';
import { getAppConfigV1 } from '../platform/kvs';
import { createMcpAuthzSession, type AuthzSession, type StageAContext, type StageAPermission } from './authz';
import { composeMcpDeps, MCP_LAST_INVOKED_KVS_KEY, type McpRuntimeDeps } from './compose';

export const MAX_MCP_RAW_LOG_BYTES = 262_144; // 256 KiB (`04` §5.3)
export const MAX_MCP_RAW_LOG_LINES = 5_000; // 5,000 lines (`04` §5.3)
export const MAX_MCP_RESPONSE_BYTES = 204_800; // 200 KiB output budget (`04` §5.1)

interface RunnerOutput<TData> {
  data: TData;
  replayed?: boolean;
}

function checkRawLogBounds(rawInput: unknown): void {
  if (!rawInput || typeof rawInput !== 'object') return;
  const rawLog = (rawInput as { rawLog?: unknown }).rawLog;
  if (typeof rawLog !== 'string') return;
  const bytes = Buffer.byteLength(rawLog, 'utf8');
  if (bytes > MAX_MCP_RAW_LOG_BYTES) {
    throw new HotswapError(
      'E_INPUT_TOO_LARGE',
      `rawLog exceeds 256 KiB limit (${bytes} bytes)`,
      { bytes, maxBytes: MAX_MCP_RAW_LOG_BYTES },
    );
  }
  let lines = 1;
  for (let i = 0; i < rawLog.length; i++) {
    if (rawLog.charCodeAt(i) === 10) {
      lines++;
      if (lines > MAX_MCP_RAW_LOG_LINES) {
        throw new HotswapError(
          'E_INPUT_TOO_LARGE',
          `rawLog exceeds ${MAX_MCP_RAW_LOG_LINES} line limit`,
          { maxLines: MAX_MCP_RAW_LOG_LINES },
        );
      }
    }
  }
}

async function listAllCageIds(deps: McpRuntimeDeps): Promise<string[]> {
  const cages = await listSpareCages(deps.db, 200);
  return cages.map((c) => String(c.cage_id)).sort(compareAscii);
}

async function executeMcpTool<TInput, TData>(
  tool: McpToolName,
  requiredPerm: StageAPermission,
  schema: z.ZodType<TInput>,
  rawInput: unknown,
  runner: (ctx: {
    input: TInput;
    stageA: StageAContext;
    session: AuthzSession;
    authzChecks: AuthzCheckRecord[];
    deps: McpRuntimeDeps;
  }) => Promise<RunnerOutput<TData>>,
  depsOverride?: Partial<McpRuntimeDeps>,
): Promise<McpEnvelope<TData>> {
  const deps = composeMcpDeps(depsOverride);
  const requestId = deps.newRequestId();
  const tStart = deps.nowMs();

  try {
    // 1. Stage-A authz strictly BEFORE any Forge SQL query (INV-02, T-SEC-10..13)
    const session = createMcpAuthzSession(deps.jira, deps.kvs, deps.nowMs);
    const tAuth0 = deps.nowMs();
    const stageA = await session.requireStageA(requiredPerm);
    const authzChecks: AuthzCheckRecord[] = [...stageA.checks];

    // 2. Input size bounds -> E_INPUT_TOO_LARGE before Zod validation (`04` §5.3)
    checkRawLogBounds(rawInput);

    // 3. Strict Zod validation -> E_VALIDATION
    const parsed = schema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new HotswapError('E_VALIDATION', `Invalid input for ${tool}`, {
        issues: parsed.error.issues,
      });
    }

    // 4. Service execution + Stage-B tracking
    const sqlBefore = deps.db.getMetrics().sqlMsTotal;
    const tRun0 = deps.nowMs();
    const result = await runner({
      input: parsed.data,
      stageA,
      session,
      authzChecks,
      deps,
    });
    const runElapsed = Math.max(0, deps.nowMs() - tRun0);
    const sqlMs = Math.max(0, Math.round(deps.db.getMetrics().sqlMsTotal - sqlBefore));
    const stageBAuthzMs = authzChecks
      .slice(stageA.checks.length)
      .reduce((acc, c) => acc + c.ms, 0);
    const stageAAuthzMs = Math.max(0, deps.nowMs() - tAuth0 - runElapsed);
    const totalAuthzMs = Math.max(0, stageAAuthzMs + stageBAuthzMs);
    const coreMs = Math.max(0, runElapsed - sqlMs - stageBAuthzMs);

    // Record external MCP activity for the Capability Banner (`05` §6.8) without blocking or letting Console spoof it
    if (deps.source === 'MCP') {
      await deps.kvs.set(MCP_LAST_INVOKED_KVS_KEY, { at: deps.nowMs(), tool }).catch(() => undefined);
    }

    const envelope: McpEnvelope<TData> = {
      ok: true,
      tool,
      contractVersion: '1.0',
      requestId,
      ...(result.replayed ? { replayed: true } : {}),
      data: result.data,
      authz: { accountId: stageA.accountId, checks: authzChecks },
      timingsMs: {
        authz: Math.round(totalAuthzMs),
        sql: sqlMs,
        core: Math.round(coreMs),
        total: Math.max(0, Math.round(deps.nowMs() - tStart)),
      },
    };

    // Enforce 200 KiB MCP output budget (`04` §5.1)
    const outBytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    if (outBytes > MAX_MCP_RESPONSE_BYTES) {
      throw new HotswapError(
        'E_INPUT_TOO_LARGE',
        `Tool ${tool} output exceeded 200 KiB budget (${outBytes} bytes); narrow scopePath or page with cursor`,
        { bytes: outBytes, maxBytes: MAX_MCP_RESPONSE_BYTES },
      );
    }

    return envelope;
  } catch (err) {
    const hsErr =
      err instanceof HotswapError
        ? err
        : new HotswapError('E_INTERNAL', 'Unexpected internal error', { requestId });
    return {
      ok: false,
      tool,
      contractVersion: '1.0',
      requestId,
      error: hsErr.toPayload(),
    };
  }
}

export async function reportFault(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'report-fault',
    'EDIT_ISSUES',
    ReportFaultInputSchema,
    payload,
    async ({ input, stageA, session, authzChecks, deps: rt }) => {
      const nowDb = await rt.db.nowDbMs();

      // P-IDEMP (`02` §3.4): explicit idempotencyKey or 60 s input-hash bucket
      const effectiveKey =
        input.idempotencyKey ??
        sha256Hex(
          canonicalizeJson({
            slotPath: input.slotPath ?? null,
            xidCode: input.xidCode ?? null,
            signalCode: input.signalCode ?? null,
            gpuUuid: input.gpuUuid ?? null,
            serial: input.serial ?? null,
            observedAt: input.observedAt,
            rawLogSha: input.rawLog ? sha256Hex(input.rawLog) : null,
            bucket60s: Math.floor(nowDb / 60_000),
          }),
        );
      const idemHash = computeIdempotencyHash('report-fault', stageA.accountId, effectiveKey);
      const cached = await getIdempotencyRecord(rt.db, idemHash, nowDb);
      if (cached) {
        return { data: JSON.parse(cached) as Record<string, unknown>, replayed: true };
      }

      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      const structuredSignals: SignalV1[] | undefined = input.rawLog
        ? undefined
        : [
            {
              ...(input.slotPath ? { slotPath: input.slotPath } : {}),
              ...(input.xidCode !== undefined ? { xidCode: input.xidCode } : {}),
              ...(input.signalCode ? { signalCode: input.signalCode } : {}),
              ...(input.gpuUuid ? { gpuUuid: input.gpuUuid } : {}),
              ...(input.serial ? { serial: input.serial } : {}),
              observedAt: input.observedAt,
            },
          ];

      const res = await ingestSignals(
        {
          db: rt.db,
          realtime: rt.realtime,
          prng: rt.prng,
          xid63EscalateThreshold: cfg?.xid63EscalateThreshold,
        },
        {
          ingestChannel: 'MCP',
          reporter: stageA.accountId,
          rawLog: input.rawLog,
          structuredSignals,
          nowDbMs: nowDb,
          assertSlotCagesPermitted: async (cageIds) => {
            const sb = await session.checkStageBCages(rt.db, cageIds, 'EDIT_ISSUES', 'REQUIRE_ALL');
            authzChecks.push(sb.check);
          },
        },
      );

      const data = {
        signals: res.signals,
        persisted: res.persisted.map((p) => ({ eventId: p.eventId, dedupe: p.dedupe })),
        transitions: res.transitions,
        headlines: res.headlines,
      };

      await putIdempotencyRecord(rt.db, {
        idemHash,
        tool: 'report-fault',
        responseJson: JSON.stringify(data),
        nowDbMs: nowDb,
      });

      return { data };
    },
    deps,
  );
}

export async function parseNvidiaLog(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'parse-nvidia-log',
    'BROWSE_PROJECTS',
    ParseNvidiaLogInputSchema,
    payload,
    async ({ input, session, authzChecks, deps: rt }) => {
      const allCages = await listAllCageIds(rt);
      const sb = await session.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');
      if (allCages.length > 0) authzChecks.push(sb.check);

      const parsed = await parseLogDryRun(rt.db, {
        rawLog: input.rawLog,
        permittedCages: sb.permittedCages,
      });
      return { data: parsed };
    },
    deps,
  );
}

export async function planWave(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool<z.infer<typeof PlanWaveInputSchema>, Record<string, unknown>>(
    'plan-wave',
    'BROWSE_PROJECTS',
    PlanWaveInputSchema,
    payload,
    async ({ input, stageA, session, authzChecks, deps: rt }) => {
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);

      // Certified 1-fault retry mode (`waveId` + `slotPath`)
      if (input.waveId && input.slotPath) {
        const wave = await getWaveById(rt.db, input.waveId);
        if (!wave) {
          throw new HotswapError('E_NOT_FOUND', `Wave ${input.waveId} not found`);
        }
        const waveSb = await session.checkStageBWave(rt.db, input.waveId, 'BROWSE_PROJECTS', 'REQUIRE_ALL');
        authzChecks.push(waveSb.check);

        const allCages = await listAllCageIds(rt);
        const poolSb = await session.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');

        const retryRes = await planRetryForSlot(
          {
            db: rt.db,
            realtime: rt.realtime,
            prng: rt.prng,
            idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
          },
          {
            waveId: input.waveId,
            slotPath: input.slotPath,
            permittedCages: poolSb.permittedCages,
          },
        );
        return { data: { retry: retryRes.retry } };
      }

      // Standard fleet / scoped wave planning
      const allCages = await listAllCageIds(rt);
      const sb = await session.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');
      if (allCages.length > 0) authzChecks.push(sb.check);

      // Guard F > 256 sync bound (`03` §4.4.4, `04` §5.2)
      const faultedProbe = await listUnclaimedFaultedSlots(rt.db, input.scopePath, MAX_SYNC_SOLVE_FAULTS + 1);
      const visibleFaulted = faultedProbe.filter((s) => sb.permittedCages.has(String(s.home_cage_id)));
      if (visibleFaulted.length > MAX_SYNC_SOLVE_FAULTS) {
        throw new HotswapError(
          'E_INPUT_TOO_LARGE',
          `Scope has > ${MAX_SYNC_SOLVE_FAULTS} faulted slots; narrow scopePath or run async SOLVE_LARGE from the Rack Wall UI`,
          { faultCount: visibleFaulted.length, maxSyncFaults: MAX_SYNC_SOLVE_FAULTS },
        );
      }

      const plan = await planSwapWave(
        {
          db: rt.db,
          realtime: rt.realtime,
          prng: rt.prng,
          idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
        },
        {
          scopePath: input.scopePath,
          mode: input.spareCapMode ?? 'HARD_STALL',
          createdBy: stageA.accountId,
          permittedCages: sb.permittedCages,
          filteredCages: sb.filteredCages,
        },
      );

      return {
        data: {
          waveId: plan.waveId,
          planDigest: plan.planDigest,
          expiresAt: plan.expiresAt,
          mode: plan.mode,
          optimal: plan.optimal,
          greedy: plan.greedy,
          savings: plan.savings,
          assignments: plan.assignments.map((a) => ({
            slotPath: a.slotPath,
            kind: a.kind,
            ...(a.serial ? { serial: a.serial } : {}),
            ...(a.sourceCage ? { sourceCage: a.sourceCage } : {}),
            etaMin: a.etaMin,
            edgeCostCents: Math.round(a.edgeObj60 / 60),
            edgeObj60: a.edgeObj60,
            edgeCash60: a.edgeCash60,
          })),
          blockedBays: plan.blockedBays,
          certificate: plan.certificate,
          impact: plan.impact,
          ...(sb.filteredCages.length > 0 ? { details: { filteredCages: sb.filteredCages } } : {}),
        },
      };
    },
    deps,
  );
}

export async function commitWave(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'commit-wave',
    'EDIT_ISSUES',
    CommitWaveInputSchema,
    payload,
    async ({ input, stageA, session, authzChecks, deps: rt }) => {
      const allCages = await listAllCageIds(rt);
      const editablePool = await session.checkStageBCages(rt.db, allCages, 'EDIT_ISSUES', 'FILTER');

      const res = await commitWaveService(
        {
          db: rt.db,
          jiraAsUser: rt.jira,
          kvs: rt.kvs,
          signer: rt.signer,
          realtime: rt.realtime,
          mcpQueue: rt.mcpQueue,
          prng: rt.prng,
        },
        {
          waveId: input.waveId,
          planDigest: input.planDigest,
          actorAaid: stageA.accountId,
          channel: 'MCP',
          idempotencyKey: input.idempotencyKey,
          permittedCages: editablePool.permittedCages,
          assertWaveCagesEditable: async (wid) => {
            const sb = await session.checkStageBWave(rt.db, wid, 'EDIT_ISSUES', 'REQUIRE_ALL');
            authzChecks.push(sb.check);
          },
        },
      );

      const { replayed, ...data } = res;
      return { data, replayed };
    },
    deps,
  );
}

export async function reserveSpare(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'reserve-spare',
    'EDIT_ISSUES',
    ReserveSpareInputSchema,
    payload,
    async ({ input, stageA, session, authzChecks, deps: rt }) => {
      const nowDb = await rt.db.nowDbMs();

      // P-IDEMP protection against accidental MCP double-fire within 60 s (`02` §3.4)
      const idemKey = sha256Hex(
        canonicalizeJson({
          waveId: input.waveId,
          slotPath: input.slotPath,
          planDigest: input.planDigest,
          bucket60s: Math.floor(nowDb / 60_000),
        }),
      );
      const idemHash = computeIdempotencyHash('reserve-spare', stageA.accountId, idemKey);
      const cached = await getIdempotencyRecord(rt.db, idemHash, nowDb);
      if (cached) {
        return { data: JSON.parse(cached) as Record<string, unknown>, replayed: true };
      }

      const res = await reserveSpareFromRetryPlan(
        {
          db: rt.db,
          signer: rt.signer,
          realtime: rt.realtime,
          prng: rt.prng,
        },
        {
          waveId: input.waveId,
          slotPath: input.slotPath,
          planDigest: input.planDigest,
          actorAaid: stageA.accountId,
          channel: 'MCP',
          nowDbMs: nowDb,
          assertCagesEditable: async (cageIds) => {
            const sb = await session.checkStageBCages(rt.db, cageIds, 'EDIT_ISSUES', 'REQUIRE_ALL');
            authzChecks.push(sb.check);
          },
        },
      );

      await putIdempotencyRecord(rt.db, {
        idemHash,
        tool: 'reserve-spare',
        responseJson: JSON.stringify(res),
        nowDbMs: nowDb,
      });

      return { data: res };
    },
    deps,
  );
}

export async function whereIsSerial(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'where-is-serial',
    'BROWSE_PROJECTS',
    WhereIsSerialInputSchema,
    payload,
    async ({ input, session, authzChecks, deps: rt }) => {
      const data = await queryWhereIsSerial(rt.db, {
        serial: input.serial,
        assertCageBrowsable: async (cageId) => {
          const sb = await session.checkStageBCages(rt.db, [cageId], 'BROWSE_PROJECTS', 'REQUIRE_ALL');
          authzChecks.push(sb.check);
        },
      });
      return { data };
    },
    deps,
  );
}

export async function lotHealth(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'lot-health',
    'BROWSE_PROJECTS',
    LotHealthInputSchema,
    payload,
    async ({ input, deps: rt }) => {
      const rows = await listLotHealths(
        rt.db,
        {
          ...(input.skuClass ? { skuClass: input.skuClass } : {}),
          ...(input.lotId ? { lotId: input.lotId } : {}),
        },
        200,
      );
      return {
        data: {
          lots: rows.map((r) => ({
            sku: String(r.sku_class),
            lotId: String(r.lot_id),
            nEff: Number(r.n_eff),
            k: Number(r.k_fail),
            pMeanPpm: Number(r.p_mean_ppm),
            pLoPpm: Number(r.p_lo_ppm),
            pHiPpm: Number(r.p_hi_ppm),
            status: r.status,
            display: `${r.k_fail}/${r.n_eff} (mean ${formatPpmPercent(Number(r.p_mean_ppm))}, 95% CrI ${formatPpmPercent(Number(r.p_lo_ppm))}–${formatPpmPercent(Number(r.p_hi_ppm))})`,
          })),
          rule: {
            alpha0: LOT_ALPHA_0,
            beta0: LOT_BETA_0,
            theta: LOT_THETA,
            nMin: LOT_N_MIN,
          },
        },
      };
    },
    deps,
  );
}

export async function verifyCertificate(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'verify-certificate',
    'BROWSE_PROJECTS',
    VerifyCertificateInputSchema,
    payload,
    async ({ input, session, authzChecks, deps: rt }) => {
      const wave = await getWaveById(rt.db, input.waveId);
      if (!wave) {
        throw new HotswapError('E_NOT_FOUND', `Wave ${input.waveId} not found`);
      }
      const sb = await session.checkStageBWave(rt.db, input.waveId, 'BROWSE_PROJECTS', 'REQUIRE_ALL');
      authzChecks.push(sb.check);

      const data = await verifyWaveCertificateFromDb(rt.db, input.waveId);
      return { data };
    },
    deps,
  );
}

export async function netboxChangeset(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'netbox-changeset',
    'BROWSE_PROJECTS',
    NetboxChangesetInputSchema,
    payload,
    async ({ input, session, authzChecks, deps: rt }) => {
      const allCages = await listAllCageIds(rt);
      const targetScope = input.cageId ? [input.cageId] : allCages;
      const sb = await session.checkStageBCages(rt.db, targetScope, 'BROWSE_PROJECTS', 'FILTER');
      if (targetScope.length > 0) authzChecks.push(sb.check);

      const exported = await exportNetboxChangeset({
        db: rt.db,
        signer: rt.signer,
        cageId: input.cageId,
        sinceSeq: input.sinceSeq,
        cursor: input.cursor,
        permittedCages: sb.permittedCages,
        limit: 200,
      });

      return {
        data: {
          ...exported,
          ...(sb.filteredCages.length > 0 ? { details: { filteredCages: sb.filteredCages } } : {}),
        },
      };
    },
    deps,
  );
}

export const MCP_HANDLER_MAP: Record<
  McpToolName,
  (payload: unknown, deps?: Partial<McpRuntimeDeps>) => Promise<McpEnvelope<unknown>>
> = {
  'report-fault': reportFault,
  'parse-nvidia-log': parseNvidiaLog,
  'plan-wave': planWave,
  'commit-wave': commitWave,
  'reserve-spare': reserveSpare,
  'where-is-serial': whereIsSerial,
  'lot-health': lotHealth,
  'verify-certificate': verifyCertificate,
  'netbox-changeset': netboxChangeset,
};
