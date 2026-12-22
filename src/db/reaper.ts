/**
 * Crash-Recovery & Maintenance Reaper Protocol (`02_DATA_STATE_CONCURRENCY.md` §3.4 P-REAPER, D14, B3, B7).
 *
 * Allowed file for lease-fenced orphan PENDING custody leg cleanup (`tools/check-custody-deletes.ts`, INV-09e).
 */
import type { AssignmentReason } from '../contracts/enums';
import { parseLocationRef } from '../core/custody/shardRouter';
import { buildRootSignPayload } from '../core/custodyCrypto';
import { compareAscii } from '../core/ports';
import { createXoshiro128StarStar } from '../core/prng';
import { generateUlid } from '../core/ulid';
import {
  INTERACTIVE_LEASE_MS,
  isIntentCommitted,
  resolveCanonicalIntentMap,
  type CustodyRootSignerPort,
} from './append';
import { buildInPlaceholders, type DbClient } from './client';
import {
  executeBatchedUnlockM4,
  executeCustodyMove,
  reprojectFromLedger,
  type MoveExecutionItem,
  type StoredMoveIntentPayload,
} from './move';
import { tryTransitionWaveToVerified } from './waveRepo';

export const STALE_INTENT_AGE_MS = 60_000;
export const STALE_COMMITTING_WAVE_MS = 10 * 60_000;
export const CERT_CHUNK_CLEANUP_AGE_MS = 24 * 3_600_000;
export const STALE_RESERVATION_FINDING_MS = 24 * 3_600_000;
export const UI_EVENT_TTL_MS = 86_400_000;
export const AGENT_LEDGER_TTL_MS = 30 * 86_400_000;
export const THERMAL_ROLLUP_1M_TTL_MS = 7 * 86_400_000;
export const THERMAL_ROLLUP_15M_TTL_MS = 30 * 86_400_000;
export const SNAPSHOT_CHUNK_LOG_TTL_MS = 7 * 86_400_000;
export const TTL_DELETE_BATCH = 1000;
export const TTL_DELETE_MAX_LOOPS = 10;

export interface ReaperSweepSummary {
  intentsRolledForward: number;
  intentsRolledBack: number;
  intentsSkippedInFlight: number;
  pendingLegsCommitted: number;
  orphanPendingLegsDeleted: number;
  committingWavesReverted: number;
  wavesTransitionedVerified: number;
  holdsExpired: number;
  reservationsReleased: number;
  reservationsDeferred: number;
  plannedWavesExpired: number;
  certChunksDeleted: number;
  danglingClaimsCleared: number;
  staleReservationFindings: number;
  warnsCleared: number;
  ttlRowsDeleted: number;
  unsignedHeadsSigned: number;
}

export interface ReaperRunOptions {
  reaperId: string;
  signer?: CustodyRootSignerPort;
  /** Override stale intent threshold (default 60_000 ms; 0 allowed for immediate test recovery). */
  staleIntentAgeMs?: number;
  /** Optional ULID factory for RELEASE intents, STALE_RESERVATION findings, and ui_event hints. */
  makeId?: () => string;
}

let reaperFactorySeq = 0;

function makeDefaultIdFactory(nowSeedMs: number, reaperId: string): () => string {
  reaperFactorySeq = (reaperFactorySeq + 1) >>> 0;
  let idHash = 0x811c9dc5;
  for (let i = 0; i < reaperId.length; i++) {
    idHash ^= reaperId.charCodeAt(i);
    idHash = Math.imul(idHash, 0x01000193) >>> 0;
  }
  const seed = ((nowSeedMs >>> 0) ^ idHash ^ Math.imul(reaperFactorySeq, 0x9e3779b1)) >>> 0;
  const prng = createXoshiro128StarStar(seed);
  let clockVal = nowSeedMs;
  return () => generateUlid({ nowMs: () => clockVal++ }, prng);
}

/**
 * Recovers a single stale `STARTED` move_intent (`age > staleIntentAgeMs`) using the exact
 * `committed(I)` predicate (`02` §3.4), strictly fenced against active cage leases (incl. 120 s async leases):
 * - If committed: roll forward batched M4 unlock + mark `ROLLED_FORWARD`.
 * - If NOT committed and `intent_id` still holds an unexpired cage lease (`lease_until >= nowDb`):
 *   return `'IN_FLIGHT'` (do NOT roll back a live async writer!).
 * - If NOT committed and `intent_id` holds an expired lease: atomically revoke the expired lease
 *   and re-check `committed(I)` before releasing `serial_unit` locks + marking `ROLLED_BACK`.
 */
