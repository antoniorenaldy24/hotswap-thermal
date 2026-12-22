import { z } from 'zod';
import {
  AckStateSchema,
  DeltaOriginSchema,
  NetboxTargetKindSchema,
} from './enums';
import {
  Base64UrlSchema,
  CageIdSchema,
  EpochMsSchema,
  IssueKeySchema,
  SerialSchema,
  Sha256HexSchema,
  SlotPathSchema,
  UlidSchema,
} from './ids';

export const NetboxSelectorSchema = z.object({
  device: z.string().min(1).max(128),
  module_bay: z.string().min(1).max(128).optional(),
  inventory_item: z.string().min(1).max(128).optional(),
});
export type NetboxSelector = z.infer<typeof NetboxSelectorSchema>;

export const NetboxDeltaV1Schema = z.object({
  v: z.literal(1),
  deltaId: UlidSchema,
  cageId: CageIdSchema,
  custodySeq: z.number().int().min(0),
  slotPath: SlotPathSchema,
  origin: DeltaOriginSchema,
  target: z.object({
    kind: NetboxTargetKindSchema,
    id: z.number().int().positive().nullable(),
    selector: NetboxSelectorSchema,
  }),
  precondition: z.object({
    serial: SerialSchema.nullable(),
    /** Populated when superseding an already-PUBLISHED delta (B5). */
    altSerial: SerialSchema.nullable().optional(),
  }),
  request: z.object({
    method: z.literal('PATCH'),
    path: z.string().min(1).max(256),
    body: z.object({
      serial: z.string().max(64),
      custom_fields: z.object({
        hotswap_custody_seq: z.number().int().min(0),
        hotswap_ref: z.string().max(64),
      }),
    }),
  }),
});
export type NetboxDeltaV1 = z.infer<typeof NetboxDeltaV1Schema>;

/** Indexed `hotswap_dcim` header property (<= 1 KiB; written header-last by PUBLISH_PROPERTIES). */
export const HotswapDcimHeaderV1Schema = z.object({
  v: z.literal(1),
  waveId: UlidSchema.optional(),
  ackState: z.enum(['PENDING', 'ACKED', 'REJECTED', 'NONE']),
  deltaSeq: z.number().int().min(0),
  cageId: CageIdSchema,
  pendingCount: z.number().int().min(0),
  bundleParts: z.number().int().min(0).max(32),
  bundleSha256: Sha256HexSchema,
  updatedAt: EpochMsSchema,
});
export type HotswapDcimHeaderV1 = z.infer<typeof HotswapDcimHeaderV1Schema>;

/** Signed chunked property `hotswap_dcim_patches_01..32` (<= 30,000 bytes UTF-8 each). */
export const HotswapDcimPatchPartV1Schema = z.object({
  v: z.literal(1),
  part: z.number().int().min(1).max(32),
  parts: z.number().int().min(1).max(32),
  issueKey: IssueKeySchema,
  cageId: CageIdSchema,
  deltas: z.array(NetboxDeltaV1Schema),
  keyId: z.string().min(1).max(64),
  sig: Base64UrlSchema,
});
export type HotswapDcimPatchPartV1 = z.infer<typeof HotswapDcimPatchPartV1Schema>;

/** Signed ACK payload sent to `netbox-ack-wt` (or property mailbox fallback F-S0-04). */
export const AckV1Schema = z.object({
  v: z.literal(1),
  runnerId: z.string().min(1).max(64),
  cageId: CageIdSchema,
  results: z
    .array(
      z.object({
        deltaId: UlidSchema,
        outcome: z.enum(['ACKED', 'REJECTED']),
        reason: z.string().max(255).optional(),
        netboxObjectId: z.number().int().positive().optional(),
        appliedAt: EpochMsSchema,
      }),
    )
    .max(200),
  witnessed: z.array(
    z.object({
      cageId: CageIdSchema,
      seq: z.number().int().min(0),
      headHash: Sha256HexSchema,
    }),
  ),
});
export type AckV1 = z.infer<typeof AckV1Schema>;

export const NetboxDeltaStateSchema = AckStateSchema;
