import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CustodyLegV1, CustodySealV1 } from '../../src/contracts/custody';
import { HotswapError } from '../../src/contracts/errors';
import { shardOf } from '../../src/core/custody/shardRouter';
import {
  buildArchiveSealSignPayload,
  buildCustodyBlock,
  buildEpochSealSignPayload,
  buildRootSignPayload,
  computeGenesisHeadHash,
  computeLegEntryHash,
  findNaivePerShardImbalances,
  prepareArchiveSerialSeal,
  prepareEpochSeal,
  verifyCageChain,
  verifyGlobalWalkContinuity,
} from '../../src/core/custodyCrypto';
import { computeMerkleRoot, generateMerkleProof, verifyMerkleProof } from '../../src/core/merkle';
import type { Ed25519VerifyPort } from '../../src/core/ports';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { generateUlid } from '../../src/core/ulid';

function makeNodeEd25519KeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubDerB64Url = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  return {
    pubDerB64Url,
    signB64Url: (msg: Uint8Array) => sign(null, Buffer.from(msg), privateKey).toString('base64url'),
  };
}

const NODE_ED25519_VERIFY_PORT: Ed25519VerifyPort = {
  ed25519Verify(publicKeyB64Url: string, message: Uint8Array, signatureB64Url: string): boolean {
    try {
      const pubDer = Buffer.from(publicKeyB64Url, 'base64url');
      const sigBuf = Buffer.from(signatureB64Url, 'base64url');
      return verify(null, Buffer.from(message), { key: pubDer, format: 'der', type: 'spki' }, sigBuf);
    } catch {
      return false;
    }
  },
};

