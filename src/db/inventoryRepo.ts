/**
 * Serial Units & Lot Health Repository (`02` §3.2, §3.3.3, §3.3.8).
 */
import type { CoolingClass, LotStatus, SerialState } from '../contracts/enums';
import { buildMultiRowPlaceholders, chunkMultiRowInsert, type DbClient } from './client';

export interface SerialUnitRow extends Record<string, unknown> {
  serial: string;
  gpu_uuid: string | null;
  sku_class: string;
  lot_id: string;
  vbios_int: number;
  cooling_class: CoolingClass;
  compat_bits: number;
  location_ref: string;
  state: SerialState;
  lineage_id: string;
  generation: number;
  ntf_count: number;
  card_suspect: number;
  first_install_at: number;
  burn_in_started_at: number;
  pending_intent: string | null;
  last_custody_ref: string | null;
  assets_object_id: string | null;
  version: number;
  updated_at: number;
  demo_batch_id: string | null;
}

export interface LotHealthRow extends Record<string, unknown> {
  sku_class: string;
  lot_id: string;
  n_eff: number;
  k_fail: number;
  p_mean_ppm: number;
  p_lo_ppm: number;
  p_hi_ppm: number;
  status: LotStatus;
  computed_at: number;
  override_by: string | null;
  override_reason: string | null;
  demo_batch_id: string | null;
}

export async function insertSerialUnitsBatch(db: DbClient, rows: readonly SerialUnitRow[]): Promise<void> {
  const prefix =
    'INSERT IGNORE INTO serial_unit (serial, gpu_uuid, sku_class, lot_id, vbios_int, cooling_class, compat_bits, location_ref, state, lineage_id, generation, ntf_count, card_suspect, first_install_at, burn_in_started_at, pending_intent, last_custody_ref, assets_object_id, version, updated_at, demo_batch_id) VALUES ';
  const chunks = chunkMultiRowInsert(prefix, rows, (r) => [
    r.serial,
    r.gpu_uuid,
    r.sku_class,
    r.lot_id,
    r.vbios_int,
    r.cooling_class,
    r.compat_bits,
    r.location_ref,
    r.state,
    r.lineage_id,
    r.generation,
    r.ntf_count,
    r.card_suspect,
    r.first_install_at,
    r.burn_in_started_at,
    r.pending_intent,
    r.last_custody_ref,
    r.assets_object_id,
    r.version,
    r.updated_at,
    r.demo_batch_id,
  ]);
  for (const ch of chunks) {
    await db.execute(prefix + buildMultiRowPlaceholders(ch.items.length, 21), ch.params);
  }
}

export async function getSerialUnit(db: DbClient, serial: string): Promise<SerialUnitRow | null> {
  const rows = await db.query<SerialUnitRow>(
    'SELECT serial, gpu_uuid, sku_class, lot_id, vbios_int, cooling_class, compat_bits, location_ref, state, lineage_id, generation, ntf_count, card_suspect, first_install_at, burn_in_started_at, pending_intent, last_custody_ref, assets_object_id, version, updated_at, demo_batch_id FROM serial_unit WHERE serial = ? LIMIT 1',
    [serial],
  );
  return rows[0] ?? null;
}

export async function getSerialByUuid(db: DbClient, gpuUuid: string): Promise<SerialUnitRow | null> {
  const rows = await db.query<SerialUnitRow>(
    'SELECT serial, gpu_uuid, sku_class, lot_id, vbios_int, cooling_class, compat_bits, location_ref, state, lineage_id, generation, ntf_count, card_suspect, first_install_at, burn_in_started_at, pending_intent, last_custody_ref, assets_object_id, version, updated_at, demo_batch_id FROM serial_unit WHERE gpu_uuid = ? LIMIT 1',
    [gpuUuid],
  );
  return rows[0] ?? null;
}

export async function listAvailableSpares(
  db: DbClient,
  skuClass?: string,
  limit = 1000,
): Promise<SerialUnitRow[]> {
  if (skuClass) {
    return db.queryLimited<SerialUnitRow>(
      "SELECT serial, gpu_uuid, sku_class, lot_id, vbios_int, cooling_class, compat_bits, location_ref, state, lineage_id, generation, ntf_count, card_suspect, first_install_at, burn_in_started_at, pending_intent, last_custody_ref, assets_object_id, version, updated_at, demo_batch_id FROM serial_unit WHERE state = 'SPARE_AVAIL' AND sku_class = ? AND pending_intent IS NULL ORDER BY serial ASC LIMIT ?",
      [skuClass],
      limit,
    );
  }
  return db.queryLimited<SerialUnitRow>(
    "SELECT serial, gpu_uuid, sku_class, lot_id, vbios_int, cooling_class, compat_bits, location_ref, state, lineage_id, generation, ntf_count, card_suspect, first_install_at, burn_in_started_at, pending_intent, last_custody_ref, assets_object_id, version, updated_at, demo_batch_id FROM serial_unit WHERE state = 'SPARE_AVAIL' AND pending_intent IS NULL ORDER BY serial ASC LIMIT ?",
    [],
    limit,
  );
}

/**
 * State-only `BENCH_IN` transition (`02` §3.3.3: `PULLED -> QUARANTINED`, location unchanged `bench:C`,
 * writes ZERO custody legs, executes single-statement CAS + audit entry by caller).
 */
