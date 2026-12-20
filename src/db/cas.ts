/**
 * Generic Optimistic Compare-And-Swap Protocol (`02_DATA_STATE_CONCURRENCY.md` §3.4 P-CAS).
 * Retries up to 3 times on 0 affectedRows with 10–60 ms jitter, then raises `E_CONFLICT_CAS`.
 */
import { HotswapError } from '../contracts/errors';
import type { PrngPort } from '../core/ulid';

export const DEFAULT_CAS_MAX_RETRIES = 3;
export const DEFAULT_CAS_JITTER_MIN_MS = 10;
export const DEFAULT_CAS_JITTER_MAX_MS = 60;

export interface RetrySleepOptions {
  maxRetries?: number;
  minJitterMs?: number;
  maxJitterMs?: number;
  prng?: PrngPort;
  sleep?: (ms: number) => Promise<void>;
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function computeJitterMs(
  minMs: number,
  maxMs: number,
  prng?: PrngPort,
): number {
  const span = Math.max(0, maxMs - minMs);
  if (span === 0) return minMs;
  const draw = prng ? (prng.nextU32() % (span + 1)) : Math.floor(Math.random() * (span + 1));
  return minMs + draw;
}

export type CasAttemptOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason?: string };

/**
 * Executes a single-statement CAS operation with bounded retry + jitter (`02` §3.4 P-CAS).
 * The caller's `attemptFn` MUST re-read, re-validate, and attempt the guarded UPDATE on each call.
 */
export async function runWithCasRetry<T>(
  label: string,
  attemptFn: (attempt: number) => Promise<CasAttemptOutcome<T>>,
  options: RetrySleepOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_CAS_MAX_RETRIES;
  const minJitterMs = options.minJitterMs ?? DEFAULT_CAS_JITTER_MIN_MS;
  const maxJitterMs = options.maxJitterMs ?? DEFAULT_CAS_JITTER_MAX_MS;
  const sleep = options.sleep ?? defaultSleep;

  let lastReason = 'version mismatch';

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await attemptFn(attempt);
    if (res.ok) {
      return res.value;
    }
    if (res.reason) lastReason = res.reason;
    if (attempt < maxRetries) {
      const waitMs = computeJitterMs(minJitterMs, maxJitterMs, options.prng);
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    }
  }

  throw new HotswapError(
    'E_CONFLICT_CAS',
    `CAS conflict on ${label} after ${maxRetries + 1} attempts: ${lastReason}`,
  );
}
