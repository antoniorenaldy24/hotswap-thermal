import { z } from 'zod';
import {
  CommitStateSchema,
  CustodyChannelSchema,
  LegEventTypeSchema,
  MoveKindSchema,
  SealKindSchema,
  SerialStateSchema,
} from './enums';
import {
  AccountIdSchema,
  Base64UrlSchema,
  CageIdSchema,
  EpochMsSchema,
  IssueKeySchema,
  LocationRefSchema,
  SerialSchema,
  Sha256HexSchema,
  UlidSchema,
} from './ids';

export const CustodyLegV1Schema = z.object({
  cageId: CageIdSchema,
  seq: z.number().int().min(1),
  leg: z.number().int().min(0),
  intentId: UlidSchema,
  prevIntentId: UlidSchema.nullable(),
  serial: SerialSchema,
  locRef: LocationRefSchema,
  delta: z.union([z.literal(-1), z.literal(1)]),
  eventType: LegEventTypeSchema,
  /** Hashed in `entry_hash` (`02` §3.5, B8). */
  channel: CustodyChannelSchema,
  serialVersion: z.number().int().min(0),
  actorAaid: AccountIdSchema,
  issueKey: IssueKeySchema.nullable(),
  waveId: UlidSchema.nullable(),
  prevHash: Sha256HexSchema,
  entryHash: Sha256HexSchema,
  commitState: CommitStateSchema,
  createdAt: EpochMsSchema,
});
export type CustodyLegV1 = z.infer<typeof CustodyLegV1Schema>;

export const MoveItemV1Schema = z.object({
  serial: SerialSchema,
  expectedVersion: z.number().int().min(0),
  fromState: SerialStateSchema.nullable(),
  toState: SerialStateSchema,
  fromLoc: LocationRefSchema,
  toLoc: LocationRefSchema,
  eventType: LegEventTypeSchema,
});
export type MoveItemV1 = z.infer<typeof MoveItemV1Schema>;

export const MoveBlockPlanSchema = z.object({
  kind: MoveKindSchema,
  channel: CustodyChannelSchema,
  items: z.array(MoveItemV1Schema).min(1),
});
export type MoveBlockPlan = z.infer<typeof MoveBlockPlanSchema>;

export const EpochSealRefSchema = z.object({
  cageId: CageIdSchema,
  prunedThroughSeq: z.number().int().min(1),
  sealId: UlidSchema,
});
export type EpochSealRef = z.infer<typeof EpochSealRefSchema>;

export const CustodySealV1Schema = z.object({
  sealId: UlidSchema,
  cageId: CageIdSchema,
  kind: SealKindSchema,
  serial: SerialSchema.nullable(),
  fromSeq: z.number().int().min(0),
  toSeq: z.number().int().min(0),
  legCount: z.number().int().min(0),
  merkleRoot: Sha256HexSchema,
  toHeadHash: Sha256HexSchema.nullable(),
  toHeadIntentId: UlidSchema.nullable(),
  epochRefs: z.array(EpochSealRefSchema).nullable(),
  sigB64: Base64UrlSchema,
  sigKeyId: z.string().min(1).max(64),
  sealedAt: EpochMsSchema,
  exportedAt: EpochMsSchema,
  exportSha256: Sha256HexSchema.nullable(),
});
export type CustodySealV1 = z.infer<typeof CustodySealV1Schema>;

export const CustodyRefSummarySchema = z.object({
  cageId: CageIdSchema,
  seq: z.number().int().min(1),
  headHash: Sha256HexSchema,
});
export type CustodyRefSummary = z.infer<typeof CustodyRefSummarySchema>;
