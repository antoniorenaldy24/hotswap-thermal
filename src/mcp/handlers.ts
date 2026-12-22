/**
 * All 17 `rovo:mcp` / `rovo:agent` Action Handlers (`04_INTEGRATIONS_MCP_AGENT_LLM_NETBOX.md` §5.1–§5.5 + `X8`).
 *
 * Strict execution invariant on EVERY handler:
 *   1. Stage-A `asUser()` authz BEFORE any Forge SQL access (INV-02, T-SEC-10..13 — 0 SQL on Stage-A fail)
 *   2. Input size bounds (`<= 256 KiB`, `<= 5,000` lines -> `E_INPUT_TOO_LARGE`) + Zod schema validation
 *   3. Stage-B cage/wave project authorization (`waveCages(W)` / `FILTER` / `REQUIRE_ALL`)
 *   4. Service execution (`P-IDEMP` on mutations, INV-08 certificate guard, `I-MCP-1` Two-Person Rule on
 *      external MCP/Rovo `commit-wave` & `reserve-spare`, zero `asApp` reachability)
 *   5. Proof-Carrying `McpEnvelope` (`proof` block + chained Ed25519-signed `HOTSWAP-AGENT-RECEIPT-v1`
 *      persisted to `agent_call_ledger` + live `hotswap.v1.agents` ATC hint, strictly `<= 200 KiB` UTF-8)
 *
 * Shared directly by `main-resolver.mcpConsoleExecute` for byte-identical `data` parity (`L-08`).
 */
import { z } from 'zod';
import {
  CommitWaveInputSchema,
  ExplainPlanInputSchema,
  GetRunbookInputSchema,
  HotswapError,
  LotHealthInputSchema,
  NetboxChangesetInputSchema,
  ParetoFrontierInputSchema,
  ParseNvidiaLogInputSchema,
  PlanWaveInputSchema,
  ProveSerialInputSchema,
  ReportFaultInputSchema,
  RequestDispatchInputSchema,
  ReserveSpareInputSchema,
  SimulateCounterfactualInputSchema,
  ThermalWhatIfInputSchema,
  VerifyCertificateInputSchema,
  VerifyReceiptInputSchema,
  WhereIsSerialInputSchema,
  type AgentCallVerdict,
  type AuthzCheckRecord,
  type McpEnvelope,
  type McpProofBlock,
  type McpReceiptBlock,
  type McpToolName,
  type SignalV1,
} from '../contracts/index';
import {
  BUILTIN_RUNBOOK_URIS,
  getBuiltInRunbook,
  verifySingleAgentReceipt,
} from '../core/agentReceipt';
import { formatPpmPercent } from '../core/explain';
import { LOT_ALPHA_0, LOT_BETA_0, LOT_N_MIN, LOT_THETA } from '../core/hazardEngine';
import { canonicalizeJson } from '../core/jcs';
import { solveWavePlan } from '../core/mcfSolver';
import {
  computeCertifiedParetoFrontier,
  extractProcurementAdvice,
  simulateCounterfactual30d,
  type CounterfactualPoolConfig,
} from '../core/paretoFrontier';
import { compareAscii, sha256Hex } from '../core/ports';
import { computeScarcityCurve } from '../core/scarcity';
import {
  simulateCduFailure,
  THERMAL_PROFILES,
  type CduSimSlotInput,
} from '../core/thermalTwin';
import { exportNetboxChangeset } from '../app/bridge/bridgeService';
import { whereIsSerial as queryWhereIsSerial } from '../app/custody/custodyQueryService';
import { proveSerialSelectiveDisclosure } from '../app/custody/merkleProofService';
import {
  assertValidHumanApproval,
  requestDispatchHold,
  type RequestDispatchHoldResult,
} from '../app/dispatch/dispatchApprovalService';
import { ingestSignals, parseLogDryRun } from '../app/faults/faultService';
import {
  buildSolverFaultsForSlots,
  buildSolverInputFromContext,
  loadPlanningContextFromDb,
  MAX_SYNC_SOLVE_FAULTS,
  planRetryForSlot,
  planSwapWave,
  verifyWaveCertificateFromDb,
} from '../app/planning/wavePlanService';
import {
  commitWave as commitWaveService,
  reserveSpareFromRetryPlan,
  type CommitWaveResult,
} from '../app/waves/waveCommitService';
import {
  appendAgentCallReceipt,
  getAgentCallReceipt,
} from '../db/agentLedgerRepo';
import { listSigningKeys } from '../db/custodyRepo';
import { listLotHealths } from '../db/inventoryRepo';
import {
  computeIdempotencyHash,
  getIdempotencyRecord,
  putIdempotencyRecord,
} from '../db/securityRepo';
import {
  getSlotByPath,
  listSpareCages,
  listUnclaimedFaultedSlots,
  type TopoSlotRow,
} from '../db/topoRepo';
import { getWaveById } from '../db/waveRepo';
import { verifyEd25519 } from '../platform/crypto';
import { getAppConfigV1 } from '../platform/kvs';
import { createMcpAuthzSession, type AuthzSession, type StageAContext, type StageAPermission } from './authz';
import { composeMcpDeps, MCP_LAST_INVOKED_KVS_KEY, type McpRuntimeDeps } from './compose';

export const MAX_MCP_RAW_LOG_BYTES = 262_144; // 256 KiB (`04` §5.3)
export const MAX_MCP_RAW_LOG_LINES = 5_000; // 5,000 lines (`04` §5.3)
export const MAX_MCP_RESPONSE_BYTES = 204_800; // 200 KiB output budget (`04` §5.1)