export async function recoverSingleMoveIntent(
  db: DbClient,
  intent: {
    intent_id: string;
    cage_id: string;
    items_json: string;
    wave_id?: string | null;
  },
): Promise<'ROLLED_FORWARD' | 'ROLLED_BACK' | 'IN_FLIGHT'> {
  const nowDb = await db.nowDbMs();
  const payload = JSON.parse(intent.items_json) as StoredMoveIntentPayload;
  let check = await isIntentCommitted(db, intent.cage_id, intent.intent_id);

  if (!check.committed) {
    // Fence against an active cage lease held by this intent (e.g. 120 s async lease at t=65 s)
    const headRows = await db.query<{ lease_owner: string | null; lease_until: number }>(
      'SELECT lease_owner, lease_until FROM cage_ledger_head WHERE cage_id = ? LIMIT 1',
      [intent.cage_id],
    );
    const head = headRows[0];
    if (head && head.lease_owner === intent.intent_id) {
      if (Number(head.lease_until) >= nowDb) {
        return 'IN_FLIGHT';
      }
      // ARM-2 (AB-02): Revoke expired lease AND atomically increment `lease_epoch` fencing token
      // so any slow straggler holding the old `lease_epoch` can NEVER commit at A5 after rollback!
      await db.execute(
        'UPDATE cage_ledger_head SET lease_owner = NULL, lease_until = 0, lease_epoch = lease_epoch + 1 WHERE cage_id = ? AND lease_owner = ? AND lease_until < ?',
        [intent.cage_id, intent.intent_id, nowDb],
      );
      check = await isIntentCommitted(db, intent.cage_id, intent.intent_id);
    }
  }

  if (check.committed && check.seq !== null) {
    // ARM-2 (AGY-B B2): Complete BOTH M4 batched serial unlock AND idempotent M5 ledger reprojection
    // BEFORE marking move_intent = ROLLED_FORWARD (crash-safe if reaper itself restarts mid-recovery!)
    await executeBatchedUnlockM4(db, {
      intentId: intent.intent_id,
      cageId: intent.cage_id,
      seq: check.seq,
      items: payload.items,
      nowDb,
    });
    await reprojectFromLedger(db, {
      intentId: intent.intent_id,
      cageId: intent.cage_id,
      seq: check.seq,
      waveId: intent.wave_id ?? null,
      payload,
      nowDb,
    });
    await db.execute(
      "UPDATE move_intent SET status = 'ROLLED_FORWARD', updated_at = ? WHERE intent_id = ? AND status = 'STARTED'",
      [nowDb, intent.intent_id],
    );
    return 'ROLLED_FORWARD';
  }

  // Not committed -> roll back serial locks & remove uncommitted genesis rows (handles GENESIS & RMA_RECEIVE)
  const genesisSerials = payload.items.filter((it) => it.fromState === null).map((it) => it.serial);
  const existingSerials = payload.items.filter((it) => it.fromState !== null).map((it) => it.serial);
  if (genesisSerials.length > 0) {
    await db.execute(
      `DELETE FROM serial_unit WHERE pending_intent = ? AND serial IN ${buildInPlaceholders(genesisSerials.length)}`,
      [intent.intent_id, ...genesisSerials],
    );
  }
  if (existingSerials.length > 0) {
    await db.execute(
      `UPDATE serial_unit SET pending_intent = NULL, version = version + 1, updated_at = ? WHERE pending_intent = ? AND serial IN ${buildInPlaceholders(existingSerials.length)}`,
      [nowDb, intent.intent_id, ...existingSerials],
    );
  }
  await db.execute(
    "UPDATE move_intent SET status = 'ROLLED_BACK', updated_at = ? WHERE intent_id = ? AND status = 'STARTED'",
    [nowDb, intent.intent_id],
  );
  return 'ROLLED_BACK';
}

/**
 * On-demand recovery when an interactive operation encounters a `serial_unit` locked by a
 * `pending_intent` older than 60 s (`02` §3.4 P-REAPER).
 */
export async function recoverStaleIntentIfExpired(
  db: DbClient,
  intentId: string,
  staleAgeMs = STALE_INTENT_AGE_MS,
): Promise<'ROLLED_FORWARD' | 'ROLLED_BACK' | 'NOT_STALE' | 'IN_FLIGHT'> {
  const nowDb = await db.nowDbMs();
  const rows = await db.query<{
    intent_id: string;
    cage_id: string;
    items_json: string;
    wave_id: string | null;
    created_at: number;
  }>(
    "SELECT intent_id, cage_id, items_json, wave_id, created_at FROM move_intent WHERE intent_id = ? AND status = 'STARTED' LIMIT 1",
    [intentId],
  );
  const row = rows[0];
  if (!row || nowDb - Number(row.created_at) < staleAgeMs) {
    return 'NOT_STALE';
  }
  return recoverSingleMoveIntent(db, row);
}

