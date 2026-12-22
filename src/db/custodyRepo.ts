/**
 * Custody Ledger, Seals, Signing Keys & Occupant Attribution Repository
 * (`02` §3.4–§3.5, `03` §4.1.2 H7, `06` §7.3).
 *
 * NOTE: Contains zero custody leg delete statements (INV-09e / `check-custody-deletes`).
 * Re-exports `append.ts`, `move.ts`, `prune.ts`, and `reaper.ts`.
 */
import type { CustodyLegV1, CustodySealV1, EpochSealRef } from '../contracts/custody';
import type { CommitState, CustodyChannel, LegEventType, SealKind } from '../contracts/enums';
import {
  attributeSlotOccupantAtTime,
  type SlotOccupantAttributionResult,
} from '../core/logParser';
import {
  appendCustodyBlock,
  ensureCageLedgerHead,
  isIntentCommitted,
  resolveCanonicalIntentMap,
  type CageLedgerHeadRow,
} from './append';
import type { DbClient } from './client';
import { executeCustodyMove } from './move';
import { pruneCustodyPrefix, resumePruneDeletion } from './prune';
import { recoverStaleIntentIfExpired, runReaperSweep } from './reaper';

export {
  appendCustodyBlock,
  ensureCageLedgerHead,
  executeCustodyMove,
  isIntentCommitted,
  pruneCustodyPrefix,
  recoverStaleIntentIfExpired,
  resolveCanonicalIntentMap,
  resumePruneDeletion,
  runReaperSweep,
};
export type { CageLedgerHeadRow };

interface CustodyLegDbRow extends Record<string, unknown> {
  cage_id: string;
  seq: number;
  leg: number;
  intent_id: string;
  prev_intent_id: string | null;
  serial: string;
  loc_ref: string;
  delta: number;
  event_type: LegEventType;
  channel: CustodyChannel;
  serial_version: number;
  actor_aaid: string;
  issue_key: string | null;
  wave_id: string | null;
  prev_hash: string;
  entry_hash: string;
  commit_state: CommitState;
  created_at: number;
}

function mapLegRow(r: CustodyLegDbRow): CustodyLegV1 {
  return {
    cageId: String(r.cage_id),
    seq: Number(r.seq),
    leg: Number(r.leg),
    intentId: String(r.intent_id),
    prevIntentId: r.prev_intent_id ? String(r.prev_intent_id) : null,
    serial: String(r.serial),
    locRef: String(r.loc_ref),
    delta: Number(r.delta) === -1 ? -1 : 1,
    eventType: r.event_type,
    channel: r.channel,
    serialVersion: Number(r.serial_version),
    actorAaid: String(r.actor_aaid),
    issueKey: r.issue_key ? String(r.issue_key) : null,
    waveId: r.wave_id ? String(r.wave_id) : null,
    prevHash: String(r.prev_hash),
    entryHash: String(r.entry_hash),
    commitState: r.commit_state,
    createdAt: Number(r.created_at),
  };
}

export async function getCageLedgerHead(
  db: DbClient,
  cageId: string,
): Promise<CageLedgerHeadRow | null> {
  const rows = await db.query<CageLedgerHeadRow>(
    'SELECT cage_id, seq, head_hash, head_intent_id, signed_root_b64, sig_key_id, lease_owner, lease_until, lease_epoch, pruned_through_seq, pruned_anchor_hash, pruned_seal_id, updated_at, demo_batch_id FROM cage_ledger_head WHERE cage_id = ? LIMIT 1',
    [cageId],
  );
  return rows[0] ?? null;
}

export async function listCanonicalLegsForCage(
  db: DbClient,
  cageId: string,
  fromSeqExclusive?: number,
  toSeqInclusive?: number,
  limit = 5000,
): Promise<{ head: CageLedgerHeadRow | null; legs: CustodyLegV1[] }> {
  const { head, canonicalBySeq } = await resolveCanonicalIntentMap(db, cageId);
  if (!head) return { head: null, legs: [] };

  const minSeq = Math.max(Number(head.pruned_through_seq), fromSeqExclusive ?? 0);
  const maxSeq = Math.min(Number(head.seq), toSeqInclusive ?? Number(head.seq));
  if (maxSeq <= minSeq) return { head, legs: [] };

  const rawRows = await db.queryLimited<CustodyLegDbRow>(
    'SELECT cage_id, seq, leg, intent_id, prev_intent_id, serial, loc_ref, delta, event_type, channel, serial_version, actor_aaid, issue_key, wave_id, prev_hash, entry_hash, commit_state, created_at FROM custody_leg WHERE cage_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC, leg ASC LIMIT ?',
    [cageId, minSeq, maxSeq],
    limit,
  );

  // Apply P-APPEND visibility rule strictly
  const canonical = rawRows
    .filter((r) => canonicalBySeq.get(Number(r.seq)) === String(r.intent_id))
    .map(mapLegRow);

  return { head, legs: canonical };
}

