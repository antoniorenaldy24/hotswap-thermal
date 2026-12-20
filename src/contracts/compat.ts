import { z } from 'zod';

/**
 * 52-bit safe-integer hardware compatibility bitfield (`02_DATA_STATE_CONCURRENCY.md` §3.1.4).
 * Guaranteed <= 2^52 - 1 so values round-trip cleanly through Forge SQL BIGINT <-> JS Number.
 */
export const MAX_COMPAT_BITS = 0x000f_ffff_ffff_ffff; // 52 bits

export const CompatBitsSchema = z.number().int().min(0).max(MAX_COMPAT_BITS);
export type CompatBits = z.infer<typeof CompatBitsSchema>;

/** Bit allocations: NVLink generation, baseboard revision, cold-plate type, power class. */
export const COMPAT_MASK = {
  // Bits 0..7: NVLink generation
  NVLINK_GEN4: 1 << 0,
  NVLINK_GEN5: 1 << 1,

  // Bits 8..15: Baseboard / SXM form factor revision
  SXM5_HGX_REV_A: 1 << 8,
  SXM5_HGX_REV_B: 1 << 9,
  SXM6_BLACKWELL: 1 << 10,

  // Bits 16..23: Cold-plate / thermal interface
  AIR_HEATSINK_STANDARD: 1 << 16,
  LIQUID_DIRECT_COLDPLATE_V1: 1 << 17,
  LIQUID_DIRECT_COLDPLATE_V2: 1 << 18,

  // Bits 24..30: Power envelope class (kept within 31-bit signed JS bitwise range; bits 31..51 via BigInt if extended)
  POWER_700W: 1 << 24,
  POWER_1000W: 1 << 25,
  POWER_1200W: 1 << 26,
} as const;

/** Exact bit-containment check required by INV-07 (`(unitBits & reqBits) === reqBits`). Uses BigInt to stay exact up to 52 bits. */
export function isCompatBitsSatisfied(unitBits: number, requiredBits: number): boolean {
  const u = BigInt(unitBits);
  const r = BigInt(requiredBits);
  return (u & r) === r;
}
