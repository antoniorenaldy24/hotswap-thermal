/**
 * Security, Config, Validator Heartbeat, P-IDEMP, Nonces, Integrity Findings (`open_marker`),
 * Audit Log & Demo Isolation Repository (`02` §3.2 & §3.6, `06` §7.3, T-DB-28).
 */
import type { IntegrityFindingKind } from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import { sha256Hex } from '../core/ports';
import { buildInPlaceholders, type DbClient } from './client';

export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;

export async function getAppConfig(db: DbClient, cfgKey: string): Promise<string | null> {
  const rows = await db.query<{ cfg_value: string }>(
    'SELECT cfg_value FROM app_config WHERE cfg_key = ? LIMIT 1',
    [cfgKey],
  );
  return rows[0] !== undefined ? String(rows[0].cfg_value) : null;
}

export async function setAppConfig(
  db: DbClient,
  cfgKey: string,
  cfgValue: string,
  updatedBy: string,
  nowDbOverride?: number,
): Promise<void> {
  const nowDb = nowDbOverride ?? (await db.nowDbMs());
  await db.execute(
    'INSERT INTO app_config (cfg_key, cfg_value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE cfg_value = VALUES(cfg_value), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)',
    [cfgKey, cfgValue, nowDb, updatedBy],
  );
}

/**
 * Passive workflow validator heartbeat (`06` §7.3, H4-P4): < 20 ms single upsert (2 SQL statements total).
 */
export async function recordValidatorHeartbeat(db: DbClient, issueKey: string): Promise<void> {
  const nowDb = await db.nowDbMs();
  await setAppConfig(
    db,
    'validator.lastSeen',
    JSON.stringify({ issueKey, at: nowDb }),
    'system:validator',
    nowDb,
  );
}

/** Single-use webhook nonce insert (`02` §3.2, D9): returns `true` if fresh, `false` on replay. */
export async function consumeWebhookNonce(
  db: DbClient,
  nonceHash: string,
  keyId: string,
  expiresAtMs: number,
): Promise<boolean> {
  const res = await db.execute(
    'INSERT IGNORE INTO webhook_nonce (nonce_hash, key_id, expires_at) VALUES (?, ?, ?)',
    [nonceHash, keyId, expiresAtMs],
  );
  return res.affectedRows === 1;
}

/**
 * P-IDEMP hash & lookup/store (`02` §3.4 P-IDEMP):
 * `idem_hash = SHA-256(tool | accountId | idempotencyKey)`.
 */
export function computeIdempotencyHash(tool: string, accountId: string, idempotencyKey: string): string {
  return sha256Hex(`${tool}|${accountId}|${idempotencyKey}`);
}

export async function getIdempotencyRecord(
  db: DbClient,
  idemHash: string,
  nowDbMs?: number,
): Promise<string | null> {
  const nowDb = nowDbMs ?? (await db.nowDbMs());
  const rows = await db.query<{ response_json: string }>(
    'SELECT response_json FROM idempotency_record WHERE idem_hash = ? AND expires_at > ? LIMIT 1',
    [idemHash, nowDb],
  );
  return rows[0] !== undefined ? String(rows[0].response_json) : null;
}

export async function putIdempotencyRecord(
  db: DbClient,
  params: { idemHash: string; tool: string; responseJson: string; ttlMs?: number; nowDbMs?: number },
): Promise<void> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const expiresAt = nowDb + (params.ttlMs ?? IDEMPOTENCY_TTL_MS);
  await db.execute(
    'INSERT IGNORE INTO idempotency_record (idem_hash, tool, response_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    [params.idemHash, params.tool, params.responseJson, nowDb, expiresAt],
  );
}

/**
 * Opens an `integrity_finding` deduplicated by `uk_kind_subject_open (kind, subject_ref, open_marker)`.
 * `open_marker = 1` when OPEN, `NULL` when RESOLVED — so the same `(kind, subject_ref)` can be
 * resolved and re-opened cleanly multiple times without colliding (`T-DB-28`).
 */
export async function openIntegrityFinding(
  db: DbClient,
  params: {
    findingId: string;
    kind: IntegrityFindingKind;
    subjectRef: string;
    severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
    detailsJson: string;
    demoBatchId?: string | null;
    nowDbMs?: number;
  },
): Promise<{ opened: boolean }> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const res = await db.execute(
    "INSERT IGNORE INTO integrity_finding (finding_id, kind, subject_ref, severity, status, open_marker, details_json, detected_at, resolved_at, resolved_by, demo_batch_id) VALUES (?, ?, ?, ?, 'OPEN', 1, ?, ?, 0, NULL, ?)",
    [
      params.findingId,
      params.kind,
      params.subjectRef,
      params.severity,
      params.detailsJson,
      nowDb,
      params.demoBatchId ?? null,
    ],
  );
  return { opened: res.affectedRows === 1 };
}