/**
 * Loads ALL canonical custody legs for a cage in `(fromSeqExclusive, toSeqInclusive]` using composite
 * `(seq, leg)` keyset pagination against raw row counts.
 * Safe for single blocks with > 5,000 legs (Profile L genesis) AND orphan-PENDING-dense pages (`INV-09`).
 */
export async function listAllCanonicalLegsForCage(
  db: DbClient,
  cageId: string,
  fromSeqExclusive?: number,
  toSeqInclusive?: number,
  pageSize = 5000,
): Promise<{ head: CageLedgerHeadRow | null; legs: CustodyLegV1[] }> {
  const { head, canonicalBySeq } = await resolveCanonicalIntentMap(db, cageId);
  if (!head) return { head: null, legs: [] };

  const minSeq = Math.max(Number(head.pruned_through_seq), fromSeqExclusive ?? 0);
  const maxSeq = Math.min(Number(head.seq), toSeqInclusive ?? Number(head.seq));
  if (maxSeq <= minSeq) return { head, legs: [] };

  const clampedPage = Math.max(1, Math.min(10000, pageSize));
  const legs: CustodyLegV1[] = [];
  let cursorSeq = minSeq;
  let cursorLeg = 2_147_483_647; // first page selects strictly seq > minSeq

  for (;;) {
    const rawRows = await db.queryLimited<CustodyLegDbRow>(
      'SELECT cage_id, seq, leg, intent_id, prev_intent_id, serial, loc_ref, delta, event_type, channel, serial_version, actor_aaid, issue_key, wave_id, prev_hash, entry_hash, commit_state, created_at FROM custody_leg WHERE cage_id = ? AND seq <= ? AND (seq > ? OR (seq = ? AND leg > ?)) ORDER BY seq ASC, leg ASC LIMIT ?',
      [cageId, maxSeq, cursorSeq, cursorSeq, cursorLeg],
      clampedPage,
    );
    if (rawRows.length === 0) break;

    for (const r of rawRows) {
      if (canonicalBySeq.get(Number(r.seq)) === String(r.intent_id)) {
        legs.push(mapLegRow(r));
      }
    }

    // Advance composite cursor from RAW rows (never filtered rows!) so orphan PENDING rows cannot stall or truncate paging
    const lastRaw = rawRows[rawRows.length - 1]!;
    cursorSeq = Number(lastRaw.seq);
    cursorLeg = Number(lastRaw.leg);

    if (rawRows.length < clampedPage) break;
  }

  return { head, legs };
}

/**
 * Loads all retained canonical custody legs for a single serial across ALL shards ordered by
 * `serial_version ASC` (`idx_serial`, INV-09c global walk continuity & `where-is-serial`).
 */
export async function listCanonicalLegsForSerial(
  db: DbClient,
  serial: string,
  limit = 1000,
): Promise<CustodyLegV1[]> {
  const raw = await db.queryLimited<CustodyLegDbRow>(
    'SELECT cage_id, seq, leg, intent_id, prev_intent_id, serial, loc_ref, delta, event_type, channel, serial_version, actor_aaid, issue_key, wave_id, prev_hash, entry_hash, commit_state, created_at FROM custody_leg WHERE serial = ? ORDER BY serial_version ASC, seq ASC, leg ASC LIMIT ?',
    [serial],
    limit,
  );
  if (raw.length === 0) return [];

  const cageIds = Array.from(new Set(raw.map((r) => String(r.cage_id))));
  const visibilityByCage = new Map<string, { pruned: number; headSeq: number; canonical: Map<number, string> }>();
  for (const cid of cageIds) {
    const { head, canonicalBySeq } = await resolveCanonicalIntentMap(db, cid);
    if (head) {
      visibilityByCage.set(cid, {
        pruned: Number(head.pruned_through_seq),
        headSeq: Number(head.seq),
        canonical: canonicalBySeq,
      });
    }
  }

  return raw
    .filter((r) => {
      const vis = visibilityByCage.get(String(r.cage_id));
      if (!vis) return false;
      const s = Number(r.seq);
      return s > vis.pruned && s <= vis.headSeq && vis.canonical.get(s) === String(r.intent_id);
    })
    .map(mapLegRow);
}

