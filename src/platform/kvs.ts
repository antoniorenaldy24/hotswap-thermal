/**
 * `@forge/kvs` Adapter, Typed Configuration, Dual-Key HMAC Rotation & Ed25519 Signing Key Custody
 * (`02` §3.5, `04` §5.8, `06` §7.2).
 */
import { kvs } from '@forge/kvs';
import { z } from 'zod';
import type { NetboxTargetKind, SpareCapMode } from '../contracts/enums';
import { NetboxTargetKindSchema, SpareCapModeSchema } from '../contracts/enums';
import { buildNetboxBundleSignPayload } from '../core/custodyCrypto';
import {
  generateEd25519KeyPair,
  generateHmacSecret,
  signEd25519,
} from './crypto';

export const CONFIG_V1_KEY = 'config:v1';
export const LLM_MODEL_CACHE_KEY = 'llm:model:v1';
export const LLM_BACKOFF_KEY = 'llm:backoff:v1';
export const CAPABILITY_PROBE_CACHE_KEY = 'probe:capabilities:v1';
export const HMAC_GRACE_WINDOW_MS = 7 * 86_400_000; // 7 days (`04` §5.8)

export const AppConfigV1Schema = z.object({
  v: z.literal(1).default(1),
  opsProjectKey: z.string().min(1).max(32).optional(),
  serviceDeskId: z.string().min(1).max(32).optional(),
  waveRequestTypeId: z.string().min(1).max(32).optional(),
  jsmAvailable: z.boolean().default(true),
  assetsWriteBack: z.boolean().default(false),
  assetsWorkspaceId: z.string().min(1).max(128).optional(),
  netboxTargetKind: NetboxTargetKindSchema.default('MODULE'),
  swapPowerOnWindowMin: z.number().int().min(1).max(1440).default(30),
  idleRateCentsGpuHr: z.number().int().min(0).default(100),
  xid63EscalateThreshold: z.number().int().min(2).max(20).default(3),
  burnInSoakHours: z.number().int().min(1).max(168).default(24),
  burnInAllowedSkips: z.array(z.string().min(1).max(128)).default([]),
  rmaDefaultRemedy: z
    .string()
    .min(1)
    .max(500)
    .default('advance replacement from a different manufacturing lot, or credit'),
  custodyMinRetentionDays: z.number().int().min(1).max(3650).default(180),
  custodyPruneAtQuotaPct: z.number().int().min(10).max(99).default(70),
  hmacCurrentKeyId: z.string().min(1).max(64).optional(),
  hmacPreviousKeyId: z.string().min(1).max(64).optional(),
  hmacPreviousValidUntil: z.number().int().min(0).default(0),
  custodyActiveKeyId: z.string().min(1).max(64).optional(),
  bridgeActiveKeyId: z.string().min(1).max(64).optional(),
  driftDeltasViaMcpOnlyConfirmed: z.boolean().default(false),
  rovoDisabledOverride: z.boolean().default(false),
  dispatchHoldTtlMin: z.number().int().min(5).max(1440).default(30),
  singleAdminDemoMode: z.boolean().default(false),
});
export type AppConfigV1 = z.infer<typeof AppConfigV1Schema>;

export interface UserPrefsV1 {
  spareCapMode: SpareCapMode;
}

export interface KvsPort {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  getSecret<T = unknown>(key: string): Promise<T | undefined>;
  setSecret<T = unknown>(key: string, value: T): Promise<void>;
  deleteSecret(key: string): Promise<void>;
}

export function createForgeKvsPort(): KvsPort {
  return {
    get: <T = unknown>(key: string) => kvs.get<T>(key),
    set: <T = unknown>(key: string, value: T) => kvs.set(key, value),
    delete: (key: string) => kvs.delete(key),
    getSecret: <T = unknown>(key: string) => kvs.getSecret<T>(key),
    setSecret: <T = unknown>(key: string, value: T) => kvs.setSecret(key, value),
    deleteSecret: (key: string) => kvs.deleteSecret(key),
  };
}

/** Pure in-memory KVS double for unit/integration tests. */
export function createMemoryKvsPort(initial?: {
  values?: Record<string, unknown>;
  secrets?: Record<string, unknown>;
}): KvsPort & { values: Map<string, unknown>; secrets: Map<string, unknown> } {
  const values = new Map<string, unknown>(Object.entries(initial?.values ?? {}));
  const secrets = new Map<string, unknown>(Object.entries(initial?.secrets ?? {}));
  return {
    values,
    secrets,
    async get<T = unknown>(key: string) {
      return values.get(key) as T | undefined;
    },
    async set<T = unknown>(key: string, value: T) {
      values.set(key, value);
    },
    async delete(key: string) {
      values.delete(key);
    },
    async getSecret<T = unknown>(key: string) {
      return secrets.get(key) as T | undefined;
    },
    async setSecret<T = unknown>(key: string, value: T) {
      secrets.set(key, value);
    },
    async deleteSecret(key: string) {
      secrets.delete(key);
    },
  };
}

