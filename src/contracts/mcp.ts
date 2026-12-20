import { z } from 'zod';
import { AppErrorPayloadSchema } from './errors';
import {
  AccountIdSchema,
  CageIdSchema,
  ClientRequestIdSchema,
  ScopePathSchema,
  SerialSchema,
  Sha256HexSchema,
  SlotPathSchema,
  UlidSchema,
} from './ids';
import { SpareCapModeSchema } from './enums';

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

export function makeMcpSuccessEnvelopeSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    tool: McpToolNameSchema,
    contractVersion: z.literal('1.0'),
    requestId: UlidSchema,
    replayed: z.boolean().optional(),
    data: dataSchema,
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
      authz: { accountId: string; checks: AuthzCheckRecord[] };
      timingsMs: McpTimings;
    }
  | McpFailureEnvelope;

// --- Per-tool input schemas (`01` §2.6 manifest + `04` §5.2) ---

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
});
export type CommitWaveInput = z.infer<typeof CommitWaveInputSchema>;

export const ReserveSpareInputSchema = z.object({
  waveId: UlidSchema,
  slotPath: SlotPathSchema,
  planDigest: Sha256HexSchema,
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
