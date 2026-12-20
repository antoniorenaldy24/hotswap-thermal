/**
 * Prefix-Only Custody Compaction Anchored to Signed EPOCH Head (`02_DATA_STATE_CONCURRENCY.md` §3.4 P-PRUNE, C2).
 *
 * Allowed file for prefix-only `DELETE FROM custody_leg WHERE cage_id = ? AND seq <= ?`
 * (`tools/check-custody-deletes.ts`, INV-09e, T-CUS-17, T-CUS-19, T-SEC-23).
 */
import { HotswapError } from '../contracts/errors';
import { buildEpochSealSignPayload } from '../core/custodyCrypto';
import type { Ed25519VerifyPort } from '../core/ports';
import type { DbClient } from './client';
import type { SqlJobGovernor } from './governor';

export const DEFAULT_MIN_RETENTION_DAYS = 180;
export const DEFAULT_PRUNE_AT_QUOTA_PCT = 70;
export const PRUNE_DELETE_BATCH_SIZE = 5000;

export interface PruneCustodyInput {
  cageId: string;
  toSeq: number;
  actorAaid: string;
  auditId: string;
  verifyPort: Ed25519VerifyPort;
  minRetentionDays?: number;
  pruneAtQuotaPct?: number;
  estimatedStoragePct?: number;
  adminExplicit?: boolean;
  governor?: SqlJobGovernor;
}

export interface PruneCustodyResult {
  pruned: boolean;
  cageId: string;
  fromSeq: number;
  toSeq: number;
  rowsDeleted: number;
  sealIds: string[];
  pausedForBudget: boolean;
  guardFailed?: 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6';
  reason?: string;
}

interface EpochSealDbRow extends Record<string, unknown> {
  seal_id: string;
  cage_id: string;
  from_seq: number;
  to_seq: number;
  merkle_root: string;
  to_head_hash: string | null;
  to_head_intent_id: string | null;
  sig_b64: string;
  sig_key_id: string;
  sealed_at: number;
  exported_at: number;
  export_sha256: string | null;
}

/**
 * Executes P-PRUNE R0..R3 (`02_DATA_STATE_CONCURRENCY.md` §3.4 P-PRUNE).
 * Evaluates ALL 6 guards G1–G6 before advancing `pruned_through_seq` (R1 commit point)
 * and truncating the prefix `WHERE cage_id = ? AND seq <= ? LIMIT 5000` (R2).
 */
