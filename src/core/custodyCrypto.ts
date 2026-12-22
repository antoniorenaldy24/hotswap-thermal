/**
 * Custody Cryptography, Seal Payloads, Seam-Anchored Chain Verification, and Global Walk Continuity
 * (`02_DATA_STATE_CONCURRENCY.md` §3.5, `06_SECURITY_RESILIENCE_VERIFICATION.md` §7.3, INV-09, B8).
 */
import type {
  CustodyLegV1,
  CustodySealV1,
  EpochSealRef,
} from '../contracts/custody';
import type { CustodyChannel, LegEventType } from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import { canonicalizeJson } from './jcs';
import { computeMerkleRoot } from './merkle';
import {
  compareAscii,
  PURE_HASH_PORT,
  sha256Hex,
  type Ed25519VerifyPort,
  type HashPort,
} from './ports';
import { utf8ToBytes } from './sha256';

export const DOMAIN_LEG = 'HOTSWAP-LEG-v1';
export const DOMAIN_GENESIS = 'HOTSWAP-GENESIS-v1';
export const DOMAIN_ROOT = 'HOTSWAP-ROOT-v1';
export const DOMAIN_SEAL = 'HOTSWAP-SEAL-v1';
export const DOMAIN_NETBOX_BUNDLE = 'HOTSWAP-NETBOX-BUNDLE-v1';
export const DOMAIN_ACK_HMAC = 'HOTSWAP-ACK-v1';

/**
 * Length-prefixed encoding `LP(x)`: 4-byte unsigned big-endian byte length followed by UTF-8 bytes of `x`.
 */
export function encodeLengthPrefixedFields(fields: readonly string[]): Uint8Array {
  const encoded = fields.map((f) => utf8ToBytes(f));
  let total = 0;
  for (const buf of encoded) {
    total += 4 + buf.byteLength;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const buf of encoded) {
    view.setUint32(offset, buf.byteLength, false);
    offset += 4;
    out.set(buf, offset);
    offset += buf.byteLength;
  }
  return out;
}

export type HashableCustodyLeg = Pick<
  CustodyLegV1,
  | 'cageId'
  | 'seq'
  | 'leg'
  | 'intentId'
  | 'serial'
  | 'locRef'
  | 'delta'
  | 'eventType'
  | 'channel'
  | 'serialVersion'
  | 'actorAaid'
  | 'issueKey'
  | 'waveId'
  | 'createdAt'
  | 'prevHash'
>;

/**
 * Computes canonical `entry_hash` (`02_DATA_STATE_CONCURRENCY.md` §3.5, B8: `LP(channel)` hashed).
 */
export function computeLegEntryHash(
  leg: HashableCustodyLeg,
  hashPort: HashPort = PURE_HASH_PORT,
): string {
  const payload = encodeLengthPrefixedFields([
    DOMAIN_LEG,
    leg.cageId,
    String(leg.seq),
    String(leg.leg),
    leg.intentId,
    leg.serial,
    leg.locRef,
    String(leg.delta),
    leg.eventType,
    leg.channel,
    String(leg.serialVersion),
    leg.actorAaid,
    leg.issueKey ?? '',
    leg.waveId ?? '',
    String(leg.createdAt),
    leg.prevHash,
  ]);
  return sha256Hex(payload, hashPort);
}

export function computeGenesisHeadHash(
  cageId: string,
  hashPort: HashPort = PURE_HASH_PORT,
): string {
  return sha256Hex(`${DOMAIN_GENESIS}|${cageId}`, hashPort);
}

export function buildRootSignPayload(params: {
  cageId: string;
  seq: number;
  headHash: string;
  headIntentId: string;
}): Uint8Array {
  return utf8ToBytes(
    `${DOMAIN_ROOT}|${params.cageId}|${params.seq}|${params.headHash}|${params.headIntentId}`,
  );
}