export async function casBenchInSerial(
  db: DbClient,
  serial: string,
  expectedVersion: number,
  nowDbMs?: number,
): Promise<boolean> {
  const nowDb = nowDbMs ?? (await db.nowDbMs());
  const res = await db.execute(
    "UPDATE serial_unit SET state = 'QUARANTINED', version = version + 1, updated_at = ? WHERE serial = ? AND version = ? AND state = 'PULLED' AND pending_intent IS NULL",
    [nowDb, serial, expectedVersion],
  );
  return res.affectedRows === 1;
}

export async function markSerialCardSuspect(db: DbClient, serial: string, nowDbMs?: number): Promise<void> {
  const nowDb = nowDbMs ?? (await db.nowDbMs());
  await db.execute(
    'UPDATE serial_unit SET card_suspect = 1, version = version + 1, updated_at = ? WHERE serial = ?',
    [nowDb, serial],
  );
}

export async function incrementSerialNtfCount(db: DbClient, serial: string, nowDbMs?: number): Promise<void> {
  const nowDb = nowDbMs ?? (await db.nowDbMs());
  await db.execute(
    'UPDATE serial_unit SET ntf_count = ntf_count + 1, version = version + 1, updated_at = ? WHERE serial = ?',
    [nowDb, serial],
  );
}

export async function getLotHealth(
  db: DbClient,
  skuClass: string,
  lotId: string,
): Promise<LotHealthRow | null> {
  const rows = await db.query<LotHealthRow>(
    'SELECT sku_class, lot_id, n_eff, k_fail, p_mean_ppm, p_lo_ppm, p_hi_ppm, status, computed_at, override_by, override_reason, demo_batch_id FROM lot_health WHERE sku_class = ? AND lot_id = ? LIMIT 1',
    [skuClass, lotId],
  );
  return rows[0] ?? null;
}

/**
 * Upserts computed or human-overridden `lot_health` preserving sticky `QUARANTINED`/`RELEASED_OVERRIDE`
 * (`02` §3.3.8: automated recomputes with `override_by IS NULL` NEVER clear a sticky quarantine or override).
 */
export async function upsertLotHealth(db: DbClient, row: LotHealthRow): Promise<void> {
  await db.execute(
    "INSERT INTO lot_health (sku_class, lot_id, n_eff, k_fail, p_mean_ppm, p_lo_ppm, p_hi_ppm, status, computed_at, override_by, override_reason, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE n_eff = VALUES(n_eff), k_fail = VALUES(k_fail), p_mean_ppm = VALUES(p_mean_ppm), p_lo_ppm = VALUES(p_lo_ppm), p_hi_ppm = VALUES(p_hi_ppm), status = CASE WHEN lot_health.status IN ('QUARANTINED', 'RELEASED_OVERRIDE') AND VALUES(override_by) IS NULL THEN lot_health.status ELSE VALUES(status) END, computed_at = VALUES(computed_at), override_by = COALESCE(VALUES(override_by), lot_health.override_by), override_reason = COALESCE(VALUES(override_reason), lot_health.override_reason)",
    [
      row.sku_class,
      row.lot_id,
      row.n_eff,
      row.k_fail,
      row.p_mean_ppm,
      row.p_lo_ppm,
      row.p_hi_ppm,
      row.status,
      row.computed_at,
      row.override_by,
      row.override_reason,
      row.demo_batch_id,
    ],
  );
}

export async function listLotHealths(
  db: DbClient,
  filter?: { skuClass?: string; lotId?: string },
  limit = 500,
): Promise<LotHealthRow[]> {
  if (filter?.skuClass && filter?.lotId) {
    return db.queryLimited<LotHealthRow>(
      'SELECT sku_class, lot_id, n_eff, k_fail, p_mean_ppm, p_lo_ppm, p_hi_ppm, status, computed_at, override_by, override_reason, demo_batch_id FROM lot_health WHERE sku_class = ? AND lot_id = ? ORDER BY sku_class ASC, lot_id ASC LIMIT ?',
      [filter.skuClass, filter.lotId],
      limit,
    );
  }
  if (filter?.skuClass) {
    return db.queryLimited<LotHealthRow>(
      'SELECT sku_class, lot_id, n_eff, k_fail, p_mean_ppm, p_lo_ppm, p_hi_ppm, status, computed_at, override_by, override_reason, demo_batch_id FROM lot_health WHERE sku_class = ? ORDER BY sku_class ASC, lot_id ASC LIMIT ?',
      [filter.skuClass],
      limit,
    );
  }
  if (filter?.lotId) {
    return db.queryLimited<LotHealthRow>(
      'SELECT sku_class, lot_id, n_eff, k_fail, p_mean_ppm, p_lo_ppm, p_hi_ppm, status, computed_at, override_by, override_reason, demo_batch_id FROM lot_health WHERE lot_id = ? ORDER BY sku_class ASC, lot_id ASC LIMIT ?',
      [filter.lotId],
      limit,
    );
  }
  return db.queryLimited<LotHealthRow>(
    'SELECT sku_class, lot_id, n_eff, k_fail, p_mean_ppm, p_lo_ppm, p_hi_ppm, status, computed_at, override_by, override_reason, demo_batch_id FROM lot_health ORDER BY sku_class ASC, lot_id ASC LIMIT ?',
    [],
    limit,
  );
}