interface RunnerOutput<TData> {
  data: TData;
  replayed?: boolean;
  proof?: McpProofBlock;
  ledgerRef?: string | null;
  verdictOverride?: AgentCallVerdict;
  waveId?: string;
  approvalId?: string;
  permittedCages?: string[];
  deniedCages?: string[];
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

function isExternalAgentSource(source: McpRuntimeDeps['source']): boolean {
  return source === 'MCP' || source === 'ROVO';
}

function extractDeniedCagesFromError(err: HotswapError): string[] {
  const fc = err.details?.filteredCages;
  if (Array.isArray(fc)) {
    return fc.filter((c): c is string => typeof c === 'string' && /^[A-Z0-9][A-Z0-9_-]{0,63}$/.test(c)).slice(0, 32);
  }
  return [];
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
  const inputDigest = sha256Hex(canonicalizeJson(rawInput ?? {}));
  let stageAAccountId: string | null = null;
  let authzChecks: AuthzCheckRecord[] = [];

  try {
    // 1. Stage-A authz strictly BEFORE any Forge SQL query (INV-02, T-SEC-10..13 — 0 SQL on fail!)
    const session = createMcpAuthzSession(deps.jira, deps.kvs, deps.nowMs);
    const tAuth0 = deps.nowMs();
    const stageA = await session.requireStageA(requiredPerm);
    stageAAccountId = stageA.accountId;
    authzChecks = [...stageA.checks];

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

    // 5. Append chained Ed25519-signed receipt to `agent_call_ledger` (`X8`, `I-MCP-2`, `I-MCP-3`)
    const outputDigest = sha256Hex(canonicalizeJson(result.data));
    const verdict: AgentCallVerdict = result.verdictOverride ?? 'ALLOWED';
    let receiptBlock: McpReceiptBlock | undefined;
    const receiptRow = await appendAgentCallReceipt(deps.db, {
      receiptId: deps.newRequestId(),
      requestId,
      tool,
      source: deps.source,
      actorAaid: stageA.accountId,
      verdict,
      replayed: Boolean(result.replayed),
      inputDigest,
      outputDigest,
      authzChecks,
      ledgerRef: result.ledgerRef ?? null,
      signer: deps.signer,
      nowDbMs: deps.nowMs(),
    }).catch(() => null);

    if (receiptRow) {
      receiptBlock = {
        receiptId: receiptRow.receiptId,
        seq: receiptRow.seq,
        domain: 'HOTSWAP-AGENT-RECEIPT-v1',
        inputDigest: receiptRow.inputDigest,
        outputDigest: receiptRow.outputDigest,
        prevReceiptHash: receiptRow.prevReceiptHash,
        receiptHash: receiptRow.receiptHash,
        sigB64: receiptRow.sigB64,
        sigKeyId: receiptRow.sigKeyId,
        verdict: receiptRow.verdict,
        createdAt: receiptRow.ts,
      };
    }

    // Record external MCP activity for the Capability Banner (`05` §6.8) without blocking or letting Console spoof it
    if (deps.source === 'MCP' || deps.source === 'ROVO') {
      await deps.kvs.set(MCP_LAST_INVOKED_KVS_KEY, { at: deps.nowMs(), tool }).catch(() => undefined);
    }

    // Publish live Agent ATC event on `hotswap.v1.agents` (ID-only, <= 4 KiB, shared 5/s rate cap, `X8`)
    await deps.realtime
      .publishAgentHint?.({
        v: 1,
        ...(receiptBlock ? { receiptId: receiptBlock.receiptId } : {}),
        requestId,
        tool,
        source: deps.source,
        verdict,
        replayed: Boolean(result.replayed),
        actorHash8: sha256Hex(stageA.accountId).slice(0, 8),
        ...(result.permittedCages && result.permittedCages.length > 0
          ? { permittedCages: result.permittedCages.slice(0, 32) }
          : {}),
        ...(result.deniedCages && result.deniedCages.length > 0
          ? { deniedCages: result.deniedCages.slice(0, 32) }
          : {}),
        receiptSigned: Boolean(receiptBlock?.sigB64),
        ...(receiptBlock ? { receiptHash8: receiptBlock.receiptHash.slice(0, 8) } : {}),
        ...(result.waveId ? { waveId: result.waveId } : {}),
        ...(result.approvalId ? { approvalId: result.approvalId } : {}),
        inputDigest,
        at: deps.nowMs(),
      })
      .catch(() => undefined);

    const envelope: McpEnvelope<TData> = {
      ok: true,
      tool,
      contractVersion: '1.0',
      requestId,
      ...(result.replayed ? { replayed: true } : {}),
      data: result.data,
      ...(result.proof ? { proof: result.proof } : {}),
      ...(receiptBlock ? { receipt: receiptBlock } : {}),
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
    const isDenied =
      hsErr.code === 'E_AUTHZ_FORBIDDEN' ||
      hsErr.code === 'E_PORTAL_FORBIDDEN' ||
      hsErr.code === 'E_APPROVAL_REQUIRED';
    const verdict: AgentCallVerdict = isDenied ? 'DENIED' : 'ERROR';
    const deniedCages = extractDeniedCagesFromError(hsErr);

    let receiptBlock: McpReceiptBlock | undefined;
    // CRITICAL (`T-SEC-10..13`): Write SQL receipt ONLY if Stage-A succeeded (0 SQL statements on Stage-A denial!)
    if (stageAAccountId !== null) {
      if (isDenied) {
        authzChecks.push({
          project: deniedCages.join(',') || '*',
          permission: requiredPerm,
          ok: false,
          ms: 0,
        });
      }
      const errDigest = sha256Hex(canonicalizeJson(hsErr.toPayload()));
      const receiptRow = await appendAgentCallReceipt(deps.db, {
        receiptId: deps.newRequestId(),
        requestId,
        tool,
        source: deps.source,
        actorAaid: stageAAccountId,
        verdict,
        replayed: false,
        inputDigest,
        outputDigest: errDigest,
        authzChecks,
        ledgerRef: null,
        signer: deps.signer,
        nowDbMs: deps.nowMs(),
      }).catch(() => null);
      if (receiptRow) {
        receiptBlock = {
          receiptId: receiptRow.receiptId,
          seq: receiptRow.seq,
          domain: 'HOTSWAP-AGENT-RECEIPT-v1',
          inputDigest: receiptRow.inputDigest,
          outputDigest: receiptRow.outputDigest,
          prevReceiptHash: receiptRow.prevReceiptHash,
          receiptHash: receiptRow.receiptHash,
          sigB64: receiptRow.sigB64,
          sigKeyId: receiptRow.sigKeyId,
          verdict: receiptRow.verdict,
          createdAt: receiptRow.ts,
        };
      }
    }

    // Emit live ATC denial/error hint on `hotswap.v1.agents` (0 SQL statements, `< 1 s` visibility!)
    await deps.realtime
      .publishAgentHint?.({
        v: 1,
        ...(receiptBlock ? { receiptId: receiptBlock.receiptId } : {}),
        requestId,
        tool,
        source: deps.source,
        verdict,
        replayed: false,
        ...(stageAAccountId ? { actorHash8: sha256Hex(stageAAccountId).slice(0, 8) } : {}),
        ...(deniedCages.length > 0 ? { deniedCages } : {}),
        receiptSigned: Boolean(receiptBlock?.sigB64),
        ...(receiptBlock ? { receiptHash8: receiptBlock.receiptHash.slice(0, 8) } : {}),
        errorCode: hsErr.code,
        inputDigest,
        at: deps.nowMs(),
      })
      .catch(() => undefined);

    return {
      ok: false,
      tool,
      contractVersion: '1.0',
      requestId,
      ...(receiptBlock ? { receipt: receiptBlock } : {}),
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
        const parsedData = JSON.parse(cached) as Record<string, unknown>;
        return {
          data: parsedData,
          replayed: true,
          proof: {
            kind: 'RECEIPT_CHAIN',
            digestSha256: sha256Hex(cached),
            verifiableLocally: true,
            summary: 'Idempotent replay of prior fault ingestion signed by HOTSWAP-AGENT-RECEIPT-v1.',
          },
        };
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

      const touchedCages: string[] = [];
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
            touchedCages.push(...sb.permittedCages);
          },
        },
      );

      const data = {
        signals: res.signals,
        persisted: res.persisted.map((p) => ({ eventId: p.eventId, dedupe: p.dedupe })),
        transitions: res.transitions,
        headlines: res.headlines,
      };

      const dataJson = JSON.stringify(data);
      await putIdempotencyRecord(rt.db, {
        idemHash,
        tool: 'report-fault',
        responseJson: dataJson,
        nowDbMs: nowDb,
      });

      return {
        data,
        permittedCages: [...new Set(touchedCages)].sort(compareAscii),
        ledgerRef: res.persisted[0]?.eventId ?? null,
        proof: {
          kind: 'RECEIPT_CHAIN',
          digestSha256: sha256Hex(canonicalizeJson(data)),
          verifiableLocally: true,
          summary: `${res.persisted.length} deterministic fault event(s) classified and bound to signed receipt.`,
        },
      };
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
      return {
        data: parsed,
        permittedCages: [...sb.permittedCages].sort(compareAscii),
        deniedCages: sb.filteredCages,
        proof: {
          kind: 'NONE',
          digestSha256: sha256Hex(canonicalizeJson(parsed)),
          verifiableLocally: true,
          summary: `Pure dry-run classification of ${parsed.signals.length} signal(s); zero DB state modified.`,
        },
      };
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
        return {
          data: { retry: retryRes.retry },
          waveId: input.waveId,
          ledgerRef: retryRes.retry.certificate.certSha256.slice(0, 32),
          permittedCages: [...poolSb.permittedCages].sort(compareAscii),
          deniedCages: poolSb.filteredCages,
          proof: {
            kind: 'DUAL_CERTIFICATE',
            digestSha256: retryRes.retry.certificate.certSha256,
            verifiableLocally: true,
            summary: `Exact-integer retry dual certificate verified (maxViolation=${retryRes.retry.certificate.maxViolation}, arcs=${retryRes.retry.certificate.residualArcsChecked}).`,
            steps: [
              'Call verify-certificate(waveId) or fetch retry_plan.cert_json',
              'Check exact conservation and complementary slackness (reducedCost >= 0 on all residual arcs)',
            ],
            details: {
              planDigest: retryRes.retry.planDigest,
              certSha256: retryRes.retry.certificate.certSha256,
              maxViolation: retryRes.retry.certificate.maxViolation,
            },
          },
        };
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
        waveId: plan.waveId,
        ledgerRef: plan.waveId,
        permittedCages: [...sb.permittedCages].sort(compareAscii),
        deniedCages: sb.filteredCages,
        proof: {
          kind: 'DUAL_CERTIFICATE',
          digestSha256: plan.certificate.certSha256,
          verifiableLocally: true,
          summary: `Exact-integer MCF dual certificate verified (maxViolation=${plan.certificate.maxViolation}, arcs=${plan.certificate.residualArcsChecked}).`,
          steps: [
            `Call verify-certificate(waveId="${plan.waveId}") for L1+L2+L3 verification`,
            'Recompute exact integer reducedCost = cost(u,v) + pi(u) - pi(v) >= 0 on every residual arc',
            'Call explain-plan(waveId) for LP dual shadow procurement values',
          ],
          details: {
            waveId: plan.waveId,
            planDigest: plan.planDigest,
            certSha256: plan.certificate.certSha256,
            maxViolation: plan.certificate.maxViolation,
            residualArcsChecked: plan.certificate.residualArcsChecked,
          },
        },
      };
    },
    deps,
  );
}