export function buildEpochSealSignPayload(params: {
  cageId: string;
  fromSeq: number;
  toSeq: number;
  merkleRoot: string;
  toHeadHash: string;
  toHeadIntentId: string;
}): Uint8Array {
  return utf8ToBytes(
    `${DOMAIN_SEAL}|EPOCH|${params.cageId}|${params.fromSeq}|${params.toSeq}|${params.merkleRoot}|${params.toHeadHash}|${params.toHeadIntentId}`,
  );
}

export function buildArchiveSealSignPayload(
  params: {
    serial: string;
    merkleRoot: string;
    lineageDigest: string;
    epochRefs: readonly EpochSealRef[];
  },
  hashPort: HashPort = PURE_HASH_PORT,
): Uint8Array {
  const sortedRefs = params.epochRefs
    .slice()
    .sort(
      (a, b) =>
        compareAscii(a.cageId, b.cageId) ||
        a.prunedThroughSeq - b.prunedThroughSeq ||
        compareAscii(a.sealId, b.sealId),
    );
  const refsHash = sha256Hex(canonicalizeJson(sortedRefs), hashPort);
  return utf8ToBytes(
    `${DOMAIN_SEAL}|ARCHIVE_SERIAL|${params.serial}|${params.merkleRoot}|${params.lineageDigest}|${refsHash}`,
  );
}

export function buildNetboxBundleSignPayload(canonicalPatchBody: string): Uint8Array {
  return utf8ToBytes(`${DOMAIN_NETBOX_BUNDLE}|${canonicalPatchBody}`);
}

export interface BlockMoveSpec {
  serial: string;
  fromLoc: string;
  toLoc: string;
  eventType: LegEventType;
  serialVersion: number;
}

export interface BuildCustodyBlockInput {
  cageId: string;
  seq: number;
  intentId: string;
  prevIntentId: string | null;
  prevHeadHash: string;
  channel: CustodyChannel;
  actorAaid: string;
  issueKey: string | null;
  waveId: string | null;
  createdAt: number;
  moves: readonly BlockMoveSpec[];
}

export interface BuiltCustodyBlock {
  legs: CustodyLegV1[];
  newHeadHash: string;
}

/**
 * Builds an atomic double-entry custody block (2 legs per move item: `-1` fromLoc, `+1` toLoc),
 * hash-chained from `prevHeadHash`, setting `prevIntentId` on leg 0 only.
 */
export function buildCustodyBlock(
  input: BuildCustodyBlockInput,
  hashPort: HashPort = PURE_HASH_PORT,
): BuiltCustodyBlock {
  if (input.moves.length === 0) {
    throw new HotswapError('E_ILLEGAL_BLOCK', 'Custody block requires at least 1 move');
  }
  const legs: CustodyLegV1[] = [];
  let runningHash = input.prevHeadHash;
  let legIdx = 0;

  for (const m of input.moves) {
    if (m.fromLoc === m.toLoc) {
      throw new HotswapError(
        'E_ILLEGAL_BLOCK',
        `Zero-delta custody leg disallowed for ${m.serial} at ${m.fromLoc}`,
      );
    }

    const pair: Array<{ locRef: string; delta: -1 | 1 }> = [
      { locRef: m.fromLoc, delta: -1 },
      { locRef: m.toLoc, delta: 1 },
    ];

    for (const half of pair) {
      const base: HashableCustodyLeg = {
        cageId: input.cageId,
        seq: input.seq,
        leg: legIdx,
        intentId: input.intentId,
        serial: m.serial,
        locRef: half.locRef,
        delta: half.delta,
        eventType: m.eventType,
        channel: input.channel,
        serialVersion: m.serialVersion,
        actorAaid: input.actorAaid,
        issueKey: input.issueKey,
        waveId: input.waveId,
        createdAt: input.createdAt,
        prevHash: runningHash,
      };
      const entryHash = computeLegEntryHash(base, hashPort);
      legs.push({
        ...base,
        prevIntentId: legIdx === 0 ? input.prevIntentId : null,
        entryHash,
        commitState: 'PENDING',
      });
      runningHash = entryHash;
      legIdx++;
    }
  }

  return { legs, newHeadHash: runningHash };
}

