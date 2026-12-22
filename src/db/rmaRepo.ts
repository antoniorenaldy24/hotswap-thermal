/**
 * RMA Cases, Lineage, Burn-In Results & Escalation Packs Repository (`02` §3.2 & §3.3.6).
 */
import type { BurnInVerdict, FaultAxis, RmaState } from '../contracts/enums';
import type { DbClient } from './client';

export interface LineageRow extends Record<string, unknown> {
  lineage_id: string;
  root_serial: string;
  generations: number;
  rma_count_365d: number;
  lemon_level: number;
  escalation_pack_id: string | null;
  updated_at: number;
  demo_batch_id: string | null;
}

export interface RmaCaseRow {
  rma_id: string;
  serial: string;
  lineage_id: string;
  state: RmaState;
  pending_target_state?: RmaState | null;
  trigger_event_id: string | null;
  fault_axis: FaultAxis;
  oem_rma_ref: string | null;
  jira_issue_key: string | null;
  replacement_serial: string | null;
  opened_at: number;
  updated_at: number;
  closed_at: number;
  version: number;
  demo_batch_id: string | null;
}

export interface BurnInResultRow extends Record<string, unknown> {
  result_id: string;
  serial: string;
  rma_id: string | null;
  source: string;
  level: number;
  verdict: BurnInVerdict;
  details_json: string;
  started_at: number;
  finished_at: number;
  recorded_by: string;
  demo_batch_id: string | null;
}

export interface EscalationPackRow extends Record<string, unknown> {
  pack_id: string;
  lineage_id: string;
  lemon_level: number;
  sha256: string;
  markdown: string;
  bundle_json: string;
  cover_letter: string | null;
  cover_source: string;
  created_at: number;
  created_by: string;
  demo_batch_id: string | null;
}

export async function upsertLineage(db: DbClient, row: LineageRow): Promise<void> {
  await db.execute(
    'INSERT INTO lineage (lineage_id, root_serial, generations, rma_count_365d, lemon_level, escalation_pack_id, updated_at, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE generations = VALUES(generations), rma_count_365d = VALUES(rma_count_365d), lemon_level = VALUES(lemon_level), escalation_pack_id = VALUES(escalation_pack_id), updated_at = VALUES(updated_at)',
    [
      row.lineage_id,
      row.root_serial,
      row.generations,
      row.rma_count_365d,
      row.lemon_level,
      row.escalation_pack_id,
      row.updated_at,
      row.demo_batch_id,
    ],
  );
}

export async function insertRmaCase(db: DbClient, row: Omit<RmaCaseRow, 'version'>): Promise<void> {
  await db.execute(
    'INSERT INTO rma_case (rma_id, serial, lineage_id, state, trigger_event_id, fault_axis, oem_rma_ref, jira_issue_key, replacement_serial, opened_at, updated_at, closed_at, version, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
    [
      row.rma_id,
      row.serial,
      row.lineage_id,
      row.state,
      row.trigger_event_id,
      row.fault_axis,
      row.oem_rma_ref,
      row.jira_issue_key,
      row.replacement_serial,
      row.opened_at,
      row.updated_at,
      row.closed_at,
      row.demo_batch_id,
    ],
  );
}

/**
 * ARM-6 Ledger-First RMA: Marks `pending_target_state` via versioned CAS BEFORE appending custody legs,
 * preventing concurrent double-transitions and allowing crash reconciliation directly from the ledger.
 */
export async function casMarkRmaPendingTransition(
  db: DbClient,
  params: {
    rmaId: string;
    expectedVersion: number;
    expectedState: RmaState;
    pendingTargetState: RmaState;
  },
): Promise<boolean> {
  const nowDb = await db.nowDbMs();
  const res = await db.execute(
    'UPDATE rma_case SET pending_target_state = ?, version = version + 1, updated_at = ? WHERE rma_id = ? AND version = ? AND state = ? AND pending_target_state IS NULL',
    [params.pendingTargetState, nowDb, params.rmaId, params.expectedVersion, params.expectedState],
  );
  return res.affectedRows === 1;
}

export async function clearRmaPendingTransition(
  db: DbClient,
  rmaId: string,
  expectedVersion: number,
): Promise<void> {
  const nowDb = await db.nowDbMs();
  await db.execute(
    'UPDATE rma_case SET pending_target_state = NULL, version = version + 1, updated_at = ? WHERE rma_id = ? AND version = ? AND pending_target_state IS NOT NULL',
    [nowDb, rmaId, expectedVersion],
  );
}

export async function casTransitionRmaCase(
  db: DbClient,
  params: {
    rmaId: string;
    expectedVersion: number;
    expectedState: RmaState;
    nextState: RmaState;
    oemRmaRef?: string | null;
    replacementSerial?: string | null;
    closedAt?: number;
  },
): Promise<boolean> {
  const nowDb = await db.nowDbMs();
  const res = await db.execute(
    'UPDATE rma_case SET state = ?, pending_target_state = NULL, oem_rma_ref = COALESCE(?, oem_rma_ref), replacement_serial = COALESCE(?, replacement_serial), closed_at = COALESCE(?, closed_at), version = version + 1, updated_at = ? WHERE rma_id = ? AND version = ? AND state = ?',
    [
      params.nextState,
      params.oemRmaRef ?? null,
      params.replacementSerial ?? null,
      params.closedAt ?? null,
      nowDb,
      params.rmaId,
      params.expectedVersion,
      params.expectedState,
    ],
  );
  return res.affectedRows === 1;
}

export async function listLineageRmaCasesInWindow(
  db: DbClient,
  lineageId: string,
  afterOpenedAtMs: number,
  limit = 200,
): Promise<RmaCaseRow[]> {
  return db.queryLimited<RmaCaseRow>(
    'SELECT rma_id, serial, lineage_id, state, trigger_event_id, fault_axis, oem_rma_ref, jira_issue_key, replacement_serial, opened_at, updated_at, closed_at, version, demo_batch_id FROM rma_case WHERE lineage_id = ? AND opened_at > ? ORDER BY opened_at ASC LIMIT ?',
    [lineageId, afterOpenedAtMs],
    limit,
  );
}

export async function insertBurnInResult(db: DbClient, row: BurnInResultRow): Promise<void> {
  await db.execute(
    'INSERT INTO burn_in_result (result_id, serial, rma_id, source, level, verdict, details_json, started_at, finished_at, recorded_by, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      row.result_id,
      row.serial,
      row.rma_id,
      row.source,
      row.level,
      row.verdict,
      row.details_json,
      row.started_at,
      row.finished_at,
      row.recorded_by,
      row.demo_batch_id,
    ],
  );
}

export async function insertEscalationPack(db: DbClient, row: EscalationPackRow): Promise<void> {
  await db.execute(
    'INSERT INTO escalation_pack (pack_id, lineage_id, lemon_level, sha256, markdown, bundle_json, cover_letter, cover_source, created_at, created_by, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      row.pack_id,
      row.lineage_id,
      row.lemon_level,
      row.sha256,
      row.markdown,
      row.bundle_json,
      row.cover_letter,
      row.cover_source,
      row.created_at,
      row.created_by,
      row.demo_batch_id,
    ],
  );
}