/**
 * `request-dispatch`: Explicit Two-Person Rule soft `HOLD` creator (`X8`, `I-MCP-1`).
 * Never transitions any serial to `RESERVED`; creates time-limited `HOLD` + JSM approval ticket.
 */
export async function requestDispatch(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'request-dispatch',
    'EDIT_ISSUES',
    RequestDispatchInputSchema,
    payload,
    async ({ input, stageA, session, authzChecks, deps: rt }) => {
      const holdRes = await requestDispatchHold(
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
          slotPath: input.slotPath,
          actorAaid: stageA.accountId,
          source: rt.source,
          holdMinutes: input.holdMinutes,
          assertWaveCagesEditable: async (wid) => {
            const sb = await session.checkStageBWave(rt.db, wid, 'EDIT_ISSUES', 'REQUIRE_ALL');
            authzChecks.push(sb.check);
          },
        },
      );

      return {
        data: holdRes,
        replayed: holdRes.replayed,
        verdictOverride: 'HOLD_CREATED',
        waveId: holdRes.waveId,
        approvalId: holdRes.approvalId,
        ledgerRef: `approval:${holdRes.approvalId}`,
        proof: {
          kind: 'RECEIPT_CHAIN',
          digestSha256: sha256Hex(canonicalizeJson(holdRes)),
          verifiableLocally: true,
          summary: `Two-person soft HOLD placed (${holdRes.heldAssignments} assignment(s)); 0 physical GPUs reserved until distinct human approval.`,
          steps: [
            `Human cage captain approves approvalId="${holdRes.approvalId}" in Jira / HOTSWAP UI`,
            'Approval atomically converts HOLD -> RESERVED via CAS and records audit_log',
          ],
          details: {
            approvalId: holdRes.approvalId,
            holdExpiresAt: holdRes.holdExpiresAt,
            twoPersonRuleEnforced: true,
          },
        },
      };
    },
    deps,
  );
}

