/**
 * Deterministic integer-only PRNG (`02_DATA_STATE_CONCURRENCY.md` §3.6, INV-05).
 * `xoshiro128**` seeded by `splitmix32(seed)` using strictly 32-bit integer operations (`Math.imul`, `>>> 0`).
 */
import type { PrngPort } from './ulid';

export const DEFAULT_DEMO_SEED = 20261222;

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

/**
 * `splitmix32` state mixer: deterministic 32-bit unsigned generator for seeding xoshiro128**.
 */
export function createSplitMix32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

export interface DeterministicPrng extends PrngPort {
  /** Uniform 32-bit unsigned integer in [0, 2^32 - 1]. */
  nextU32(): number;
  /** Uniform float in [0, 1) derived strictly from `nextU32() / 2^32`. */
  nextFloat(): number;
  /** Unbiased uniform integer in [0, maxExclusive - 1] via integer-only rejection sampling. */
  nextInt(maxExclusive: number): number;
  /** Returns a deterministically shuffled shallow copy of `items` (Fisher-Yates). */
  shuffle<T>(items: readonly T[]): T[];
  /** Samples `count` distinct elements uniformly without replacement. */
  sampleDistinct<T>(items: readonly T[], count: number): T[];
}

export function createXoshiro128StarStar(seed: number): DeterministicPrng {
  const sm = createSplitMix32(seed);
  let s0 = sm();
  let s1 = sm();
  let s2 = sm();
  let s3 = sm();

  // Guard against degenerate all-zero state (period 0 in xoshiro family)
  if ((s0 | s1 | s2 | s3) === 0) {
    s0 = 1;
  }

  function nextU32(): number {
    const result = Math.imul(rotl32(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (s1 << 9) >>> 0;

    s2 = (s2 ^ s0) >>> 0;
    s3 = (s3 ^ s1) >>> 0;
    s1 = (s1 ^ s2) >>> 0;
    s0 = (s0 ^ s3) >>> 0;

    s2 = (s2 ^ t) >>> 0;
    s3 = rotl32(s3, 11);

    return result;
  }

  function nextFloat(): number {
    return nextU32() / 4294967296;
  }

  function nextInt(maxExclusive: number): number {
    if (!Number.isInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > 0x1_0000_0000) {
      throw new RangeError(`nextInt maxExclusive must be an integer in [1, 2^32], got ${maxExclusive}`);
    }
    if (maxExclusive === 1) return 0;
    const bound = maxExclusive >>> 0;
    // Lemire / threshold rejection in unsigned 32-bit arithmetic
    const threshold = (0x1_0000_0000 - bound) % bound;
    for (;;) {
      const r = nextU32();
      if (r >= threshold) {
        return r % bound;
      }
    }
  }

  function shuffle<T>(items: readonly T[]): T[] {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = nextInt(i + 1);
      const tmp = out[i]!;
      out[i] = out[j]!;
      out[j] = tmp;
    }
    return out;
  }

  function sampleDistinct<T>(items: readonly T[], count: number): T[] {
    if (!Number.isInteger(count) || count < 0 || count > items.length) {
      throw new RangeError(`Cannot sample ${count} distinct items from ${items.length}`);
    }
    const pool = items.slice();
    const result = new Array<T>(count);
    for (let i = 0; i < count; i++) {
      const idx = i + nextInt(pool.length - i);
      const picked = pool[idx]!;
      pool[idx] = pool[i]!;
      pool[i] = picked;
      result[i] = picked;
    }
    return result;
  }

  return { nextU32, nextFloat, nextInt, shuffle, sampleDistinct };
}
