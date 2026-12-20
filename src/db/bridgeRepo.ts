/**
 * Bidirectional NetBox Delta Bridge Repository (`02` §3.3.7 B5 & M9, `03` §4.6).
 *
 * Implements:
 * - Idempotent `INSERT IGNORE` via `uk_dedupe`.
 * - Monotone `order_key` supersession guaranteeing exactly one live (`PENDING`/`PUBLISHED`) delta per slot.
 * - `precondition_alt_serial` capture when superseding a `PUBLISHED` (or inherited `PENDING`) delta.
 * - Late-ACK anti-wedge guard (`SUPERSEDED` stays `SUPERSEDED` while recording `acked_at`).
 */
import type { AckState, DeltaOrigin, NetboxTargetKind } from '../contracts/enums';
import type { DbClient } from './client';

export interface NetboxDeltaRow {
  delta_id: string;
  cage_id: string;
  custody_seq: number;
  slot_path: string;
  origin: DeltaOrigin;
  dedupe_key: string;
  order_key: string;
  wave_id: string | null;
  jira_issue_key: string | null;
  target_kind: NetboxTargetKind;
  netbox_object_id: number | null;
  selector_json: string;
  precondition_serial: string | null;
  precondition_alt_serial: string | null;
  new_serial: string | null;
  patch_json: string;
  ack_state: AckState;
  reject_reason: string | null;
  runner_id: string | null;
  published_at: number;
  acked_at: number;
  created_at: number;
  demo_batch_id: string | null;
}

export interface PriorLiveDeltaHint {
  order_key: string;
  ack_state: AckState;
  new_serial: string | null;
  precondition_alt_serial: string | null;
}

/**
 * Inserts a NetBox delta idempotently (`uk_dedupe`), executes monotone `order_key` supersession,
 * and populates `precondition_alt_serial` when superseding an already-`PUBLISHED` (or carried) delta (`02` §3.3.7).
 */
export async function insertNetboxDeltaWithSupersession(
  db: DbClient,
  row: Omit<NetboxDeltaRow, 'ack_state' | 'reject_reason' | 'runner_id' | 'published_at' | 'acked_at'>,
  options?: {
    /** Optional pre-fetched top live/acked delta on this slot (saves 1 SELECT on Class M1 hot paths). */
    prefetchedPriorLive?: readonly PriorLiveDeltaHint[];
    /** Set false ONLY when caller discards `effectiveAckState` to stay strictly within Class M1 SQL budget. */
    verifyEffectiveAckState?: boolean;
  },
): Promise<{ inserted: boolean; supersededCount: number; effectiveAckState: AckState; altSerial: string | null }> {
  // Check existing live/acked deltas on this slot so a delayed older delta cannot resurrect after ACKED,
  // and carry forward precondition_alt_serial (B5)
  const priorLive: readonly PriorLiveDeltaHint[] =
    options?.prefetchedPriorLive !== undefined
      ? options.prefetchedPriorLive
      : await db.queryLimited<PriorLiveDeltaHint>(
          "SELECT order_key, ack_state, new_serial, precondition_alt_serial FROM netbox_delta WHERE slot_path = ? AND ack_state IN ('PENDING', 'PUBLISHED', 'ACKED') ORDER BY order_key DESC LIMIT ?",
          [row.slot_path],
          20,
        );

  let hasHigherLive = false;
  let altSerial: string | null = row.precondition_alt_serial ?? null;
  for (const p of priorLive) {
    const pk = String(p.order_key);
    if (pk > row.order_key) {
      hasHigherLive = true;
    } else if (pk < row.order_key && altSerial === null && (p.ack_state === 'PENDING' || p.ack_state === 'PUBLISHED')) {
      altSerial =
        p.ack_state === 'PUBLISHED'
          ? (p.new_serial ? String(p.new_serial) : null)
          : (p.precondition_alt_serial ? String(p.precondition_alt_serial) : null);
    }
  }

  const initialAckState: AckState = hasHigherLive ? 'SUPERSEDED' : 'PENDING';
  let patchJson = row.patch_json;
  if (altSerial !== null) {
    try {
      const parsed = JSON.parse(row.patch_json) as { precondition?: { altSerial?: string | null } };
      if (parsed.precondition) {
        parsed.precondition.altSerial = altSerial;
        patchJson = JSON.stringify(parsed);
      }
    } catch {
      // keep raw patchJson if caller passed non-JSON test fixture
    }
  }

  const ins = await db.execute(
    'INSERT IGNORE INTO netbox_delta (delta_id, cage_id, custody_seq, slot_path, origin, dedupe_key, order_key, wave_id, jira_issue_key, target_kind, netbox_object_id, selector_json, precondition_serial, precondition_alt_serial, new_serial, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?)',
    [
      row.delta_id,
      row.cage_id,
      row.custody_seq,
      row.slot_path,
      row.origin,
      row.dedupe_key,
      row.order_key,
      row.wave_id,
      row.jira_issue_key,
      row.target_kind,
      row.netbox_object_id,
      row.selector_json,
      row.precondition_serial,
      altSerial,
      row.new_serial,
      patchJson,
      initialAckState,
      row.created_at,
      row.demo_batch_id,
    ],
  );

  if (ins.affectedRows === 0) {
    const dupRows = await db.query<{ ack_state: AckState; precondition_alt_serial: string | null }>(
      'SELECT ack_state, precondition_alt_serial FROM netbox_delta WHERE dedupe_key = ? LIMIT 1',
      [row.dedupe_key],
    );
    const dup = dupRows[0];
    return {
      inserted: false,
      supersededCount: 0,
      effectiveAckState: dup?.ack_state ?? 'PENDING',
      altSerial: dup?.precondition_alt_serial ? String(dup.precondition_alt_serial) : altSerial,
    };
  }

  // Single atomic derived-table monotone supersession (`02` §3.3.7): supersedes BOTH older live deltas
  // AND this delta itself if a concurrent higher order_key (including ACKED) landed between read and INSERT!
  const sup = await db.execute(
    "UPDATE netbox_delta SET ack_state = 'SUPERSEDED' WHERE slot_path = ? AND ack_state IN ('PENDING', 'PUBLISHED') AND order_key < (SELECT max_ok FROM (SELECT MAX(order_key) AS max_ok FROM netbox_delta WHERE slot_path = ? AND ack_state IN ('PENDING', 'PUBLISHED', 'ACKED')) AS latest_ok)",
    [row.slot_path, row.slot_path],
  );

  // Read exact post-supersession ack_state when supersession touched rows (eliminates concurrent race misreporting)
  let effectiveAckState: AckState = initialAckState;
  if (initialAckState !== 'SUPERSEDED' && sup.affectedRows > 0 && options?.verifyEffectiveAckState !== false) {
    const curRows = await db.query<{ ack_state: AckState }>(
      'SELECT ack_state FROM netbox_delta WHERE delta_id = ? LIMIT 1',
      [row.delta_id],
    );
    effectiveAckState = curRows[0]?.ack_state ?? initialAckState;
  }

  return { inserted: true, supersededCount: sup.affectedRows, effectiveAckState, altSerial };
}