export async function commitWave(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool<
    z.infer<typeof CommitWaveInputSchema>,
    RequestDispatchHoldResult | Omit<CommitWaveResult, 'replayed'>
  >(
    'commit-wave',
    'EDIT_ISSUES',
    CommitWaveInputSchema,
    payload,
    async ({ input, stageA, session, authzChecks, deps: rt }) => {
      const nowDb = await rt.db.nowDbMs();

      // I-MCP-1 Two-Person Human Approval Rule:
      // External agent calls (`MCP` / `ROVO`) NEVER move physical GPUs to `RESERVED` without human approval!
      // Without an approved `approvalId`, `commit-wave` automatically places a time-limited soft `HOLD` (`request-dispatch`).
      let existingJiraIssueKey: string | null = null;
      if (isExternalAgentSource(rt.source)) {
        if (!input.approvalId) {
          const holdRes = await requestDispatchHold(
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
              source: rt.source,
              assertWaveCagesEditable: async (wid) => {
                const sb = await session.checkStageBWave(rt.db, wid, 'EDIT_ISSUES', 'REQUIRE_ALL');
                authzChecks.push(sb.check);
              },
              nowDbMs: nowDb,
            },
          );
          return {
            data: holdRes,
            replayed: holdRes.replayed,
            verdictOverride: 'HOLD_CREATED',
            waveId: holdRes.waveId,
            approvalId: holdRes.approvalId,
            ledgerRef: `approval:${holdRes.approvalId}`,
            proof: {
              kind: 'RECEIPT_CHAIN',
              digestSha256: sha256Hex(canonicalizeJson(holdRes)),
              verifiableLocally: true,
              summary:
                'I-MCP-1 Two-Person Rule enforced: external agent commit-wave converted to soft HOLD pending human approval.',
              details: {
                approvalId: holdRes.approvalId,
                holdExpiresAt: holdRes.holdExpiresAt,
                twoPersonRuleEnforced: true,
              },
            },
          };
        }

        const approved = await assertValidHumanApproval(rt.db, rt.kvs, {
          approvalId: input.approvalId,
          waveId: input.waveId,
          planDigest: input.planDigest,
          slotPath: null,
          nowDb,
        });
        existingJiraIssueKey = approved.jira_issue_key ? String(approved.jira_issue_key) : null;
      }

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
          channel: rt.source === 'CONSOLE' || rt.source === 'UI' ? 'UI' : 'MCP',
          idempotencyKey: input.idempotencyKey,
          permittedCages: editablePool.permittedCages,
          existingJiraIssueKey,
          assertWaveCagesEditable: async (wid) => {
            const sb = await session.checkStageBWave(rt.db, wid, 'EDIT_ISSUES', 'REQUIRE_ALL');
            authzChecks.push(sb.check);
          },
          nowDbMs: nowDb,
        },
      );

      const { replayed, ...data } = res;
      return {
        data,
        replayed,
        waveId: res.waveId,
        ...(input.approvalId ? { approvalId: input.approvalId } : {}),
        ledgerRef: `wave:${res.waveId}`,
        permittedCages: [...editablePool.permittedCages].sort(compareAscii),
        deniedCages: editablePool.filteredCages,
        proof: {
          kind: 'DUAL_CERTIFICATE',
          digestSha256: res.certificate.certSha256,
          verifiableLocally: true,
          summary: `Wave ${res.waveId} committed to ACTIVE (${res.reserved} reserved, ${res.expedites} expedite) under verified dual certificate.`,
          details: {
            jiraIssueKey: res.jiraIssueKey,
            certSha256: res.certificate.certSha256,
            maxViolation: res.certificate.maxViolation,
            ...(input.approvalId ? { humanApprovalId: input.approvalId } : {}),
          },
        },
      };
    },
    deps,
  );
}

