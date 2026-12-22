/**
 * `jira:workflowValidator` (`verified-swap-gate`, `06` §7.3, `02` §3.3.4, C3 & H4-P4, T-WF-01..10).
 *
 * - Upserts passive heartbeat `validator.lastSeen` on EVERY invocation (< 20 ms, zero `manage:jira-configuration`).
 * - Neutral ALLOW (`{ result: true }`) for non-HOTSWAP issues.
 * - Uses shared verbatim `queryLatestOpenAssignments` (`latestOpen(W)`) so superseded `FAILED_DOA` rows
 *   never block once `attempt+1` reaches `VERIFIED`, while latest `FAILED_DOA` / `INSTALLED_SCANNED` / `RESERVED` block.
 * - Verifies per-wave custody chain integrity (recomputing `entry_hash` including `LP(channel)` and confirming
 *   every wave block is canonical & seam-anchored) before returning ALLOW.
 * - Fails CLOSED on any SQL error or > 4 s internal deadline.
 */
import { closeVerifiedWave } from '../app/waves/waveCommitService';
import { verifyCageChain } from '../core/custodyCrypto';
import { compareAscii } from '../core/ports';
import { DbClient } from '../db/client';
import {
  getCageLedgerHead,
  getCustodySeal,
  listAllCanonicalLegsForCage,
  listSigningKeys,
} from '../db/custodyRepo';
import { recordValidatorHeartbeat } from '../db/securityRepo';
import { getWaveByIssueKey, queryLatestOpenAssignments } from '../db/waveRepo';
import { verifyEd25519 } from '../platform/crypto';

export const VALIDATOR_DEADLINE_MS = 4_000;

export const VALIDATOR_FAIL_CLOSED_MESSAGE =
  'HOTSWAP verification temporarily unavailable — retry in a minute. Jira admins may apply label hotswap-override with a reason (audited).';

export interface ValidatorPayload {
  issue?: { key?: string };
  transition?: {
    to?: {
      statusCategory?: { key?: string };
    };
  };
}

export interface ValidatorResponse {
  result: boolean;
  errorMessage?: string;
}

export interface ValidatorDeps {
  db?: DbClient;
  deadlineMs?: number;
  /** Explicitly close a VERIFIED wave (`VERIFIED -> CLOSED`) upon ALLOW (default: when transition targets Done). */
  closeOnResolve?: boolean;
}

function formatOpenStateDetail(scanState: string): string {
  switch (scanState) {
    case 'HOLD':
      return 'HOLD — awaiting human approval (two-person rule)';
    case 'RESERVED':
      return 'awaiting pull/install scan';
    case 'PULLED_SCANNED':
      return 'awaiting install scan';
    case 'INSTALLED_SCANNED':
      return 'INSTALLED_SCANNED — awaiting power-on confirmation';
    case 'FAILED_DOA':
      return 'FAILED_DOA — awaiting retry';
    case 'EXCEPTION':
      return 'EXCEPTION — requires NOC resolution';
    default:
      return scanState;
  }
}

