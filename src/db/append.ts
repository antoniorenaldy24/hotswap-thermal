/**
 * Lease-Fenced Custody Block Append Protocol (`02_DATA_STATE_CONCURRENCY.md` §3.4 P-APPEND, A1–A6).
 *
 * Allowed file for orphan PENDING custody leg cleanup (`tools/check-custody-deletes.ts`, INV-09e).
 */
import type { CustodyLegV1 } from '../contracts/custody';
import type { CustodyChannel } from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import {
  buildCustodyBlock,
  buildRootSignPayload,
  computeGenesisHeadHash,
  type BlockMoveSpec,
} from '../core/custodyCrypto';
import type { PrngPort } from '../core/ulid';
import { computeJitterMs, defaultSleep } from './cas';
import {
  buildMultiRowPlaceholders,
  chunkMultiRowInsert,
  isDuplicateKeyError,
  MAX_MULTIROW_INSERT_BYTES,
  type DbClient,
  type SqlPrimitive,
} from './client';

export const INTERACTIVE_LEASE_MS = 15_000;
export const ASYNC_LEASE_MS = 120_000;
export const APPEND_LEASE_RETRIES = 8;
export const APPEND_A4_DUP_RETRIES = 3;

export interface CustodyRootSignerPort {
  signRoot(payload: Uint8Array): Promise<{ sigB64: string; keyId: string } | null>;
}

export interface CageLedgerHeadRow {
  cage_id: string;
  seq: number;
  head_hash: string;
  head_intent_id: string | null;
  signed_root_b64: string | null;
  sig_key_id: string | null;
  lease_owner: string | null;
  lease_until: number;
  lease_epoch: number;
  pruned_through_seq: number;
  pruned_anchor_hash: string | null;
  pruned_seal_id: string | null;
  updated_at: number;
  demo_batch_id: string | null;
}

export interface AppendBlockInput {
  cageId: string;
  intentId: string;
  channel: CustodyChannel;
  actorAaid: string;
  issueKey: string | null;
  waveId: string | null;
  moves: readonly BlockMoveSpec[];
  demoBatchId?: string | null;
}

export interface AppendBlockOptions {
  leaseMs?: number;
  signer?: CustodyRootSignerPort;
  prng?: PrngPort;
  sleep?: (ms: number) => Promise<void>;
  /** Optional caller-supplied DB epoch ms to avoid redundant `NOW(3)` round-trips (Class M1 budget). */
  nowDbMs?: number;
  /** Optional historical leg timestamp (used ONLY by S6 demo genesis blocks so recent dmesg logs attribute to seeded occupants). */
  blockCreatedAtMs?: number;
  /** Test-only fault injection hook for crash recovery tests (`T-CONC-03`, `T-CONC-12`). */
  crashAfterStep?: 'A4' | 'A5';
  /** Test-only hook invoked right after A1 lease acquisition (before A2 head read). */
  onAfterLeaseAcquired?: (info: { cageId: string; intentId: string }) => Promise<void>;
  /** Test-only hook invoked right after A2 head read (before A3/A4, to test post-A2 straggler fencing). */
  onAfterHeadRead?: (info: { cageId: string; intentId: string; seq: number; leaseEpoch: number }) => Promise<void>;
}

export interface AppendBlockResult {
  cageId: string;
  seq: number;
  headHash: string;
  intentId: string;
  signedRootB64: string | null;
  sigKeyId: string | null;
  legs: CustodyLegV1[];
  createdAt: number;
}

/**
 * Ensures `cage_ledger_head` exists for `cageId` initialized at genesis (`seq = 0`).
 */
export async function ensureCageLedgerHead(
  db: DbClient,
  cageId: string,
  demoBatchId: string | null = null,
  nowDbMs?: number,
): Promise<void> {
  const nowDb = nowDbMs ?? (await db.nowDbMs());
  const genesisHash = computeGenesisHeadHash(cageId);
  await db.execute(
    'INSERT IGNORE INTO cage_ledger_head (cage_id, seq, head_hash, head_intent_id, signed_root_b64, sig_key_id, lease_owner, lease_until, lease_epoch, pruned_through_seq, pruned_anchor_hash, pruned_seal_id, updated_at, demo_batch_id) VALUES (?, 0, ?, NULL, NULL, NULL, NULL, 0, 0, 0, NULL, NULL, ?, ?)',
    [cageId, genesisHash, nowDb, demoBatchId],
  );
}

