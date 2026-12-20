/**
 * Engine 4 — Unscripted Random Cascade Generator (`03_CORE_ENGINES.md` §4.4.8, INV-05, T-MCF-11).
 *
 * Uses integer-only `xoshiro128**` seeded via `splitmix32(seed)`.
 * Samples `count` (8..20) distinct HEALTHY slots in OK bays uniformly at random
 * and assigns realistic fault mix including APP_IGNORED noise (XID 13/31/43).
 */
import type { FaultAxis, FaultPolicy, IngestChannel } from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import { compareAscii } from './ports';
import { createXoshiro128StarStar } from './prng';
import { classifySignalCode } from './xidTaxonomy';

const CARD_HW_XIDS = [48, 94, 95, 64] as const;
const APP_XIDS = [13, 31, 43] as const;
const CASCADE_WINDOW_MS = 3_600_000;

export interface CascadeEligibleSlot {
  slotPath: string;
  serial: string | null;
  gpuUuid?: string | null;
}

export interface CascadeGeneratorInput {
  seed: number;
  count: number;
  healthyOkSlots: readonly CascadeEligibleSlot[];
  nowMs: number;
}

export interface GeneratedCascadeSignal {
  slotPath: string;
  serial: string | null;
  gpuUuid: string | null;
  signalCode: string;
  xidCode?: number;
  axis: FaultAxis;
  policy: FaultPolicy;
  observedAtMs: number;
  ingestChannel: IngestChannel;
}

export interface GeneratedCascadeResult {
  seed: number;
  count: number;
  signals: GeneratedCascadeSignal[];
}

export function generateRandomCascade(input: CascadeGeneratorInput): GeneratedCascadeResult {
  if (!Number.isInteger(input.seed) || input.seed < 0 || input.seed > 0xffff_ffff) {
    throw new HotswapError('E_VALIDATION', `Cascade seed must be uint32, got ${input.seed}`);
  }
  if (!Number.isInteger(input.count) || input.count < 8 || input.count > 20) {
    throw new HotswapError('E_VALIDATION', `Cascade count must be in 8..20, got ${input.count}`);
  }
  if (input.healthyOkSlots.length < input.count) {
    throw new HotswapError(
      'E_VALIDATION',
      `Need at least ${input.count} healthy OK-bay slots, only ${input.healthyOkSlots.length} available`,
    );
  }

  // Canonical sort before sampling guarantees shuffled-input determinism (INV-05)
  const canonicalSlots = input.healthyOkSlots
    .slice()
    .sort((a, b) => compareAscii(a.slotPath, b.slotPath));

  const prng = createXoshiro128StarStar(input.seed);
  const picked = prng.sampleDistinct(canonicalSlots, input.count);

  const signals: GeneratedCascadeSignal[] = [];

  for (const slot of picked) {
    const draw = prng.nextU32() / 4294967296;
    let signalCode: string;

    if (draw < 0.55) {
      const xid = CARD_HW_XIDS[prng.nextInt(CARD_HW_XIDS.length)]!;
      signalCode = `XID:${xid}`;
    } else if (draw < 0.75) {
      signalCode = 'XID:79';
    } else if (draw < 0.85) {
      signalCode = 'DCGM:THERMAL_VIOLATION';
    } else {
      const xid = APP_XIDS[prng.nextInt(APP_XIDS.length)]!;
      signalCode = `XID:${xid}`;
    }

    const u = prng.nextU32() / 4294967296;
    const observedAtMs = Math.floor(input.nowMs - u * CASCADE_WINDOW_MS);
    const entry = classifySignalCode(signalCode);

    signals.push({
      slotPath: slot.slotPath,
      serial: slot.serial,
      gpuUuid: slot.gpuUuid ?? null,
      signalCode: entry.signalCode,
      ...(entry.xidCode !== undefined ? { xidCode: entry.xidCode } : {}),
      axis: entry.axis,
      policy: entry.policy,
      observedAtMs,
      ingestChannel: 'CASCADE',
    });
  }

  return {
    seed: input.seed >>> 0,
    count: input.count,
    signals,
  };
}
