import { z } from 'zod';
import { AgentCallSourceSchema, AgentCallVerdictSchema, HintTypeSchema } from './enums';
import { CageIdSchema, EpochMsSchema, SerialSchema, Sha256HexSchema, SlotPathSchema, UlidSchema } from './ids';

/**
 * `@forge/realtime` hint schemas (`05_UI_UX_REALTIME_DEMO.md` §6.11, INV-14, X8 Agent ATC).
 * Carries IDs and refs ONLY — zero costs, zero plaintext account IDs, zero free text, <= 4 KiB.
 */
export const REALTIME_CHANNEL_FLEET = 'hotswap.v1.fleet';
export const REALTIME_CHANNEL_AGENTS = 'hotswap.v1.agents';
export const REALTIME_MAX_BYTES = 4096;

export const HintV1Schema = z
  .object({
    v: z.literal(1),
    eventId: UlidSchema,
    type: HintTypeSchema,
    refs: z
      .object({
        slotPaths: z.array(SlotPathSchema).max(64).optional(),
        waveId: UlidSchema.optional(),
        serial: SerialSchema.optional(),
        jobId: UlidSchema.optional(),
        approvalId: UlidSchema.optional(),
        hall: z.string().min(1).max(32).optional(),
      })
      .strict(),
    at: EpochMsSchema,
  })
  .strict();

export type HintV1 = z.infer<typeof HintV1Schema>;

/**
 * Live Agent Air-Traffic Control (ATC) event emitted on `hotswap.v1.agents` (`X8`, INV-14).
 * Zero raw inputs, zero plaintext PII (hashed actor prefix only), <= 4 KiB.
 */
export const AgentAtcHintV1Schema = z
  .object({
    v: z.literal(1),
    receiptId: UlidSchema.optional(),
    requestId: UlidSchema,
    tool: z.string().min(1).max(64),
    source: AgentCallSourceSchema,
    verdict: AgentCallVerdictSchema,
    replayed: z.boolean().default(false),
    actorHash8: z.string().regex(/^[0-9a-f]{8}$/).optional(),
    deniedCages: z.array(CageIdSchema).max(32).optional(),
    permittedCages: z.array(CageIdSchema).max(32).optional(),
    receiptSigned: z.boolean().default(false),
    receiptHash8: z.string().regex(/^[0-9a-f]{8}$/).optional(),
    errorCode: z.string().min(1).max(48).optional(),
    waveId: UlidSchema.optional(),
    approvalId: UlidSchema.optional(),
    inputDigest: Sha256HexSchema.optional(),
    at: EpochMsSchema,
  })
  .strict();

export type AgentAtcHintV1 = z.infer<typeof AgentAtcHintV1Schema>;