const LEG_INSERT_PREFIX =
  'INSERT INTO custody_leg (cage_id, seq, leg, intent_id, prev_intent_id, serial, loc_ref, delta, event_type, channel, serial_version, actor_aaid, issue_key, wave_id, prev_hash, entry_hash, commit_state, created_at, demo_batch_id) VALUES ';

function legToParams(leg: CustodyLegV1, demoBatchId: string | null): SqlPrimitive[] {
  return [
    leg.cageId,
    leg.seq,
    leg.leg,
    leg.intentId,
    leg.prevIntentId,
    leg.serial,
    leg.locRef,
    leg.delta,
    leg.eventType,
    leg.channel,
    leg.serialVersion,
    leg.actorAaid,
    leg.issueKey,
    leg.waveId,
    leg.prevHash,
    leg.entryHash,
    leg.commitState,
    leg.createdAt,
    demoBatchId,
  ];
}

/**
 * Executes P-APPEND A1..A6 (`02_DATA_STATE_CONCURRENCY.md` §3.4).
 * Single commit point is A5 (`UPDATE cage_ledger_head ... WHERE cage_id=? AND seq=? AND lease_owner=?`).
 */
export async function appendCustodyBlock(
  db: DbClient,
  input: AppendBlockInput,
  options: AppendBlockOptions = {},
): Promise<AppendBlockResult> {
  const leaseMs = options.leaseMs ?? INTERACTIVE_LEASE_MS;
  const sleep = options.sleep ?? defaultSleep;
  const demoBatchId = input.demoBatchId ?? null;

  // A1: Acquire cage lease (up to 8 retries with 25–200 ms jitter).
  // Lazily initialize `cage_ledger_head` ONLY on first 0-row miss to save 2 statements on steady-state appends (Class M1).
  let nowDb = options.nowDbMs ?? (await db.nowDbMs());
  let leased = false;
  let ensuredHead = false;
  let newlyCreatedHead = false;
  for (let attempt = 0; attempt <= APPEND_LEASE_RETRIES; attempt++) {
    if (attempt > 0) {
      nowDb = await db.nowDbMs();
    }
    const res = await db.execute(
      'UPDATE cage_ledger_head SET lease_owner = ?, lease_until = ?, lease_epoch = lease_epoch + 1 WHERE cage_id = ? AND (lease_owner IS NULL OR lease_until < ?)',
      [input.intentId, nowDb + leaseMs, input.cageId, nowDb],
    );
    if (res.affectedRows === 1) {
      leased = true;
      break;
    }
    if (!ensuredHead) {
      // Cold cage: atomically initialize genesis head AND acquire fenced lease (lease_epoch=1) in 1 statement (Class M1 budget)
      const genesisHash = computeGenesisHeadHash(input.cageId);
      const insHead = await db.execute(
        'INSERT IGNORE INTO cage_ledger_head (cage_id, seq, head_hash, head_intent_id, signed_root_b64, sig_key_id, lease_owner, lease_until, lease_epoch, pruned_through_seq, pruned_anchor_hash, pruned_seal_id, updated_at, demo_batch_id) VALUES (?, 0, ?, NULL, NULL, NULL, ?, ?, 1, 0, NULL, NULL, ?, ?)',
        [input.cageId, genesisHash, input.intentId, nowDb + leaseMs, nowDb, demoBatchId],
      );
      ensuredHead = true;
      if (insHead.affectedRows === 1) {
        leased = true;
        newlyCreatedHead = true;
        break;
      }
      const coldRetry = await db.execute(
        'UPDATE cage_ledger_head SET lease_owner = ?, lease_until = ?, lease_epoch = lease_epoch + 1 WHERE cage_id = ? AND (lease_owner IS NULL OR lease_until < ?)',
        [input.intentId, nowDb + leaseMs, input.cageId, nowDb],
      );
      if (coldRetry.affectedRows === 1) {
        leased = true;
        break;
      }
    }
    if (attempt < APPEND_LEASE_RETRIES) {
      const waitMs = computeJitterMs(25, 200, options.prng);
      if (waitMs > 0) await sleep(waitMs);
    }
  }
  if (!leased) {
    throw new HotswapError('E_CONFLICT_BUSY', `Could not acquire cage ledger lease for ${input.cageId}`);
  }

  if (options.onAfterLeaseAcquired) {
    await options.onAfterLeaseAcquired({ cageId: input.cageId, intentId: input.intentId });
  }

  // A2: Read current head + monotonic fencing token (`lease_epoch`, ARM-2 / AB-02) under lease
  const headRows = await db.query<
    Pick<CageLedgerHeadRow, 'seq' | 'head_hash' | 'head_intent_id' | 'lease_epoch'>
  >(
    'SELECT seq, head_hash, head_intent_id, lease_epoch FROM cage_ledger_head WHERE cage_id = ? AND lease_owner = ?',
    [input.cageId, input.intentId],
  );
  if (headRows.length !== 1) {
    throw new HotswapError('E_LEASE_LOST', `Lost cage ledger lease on ${input.cageId} at A2`);
  }
  const h = Number(headRows[0]!.seq);
  const prevHash = String(headRows[0]!.head_hash);
  const prevIntentId = headRows[0]!.head_intent_id ? String(headRows[0]!.head_intent_id) : null;
  const leaseEpoch = Number(headRows[0]!.lease_epoch ?? 0);
  const nextSeq = h + 1;

  if (options.onAfterHeadRead) {
    await options.onAfterHeadRead({ cageId: input.cageId, intentId: input.intentId, seq: h, leaseEpoch });
    nowDb = await db.nowDbMs();
  }

  // A3 + A4: Atomically epoch+lease-fenced orphan PENDING purge at seq > h, then insert chunked <= 512 KiB legs
  let built: { legs: CustodyLegV1[]; newHeadHash: string } | null = null;
  let createdAt = 0;

  for (let dupAttempt = 0; dupAttempt < APPEND_A4_DUP_RETRIES; dupAttempt++) {
    if (dupAttempt > 0) {
      nowDb = await db.nowDbMs();
      // Re-verify unexpired fenced lease ownership after an A4 duplicate-key collision so revoked stragglers abort cleanly
      const leaseStillValid = await db.query<{ seq: number }>(
        'SELECT seq FROM cage_ledger_head WHERE cage_id = ? AND seq = ? AND lease_owner = ? AND lease_epoch = ? AND lease_until >= ? LIMIT 1',
        [input.cageId, h, input.intentId, leaseEpoch, nowDb],
      );
      if (leaseStillValid.length !== 1) {
        throw new HotswapError('E_LEASE_LOST', `Lost or expired cage ledger lease on ${input.cageId} before A3/A4 retry`);
      }
    }

    // A3 (INV-09e allowed: append.ts with commit_state = 'PENDING' + atomic EXISTS epoch+lease fence at exact seq=h).
    // Skip on first pass when cage_ledger_head was just created in A1 (zero prior leases possible -> keeps cold cage == warm cage Class M1 budget).
    if (!(newlyCreatedHead && dupAttempt === 0)) {
      await db.execute(
        "DELETE FROM custody_leg WHERE cage_id = ? AND seq > ? AND commit_state = 'PENDING' AND EXISTS (SELECT 1 FROM cage_ledger_head WHERE cage_id = ? AND seq = ? AND lease_owner = ? AND lease_epoch = ? AND lease_until >= ?)",
        [input.cageId, h, input.cageId, h, input.intentId, leaseEpoch, nowDb],
      );
    }

    createdAt = options.blockCreatedAtMs ?? nowDb;
    built = buildCustodyBlock({
      cageId: input.cageId,
      seq: nextSeq,
      intentId: input.intentId,
      prevIntentId,
      prevHeadHash: prevHash,
      channel: input.channel,
      actorAaid: input.actorAaid,
      issueKey: input.issueKey,
      waveId: input.waveId,
      createdAt,
      moves: input.moves,
    });

    const chunks = chunkMultiRowInsert(
      LEG_INSERT_PREFIX,
      built.legs,
      (leg) => legToParams(leg, demoBatchId),
      MAX_MULTIROW_INSERT_BYTES,
      500,
    );

    let duplicateHit = false;
    for (const chunk of chunks) {
      const sqlStmt = LEG_INSERT_PREFIX + buildMultiRowPlaceholders(chunk.items.length, 19);
      try {
        await db.execute(sqlStmt, chunk.params);
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          duplicateHit = true;
          break;
        }
        throw err;
      }
    }

    if (!duplicateHit) {
      break;
    }
    if (dupAttempt === APPEND_A4_DUP_RETRIES - 1) {
      // Release fenced lease before surfacing E_CONFLICT_BUSY so healthy writers are not stalled 15 s
      await db.execute(
        'UPDATE cage_ledger_head SET lease_owner = NULL, lease_until = 0 WHERE cage_id = ? AND lease_owner = ? AND lease_epoch = ?',
        [input.cageId, input.intentId, leaseEpoch],
      );
      throw new HotswapError(
        'E_CONFLICT_BUSY',
        `Straggling expired writer repeatedly collided at A4 on ${input.cageId} seq=${nextSeq}`,
      );
    }
  }

  const finalBlock = built!;
  if (options.crashAfterStep === 'A4') {
    throw new HotswapError('E_INTERNAL', 'Injected crash after P-APPEND A4');
  }

  // Sign new head root; degrade gracefully to UNSIGNED if KVS/signer unavailable (`02` §3.5, `06` §7.5)
  let signedRootB64: string | null = null;
  let sigKeyId: string | null = null;
  if (options.signer) {
    try {
      const payload = buildRootSignPayload({
        cageId: input.cageId,
        seq: nextSeq,
        headHash: finalBlock.newHeadHash,
        headIntentId: input.intentId,
      });
      const signed = await options.signer.signRoot(payload);
      if (signed) {
        signedRootB64 = signed.sigB64;
        sigKeyId = signed.keyId;
      }
    } catch {
      signedRootB64 = null;
      sigKeyId = null;
    }
  }

  // A5: Single atomic commit point strictly fenced by monotonic `lease_epoch` (`ARM-2`, `AB-02`)
  const commitRes = await db.execute(
    'UPDATE cage_ledger_head SET seq = ?, head_hash = ?, head_intent_id = ?, signed_root_b64 = ?, sig_key_id = ?, lease_owner = NULL, lease_until = 0, updated_at = ? WHERE cage_id = ? AND seq = ? AND lease_owner = ? AND lease_epoch = ?',
    [
      nextSeq,
      finalBlock.newHeadHash,
      input.intentId,
      signedRootB64,
      sigKeyId,
      createdAt,
      input.cageId,
      h,
      input.intentId,
      leaseEpoch,
    ],
  );
  if (commitRes.affectedRows !== 1) {
    throw new HotswapError('E_LEASE_LOST', `Lost fenced cage ledger lease (epoch=${leaseEpoch}) on ${input.cageId} at A5 commit point`);
  }

  if (options.crashAfterStep === 'A5') {
    throw new HotswapError('E_INTERNAL', 'Injected crash after P-APPEND A5');
  }

  // A6: Cosmetic commit_state flip (readers use P-APPEND visibility rule)
  await db.execute(
    "UPDATE custody_leg SET commit_state = 'COMMITTED' WHERE cage_id = ? AND seq = ? AND intent_id = ?",
    [input.cageId, nextSeq, input.intentId],
  );

  return {
    cageId: input.cageId,
    seq: nextSeq,
    headHash: finalBlock.newHeadHash,
    intentId: input.intentId,
    signedRootB64,
    sigKeyId,
    legs: finalBlock.legs.map((l) => ({ ...l, commitState: 'COMMITTED' as const })),
    createdAt,
  };
}