export function hmacSecretKey(keyId: string): string {
  return `hmac:${keyId}`;
}

export function custodyPrivateSecretKey(keyId: string): string {
  return `sk:custody:${keyId}`;
}

export function bridgePrivateSecretKey(keyId: string): string {
  return `sk:bridge:${keyId}`;
}

export async function getAppConfigV1(port: KvsPort): Promise<AppConfigV1 | null> {
  const raw = await port.get<unknown>(CONFIG_V1_KEY);
  if (raw === undefined || raw === null) return null;
  const parsed = AppConfigV1Schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function saveAppConfigV1(
  port: KvsPort,
  patch: Partial<AppConfigV1>,
): Promise<AppConfigV1> {
  const existing = (await getAppConfigV1(port)) ?? AppConfigV1Schema.parse({});
  const next = AppConfigV1Schema.parse({ ...existing, ...patch, v: 1 });
  await port.set(CONFIG_V1_KEY, next);
  return next;
}

export async function getUserSpareCapMode(port: KvsPort, accountId: string): Promise<SpareCapMode> {
  const raw = await port.get<unknown>(`prefs:${accountId}`);
  if (raw && typeof raw === 'object' && 'spareCapMode' in raw) {
    const parsed = SpareCapModeSchema.safeParse((raw as { spareCapMode?: unknown }).spareCapMode);
    if (parsed.success) return parsed.data;
  }
  return 'HARD_STALL';
}

export async function setUserSpareCapMode(
  port: KvsPort,
  accountId: string,
  mode: SpareCapMode,
): Promise<void> {
  const valid = SpareCapModeSchema.parse(mode);
  await port.set(`prefs:${accountId}`, { spareCapMode: valid } satisfies UserPrefsV1);
}

/**
 * Dual-key HMAC rotation (`04` §5.8, `06` §7.2):
 * 1. Generates 32 random bytes stored under `kvs.setSecret('hmac:<newKeyId>')`.
 * 2. Promotes `previous <- current` valid for 7 days, sets `current <- newKeyId`.
 * 3. Returns the secret ONCE for the admin wizard; never retrievable via resolvers again.
 */
export async function rotateHmacSecret(
  port: KvsPort,
  newKeyId: string,
  nowMs: number,
): Promise<{
  keyId: string;
  secretOnce: string;
  previousKeyId: string | null;
  previousValidUntil: number;
}> {
  const existing = (await getAppConfigV1(port)) ?? AppConfigV1Schema.parse({});
  const secretOnce = generateHmacSecret();
  await port.setSecret(hmacSecretKey(newKeyId), secretOnce);

  const previousKeyId = existing.hmacCurrentKeyId ?? null;
  const previousValidUntil = previousKeyId ? nowMs + HMAC_GRACE_WINDOW_MS : 0;

  await saveAppConfigV1(port, {
    hmacCurrentKeyId: newKeyId,
    hmacPreviousKeyId: previousKeyId ?? undefined,
    hmacPreviousValidUntil: previousValidUntil,
  });

  return {
    keyId: newKeyId,
    secretOnce,
    previousKeyId,
    previousValidUntil,
  };
}

/**
 * Resolves an active webtrigger HMAC secret by `keyId` enforcing the dual-key window (`04` §5.8 step 3).
 */
export async function resolveActiveHmacSecret(
  port: KvsPort,
  keyId: string,
  nowMs: number,
): Promise<string | null> {
  const cfg = await getAppConfigV1(port);
  if (!cfg) return null;
  const isCurrent = cfg.hmacCurrentKeyId === keyId;
  const isValidPrev =
    cfg.hmacPreviousKeyId === keyId &&
    cfg.hmacPreviousValidUntil > 0 &&
    nowMs < cfg.hmacPreviousValidUntil;
  if (!isCurrent && !isValidPrev) return null;

  const secret = await port.getSecret<string>(hmacSecretKey(keyId));
  return typeof secret === 'string' && secret.length > 0 ? secret : null;
}

/**
 * Generates and persists a new Ed25519 keypair in KVS (`sk:custody:<id>` or `sk:bridge:<id>`).
 * Private key NEVER leaves this module; only `keyId` and `publicKeySpkiB64Url` are returned (`06` §7.2).
 */
export async function createAndStoreSigningKey(
  port: KvsPort,
  purpose: 'CUSTODY' | 'BRIDGE',
  keyId: string,
): Promise<{ keyId: string; purpose: 'CUSTODY' | 'BRIDGE'; publicKeySpkiB64Url: string; previousKeyId: string | null }> {
  const existing = (await getAppConfigV1(port)) ?? AppConfigV1Schema.parse({});
  const pair = generateEd25519KeyPair();
  const secretKey =
    purpose === 'CUSTODY' ? custodyPrivateSecretKey(keyId) : bridgePrivateSecretKey(keyId);
  await port.setSecret(secretKey, pair.privateKeyPkcs8B64);

  const previousKeyId =
    purpose === 'CUSTODY'
      ? (existing.custodyActiveKeyId ?? null)
      : (existing.bridgeActiveKeyId ?? null);

  await saveAppConfigV1(
    port,
    purpose === 'CUSTODY' ? { custodyActiveKeyId: keyId } : { bridgeActiveKeyId: keyId },
  );

  return {
    keyId,
    purpose,
    publicKeySpkiB64Url: pair.publicKeySpkiB64Url,
    previousKeyId,
  };
}

export interface KvsSignerPort {
  /** Matches `CustodyRootSignerPort.signRoot` directly for seamless injection into `P-APPEND`/`P-MOVE`. */
  signRoot(payload: Uint8Array): Promise<{ sigB64: string; keyId: string } | null>;
  signCustodySealPayload(payload: Uint8Array): Promise<{ keyId: string; signatureB64: string } | null>;
  signNetboxBundle(bundleSha256Hex: string): Promise<{ keyId: string; signatureB64: string } | null>;
  /** Signs `HOTSWAP-AGENT-RECEIPT-v1` payloads using active custody Ed25519 key (<= 1 KVS read via per-invocation cache, I-MCP-3). */
  signAgentReceipt(payload: Uint8Array): Promise<{ keyId: string; signatureB64: string } | null>;
}

/**
 * Creates a fail-graceful Ed25519 signer backed by KVS secrets (`02` §3.5, `06` §7.5, `I-MCP-3`).
 * Caches active custody private key per invocation instance so signing receipts adds at most 1 KVS read.
 */
export function createKvsSigner(port: KvsPort): KvsSignerPort {
  let cachedCustodyKey: { keyId: string; priv: string } | null | undefined;

  const loadCustodyKey = async (): Promise<{ keyId: string; priv: string } | null> => {
    if (cachedCustodyKey !== undefined) return cachedCustodyKey;
    try {
      const cfg = await getAppConfigV1(port);
      const keyId = cfg?.custodyActiveKeyId;
      if (!keyId) {
        cachedCustodyKey = null;
        return null;
      }
      const priv = await port.getSecret<string>(custodyPrivateSecretKey(keyId));
      if (typeof priv !== 'string' || priv.length === 0) {
        cachedCustodyKey = null;
        return null;
      }
      cachedCustodyKey = { keyId, priv };
      return cachedCustodyKey;
    } catch {
      return null;
    }
  };

  return {
    async signRoot(payload) {
      try {
        const k = await loadCustodyKey();
        if (!k) return null;
        return { keyId: k.keyId, sigB64: signEd25519(k.priv, payload) };
      } catch {
        return null;
      }
    },

    async signCustodySealPayload(payload) {
      try {
        const k = await loadCustodyKey();
        if (!k) return null;
        return { keyId: k.keyId, signatureB64: signEd25519(k.priv, payload) };
      } catch {
        return null;
      }
    },

    async signAgentReceipt(payload) {
      try {
        const k = await loadCustodyKey();
        if (!k) return null;
        return { keyId: k.keyId, signatureB64: signEd25519(k.priv, payload) };
      } catch {
        return null;
      }
    },

    async signNetboxBundle(canonicalPatchBody) {
      try {
        const cfg = await getAppConfigV1(port);
        const keyId = cfg?.bridgeActiveKeyId;
        if (!keyId) return null;
        const priv = await port.getSecret<string>(bridgePrivateSecretKey(keyId));
        if (typeof priv !== 'string' || priv.length === 0) return null;
        const payload = buildNetboxBundleSignPayload(canonicalPatchBody);
        return { keyId, signatureB64: signEd25519(priv, payload) };
      } catch {
        return null;
      }
    },
  };
}

export type { NetboxTargetKind };