describe('Custody Shard Router, Crypto, Merkle & Global Walk Continuity (T-CUS-01..06, 15, 16, 18, 20)', () => {
  it('T-CUS-01 & T-CUS-02: Σδ = 0 per block/serial and exactly one tracked location per serial after 1,000 random moves', () => {
    const prng = createXoshiro128StarStar(1001);
    let now = 1_766_400_000_000;
    const cages = ['SPC-A', 'SPC-B', 'SPC-C', 'SPC-Z'];
    const heads = new Map<string, { seq: number; hash: string; intentId: string | null }>();
    for (const c of cages) {
      heads.set(c, { seq: 0, hash: computeGenesisHeadHash(c), intentId: null });
    }

    const serials = Array.from({ length: 25 }, (_, i) => `DEMO-H100-${String(i + 1).padStart(5, '0')}`);
    const locOf = new Map<string, string>();
    const verOf = new Map<string, number>();
    const allLegs: CustodyLegV1[] = [];

    // Genesis all 25 serials into cages
    for (const sn of serials) {
      const c = cages[prng.nextInt(cages.length)]!;
      const h = heads.get(c)!;
      const intentId = generateUlid({ nowMs: () => ++now }, prng);
      const blk = buildCustodyBlock({
        cageId: c,
        seq: h.seq + 1,
        intentId,
        prevIntentId: h.intentId,
        prevHeadHash: h.hash,
        channel: 'SEEDER',
        actorAaid: 'system:seeder',
        issueKey: null,
        waveId: null,
        createdAt: now,
        moves: [{ serial: sn, fromLoc: 'external:genesis', toLoc: `cage:${c}`, eventType: 'GENESIS', serialVersion: 1 }],
      });
      heads.set(c, { seq: h.seq + 1, hash: blk.newHeadHash, intentId });
      allLegs.push(...blk.legs);
      locOf.set(sn, `cage:${c}`);
      verOf.set(sn, 1);
    }

    // 1,000 random valid moves across cages/benches/burnin/reservations
    for (let step = 0; step < 1000; step++) {
      const sn = serials[prng.nextInt(serials.length)]!;
      const curLoc = locOf.get(sn)!;
      const targetCage = cages[prng.nextInt(cages.length)]!;
      const kinds = [`cage:${targetCage}`, `bench:${targetCage}`, `burnin:${targetCage}`];
      const nextLoc = kinds[prng.nextInt(kinds.length)]!;
      if (nextLoc === curLoc) continue;

      const shard = shardOf([{ serial: sn, fromLoc: curLoc, toLoc: nextLoc }], {
        homeCageOfSlot: () => undefined,
      });
      const h = heads.get(shard)!;
      const intentId = generateUlid({ nowMs: () => ++now }, prng);
      const nextVer = (verOf.get(sn) ?? 0) + 1;

      const blk = buildCustodyBlock({
        cageId: shard,
        seq: h.seq + 1,
        intentId,
        prevIntentId: h.intentId,
        prevHeadHash: h.hash,
        channel: 'UI',
        actorAaid: 'user-1',
        issueKey: null,
        waveId: null,
        createdAt: now,
        moves: [{ serial: sn, fromLoc: curLoc, toLoc: nextLoc, eventType: 'RECONCILE', serialVersion: nextVer }],
      });

      // Assert Σδ = 0 per block
      const blockSum = blk.legs.reduce((acc, l) => acc + l.delta, 0);
      expect(blockSum).toBe(0);

      heads.set(shard, { seq: h.seq + 1, hash: blk.newHeadHash, intentId });
      allLegs.push(...blk.legs);
      locOf.set(sn, nextLoc);
      verOf.set(sn, nextVer);
    }

    // Global walk continuity & exactly 1 tracked location per serial
    const walk = verifyGlobalWalkContinuity(allLegs, locOf);
    expect(walk.ok).toBe(true);
    expect(walk.violations).toEqual([]);
    expect(walk.serialsChecked).toBe(25);
    expect(locOf.size).toBe(25);

    // Every shard chain verifies cleanly
    for (const c of cages) {
      const h = heads.get(c)!;
      const res = verifyCageChain({
        head: {
          cageId: c,
          seq: h.seq,
          headHash: h.hash,
          headIntentId: h.intentId,
          signedRootB64: null,
          sigKeyId: null,
          prunedThroughSeq: 0,
          prunedAnchorHash: null,
          prunedSealId: null,
        },
        legs: allLegs.filter((l) => l.cageId === c),
      });
      expect(res.ok).toBe(true);
      expect(res.rootSignatureStatus).toBe(h.seq > 0 ? 'UNSIGNED' : 'SKIPPED');
    }
  });

  it('T-CUS-03, T-CUS-04 & T-CUS-20: chain verify, Ed25519 signature + rotation, 1-byte tamper & channel tamper (B8)', () => {
    const key1 = makeNodeEd25519KeyPair();
    const key2 = makeNodeEd25519KeyPair();
    const pubKeys = new Map([
      ['k1', key1.pubDerB64Url],
      ['k2', key2.pubDerB64Url],
    ]);

    const prng = createXoshiro128StarStar(304);
    const intent1 = generateUlid({ nowMs: () => 1000 }, prng);
    const intent2 = generateUlid({ nowMs: () => 2000 }, prng);

    const b1 = buildCustodyBlock({
      cageId: 'SPC-B',
      seq: 1,
      intentId: intent1,
      prevIntentId: null,
      prevHeadHash: computeGenesisHeadHash('SPC-B'),
      channel: 'PORTAL',
      actorAaid: 'tech-remote',
      issueKey: 'OPS-42',
      waveId: null,
      createdAt: 1000,
      moves: [{ serial: 'SN-1', fromLoc: 'external:genesis', toLoc: 'cage:SPC-B', eventType: 'GENESIS', serialVersion: 1 }],
    });

    const b2 = buildCustodyBlock({
      cageId: 'SPC-B',
      seq: 2,
      intentId: intent2,
      prevIntentId: intent1,
      prevHeadHash: b1.newHeadHash,
      channel: 'PORTAL',
      actorAaid: 'tech-remote',
      issueKey: 'OPS-42',
      waveId: null,
      createdAt: 2000,
      moves: [{ serial: 'SN-1', fromLoc: 'cage:SPC-B', toLoc: 'bench:SPC-B', eventType: 'SWAP_PULL', serialVersion: 2 }],
    });

    const legs = [...b1.legs, ...b2.legs];
    // Sign current root with rotated key k2
    const rootMsg = buildRootSignPayload({
      cageId: 'SPC-B',
      seq: 2,
      headHash: b2.newHeadHash,
      headIntentId: intent2,
    });
    const sig2 = key2.signB64Url(rootMsg);

    const ok = verifyCageChain({
      head: {
        cageId: 'SPC-B',
        seq: 2,
        headHash: b2.newHeadHash,
        headIntentId: intent2,
        signedRootB64: sig2,
        sigKeyId: 'k2',
        prunedThroughSeq: 0,
        prunedAnchorHash: null,
        prunedSealId: null,
      },
      legs,
      publicKeysById: pubKeys,
      verifyPort: NODE_ED25519_VERIFY_PORT,
    });
    expect(ok.ok).toBe(true);
    expect(ok.rootSignatureStatus).toBe('VALID');

    // T-CUS-20: Flipping channel 'PORTAL' -> 'NOC_SIMULATED' MUST change entry_hash and fail verifyCageChain!
    const hPortal = computeLegEntryHash(b2.legs[0]!);
    const hNoc = computeLegEntryHash({ ...b2.legs[0]!, channel: 'NOC_SIMULATED' });
    expect(hPortal).not.toBe(hNoc);

    const tamperedChannel = legs.map((l, idx) => (idx === 2 ? { ...l, channel: 'NOC_SIMULATED' as const } : l));
    const badCh = verifyCageChain({
      head: {
        cageId: 'SPC-B',
        seq: 2,
        headHash: b2.newHeadHash,
        headIntentId: intent2,
        signedRootB64: sig2,
        sigKeyId: 'k2',
        prunedThroughSeq: 0,
        prunedAnchorHash: null,
        prunedSealId: null,
      },
      legs: tamperedChannel,
      publicKeysById: pubKeys,
      verifyPort: NODE_ED25519_VERIFY_PORT,
    });
    expect(badCh.ok).toBe(false);
    expect(badCh.issues.some((i) => i.kind === 'CHAIN_BREAK')).toBe(true);

    // Wrong signing key -> SIG_INVALID
    const badSig = verifyCageChain({
      head: {
        cageId: 'SPC-B',
        seq: 2,
        headHash: b2.newHeadHash,
        headIntentId: intent2,
        signedRootB64: sig2,
        sigKeyId: 'k1', // mismatch!
        prunedThroughSeq: 0,
        prunedAnchorHash: null,
        prunedSealId: null,
      },
      legs,
      publicKeysById: pubKeys,
      verifyPort: NODE_ED25519_VERIFY_PORT,
    });
    expect(badSig.ok).toBe(false);
    expect(badSig.rootSignatureStatus).toBe('INVALID');
  });

  it('T-CUS-05, T-CUS-06 & T-CUS-18: Merkle proofs, EPOCH seal seam-anchored P-PRUNE verify, and ARCHIVE_SERIAL epoch_refs', () => {
    const key = makeNodeEd25519KeyPair();
    const pubKeys = new Map([['k1', key.pubDerB64Url]]);
    const prng = createXoshiro128StarStar(506);

    const intents = [1, 2, 3].map((i) => generateUlid({ nowMs: () => i * 1000 }, prng));
    const b1 = buildCustodyBlock({
      cageId: 'SPC-A',
      seq: 1,
      intentId: intents[0]!,
      prevIntentId: null,
      prevHeadHash: computeGenesisHeadHash('SPC-A'),
      channel: 'SEEDER',
      actorAaid: 'sys',
      issueKey: null,
      waveId: null,
      createdAt: 1000,
      moves: [{ serial: 'SN-A', fromLoc: 'external:genesis', toLoc: 'cage:SPC-A', eventType: 'GENESIS', serialVersion: 1 }],
    });
    const b2 = buildCustodyBlock({
      cageId: 'SPC-A',
      seq: 2,
      intentId: intents[1]!,
      prevIntentId: intents[0]!,
      prevHeadHash: b1.newHeadHash,
      channel: 'UI',
      actorAaid: 'sys',
      issueKey: null,
      waveId: null,
      createdAt: 2000,
      moves: [{ serial: 'SN-A', fromLoc: 'cage:SPC-A', toLoc: 'bench:SPC-A', eventType: 'SWAP_PULL', serialVersion: 2 }],
    });
    const b3 = buildCustodyBlock({
      cageId: 'SPC-A',
      seq: 3,
      intentId: intents[2]!,
      prevIntentId: intents[1]!,
      prevHeadHash: b2.newHeadHash,
      channel: 'UI',
      actorAaid: 'sys',
      issueKey: null,
      waveId: null,
      createdAt: 3000,
      moves: [{ serial: 'SN-A', fromLoc: 'bench:SPC-A', toLoc: 'external:archive', eventType: 'ARCHIVE', serialVersion: 3 }],
    });

    // Merkle proofs including odd leaf count (3 leaves)
    const leafHashes = [b1.legs[0]!.entryHash, b1.legs[1]!.entryHash, b2.legs[0]!.entryHash];
    const root3 = computeMerkleRoot(leafHashes);
    for (let i = 0; i < leafHashes.length; i++) {
      const proof = generateMerkleProof(leafHashes, i);
      expect(proof.rootHex).toBe(root3);
      expect(verifyMerkleProof(leafHashes[i]!, proof.steps, root3)).toBe(true);
      // 1-char tamper fails
      expect(verifyMerkleProof('0'.repeat(64), proof.steps, root3)).toBe(false);
    }

    // Prepare signed EPOCH seal covering (0, 2], then prune seq <= 2 and verify remaining seq=3 from seam!
    const prepEpoch = prepareEpochSeal({
      cageId: 'SPC-A',
      fromSeq: 0,
      toSeq: 2,
      legs: [...b1.legs, ...b2.legs],
    });
    const sealId = generateUlid({ nowMs: () => 2500 }, prng);
    const epochSeal: CustodySealV1 = {
      sealId,
      cageId: 'SPC-A',
      kind: 'EPOCH',
      serial: null,
      fromSeq: 0,
      toSeq: 2,
      legCount: prepEpoch.legCount,
      merkleRoot: prepEpoch.merkleRoot,
      toHeadHash: prepEpoch.toHeadHash,
      toHeadIntentId: prepEpoch.toHeadIntentId,
      epochRefs: null,
      sigB64: key.signB64Url(prepEpoch.signPayload),
      sigKeyId: 'k1',
      sealedAt: 2500,
      exportedAt: 2600,
      exportSha256: 'a'.repeat(64),
    };

    const rootSig3 = key.signB64Url(
      buildRootSignPayload({ cageId: 'SPC-A', seq: 3, headHash: b3.newHeadHash, headIntentId: intents[2]! }),
    );

    const seamOk = verifyCageChain({
      head: {
        cageId: 'SPC-A',
        seq: 3,
        headHash: b3.newHeadHash,
        headIntentId: intents[2]!,
        signedRootB64: rootSig3,
        sigKeyId: 'k1',
        prunedThroughSeq: 2,
        prunedAnchorHash: prepEpoch.toHeadHash,
        prunedSealId: sealId,
      },
      legs: b3.legs, // seq <= 2 pruned!
      prunedSeal: epochSeal,
      publicKeysById: pubKeys,
      verifyPort: NODE_ED25519_VERIFY_PORT,
    });
    expect(seamOk.ok).toBe(true);
    expect(seamOk.blocksVerified).toBe(1);

    // Tampered seam anchor hash -> CHAIN_BREAK with seam: true
    const seamBad = verifyCageChain({
      head: {
        cageId: 'SPC-A',
        seq: 3,
        headHash: b3.newHeadHash,
        headIntentId: intents[2]!,
        signedRootB64: rootSig3,
        sigKeyId: 'k1',
        prunedThroughSeq: 2,
        prunedAnchorHash: 'f'.repeat(64),
        prunedSealId: sealId,
      },
      legs: b3.legs,
      prunedSeal: epochSeal,
      publicKeysById: pubKeys,
      verifyPort: NODE_ED25519_VERIFY_PORT,
    });
    expect(seamBad.ok).toBe(false);
    expect(seamBad.issues.some((i) => i.seam === true)).toBe(true);

    // Regression (P-PRUNE G3): prunedThroughSeq === head.seq MUST be rejected with seam: true
    const prunedEqHead = verifyCageChain({
      head: {
        cageId: 'SPC-A',
        seq: 2,
        headHash: prepEpoch.toHeadHash,
        headIntentId: prepEpoch.toHeadIntentId,
        signedRootB64: null,
        sigKeyId: null,
        prunedThroughSeq: 2,
        prunedAnchorHash: prepEpoch.toHeadHash,
        prunedSealId: sealId,
      },
      legs: [],
      prunedSeal: epochSeal,
      publicKeysById: pubKeys,
      verifyPort: NODE_ED25519_VERIFY_PORT,
    });
    expect(prunedEqHead.ok).toBe(false);
    expect(prunedEqHead.issues.some((i) => i.seam === true)).toBe(true);

    // T-CUS-18: ARCHIVE_SERIAL seal binds epochRefs into Ed25519 signature
    const epochRefs = [{ cageId: 'SPC-A', prunedThroughSeq: 2, sealId }];
    const archPrep = prepareArchiveSerialSeal({
      serial: 'SN-A',
      retainedLegs: b3.legs,
      lineageSummary: { lineageId: 'L-1', generations: 1 },
      epochRefs,
    });
    const archSig = key.signB64Url(archPrep.signPayload);
    expect(NODE_ED25519_VERIFY_PORT.ed25519Verify(key.pubDerB64Url, archPrep.signPayload, archSig)).toBe(true);
    // Tampering epochRefs invalidates signature
    const tamperedPayload = buildArchiveSealSignPayload({
      serial: 'SN-A',
      merkleRoot: archPrep.merkleRoot,
      lineageDigest: archPrep.lineageDigest,
      epochRefs: [],
    });
    expect(NODE_ED25519_VERIFY_PORT.ed25519Verify(key.pubDerB64Url, tamperedPayload, archSig)).toBe(false);
    // Sanity check Epoch payload helper directly
    expect(buildEpochSealSignPayload({ ...epochSeal, toHeadHash: prepEpoch.toHeadHash, toHeadIntentId: prepEpoch.toHeadIntentId })).toEqual(prepEpoch.signPayload);
  });

  it('T-CUS-15: deterministic 4-priority shardOf(block) over 1,000 cross-cage swaps, transfers, archives & illegal blocks', () => {
    const homeByRow: Record<string, string> = { C1: 'SPC-A', C2: 'SPC-B', C3: 'SPC-C', C4: 'SPC-D' };
    const ctx = {
      homeCageOfSlot: (sp: string) => homeByRow[sp.split('.')[1] ?? ''],
      lastCustodyRefOfSerial: (sn: string) => (sn === 'SN-RMA' ? 'SPC-C:42' : undefined),
    };
    const prng = createXoshiro128StarStar(1515);
    const waveId = '01JFX000000000000000000000';

    for (let i = 0; i < 1000; i++) {
      const row = ['C1', 'C2', 'C3', 'C4'][prng.nextInt(4)]!;
      const expectedHome = homeByRow[row]!;
      const slot = `H1.${row}.R01.N01.G01`;
      // Priority 1: cross-cage SWAP (SPC-Z -> slot in row) + same-cage substitution routes to home_cage_id(slot)
      const shard = shardOf(
        [
          { serial: 'OLD', fromLoc: `slot:${slot}`, toLoc: `bench:${expectedHome}` },
          { serial: 'ASGN', fromLoc: `resv:SPC-Z:${waveId}`, toLoc: 'cage:SPC-Z' },
          { serial: 'SUB', fromLoc: 'cage:SPC-Z', toLoc: `slot:${slot}` },
        ],
        ctx,
      );
      expect(shard).toBe(expectedHome);
    }

    // Priority 2 & 3: TRANSFER_OUT (cage:A -> transit:A>B => A), TRANSFER_IN (transit:A>B -> cage:B => B)
    expect(shardOf([{ serial: 'S1', fromLoc: 'cage:SPC-A', toLoc: 'transit:SPC-A>SPC-B' }], ctx)).toBe('SPC-A');
    expect(shardOf([{ serial: 'S1', fromLoc: 'transit:SPC-A>SPC-B', toLoc: 'cage:SPC-B' }], ctx)).toBe('SPC-B');

    // Priority 4: ARCHIVE after RMA (`oem:R -> external:archive` => last_custody_ref cage SPC-C)
    expect(
      shardOf(
        [{ serial: 'SN-RMA', fromLoc: `oem:${waveId}`, toLoc: 'external:archive' }],
        ctx,
      ),
    ).toBe('SPC-C');

    // E_ILLEGAL_BLOCK cases: multi-home-cage slots, multi-shard non-slot, zero-delta move
    expect(() =>
      shardOf(
        [
          { serial: 'S1', fromLoc: 'slot:H1.C1.R01.N01.G01', toLoc: 'bench:SPC-A' },
          { serial: 'S2', fromLoc: 'slot:H1.C2.R09.N01.G01', toLoc: 'bench:SPC-B' },
        ],
        ctx,
      ),
    ).toThrow(HotswapError);
    expect(() =>
      shardOf(
        [
          { serial: 'S1', fromLoc: 'cage:SPC-A', toLoc: `resv:SPC-A:${waveId}` },
          { serial: 'S2', fromLoc: 'cage:SPC-B', toLoc: `resv:SPC-B:${waveId}` },
        ],
        ctx,
      ),
    ).toThrow(HotswapError);
    expect(() =>
      shardOf([{ serial: 'S1', fromLoc: 'bench:SPC-A', toLoc: 'bench:SPC-A' }], ctx),
    ).toThrow(HotswapError);
  });

  it('T-CUS-16: cross-cage hero swap PASSES global walk continuity while naive per-shard balance FAILS', () => {
    const waveId = '01JFX000000000000000000001';
    const slot = 'H1.C2.R12.N03.G04'; // home cage SPC-B
    const prng = createXoshiro128StarStar(1616);

    // 1. GENESIS spare in SPC-Z (shard SPC-Z seq 1)
    const i1 = generateUlid({ nowMs: () => 1000 }, prng);
    const z1 = buildCustodyBlock({
      cageId: 'SPC-Z',
      seq: 1,
      intentId: i1,
      prevIntentId: null,
      prevHeadHash: computeGenesisHeadHash('SPC-Z'),
      channel: 'SEEDER',
      actorAaid: 'sys',
      issueKey: null,
      waveId: null,
      createdAt: 1000,
      moves: [{ serial: 'SPARE-Z', fromLoc: 'external:genesis', toLoc: 'cage:SPC-Z', eventType: 'GENESIS', serialVersion: 1 }],
    });

    // 2. RESERVE spare in SPC-Z (shard SPC-Z seq 2: cage:SPC-Z -> resv:SPC-Z:W)
    const i2 = generateUlid({ nowMs: () => 2000 }, prng);
    const z2 = buildCustodyBlock({
      cageId: 'SPC-Z',
      seq: 2,
      intentId: i2,
      prevIntentId: i1,
      prevHeadHash: z1.newHeadHash,
      channel: 'MCP',
      actorAaid: 'sre-1',
      issueKey: 'OPS-99',
      waveId,
      createdAt: 2000,
      moves: [{ serial: 'SPARE-Z', fromLoc: 'cage:SPC-Z', toLoc: `resv:SPC-Z:${waveId}`, eventType: 'RESERVE', serialVersion: 2 }],
    });

    // 3. GENESIS old card in slot (shard SPC-B seq 1)
    const i3 = generateUlid({ nowMs: () => 1000 }, prng);
    const b1 = buildCustodyBlock({
      cageId: 'SPC-B',
      seq: 1,
      intentId: i3,
      prevIntentId: null,
      prevHeadHash: computeGenesisHeadHash('SPC-B'),
      channel: 'SEEDER',
      actorAaid: 'sys',
      issueKey: null,
      waveId: null,
      createdAt: 1000,
      moves: [{ serial: 'OLD-B', fromLoc: 'external:genesis', toLoc: `slot:${slot}`, eventType: 'GENESIS', serialVersion: 1 }],
    });

    // 4. Cross-cage SWAP block commits atomically to home shard SPC-B (seq 2):
    //    OLD-B: slot:P -> bench:SPC-B; SPARE-Z: resv:SPC-Z:W -> slot:P
    const i4 = generateUlid({ nowMs: () => 3000 }, prng);
    const b2 = buildCustodyBlock({
      cageId: 'SPC-B',
      seq: 2,
      intentId: i4,
      prevIntentId: i3,
      prevHeadHash: b1.newHeadHash,
      channel: 'PORTAL',
      actorAaid: 'tech-1',
      issueKey: 'OPS-99',
      waveId,
      createdAt: 3000,
      moves: [
        { serial: 'OLD-B', fromLoc: `slot:${slot}`, toLoc: 'bench:SPC-B', eventType: 'SWAP_PULL', serialVersion: 2 },
        { serial: 'SPARE-Z', fromLoc: `resv:SPC-Z:${waveId}`, toLoc: `slot:${slot}`, eventType: 'SWAP_INSTALL', serialVersion: 3 },
      ],
    });

    const allLegs = [...z1.legs, ...z2.legs, ...b1.legs, ...b2.legs];
    const currentLocs = new Map([
      ['OLD-B', 'bench:SPC-B'],
      ['SPARE-Z', `slot:${slot}`],
    ]);

    // Global walk continuity PASSES across both shards!
    const walk = verifyGlobalWalkContinuity(allLegs, currentLocs);
    expect(walk.ok).toBe(true);
    expect(walk.violations).toEqual([]);

    // Naive per-shard location balance FAILS because shard SPC-B has `-1` on `resv:SPC-Z:W` without the `+1` (which lives in shard SPC-Z)!
    const naiveImbalances = findNaivePerShardImbalances(allLegs);
    expect(naiveImbalances.length).toBeGreaterThan(0);
    expect(naiveImbalances[0]).toEqual({ cageId: 'SPC-B', locRef: `resv:SPC-Z:${waveId}`, sum: -1 });

    // Regression: duplicate serialVersion across two distinct intents MUST fail walk continuity!
    const dupVerLegs = [
      ...z1.legs,
      ...z2.legs.map((l) => ({ ...l, serialVersion: 1 })), // duplicate v=1 with distinct intentId
    ];
    const forkCheck = verifyGlobalWalkContinuity(dupVerLegs, new Map([['SPARE-Z', `resv:SPC-Z:${waveId}`]]));
    expect(forkCheck.ok).toBe(false);
    expect(forkCheck.violations.some((v) => v.reason.includes('Duplicate or non-increasing serialVersion'))).toBe(true);
  });
});
