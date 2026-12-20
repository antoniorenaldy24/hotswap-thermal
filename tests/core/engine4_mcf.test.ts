import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { COMPAT_MASK, isCompatBitsSatisfied } from '../../src/contracts/compat';
import { HotswapError } from '../../src/contracts/errors';
import type { SolverInput, SolverUnit } from '../../src/contracts/solver';
import { generateRandomCascade } from '../../src/core/cascadeGenerator';
import { verifyDualCertificate } from '../../src/core/dualCertificate';
import { buildMcfNetwork, isUnitCompatibleWithFault } from '../../src/core/mcfNetwork';
import { planRetry, solveWavePlan } from '../../src/core/mcfSolver';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { computeScarcityCurve } from '../../src/core/scarcity';

const SKUS = ['H100-SXM5-80G', 'H200-SXM5-141G', 'B200-SXM-LC'] as const;
const CAGES = ['SPC-A', 'SPC-B', 'SPC-C', 'SPC-Z'] as const;
const RACKS = ['H1.C1.R01', 'H1.C2.R09', 'H1.C3.R17', 'H1.C4.R25'] as const;

function makeRandomInstance(seed: number, faultCount: number, unitCount: number): SolverInput {
  const prng = createXoshiro128StarStar(seed);
  const cages = CAGES.map((cageId) => ({
    cageId,
    techCap: cageId === 'SPC-Z' ? 2 + prng.nextInt(12) : 1 + prng.nextInt(6),
    laborCents: 15_000 + prng.nextInt(10_000),
  }));

  const eta: SolverInput['eta'] = [];
  for (const cageId of CAGES) {
    for (const rackPath of RACKS) {
      eta.push({
        cageId,
        rackPath,
        etaMin: cageId === 'SPC-Z' ? 90 + prng.nextInt(90) : 10 + prng.nextInt(60),
      });
    }
  }

  const expedite: SolverInput['expedite'] = [
    { sku: 'H100-SXM5-80G', expediteCents: 450_000, expediteEtaMin: 1440 },
    { sku: 'H200-SXM5-141G', expediteCents: 650_000, expediteEtaMin: 1440 },
    { sku: 'B200-SXM-LC', expediteCents: 850_000, expediteEtaMin: 1440 },
  ];

  const faults: SolverInput['faults'] = [];
  for (let i = 0; i < faultCount; i++) {
    const skuIdx = prng.nextInt(SKUS.length);
    const sku = SKUS[skuIdx]!;
    const rackPath = RACKS[skuIdx] ?? RACKS[0]!;
    const cooling = sku === 'B200-SXM-LC' ? 'LIQUID_CDU' : 'AIR';
    const compatBits =
      cooling === 'LIQUID_CDU'
        ? COMPAT_MASK.NVLINK_GEN5 | COMPAT_MASK.LIQUID_DIRECT_COLDPLATE_V1
        : COMPAT_MASK.NVLINK_GEN4 | COMPAT_MASK.AIR_HEATSINK_STANDARD;
    const nodeNum = String((Math.floor(i / 8) % 8) + 1).padStart(2, '0');
    const gpuNum = String((i % 8) + 1).padStart(2, '0');
    const rackNum = String(Math.floor(i / 64) + 1).padStart(2, '0');
    const uniqueRack = `${rackPath.slice(0, 6)}R${rackNum}`;
    const slotPath = `${uniqueRack}.N${nodeNum}.G${gpuNum}`;
    faults.push({
      slotPath,
      requiredSku: sku,
      cooling,
      compatBits,
      minVbios: 960010 + prng.nextInt(3),
      rackPath,
      rateCentsHr: [800, 4_160, 126_720, 240_640][prng.nextInt(4)]!,
      swapMin: [60, 120, 180][prng.nextInt(3)]!,
      observedAtMs: 1_766_400_000_000 - prng.nextInt(3_600_000),
      bayOk: prng.nextFloat() > 0.1, // ~10% bay quarantined
    });
  }

  const units: SolverUnit[] = [];
  for (let i = 0; i < unitCount; i++) {
    const sku = SKUS[prng.nextInt(SKUS.length)]!;
    const cageId = CAGES[prng.nextInt(CAGES.length)]!;
    // Include incompatible cooling / compat / VBIOS / quarantined lot / NTF>=2 decoys
    const cooling =
      sku === 'B200-SXM-LC'
        ? prng.nextFloat() < 0.2
          ? 'AIR'
          : 'LIQUID_CDU'
        : prng.nextFloat() < 0.1
          ? 'LIQUID_CDU'
          : 'AIR';
    const compatBits =
      cooling === 'LIQUID_CDU'
        ? COMPAT_MASK.NVLINK_GEN5 | COMPAT_MASK.LIQUID_DIRECT_COLDPLATE_V1 | COMPAT_MASK.POWER_1200W
        : COMPAT_MASK.NVLINK_GEN4 | COMPAT_MASK.AIR_HEATSINK_STANDARD | COMPAT_MASK.POWER_700W;
    units.push({
      serial: `SN-${String(seed).padStart(4, '0')}-${String(i).padStart(4, '0')}`,
      sku,
      cooling,
      compatBits,
      vbios: 960009 + prng.nextInt(6),
      cageId,
      lotQuarantined: prng.nextFloat() < 0.15,
      ntfCount: prng.nextFloat() < 0.1 ? 2 : 0,
    });
  }

  // Compute convex scarcity curves for every populated (cage, sku) pool
  const counts = new Map<string, number>();
  for (const u of units) {
    if (u.lotQuarantined || u.ntfCount >= 2) continue;
    const k = `${u.cageId}|${u.sku}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const scarcity: SolverInput['scarcity'] = [];
  for (const [k, m] of counts) {
    const [cageId, sku] = k.split('|') as [string, string];
    const exp = expedite.find((e) => e.sku === sku)!;
    const curve = computeScarcityCurve({
      cageId,
      sku,
      onHand: m,
      maxUnits: faultCount,
      installedCount: 64 + prng.nextInt(256),
      leadTimeDays: 14,
      expediteCents: exp.expediteCents,
      trailingFailures90d: 2 + prng.nextInt(10),
      trailingGpuDays90d: 20_000,
    });
    scarcity.push({ cageId, sku, piCents: curve.piCents });
  }

  return { mode: 'HARD_STALL', faults, units, cages, eta, scarcity, expedite, pinned: [] };
}

/** Independent brute-force exact minimum-cost oracle for small instances F <= 7 (`T-MCF-10`). */
function bruteForceMinObj60(input: SolverInput): number {
  const net = buildMcfNetwork(input);
  const F = net.eligibleFaults.length;
  const spareArcs = Array.from({ length: F }, () => [] as Array<{ bi: number; cost: number }>);
  const expCost = new Array<number>(F);

  for (const a of net.arcs) {
    if (a.kind === 'F_B') spareArcs[a.faultIndex!]!.push({ bi: a.bucketIndex!, cost: a.cost });
    else if (a.kind === 'F_EXPEDITE') expCost[a.faultIndex!] = a.cost;
  }

  const remBucket = net.buckets.map((b) => b.units.length);
  const remTech = new Map<string, number>();
  for (const [cid, c] of net.cagesById) remTech.set(cid, c.techCap);
  const poolUsed = new Map<string, number>();

  let best = Infinity;

  function dfs(fi: number, acc: number) {
    if (acc >= best) return;
    if (fi === F) {
      best = acc;
      return;
    }

    // Try each compatible bucket
    for (const edge of spareArcs[fi]!) {
      const bi = edge.bi;
      const b = net.buckets[bi]!;
      const tRem = remTech.get(b.cageId) ?? 0;
      if (remBucket[bi]! <= 0 || tRem <= 0) continue;

      const pk = `${b.cageId}|${b.sku}`;
      const used = poolUsed.get(pk) ?? 0;
      const pi60 = net.poolScarcity60.get(pk)?.[used] ?? 0;

      remBucket[bi]!--;
      remTech.set(b.cageId, tRem - 1);
      poolUsed.set(pk, used + 1);

      dfs(fi + 1, acc + edge.cost + pi60);

      poolUsed.set(pk, used);
      remTech.set(b.cageId, tRem);
      remBucket[bi]!++;
    }

    // Try EXPEDITE
    dfs(fi + 1, acc + expCost[fi]!);
  }

  dfs(0, 0);
  return best;
}

describe('Engine 4 — Compatibility-Constrained MCF, Dual Certificate & Greedy (T-MCF-01..13)', () => {
  it('T-MCF-01..03: 500 random instances (F 1..128) satisfy optimal <= greedy, verified cert (maxViolation=0), and zero INV-07 violations', () => {
    const unitLookupCache = new Map<string, SolverUnit>();
    const prng = createXoshiro128StarStar(2026);

    for (let t = 0; t < 500; t++) {
      // Cover full SSOT catalog range F in 1..128 (450 instances F=1..32 + 50 large instances F=33..128)
      const fCount = t < 50 ? 33 + prng.nextInt(96) : 1 + prng.nextInt(32);
      const uCount = prng.nextInt(Math.max(40, fCount + 16));
      const inst = makeRandomInstance(10_000 + t, fCount, uCount);
      const plan = solveWavePlan(inst);

      // T-MCF-01: Optimal <= Greedy on identical objective
      expect(plan.optimalObj60, `seed ${10_000 + t}`).toBeLessThanOrEqual(plan.greedy.greedyObj60);

      // T-MCF-02: L1 & L2 Dual Certificate verified with maxViolation = 0
      expect(plan.verification.verified).toBe(true);
      expect(plan.verification.maxViolation).toBe(0);
      expect(plan.verification.conservationOk).toBe(true);
      expect(plan.verification.objectiveOk).toBe(true);
      expect(plan.verification.networkOk).toBe(true);

      // T-MCF-03: Zero INV-07 compatibility violations and unique serial assignments
      unitLookupCache.clear();
      for (const u of inst.units) unitLookupCache.set(u.serial, u);
      const faultBySlot = new Map(inst.faults.map((f) => [f.slotPath, f]));
      const usedSerials = new Set<string>();
      const cageSwaps = new Map<string, number>();

      for (const a of plan.assignments) {
        const fault = faultBySlot.get(a.slotPath)!;
        expect(fault.bayOk).toBe(true);
        if (a.kind === 'SPARE') {
          expect(a.serial).toBeDefined();
          expect(usedSerials.has(a.serial!)).toBe(false);
          usedSerials.add(a.serial!);
          const u = unitLookupCache.get(a.serial!)!;
          expect(isUnitCompatibleWithFault(u, fault)).toBe(true);
          expect(isCompatBitsSatisfied(u.compatBits, fault.compatBits)).toBe(true);
          cageSwaps.set(u.cageId, (cageSwaps.get(u.cageId) ?? 0) + 1);
        }
      }
      for (const c of inst.cages) {
        expect(cageSwaps.get(c.cageId) ?? 0).toBeLessThanOrEqual(c.techCap);
      }
    }
  });

  it('T-MCF-04: complete stockout routes all eligible faults to EXPEDITE_RMA with verified certificate', () => {
    const inst = makeRandomInstance(504, 6, 0);
    const plan = solveWavePlan(inst);
    const eligibleCount = inst.faults.filter((f) => f.bayOk).length;
    expect(plan.assignments.length).toBe(eligibleCount);
    expect(plan.expediteCount).toBe(eligibleCount);
    expect(plan.assignments.every((a) => a.kind === 'EXPEDITE_RMA')).toBe(true);
    expect(plan.verification.verified).toBe(true);
    expect(plan.verification.maxViolation).toBe(0);
  });

  it('T-MCF-05: convex scarcity preserves last scarce local spare even when cash savings are negative (honest framing)', () => {
    const inst: SolverInput = {
      mode: 'HARD_STALL',
      faults: [
        {
          slotPath: 'H1.C3.R23.N01.G01',
          requiredSku: 'H200-SXM5-141G',
          cooling: 'AIR',
          compatBits: COMPAT_MASK.NVLINK_GEN4,
          minVbios: 960020,
          rackPath: 'H1.C3.R23',
          rateCentsHr: 800, // low impact: 800 c/hr
          swapMin: 120,
          observedAtMs: 1_000,
          bayOk: true,
        },
      ],
      units: [
        {
          serial: 'LAST-LOCAL-H200',
          sku: 'H200-SXM5-141G',
          cooling: 'AIR',
          compatBits: COMPAT_MASK.NVLINK_GEN4,
          vbios: 960020,
          cageId: 'SPC-C',
          lotQuarantined: false,
          ntfCount: 0,
        },
        {
          serial: 'PLENTY-CENTRAL-H200',
          sku: 'H200-SXM5-141G',
          cooling: 'AIR',
          compatBits: COMPAT_MASK.NVLINK_GEN4,
          vbios: 960020,
          cageId: 'SPC-Z',
          lotQuarantined: false,
          ntfCount: 0,
        },
      ],
      cages: [
        { cageId: 'SPC-C', techCap: 2, laborCents: 18_000 },
        { cageId: 'SPC-Z', techCap: 4, laborCents: 18_000 },
      ],
      eta: [
        { cageId: 'SPC-C', rackPath: 'H1.C3.R23', etaMin: 15 },
        { cageId: 'SPC-Z', rackPath: 'H1.C3.R23', etaMin: 120 },
      ],
      scarcity: [
        { cageId: 'SPC-C', sku: 'H200-SXM5-141G', piCents: [400_000] }, // high scarcity on last local H200
        { cageId: 'SPC-Z', sku: 'H200-SXM5-141G', piCents: [5_000] },
      ],
      expedite: [{ sku: 'H200-SXM5-141G', expediteCents: 650_000, expediteEtaMin: 1440 }],
      pinned: [],
    };

    const plan = solveWavePlan(inst);
    // Greedy picks nearest SPC-C (eta 15m), burning last scarce H200; Optimal picks SPC-Z to preserve SPC-C
    expect(plan.greedy.assignments[0]!.sourceCage).toBe('SPC-C');
    expect(plan.assignments[0]!.sourceCage).toBe('SPC-Z');
    expect(plan.savings.objectiveSavings60).toBeGreaterThan(0);
    expect(plan.savings.cashSavings60).toBeLessThan(0);
    expect(plan.savings.negativeCashNote).toContain('Optimal spends');
    expect(plan.verification.verified).toBe(true);
  });

  it('T-MCF-06: capped Johnson potential update preserves rc >= 0 on ALL residual arcs after EVERY iteration', () => {
    const inst = makeRandomInstance(706, 20, 35);
    const minRcs: number[] = [];
    const plan = solveWavePlan(inst, undefined, {
      onAfterIteration: (_iter, minRc) => {
        minRcs.push(minRc);
      },
    });
    expect(minRcs.length).toBe(plan.assignments.length);
    for (const rc of minRcs) {
      expect(rc).toBeGreaterThanOrEqual(0);
    }
  });

  it('T-MCF-07: detects every certificate tamper (potential, flow, arc cost, objective, digest, non-int, inputs)', () => {
    const inst = makeRandomInstance(707, 10, 20);
    const { certificate } = solveWavePlan(inst);
    expect(verifyDualCertificate(certificate).verified).toBe(true);

    // 1. Tamper potential
    const badPot = structuredClone(certificate);
    badPot.potentials[1] = badPot.potentials[1]! + 10_000_000;
    const rPot = verifyDualCertificate(badPot);
    expect(rPot.verified).toBe(false);
    expect(rPot.maxViolation).toBeGreaterThan(0);

    // 2. Tamper objective60
    const badObj = structuredClone(certificate);
    badObj.objective60 += 1;
    const rObj = verifyDualCertificate(badObj);
    expect(rObj.verified).toBe(false);
    expect(rObj.objectiveOk).toBe(false);

    // 3. Tamper flow conservation
    const badFlow = structuredClone(certificate);
    badFlow.arcs[0]![4] = 0;
    const rFlow = verifyDualCertificate(badFlow);
    expect(rFlow.verified).toBe(false);
    expect(rFlow.conservationOk).toBe(false);

    // 4. Tamper arc cost (L2 network re-derivation catches it!)
    const badCost = structuredClone(certificate);
    const positiveCostIdx = badCost.arcs.findIndex((a) => a[3] > 0);
    expect(positiveCostIdx).toBeGreaterThanOrEqual(0);
    badCost.arcs[positiveCostIdx]![3] = badCost.arcs[positiveCostIdx]![3]! + 1;
    const rCost = verifyDualCertificate(badCost);
    expect(rCost.verified).toBe(false);
    expect(rCost.networkOk).toBe(false);

    // 5. Tamper float potential
    const badFloat = structuredClone(certificate);
    badFloat.potentials[0] = 0.5;
    expect(verifyDualCertificate(badFloat).verified).toBe(false);

    // 6. Tamper networkDigest
    const badDig = structuredClone(certificate);
    badDig.networkDigest = '0'.repeat(64);
    expect(verifyDualCertificate(badDig).verified).toBe(false);

    // 7. Tamper with NaN -> MUST return verified:false without throwing!
    const badNaN = structuredClone(certificate);
    badNaN.objective60 = Number.NaN;
    expect(verifyDualCertificate(badNaN).verified).toBe(false);

    // 8. Duplicate serial in units and duplicate slotPath in faults rejected with E_VALIDATION
    const dupUnitInst = structuredClone(inst);
    dupUnitInst.units.push({ ...dupUnitInst.units[0]! });
    expect(() => buildMcfNetwork(dupUnitInst)).toThrow(HotswapError);
    const dupFaultInst = structuredClone(inst);
    dupFaultInst.faults.push({ ...dupFaultInst.faults[0]! });
    expect(() => buildMcfNetwork(dupFaultInst)).toThrow(HotswapError);
  });

  it('T-MCF-08: shuffled inputs yield byte-identical plan, digests, and certificate', () => {
    const prng = createXoshiro128StarStar(808);
    const inst = makeRandomInstance(808, 15, 30);
    const p1 = solveWavePlan(inst);
    const p2 = solveWavePlan({
      mode: inst.mode,
      faults: prng.shuffle(inst.faults),
      units: prng.shuffle(inst.units),
      cages: prng.shuffle(inst.cages),
      eta: prng.shuffle(inst.eta),
      scarcity: prng.shuffle(inst.scarcity),
      expedite: prng.shuffle(inst.expedite),
      pinned: prng.shuffle(inst.pinned),
    });
    expect(p1.inputDigest).toBe(p2.inputDigest);
    expect(p1.networkDigest).toBe(p2.networkDigest);
    expect(p1.planDigest).toBe(p2.planDigest);
    expect(p1.verification.certSha256).toBe(p2.verification.certSha256);
    expect(p1.assignments).toEqual(p2.assignments);
  });

  it('T-MCF-09: performance budget F = 256 (~400 nodes, ~15k arcs) solves in < 250 ms with verified cert', () => {
    // Build realistic F=256 instance with 4 cages × 10 buckets (~400 nodes, ~10-15k arcs)
    const prng = createXoshiro128StarStar(909);
    const cages = Array.from({ length: 8 }, (_, i) => ({
      cageId: `SPC-${String.fromCharCode(65 + i)}`,
      techCap: 40,
      laborCents: 18_000 + i * 500,
    }));
    const racks = Array.from({ length: 32 }, (_, i) => `H1.C${Math.floor(i / 8) + 1}.R${String(i + 1).padStart(2, '0')}`);
    const eta: SolverInput['eta'] = [];
    for (const c of cages) {
      for (const r of racks) {
        eta.push({ cageId: c.cageId, rackPath: r, etaMin: 12 + prng.nextInt(150) });
      }
    }
    const faults: SolverInput['faults'] = [];
    for (let i = 0; i < 256; i++) {
      const r = racks[i % racks.length]!;
      const n = String((Math.floor(i / 32) % 8) + 1).padStart(2, '0');
      const g = String((i % 8) + 1).padStart(2, '0');
      faults.push({
        slotPath: `${r}.N${n}.G${g}`,
        requiredSku: 'H100-SXM5-80G',
        cooling: 'AIR',
        compatBits: COMPAT_MASK.NVLINK_GEN4,
        minVbios: 960010,
        rackPath: r,
        rateCentsHr: 1_000 + prng.nextInt(240_000),
        swapMin: 120,
        observedAtMs: 1_766_400_000_000 - i * 1000,
        bayOk: true,
      });
    }
    // 8 cages × 8 vbios levels = 64 buckets -> 256 * 64 = 16,384 F->B arcs (~17k total arcs)
    const units: SolverUnit[] = [];
    for (let i = 0; i < 320; i++) {
      units.push({
        serial: `PERF-H100-${String(i).padStart(5, '0')}`,
        sku: 'H100-SXM5-80G',
        cooling: 'AIR',
        compatBits: COMPAT_MASK.NVLINK_GEN4,
        vbios: 960010 + (Math.floor(i / 8) % 8),
        cageId: cages[i % cages.length]!.cageId,
        lotQuarantined: false,
        ntfCount: 0,
      });
    }
    const scarcity = cages.map((c) => ({
      cageId: c.cageId,
      sku: 'H100-SXM5-80G',
      piCents: Array.from({ length: 40 }, (_, j) => j * 5_000),
    }));

    const inst: SolverInput = {
      mode: 'HARD_STALL',
      faults,
      units,
      cages,
      eta,
      scarcity,
      expedite: [{ sku: 'H100-SXM5-80G', expediteCents: 450_000, expediteEtaMin: 1440 }],
      pinned: [],
    };

    const t0 = performance.now();
    const plan = solveWavePlan(inst);
    const elapsedMs = performance.now() - t0;

    expect(plan.assignments.length).toBe(256);
    expect(plan.certificate.arcs.length).toBeGreaterThan(10_000);
    expect(plan.verification.verified).toBe(true);
    expect(plan.verification.maxViolation).toBe(0);
    expect(elapsedMs).toBeLessThan(250);
  });

  it('T-MCF-10: brute-force exact optimality cross-check across 40 small instances (F <= 7)', () => {
    for (let i = 0; i < 40; i++) {
      const fCount = 1 + (i % 7); // 1..7 faults (exact SSOT F <= 7 range)
      const inst = makeRandomInstance(30_000 + i, fCount, 10);
      const plan = solveWavePlan(inst);
      const exactMin = bruteForceMinObj60(inst);
      expect(plan.optimalObj60, `brute-force mismatch on seed ${30_000 + i}`).toBe(exactMin);
      expect(plan.verification.verified).toBe(true);
    }
  });

  it('T-MCF-11: random cascade generator is deterministic, samples distinct slots, and includes APP_IGNORED noise', () => {
    const slots = Array.from({ length: 40 }, (_, i) => ({
      slotPath: `H1.C1.R01.N${String(Math.floor(i / 8) + 1).padStart(2, '0')}.G${String((i % 8) + 1).padStart(2, '0')}`,
      serial: `DEMO-H100-${String(i + 1).padStart(5, '0')}`,
    }));
    const c1 = generateRandomCascade({ seed: 20261222, count: 20, healthyOkSlots: slots, nowMs: 1_766_400_000_000 });
    const c2 = generateRandomCascade({
      seed: 20261222,
      count: 20,
      healthyOkSlots: slots.slice().reverse(),
      nowMs: 1_766_400_000_000,
    });
    expect(c1).toEqual(c2);
    expect(new Set(c1.signals.map((s) => s.slotPath)).size).toBe(20);
    expect(c1.signals.every((s) => s.ingestChannel === 'CASCADE')).toBe(true);
    // Verify APP_IGNORED inert signals appear across cascade seeds
    const appSignals = [1, 2, 3, 4, 5].flatMap((s) =>
      generateRandomCascade({ seed: 20261222 + s, count: 20, healthyOkSlots: slots, nowMs: 1_766_400_000_000 }).signals,
    );
    expect(appSignals.some((sig) => sig.axis === 'APP_IGNORED')).toBe(true);

    // Rejects count outside 8..20
    expect(() =>
      generateRandomCascade({ seed: 1, count: 7, healthyOkSlots: slots, nowMs: 1_766_400_000_000 }),
    ).toThrow(HotswapError);
  });

  it('T-MCF-12: planRetry subtracts active cage techCap usage, pinned re-solve removes pinned pairs, and B > 2^52 raises E_COST_BOUND', () => {
    const base = makeRandomInstance(1212, 4, 10);
    const firstPlan = solveWavePlan(base);
    const firstSpare = firstPlan.assignments.find((a) => a.kind === 'SPARE' && a.serial);
    if (firstSpare?.serial) {
      const pinnedPlan = solveWavePlan({
        ...base,
        pinned: [{ slotPath: firstSpare.slotPath, serial: firstSpare.serial }],
      });
      expect(pinnedPlan.verification.verified).toBe(true);
      expect(pinnedPlan.assignments.some((a) => a.slotPath === firstSpare.slotPath)).toBe(false);
      expect(pinnedPlan.assignments.some((a) => a.serial === firstSpare.serial)).toBe(false);
    }

    const fault = { ...base.faults[0]!, bayOk: true };
    const retry = planRetry({
      mode: 'HARD_STALL',
      fault,
      units: base.units,
      cages: base.cages,
      // Exhaust all cages except SPC-Z
      activeWaveSpareUsageByCage: { 'SPC-A': 99, 'SPC-B': 99, 'SPC-C': 99, 'SPC-Z': 0 },
      eta: base.eta,
      scarcity: base.scarcity,
      expedite: base.expedite,
    });
    expect(retry.verification.verified).toBe(true);
    expect(retry.verification.maxViolation).toBe(0);
    if (retry.assignment.kind === 'SPARE') {
      expect(retry.assignment.sourceCage).toBe('SPC-Z');
    }

    // Bounds guard B > 2^52 -> E_COST_BOUND
    const huge: SolverInput = {
      ...base,
      faults: [{ ...fault, rateCentsHr: 10_000_000_000_000, swapMin: 1440 }],
      expedite: base.expedite.map((e) => ({ ...e, expediteEtaMin: 1000 })),
    };
    expect(() => buildMcfNetwork(huge)).toThrow(HotswapError);
    try {
      buildMcfNetwork(huge);
    } catch (e) {
      expect((e as HotswapError).code).toBe('E_COST_BOUND');
    }
  });

  it('T-MCF-13: applies per-chassis swapMin(f) in BOTH F->B and F->SNK arc cost formulas', () => {
    const inst: SolverInput = {
      mode: 'HARD_STALL',
      faults: [
        {
          slotPath: 'H1.C1.R01.N01.G01',
          requiredSku: 'H100-SXM5-80G',
          cooling: 'AIR',
          compatBits: COMPAT_MASK.NVLINK_GEN4,
          minVbios: 960010,
          rackPath: 'H1.C1.R01',
          rateCentsHr: 10_000,
          swapMin: 60, // fast chassis
          observedAtMs: 1_000,
          bayOk: true,
        },
        {
          slotPath: 'H1.C1.R01.N02.G01',
          requiredSku: 'H100-SXM5-80G',
          cooling: 'AIR',
          compatBits: COMPAT_MASK.NVLINK_GEN4,
          minVbios: 960010,
          rackPath: 'H1.C1.R01',
          rateCentsHr: 10_000,
          swapMin: 180, // slow chassis (3x swap_min!)
          observedAtMs: 1_000,
          bayOk: true,
        },
      ],
      units: [
        {
          serial: 'SN-ONE',
          sku: 'H100-SXM5-80G',
          cooling: 'AIR',
          compatBits: COMPAT_MASK.NVLINK_GEN4,
          vbios: 960010,
          cageId: 'SPC-A',
          lotQuarantined: false,
          ntfCount: 0,
        },
      ],
      cages: [{ cageId: 'SPC-A', techCap: 2, laborCents: 18_000 }],
      eta: [{ cageId: 'SPC-A', rackPath: 'H1.C1.R01', etaMin: 20 }],
      scarcity: [{ cageId: 'SPC-A', sku: 'H100-SXM5-80G', piCents: [0] }],
      expedite: [{ sku: 'H100-SXM5-80G', expediteCents: 100_000, expediteEtaMin: 1000 }],
      pinned: [],
    };

    const net = buildMcfNetwork(inst);
    const fbArcs = net.arcs.filter((a) => a.kind === 'F_B');
    const expArcs = net.arcs.filter((a) => a.kind === 'F_EXPEDITE');
    expect(fbArcs.length).toBe(2);
    expect(expArcs.length).toBe(2);

    // Fault 0 (swapMin=60): F->B = 10000*(20+60) + 60*18000 = 800_000 + 1_080_000 = 1_880_000
    expect(fbArcs[0]!.cost).toBe(10_000 * (20 + 60) + 60 * 18_000);
    // Fault 1 (swapMin=180): F->B = 10000*(20+180) + 60*18000 = 2_000_000 + 1_080_000 = 3_080_000
    expect(fbArcs[1]!.cost).toBe(10_000 * (20 + 180) + 60 * 18_000);

    // Fault 0 EXPEDITE: 60*100000 + 10000*(1000+60) = 16_600_000
    expect(expArcs[0]!.cost).toBe(60 * 100_000 + 10_000 * (1000 + 60));
    // Fault 1 EXPEDITE: 60*100000 + 10000*(1000+180) = 17_800_000
    expect(expArcs[1]!.cost).toBe(60 * 100_000 + 10_000 * (1000 + 180));
  });
});
