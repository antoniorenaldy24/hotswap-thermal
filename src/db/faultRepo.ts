/**
 * Fault Events Repository & P-FAULT Outbox (`02` §3.4 P-FAULT, `03` §4.1.1 L12 occupancy-scoped XID:63).
 */
import type { FaultAxis, FaultPolicy, IngestChannel, ObservedSrc } from '../contracts/enums';
import type { DbClient } from './client';

export interface FaultEventRow extends Record<string, unknown> {
  dedupe_hash: string;
  event_id: string;
  slot_path: string;
  serial: string | null;
  gpu_uuid: string | null;
  signal_code: string;
  xid_code: number | null;
  fault_axis: FaultAxis;
  policy: FaultPolicy;
  observed_at: number;
  observed_src: ObservedSrc;
  ingest_channel: IngestChannel;
  raw_excerpt: string | null;
  reporter: string | null;
  applied_at: number;
  demo_batch_id: string | null;
}

/**
 * P-FAULT step 1: `INSERT IGNORE fault_event` (`02` §3.4).
 * Returns `{ inserted: true }` on new event or `{ inserted: false }` on duplicate dedupe_hash.
 */
export async function insertFaultEventIgnore(
  db: DbClient,
  row: FaultEventRow,
): Promise<{ inserted: boolean }> {
  const res = await db.execute(
    'INSERT IGNORE INTO fault_event (dedupe_hash, event_id, slot_path, serial, gpu_uuid, signal_code, xid_code, fault_axis, policy, observed_at, observed_src, ingest_channel, raw_excerpt, reporter, applied_at, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      row.dedupe_hash,
      row.event_id,
      row.slot_path,
      row.serial,
      row.gpu_uuid,
      row.signal_code,
      row.xid_code,
      row.fault_axis,
      row.policy,
      row.observed_at,
      row.observed_src,
      row.ingest_channel,
      row.raw_excerpt,
      row.reporter,
      row.applied_at,
      row.demo_batch_id,
    ],
  );
  return { inserted: res.affectedRows === 1 };
}

/** P-FAULT step 3: mark fault applied idempotently. */
export async function markFaultEventApplied(
  db: DbClient,
  dedupeHash: string,
  appliedAtMs?: number,
): Promise<boolean> {
  const nowDb = appliedAtMs ?? (await db.nowDbMs());
  const res = await db.execute(
    'UPDATE fault_event SET applied_at = ? WHERE dedupe_hash = ? AND applied_at = 0',
    [nowDb, dedupeHash],
  );
  return res.affectedRows === 1;
}

/** Queries unapplied fault events older than `cutoffMs` for P-REAPER retry. */
export async function listUnappliedFaultEvents(
  db: DbClient,
  olderThanMs: number,
  limit = 100,
): Promise<FaultEventRow[]> {
  return db.queryLimited<FaultEventRow>(
    'SELECT dedupe_hash, event_id, slot_path, serial, gpu_uuid, signal_code, xid_code, fault_axis, policy, observed_at, observed_src, ingest_channel, raw_excerpt, reporter, applied_at, demo_batch_id FROM fault_event WHERE applied_at = 0 AND observed_at <= ? ORDER BY observed_at ASC LIMIT ?',
    [olderThanMs],
    limit,
  );
}

/** Bad-Bay rolling window query (`idx_slot_axis_time`, `03` §4.2.1). */
export async function listSlotHwEventsInWindow(
  db: DbClient,
  slotPath: string,
  afterMs: number,
  upToMs: number,
  limit = 500,
): Promise<Array<Pick<FaultEventRow, 'serial' | 'fault_axis' | 'signal_code' | 'observed_at'>>> {
  return db.queryLimited<Pick<FaultEventRow, 'serial' | 'fault_axis' | 'signal_code' | 'observed_at'>>(
    "SELECT serial, fault_axis, signal_code, observed_at FROM fault_event WHERE slot_path = ? AND fault_axis = 'SLOT_HW' AND observed_at > ? AND observed_at <= ? ORDER BY observed_at ASC LIMIT ?",
    [slotPath, afterMs, upToMs],
    limit,
  );
}

/**
 * Exact occupancy-scoped `XID:63` count SQL (`03_CORE_ENGINES.md` §4.1.1 L12):
 * Query 1 (`idx_serial_time`) + Query 2 (`idx_slot_axis_time` floored at `max(t30d, tInst)`).
 */
export async function countOccupancyScopedXid63(
  db: DbClient,
  params: {
    slotPath: string;
    currentSerial: string | null;
    occupantInstalledAtMs: number;
    t30dMs: number;
  },
): Promise<{ serialCount: number; unattributedCount: number; total: number }> {
  let serialCount = 0;
  if (params.currentSerial !== null) {
    const r1 = await db.query<{ cnt: number | string }>(
      "SELECT COUNT(*) AS cnt FROM fault_event WHERE serial = ? AND signal_code = 'XID:63' AND observed_at >= ?",
      [params.currentSerial, params.t30dMs],
    );
    serialCount = Number(r1[0]?.cnt ?? 0);
  }

  const floorMs = Math.max(params.t30dMs, params.occupantInstalledAtMs);
  const r2 = await db.query<{ cnt: number | string }>(
    "SELECT COUNT(*) AS cnt FROM fault_event WHERE slot_path = ? AND fault_axis = 'CARD_HW' AND serial IS NULL AND signal_code = 'XID:63' AND observed_at >= ?",
    [params.slotPath, floorMs],
  );
  const unattributedCount = Number(r2[0]?.cnt ?? 0);

  return { serialCount, unattributedCount, total: serialCount + unattributedCount };
}