export async function reserveSpare(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool<
    z.infer<typeof ReserveSpareInputSchema>,
    RequestDispatchHoldResult | Record<string, unknown>
  >(
    'reserve-spare',
    'EDIT_ISSUES',
    ReserveSpareInputSchema,
    payload,
    async ({ input, stageA, session, authzChecks, deps: rt }) => {
      const nowDb = await rt.db.nowDbMs();

      // Check ACTIVE wave FIRST so PLANNED/CLOSED waves still report `E_WAVE_NOT_ACTIVE` cleanly
      const wave = await getWaveById(rt.db, input.waveId);
      if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${input.waveId} not found`);
      if (wave.status !== 'ACTIVE') {
        throw new HotswapError(
          'E_WAVE_NOT_ACTIVE',
          `reserve-spare only permitted on ACTIVE waves (wave ${input.waveId} is ${wave.status})`,
          { status: wave.status },
        );
      }

      // I-MCP-1 Two-Person Human Approval Rule on external MCP/Rovo `reserve-spare`
      if (isExternalAgentSource(rt.source)) {
        if (!input.approvalId) {
          const holdRes = await requestDispatchHold(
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
              slotPath: input.slotPath,
              planDigest: input.planDigest,
              actorAaid: stageA.accountId,
              source: rt.source,
              assertWaveCagesEditable: async (wid) => {
                const sb = await session.checkStageBWave(rt.db, wid, 'EDIT_ISSUES', 'REQUIRE_ALL');
                authzChecks.push(sb.check);
              },
              nowDbMs: nowDb,
            },
          );
          return {
            data: holdRes,
            replayed: holdRes.replayed,
            verdictOverride: 'HOLD_CREATED',
            waveId: holdRes.waveId,
            approvalId: holdRes.approvalId,
            ledgerRef: `approval:${holdRes.approvalId}`,
            proof: {
              kind: 'RECEIPT_CHAIN',
              digestSha256: sha256Hex(canonicalizeJson(holdRes)),
              verifiableLocally: true,
              summary:
                'I-MCP-1 Two-Person Rule enforced: external agent reserve-spare converted to soft HOLD pending human approval.',
            },
          };
        }

        await assertValidHumanApproval(rt.db, rt.kvs, {
          approvalId: input.approvalId,
          waveId: input.waveId,
          planDigest: input.planDigest,
          slotPath: input.slotPath,
          nowDb,
        });
      }

      // P-IDEMP protection against accidental double-fire within 60 s (`02` §3.4)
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
        return {
          data: JSON.parse(cached) as Record<string, unknown>,
          replayed: true,
          waveId: input.waveId,
          proof: {
            kind: 'RECEIPT_CHAIN',
            digestSha256: sha256Hex(cached),
            verifiableLocally: true,
            summary: 'Idempotent replay of certified retry spare reservation.',
          },
        };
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
          channel: rt.source === 'CONSOLE' || rt.source === 'UI' ? 'UI' : 'MCP',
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

      return {
        data: res,
        waveId: input.waveId,
        ledgerRef: res.custody ? `${res.custody.cageId}:${res.custody.seq}` : `wave:${input.waveId}`,
        proof: {
          kind: 'RECEIPT_CHAIN',
          digestSha256: sha256Hex(canonicalizeJson(res)),
          verifiableLocally: true,
          summary: `Certified retry reservation ${res.outcome} committed for ${res.slotPath} (attempt ${res.attempt}).`,
        },
      };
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
      const browsedCages: string[] = [];
      const data = await queryWhereIsSerial(rt.db, {
        serial: input.serial,
        assertCageBrowsable: async (cageId) => {
          const sb = await session.checkStageBCages(rt.db, [cageId], 'BROWSE_PROJECTS', 'REQUIRE_ALL');
          authzChecks.push(sb.check);
          browsedCages.push(cageId);
        },
      });
      return {
        data,
        permittedCages: browsedCages,
        ledgerRef: browsedCages[0] ? `${browsedCages[0]}:${data.chain.headSeq}` : null,
        proof: {
          kind: 'MERKLE_INCLUSION',
          digestSha256: sha256Hex(canonicalizeJson(data.chain)),
          verifiableLocally: true,
          summary: `Custody chain verified (${data.chain.verifiedLegs} legs, headSeq=${data.chain.headSeq}, signature=${data.chain.signature}). Call prove-serial("${input.serial}") for full Merkle sibling paths.`,
          steps: [
            `Call prove-serial(serial="${input.serial}") to obtain O(log N) Merkle inclusion proofs`,
            'Verify Ed25519 signature on EPOCH seal or signed cage head using SPKI public key',
          ],
          details: {
            headSeq: data.chain.headSeq,
            signature: data.chain.signature,
            keyId: data.chain.keyId,
          },
        },
      };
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
      const data = {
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
      };
      return {
        data,
        proof: {
          kind: 'POSTERIOR_PARAMS',
          digestSha256: sha256Hex(canonicalizeJson(data)),
          verifiableLocally: true,
          summary: `Beta-Binomial posterior parameters returned (prior alpha0=${LOT_ALPHA_0}, beta0=${LOT_BETA_0}, theta=${LOT_THETA}, nMin=${LOT_N_MIN}); caller can recompute 95% CrI Beta(alpha0+k, beta0+n-k) locally.`,
          details: {
            alpha0: LOT_ALPHA_0,
            beta0: LOT_BETA_0,
            theta: LOT_THETA,
            nMin: LOT_N_MIN,
            lotCount: data.lots.length,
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
      return {
        data,
        waveId: input.waveId,
        ledgerRef: `cert:${data.certSha256.slice(0, 16)}`,
        permittedCages: [...sb.permittedCages].sort(compareAscii),
        proof: {
          kind: 'DUAL_CERTIFICATE',
          digestSha256: data.certSha256,
          verifiableLocally: true,
          summary: `Independent L1=${data.l1} L2=${data.l2} L3=${data.l3} certificate verification (${data.verified ? 'VERIFIED' : 'FAILED'}, maxViolation=${data.maxViolation}).`,
          details: {
            l1: data.l1,
            l2: data.l2,
            l3: data.l3,
            maxViolation: data.maxViolation,
            residualArcsChecked: data.residualArcsChecked,
          },
        },
      };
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

      const data = {
        ...exported,
        ...(sb.filteredCages.length > 0 ? { details: { filteredCages: sb.filteredCages } } : {}),
      };

      return {
        data,
        permittedCages: [...sb.permittedCages].sort(compareAscii),
        deniedCages: sb.filteredCages,
        proof: {
          kind: 'RECEIPT_CHAIN',
          digestSha256: exported.bundleSig.canonicalSha256,
          verifiableLocally: true,
          summary: `Signed zero-egress NetBox PATCH bundle (${exported.deltas.length} delta(s), bundleSha256=${exported.bundleSig.canonicalSha256.slice(0, 12)}).`,
          details: {
            bundleSha256: exported.bundleSig.canonicalSha256,
            keyId: exported.bundleSig.keyId,
            signed: Boolean(exported.bundleSig.sigB64),
          },
        },
      };
    },
    deps,
  );
}

// ============================================================================
// X8 New Frontier MCP Tools (8 Tools: 10..17)
// ============================================================================

/**
 * `explain-plan`: Uses LP dual potentials + discrete +1-spare re-solves (`extractProcurementAdvice`)
 * to turn linear programming duality into concrete procurement advice per `(cage, sku)`.
 */
export async function explainPlan(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'explain-plan',
    'BROWSE_PROJECTS',
    ExplainPlanInputSchema,
    payload,
    async ({ input, session, authzChecks, deps: rt }) => {
      const wave = await getWaveById(rt.db, input.waveId);
      if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${input.waveId} not found`);
      const waveSb = await session.checkStageBWave(rt.db, input.waveId, 'BROWSE_PROJECTS', 'REQUIRE_ALL');
      authzChecks.push(waveSb.check);

      const allCages = await listAllCageIds(rt);
      const poolSb = await session.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');
      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      const nowDb = await rt.db.nowDbMs();

      const ctx = await loadPlanningContextFromDb(rt.db, {
        permittedCages: poolSb.permittedCages,
        nowDbMs: nowDb,
        idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
      });

      const assignSlots = await rt.db.queryLimited<{ slot_path: string }>(
        'SELECT DISTINCT slot_path FROM swap_assignment WHERE wave_id = ? AND attempt = 0 ORDER BY slot_path ASC LIMIT ?',
        [input.waveId],
        256,
      );
      const slotRows: TopoSlotRow[] = [];
      for (const a of assignSlots) {
        const s = await getSlotByPath(rt.db, String(a.slot_path));
        if (s && poolSb.permittedCages.has(String(s.home_cage_id))) slotRows.push(s);
      }

      const faults = await buildSolverFaultsForSlots(rt.db, ctx, slotRows, wave.spare_cap_mode, nowDb);
      const solverInput = buildSolverInputFromContext(ctx, { mode: wave.spare_cap_mode, faults });

      const advice = extractProcurementAdvice(solverInput, undefined, {
        recomputePoolScarcity: (cageId, sku, newOnHand) => {
          const skuProf = ctx.skuMap.get(sku);
          const curve = computeScarcityCurve({
            cageId,
            sku,
            onHand: newOnHand,
            maxUnits: newOnHand,
            installedCount: ctx.installedByCageSku.get(`${cageId}|${sku}`) ?? 0,
            leadTimeDays: Number(skuProf?.lead_time_days ?? 14),
            expediteCents: Number(skuProf?.expedite_cents ?? 500_000),
            trailingFailures90d: ctx.failures90dBySku.get(sku) ?? 0,
            trailingGpuDays90d: Math.max(1, (ctx.installedBySku.get(sku) ?? 1) * 90),
            lambdaPriorFail: Number(skuProf?.lambda_prior_fail ?? 1),
            lambdaPriorGpuDays: Number(skuProf?.lambda_prior_gpu_days ?? 4000),
          });
          return curve.piCents;
        },
      });

      const topN = input.topN ?? 10;
      const topAdvice = advice.slice(0, topN);
      const data = {
        waveId: input.waveId,
        planDigest: String(wave.plan_digest),
        certSha256: String(wave.cert_sha256),
        mode: wave.spare_cap_mode,
        baselineNote: 'Greedy baseline = first-come-first-served + nearest compatible spare',
        objectiveSavingsCents: Math.round((Number(wave.greedy_obj60) - Number(wave.optimal_obj60)) / 60),
        cashDeltaCents: Math.round((Number(wave.optimal_cash60) - Number(wave.greedy_cash60)) / 60),
        procurementAdvice: topAdvice,
      };

      return {
        data,
        waveId: input.waveId,
        permittedCages: [...poolSb.permittedCages].sort(compareAscii),
        deniedCages: poolSb.filteredCages,
        proof: {
          kind: 'DUAL_CERTIFICATE',
          digestSha256: String(wave.cert_sha256),
          verifiableLocally: true,
          summary: `LP dual shadow & exact +1-spare marginal procurement values derived for ${topAdvice.length} active pool(s).`,
          details: {
            waveId: input.waveId,
            topRecommendation: topAdvice[0]?.recommendation ?? 'All active pools have zero marginal deficit.',
          },
        },
      };
    },
    deps,
  );
}

