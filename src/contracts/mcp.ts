import { z } from 'zod';
import { AppErrorPayloadSchema } from './errors';
import {
  AccountIdSchema,
  Base64UrlSchema,
  CageIdSchema,
  ClientRequestIdSchema,
  EpochMsSchema,
  ScopePathSchema,
  SerialSchema,
  Sha256HexSchema,
  SlotPathSchema,
  UlidSchema,
} from './ids';
import { AgentCallVerdictSchema, SpareCapModeSchema } from './enums';

export const MCP_TOOL_NAMES = [
  'report-fault',
  'parse-nvidia-log',
  'plan-wave',
  'commit-wave',
  'reserve-spare',
  'where-is-serial',
  'lot-health',
  'verify-certificate',
  'netbox-changeset',
  // X8 Proof-Carrying MCP + Frontier Decision Tools (17 total, <= 50 rovo:mcp cap)
  'request-dispatch',
  'explain-plan',
  'pareto-frontier',
  'simulate-counterfactual',
  'prove-serial',
  'verify-receipt',
  'thermal-whatif',
  'get-runbook',
] as const;
export const McpToolNameSchema = z.enum(MCP_TOOL_NAMES);
export type McpToolName = z.infer<typeof McpToolNameSchema>;

/** Cage Captain `rovo:agent` attached actions (<= 5 per Atlassian guidance, H6). */
export const CAPTAIN_AGENT_ACTIONS = [
  'parse-nvidia-log',
  'plan-wave',
  'commit-wave',
  'where-is-serial',
  'lot-health',
] as const;

export const AuthzCheckRecordSchema = z.object({
  project: z.string().min(1).max(32),
  permission: z.string().min(1).max(64),
  ok: z.boolean(),
  ms: z.number().int().min(0),
});
export type AuthzCheckRecord = z.infer<typeof AuthzCheckRecordSchema>;

