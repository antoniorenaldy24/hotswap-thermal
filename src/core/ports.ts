/**
 * Pure core dependency-injection ports (`03_CORE_ENGINES.md` §4.0, INV-05).
 * Clock, PRNG, and Crypto are injected; `PURE_HASH_PORT` provides a zero-dependency
 * synchronous FIPS 180-4 SHA-256 default usable in both Forge functions and Browser Workers.
 */
import type { ClockPort, PrngPort } from './ulid';
import { bytesToHex, sha256Bytes, utf8ToBytes } from './sha256';

export type { ClockPort, PrngPort };

export interface HashPort {
  sha256(bytes: Uint8Array): Uint8Array;
}

export interface Ed25519VerifyPort {
  ed25519Verify(publicKeyB64Url: string, message: Uint8Array, signatureB64Url: string): boolean;
}

export interface Ed25519SignPort {
  ed25519Sign(privateKeyRef: string, message: Uint8Array): string;
}

export interface CryptoPort extends HashPort, Ed25519VerifyPort {
  ed25519Sign?: (privateKeyRef: string, message: Uint8Array) => string;
}

export const PURE_HASH_PORT: HashPort = {
  sha256: sha256Bytes,
};

export function sha256Hex(data: Uint8Array | string, hashPort: HashPort = PURE_HASH_PORT): string {
  const bytes = typeof data === 'string' ? utf8ToBytes(data) : data;
  return bytesToHex(hashPort.sha256(bytes));
}

/** Strict ASCII code-unit comparator (never localeCompare — guarantees INV-05 determinism). */
export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