/**
 * `pareto-frontier`: Computes the complete certified lower-convex `(cash60, scar60)` Pareto frontier
 * via NISE with exact integer weights & BigInt dual certificates (`X5` + `X8`).
 */
export async function paretoFrontier(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'pareto-frontier',
    'BROWSE_PROJECTS',
    ParetoFrontierInputSchema,
    payload,
    async ({ input, session, authzChecks, deps: rt }) => {
      const allCages = await listAllCageIds(rt);
      const sb = await session.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');
      if (allCages.length > 0) authzChecks.push(sb.check);

      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      const nowDb = await rt.db.nowDbMs();
      const mode = input.spareCapMode ?? 'HARD_STALL';

      const faulted = (await listUnclaimedFaultedSlots(rt.db, input.scopePath, MAX_SYNC_SOLVE_FAULTS + 1)).filter((s) =>
        sb.permittedCages.has(String(s.home_cage_id)),
      );
      if (faulted.length > MAX_SYNC_SOLVE_FAULTS) {
        throw new HotswapError('E_INPUT_TOO_LARGE', `Scope has > ${MAX_SYNC_SOLVE_FAULTS} faulted slots`);
      }

      const ctx = await loadPlanningContextFromDb(rt.db, {
        permittedCages: sb.permittedCages,
        nowDbMs: nowDb,
        idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
      });
      const faults = await buildSolverFaultsForSlots(rt.db, ctx, faulted, mode, nowDb);
      const solverInput = buildSolverInputFromContext(ctx, { mode, faults });
      const frontier = computeCertifiedParetoFrontier(solverInput, {
        maxPoints: input.maxPoints ?? 12,
      });

      const data = {
        mode,
        faultCount: faults.length,
        solvesExecuted: frontier.solvesExecuted,
        allCertificatesVerified: frontier.allCertificatesVerified,
        completenessCaveat: frontier.completenessCaveat,
        points: frontier.points.map((p) => ({
          index: p.index,
          label: p.label,
          alpha: p.alpha,
          beta: p.beta,
          cash60: p.cash60,
          scar60: p.scar60,
          cashCents: p.cashCents,
          scarCents: p.scarCents,
          expediteCount: p.expediteCount,
          planDigest: p.planDigest,
          certSha256: p.verification.certSha256,
          verified: p.verification.verified,
          maxViolation: p.verification.maxViolation,
          residualArcsChecked: p.verification.residualArcsChecked,
        })),
        segments: frontier.segments.map((s) => ({
          fromPointIndex: s.fromPointIndex,
          toPointIndex: s.toPointIndex,
          alpha: s.alpha,
          beta: s.beta,
          exactNormal: s.exactNormal,
          certSha256: s.certSha256,
          verified: s.verified,
          maxViolation: s.maxViolation,
          residualArcsChecked: s.residualArcsChecked,
        })),
        ...(sb.filteredCages.length > 0 ? { details: { filteredCages: sb.filteredCages } } : {}),
      };

      const frontierDigest = sha256Hex(
        canonicalizeJson(data.points.map((p) => p.certSha256).concat(data.segments.map((s) => s.certSha256))),
      );

      return {
        data,
        permittedCages: [...sb.permittedCages].sort(compareAscii),
        deniedCages: sb.filteredCages,
        proof: {
          kind: 'PARETO_FRONTIER',
          digestSha256: frontierDigest,
          verifiableLocally: true,
          summary: `${data.points.length} Pareto corner points and ${data.segments.length} convex hull segments certified (allVerified=${frontier.allCertificatesVerified}).`,
          details: {
            pointCount: data.points.length,
            segmentCount: data.segments.length,
            allCertificatesVerified: frontier.allCertificatesVerified,
          },
        },
      };
    },
    deps,
  );
}

/**
 * `simulate-counterfactual`: Deterministic Negative-Binomial + Common Random Numbers 30-day
 * Counterfactual Oracle (`X5` + `X8`, strictly labeled `isEstimate: true` per `I-FRONT-2`).
 */