/**
 * Exact `committed(I)` recovery predicate (`02_DATA_STATE_CONCURRENCY.md` §3.4):
 * `committed(I) <=> head.head_intent_id = I OR EXISTS (custody_leg WITH prev_intent_id = I)`.
 */
export async function isIntentCommitted(
  db: DbClient,
  cageId: string,
  intentId: string,
): Promise<{ committed: boolean; seq: number | null }> {
  const headRows = await db.query<{ seq: number; head_intent_id: string | null }>(
    'SELECT seq, head_intent_id FROM cage_ledger_head WHERE cage_id = ? LIMIT 1',
    [cageId],
  );
  const head = headRows[0];
  if (head && head.head_intent_id === intentId) {
    return { committed: true, seq: Number(head.seq) };
  }

  const nextRows = await db.query<{ seq: number }>(
    'SELECT seq FROM custody_leg WHERE cage_id = ? AND prev_intent_id = ? LIMIT 1',
    [cageId, intentId],
  );
  if (nextRows.length > 0) {
    return { committed: true, seq: Number(nextRows[0]!.seq) - 1 };
  }
  return { committed: false, seq: null };
}

/**
 * Resolves the canonical `intent_id` for every retained `seq in (pruned_through_seq, head.seq]`
 * by walking backwards from `head.head_intent_id` via leg-0 `prev_intent_id` (`02` §3.4 Visibility Rule).
 */