export const McpTimingsSchema = z.object({
  authz: z.number().int().min(0),
  sql: z.number().int().min(0),
  core: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type McpTimings = z.infer<typeof McpTimingsSchema>;

export const McpProofKindSchema = z.enum([
  'DUAL_CERTIFICATE',
  'MERKLE_INCLUSION',
  'POSTERIOR_PARAMS',
  'PARETO_FRONTIER',
  'COUNTERFACTUAL_SEED',
  'THERMAL_PHYSICS',
  'RUNBOOK_DIGEST',
  'RECEIPT_CHAIN',
  'NONE',
]);
export type McpProofKind = z.infer<typeof McpProofKindSchema>;

export const McpProofBlockSchema = z.object({
  kind: McpProofKindSchema,
  digestSha256: Sha256HexSchema,
  verifiableLocally: z.boolean(),
  summary: z.string().min(1).max(400),
  steps: z.array(z.string().min(1).max(200)).max(8).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type McpProofBlock = z.infer<typeof McpProofBlockSchema>;

export const McpReceiptBlockSchema = z.object({
  receiptId: UlidSchema,
  seq: z.number().int().min(1),
  domain: z.literal('HOTSWAP-AGENT-RECEIPT-v1'),
  inputDigest: Sha256HexSchema,
  outputDigest: Sha256HexSchema,
  prevReceiptHash: Sha256HexSchema,
  receiptHash: Sha256HexSchema,
  sigB64: Base64UrlSchema.nullable(),
  sigKeyId: z.string().min(1).max(64).nullable(),
  verdict: AgentCallVerdictSchema,
  createdAt: EpochMsSchema,
});
export type McpReceiptBlock = z.infer<typeof McpReceiptBlockSchema>;

export function makeMcpSuccessEnvelopeSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    tool: McpToolNameSchema,
    contractVersion: z.literal('1.0'),
    requestId: UlidSchema,
    replayed: z.boolean().optional(),
    data: dataSchema,
    proof: McpProofBlockSchema.optional(),
    receipt: McpReceiptBlockSchema.optional(),
    authz: z.object({
      accountId: AccountIdSchema,
      checks: z.array(AuthzCheckRecordSchema),
    }),
    timingsMs: McpTimingsSchema,
  });
}

export const McpFailureEnvelopeSchema = z.object({
  ok: z.literal(false),
  tool: McpToolNameSchema,
  contractVersion: z.literal('1.0'),
  requestId: UlidSchema,
  receipt: McpReceiptBlockSchema.optional(),
  error: AppErrorPayloadSchema,
});
export type McpFailureEnvelope = z.infer<typeof McpFailureEnvelopeSchema>;

export type McpEnvelope<T> =
  | {
      ok: true;
      tool: McpToolName;
      contractVersion: '1.0';
      requestId: string;
      replayed?: boolean;
      data: T;
      proof?: McpProofBlock;
      receipt?: McpReceiptBlock;
      authz: { accountId: string; checks: AuthzCheckRecord[] };
      timingsMs: McpTimings;
    }
  | McpFailureEnvelope;

// --- Per-tool input schemas (`01` §2.6 manifest + `04` §5.2 + `X8`) ---

export const ReportFaultInputSchema = z
  .object({
    slotPath: SlotPathSchema.optional(),
    xidCode: z.number().int().min(0).max(999).optional(),
    signalCode: z.string().min(1).max(32).optional(),
    gpuUuid: z.string().min(1).max(64).optional(),
    serial: SerialSchema.optional(),
    observedAt: z.union([z.number().int().min(0), z.string().min(1).max(64)]),
    rawLog: z.string().max(262_144).optional(),
    idempotencyKey: ClientRequestIdSchema.optional(),
  })
  .refine((v) => Boolean(v.rawLog) || Boolean(v.xidCode !== undefined || v.signalCode), {
    message: 'Either rawLog or structured xidCode/signalCode is required',
  });
export type ReportFaultInput = z.infer<typeof ReportFaultInputSchema>;

export const ParseNvidiaLogInputSchema = z.object({
  rawLog: z.string().min(1).max(262_144),
});
export type ParseNvidiaLogInput = z.infer<typeof ParseNvidiaLogInputSchema>;

export const PlanWaveInputSchema = z
  .object({
    scopePath: ScopePathSchema.optional(),
    spareCapMode: SpareCapModeSchema.optional(),
    waveId: UlidSchema.optional(),
    slotPath: SlotPathSchema.optional(),
  })
  .refine((v) => (v.waveId === undefined) === (v.slotPath === undefined), {
    message: 'waveId and slotPath must both be provided together for certified retry planning',
  });
export type PlanWaveInput = z.infer<typeof PlanWaveInputSchema>;

export const CommitWaveInputSchema = z.object({
  waveId: UlidSchema,
  planDigest: Sha256HexSchema,
  idempotencyKey: ClientRequestIdSchema.optional(),
  approvalId: UlidSchema.optional(),
});
export type CommitWaveInput = z.infer<typeof CommitWaveInputSchema>;

export const ReserveSpareInputSchema = z.object({
  waveId: UlidSchema,
  slotPath: SlotPathSchema,
  planDigest: Sha256HexSchema,
  approvalId: UlidSchema.optional(),
});
export type ReserveSpareInput = z.infer<typeof ReserveSpareInputSchema>;

export const WhereIsSerialInputSchema = z.object({
  serial: SerialSchema,
});
export type WhereIsSerialInput = z.infer<typeof WhereIsSerialInputSchema>;

export const LotHealthInputSchema = z.object({
  skuClass: z.string().min(1).max(64).optional(),
  lotId: z.string().min(1).max(48).optional(),
});
export type LotHealthInput = z.infer<typeof LotHealthInputSchema>;

export const VerifyCertificateInputSchema = z.object({
  waveId: UlidSchema,
});
export type VerifyCertificateInput = z.infer<typeof VerifyCertificateInputSchema>;

export const NetboxChangesetInputSchema = z.object({
  cageId: CageIdSchema.optional(),
  sinceSeq: z.number().int().min(0),
  cursor: z.string().min(1).max(256).optional(),
});
export type NetboxChangesetInput = z.infer<typeof NetboxChangesetInputSchema>;

// --- X8 New MCP Tool Input Schemas ---

export const RequestDispatchInputSchema = z.object({
  waveId: UlidSchema,
  planDigest: Sha256HexSchema,
  slotPath: SlotPathSchema.optional(),
  holdMinutes: z.number().int().min(5).max(1440).optional(),
  idempotencyKey: ClientRequestIdSchema.optional(),
});
export type RequestDispatchInput = z.infer<typeof RequestDispatchInputSchema>;

export const ExplainPlanInputSchema = z.object({
  waveId: UlidSchema,
  topN: z.number().int().min(1).max(20).optional(),
});
export type ExplainPlanInput = z.infer<typeof ExplainPlanInputSchema>;

export const ParetoFrontierInputSchema = z.object({
  scopePath: ScopePathSchema.optional(),
  spareCapMode: SpareCapModeSchema.optional(),
  maxPoints: z.number().int().min(2).max(16).optional(),
});
export type ParetoFrontierInput = z.infer<typeof ParetoFrontierInputSchema>;

export const SimulateCounterfactualInputSchema = z.object({
  waveId: UlidSchema.optional(),
  scopePath: ScopePathSchema.optional(),
  spareCapMode: SpareCapModeSchema.optional(),
  trials: z.number().int().min(100).max(5000).optional(),
  horizonDays: z.number().int().min(7).max(90).optional(),
});
export type SimulateCounterfactualInput = z.infer<typeof SimulateCounterfactualInputSchema>;

export const ProveSerialInputSchema = z.object({
  serial: SerialSchema,
  cageId: CageIdSchema.optional(),
  sealId: UlidSchema.optional(),
});
export type ProveSerialInput = z.infer<typeof ProveSerialInputSchema>;

export const VerifyReceiptInputSchema = z.object({
  receiptId: UlidSchema,
});
export type VerifyReceiptInput = z.infer<typeof VerifyReceiptInputSchema>;

export const ThermalWhatIfInputSchema = z.object({
  cduId: z.string().min(1).max(32).optional(),
  rowCode: z.string().min(1).max(16).optional(),
  ambientC: z.number().min(10).max(50).optional(),
  horizonSec: z.number().int().min(5).max(600).optional(),
});
export type ThermalWhatIfInput = z.infer<typeof ThermalWhatIfInputSchema>;

export const GetRunbookInputSchema = z.object({
  uri: z.string().min(10).max(160).regex(/^hotswap:\/\/[a-z0-9/_-]+$/),
});
export type GetRunbookInput = z.infer<typeof GetRunbookInputSchema>;

/** Strict ID-only job payloads permitted from `src/mcp/**` via `enqueueFromMcp` (`04` §5.5 item 7). */
export const McpEnqueueParamsSchemas = {
  SYNC_PORTAL_PARTICIPANTS: z.object({ waveId: UlidSchema }).strict(),
  PUBLISH_PROPERTIES: z.object({ issueKey: z.string().min(1).max(32) }).strict(),
  LLM_DRAFT: z
    .object({
      factDigest: Sha256HexSchema,
      kind: z.enum(['WORK_INSTRUCTION', 'COVER_LETTER', 'CAPTAIN_PROSE', 'WAVE_SUMMARY']),
    })
    .strict(),
} as const;

export type McpJobParams = {
  [K in keyof typeof McpEnqueueParamsSchemas]: z.infer<(typeof McpEnqueueParamsSchemas)[K]>;
};