/**
 * Releases `RESERVED` assignments for a reverted `COMMITTING` wave or `CANCELLED`/`EXPIRED`/missing wave
 * (`02` §3.3.4, §3.3.5 row 10, §3.4 P-REAPER rows 6 & 8, `03` §4.4.7 J3):
 * - Deduplicates serials and classifies each assignment individually:
 *   - If its serial is currently `RESERVED` at `resv:<cage>:<waveId>` with `pending_intent !== null`,
 *     DEFERS that assignment (`scan_state` stays `'RESERVED'`, `deferredCount++`) so the next reaper sweep
 *     releases it cleanly after `pending_intent` resolves — NEVER leaks a `RESERVED` GPU!
 *   - Otherwise writes per-source-cage batched `RELEASE` custody blocks (`resv:S:W -> cage:S`, `RESERVED -> SPARE_AVAIL`),
 *     transitions ONLY successfully released assignments to `RELEASED` with canonical `exception_code`,
 *     and reverts `topo_slot.slot_state` (`SWAP_IN_PROGRESS -> FAULTED`) ONLY on slots still owned by this wave
 *     or unclaimed (`claim_wave_id = waveId OR claim_wave_id IS NULL`) so another active wave is never clobbered.
 */
async function releaseWaveReservations(
  db: DbClient,
  params: {
    waveId: string;
    exceptionCode: Extract<AssignmentReason, 'COMMIT_REVERTED' | 'WAVE_CANCELLED'>;
    reaperId: string;
    signer?: CustodyRootSignerPort;
    makeId: () => string;
    nowDb: number;
  },
): Promise<{ releasedCount: number; deferredCount: number }> {
  const reservedRows = await db.queryLimited<{
    slot_path: string;
    attempt: number;
    assigned_serial: string | null;
    source_cage_id: string | null;
  }>(
    "SELECT slot_path, attempt, assigned_serial, source_cage_id FROM swap_assignment WHERE wave_id = ? AND scan_state = 'RESERVED' ORDER BY slot_path ASC, attempt ASC LIMIT ?",
    [params.waveId],
    500,
  );

  const serialList = Array.from(
    new Set(
      reservedRows
        .map((r) => (r.assigned_serial ? String(r.assigned_serial) : null))
        .filter((s): s is string => s !== null),
    ),
  );

  const unitBySerial = new Map<
    string,
    {
      serial: string;
      state: string;
      location_ref: string;
      version: number;
      pending_intent: string | null;
    }
  >();

  if (serialList.length > 0) {
    const unitRows = await db.queryLimited<{
      serial: string;
      state: string;
      location_ref: string;
      version: number;
      pending_intent: string | null;
    }>(
      `SELECT serial, state, location_ref, version, pending_intent FROM serial_unit WHERE serial IN ${buildInPlaceholders(serialList.length)} LIMIT ?`,
      serialList,
      serialList.length,
    );
    for (const u of unitRows) {
      unitBySerial.set(String(u.serial), u);
    }
  }

  type AssignRef = { slotPath: string; attempt: number };
  const readyAssignments: AssignRef[] = [];
  const itemsByCage = new Map<string, MoveExecutionItem[]>();
  const serialSeenForCageMove = new Set<string>();
  const cageAssignments = new Map<string, AssignRef[]>();
  let deferredCount = 0;

  for (const r of reservedRows) {
    const ref: AssignRef = { slotPath: String(r.slot_path), attempt: Number(r.attempt) };
    const sn = r.assigned_serial ? String(r.assigned_serial) : null;
    if (!sn) {
      readyAssignments.push(ref);
      continue;
    }
    const u = unitBySerial.get(sn);
    if (!u || String(u.state) !== 'RESERVED') {
      readyAssignments.push(ref);
      continue;
    }
    let parsedCage: string | null = null;
    try {
      const parsed = parseLocationRef(String(u.location_ref));
      if (parsed.kind === 'resv' && parsed.waveId === params.waveId) {
        parsedCage = parsed.cageId;
      }
    } catch {
      parsedCage = null;
    }
    if (!parsedCage) {
      readyAssignments.push(ref);
      continue;
    }
    if (u.pending_intent !== null) {
      // Locked by an in-flight or <60s crashed intent -> defer until next sweep so GPU is never leaked!
      deferredCount++;
      continue;
    }

    let cAssigns = cageAssignments.get(parsedCage);
    if (!cAssigns) {
      cAssigns = [];
      cageAssignments.set(parsedCage, cAssigns);
    }
    cAssigns.push(ref);

    if (!serialSeenForCageMove.has(sn)) {
      serialSeenForCageMove.add(sn);
      let list = itemsByCage.get(parsedCage);
      if (!list) {
        list = [];
        itemsByCage.set(parsedCage, list);
      }
      list.push({
        serial: sn,
        expectedVersion: Number(u.version),
        fromState: 'RESERVED',
        toState: 'SPARE_AVAIL',
        fromLoc: String(u.location_ref),
        toLoc: `cage:${parsedCage}`,
        eventType: 'RELEASE',
      });
    }
  }

  // Execute per-source-cage batched RELEASE blocks; only mark assignments RELEASED if their cage block commits
  const sortedCages = Array.from(itemsByCage.keys()).sort(compareAscii);
  for (const cageId of sortedCages) {
    const items = itemsByCage.get(cageId)!;
    const assigns = cageAssignments.get(cageId) ?? [];
    try {
      await executeCustodyMove(db, {
        intentId: params.makeId(),
        kind: 'RELEASE',
        channel: 'REAPER',
        actorAaid: params.reaperId,
        waveId: params.waveId,
        nowDbMs: params.nowDb,
        items,
        routingContext: { homeCageOfSlot: () => undefined },
        signer: params.signer,
      });
      readyAssignments.push(...assigns);
    } catch {
      // Transient CAS/lease contention on this cage -> defer these assignments for the next sweep
      deferredCount += assigns.length;
    }
  }

  let releasedCount = 0;
  const releasedSlots = new Set<string>();
  for (const ref of readyAssignments) {
    const updAssign = await db.execute(
      "UPDATE swap_assignment SET scan_state = 'RELEASED', exception_code = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'RESERVED'",
      [params.exceptionCode, params.waveId, ref.slotPath, ref.attempt],
    );
    releasedCount += updAssign.affectedRows;
    releasedSlots.add(ref.slotPath);
  }

  if (releasedSlots.size > 0) {
    const slotPaths = Array.from(releasedSlots).sort(compareAscii);
    // Guard against clobbering a slot already re-claimed by a different active wave (`claim_wave_id = W2`)!
    await db.execute(
      `UPDATE topo_slot SET slot_state = CASE WHEN slot_state = 'SWAP_IN_PROGRESS' THEN 'FAULTED' ELSE slot_state END, claim_wave_id = CASE WHEN claim_wave_id = ? THEN NULL ELSE claim_wave_id END, version = version + 1, updated_at = ? WHERE slot_path IN ${buildInPlaceholders(slotPaths.length)} AND (claim_wave_id = ? OR claim_wave_id IS NULL)`,
      [params.waveId, params.nowDb, ...slotPaths, params.waveId],
    );
  }

  // Only clear any remaining claims belonging to this wave (e.g. EXPEDITE_PENDING) once ZERO reservations remain deferred
  if (deferredCount === 0) {
    await db.execute(
      "UPDATE topo_slot SET slot_state = CASE WHEN slot_state = 'SWAP_IN_PROGRESS' THEN 'FAULTED' ELSE slot_state END, claim_wave_id = NULL, version = version + 1, updated_at = ? WHERE claim_wave_id = ?",
      [params.nowDb, params.waveId],
    );
  }

  return { releasedCount, deferredCount };
}

