import { z } from 'zod';
import { HintTypeSchema } from './enums';
import { EpochMsSchema, SerialSchema, SlotPathSchema, UlidSchema } from './ids';

/**
 * `@forge/realtime` hint schema (`05_UI_UX_REALTIME_DEMO.md` §6.11, INV-14).
 * Carries IDs and refs ONLY — zero costs, zero account IDs, zero free text, <= 4 KiB.
 */
export const REALTIME_CHANNEL_FLEET = 'hotswap.v1.fleet';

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
        hall: z.string().min(1).max(32).optional(),
      })
      .strict(),
    at: EpochMsSchema,
  })
  .strict();

export type HintV1 = z.infer<typeof HintV1Schema>;