/**
 * In-block slot occupant attribution query (`03_CORE_ENGINES.md` §4.1.2 H7, `idx_loc_time`, LIMIT 16 + composite keyset).
 *
 * Uses composite `(created_at, seq, leg)` descending keyset pagination so 16+ orphan PENDING legs
 * sharing the exact same `created_at` never skip canonical rows, and once the first visible
 * canonical leg at `S*` is found, fetches ALL legs of that block touching `slot:P` so a SWAP block
 * can never be split across a `LIMIT 16` page boundary (`T-XID-13`).
 */
export async function findSlotOccupantAtTime(
  db: DbClient,
  slotPath: string,
  homeCageId: string,
  observedAtMs: number,
): Promise<SlotOccupantAttributionResult> {
  const { head, canonicalBySeq } = await resolveCanonicalIntentMap(db, homeCageId);
  const headSeq = Number(head?.seq ?? 0);
  const prunedThroughSeq = Number(head?.pruned_through_seq ?? 0);
  const slotLoc = `slot:${slotPath}`;

  let cursor: { createdAt: number; seq: number; leg: number } | null = null;
  let matchedSeq: number | null = null;
  let matchedIntentId: string | null = null;

  for (let page = 0; page < 500; page++) {
    const rows: CustodyLegDbRow[] =
      cursor === null
        ? await db.queryLimited<CustodyLegDbRow>(
            'SELECT cage_id, seq, leg, intent_id, prev_intent_id, serial, loc_ref, delta, event_type, channel, serial_version, actor_aaid, issue_key, wave_id, prev_hash, entry_hash, commit_state, created_at FROM custody_leg WHERE loc_ref = ? AND created_at <= ? ORDER BY created_at DESC, seq DESC, leg DESC LIMIT ?',
            [slotLoc, observedAtMs],
            16,
          )
        : await db.queryLimited<CustodyLegDbRow>(
            'SELECT cage_id, seq, leg, intent_id, prev_intent_id, serial, loc_ref, delta, event_type, channel, serial_version, actor_aaid, issue_key, wave_id, prev_hash, entry_hash, commit_state, created_at FROM custody_leg WHERE loc_ref = ? AND (created_at < ? OR (created_at = ? AND (seq < ? OR (seq = ? AND leg < ?)))) ORDER BY created_at DESC, seq DESC, leg DESC LIMIT ?',
            [slotLoc, cursor.createdAt, cursor.createdAt, cursor.seq, cursor.seq, cursor.leg],
            16,
          );

    if (rows.length === 0) break;

    for (const r of rows) {
      const s = Number(r.seq);
      const iid = String(r.intent_id);
      if (
        String(r.cage_id) === homeCageId &&
        s > prunedThroughSeq &&
        s <= headSeq &&
        canonicalBySeq.get(s) === iid
      ) {
        matchedSeq = s;
        matchedIntentId = iid;
        break;
      }
    }
    if (matchedSeq !== null) break;
    if (rows.length < 16) break;

    const last = rows[rows.length - 1]!;
    cursor = {
      createdAt: Number(last.created_at),
      seq: Number(last.seq),
      leg: Number(last.leg),
    };
  }

  if (matchedSeq !== null && matchedIntentId !== null) {
    // Load EVERY leg of canonical block S* touching slotLoc atomically (never split across page boundaries!)
    const blockRows = await db.queryLimited<CustodyLegDbRow>(
      'SELECT cage_id, seq, leg, intent_id, prev_intent_id, serial, loc_ref, delta, event_type, channel, serial_version, actor_aaid, issue_key, wave_id, prev_hash, entry_hash, commit_state, created_at FROM custody_leg WHERE cage_id = ? AND seq = ? AND intent_id = ? AND loc_ref = ? ORDER BY leg ASC LIMIT ?',
      [homeCageId, matchedSeq, matchedIntentId, slotLoc],
      64,
    );
    return attributeSlotOccupantAtTime({
      slotPath,
      observedAtMs,
      legs: blockRows.map(mapLegRow),
      headSeq,
      prunedThroughSeq,
      canonicalIntentBySeq: canonicalBySeq,
    });
  }

  return attributeSlotOccupantAtTime({
    slotPath,
    observedAtMs,
    legs: [],
    headSeq,
    prunedThroughSeq,
    canonicalIntentBySeq: canonicalBySeq,
  });
}

// --- Seals & Signing Keys ---

export interface SigningKeyRow extends Record<string, unknown> {
  key_id: string;
  purpose: string;
  alg: string;
  public_key_b64: string;
  created_at: number;
  retired_at: number;
}