/**
 * Full P-REAPER sweep (`02_DATA_STATE_CONCURRENCY.md` §3.4).
 *
 * Note: Fault-outbox re-apply (row 5), `POWER_ON_PENDING` alert (row 10), DOA outbox retry (row 11),
 * and `BURN_IN` soak-elapsed `RESTOCK` (row 15) are orchestrated in WP-09 `src/workers/reaper.ts`
 * on top of these storage primitives.
 */
export async function runReaperSweep(
  db: DbClient,
  options: ReaperRunOptions,
): Promise<ReaperSweepSummary> {
  const nowDb = await db.nowDbMs();
  const staleIntentAgeMs = options.staleIntentAgeMs ?? STALE_INTENT_AGE_MS;
  const makeId = options.makeId ?? makeDefaultIdFactory(nowDb, options.reaperId);

  const summary: ReaperSweepSummary = {
    intentsRolledForward: 0,
    intentsRolledBack: 0,
    intentsSkippedInFlight: 0,
    pendingLegsCommitted: 0,
    orphanPendingLegsDeleted: 0,
    committingWavesReverted: 0,
    wavesTransitionedVerified: 0,
    holdsExpired: 0,
    reservationsReleased: 0,
    reservationsDeferred: 0,
    plannedWavesExpired: 0,
    certChunksDeleted: 0,
    danglingClaimsCleared: 0,
    staleReservationFindings: 0,
    warnsCleared: 0,
    ttlRowsDeleted: 0,
    unsignedHeadsSigned: 0,
  };

  // 1. Recover stale STARTED move_intents (age > 60 s, fenced against active 120 s async leases)
  const staleIntents = await db.queryLimited<{
    intent_id: string;
    cage_id: string;
    items_json: string;
    wave_id: string | null;
  }>(
    "SELECT intent_id, cage_id, items_json, wave_id FROM move_intent WHERE status = 'STARTED' AND created_at <= ? ORDER BY created_at ASC LIMIT ?",
    [nowDb - staleIntentAgeMs],
    100,
  );
  for (const intent of staleIntents) {
    const outcome = await recoverSingleMoveIntent(db, intent);
    if (outcome === 'ROLLED_FORWARD') summary.intentsRolledForward++;
    else if (outcome === 'ROLLED_BACK') summary.intentsRolledBack++;
    else summary.intentsSkippedInFlight++;
  }

  // 2. Repair PENDING custody_legs & lease-fenced orphan PENDING purge + UNSIGNED head backfill
  const cages = await db.queryLimited<{
    cage_id: string;
    seq: number;
    head_hash: string;
    head_intent_id: string | null;
    signed_root_b64: string | null;
  }>(
    'SELECT cage_id, seq, head_hash, head_intent_id, signed_root_b64 FROM cage_ledger_head LIMIT ?',
    [],
    200,
  );

  for (const cage of cages) {
    const cageId = String(cage.cage_id);
    const { head, canonicalBySeq } = await resolveCanonicalIntentMap(db, cageId);
    if (!head) continue;

    // Find distinct (seq, intent_id) of PENDING legs in this cage
    const pendingRows = await db.queryLimited<{
      seq: number;
      intent_id: string;
      created_at: number;
    }>(
      "SELECT DISTINCT seq, intent_id, created_at FROM custody_leg WHERE cage_id = ? AND commit_state = 'PENDING' LIMIT ?",
      [cageId],
      500,
    );

    let hasOrphans = false;
    const orphanTargets: Array<{ seq: number; intentId: string }> = [];

    for (const pr of pendingRows) {
      const s = Number(pr.seq);
      const iid = String(pr.intent_id);
      if (s <= Number(head.seq) && canonicalBySeq.get(s) === iid) {
        // A6 cosmetic repair
        const upd = await db.execute(
          "UPDATE custody_leg SET commit_state = 'COMMITTED' WHERE cage_id = ? AND seq = ? AND intent_id = ? AND commit_state = 'PENDING'",
          [cageId, s, iid],
        );
        summary.pendingLegsCommitted += upd.affectedRows;
      } else if (
        s <= Number(head.seq) ||
        nowDb - Number(pr.created_at) > INTERACTIVE_LEASE_MS
      ) {
        hasOrphans = true;
        orphanTargets.push({ seq: s, intentId: iid });
      }
    }

    // Delete orphan PENDING legs ONLY while holding an epoch-fenced cage lease (A1) with atomic EXISTS lease fence
    if (hasOrphans) {
      const leaseNow = await db.nowDbMs();
      const gotLease = await db.execute(
        'UPDATE cage_ledger_head SET lease_owner = ?, lease_until = ?, lease_epoch = lease_epoch + 1 WHERE cage_id = ? AND (lease_owner IS NULL OR lease_until < ?)',
        [options.reaperId, leaseNow + INTERACTIVE_LEASE_MS, cageId, leaseNow],
      );
      if (gotLease.affectedRows === 1) {
        let reaperEpoch = 0;
        try {
          const fresh = await resolveCanonicalIntentMap(db, cageId);
          if (fresh.head && fresh.head.lease_owner === options.reaperId) {
            reaperEpoch = Number(fresh.head.lease_epoch ?? 0);
            const curSeq = Number(fresh.head.seq);
            const curPruned = Number(fresh.head.pruned_through_seq);
            let purgedAboveHead = false;
            for (const target of orphanTargets) {
              const delNow = await db.nowDbMs();
              if (target.seq > curSeq) {
                if (!purgedAboveHead) {
                  const del = await db.execute(
                    "DELETE FROM custody_leg WHERE cage_id = ? AND seq > ? AND commit_state = 'PENDING' AND EXISTS (SELECT 1 FROM cage_ledger_head WHERE cage_id = ? AND seq = ? AND lease_owner = ? AND lease_epoch = ? AND lease_until >= ?)",
                    [cageId, curSeq, cageId, curSeq, options.reaperId, reaperEpoch, delNow],
                  );
                  summary.orphanPendingLegsDeleted += del.affectedRows;
                  purgedAboveHead = true;
                }
              } else if (target.seq > curPruned) {
                if (fresh.canonicalBySeq.get(target.seq) === target.intentId) {
                  const upd = await db.execute(
                    "UPDATE custody_leg SET commit_state = 'COMMITTED' WHERE cage_id = ? AND seq = ? AND intent_id = ? AND commit_state = 'PENDING'",
                    [cageId, target.seq, target.intentId],
                  );
                  summary.pendingLegsCommitted += upd.affectedRows;
                } else {
                  const del = await db.execute(
                    "DELETE FROM custody_leg WHERE cage_id = ? AND seq = ? AND intent_id = ? AND commit_state = 'PENDING' AND EXISTS (SELECT 1 FROM cage_ledger_head WHERE cage_id = ? AND seq = ? AND lease_owner = ? AND lease_epoch = ? AND lease_until >= ?)",
                    [cageId, target.seq, target.intentId, cageId, curSeq, options.reaperId, reaperEpoch, delNow],
                  );
                  summary.orphanPendingLegsDeleted += del.affectedRows;
                }
              }
            }
          }
        } finally {
          await db.execute(
            'UPDATE cage_ledger_head SET lease_owner = NULL, lease_until = 0 WHERE cage_id = ? AND lease_owner = ? AND lease_epoch = ?',
            [cageId, options.reaperId, reaperEpoch],
          );
        }
      }
    }

    // Backfill UNSIGNED current head signature when signer is available (`02` §3.5)
    if (options.signer && Number(head.seq) > 0 && !head.signed_root_b64 && head.head_intent_id) {
      try {
        const msg = buildRootSignPayload({
          cageId,
          seq: Number(head.seq),
          headHash: String(head.head_hash),
          headIntentId: String(head.head_intent_id),
        });
        const signed = await options.signer.signRoot(msg);
        if (signed) {
          const backfill = await db.execute(
            'UPDATE cage_ledger_head SET signed_root_b64 = ?, sig_key_id = ?, updated_at = ? WHERE cage_id = ? AND seq = ? AND signed_root_b64 IS NULL',
            [signed.sigB64, signed.keyId, await db.nowDbMs(), cageId, Number(head.seq)],
          );
          if (backfill.affectedRows === 1) summary.unsignedHeadsSigned++;
        }
      } catch {
        // Signer still unavailable; leave UNSIGNED for next reaper pass
      }
    }
  }

  // 3. Revert stale COMMITTING waves (> 10 min with no Jira issue) following 03 §4.4.7 J3 order:
  //    FIRST release reservations & clear claims; ONLY when deferredCount === 0, CAS COMMITTING -> PLANNED!
  const staleCommitting = await db.queryLimited<{ wave_id: string; version: number }>(
    "SELECT wave_id, version FROM swap_wave WHERE status = 'COMMITTING' AND jira_issue_key IS NULL AND updated_at <= ? LIMIT ?",
    [nowDb - STALE_COMMITTING_WAVE_MS],
    50,
  );
  for (const w of staleCommitting) {
    const wid = String(w.wave_id);
    const rel = await releaseWaveReservations(db, {
      waveId: wid,
      exceptionCode: 'COMMIT_REVERTED',
      reaperId: options.reaperId,
      signer: options.signer,
      makeId,
      nowDb,
    });
    summary.reservationsReleased += rel.releasedCount;
    summary.reservationsDeferred += rel.deferredCount;
    if (rel.deferredCount === 0) {
      const rev = await db.execute(
        "UPDATE swap_wave SET status = 'PLANNED', commit_lease_owner = NULL, commit_lease_until = 0, version = version + 1, updated_at = ? WHERE wave_id = ? AND version = ? AND status = 'COMMITTING' AND jira_issue_key IS NULL",
        [nowDb, wid, Number(w.version)],
      );
      if (rev.affectedRows === 1) {
        summary.committingWavesReverted++;
      }
    }
  }

  // 3b. ARM-3 Wave Liveness Sweeper (`AGY-B B3`): any ACTIVE wave that has assignments and zero open
  //     assignments (e.g. after concurrent scan CAS contention) transitions to VERIFIED with a fresh version read.
  const activeWaves = await db.queryLimited<{ wave_id: string }>(
    "SELECT w.wave_id FROM swap_wave w WHERE w.status = 'ACTIVE' AND EXISTS (SELECT 1 FROM swap_assignment a WHERE a.wave_id = w.wave_id) ORDER BY w.updated_at ASC LIMIT ?",
    [],
    100,
  );
  for (const aw of activeWaves) {
    const tr = await tryTransitionWaveToVerified(db, String(aw.wave_id), { nowDbMs: nowDb });
    if (tr.transitioned) {
      summary.wavesTransitionedVerified++;
    }
  }

  // 4. Expire PLANNED waves past expires_at & delete expired wave_cert_chunk after 24 h (`02` §3.4 row 7)
  const expRes = await db.execute(
    "UPDATE swap_wave SET status = 'EXPIRED', version = version + 1, updated_at = ? WHERE status = 'PLANNED' AND expires_at < ?",
    [nowDb, nowDb],
  );
  summary.plannedWavesExpired += expRes.affectedRows;

  const oldExpiredWaves = await db.queryLimited<{ wave_id: string }>(
    "SELECT wave_id FROM swap_wave WHERE status = 'EXPIRED' AND expires_at < ? LIMIT ?",
    [nowDb - CERT_CHUNK_CLEANUP_AGE_MS],
    100,
  );
  for (const ew of oldExpiredWaves) {
    const delC = await db.execute(
      'DELETE FROM wave_cert_chunk WHERE wave_id = ?',
      [String(ew.wave_id)],
    );
    summary.certChunksDeleted += delC.affectedRows;
  }

  // 4b. Release RESERVED assignments in CANCELLED, EXPIRED, or missing waves (`02` §3.4 row 8)
  const orphanReservedWaves = await db.queryLimited<{ wave_id: string; wave_status: string | null }>(
    "SELECT DISTINCT a.wave_id, w.status AS wave_status FROM swap_assignment a LEFT JOIN swap_wave w ON w.wave_id = a.wave_id WHERE a.scan_state = 'RESERVED' AND (w.wave_id IS NULL OR w.status IN ('CANCELLED', 'EXPIRED')) LIMIT ?",
    [],
    100,
  );
  for (const rw of orphanReservedWaves) {
    const exceptionCode: Extract<AssignmentReason, 'COMMIT_REVERTED' | 'WAVE_CANCELLED'> =
      rw.wave_status === 'CANCELLED' ? 'WAVE_CANCELLED' : 'COMMIT_REVERTED';
    const rel = await releaseWaveReservations(db, {
      waveId: String(rw.wave_id),
      exceptionCode,
      reaperId: options.reaperId,
      signer: options.signer,
      makeId,
      nowDb,
    });
    summary.reservationsReleased += rel.releasedCount;
    summary.reservationsDeferred += rel.deferredCount;
  }

  // 4c. X8 Two-Person Rule: Expire timed-out PENDING dispatch holds (`HOLD -> RELEASED(HOLD_EXPIRED)`),
  //     clearing soft holds so spares & slots are never stranded if human approval times out (`I-MCP-1`).
  const expiredHolds = await db.queryLimited<{
    approval_id: string;
    wave_id: string;
    slot_path: string | null;
    version: number;
  }>(
    "SELECT approval_id, wave_id, slot_path, version FROM dispatch_approval WHERE status = 'PENDING' AND hold_expires_at <= ? ORDER BY hold_expires_at ASC LIMIT ?",
    [nowDb],
    100,
  );
  for (const h of expiredHolds) {
    const updHold = await db.execute(
      "UPDATE dispatch_approval SET status = 'EXPIRED', decided_at = ?, decision_reason = 'Hold timed out before human approval', version = version + 1 WHERE approval_id = ? AND status = 'PENDING' AND version = ?",
      [nowDb, String(h.approval_id), Number(h.version)],
    );
    if (updHold.affectedRows === 1) {
      summary.holdsExpired++;
      if (h.slot_path) {
        await db.execute(
          "UPDATE swap_assignment SET scan_state = 'RELEASED', exception_code = 'HOLD_EXPIRED', version = version + 1 WHERE wave_id = ? AND slot_path = ? AND scan_state = 'HOLD'",
          [String(h.wave_id), String(h.slot_path)],
        );
      } else {
        await db.execute(
          "UPDATE swap_assignment SET scan_state = 'PLANNED', exception_code = 'HOLD_EXPIRED', version = version + 1 WHERE wave_id = ? AND scan_state = 'HOLD'",
          [String(h.wave_id)],
        );
      }
      await db.execute(
        "INSERT IGNORE INTO ui_event (event_id, type, refs_json, created_at) VALUES (?, 'DISPATCH_HOLD_EXPIRED', ?, ?)",
        [
          makeId(),
          JSON.stringify({ approvalId: String(h.approval_id), waveId: String(h.wave_id) }),
          nowDb,
        ],
      );
    }
  }

  // 5. Clear dangling topo_slot.claim_wave_id pointing to missing or terminal wave (B3)
  const claimedSlots = await db.queryLimited<{ slot_path: string; claim_wave_id: string }>(
    'SELECT slot_path, claim_wave_id FROM topo_slot WHERE claim_wave_id IS NOT NULL LIMIT ?',
    [],
    500,
  );
  if (claimedSlots.length > 0) {
    const waveIds = Array.from(new Set(claimedSlots.map((s) => String(s.claim_wave_id))));
    const activeSet = new Set<string>();
    for (const wid of waveIds) {
      const wRow = await db.query<{ status: string }>(
        'SELECT status FROM swap_wave WHERE wave_id = ? LIMIT 1',
        [wid],
      );
      const st = wRow[0]?.status;
      if (st && st !== 'CLOSED' && st !== 'CANCELLED' && st !== 'EXPIRED') {
        activeSet.add(wid);
      }
    }
    for (const cs of claimedSlots) {
      if (!activeSet.has(String(cs.claim_wave_id))) {
        const clr = await db.execute(
          'UPDATE topo_slot SET claim_wave_id = NULL, version = version + 1, updated_at = ? WHERE slot_path = ? AND claim_wave_id = ?',
          [nowDb, String(cs.slot_path), String(cs.claim_wave_id)],
        );
        summary.danglingClaimsCleared += clr.affectedRows;
      }
    }
  }

  // 6. Stale RESERVED in ACTIVE wave > 24 h -> raise STALE_RESERVATION finding + INTEGRITY_FINDING ui_event ONLY (NEVER auto-release, D14!)
  // Anchored to COALESCE(u.updated_at, w.created_at) so sibling-slot scans updating swap_wave.updated_at never reset staleness.
  const staleReserved = await db.queryLimited<{
    wave_id: string;
    slot_path: string;
    assigned_serial: string | null;
    demo_batch_id: string | null;
  }>(
    "SELECT a.wave_id, a.slot_path, a.assigned_serial, w.demo_batch_id FROM swap_assignment a JOIN swap_wave w ON w.wave_id = a.wave_id LEFT JOIN serial_unit u ON u.serial = a.assigned_serial WHERE w.status = 'ACTIVE' AND a.scan_state = 'RESERVED' AND COALESCE(u.updated_at, w.created_at) <= ? LIMIT ?",
    [nowDb - STALE_RESERVATION_FINDING_MS],
    100,
  );
  for (const sr of staleReserved) {
    const findingId = makeId();
    const ins = await db.execute(
      "INSERT IGNORE INTO integrity_finding (finding_id, kind, subject_ref, severity, status, open_marker, details_json, detected_at, resolved_at, resolved_by, demo_batch_id) VALUES (?, 'STALE_RESERVATION', ?, 'MEDIUM', 'OPEN', 1, ?, ?, 0, NULL, ?)",
      [
        findingId,
        `${sr.wave_id}:${sr.slot_path}`,
        JSON.stringify({
          waveId: sr.wave_id,
          slotPath: sr.slot_path,
          assignedSerial: sr.assigned_serial,
        }),
        nowDb,
        sr.demo_batch_id ?? null,
      ],
    );
    if (ins.affectedRows === 1) {
      summary.staleReservationFindings++;
      await db.execute(
        "INSERT IGNORE INTO ui_event (event_id, type, refs_json, created_at) VALUES (?, 'INTEGRITY_FINDING', ?, ?)",
        [
          makeId(),
          JSON.stringify({
            findingId,
            kind: 'STALE_RESERVATION',
            waveId: sr.wave_id,
            slotPath: sr.slot_path,
          }),
          nowDb,
        ],
      );
    }
  }

  // 7. Expire slot_state = WARN past warn_until -> HEALTHY
  const warnRes = await db.execute(
    "UPDATE topo_slot SET slot_state = 'HEALTHY', warn_until = 0, version = version + 1, updated_at = ? WHERE slot_state = 'WARN' AND warn_until > 0 AND warn_until < ?",
    [nowDb, nowDb],
  );
  summary.warnsCleared += warnRes.affectedRows;

  // 8. TTL cleanup (`webhook_nonce`, `idempotency_record`, `ui_event`, `agent_call_ledger`, `thermal_rollup`, `snapshot_chunk_log`)
  const ttlDeletes: Array<{ sql: string; cutoff: number }> = [
    { sql: 'DELETE FROM webhook_nonce WHERE expires_at < ? LIMIT 1000', cutoff: nowDb },
    { sql: 'DELETE FROM idempotency_record WHERE expires_at < ? LIMIT 1000', cutoff: nowDb },
    { sql: 'DELETE FROM ui_event WHERE created_at < ? LIMIT 1000', cutoff: nowDb - UI_EVENT_TTL_MS },
    { sql: 'DELETE FROM agent_call_ledger WHERE created_at < ? LIMIT 1000', cutoff: nowDb - AGENT_LEDGER_TTL_MS },
    { sql: "DELETE FROM thermal_rollup WHERE bucket_kind = '1m' AND bucket_start_ms < ? LIMIT 1000", cutoff: nowDb - THERMAL_ROLLUP_1M_TTL_MS },
    { sql: "DELETE FROM thermal_rollup WHERE bucket_kind = '15m' AND bucket_start_ms < ? LIMIT 1000", cutoff: nowDb - THERMAL_ROLLUP_15M_TTL_MS },
    { sql: 'DELETE FROM snapshot_chunk_log WHERE received_at < ? LIMIT 1000', cutoff: nowDb - SNAPSHOT_CHUNK_LOG_TTL_MS },
  ];
  for (const td of ttlDeletes) {
    for (let loop = 0; loop < TTL_DELETE_MAX_LOOPS; loop++) {
      const del = await db.execute(td.sql, [td.cutoff]);
      summary.ttlRowsDeleted += del.affectedRows;
      if (del.affectedRows < TTL_DELETE_BATCH) break;
    }
  }

  return summary;
}
