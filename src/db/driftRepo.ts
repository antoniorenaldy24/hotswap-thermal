/**
 * Snapshots, Snapshot Rows, Drift Runs & Drift Findings Repository (`02` §3.2, `03` §4.6).
 */
import type { DriftVerdict } from '../contracts/enums';
import { buildMultiRowPlaceholders, chunkMultiRowInsert, type DbClient } from './client';

export interface SnapshotRowRecord extends Record<string, unknown> {
  snapshot_id: string;
  slot_path: string;
  serial: string | null;
  ext_id: number | null;
  ext_selector: string | null;
  demo_batch_id: string | null;
}

export interface DriftRunRow extends Record<string, unknown> {
  run_id: string;
  netbox_snapshot_id: string;
  telemetry_snapshot_id: string | null;
  status: string;
  cursor_path: string | null;
  counts_json: string;
  started_at: number;
  finished_at: number;
  created_by: string;
  demo_batch_id: string | null;
}

export interface DriftFindingDbRow extends Record<string, unknown> {
  finding_id: string;
  run_id: string;
  slot_path: string;
  ledger_sn: string | null;
  netbox_sn: string | null;
  telemetry_sn: string | null;
  t_covered: number;
  verdict: DriftVerdict;
  resolution: string;
  delta_id: string | null;
  created_at: number;
  demo_batch_id: string | null;
}

export async function insertSnapshot(
  db: DbClient,
  row: {
    snapshot_id: string;
    kind: 'NETBOX' | 'TELEMETRY';
    source: string;
    status: string;
    expected_chunks: number;
    received_chunks: number;
    row_count: number;
    content_sha: string | null;
    coverage_json: string | null;
    created_at: number;
    created_by: string;
    demo_batch_id: string | null;
  },
): Promise<void> {
  await db.execute(
    'INSERT INTO snapshot (snapshot_id, kind, source, status, expected_chunks, received_chunks, row_count, content_sha, coverage_json, created_at, created_by, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      row.snapshot_id,
      row.kind,
      row.source,
      row.status,
      row.expected_chunks,
      row.received_chunks,
      row.row_count,
      row.content_sha,
      row.coverage_json,
      row.created_at,
      row.created_by,
      row.demo_batch_id,
    ],
  );
}

export async function insertSnapshotRowsBatch(
  db: DbClient,
  rows: readonly SnapshotRowRecord[],
): Promise<void> {
  const prefix =
    'INSERT IGNORE INTO snapshot_row (snapshot_id, slot_path, serial, ext_id, ext_selector, demo_batch_id) VALUES ';
  const chunks = chunkMultiRowInsert(prefix, rows, (r) => [
    r.snapshot_id,
    r.slot_path,
    r.serial,
    r.ext_id,
    r.ext_selector,
    r.demo_batch_id,
  ]);
  for (const ch of chunks) {
    await db.execute(prefix + buildMultiRowPlaceholders(ch.items.length, 6), ch.params);
  }
}

/** Keyset-paged snapshot_row scan in strict ASCII `slot_path` order (`03` §4.6). */
export async function listSnapshotRowsKeyset(
  db: DbClient,
  snapshotId: string,
  afterSlotPath: string | null,
  limit = 2000,
): Promise<SnapshotRowRecord[]> {
  if (afterSlotPath === null) {
    return db.queryLimited<SnapshotRowRecord>(
      'SELECT snapshot_id, slot_path, serial, ext_id, ext_selector, demo_batch_id FROM snapshot_row WHERE snapshot_id = ? ORDER BY slot_path ASC LIMIT ?',
      [snapshotId],
      limit,
    );
  }
  return db.queryLimited<SnapshotRowRecord>(
    'SELECT snapshot_id, slot_path, serial, ext_id, ext_selector, demo_batch_id FROM snapshot_row WHERE snapshot_id = ? AND slot_path > ? ORDER BY slot_path ASC LIMIT ?',
    [snapshotId, afterSlotPath],
    limit,
  );
}

export async function insertDriftRun(db: DbClient, row: DriftRunRow): Promise<void> {
  await db.execute(
    'INSERT INTO drift_run (run_id, netbox_snapshot_id, telemetry_snapshot_id, status, cursor_path, counts_json, started_at, finished_at, created_by, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      row.run_id,
      row.netbox_snapshot_id,
      row.telemetry_snapshot_id,
      row.status,
      row.cursor_path,
      row.counts_json,
      row.started_at,
      row.finished_at,
      row.created_by,
      row.demo_batch_id,
    ],
  );
}

export async function checkpointDriftRun(
  db: DbClient,
  params: { runId: string; cursorPath: string | null; countsJson: string; status: string; finishedAt?: number },
): Promise<void> {
  await db.execute(
    'UPDATE drift_run SET cursor_path = ?, counts_json = ?, status = ?, finished_at = ? WHERE run_id = ?',
    [params.cursorPath, params.countsJson, params.status, params.finishedAt ?? 0, params.runId],
  );
}

export async function insertDriftFindingsBatch(
  db: DbClient,
  rows: readonly DriftFindingDbRow[],
): Promise<void> {
  const prefix =
    'INSERT IGNORE INTO drift_finding (finding_id, run_id, slot_path, ledger_sn, netbox_sn, telemetry_sn, t_covered, verdict, resolution, delta_id, created_at, demo_batch_id) VALUES ';
  const chunks = chunkMultiRowInsert(prefix, rows, (r) => [
    r.finding_id,
    r.run_id,
    r.slot_path,
    r.ledger_sn,
    r.netbox_sn,
    r.telemetry_sn,
    r.t_covered,
    r.verdict,
    r.resolution,
    r.delta_id,
    r.created_at,
    r.demo_batch_id,
  ]);
  for (const ch of chunks) {
    await db.execute(prefix + buildMultiRowPlaceholders(ch.items.length, 12), ch.params);
  }
}