async function runValidationCore(
  db: DbClient,
  issueKey: string,
  shouldCloseOnAllow: boolean,
): Promise<ValidatorResponse> {
  // 1. Lookup swap wave by issue key — neutral ALLOW for non-HOTSWAP issues
  //    (record passive heartbeat best-effort AFTER neutral check so heartbeat SQL hiccups never block unrelated issues)
  const wave = await getWaveByIssueKey(db, issueKey);
  if (!wave) {
    await recordValidatorHeartbeat(db, issueKey).catch(() => undefined);
    return { result: true };
  }

  // 2. Passive heartbeat upsert (`< 20 ms`, H4-P4, best-effort)
  await recordValidatorHeartbeat(db, issueKey).catch(() => undefined);

  // 3. Evaluate shared verbatim `latestOpen(W)` (`02` §3.3.4)
  const open = await queryLatestOpenAssignments(db, String(wave.wave_id));

  if ((wave.status !== 'VERIFIED' && wave.status !== 'CLOSED') || open.length > 0) {
    if (open.length > 0) {
      const listed = open
        .slice(0, 5)
        .map((r) => `${r.slot_path} (${formatOpenStateDetail(r.scan_state)})`)
        .join(', ');
      const countLabel = open.length > 5 ? '5+' : String(open.length);
      return {
        result: false,
        errorMessage: `${countLabel} slots not verified: ${listed}`,
      };
    }
    return {
      result: false,
      errorMessage: `Wave ${wave.wave_id} is in status ${wave.status} (must be VERIFIED before closure).`,
    };
  }

  // 4. Per-wave custody chain verification (`06` §7.3):
  //    Verify every cage shard touched by this wave's legs AND confirm every assignment's custody_intent_id is canonical.
  const [waveLegCages, assignIntents, signingKeys] = await Promise.all([
    db.queryLimited<{ cage_id: string }>(
      'SELECT DISTINCT cage_id FROM custody_leg WHERE wave_id = ? ORDER BY cage_id ASC LIMIT ?',
      [wave.wave_id],
      200,
    ),
    db.queryLimited<{ slot_path: string; custody_intent_id: string | null; home_cage_id: string }>(
      "SELECT a.slot_path, a.custody_intent_id, s.home_cage_id FROM swap_assignment a JOIN topo_slot s ON s.slot_path = a.slot_path WHERE a.wave_id = ? AND a.scan_state = 'VERIFIED' ORDER BY a.slot_path ASC LIMIT ?",
      [wave.wave_id],
      500,
    ),
    listSigningKeys(db, 'CUSTODY'),
  ]);

  const touchedCages = new Set<string>();
  for (const r of waveLegCages) touchedCages.add(String(r.cage_id));
  for (const a of assignIntents) {
    touchedCages.add(String(a.home_cage_id));
  }

  const pubKeyMap = new Map(signingKeys.map((k) => [String(k.key_id), String(k.public_key_b64)]));
  const canonicalIntentsByCage = new Map<string, Set<string>>();
  const prunedSeqByCage = new Map<string, number>();

  for (const cageId of [...touchedCages].sort(compareAscii)) {
    const head = await getCageLedgerHead(db, cageId);
    if (!head) {
      return {
        result: false,
        errorMessage: `Custody chain head missing for cage ${cageId}; wave closure blocked.`,
      };
    }
    prunedSeqByCage.set(cageId, head.pruned_through_seq);
    const { legs } = await listAllCanonicalLegsForCage(
      db,
      cageId,
      head.pruned_through_seq,
      head.seq,
    );
    const anchorSeal = head.pruned_seal_id ? await getCustodySeal(db, head.pruned_seal_id) : null;
    const verifyRes = verifyCageChain({
      head: {
        cageId: head.cage_id,
        seq: head.seq,
        headHash: head.head_hash,
        headIntentId: head.head_intent_id,
        prunedThroughSeq: head.pruned_through_seq,
        prunedAnchorHash: head.pruned_anchor_hash,
        prunedSealId: head.pruned_seal_id,
        signedRootB64: head.signed_root_b64,
        sigKeyId: head.sig_key_id,
      },
      legs,
      prunedSeal: anchorSeal,
      publicKeysById: pubKeyMap,
      verifyPort: { ed25519Verify: verifyEd25519 },
    });

    if (!verifyRes.ok || verifyRes.rootSignatureStatus === 'INVALID') {
      const firstIssue = verifyRes.issues[0]?.reason ?? 'signature invalid';
      return {
        result: false,
        errorMessage: `Custody chain verification failed for cage ${cageId}: ${firstIssue}`,
      };
    }

    canonicalIntentsByCage.set(cageId, new Set(legs.map((l) => l.intentId)));
  }

  // Confirm every VERIFIED assignment has a non-null canonical custody_intent_id (`06` §7.3, P-PRUNE Guard G5).
  // Guard G5 guarantees NO legs of a `VERIFIED` wave are ever pruned, so canonical membership is ALWAYS enforced
  // for `VERIFIED` waves even on cages that have pruned older history. Only already-`CLOSED` waves may have pruned legs.
  const isClosedWave = wave.status === 'CLOSED';
  for (const a of assignIntents) {
    const cageId = String(a.home_cage_id);
    if (!a.custody_intent_id) {
      return {
        result: false,
        errorMessage: `Verified assignment ${a.slot_path} is missing a canonical custody intent in cage ${cageId}.`,
      };
    }
    const canonicalSet = canonicalIntentsByCage.get(cageId);
    const prunedThrough = prunedSeqByCage.get(cageId) ?? 0;
    const mayBePruned = isClosedWave && prunedThrough > 0;
    if (!mayBePruned && (!canonicalSet || !canonicalSet.has(String(a.custody_intent_id)))) {
      return {
        result: false,
        errorMessage: `Verified assignment ${a.slot_path} custody intent ${a.custody_intent_id} is not canonical in cage ${cageId}.`,
      };
    }
  }

  // On a resolve/Done transition, idempotently close `VERIFIED -> CLOSED` & hand off `EXPEDITE_PENDING` (`02` §3.3.4)
  if (wave.status === 'VERIFIED' && shouldCloseOnAllow) {
    await closeVerifiedWave({ db }, { waveId: String(wave.wave_id) });
  }

  return { result: true };
}

/**
 * Injectable workflow validator function (`T-WF-01..10`).
 */
export async function validateSwapClosure(
  payload: ValidatorPayload,
  deps?: ValidatorDeps,
): Promise<ValidatorResponse> {
  const issueKey = payload?.issue?.key;
  if (!issueKey || typeof issueKey !== 'string') {
    return { result: true };
  }

  const deadlineMs = deps?.deadlineMs ?? VALIDATOR_DEADLINE_MS;
  const db = deps?.db ?? new DbClient({ deadlineMs });

  const shouldCloseOnAllow =
    deps?.closeOnResolve === true ||
    payload?.transition?.to?.statusCategory?.key?.toLowerCase() === 'done';

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<ValidatorResponse>((resolve) => {
      timer = setTimeout(() => {
        resolve({ result: false, errorMessage: VALIDATOR_FAIL_CLOSED_MESSAGE });
      }, deadlineMs);
    });
    return await Promise.race([runValidationCore(db, issueKey, shouldCloseOnAllow), timeoutPromise]);
  } catch {
    return {
      result: false,
      errorMessage: VALIDATOR_FAIL_CLOSED_MESSAGE,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Forge `jira:workflowValidator` handler export (`manifest.yml`: `validators/swapClosure.validate`). */
export async function validate(payload: ValidatorPayload): Promise<ValidatorResponse> {
  return validateSwapClosure(payload);
}
