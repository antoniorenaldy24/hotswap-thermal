import { z } from 'zod';
import { CustodyRefSummarySchema } from './custody';
import {
  BayStateSchema,
  SpareCapModeSchema,
} from './enums';
import {
  CageIdSchema,
  ClientRequestIdSchema,
  IssueKeySchema,
  ScopePathSchema,
  SerialSchema,
  SlotPathSchema,
  UlidSchema,
} from './ids';
import { McpToolNameSchema } from './mcp';

/** Portal `submitScan` input & `ScanOutcomeV1` (`04` §5.11, C3-P5). */
export const ScanSubmissionV1Schema = z
  .object({
    slotPath: SlotPathSchema,
    pulledSerial: SerialSchema.optional(),
    installedSerial: SerialSchema.optional(),
    powerOn: z.enum(['OK', 'PENDING']).default('PENDING'),
    clientRequestId: ClientRequestIdSchema,
  })
  .refine((v) => Boolean(v.pulledSerial || v.installedSerial), {
    message: 'At least one of pulledSerial or installedSerial must be supplied',
  });
export type ScanSubmissionV1 = z.infer<typeof ScanSubmissionV1Schema>;

export const ScanOutcomeV1Schema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('PULLED'), custody: CustodyRefSummarySchema }),
  z.object({ outcome: z.literal('INSTALLED_PENDING_POWER_ON'), custody: CustodyRefSummarySchema }),
  z.object({ outcome: z.literal('VERIFIED'), custody: CustodyRefSummarySchema }),
  z.object({
    outcome: z.literal('HELD_FOR_NOC'),
    exceptionCode: z.literal('SUBSTITUTION_CROSS_CAGE'),
  }),
]);
export type ScanOutcomeV1 = z.infer<typeof ScanOutcomeV1Schema>;

export const PortalConfirmPowerOnInputSchema = z.object({
  slotPath: SlotPathSchema,
  clientRequestId: ClientRequestIdSchema,
});
export type PortalConfirmPowerOnInput = z.infer<typeof PortalConfirmPowerOnInputSchema>;

export const PortalReportDoaInputSchema = z.object({
  slotPath: SlotPathSchema,
  doaSerialScanned: SerialSchema,
  clientRequestId: ClientRequestIdSchema,
});
export type PortalReportDoaInput = z.infer<typeof PortalReportDoaInputSchema>;

export const PortalReportExceptionInputSchema = z.object({
  slotPath: SlotPathSchema,
  code: z.enum(['WRONG_CARD_IN_SLOT', 'LABEL_UNREADABLE', 'OTHER']),
  note: z.string().max(500).default(''),
  clientRequestId: ClientRequestIdSchema,
});
export type PortalReportExceptionInput = z.infer<typeof PortalReportExceptionInputSchema>;

// --- Main resolver inputs (`04` §5.11) ---

export const GetHallViewInputSchema = z.object({
  hall: z.string().min(1).max(32),
});

export const SolveResolverInputSchema = z.object({
  scopePath: ScopePathSchema.optional(),
  mode: SpareCapModeSchema.default('HARD_STALL'),
});

export const RunCascadeInputSchema = z.object({
  seed: z.number().int().min(0).max(0xffff_ffff),
  count: z.number().int().min(8).max(20),
  clientRequestId: ClientRequestIdSchema,
});

export const BayTransitionInputSchema = z.object({
  slotPath: SlotPathSchema,
  to: BayStateSchema,
  checklist: z
    .object({
      riserChecked: z.boolean(),
      powerChecked: z.boolean(),
      coolingChecked: z.boolean(),
    })
    .optional(),
  reason: z.string().min(20).max(500),
  clientRequestId: ClientRequestIdSchema,
});

export const NocConfirmPowerOnInputSchema = z.object({
  waveId: UlidSchema,
  slotPath: SlotPathSchema,
  clientRequestId: ClientRequestIdSchema,
});

export const ApproveSubstitutionInputSchema = z.object({
  waveId: UlidSchema,
  slotPath: SlotPathSchema,
  clientRequestId: ClientRequestIdSchema,
});

export const AdminCreateBridgeIssueInputSchema = z.object({
  cageId: CageIdSchema,
  clientRequestId: ClientRequestIdSchema,
});

export const AdminBindBridgeIssueInputSchema = z.object({
  cageId: CageIdSchema,
  issueKey: IssueKeySchema,
  clientRequestId: ClientRequestIdSchema,
});

export const McpConsoleExecuteInputSchema = z.object({
  tool: McpToolNameSchema,
  input: z.record(z.string(), z.unknown()),
});

export const SeedDemoInputSchema = z.object({
  seed: z.number().int().min(0).max(0xffff_ffff).default(20261222),
  profile: z.enum(['S', 'L']).default('S'),
  remoteHandsAaids: z.array(z.string().min(1).max(128)).max(10).optional(),
  clientRequestId: ClientRequestIdSchema,
});