export async function markDeltasPublished(
  db: DbClient,
  cageId: string,
  maxOrderKey: string,
  publishedAtMs?: number,
): Promise<number> {
  const nowDb = publishedAtMs ?? (await db.nowDbMs());
  const res = await db.execute(
    "UPDATE netbox_delta SET ack_state = 'PUBLISHED', published_at = ? WHERE cage_id = ? AND ack_state = 'PENDING' AND order_key <= ?",
    [nowDb, cageId, maxOrderKey],
  );
  return res.affectedRows;
}

/**
 * Applies a runner ACK/REJECT honoring B5 late-ACK anti-wedge rule (`02` §3.3.7):
 * if already `SUPERSEDED`, updates `acked_at` and `runner_id` ONLY while keeping `ack_state = 'SUPERSEDED'`.
 */
export async function applyNetboxDeltaAck(
  db: DbClient,
  params: {
    deltaId: string;
    outcome: 'ACKED' | 'REJECTED';
    runnerId: string;
    rejectReason?: string | null;
    netboxObjectId?: number | null;
    ackedAtMs?: number;
  },
): Promise<{ updated: boolean; wasSuperseded: boolean }> {
  const nowDb = params.ackedAtMs ?? (await db.nowDbMs());
  const existing = await db.query<{ ack_state: AckState }>(
    'SELECT ack_state FROM netbox_delta WHERE delta_id = ? LIMIT 1',
    [params.deltaId],
  );
  const row = existing[0];
  if (!row) return { updated: false, wasSuperseded: false };

  if (row.ack_state === 'SUPERSEDED') {
    await db.execute(
      "UPDATE netbox_delta SET acked_at = ?, runner_id = ?, netbox_object_id = COALESCE(?, netbox_object_id) WHERE delta_id = ? AND ack_state = 'SUPERSEDED'",
      [nowDb, params.runnerId, params.netboxObjectId ?? null, params.deltaId],
    );
    return { updated: true, wasSuperseded: true };
  }

  const res = await db.execute(
    "UPDATE netbox_delta SET ack_state = ?, reject_reason = ?, runner_id = ?, netbox_object_id = COALESCE(?, netbox_object_id), acked_at = ? WHERE delta_id = ? AND ack_state IN ('PENDING', 'PUBLISHED')",
    [params.outcome, params.rejectReason ?? null, params.runnerId, params.netboxObjectId ?? null, nowDb, params.deltaId],
  );
  if (res.affectedRows === 1) {
    return { updated: true, wasSuperseded: false };
  }
  // Concurrent supersession between SELECT and UPDATE -> apply B5 late-ACK fallback
  const late = await db.execute(
    "UPDATE netbox_delta SET acked_at = ?, runner_id = ?, netbox_object_id = COALESCE(?, netbox_object_id) WHERE delta_id = ? AND ack_state = 'SUPERSEDED'",
    [nowDb, params.runnerId, params.netboxObjectId ?? null, params.deltaId],
  );
  if (late.affectedRows === 1) {
    return { updated: true, wasSuperseded: true };
  }
  return { updated: false, wasSuperseded: false };
}

export async function listLiveDeltasForCage(
  db: DbClient,
  cageId: string,
  limit = 500,
): Promise<NetboxDeltaRow[]> {
  return db.queryLimited<NetboxDeltaRow>(
    "SELECT delta_id, cage_id, custody_seq, slot_path, origin, dedupe_key, order_key, wave_id, jira_issue_key, target_kind, netbox_object_id, selector_json, precondition_serial, precondition_alt_serial, new_serial, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at, demo_batch_id FROM netbox_delta WHERE cage_id = ? AND ack_state IN ('PENDING', 'PUBLISHED') ORDER BY custody_seq ASC, order_key ASC LIMIT ?",
    [cageId],
    limit,
  );
}