export async function resolveIntegrityFinding(
  db: DbClient,
  findingId: string,
  resolvedBy: string,
  nowDbMs?: number,
): Promise<boolean> {
  const nowDb = nowDbMs ?? (await db.nowDbMs());
  const res = await db.execute(
    "UPDATE integrity_finding SET status = 'RESOLVED', open_marker = NULL, resolved_at = ?, resolved_by = ? WHERE finding_id = ? AND status = 'OPEN'",
    [nowDb, resolvedBy, findingId],
  );
  return res.affectedRows === 1;
}

export async function insertAuditLog(
  db: DbClient,
  params: {
    auditId: string;
    actorAaid: string;
    action: string;
    subject: string;
    detailsJson: string;
    nowDbMs?: number;
  },
): Promise<void> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  await db.execute(
    'INSERT INTO audit_log (audit_id, actor_aaid, action, subject, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [params.auditId, params.actorAaid, params.action, params.subject, params.detailsJson, nowDb],
  );
}

/** Demo seed collision & active-batch guard (`02` §3.6, INV-12). */
export async function assertDemoSeedSafe(
  db: DbClient,
  halls: readonly string[],
  extra?: {
    cageIds?: readonly string[];
    chassisTypes?: readonly string[];
    skuClasses?: readonly string[];
  },
): Promise<void> {
  const active = await db.query<{ batch_id: string }>(
    "SELECT batch_id FROM demo_batch WHERE status IN ('SEEDING', 'ACTIVE') LIMIT 1",
  );
  if (active.length > 0) {
    throw new HotswapError('E_SEED_ACTIVE', `Demo batch ${active[0]!.batch_id} is already active`);
  }

  for (const hall of halls) {
    const collision = await db.query<{ slot_path: string }>(
      'SELECT slot_path FROM topo_slot WHERE slot_path LIKE ? AND demo_batch_id IS NULL LIMIT 1',
      [`${hall}.%`],
    );
    if (collision.length > 0) {
      throw new HotswapError(
        'E_SEED_COLLISION',
        `Non-demo slot ${collision[0]!.slot_path} already exists in hall ${hall}`,
      );
    }
  }

  if (extra?.cageIds && extra.cageIds.length > 0) {
    const cageCol = await db.query<{ cage_id: string }>(
      `SELECT cage_id FROM spare_cage WHERE cage_id IN ${buildInPlaceholders(extra.cageIds.length)} AND demo_batch_id IS NULL LIMIT 1`,
      [...extra.cageIds],
    );
    if (cageCol.length > 0) {
      throw new HotswapError(
        'E_SEED_COLLISION',
        `Non-demo spare_cage ${cageCol[0]!.cage_id} collides with demo seed`,
      );
    }
  }

  if (extra?.chassisTypes && extra.chassisTypes.length > 0) {
    const chCol = await db.query<{ chassis_type: string }>(
      `SELECT chassis_type FROM chassis_profile WHERE chassis_type IN ${buildInPlaceholders(extra.chassisTypes.length)} AND demo_batch_id IS NULL LIMIT 1`,
      [...extra.chassisTypes],
    );
    if (chCol.length > 0) {
      throw new HotswapError(
        'E_SEED_COLLISION',
        `Non-demo chassis_profile ${chCol[0]!.chassis_type} collides with demo seed`,
      );
    }
  }

  if (extra?.skuClasses && extra.skuClasses.length > 0) {
    const skuCol = await db.query<{ sku_class: string }>(
      `SELECT sku_class FROM sku_profile WHERE sku_class IN ${buildInPlaceholders(extra.skuClasses.length)} AND demo_batch_id IS NULL LIMIT 1`,
      [...extra.skuClasses],
    );
    if (skuCol.length > 0) {
      throw new HotswapError(
        'E_SEED_COLLISION',
        `Non-demo sku_profile ${skuCol[0]!.sku_class} collides with demo seed`,
      );
    }
  }
}

export async function getLlmCache(
  db: DbClient,
  factDigest: string,
  kind: string,
): Promise<{ output: string; model: string } | null> {
  const rows = await db.query<{ output: string; model: string }>(
    'SELECT output, model FROM llm_cache WHERE fact_digest = ? AND kind = ? LIMIT 1',
    [factDigest, kind],
  );
  return rows[0] ? { output: String(rows[0].output), model: String(rows[0].model) } : null;
}

export async function putLlmCache(
  db: DbClient,
  params: { factDigest: string; kind: string; output: string; model: string; nowDbMs?: number },
): Promise<void> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  await db.execute(
    'INSERT IGNORE INTO llm_cache (fact_digest, kind, output, model, created_at) VALUES (?, ?, ?, ?, ?)',
    [params.factDigest, params.kind, params.output, params.model, nowDb],
  );
}