export async function pruneCustodyPrefix(
  db: DbClient,
  input: PruneCustodyInput,
): Promise<PruneCustodyResult> {
  const minRetentionDays = input.minRetentionDays ?? DEFAULT_MIN_RETENTION_DAYS;
  const pruneAtQuotaPct = input.pruneAtQuotaPct ?? DEFAULT_PRUNE_AT_QUOTA_PCT;
  const nowDb = await db.nowDbMs();

  // Read current head
  const headRows = await db.query<{
    seq: number;
    pruned_through_seq: number;
  }>(
    'SELECT seq, pruned_through_seq FROM cage_ledger_head WHERE cage_id = ? LIMIT 1',
    [input.cageId],
  );
  const head = headRows[0];
  if (!head) {
    throw new HotswapError('E_NOT_FOUND', `No cage_ledger_head found for ${input.cageId}`);
  }
  const headSeq = Number(head.seq);
  const prevPruned = Number(head.pruned_through_seq);

  const failGuard = (
    guard: 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6',
    reason: string,
  ): PruneCustodyResult => ({
    pruned: false,
    cageId: input.cageId,
    fromSeq: prevPruned + 1,
    toSeq: input.toSeq,
    rowsDeleted: 0,
    sealIds: [],
    pausedForBudget: false,
    guardFailed: guard,
    reason,
  });

  // G6: Policy trigger (quota >= threshold OR explicit admin click)
  const quotaMet = (input.estimatedStoragePct ?? 0) >= pruneAtQuotaPct;
  if (!quotaMet && !input.adminExplicit) {
    return failGuard(
      'G6',
      `Storage ${input.estimatedStoragePct ?? 0}% < ${pruneAtQuotaPct}% threshold and adminExplicit not set`,
    );
  }

  // G3 (part 1): :to < head.seq and :to > prevPruned
  if (!Number.isInteger(input.toSeq) || input.toSeq <= prevPruned || input.toSeq >= headSeq) {
    return failGuard(
      'G3',
      `toSeq (${input.toSeq}) must satisfy prevPruned (${prevPruned}) < toSeq < head.seq (${headSeq})`,
    );
  }

  // G1 & G2: Load EPOCH seals covering (prevPruned, toSeq]
  const seals = await db.queryLimited<EpochSealDbRow>(
    "SELECT seal_id, cage_id, from_seq, to_seq, merkle_root, to_head_hash, to_head_intent_id, sig_b64, sig_key_id, sealed_at, exported_at, export_sha256 FROM custody_seal WHERE cage_id = ? AND kind = 'EPOCH' AND to_seq > ? AND to_seq <= ? ORDER BY from_seq ASC, to_seq ASC LIMIT ?",
    [input.cageId, prevPruned, input.toSeq],
    1000,
  );

  // Load CUSTODY signing public keys only (`02` §3.5 key-purpose separation)
  const keyRows = await db.queryLimited<{ key_id: string; public_key_b64: string }>(
    "SELECT key_id, public_key_b64 FROM signing_key WHERE purpose = 'CUSTODY' LIMIT ?",
    [],
    500,
  );
  const pubById = new Map(keyRows.map((k) => [String(k.key_id), String(k.public_key_b64)]));

  // Find a contiguous path of EPOCH seals covering (prevPruned, toSeq] (handles overlapping/duplicate from_seq seals)
  const byFromSeq = new Map<number, EpochSealDbRow[]>();
  for (const s of seals) {
    const fSeq = Number(s.from_seq);
    const tSeq = Number(s.to_seq);
    if (tSeq <= fSeq || tSeq > input.toSeq) continue;
    let bucket = byFromSeq.get(fSeq);
    if (!bucket) {
      bucket = [];
      byFromSeq.set(fSeq, bucket);
    }
    bucket.push(s);
  }

  const visited = new Set<number>();
  const findContiguousPath = (start: number): EpochSealDbRow[] | null => {
    if (start === input.toSeq) return [];
    if (visited.has(start)) return null;
    visited.add(start);
    const nextSeals = byFromSeq.get(start) ?? [];
    for (const s of nextSeals) {
      const rest = findContiguousPath(Number(s.to_seq));
      if (rest !== null) {
        return [s, ...rest];
      }
    }
    return null;
  };

  const coveredSeals = findContiguousPath(prevPruned);
  if (!coveredSeals || coveredSeals.length === 0) {
    return failGuard(
      'G1',
      `Contiguous EPOCH seals do not cover (${prevPruned}, ${input.toSeq}]`,
    );
  }

  // Verify G1 signatures + to_head_hash / to_head_intent_id + G2 export fields
  for (const s of coveredSeals) {
    if (!s.to_head_hash || !s.to_head_intent_id) {
      return failGuard('G1', `EPOCH seal ${s.seal_id} missing to_head_hash or to_head_intent_id`);
    }
    const pub = pubById.get(String(s.sig_key_id));
    if (!pub) {
      return failGuard('G1', `EPOCH seal ${s.seal_id} references unknown signing_key ${s.sig_key_id}`);
    }
    const msg = buildEpochSealSignPayload({
      cageId: String(s.cage_id),
      fromSeq: Number(s.from_seq),
      toSeq: Number(s.to_seq),
      merkleRoot: String(s.merkle_root),
      toHeadHash: String(s.to_head_hash),
      toHeadIntentId: String(s.to_head_intent_id),
    });
    if (!input.verifyPort.ed25519Verify(pub, msg, String(s.sig_b64))) {
      return failGuard('G1', `EPOCH seal ${s.seal_id} signature invalid`);
    }
    if (Number(s.exported_at) <= 0 || !s.export_sha256) {
      return failGuard('G2', `EPOCH seal ${s.seal_id} has not been exported (exported_at/export_sha256 missing)`);
    }
  }

  const lastSeal = coveredSeals[coveredSeals.length - 1]!;
  // G3 (part 2): retention window
  const retentionCutoff = nowDb - minRetentionDays * 86_400_000;
  if (Number(lastSeal.sealed_at) >= retentionCutoff) {
    return failGuard(
      'G3',
      `Last seal sealed_at (${lastSeal.sealed_at}) is newer than ${minRetentionDays}-day retention cutoff (${retentionCutoff})`,
    );
  }

  // G4: No in-flight STARTED move_intent in this cage (protects committed(I) liveness)
  const inFlight = await db.query<{ intent_id: string }>(
    "SELECT intent_id FROM move_intent WHERE cage_id = ? AND status = 'STARTED' LIMIT 1",
    [input.cageId],
  );
  if (inFlight.length > 0) {
    return failGuard('G4', `In-flight STARTED move_intent ${inFlight[0]!.intent_id} exists in cage ${input.cageId}`);
  }

  // G5: No open wave (COMMITTING/ACTIVE/VERIFIED) has custody legs in seq <= toSeq (single indexed JOIN, no truncation)
  const openWaveHit = await db.query<{ wave_id: string; seq: number }>(
    "SELECT w.wave_id, l.seq FROM swap_wave w INNER JOIN custody_leg l ON l.wave_id = w.wave_id WHERE w.status IN ('COMMITTING', 'ACTIVE', 'VERIFIED') AND l.cage_id = ? AND l.seq <= ? LIMIT 1",
    [input.cageId, input.toSeq],
  );
  if (openWaveHit.length > 0) {
    return failGuard(
      'G5',
      `Open wave ${openWaveHit[0]!.wave_id} still references custody_leg seq=${openWaveHit[0]!.seq} <= ${input.toSeq}`,
    );
  }

  // R1: Commit point — advance pruned_through_seq & anchor hash atomically
  const r1 = await db.execute(
    'UPDATE cage_ledger_head SET pruned_through_seq = ?, pruned_anchor_hash = ?, pruned_seal_id = ?, updated_at = ? WHERE cage_id = ? AND pruned_through_seq = ? AND seq > ?',
    [
      input.toSeq,
      String(lastSeal.to_head_hash),
      String(lastSeal.seal_id),
      nowDb,
      input.cageId,
      prevPruned,
      input.toSeq,
    ],
  );
  if (r1.affectedRows !== 1) {
    return failGuard('G3', `R1 CAS lost on ${input.cageId} (concurrent prune or head change)`);
  }

  // R2: Prefix-only deletion in 5,000-row batches (`tools/check-custody-deletes.ts` verified predicate!)
  let rowsDeleted = 0;
  let pausedForBudget = false;

  for (;;) {
    if (input.governor?.checkPause().shouldPause) {
      pausedForBudget = true;
      break;
    }
    const del = await db.execute(
      'DELETE FROM custody_leg WHERE cage_id = ? AND seq <= ? LIMIT 5000',
      [input.cageId, input.toSeq],
    );
    rowsDeleted += del.affectedRows;
    if (del.affectedRows < PRUNE_DELETE_BATCH_SIZE) {
      break;
    }
  }

  // R3: Audit log
  const sealIds = coveredSeals.map((s) => String(s.seal_id));
  await db.execute(
    'INSERT INTO audit_log (audit_id, actor_aaid, action, subject, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [
      input.auditId,
      input.actorAaid,
      'CUSTODY_PRUNED',
      input.cageId,
      JSON.stringify({
        cage: input.cageId,
        from: prevPruned + 1,
        to: input.toSeq,
        rowsDeleted,
        sealIds,
        pausedForBudget,
      }),
      await db.nowDbMs(),
    ],
  );

  return {
    pruned: true,
    cageId: input.cageId,
    fromSeq: prevPruned + 1,
    toSeq: input.toSeq,
    rowsDeleted,
    sealIds,
    pausedForBudget,
  };
}