export async function simulateCounterfactual(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'simulate-counterfactual',
    'BROWSE_PROJECTS',
    SimulateCounterfactualInputSchema,
    payload,
    async ({ input, session, authzChecks, deps: rt }) => {
      const allCages = await listAllCageIds(rt);
      const sb = await session.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');
      if (allCages.length > 0) authzChecks.push(sb.check);

      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      const nowDb = await rt.db.nowDbMs();

      let mode = input.spareCapMode ?? 'HARD_STALL';
      let slotRows: TopoSlotRow[];
      if (input.waveId) {
        const wave = await getWaveById(rt.db, input.waveId);
        if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${input.waveId} not found`);
        const wSb = await session.checkStageBWave(rt.db, input.waveId, 'BROWSE_PROJECTS', 'REQUIRE_ALL');
        authzChecks.push(wSb.check);
        mode = wave.spare_cap_mode;
        const assignSlots = await rt.db.queryLimited<{ slot_path: string }>(
          'SELECT DISTINCT slot_path FROM swap_assignment WHERE wave_id = ? AND attempt = 0 ORDER BY slot_path ASC LIMIT ?',
          [input.waveId],
          256,
        );
        slotRows = [];
        for (const a of assignSlots) {
          const s = await getSlotByPath(rt.db, String(a.slot_path));
          if (s && sb.permittedCages.has(String(s.home_cage_id))) slotRows.push(s);
        }
      } else {
        slotRows = (await listUnclaimedFaultedSlots(rt.db, input.scopePath, MAX_SYNC_SOLVE_FAULTS)).filter((s) =>
          sb.permittedCages.has(String(s.home_cage_id)),
        );
      }

      const ctx = await loadPlanningContextFromDb(rt.db, {
        permittedCages: sb.permittedCages,
        nowDbMs: nowDb,
        idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
      });
      const faults = await buildSolverFaultsForSlots(rt.db, ctx, slotRows, mode, nowDb);
      const solverInput = buildSolverInputFromContext(ctx, { mode, faults });
      const solved = solveWavePlan(solverInput);

      // Compute post-Optimal and post-Greedy on-hand spares per (cage, sku)
      const onHandBase = new Map<string, number>();
      for (const u of solverInput.units) {
        if (u.lotQuarantined || u.ntfCount >= 2) continue;
        const k = `${u.cageId}|${u.sku}`;
        onHandBase.set(k, (onHandBase.get(k) ?? 0) + 1);
      }
      const faultSkuBySlot = new Map(faults.map((f) => [f.slotPath, f.requiredSku]));
      const optUsed = new Map<string, number>();
      for (const a of solved.assignments) {
        if (a.kind === 'SPARE' && a.sourceCage) {
          const sku = faultSkuBySlot.get(a.slotPath);
          if (sku) optUsed.set(`${a.sourceCage}|${sku}`, (optUsed.get(`${a.sourceCage}|${sku}`) ?? 0) + 1);
        }
      }
      const grdUsed = new Map<string, number>();
      for (const a of solved.greedy.assignments) {
        if (a.kind === 'SPARE' && a.sourceCage) {
          const sku = faultSkuBySlot.get(a.slotPath);
          if (sku) grdUsed.set(`${a.sourceCage}|${sku}`, (grdUsed.get(`${a.sourceCage}|${sku}`) ?? 0) + 1);
        }
      }

      const avgRateCentsHr =
        faults.length > 0
          ? Math.round(faults.reduce((acc, f) => acc + f.rateCentsHr, 0) / faults.length)
          : 10_000;
      const pools: CounterfactualPoolConfig[] = [];
      const centralOpt = new Map<string, number>();
      const centralGrd = new Map<string, number>();

      for (const c of ctx.cages) {
        const cageId = String(c.cage_id);
        for (const [sku, prof] of ctx.skuMap) {
          const k = `${cageId}|${sku}`;
          const installed = ctx.installedByCageSku.get(k) ?? 0;
          const baseStock = onHandBase.get(k) ?? 0;
          const postOpt = Math.max(0, baseStock - (optUsed.get(k) ?? 0));
          const postGrd = Math.max(0, baseStock - (grdUsed.get(k) ?? 0));
          if (installed === 0) {
            if (postOpt > 0) centralOpt.set(sku, (centralOpt.get(sku) ?? 0) + postOpt);
            if (postGrd > 0) centralGrd.set(sku, (centralGrd.get(sku) ?? 0) + postGrd);
            continue;
          }
          pools.push({
            cageId,
            sku,
            installedCount: installed,
            leadTimeDays: Number(prof.lead_time_days),
            expediteCents: Number(prof.expedite_cents),
            expediteEtaMin: Number(prof.expedite_eta_min),
            swapMin: 120,
            avgRateCentsHr,
            laborCents: Number(c.labor_cents),
            centralEtaExtraMin: 75,
            trailingFailures90d: ctx.failures90dBySku.get(sku) ?? 0,
            trailingGpuDays90d: Math.max(1, (ctx.installedBySku.get(sku) ?? installed) * 90),
            postOptimalOnHand: postOpt,
            postGreedyOnHand: postGrd,
            lambdaPriorFail: Number(prof.lambda_prior_fail),
            lambdaPriorGpuDays: Number(prof.lambda_prior_gpu_days),
          });
        }
      }

      const oracle = simulateCounterfactual30d({
        planDigest: solved.planDigest,
        optimalImmediateCashCents: Math.round(solved.optimalCash60 / 60),
        greedyImmediateCashCents: Math.round(solved.greedy.greedyCash60 / 60),
        pools,
        centralSparesBySkuOptimal: centralOpt,
        centralSparesBySkuGreedy: centralGrd,
        horizonDays: input.horizonDays ?? 30,
        trials: input.trials ?? 1000,
      });

      const data = {
        planDigest: solved.planDigest,
        mode,
        ...oracle,
      };

      return {
        data,
        ...(input.waveId ? { waveId: input.waveId } : {}),
        permittedCages: [...sb.permittedCages].sort(compareAscii),
        deniedCages: sb.filteredCages,
        proof: {
          kind: 'COUNTERFACTUAL_SEED',
          digestSha256: oracle.seedHex,
          verifiableLocally: true,
          summary: `Deterministic Negative-Binomial CRN estimate (isEstimate=true, ${oracle.trials} trials, ${oracle.horizonDays}d): ${oracle.plainHeadline}`,
          details: {
            isEstimate: true,
            seedHex: oracle.seedHex,
            trials: oracle.trials,
            horizonDays: oracle.horizonDays,
          },
        },
      };
    },
    deps,
  );
}

/**
 * `prove-serial`: Selective Disclosure via Merkle Inclusion Proof (`X8` + `X3`).
 */
export async function proveSerial(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'prove-serial',
    'BROWSE_PROJECTS',
    ProveSerialInputSchema,
    payload,
    async ({ input, session, authzChecks, deps: rt }) => {
      const browsed: string[] = [];
      const data = await proveSerialSelectiveDisclosure(rt.db, {
        serial: input.serial,
        cageId: input.cageId,
        sealId: input.sealId,
        assertCageBrowsable: async (cageId) => {
          const sb = await session.checkStageBCages(rt.db, [cageId], 'BROWSE_PROJECTS', 'REQUIRE_ALL');
          authzChecks.push(sb.check);
          browsed.push(cageId);
        },
      });

      return {
        data,
        permittedCages: browsed,
        ledgerRef: `${data.cageId}:merkle:${data.merkleRoot.slice(0, 12)}`,
        proof: {
          kind: 'MERKLE_INCLUSION',
          digestSha256: data.merkleRoot,
          verifiableLocally: true,
          summary: `Selective disclosure Merkle inclusion proof: ${data.disclosedLegCount}/${data.totalCageLegsInRange} legs disclosed (${data.omittedOtherSerialLegs} unrelated serial legs omitted), anchor=${data.anchorKind} (${data.anchorSignatureStatus}).`,
          steps: [
            'Hash each disclosed leg entryHash with 0x00 leaf prefix',
            'Fold each step with 0x01 internal node prefix to reconstruct merkleRoot',
            'Verify Ed25519 signature over EPOCH seal or live head with publicKeySpkiB64Url',
          ],
          details: {
            merkleRoot: data.merkleRoot,
            anchorKind: data.anchorKind,
            anchorSignatureStatus: data.anchorSignatureStatus,
            allProofsVerified: data.allProofsVerified,
          },
        },
      };
    },
    deps,
  );
}

/**
 * `verify-receipt`: Independently verifies any prior `HOTSWAP-AGENT-RECEIPT-v1` entry in `agent_call_ledger`.
 */
export async function verifyReceipt(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'verify-receipt',
    'BROWSE_PROJECTS',
    VerifyReceiptInputSchema,
    payload,
    async ({ input, deps: rt }) => {
      const receipt = await getAgentCallReceipt(rt.db, input.receiptId);
      if (!receipt) {
        throw new HotswapError('E_NOT_FOUND', `Agent receipt ${input.receiptId} not found`);
      }

      const signingKeys = await listSigningKeys(rt.db, 'CUSTODY');
      const pubKeyMap = new Map(signingKeys.map((k) => [String(k.key_id), String(k.public_key_b64)]));
      const check = verifySingleAgentReceipt({
        receipt,
        publicKeysById: pubKeyMap,
        verifyPort: { ed25519Verify: verifyEd25519 },
      });

      // Verify chain link against immediate predecessor seq - 1 if present
      let chainLinkValid = true;
      if (receipt.seq > 1) {
        const prevRows = await rt.db.query<{ receipt_hash: string }>(
          'SELECT receipt_hash FROM agent_call_ledger WHERE seq = ? LIMIT 1',
          [receipt.seq - 1],
        );
        if (prevRows[0] && String(prevRows[0].receipt_hash) !== receipt.prevReceiptHash) {
          chainLinkValid = false;
        }
      }

      const publicKeySpkiB64Url = receipt.sigKeyId ? (pubKeyMap.get(receipt.sigKeyId) ?? null) : null;
      const data = {
        valid: check.valid && chainLinkValid,
        hashValid: check.hashValid,
        signatureStatus: check.signatureStatus,
        chainLinkValid,
        ...(check.reason ? { reason: check.reason } : {}),
        publicKeySpkiB64Url,
        receipt,
      };

      return {
        data,
        ledgerRef: `receipt:${receipt.receiptId}`,
        proof: {
          kind: 'RECEIPT_CHAIN',
          digestSha256: receipt.receiptHash,
          verifiableLocally: true,
          summary: `Agent receipt ${receipt.receiptId} verification: valid=${data.valid}, signature=${check.signatureStatus}, chainLink=${chainLinkValid}.`,
          details: {
            receiptId: receipt.receiptId,
            seq: receipt.seq,
            signatureStatus: check.signatureStatus,
            chainLinkValid,
          },
        },
      };
    },
    deps,
  );
}

/**
 * `thermal-whatif`: Closed-form RC thermal physics CDU pump failure simulator (`X2` + `X8`, `I-TWIN-1` advisory-only).
 */
export async function thermalWhatIf(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'thermal-whatif',
    'BROWSE_PROJECTS',
    ThermalWhatIfInputSchema,
    payload,
    async ({ input, session, authzChecks, deps: rt }) => {
      const allCages = await listAllCageIds(rt);
      const sb = await session.checkStageBCages(rt.db, allCages, 'BROWSE_PROJECTS', 'FILTER');
      if (allCages.length > 0) authzChecks.push(sb.check);

      const cfg = await getAppConfigV1(rt.kvs).catch(() => null);
      const nowDb = await rt.db.nowDbMs();

      const slotRows = await rt.db.queryLimited<{
        slot_path: string;
        row_code: string;
        cooling_class: 'AIR' | 'LIQUID_CDU';
        home_cage_id: string;
      }>(
        'SELECT slot_path, row_code, cooling_class, home_cage_id FROM topo_slot ORDER BY slot_path ASC LIMIT ?',
        [],
        4096,
      );
      const visibleSlots = slotRows.filter((s) => sb.permittedCages.has(String(s.home_cage_id)));

      // Determine target row(s): explicit rowCode, else infer row from cduId (e.g. CDU-4 -> C4), else all liquid rows
      let targetRows: string[];
      if (input.rowCode) {
        targetRows = [input.rowCode.toUpperCase()];
      } else if (input.cduId) {
        const m = /(\d+)$/.exec(input.cduId);
        targetRows = m ? [`C${m[1]}`] : [...new Set(visibleSlots.filter((s) => s.cooling_class === 'LIQUID_CDU').map((s) => String(s.row_code)))];
      } else {
        const liquidRows = [...new Set(visibleSlots.filter((s) => s.cooling_class === 'LIQUID_CDU').map((s) => String(s.row_code)))];
        targetRows = liquidRows.length > 0 ? liquidRows : [...new Set(visibleSlots.map((s) => String(s.row_code)))];
      }

      const ctx = await loadPlanningContextFromDb(rt.db, {
        permittedCages: sb.permittedCages,
        nowDbMs: nowDb,
        idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
      });

      const simSlots: CduSimSlotInput[] = visibleSlots.map((s) => {
        const prof = THERMAL_PROFILES[s.cooling_class];
        const supplyC = input.ambientC ?? prof.nominalSupplyTempC;
        const nominalPower = s.cooling_class === 'LIQUID_CDU' ? 1_000 : 700;
        return {
          slotPath: String(s.slot_path),
          rowCode: String(s.row_code),
          coolingClass: s.cooling_class,
          currentTempC: supplyC + nominalPower * prof.nominalRthKW,
          powerWatts: nominalPower,
          supplyTempC: supplyC,
        };
      });

      const sim = simulateCduFailure({
        scenarioLabel: input.cduId ? `CDU pump failure (${input.cduId})` : `Cooling loop fault (${targetRows.join(', ')})`,
        targetRows,
        residualFlowFraction: 0.15,
        horizonSec: input.horizonSec ?? 600,
        slots: simSlots,
        impactWorld: ctx.impactWorld,
        spareCapMode: 'HARD_STALL',
      });

      const { outcomesBySlot: _omitMap, ...serializable } = sim;
      const data = {
        advisoryOnly: true as const,
        ...serializable,
        ...(sb.filteredCages.length > 0 ? { details: { filteredCages: sb.filteredCages } } : {}),
      };

      return {
        data,
        permittedCages: [...sb.permittedCages].sort(compareAscii),
        deniedCages: sb.filteredCages,
        proof: {
          kind: 'THERMAL_PHYSICS',
          digestSha256: sha256Hex(canonicalizeJson(data)),
          verifiableLocally: true,
          summary: `Closed-form RC thermal simulation (advisoryOnly=true): ${sim.throttlingSlotsCount}/${sim.affectedSlotsCount} GPUs throttle, earliest=${sim.earliestThrottleSec ?? 'none'}s, ${sim.capacityAtRiskHeadline}.`,
          details: {
            advisoryOnly: true,
            equation: 'T(t) = T_ss + (T0 - T_ss) * exp(-t / (R_eff * C))',
            residualFlowFraction: sim.residualFlowFraction,
          },
        },
      };
    },
    deps,
  );
}

/**
 * `get-runbook`: Deterministic read-only `hotswap://` URI runbook resource emulation (`X8`).
 */
export async function getRunbook(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'get-runbook',
    'BROWSE_PROJECTS',
    GetRunbookInputSchema,
    payload,
    async ({ input }) => {
      const doc = getBuiltInRunbook(input.uri);
      if (!doc) {
        throw new HotswapError('E_NOT_FOUND', `Runbook URI '${input.uri}' not found`, {
          availableUris: BUILTIN_RUNBOOK_URIS,
        });
      }
      return {
        data: doc,
        proof: {
          kind: 'RUNBOOK_DIGEST',
          digestSha256: doc.sha256,
          verifiableLocally: true,
          summary: `Deterministic runbook '${doc.uri}' (SHA-256 ${doc.sha256.slice(0, 12)}).`,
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
  'request-dispatch': requestDispatch,
  'explain-plan': explainPlan,
  'pareto-frontier': paretoFrontier,
  'simulate-counterfactual': simulateCounterfactual,
  'prove-serial': proveSerial,
  'verify-receipt': verifyReceipt,
  'thermal-whatif': thermalWhatIf,
  'get-runbook': getRunbook,
};