export interface ChainVerifyHead {
  cageId: string;
  seq: number;
  headHash: string;
  headIntentId: string | null;
  signedRootB64: string | null;
  sigKeyId: string | null;
  prunedThroughSeq: number;
  prunedAnchorHash: string | null;
  prunedSealId: string | null;
}

export interface ChainVerificationIssue {
  kind: 'CHAIN_BREAK' | 'SIG_INVALID' | 'DOUBLE_ENTRY' | 'EXTRA_LEG' | 'ZERO_DELTA';
  seam: boolean;
  seq?: number;
  leg?: number;
  reason: string;
}

export interface ChainVerificationResult {
  ok: boolean;
  verifierVersion: 1 | 2;
  rootSignatureStatus: 'VALID' | 'UNSIGNED' | 'INVALID' | 'SKIPPED';
  legsVerified: number;
  blocksVerified: number;
  issues: ChainVerificationIssue[];
}

/**
 * Seam-anchored cage shard chain verification (`02` §3.4/§3.5, `06` §7.3, C2-P5, T-CUS-03/04/17/20, ARM-5).
 * Verifies:
 * - Genesis or signed `EPOCH` prune anchor seam (`to_seq`, `to_head_hash`, `to_head_intent_id`, signature).
 * - Strict sequential `seq`, `leg`, `prevHash`, `prevIntentId`, recomputed `entryHash` (incl. `LP(channel)`).
 * - Per-block double-entry conservation (`Σδ = 0` per block AND per moved serial).
 * - Under `verifierVersion: 2` (ARM-5): ALSO rejects out-of-range/extra legs, duplicate `(seq, leg)` entries,
 *   and zero-delta / no-op blocks where a serial's legs self-cancel at the exact same location.
 * - Head hash match and Ed25519 root signature (supports key rotation via `publicKeysById` and `UNSIGNED` heads).
 */