/**
 * Resumes P-PRUNE R2 prefix deletion idempotently after a SQL budget pause (`02` §3.4 P-PRUNE R2).
 * Only deletes legs strictly `<= head.pruned_through_seq` already committed at R1.
 */
export async function resumePruneDeletion(
  db: DbClient,
  cageId: string,
  governor?: SqlJobGovernor,
): Promise<{ prunedThroughSeq: number; rowsDeleted: number; pausedForBudget: boolean }> {
  const headRows = await db.query<{ pruned_through_seq: number }>(
    'SELECT pruned_through_seq FROM cage_ledger_head WHERE cage_id = ? LIMIT 1',
    [cageId],
  );
  const prunedThroughSeq = Number(headRows[0]?.pruned_through_seq ?? 0);
  if (prunedThroughSeq <= 0) {
    return { prunedThroughSeq: 0, rowsDeleted: 0, pausedForBudget: false };
  }

  let rowsDeleted = 0;
  let pausedForBudget = false;
  for (;;) {
    if (governor?.checkPause().shouldPause) {
      pausedForBudget = true;
      break;
    }
    const del = await db.execute(
      'DELETE FROM custody_leg WHERE cage_id = ? AND seq <= ? LIMIT 5000',
      [cageId, prunedThroughSeq],
    );
    rowsDeleted += del.affectedRows;
    if (del.affectedRows < PRUNE_DELETE_BATCH_SIZE) {
      break;
    }
  }
  return { prunedThroughSeq, rowsDeleted, pausedForBudget };
}

/**
 * Audited demo-cleanup prefix purge (`02` §3.6 Cleanup, INV-09e, INV-12).
 * Verifies `cage_ledger_head.demo_batch_id = batchId` so non-demo cages can NEVER be touched,
 * and uses the strict prefix predicate `(cage_id = ? AND seq <= ?)` verified by `check-custody-deletes`.
 */
export async function purgeDemoCageCustodyPrefix(
  db: DbClient,
  cageId: string,
  batchId: string,
): Promise<number> {
  const headRows = await db.query<{ seq: number; demo_batch_id: string | null }>(
    'SELECT seq, demo_batch_id FROM cage_ledger_head WHERE cage_id = ? LIMIT 1',
    [cageId],
  );
  const head = headRows[0];
  if (!head || head.demo_batch_id !== batchId) {
    return 0;
  }
  const maxSeq = Math.max(Number(head.seq), 0) + 1000;
  let totalDeleted = 0;
  for (;;) {
    const del = await db.execute(
      'DELETE FROM custody_leg WHERE cage_id = ? AND seq <= ? AND demo_batch_id = ? LIMIT 1000',
      [cageId, maxSeq, batchId],
    );
    totalDeleted += del.affectedRows;
    if (del.affectedRows < 1000) break;
  }
  return totalDeleted;
}
