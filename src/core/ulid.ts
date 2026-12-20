/**
 * Pure deterministic Crockford Base32 ULID generator (`00` INV-03 & INV-05).
 * Clock and PRNG are strictly injected — zero `Date.now()` or `Math.random()` inside `src/core/**`.
 */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export interface ClockPort {
  nowMs(): number;
}

export interface PrngPort {
  nextU32(): number;
}

export function generateUlid(clock: ClockPort, prng: PrngPort): string {
  const ts = Math.trunc(clock.nowMs());
  if (!Number.isSafeInteger(ts) || ts < 0 || ts > 0xffff_ffff_ffff) {
    throw new RangeError(`Invalid ULID timestamp ms: ${ts}`);
  }

  // 48-bit timestamp -> 10 Crockford Base32 chars (MSB first)
  let t = BigInt(ts);
  const timeChars = new Array<string>(10);
  for (let i = 9; i >= 0; i--) {
    timeChars[i] = CROCKFORD[Number(t & 31n)]!;
    t >>= 5n;
  }

  // 80-bit randomness from three 32-bit PRNG draws -> 16 Crockford Base32 chars
  const r0 = BigInt(prng.nextU32() >>> 0);
  const r1 = BigInt(prng.nextU32() >>> 0);
  const r2 = BigInt(prng.nextU32() >>> 0);
  let rand80 = ((r0 << 48n) | (r1 << 16n) | (r2 >> 16n)) & ((1n << 80n) - 1n);

  const randChars = new Array<string>(16);
  for (let i = 15; i >= 0; i--) {
    randChars[i] = CROCKFORD[Number(rand80 & 31n)]!;
    rand80 >>= 5n;
  }

  return timeChars.join('') + randChars.join('');
}