export function verifyCageChain(params: {
  head: ChainVerifyHead;
  /** Canonical legs in `(prunedThroughSeq, head.seq]`, any order (sorted canonically inside). */
  legs: readonly CustodyLegV1[];
  prunedSeal?: CustodySealV1 | null;
  publicKeysById?: ReadonlyMap<string, string>;
  verifyPort?: Ed25519VerifyPort;
  hashPort?: HashPort;
  /** Defaults to `1` for backward compatibility; pass `2` for strict ARM-5 soundness rules. */
  verifierVersion?: 1 | 2;
}): ChainVerificationResult {
  const verifierVersion: 1 | 2 = params.verifierVersion ?? 1;
  const hashPort = params.hashPort ?? PURE_HASH_PORT;
  const issues: ChainVerificationIssue[] = [];
  const head = params.head;

  // Determine anchor starting hash & expected prevIntentId
  let runningHash: string;
  let expectedPrevIntentId: string | null;
  const startSeq = head.prunedThroughSeq + 1;

  if (head.prunedThroughSeq < 0) {
    issues.push({
      kind: 'CHAIN_BREAK',
      seam: true,
      seq: head.prunedThroughSeq,
      reason: `Negative prunedThroughSeq=${head.prunedThroughSeq}`,
    });
    return { ok: false, verifierVersion, rootSignatureStatus: 'SKIPPED', legsVerified: 0, blocksVerified: 0, issues };
  }

  if (head.prunedThroughSeq > 0 && head.prunedThroughSeq >= head.seq) {
    issues.push({
      kind: 'CHAIN_BREAK',
      seam: true,
      seq: head.prunedThroughSeq,
      reason: `Illegal prune state: prunedThroughSeq (${head.prunedThroughSeq}) >= head.seq (${head.seq}) violates P-PRUNE G3`,
    });
    return { ok: false, verifierVersion, rootSignatureStatus: 'SKIPPED', legsVerified: 0, blocksVerified: 0, issues };
  }

  if (head.prunedThroughSeq > 0) {
    const seal = params.prunedSeal;
    if (!seal) {
      issues.push({
        kind: 'CHAIN_BREAK',
        seam: true,
        reason: `prunedThroughSeq=${head.prunedThroughSeq} requires pruned EPOCH seal ${head.prunedSealId ?? 'null'}`,
      });
      return { ok: false, verifierVersion, rootSignatureStatus: 'SKIPPED', legsVerified: 0, blocksVerified: 0, issues };
    }
    if (
      seal.kind !== 'EPOCH' ||
      seal.cageId !== head.cageId ||
      seal.sealId !== head.prunedSealId ||
      seal.toSeq !== head.prunedThroughSeq ||
      !seal.toHeadHash ||
      !seal.toHeadIntentId ||
      seal.toHeadHash !== head.prunedAnchorHash
    ) {
      issues.push({
        kind: 'CHAIN_BREAK',
        seam: true,
        seq: head.prunedThroughSeq,
        reason: 'Prune anchor metadata does not match EPOCH seal to_seq / to_head_hash / to_head_intent_id',
      });
    } else if (params.verifyPort && params.publicKeysById) {
      const pub = params.publicKeysById.get(seal.sigKeyId);
      const sealMsg = buildEpochSealSignPayload({
        cageId: seal.cageId,
        fromSeq: seal.fromSeq,
        toSeq: seal.toSeq,
        merkleRoot: seal.merkleRoot,
        toHeadHash: seal.toHeadHash,
        toHeadIntentId: seal.toHeadIntentId,
      });
      if (!pub || !params.verifyPort.ed25519Verify(pub, sealMsg, seal.sigB64)) {
        issues.push({
          kind: 'SIG_INVALID',
          seam: true,
          seq: head.prunedThroughSeq,
          reason: `Invalid signature on prune anchor EPOCH seal ${seal.sealId}`,
        });
      }
    }
    runningHash = head.prunedAnchorHash ?? computeGenesisHeadHash(head.cageId, hashPort);
    expectedPrevIntentId = seal.toHeadIntentId;
  } else {
    runningHash = computeGenesisHeadHash(head.cageId, hashPort);
    expectedPrevIntentId = null;
  }

  // Group legs by seq in canonical order; under verifierVersion 2 reject extra/out-of-range/duplicate legs (ARM-5)
  const sorted = params.legs.slice().sort((a, b) => a.seq - b.seq || a.leg - b.leg);
  const bySeq = new Map<number, CustodyLegV1[]>();
  const seenSeqLeg = new Set<string>();
  for (const l of sorted) {
    if (verifierVersion >= 2) {
      if (l.seq < startSeq || l.seq > head.seq) {
        issues.push({
          kind: 'EXTRA_LEG',
          seam: false,
          seq: l.seq,
          leg: l.leg,
          reason: `Out-of-range leg seq=${l.seq} leg=${l.leg} outside expected (${head.prunedThroughSeq}, ${head.seq}]`,
        });
        continue;
      }
      const key = `${l.seq}:${l.leg}`;
      if (seenSeqLeg.has(key)) {
        issues.push({
          kind: 'EXTRA_LEG',
          seam: false,
          seq: l.seq,
          leg: l.leg,
          reason: `Duplicate leg entry at seq=${l.seq} leg=${l.leg}`,
        });
        continue;
      }
      seenSeqLeg.add(key);
    }
    let arr = bySeq.get(l.seq);
    if (!arr) {
      arr = [];
      bySeq.set(l.seq, arr);
    }
    arr.push(l);
  }

  let legsVerified = 0;
  let blocksVerified = 0;
  let lastIntentId: string | null = expectedPrevIntentId;

  for (let seq = startSeq; seq <= head.seq; seq++) {
    const blockLegs = bySeq.get(seq);
    if (!blockLegs || blockLegs.length === 0) {
      issues.push({
        kind: 'CHAIN_BREAK',
        seam: seq === startSeq && head.prunedThroughSeq > 0,
        seq,
        reason: `Missing canonical block at seq=${seq}`,
      });
      continue;
    }

    const blockIntentId = blockLegs[0]!.intentId;
    const isSeamBlock = seq === startSeq && head.prunedThroughSeq > 0;
    if (blockLegs[0]!.prevIntentId !== lastIntentId) {
      issues.push({
        kind: 'CHAIN_BREAK',
        seam: isSeamBlock,
        seq,
        leg: 0,
        reason: `prevIntentId mismatch at seq=${seq}: expected ${String(lastIntentId)}, got ${String(blockLegs[0]!.prevIntentId)}`,
      });
    }

    let blockDeltaSum = 0;
    const serialDelta = new Map<string, number>();
    const serialLocDelta = new Map<string, Map<string, number>>();

    for (let i = 0; i < blockLegs.length; i++) {
      const leg = blockLegs[i]!;
      if (leg.cageId !== head.cageId) {
        issues.push({
          kind: 'CHAIN_BREAK',
          seam: isSeamBlock && i === 0,
          seq,
          leg: leg.leg,
          reason: `Wrong cageId ${leg.cageId} in shard ${head.cageId}`,
        });
      }
      if (leg.leg !== i) {
        issues.push({
          kind: 'CHAIN_BREAK',
          seam: isSeamBlock && i === 0,
          seq,
          leg: leg.leg,
          reason: `Non-contiguous leg index at seq=${seq}: expected ${i}, got ${leg.leg}`,
        });
      }
      if (leg.intentId !== blockIntentId) {
        issues.push({
          kind: 'CHAIN_BREAK',
          seam: false,
          seq,
          leg: leg.leg,
          reason: `Mixed intentId inside block seq=${seq}`,
        });
      }
      if (leg.prevHash !== runningHash) {
        issues.push({
          kind: 'CHAIN_BREAK',
          seam: isSeamBlock && i === 0,
          seq,
          leg: leg.leg,
          reason: `prevHash mismatch at seq=${seq} leg=${leg.leg}`,
        });
      }
      const recomputed = computeLegEntryHash(leg, hashPort);
      if (recomputed !== leg.entryHash) {
        issues.push({
          kind: 'CHAIN_BREAK',
          seam: false,
          seq,
          leg: leg.leg,
          reason: `entryHash mismatch at seq=${seq} leg=${leg.leg} (possible field/channel tampering)`,
        });
      }
      blockDeltaSum += leg.delta;
      serialDelta.set(leg.serial, (serialDelta.get(leg.serial) ?? 0) + leg.delta);
      let locMap = serialLocDelta.get(leg.serial);
      if (!locMap) {
        locMap = new Map<string, number>();
        serialLocDelta.set(leg.serial, locMap);
      }
      locMap.set(leg.locRef, (locMap.get(leg.locRef) ?? 0) + leg.delta);
      runningHash = leg.entryHash;
      legsVerified++;
    }

    if (blockDeltaSum !== 0) {
      issues.push({
        kind: 'DOUBLE_ENTRY',
        seam: false,
        seq,
        reason: `Block seq=${seq} violates Σδ = 0 (sum=${blockDeltaSum})`,
      });
    }
    for (const [sn, sum] of serialDelta) {
      if (sum !== 0) {
        issues.push({
          kind: 'DOUBLE_ENTRY',
          seam: false,
          seq,
          reason: `Serial ${sn} in block seq=${seq} violates Σδ = 0 (sum=${sum})`,
        });
      }
    }
    // ARM-5 (verifierVersion 2): reject zero-delta / no-op blocks where a serial has zero net change at every location
    if (verifierVersion >= 2) {
      for (const [sn, locMap] of serialLocDelta) {
        let hasNetMove = false;
        for (const net of locMap.values()) {
          if (net !== 0) {
            hasNetMove = true;
            break;
          }
        }
        if (!hasNetMove) {
          issues.push({
            kind: 'ZERO_DELTA',
            seam: false,
            seq,
            reason: `Zero-delta no-op block detected for serial ${sn} at seq=${seq}`,
          });
        }
      }
    }

    lastIntentId = blockIntentId;
    blocksVerified++;
  }

  // Final head match
  if (runningHash !== head.headHash) {
    issues.push({
      kind: 'CHAIN_BREAK',
      seam: false,
      seq: head.seq,
      reason: `Final headHash mismatch: computed ${runningHash}, head has ${head.headHash}`,
    });
  }
  if (head.seq > 0 && lastIntentId !== head.headIntentId) {
    issues.push({
      kind: 'CHAIN_BREAK',
      seam: false,
      seq: head.seq,
      reason: `headIntentId mismatch: expected ${String(lastIntentId)}, head has ${String(head.headIntentId)}`,
    });
  }

  // Root Ed25519 signature verification
  let rootSignatureStatus: ChainVerificationResult['rootSignatureStatus'] = 'SKIPPED';
  if (head.seq > 0) {
    if (!head.signedRootB64 || !head.sigKeyId) {
      rootSignatureStatus = 'UNSIGNED';
    } else if (params.verifyPort && params.publicKeysById) {
      const pub = params.publicKeysById.get(head.sigKeyId);
      const msg = buildRootSignPayload({
        cageId: head.cageId,
        seq: head.seq,
        headHash: head.headHash,
        headIntentId: head.headIntentId ?? '',
      });
      if (pub && params.verifyPort.ed25519Verify(pub, msg, head.signedRootB64)) {
        rootSignatureStatus = 'VALID';
      } else {
        rootSignatureStatus = 'INVALID';
        issues.push({
          kind: 'SIG_INVALID',
          seam: false,
          seq: head.seq,
          reason: `Invalid Ed25519 root signature for key ${head.sigKeyId}`,
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    verifierVersion,
    rootSignatureStatus,
    legsVerified,
    blocksVerified,
    issues,
  };
}

export interface WalkContinuityViolation {
  serial: string;
  serialVersion?: number;
  reason: string;
}

export interface WalkContinuityResult {
  ok: boolean;
  serialsChecked: number;
  movesChecked: number;
  violations: WalkContinuityViolation[];
}

/**
 * Global per-serial walk continuity verifier (`00` INV-09c, `06` §7.3, C1-P5, T-CUS-16).
 * Across ALL shards: for each serial ordered by `serialVersion`:
 * - Each move has exactly one `-1` (`from`) and one `+1` (`to`) leg (`Σδ = 0`).
 * - Consecutive moves satisfy `to(k) === from(k + 1)` across shards.
 * - `to(last) === currentLocationBySerial.get(serial)`.
 */
export function verifyGlobalWalkContinuity(
  allCanonicalLegs: readonly CustodyLegV1[],
  currentLocationBySerial: ReadonlyMap<string, string>,
  options: { verifierVersion?: 1 | 2 } = {},
): WalkContinuityResult {
  const verifierVersion: 1 | 2 = options.verifierVersion ?? 1;
  const bySerial = new Map<string, CustodyLegV1[]>();
  for (const leg of allCanonicalLegs) {
    let arr = bySerial.get(leg.serial);
    if (!arr) {
      arr = [];
      bySerial.set(leg.serial, arr);
    }
    arr.push(leg);
  }

  const violations: WalkContinuityViolation[] = [];
  let movesChecked = 0;

  // Under verifierVersion 2 (ARM-5), every tracked serial in currentLocationBySerial MUST have >= 1 genesis/move leg
  if (verifierVersion >= 2) {
    for (const expectedSerial of Array.from(currentLocationBySerial.keys()).sort(compareAscii)) {
      if (!bySerial.has(expectedSerial)) {
        violations.push({
          serial: expectedSerial,
          reason: `Serial ${expectedSerial} has 0 canonical custody legs (missing genesis record)`,
        });
      }
    }
  }

  const serials = Array.from(bySerial.keys()).sort(compareAscii);
  for (const serial of serials) {
    const legs = bySerial.get(serial)!;

    // Group by (serialVersion, intentId)
    const moveMap = new Map<
      string,
      { serialVersion: number; intentId: string; from: CustodyLegV1[]; to: CustodyLegV1[] }
    >();
    for (const l of legs) {
      const k = `${l.serialVersion}|${l.intentId}`;
      let entry = moveMap.get(k);
      if (!entry) {
        entry = { serialVersion: l.serialVersion, intentId: l.intentId, from: [], to: [] };
        moveMap.set(k, entry);
      }
      if (l.delta === -1) entry.from.push(l);
      else entry.to.push(l);
    }

    const moves = Array.from(moveMap.values()).sort(
      (a, b) => a.serialVersion - b.serialVersion || compareAscii(a.intentId, b.intentId),
    );
    let prevToLoc: string | undefined;
    let prevVersion: number | undefined;

    for (let i = 0; i < moves.length; i++) {
      const m = moves[i]!;
      movesChecked++;
      if (prevVersion !== undefined && m.serialVersion <= prevVersion) {
        violations.push({
          serial,
          serialVersion: m.serialVersion,
          reason: `Duplicate or non-increasing serialVersion=${m.serialVersion} (intent ${m.intentId})`,
        });
      }
      prevVersion = m.serialVersion;

      if (m.from.length !== 1 || m.to.length !== 1) {
        violations.push({
          serial,
          serialVersion: m.serialVersion,
          reason: `Move v=${m.serialVersion} has ${m.from.length} (-1) legs and ${m.to.length} (+1) legs (expected 1 each)`,
        });
        continue;
      }
      const fromLoc = m.from[0]!.locRef;
      const toLoc = m.to[0]!.locRef;

      if (fromLoc === toLoc) {
        violations.push({
          serial,
          serialVersion: m.serialVersion,
          reason: `Zero-delta move disallowed at v=${m.serialVersion} (${fromLoc} -> ${toLoc})`,
        });
      }
      if (prevToLoc !== undefined && fromLoc !== prevToLoc) {
        violations.push({
          serial,
          serialVersion: m.serialVersion,
          reason: `Walk discontinuity at v=${m.serialVersion}: expected fromLoc=${prevToLoc}, got ${fromLoc}`,
        });
      }
      prevToLoc = toLoc;
    }

    const expectedCurrent = currentLocationBySerial.get(serial);
    if (expectedCurrent !== undefined && prevToLoc !== undefined && prevToLoc !== expectedCurrent) {
      violations.push({
        serial,
        reason: `Final walk location ${prevToLoc} != serial_unit.location_ref ${expectedCurrent}`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    serialsChecked: serials.length,
    movesChecked,
    violations,
  };
}

/**
 * Computes naive per-shard per-location delta sums (explicitly NOT an invariant under cross-cage swaps per INV-09c).
 * Used in `T-CUS-16` to prove global walk continuity succeeds while naive per-shard balance fails on cross-cage moves.
 */
export function findNaivePerShardImbalances(
  legs: readonly CustodyLegV1[],
): Array<{ cageId: string; locRef: string; sum: number }> {
  const sums = new Map<string, { cageId: string; locRef: string; sum: number }>();
  for (const leg of legs) {
    if (leg.locRef.startsWith('external:')) continue;
    const key = `${leg.cageId}|${leg.locRef}`;
    const existing = sums.get(key);
    if (existing) {
      existing.sum += leg.delta;
    } else {
      sums.set(key, { cageId: leg.cageId, locRef: leg.locRef, sum: leg.delta });
    }
  }
  const neg: Array<{ cageId: string; locRef: string; sum: number }> = [];
  for (const entry of sums.values()) {
    if (entry.sum < 0) neg.push(entry);
  }
  return neg;
}

/** Helper to compute an `EPOCH` seal's Merkle root + signing message over canonical legs in `(fromSeq, toSeq]`. */
export function prepareEpochSeal(
  params: {
    cageId: string;
    fromSeq: number;
    toSeq: number;
    legs: readonly CustodyLegV1[];
  },
  hashPort: HashPort = PURE_HASH_PORT,
): {
  legCount: number;
  merkleRoot: string;
  toHeadHash: string;
  toHeadIntentId: string;
  signPayload: Uint8Array;
} {
  const filtered = params.legs
    .filter((l) => l.cageId === params.cageId && l.seq > params.fromSeq && l.seq <= params.toSeq)
    .sort((a, b) => a.seq - b.seq || a.leg - b.leg);

  if (filtered.length === 0) {
    throw new HotswapError(
      'E_VALIDATION',
      `Cannot prepare EPOCH seal for ${params.cageId} (${params.fromSeq}, ${params.toSeq}]: 0 legs`,
    );
  }
  const last = filtered[filtered.length - 1]!;
  if (last.seq !== params.toSeq) {
    throw new HotswapError(
      'E_VALIDATION',
      `EPOCH seal missing terminal block seq=${params.toSeq} (highest found=${last.seq})`,
    );
  }
  // ARM-5: Enforce gap-free contiguous sequence coverage across EVERY seq in (fromSeq, toSeq]
  const presentSeqs = new Set<number>(filtered.map((l) => l.seq));
  for (let seq = params.fromSeq + 1; seq <= params.toSeq; seq++) {
    if (!presentSeqs.has(seq)) {
      throw new HotswapError(
        'E_VALIDATION',
        `Cannot prepare EPOCH seal for ${params.cageId} (${params.fromSeq}, ${params.toSeq}]: missing sequence gap at seq=${seq}`,
      );
    }
  }
  const merkleRoot = computeMerkleRoot(
    filtered.map((l) => l.entryHash),
    hashPort,
  );
  const signPayload = buildEpochSealSignPayload({
    cageId: params.cageId,
    fromSeq: params.fromSeq,
    toSeq: params.toSeq,
    merkleRoot,
    toHeadHash: last.entryHash,
    toHeadIntentId: last.intentId,
  });

  return {
    legCount: filtered.length,
    merkleRoot,
    toHeadHash: last.entryHash,
    toHeadIntentId: last.intentId,
    signPayload,
  };
}

/** Helper to compute an `ARCHIVE_SERIAL` seal's Merkle root + signing message (`02` §3.5, C2-P2, T-CUS-18). */
export function prepareArchiveSerialSeal(
  params: {
    serial: string;
    retainedLegs: readonly CustodyLegV1[];
    lineageSummary: unknown;
    epochRefs: readonly EpochSealRef[];
  },
  hashPort: HashPort = PURE_HASH_PORT,
): {
  legCount: number;
  merkleRoot: string;
  lineageDigest: string;
  sortedEpochRefs: EpochSealRef[];
  signPayload: Uint8Array;
} {
  const sortedLegs = params.retainedLegs
    .filter((l) => l.serial === params.serial)
    .sort((a, b) => a.serialVersion - b.serialVersion || a.seq - b.seq || a.leg - b.leg);

  const lineageDigest = sha256Hex(canonicalizeJson(params.lineageSummary), hashPort);
  const leafHashes = [...sortedLegs.map((l) => l.entryHash), lineageDigest];
  const merkleRoot = computeMerkleRoot(leafHashes, hashPort);
  const sortedEpochRefs = params.epochRefs
    .slice()
    .sort(
      (a, b) =>
        compareAscii(a.cageId, b.cageId) ||
        a.prunedThroughSeq - b.prunedThroughSeq ||
        compareAscii(a.sealId, b.sealId),
    );

  const signPayload = buildArchiveSealSignPayload(
    {
      serial: params.serial,
      merkleRoot,
      lineageDigest,
      epochRefs: sortedEpochRefs,
    },
    hashPort,
  );

  return {
    legCount: sortedLegs.length,
    merkleRoot,
    lineageDigest,
    sortedEpochRefs,
    signPayload,
  };
}