export async function insertSigningKey(db: DbClient, row: SigningKeyRow): Promise<void> {
  await db.execute(
    'INSERT IGNORE INTO signing_key (key_id, purpose, alg, public_key_b64, created_at, retired_at) VALUES (?, ?, ?, ?, ?, ?)',
    [row.key_id, row.purpose, row.alg, row.public_key_b64, row.created_at, row.retired_at],
  );
}

export async function retireSigningKey(db: DbClient, keyId: string, retiredAtMs?: number): Promise<boolean> {
  const nowDb = retiredAtMs ?? (await db.nowDbMs());
  const res = await db.execute(
    'UPDATE signing_key SET retired_at = ? WHERE key_id = ? AND retired_at = 0',
    [nowDb, keyId],
  );
  return res.affectedRows === 1;
}

export async function listSigningKeys(db: DbClient, purpose?: string): Promise<SigningKeyRow[]> {
  if (purpose) {
    return db.queryLimited<SigningKeyRow>(
      'SELECT key_id, purpose, alg, public_key_b64, created_at, retired_at FROM signing_key WHERE purpose = ? ORDER BY created_at ASC LIMIT ?',
      [purpose],
      200,
    );
  }
  return db.queryLimited<SigningKeyRow>(
    'SELECT key_id, purpose, alg, public_key_b64, created_at, retired_at FROM signing_key ORDER BY created_at ASC LIMIT ?',
    [],
    200,
  );
}

export async function insertCustodySeal(
  db: DbClient,
  seal: CustodySealV1,
  demoBatchId: string | null = null,
): Promise<void> {
  await db.execute(
    'INSERT INTO custody_seal (seal_id, cage_id, kind, serial, from_seq, to_seq, leg_count, merkle_root, to_head_hash, to_head_intent_id, epoch_refs_json, sig_b64, sig_key_id, sealed_at, exported_at, export_sha256, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      seal.sealId,
      seal.cageId,
      seal.kind,
      seal.serial,
      seal.fromSeq,
      seal.toSeq,
      seal.legCount,
      seal.merkleRoot,
      seal.toHeadHash,
      seal.toHeadIntentId,
      seal.epochRefs ? JSON.stringify(seal.epochRefs) : null,
      seal.sigB64,
      seal.sigKeyId,
      seal.sealedAt,
      seal.exportedAt,
      seal.exportSha256,
      demoBatchId,
    ],
  );
}

export async function markSealExported(
  db: DbClient,
  sealId: string,
  exportSha256: string,
  exportedAtMs?: number,
): Promise<boolean> {
  const nowDb = exportedAtMs ?? (await db.nowDbMs());
  const res = await db.execute(
    'UPDATE custody_seal SET exported_at = ?, export_sha256 = ? WHERE seal_id = ?',
    [nowDb, exportSha256, sealId],
  );
  return res.affectedRows === 1;
}

export async function getCustodySeal(db: DbClient, sealId: string): Promise<CustodySealV1 | null> {
  const rows = await db.query<{
    seal_id: string;
    cage_id: string;
    kind: SealKind;
    serial: string | null;
    from_seq: number;
    to_seq: number;
    leg_count: number;
    merkle_root: string;
    to_head_hash: string | null;
    to_head_intent_id: string | null;
    epoch_refs_json: string | null;
    sig_b64: string;
    sig_key_id: string;
    sealed_at: number;
    exported_at: number;
    export_sha256: string | null;
  }>(
    'SELECT seal_id, cage_id, kind, serial, from_seq, to_seq, leg_count, merkle_root, to_head_hash, to_head_intent_id, epoch_refs_json, sig_b64, sig_key_id, sealed_at, exported_at, export_sha256 FROM custody_seal WHERE seal_id = ? LIMIT 1',
    [sealId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    sealId: String(r.seal_id),
    cageId: String(r.cage_id),
    kind: r.kind,
    serial: r.serial ? String(r.serial) : null,
    fromSeq: Number(r.from_seq),
    toSeq: Number(r.to_seq),
    legCount: Number(r.leg_count),
    merkleRoot: String(r.merkle_root),
    toHeadHash: r.to_head_hash ? String(r.to_head_hash) : null,
    toHeadIntentId: r.to_head_intent_id ? String(r.to_head_intent_id) : null,
    epochRefs: r.epoch_refs_json ? (JSON.parse(r.epoch_refs_json) as EpochSealRef[]) : null,
    sigB64: String(r.sig_b64),
    sigKeyId: String(r.sig_key_id),
    sealedAt: Number(r.sealed_at),
    exportedAt: Number(r.exported_at),
    exportSha256: r.export_sha256 ? String(r.export_sha256) : null,
  };
}
