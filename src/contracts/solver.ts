import { z } from 'zod';
import { CompatBitsSchema } from './compat';
import { AssignKindSchema, CoolingClassSchema, SpareCapModeSchema } from './enums';
import { CageIdSchema, Cost60Schema, EpochMsSchema, SerialSchema, SlotPathSchema } from './ids';

/**
 * Normalized solver input (`03_CORE_ENGINES.md` §4.4.1, M8-P2 & B3).
 * `swapMin` lives solely on each fault (derived from `chassis_profile.swap_min`),
 * and `cages[].techCap` comes directly from `spare_cage.tech_cap_swaps`.
 */
export const SolverFaultSchema = z.object({
  slotPath: SlotPathSchema,
  requiredSku: z.string().min(1).max(64),
  cooling: CoolingClassSchema,
  compatBits: CompatBitsSchema,
  minVbios: z.number().int().min(0),
  rackPath: z.string().min(1).max(160),
  rateCentsHr: z.number().int().min(0),
  swapMin: z.number().int().min(1).max(1440),
  observedAtMs: EpochMsSchema,
  bayOk: z.boolean(),
});
export type SolverFault = z.infer<typeof SolverFaultSchema>;

export const SolverUnitSchema = z.object({
  serial: SerialSchema,
  sku: z.string().min(1).max(64),
  cooling: CoolingClassSchema,
  compatBits: CompatBitsSchema,
  vbios: z.number().int().min(0),
  cageId: CageIdSchema,
  lotQuarantined: z.boolean(),
  ntfCount: z.number().int().min(0),
});
export type SolverUnit = z.infer<typeof SolverUnitSchema>;

export const SolverCageSchema = z.object({
  cageId: CageIdSchema,
  techCap: z.number().int().min(0).max(10_000),
  laborCents: z.number().int().min(0),
});
export type SolverCage = z.infer<typeof SolverCageSchema>;

export const SolverEtaSchema = z.object({
  cageId: CageIdSchema,
  rackPath: z.string().min(1).max(160),
  etaMin: z.number().int().min(0),
});
export type SolverEta = z.infer<typeof SolverEtaSchema>;

export const SolverScarcitySchema = z.object({
  cageId: CageIdSchema,
  sku: z.string().min(1).max(64),
  /** Nondecreasing integer shadow prices pi_1..pi_m in cents (convex scarcity). */
  piCents: z.array(z.number().int().min(0)),
});
export type SolverScarcity = z.infer<typeof SolverScarcitySchema>;

export const SolverExpediteSchema = z.object({
  sku: z.string().min(1).max(64),
  expediteCents: z.number().int().min(0),
  expediteEtaMin: z.number().int().min(0),
});
export type SolverExpedite = z.infer<typeof SolverExpediteSchema>;

export const SolverPinnedSchema = z.object({
  slotPath: SlotPathSchema,
  serial: SerialSchema,
});
export type SolverPinned = z.infer<typeof SolverPinnedSchema>;

export const SolverInputSchema = z.object({
  mode: SpareCapModeSchema,
  faults: z.array(SolverFaultSchema),
  units: z.array(SolverUnitSchema),
  cages: z.array(SolverCageSchema),
  eta: z.array(SolverEtaSchema),
  scarcity: z.array(SolverScarcitySchema),
  expedite: z.array(SolverExpediteSchema),
  pinned: z.array(SolverPinnedSchema),
});
export type SolverInput = z.infer<typeof SolverInputSchema>;

export const PlannedAssignmentSchema = z.object({
  slotPath: SlotPathSchema,
  kind: AssignKindSchema,
  serial: SerialSchema.optional(),
  sourceCage: CageIdSchema.optional(),
  etaMin: z.number().int().min(0),
  edgeObj60: Cost60Schema,
  edgeCash60: Cost60Schema,
  edgeCostCents: z.number().int().min(0),
});
export type PlannedAssignment = z.infer<typeof PlannedAssignmentSchema>;

export const BlockedBaySummarySchema = z.object({
  slotPath: SlotPathSchema,
  headline: z.string().min(1).max(512),
});
export type BlockedBaySummary = z.infer<typeof BlockedBaySummarySchema>;
