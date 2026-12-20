/**
 * Platform Cryptography, Webtrigger HMAC, Secret Redaction & CSV Safety (`02` §3.5, `04` §5.8, `06` §7.1–7.2).
 * Uses Node.js built-in `node:crypto` only (zero external egress, INV-01).
 */
import crypto from 'node:crypto';
import type { PrngPort } from '../core/ulid';

export const WEBTRIGGER_HMAC_DOMAIN = 'HOTSWAP-WT-v1';
export const WEBTRIGGER_MAX_SKEW_SEC = 300;
export const WEBTRIGGER_NONCE_TTL_MS = 900_000;
export const WEBTRIGGER_MAX_BODY_BYTES = 262_144; // 256 KiB

export interface GeneratedEd25519KeyPair {
  privateKeyPkcs8B64: string;
  publicKeySpkiB64Url: string;
}

export function toBase64Url(buf: Uint8Array): string {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function fromBase64Url(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

/** Generates an Ed25519 keypair in-function (`02` §3.5). Private key is PKCS#8 DER base64; public key is SPKI DER base64url. */
export function generateEd25519KeyPair(): GeneratedEd25519KeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privDer = privateKey.export({ format: 'der', type: 'pkcs8' });
  const pubDer = publicKey.export({ format: 'der', type: 'spki' });
  return {
    privateKeyPkcs8B64: Buffer.from(privDer).toString('base64'),
    publicKeySpkiB64Url: toBase64Url(pubDer),
  };
}

/** Signs arbitrary bytes with a PKCS#8 DER base64 Ed25519 private key, returning base64url (no padding). */
export function signEd25519(privateKeyPkcs8B64: string, message: Uint8Array | string): string {
  const keyObj = crypto.createPrivateKey({
    key: Buffer.from(privateKeyPkcs8B64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const payload = typeof message === 'string' ? Buffer.from(message, 'utf8') : Buffer.from(message);
  const sig = crypto.sign(null, payload, keyObj);
  return toBase64Url(sig);
}

/** Verifies an Ed25519 base64url signature against an SPKI DER base64url public key. */
export function verifyEd25519(
  publicKeySpkiB64Url: string,
  message: Uint8Array | string,
  signatureB64Url: string,
): boolean {
  try {
    const keyObj = crypto.createPublicKey({
      key: fromBase64Url(publicKeySpkiB64Url),
      format: 'der',
      type: 'spki',
    });
    const payload = typeof message === 'string' ? Buffer.from(message, 'utf8') : Buffer.from(message);
    const sig = fromBase64Url(signatureB64Url);
    if (sig.length !== 64) return false;
    return crypto.verify(null, payload, keyObj, sig);
  } catch {
    return false;
  }
}

/** Generates a cryptographically strong 32-byte base64url HMAC secret (`04` §5.8). */
export function generateHmacSecret(): string {
  return toBase64Url(crypto.randomBytes(32));
}

export function createCryptoPrngPort(): PrngPort {
  return {
    nextU32(): number {
      return crypto.randomBytes(4).readUInt32BE(0);
    },
  };
}

export function sha256HexNode(input: string | Uint8Array): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export interface WebtriggerMacInput {
  keyId: string;
  timestampSec: string | number;
  nonce: string;
  triggerKey: string;
  rawBody: string;
}

/**
 * Computes canonical webtrigger HMAC-SHA256 signature (`04` §5.8):
 * `v1=<hex(HMAC-SHA256(secret, "HOTSWAP-WT-v1\n" + keyId + "\n" + ts + "\n" + nonce + "\n" + triggerKey + "\n" + hex(SHA-256(rawBody))))>`
 */
export function computeWebtriggerSignature(secret: string, input: WebtriggerMacInput): string {
  const bodySha = sha256HexNode(input.rawBody);
  const canonical = [
    WEBTRIGGER_HMAC_DOMAIN,
    input.keyId,
    String(input.timestampSec),
    input.nonce,
    input.triggerKey,
    bodySha,
  ].join('\n');
  const hex = crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(canonical, 'utf8').digest('hex');
  return `v1=${hex}`;
}

/** Constant-time HMAC verification (`04` §5.8 step 4). */
export function verifyWebtriggerSignature(
  secret: string,
  input: WebtriggerMacInput,
  providedSignature: string,
): boolean {
  if (!/^v1=[0-9a-f]{64}$/i.test(providedSignature)) return false;
  const expected = computeWebtriggerSignature(secret, input).toLowerCase();
  const actual = providedSignature.toLowerCase();
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Computes `sha256(keyId|nonce)` for `webhook_nonce` replay detection (`04` §5.8 step 5). */
export function computeWebhookNonceHash(keyId: string, nonce: string): string {
  return sha256HexNode(`${keyId}|${nonce}`);
}

const SECRET_KEY_RE = /secret|token|sk:|hmac/i;

/**
 * Deeply redacts any object entry whose key matches `/secret|token|sk:|hmac/i` (`06` §7.2).
 * Safe against circular references.
 */
export function redactSecretsForLog(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (/(?:sk:custody:|sk:bridge:|hmac:)/i.test(value)) {
      return '[REDACTED]';
    }
    return value;
  }
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsForLog(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactSecretsForLog(v, seen);
    }
  }
  return out;
}

/**
 * CSV formula-injection guard (`06` §7.1 Exports (CSV), T-SEC):
 * Prefixes a single quote `'` on any string cell whose leading character (or first non-whitespace char)
 * is one of `=`, `+`, `-`, `@`, `\t`, `\r`, then RFC 4180 quotes as needed.
 */
export function sanitizeCsvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str) || /^\s+[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatCsvRow(cells: ReadonlyArray<string | number | boolean | null | undefined>): string {
  return cells.map(sanitizeCsvCell).join(',');
}