export async function resolveCanonicalIntentMap(
  db: DbClient,
  cageId: string,
): Promise<{
  head: CageLedgerHeadRow | null;
  canonicalBySeq: Map<number, string>;
}> {
  const headRows = await db.query<CageLedgerHeadRow>(
    'SELECT cage_id, seq, head_hash, head_intent_id, signed_root_b64, sig_key_id, lease_owner, lease_until, lease_epoch, pruned_through_seq, pruned_anchor_hash, pruned_seal_id, updated_at, demo_batch_id FROM cage_ledger_head WHERE cage_id = ? LIMIT 1',
    [cageId],
  );
  const head = headRows[0] ?? null;
  const canonicalBySeq = new Map<number, string>();
  if (!head || head.seq <= head.pruned_through_seq || !head.head_intent_id) {
    return { head, canonicalBySeq };
  }

  // Keyset-paged load of leg=0 rows in (pruned_through_seq, head.seq] using (seq, intent_id)
  // so multiple rows sharing the same seq (e.g. canonical + orphan PENDING) never straddle a page boundary.
  const leg0BySeqIntent = new Map<string, string | null>();
  let cursorSeq = Number(head.pruned_through_seq);
  let cursorIntent = '';
  const maxSeq = Number(head.seq);

  for (;;) {
    const page = await db.queryLimited<{ seq: number; intent_id: string; prev_intent_id: string | null }>(
      'SELECT seq, intent_id, prev_intent_id FROM custody_leg WHERE cage_id = ? AND leg = 0 AND seq <= ? AND (seq > ? OR (seq = ? AND intent_id > ?)) ORDER BY seq ASC, intent_id ASC LIMIT ?',
      [cageId, maxSeq, cursorSeq, cursorSeq, cursorIntent],
      2000,
    );
    if (page.length === 0) break;
    for (const r of page) {
      const s = Number(r.seq);
      const iid = String(r.intent_id);
      leg0BySeqIntent.set(`${s}|${iid}`, r.prev_intent_id ? String(r.prev_intent_id) : null);
      cursorSeq = s;
      cursorIntent = iid;
    }
    if (page.length < 2000) break;
  }

  // Walk backward from head.seq down to pruned_through_seq + 1
  let curSeq = maxSeq;
  let curIntent: string | null = String(head.head_intent_id);
  const minSeq = Number(head.pruned_through_seq) + 1;

  while (curSeq >= minSeq && curIntent) {
    canonicalBySeq.set(curSeq, curIntent);
    curIntent = leg0BySeqIntent.get(`${curSeq}|${curIntent}`) ?? null;
    curSeq--;
  }

  return { head, canonicalBySeq };
}
