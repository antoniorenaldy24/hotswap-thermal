import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { COMPAT_MASK } from '../../src/contracts/compat';
import { buildEscalationPack } from '../../src/core/escalationPack';
import { computeLotPosterior, countLotObservations, evaluateBadBay } from '../../src/core/hazardEngine';
import { computeFleetImpact } from '../../src/core/impactModel';
import { canonicalizeJson } from '../../src/core/jcs';
import { solveWavePlan } from '../../src/core/mcfSolver';
import { createSplitMix32, createXoshiro128StarStar, DEFAULT_DEMO_SEED } from '../../src/core/prng';
import { bytesToHex, sha256Bytes, utf8ToBytes } from '../../src/core/sha256';
import {
  buildSolverInputFromSeedWorld,
  generateSeedWorld,
} from '../../src/core/seederModel';

describe('WP-02 Core Foundation (SHA-256, RFC 8785 JCS, PRNG, T-CORE-DET-01)', () => {
  it('pure-TS SHA-256 matches Node crypto across NIST vectors and 500 random payloads', () => {
    const vectors = [
      '',
      'abc',
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(64),
      'a'.repeat(128),
      '🔥 HOTSWAP-THERMAL UTF-8 日本語',
    ];
    for (const v of vectors) {
      const pure = bytesToHex(sha256Bytes(utf8ToBytes(v)));
      const node = createHash('sha256').update(v, 'utf8').digest('hex');
      expect(pure).toBe(node);
    }

    const prng = createXoshiro128StarStar(999123);
    for (let i = 0; i < 500; i++) {
      const len = prng.nextInt(300);
      const buf = new Uint8Array(len);
      for (let j = 0; j < len; j++) buf[j] = prng.nextInt(256);
      const pure = bytesToHex(sha256Bytes(buf));
      const node = createHash('sha256').update(buf).digest('hex');
      expect(pure).toBe(node);
    }
  });

  it('implements RFC 8785 Canonical JSON (JCS) accurately and rejects non-finite / circular values', () => {
    // Key ordering (UTF-16 code unit order per RFC 8785 §3.2.3)
    const obj = {
      '\u20ac': 'Euro Sign',
      '\r': 'Carriage Return',
      '1': 'One',
      '\u0080': 'Control',
      '\ud834\udd1e': 'Musical G Clef',
      '\ufb33': 'Hebrew Letter Dalet With Dagesh',
      b: undefined,
      a: -0,
    };
    const jcs = canonicalizeJson(obj);
    expect(jcs).toBe(
      '{"\\r":"Carriage Return","1":"One","a":0,"\u0080":"Control","\u20ac":"Euro Sign","\ud834\udd1e":"Musical G Clef","\ufb33":"Hebrew Letter Dalet With Dagesh"}',
    );

    // Numbers per RFC 8785 §3.2.2.3
    expect(canonicalizeJson([0, -0, 1e20, 1e21, 0.0000001])).toBe('[0,0,100000000000000000000,1e+21,1e-7]');
    expect(canonicalizeJson([1, undefined, null])).toBe('[1,null,null]');

    // Forbidden non-finite numbers and cycles
    expect(() => canonicalizeJson(NaN)).toThrow(RangeError);
    expect(() => canonicalizeJson(Infinity)).toThrow(RangeError);
    expect(() => canonicalizeJson(-Infinity)).toThrow(RangeError);
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => canonicalizeJson(cyclic)).toThrow(TypeError);

    // Self-returning toJSON() must also throw TypeError rather than overflowing the stack
    const selfToJson = { toJSON() { return this; } };
    expect(() => canonicalizeJson(selfToJson)).toThrow(TypeError);
  });

  it('produces deterministic integer-only splitmix32 + xoshiro128** streams', () => {
    const sm1 = createSplitMix32(DEFAULT_DEMO_SEED);
    const sm2 = createSplitMix32(DEFAULT_DEMO_SEED);
    for (let i = 0; i < 32; i++) {
      const a = sm1();
      const b = sm2();
      expect(a).toBe(b);
      expect(Number.isInteger(a) && a >= 0 && a <= 0xffff_ffff).toBe(true);
    }

    const p1 = createXoshiro128StarStar(DEFAULT_DEMO_SEED);
    const p2 = createXoshiro128StarStar(DEFAULT_DEMO_SEED);
    for (let i = 0; i < 200; i++) {
      expect(p1.nextU32()).toBe(p2.nextU32());
    }

    const sample = p1.sampleDistinct([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5);
    expect(sample.length).toBe(5);
    expect(new Set(sample).size).toBe(5);
  });

  it('T-CORE-DET-01: shuffled inputs produce byte-identical outputs across core engines', () => {
    const prng = createXoshiro128StarStar(424242);
    const nowMs = 1_766_400_000_000;

    // 1. Engine 2 Bad-Bay shuffled events
    const bbEvents = [
      { serial: 'SN-B', axis: 'SLOT_HW' as const, signalCode: 'XID:79', observedAtMs: nowMs - 2 * 86_400_000 },
      { serial: 'SN-A', axis: 'SLOT_HW' as const, signalCode: 'DCGM:THERMAL_VIOLATION', observedAtMs: nowMs - 10 * 86_400_000 },
      { serial: null, axis: 'SLOT_HW' as const, signalCode: 'XID:79', observedAtMs: nowMs - 5 * 86_400_000 },
    ];
    const bb1 = evaluateBadBay({
      slotPath: 'H1.C2.R12.N03.G04',
      cooling: 'AIR',
      currentBayState: 'OK',
      bayClearedAtMs: 0,
      nowMs,
      events: bbEvents,
    });
    const bb2 = evaluateBadBay({
      slotPath: 'H1.C2.R12.N03.G04',
      cooling: 'AIR',
      currentBayState: 'OK',
      bayClearedAtMs: 0,
      nowMs,
      events: prng.shuffle(bbEvents),
    });
    expect(canonicalizeJson(bb1)).toBe(canonicalizeJson(bb2));

    // 2. Engine 2 Lot posterior shuffled units
    const units = Array.from({ length: 40 }, (_, i) => ({
      serial: `DEMO-H200-${String(i + 1).padStart(5, '0')}`,
      firstInstallAtMs: nowMs - 45 * 86_400_000,
      cardHwQuarantineObservedAtMs: i < 9 ? nowMs - 35 * 86_400_000 : null,
    }));
    const c1 = countLotObservations(units, nowMs);
    const c2 = countLotObservations(prng.shuffle(units), nowMs);
    expect(c1).toEqual(c2);
    const lp1 = computeLotPosterior({ skuClass: 'H200-SXM5-141G', lotId: 'LOT-X', nEff: c1.nEff, kFail: c1.kFail });
    const lp2 = computeLotPosterior({ skuClass: 'H200-SXM5-141G', lotId: 'LOT-X', nEff: c2.nEff, kFail: c2.kFail });
    expect(canonicalizeJson(lp1)).toBe(canonicalizeJson(lp2));

    // 3. Engine 3 Impact shuffled slots & members
    const world = generateSeedWorld({ seed: DEFAULT_DEMO_SEED, profile: 'S' });
    const imp1 = computeFleetImpact(
      { slots: world.slots, domains: world.domains, members: world.domainMembers },
      ['H1.C1.R03.N02.G04', 'H1.C3.R19.N05.G02', 'H1.C4.R25.N01.G02'],
      'HARD_STALL',
    );
    const imp2 = computeFleetImpact(
      {
        slots: prng.shuffle(world.slots),
        domains: prng.shuffle(world.domains),
        members: prng.shuffle(world.domainMembers),
      },
      ['H1.C4.R25.N01.G02', 'H1.C1.R03.N02.G04', 'H1.C3.R19.N05.G02'],
      'HARD_STALL',
    );
    expect(canonicalizeJson(imp1)).toBe(canonicalizeJson(imp2));

    // 4. Engine 4 MCF Solver + Certificate shuffled arrays
    const solverIn = buildSolverInputFromSeedWorld(world, 'HARD_STALL');
    const shuffledIn = {
      ...solverIn,
      faults: prng.shuffle(solverIn.faults),
      units: prng.shuffle(solverIn.units),
      cages: prng.shuffle(solverIn.cages),
      eta: prng.shuffle(solverIn.eta),
      scarcity: prng.shuffle(solverIn.scarcity),
      expedite: prng.shuffle(solverIn.expedite),
      pinned: prng.shuffle(solverIn.pinned),
    };
    const plan1 = solveWavePlan(solverIn);
    const plan2 = solveWavePlan(shuffledIn);
    expect(plan1.inputDigest).toBe(plan2.inputDigest);
    expect(plan1.networkDigest).toBe(plan2.networkDigest);
    expect(plan1.planDigest).toBe(plan2.planDigest);
    expect(plan1.verification.certSha256).toBe(plan2.verification.certSha256);
    expect(canonicalizeJson(plan1.assignments)).toBe(canonicalizeJson(plan2.assignments));

    // 5. Engine 5 Escalation Pack shuffled arrays
    const gens = [
      { generation: 0, serial: 'S0', skuClass: 'H200-SXM5-141G', lotId: 'L1', installedAtMs: 10, pulledAtMs: 20 },
      { generation: 1, serial: 'S1', skuClass: 'H200-SXM5-141G', lotId: 'L2', installedAtMs: 30, pulledAtMs: 40 },
    ];
    const pack1 = buildEscalationPack({
      lineageId: 'L-0007',
      rootSerial: 'S0',
      lemonLevel: 2,
      generatedAtMs: nowMs,
      generations: gens,
      faults: [],
      burnInResults: [],
      custodyLegs: [],
      chainRoots: [{ cageId: 'SPC-C', seq: 1, headHash: '0'.repeat(64), verified: true, rootSignatureStatus: 'VALID' }],
      lots: [],
    });
    const pack2 = buildEscalationPack({
      lineageId: 'L-0007',
      rootSerial: 'S0',
      lemonLevel: 2,
      generatedAtMs: nowMs,
      generations: prng.shuffle(gens),
      faults: [],
      burnInResults: [],
      custodyLegs: [],
      chainRoots: [{ cageId: 'SPC-C', seq: 1, headHash: '0'.repeat(64), verified: true, rootSignatureStatus: 'VALID' }],
      lots: [],
    });
    expect(pack1.sha256).toBe(pack2.sha256);
    expect(pack1.bundleJson).toBe(pack2.bundleJson);
    expect(COMPAT_MASK.NVLINK_GEN4).toBe(1);
  });
});
