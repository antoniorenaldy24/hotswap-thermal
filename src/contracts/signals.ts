import { z } from 'zod';
import {
  EpochMsSchema,
  PciBusIdSchema,
  SerialSchema,
  SlotPathSchema,
  UlidSchema,
} from './ids';
import { FaultAxisSchema, FaultPolicySchema, IngestChannelSchema, ObservedSrcSchema } from './enums';

export const SOURCE_FORMATS = [
  'DMESG',
  'SMI_TEXT',
  'SMI_XML',
  'DCGM_DIAG',
  'DCGM_FIELDS',
  'CANONICAL',
] as const;
export const SourceFormatSchema = z.enum(SOURCE_FORMATS);
export type SourceFormat = z.infer<typeof SourceFormatSchema>;

export const RESOLUTION_STATUSES = [
  'RESOLVED',
  'NEEDS_NODE_CONTEXT',
  'UNKNOWN_HOST',
  'UNKNOWN_BUS',
] as const;
export const ResolutionStatusSchema = z.enum(RESOLUTION_STATUSES);
export type ResolutionStatus = z.infer<typeof ResolutionStatusSchema>;

/** Canonical signal input accepted by webtriggers, MCP report-fault, and JSON log drop. */
export const SignalV1Schema = z.object({
  slotPath: SlotPathSchema.optional(),
  host: z.string().min(1).max(253).optional(),
  nodePath: z.string().min(1).max(160).optional(),
  pciBusId: z.string().min(1).max(32).optional(),
  gpuIndex: z.number().int().min(0).max(15).optional(),
  xidCode: z.number().int().min(0).max(999).optional(),
  signalCode: z.string().min(1).max(32).optional(),
  gpuUuid: z.string().min(1).max(64).optional(),
  serial: SerialSchema.optional(),
  observedAt: z.union([z.number().int().min(0), z.string().min(1).max(64)]),
  rawExcerpt: z.string().max(255).optional(),
});
export type SignalV1 = z.infer<typeof SignalV1Schema>;

export const ParsedSignalSchema = z.object({
  lineNo: z.number().int().min(1),
  sourceFormat: SourceFormatSchema,
  rawExcerpt: z.string().max(255),
  host: z.string().max(253).optional(),
  pciBusId: PciBusIdSchema.optional(),
  gpuUuid: z.string().max(64).optional(),
  serial: SerialSchema.optional(),
  signalCode: z.string().min(1).max(32),
  xidCode: z.number().int().min(0).max(999).optional(),
  axis: FaultAxisSchema,
  policy: FaultPolicySchema,
  observedAtMs: EpochMsSchema,
  observedSrc: ObservedSrcSchema,
  resolution: z.object({
    status: ResolutionStatusSchema,
    slotPath: SlotPathSchema.optional(),
    attributedSerial: SerialSchema.optional(),
    unattributedReason: z.enum(['EMPTY_SLOT', 'HISTORY_PRUNED', 'UNAVAILABLE']).optional(),
  }),
});
export type ParsedSignal = z.infer<typeof ParsedSignalSchema>;

export const ParseResultSchema = z.object({
  signals: z.array(ParsedSignalSchema),
  unparsedLines: z.array(z.number().int().min(1)),
  warnings: z.array(z.string()),
  taxonomyVersion: z.literal('XID_TAXONOMY_V1'),
});
export type ParseResult = z.infer<typeof ParseResultSchema>;

/** Webtrigger inbound body variants (`04_INTEGRATIONS_MCP_AGENT_LLM_NETBOX.md` §5.8). */
export const SignalBatchV1Schema = z.object({
  v: z.literal(1),
  events: z.array(SignalV1Schema).min(1).max(500),
});
export type SignalBatchV1 = z.infer<typeof SignalBatchV1Schema>;

export const SnapshotBeginV1Schema = z.object({
  v: z.literal(1),
  kind: z.enum(['NETBOX', 'TELEMETRY']),
  snapshotId: UlidSchema,
  expectedChunks: z.number().int().min(1).max(1000),
  coverage: z.array(z.string().min(1).max(253)).optional(),
});

export const SnapshotChunkRowSchema = z.object({
  slotPath: SlotPathSchema,
  serial: SerialSchema.nullable().optional(),
  extId: z.number().int().positive().nullable().optional(),
  extSelector: z.string().max(256).nullable().optional(),
});

export const SnapshotChunkV1Schema = z.object({
  v: z.literal(1),
  snapshotId: UlidSchema,
  chunkNo: z.number().int().min(1).max(1000),
  chunkSha: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  rows: z.array(SnapshotChunkRowSchema).min(1).max(1500),
});

export const SnapshotCommitV1Schema = z.object({
  v: z.literal(1),
  snapshotId: UlidSchema,
  contentSha: z.string().regex(/^[0-9a-f]{64}$/),
});

export const ThermalSampleV1Schema = z.object({
  slotPath: SlotPathSchema,
  cduId: z.string().min(1).max(32).optional(),
  observedAtMs: EpochMsSchema,
  gpuTempC: z.number().finite().min(-20).max(150),
  memTempC: z.number().finite().min(-20).max(150).optional(),
  powerW: z.number().finite().min(0).max(2500),
  supplyTempC: z.number().finite().min(0).max(80).optional(),
  returnTempC: z.number().finite().min(0).max(95).optional(),
  coolantFlowLpm: z.number().finite().min(0).max(2000).optional(),
  sbeCount: z.number().int().min(0).max(1_000_000).optional(),
  dbeCount: z.number().int().min(0).max(1_000_000).optional(),
  pendingRemaps: z.number().int().min(0).max(1000).optional(),
  throttleMask: z.number().int().min(0).max(65535).optional(),
});
export type ThermalSampleV1 = z.infer<typeof ThermalSampleV1Schema>;

export const ThermalTelemetryBatchV1Schema = z.object({
  v: z.literal(1),
  samples: z.array(ThermalSampleV1Schema).min(1).max(500),
});
export type ThermalTelemetryBatchV1 = z.infer<typeof ThermalTelemetryBatchV1Schema>;

export const IngestBodyV1Schema = z.discriminatedUnion('type', [
  SignalBatchV1Schema.extend({ type: z.literal('SIGNALS') }),
  SnapshotBeginV1Schema.extend({ type: z.literal('SNAPSHOT_BEGIN') }),
  SnapshotChunkV1Schema.extend({ type: z.literal('SNAPSHOT_CHUNK') }),
  SnapshotCommitV1Schema.extend({ type: z.literal('SNAPSHOT_COMMIT') }),
  ThermalTelemetryBatchV1Schema.extend({ type: z.literal('THERMAL_SAMPLES') }),
]);
export type IngestBodyV1 = z.infer<typeof IngestBodyV1Schema>;

export const FaultRecordMetaSchema = z.object({
  ingestChannel: IngestChannelSchema,
});
