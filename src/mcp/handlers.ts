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
  type McpEnvelope,
  type McpToolName,
} from '../contracts/index';
import { runStageAAuthz, type RequiredStageAPermission, type StageAAuthzContext } from './authz';
import { composeMcpDeps, type McpRuntimeDeps } from './compose';

/**
 * All 9 `rovo:mcp` / `rovo:agent` action handlers (`04` §5.1–§5.2).
 * Every handler executes strictly: Stage-A `asUser()` authz -> Zod validation -> service -> canonical envelope.
 * WP-01 ships full Stage-A authz + contract validation + Spike-0 verified envelopes; WP-07/WP-08 wires full DB services.
 */
async function executeMcpTool<TInput, TData>(
  tool: McpToolName,
  requiredPerm: RequiredStageAPermission,
  schema: z.ZodType<TInput>,
  rawInput: unknown,
  runner: (input: TInput, authz: StageAAuthzContext, deps: McpRuntimeDeps) => Promise<TData>,
  depsOverride?: Partial<McpRuntimeDeps>,
): Promise<McpEnvelope<TData>> {
  const deps = composeMcpDeps(depsOverride);
  const requestId = deps.newRequestId();
  const tStart = deps.nowMs();

  try {
    // 1. Stage-A authz BEFORE any SQL access (INV-02)
    const tAuth0 = deps.nowMs();
    const authz = await runStageAAuthz(deps.jira, requiredPerm);
    const authzMs = Math.max(0, deps.nowMs() - tAuth0);

    // 2. Strict Zod input validation
    const parsed = schema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new HotswapError('E_VALIDATION', `Invalid input for ${tool}`, {
        issues: parsed.error.issues,
      });
    }

    // 3. Core / App service execution (WP-07/WP-08 wires domain engines + Stage-B)
    const tCore0 = deps.nowMs();
    const data = await runner(parsed.data, authz, deps);
    const coreMs = Math.max(0, deps.nowMs() - tCore0);

    return {
      ok: true,
      tool,
      contractVersion: '1.0',
      requestId,
      data,
      authz: { accountId: authz.accountId, checks: authz.checks },
      timingsMs: {
        authz: authzMs,
        sql: 0,
        core: coreMs,
        total: Math.max(0, deps.nowMs() - tStart),
      },
    };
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
    async (input) => ({
      skeletonStage: 'WP-01',
      acceptedInput: { slotPath: input.slotPath ?? null, xidCode: input.xidCode ?? null, signalCode: input.signalCode ?? null },
      signals: [],
      persisted: [],
      transitions: [],
      headlines: [],
    }),
    deps,
  );
}

export async function parseNvidiaLog(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'parse-nvidia-log',
    'BROWSE_PROJECTS',
    ParseNvidiaLogInputSchema,
    payload,
    async (input) => ({
      skeletonStage: 'WP-01',
      byteLength: Buffer.byteLength(input.rawLog, 'utf8'),
      signals: [],
      unparsedLines: [],
      warnings: [],
      taxonomyVersion: 'XID_TAXONOMY_V1' as const,
    }),
    deps,
  );
}

export async function planWave(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'plan-wave',
    'BROWSE_PROJECTS',
    PlanWaveInputSchema,
    payload,
    async (input) => ({
      skeletonStage: 'WP-01',
      mode: input.spareCapMode ?? 'HARD_STALL',
      retryMode: Boolean(input.waveId && input.slotPath),
      scopePath: input.scopePath ?? null,
    }),
    deps,
  );
}

export async function commitWave(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'commit-wave',
    'EDIT_ISSUES',
    CommitWaveInputSchema,
    payload,
    async (input) => ({
      skeletonStage: 'WP-01',
      waveId: input.waveId,
      planDigest: input.planDigest,
    }),
    deps,
  );
}

export async function reserveSpare(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'reserve-spare',
    'EDIT_ISSUES',
    ReserveSpareInputSchema,
    payload,
    async (input) => ({
      skeletonStage: 'WP-01',
      waveId: input.waveId,
      slotPath: input.slotPath,
    }),
    deps,
  );
}

export async function whereIsSerial(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'where-is-serial',
    'BROWSE_PROJECTS',
    WhereIsSerialInputSchema,
    payload,
    async (input) => ({
      skeletonStage: 'WP-01',
      serial: input.serial,
      legs: [],
    }),
    deps,
  );
}

export async function lotHealth(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'lot-health',
    'BROWSE_PROJECTS',
    LotHealthInputSchema,
    payload,
    async (input) => ({
      skeletonStage: 'WP-01',
      filter: { skuClass: input.skuClass ?? null, lotId: input.lotId ?? null },
      lots: [],
      rule: { alpha0: 0.5, beta0: 66.0, theta: 0.05, nMin: 5 },
    }),
    deps,
  );
}

export async function verifyCertificate(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'verify-certificate',
    'BROWSE_PROJECTS',
    VerifyCertificateInputSchema,
    payload,
    async (input) => ({
      skeletonStage: 'WP-01',
      waveId: input.waveId,
    }),
    deps,
  );
}

export async function netboxChangeset(payload: unknown, deps?: Partial<McpRuntimeDeps>) {
  return executeMcpTool(
    'netbox-changeset',
    'BROWSE_PROJECTS',
    NetboxChangesetInputSchema,
    payload,
    async (input) => ({
      skeletonStage: 'WP-01',
      cageId: input.cageId ?? null,
      sinceSeq: input.sinceSeq,
      deltas: [],
      perCageHead: [],
    }),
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
