/**
 * Batch E1 Frontier Core Verification Suite:
 * - ARM-8: Fixed-anchor DCGM sliding windows (H-02), non-hardware diag `DIAG:SOFTWARE_ENV` (H-03),
 *          multi-GPU burn-in attribution by serial/gpuId (H-05), and zero-padded XID normalization (AB-08).
 * - ARM-5: Custody verifier v2 soundness (extra/out-of-range/duplicate legs, zero-delta no-op blocks,
 *          un-journaled serials in global walk continuity, and gap-free EPOCH seal enforcement).
 * - X5:    Certified Complete Pareto Frontier (NISE), LP Dual + Discrete +1 Procurement Advisor,
 *          Deterministic 30-Day Counterfactual Monte Carlo Oracle (CRN, Negative Binomial), and
 *          calibrated realistic spare cover days (`20–55d`) on seed `20261222`.
 * - X2:    Physics-Based Thermal Twin (`C·dT/dt = P − (T − T_supply)/R_th`, coolant loop `ΔT_loop`,
 *          RLS fouling detector with `I-TWIN-1`/`I-TWIN-2` guards, and `<20 ms` 2,048-GPU CDU simulator).
 * - X6:    Convex Proactive Inter-Cage Pre-Positioning MCF Solver with `PrepositionCertificateV1`
 *          (`I-PREPOS-1`) and `pendingIntent`/`reserved` exclusion (`I-PREPOS-2`).
 */
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { evaluateBurnIn } from '../../src/core/burnIn';
import {
  buildCustodyBlock,
  computeGenesisHeadHash,
  computeLegEntryHash,
  prepareEpochSeal,
  verifyCageChain,
  verifyGlobalWalkContinuity,
  type ChainVerifyHead,
} from '../../src/core/custodyCrypto';
import {
  parseDcgmDiagJson,
  parseDcgmFieldDumpJson,
  type DcgmFieldSample,
} from '../../src/core/dcgmParser';
import { cost60ToDisplayCents } from '../../src/core/explain';
import {
  computeSlotImpact,
  DEFAULT_IDLE_RATE_CENTS_GPU_HR,
  type ImpactWorld,
} from '../../src/core/impactModel';
import { parseNvidiaLog } from '../../src/core/logParser';
import { solveWavePlan } from '../../src/core/mcfSolver';
import {
  computeCertifiedParetoFrontier,
  extractProcurementAdvice,
  simulateCounterfactual30d,
  verifyWeightedDualCertificate,
  type CounterfactualPoolConfig,
} from '../../src/core/paretoFrontier';
import {
  solvePrepositionWave,
  verifyPrepositionCertificate,
} from '../../src/core/prepositionSolver';
import { DEFAULT_DEMO_SEED } from '../../src/core/prng';
import { computeScarcityCurve } from '../../src/core/scarcity';
import {
  buildSolverInputFromSeedWorld,
  generateSeedWorld,
} from '../../src/core/seederModel';
import {
  analyzeGpuThermalSeries,
  computeCoolantLoopBalance,
  generateSeedThermalInputs,
  simulateCduFailure,
  THERMAL_PROFILES,
  type ThermalTelemetrySample,
} from '../../src/core/thermalTwin';
import { classifySignalCode } from '../../src/core/xidTaxonomy';

const BASE_MS = Date.UTC(2026, 11, 22, 10, 0, 0);

describe('Batch E1 — ARM-8 Telemetry Precision & Burn-In Multi-GPU Filtering', () => {
  it('ARM-8 (H-02): detects >=5% DCGM thermal & power violations across 10s, 15s, and 30s polling intervals', () => {
    for (const pollSec of [10, 15, 30] as const) {
      let anchors: ReadonlyMap<string, DcgmFieldSample> | undefined;
      let thermalDetected = 0;
      let powerDetected = 0;
      let cumThermalNs = 0;
      let cumPowerNs = 0;

      // Stream 130 seconds of polling with 12% thermal violation and 8% power violation
      const ticks = Math.ceil(130 / pollSec);
      for (let i = 0; i <= ticks; i++) {
        const tsMs = BASE_MS + i * pollSec * 1_000;
        if (i > 0) {
          cumThermalNs += Math.round(pollSec * 1e9 * 0.12);
          cumPowerNs += Math.round(pollSec * 1e9 * 0.08);
        }
        const payload = {
          host: 'h1-r12-n03',
          entities: [
            {
              gpu_id: 4,
              pci_bus_id: '0000:1b:00.0',
              timestamp_ms: tsMs,
              fields: {
                '240': cumThermalNs,
                '241': cumPowerNs,
              },
            },
          ],
        };
        const res = parseDcgmFieldDumpJson(payload, tsMs, anchors);
        anchors = res.anchors;

        for (const sig of res.signals) {
          if (sig.signalCode === 'DCGM:THERMAL_VIOLATION') thermalDetected++;
          if (sig.signalCode === 'DCGM:POWER_VIOLATION') powerDetected++;
        }
      }

      // Over 130 s with 60 s fixed anchor resets, we must fire at least twice (at >=60s and >=120s)
      expect(thermalDetected, `pollSec=${pollSec} thermal`).toBeGreaterThanOrEqual(2);
      expect(powerDetected, `pollSec=${pollSec} power`).toBeGreaterThanOrEqual(2);
    }
  });

  it('ARM-8 (H-02): stays silent below 5% or <60s, resets on counter wrap, and streams via parseNvidiaLog onDcgmAnchors', () => {
    let anchors: ReadonlyMap<string, DcgmFieldSample> | undefined;

    // 1. Sub-threshold 3% over 70s -> zero signals
    const tick1 = parseNvidiaLog(
      JSON.stringify({
        host: 'h1-r12-n03',
        entities: [{ gpu_id: 0, timestamp_ms: BASE_MS, fields: { '240': 10_000_000_000 } }],
      }),
      { ingestTimeMs: BASE_MS, onDcgmAnchors: (a) => { anchors = a; } },
    );
    expect(tick1.signals).toHaveLength(0);
    expect(anchors?.size).toBe(1);

    const tick2 = parseNvidiaLog(
      JSON.stringify({
        host: 'h1-r12-n03',
        entities: [{ gpu_id: 0, timestamp_ms: BASE_MS + 70_000, fields: { '240': 12_100_000_000 } }], // 2.1s / 70s = 3%
      }),
      { ingestTimeMs: BASE_MS + 70_000, previousDcgmSamples: anchors, onDcgmAnchors: (a) => { anchors = a; } },
    );
    expect(tick2.signals).toHaveLength(0);

    // 2. Counter reset (value drops below anchor) -> resets anchor cleanly, no false alarm
    const tick3 = parseNvidiaLog(
      JSON.stringify({
        host: 'h1-r12-n03',
        entities: [{ gpu_id: 0, timestamp_ms: BASE_MS + 140_000, fields: { '240': 500_000_000 } }],
      }),
      { ingestTimeMs: BASE_MS + 140_000, previousDcgmSamples: anchors, onDcgmAnchors: (a) => { anchors = a; } },
    );
    expect(tick3.signals).toHaveLength(0);

    // 3. After counter reset, 60s later with +6s thermal violation (10%) -> fires cleanly!
    const tick4 = parseNvidiaLog(
      JSON.stringify({
        host: 'h1-r12-n03',
        entities: [{ gpu_id: 0, timestamp_ms: BASE_MS + 200_000, fields: { '240': 6_500_000_000 } }],
      }),
      { ingestTimeMs: BASE_MS + 200_000, previousDcgmSamples: anchors, onDcgmAnchors: (a) => { anchors = a; } },
    );
    expect(tick4.signals.map((s) => s.signalCode)).toEqual(['DCGM:THERMAL_VIOLATION']);
  });

  it('ARM-8 (H-03): maps non-hardware dcgmi diag failures to DIAG:SOFTWARE_ENV without fabricating XID:95', () => {
    const diagPayload = {
      level: 3,
      'DCGM GPU Diagnostic': {
        test_categories: [
          {
            category: 'Deployment',
            tests: [
              {
                name: 'Software',
                results: [
                  {
                    gpu_id: 0,
                    status: 'Fail',
                    info: 'CUDA driver version mismatch and persistence mode disabled',
                  },
                  {
                    gpu_id: 1,
                    status: 'Fail',
                    info: 'Nouveau blacklist kernel module check failed',
                  },
                ],
              },
            ],
          },
          {
            category: 'Hardware',
            tests: [
              {
                name: 'Memory',
                results: [
                  {
                    gpu_id: 2,
                    status: 'Fail',
                    info: 'Uncorrectable double-bit ECC error detected during HBM test',
                  },
                ],
              },
              {
                name: 'PCIe',
                results: [
                  {
                    gpu_id: 3,
                    status: 'Fail',
                    info: 'PCIe Gen5 replay error threshold exceeded',
                  },
                ],
              },
            ],
          },
        ],
      },
    };

    const report = parseDcgmDiagJson(diagPayload, BASE_MS);
    expect(report.signals).toHaveLength(4);
    expect(report.signals[0]!.signalCode).toBe('DIAG:SOFTWARE_ENV');
    expect(report.signals[0]!.axis).toBe('APP_IGNORED');
    expect(report.signals[0]!.policy).toBe('RECORD_ONLY');
    expect(report.signals[1]!.signalCode).toBe('DIAG:SOFTWARE_ENV');
    expect(report.signals[1]!.axis).toBe('APP_IGNORED');
    // Genuine hardware failures still map to CARD_HW swap codes
    expect(report.signals[2]!.signalCode).toBe('XID:48');
    expect(report.signals[2]!.axis).toBe('CARD_HW');
    expect(report.signals[3]!.signalCode).toBe('XID:95');
    expect(report.signals[3]!.axis).toBe('CARD_HW');
  });

  it('ARM-8 (H-05): multi-GPU evaluateBurnIn isolates target GPU by serial tag or targetGpuId', () => {
    const startedAt = BASE_MS - 25 * 3_600_000;

    // Case A: Serial tags present -> GPU 0 fails, GPU 3 passes
    const diagWithSerials = {
      level: 3,
      tests: [
        { category: 'Memory', testName: 'Memory', gpuId: 0, serial: 'DEMO-H100-00001', status: 'Fail' as const },
        { category: 'Stress', testName: 'Diagnostic', gpuId: 0, serial: 'DEMO-H100-00001', status: 'Pass' as const },
        { category: 'Memory', testName: 'Memory', gpuId: 3, serial: 'DEMO-H100-00004', status: 'Pass' as const },
        { category: 'Stress', testName: 'Diagnostic', gpuId: 3, serial: 'DEMO-H100-00004', status: 'Pass' as const },
      ],
    };

    const passGpu3 = evaluateBurnIn({
      serial: 'DEMO-H100-00004',
      diag: diagWithSerials,
      burnInStartedAtMs: startedAt,
      nowMs: BASE_MS,
      events: [],
    });
    expect(passGpu3.verdict).toBe('PASS');
    expect(passGpu3.canRestock).toBe(true);
    expect(passGpu3.failedTests).toEqual([]);

    const failGpu0 = evaluateBurnIn({
      serial: 'DEMO-H100-00001',
      diag: diagWithSerials,
      burnInStartedAtMs: startedAt,
      nowMs: BASE_MS,
      events: [],
    });
    expect(failGpu0.verdict).toBe('FAIL');
    expect(failGpu0.canRestock).toBe(false);
    expect(failGpu0.failedTests).toEqual(['Memory']);

    // Case B: No serial tags -> isolate via targetGpuId
    const diagWithoutSerials = {
      level: 3,
      tests: [
        { category: 'Memory', testName: 'Memory', gpuId: 0, status: 'Fail' as const },
        { category: 'Memory', testName: 'Memory', gpuId: 3, status: 'Pass' as const },
      ],
    };
    const gpu3ById = evaluateBurnIn({
      serial: 'DEMO-H100-00004',
      targetGpuId: 3,
      diag: diagWithoutSerials,
      burnInStartedAtMs: startedAt,
      nowMs: BASE_MS,
      events: [],
    });
    expect(gpu3ById.verdict).toBe('PASS');
    expect(gpu3ById.canRestock).toBe(true);
  });

  it('ARM-8 (AB-08): normalizes zero-padded XID signal codes (XID:079 -> XID:79)', () => {
    const x79 = classifySignalCode('XID:079');
    expect(x79.signalCode).toBe('XID:79');
    expect(x79.xidCode).toBe(79);
    expect(x79.axis).toBe('SLOT_HW');
    expect(x79.policy).toBe('OFFLINE');

    const x48 = classifySignalCode('xid:0048');
    expect(x48.signalCode).toBe('XID:48');
    expect(x48.axis).toBe('CARD_HW');
    expect(x48.policy).toBe('SWAP');
  });
});

describe('Batch E1 — ARM-5 Custody Chain Verifier v2 Soundness', () => {
  const makeCleanChain = () => {
    const genesisHash = computeGenesisHeadHash('SPC-A');
    const blk1 = buildCustodyBlock({
      cageId: 'SPC-A',
      seq: 1,
      intentId: '01ARM5INTENT00000000000001',
      prevIntentId: null,
      prevHeadHash: genesisHash,
      channel: 'PORTAL',
      actorAaid: 'aaid-tech-1',
      issueKey: 'ITO-101',
      waveId: '01ARM5WAVE0000000000000001',
      createdAt: BASE_MS,
      moves: [
        {
          serial: 'DEMO-H100-00001',
          fromLoc: 'cage:SPC-A',
          toLoc: 'slot:H1.C1.R01.N01.G00',
          eventType: 'SWAP_INSTALL',
          serialVersion: 1,
        },
      ],
    });
    const head: ChainVerifyHead = {
      cageId: 'SPC-A',
      seq: 1,
      headHash: blk1.newHeadHash,
      headIntentId: '01ARM5INTENT00000000000001',
      signedRootB64: null,
      sigKeyId: null,
      prunedThroughSeq: 0,
      prunedAnchorHash: null,
      prunedSealId: null,
    };
    return { blk1, head };
  };

  it('ARM-5: v2 rejects out-of-range extra legs and duplicate (seq, leg) rows', () => {
    const { blk1, head } = makeCleanChain();
    // Clean chain passes both v1 and v2
    expect(verifyCageChain({ head, legs: blk1.legs, verifierVersion: 1 }).ok).toBe(true);
    expect(verifyCageChain({ head, legs: blk1.legs, verifierVersion: 2 }).ok).toBe(true);

    // Inject out-of-range leg (seq=99 beyond head.seq=1)
    const bogusLeg = { ...blk1.legs[0]!, seq: 99, leg: 0 };
    const v2OutOfRange = verifyCageChain({ head, legs: [...blk1.legs, bogusLeg], verifierVersion: 2 });
    expect(v2OutOfRange.ok).toBe(false);
    expect(v2OutOfRange.issues.some((i) => i.kind === 'EXTRA_LEG')).toBe(true);

    // Inject duplicate (seq=1, leg=0)
    const v2Dup = verifyCageChain({ head, legs: [...blk1.legs, { ...blk1.legs[0]! }], verifierVersion: 2 });
    expect(v2Dup.ok).toBe(false);
    expect(v2Dup.issues.some((i) => i.kind === 'EXTRA_LEG')).toBe(true);
  });

  it('ARM-5: v2 rejects self-canceling zero-delta no-op blocks and un-journaled serials in global walk', () => {
    // Hand-craft a hash-valid self-canceling zero-delta block (fromLoc == toLoc)
    const leg0Base = {
      cageId: 'SPC-A',
      seq: 1,
      leg: 0,
      intentId: '01ARM5NOOP0000000000000001',
      serial: 'DEMO-H100-00009',
      locRef: 'cage:SPC-A',
      delta: -1 as const,
      eventType: 'TRANSFER_OUT' as const,
      channel: 'UI' as const,
      serialVersion: 1,
      actorAaid: 'aaid-1',
      issueKey: null,
      waveId: null,
      createdAt: BASE_MS,
      prevHash: computeGenesisHeadHash('SPC-A'),
    };
    const h0 = computeLegEntryHash(leg0Base);
    const leg1Base = {
      ...leg0Base,
      leg: 1,
      delta: 1 as const,
      prevHash: h0,
    };
    const h1 = computeLegEntryHash(leg1Base);
    const legs = [
      { ...leg0Base, prevIntentId: null, entryHash: h0, commitState: 'COMMITTED' as const },
      { ...leg1Base, prevIntentId: null, entryHash: h1, commitState: 'COMMITTED' as const },
    ];
    const head: ChainVerifyHead = {
      cageId: 'SPC-A',
      seq: 1,
      headHash: h1,
      headIntentId: leg0Base.intentId,
      signedRootB64: null,
      sigKeyId: null,
      prunedThroughSeq: 0,
      prunedAnchorHash: null,
      prunedSealId: null,
    };

    const resV2 = verifyCageChain({ head, legs, verifierVersion: 2 });
    expect(resV2.ok).toBe(false);
    expect(resV2.issues.some((i) => i.kind === 'ZERO_DELTA')).toBe(true);

    // Un-journaled serial check in verifyGlobalWalkContinuity v2 vs v1
    const { blk1 } = makeCleanChain();
    const curLocs = new Map<string, string>([
      ['DEMO-H100-00001', 'slot:H1.C1.R01.N01.G00'],
      ['DEMO-H100-GHOST', 'cage:SPC-A'], // missing from custody journal!
    ]);
    expect(verifyGlobalWalkContinuity(blk1.legs, curLocs, { verifierVersion: 1 }).ok).toBe(true);
    const walkV2 = verifyGlobalWalkContinuity(blk1.legs, curLocs, { verifierVersion: 2 });
    expect(walkV2.ok).toBe(false);
    expect(walkV2.violations.some((v) => v.serial === 'DEMO-H100-GHOST')).toBe(true);
  });

  it('ARM-5: prepareEpochSeal rejects missing sequence gaps inside (fromSeq, toSeq]', () => {
    const { blk1 } = makeCleanChain();
    // Create block at seq=3 skipping seq=2
    const blk3 = buildCustodyBlock({
      cageId: 'SPC-A',
      seq: 3,
      intentId: '01ARM5INTENT00000000000003',
      prevIntentId: '01ARM5INTENT00000000000001',
      prevHeadHash: blk1.newHeadHash,
      channel: 'PORTAL',
      actorAaid: 'aaid-tech-1',
      issueKey: 'ITO-102',
      waveId: '01ARM5WAVE0000000000000001',
      createdAt: BASE_MS + 1000,
      moves: [
        {
          serial: 'DEMO-H100-00001',
          fromLoc: 'slot:H1.C1.R01.N01.G00',
          toLoc: 'rma:RMA-1',
          eventType: 'RMA_OUT',
          serialVersion: 2,
        },
      ],
    });

    expect(() =>
      prepareEpochSeal({
        cageId: 'SPC-A',
        fromSeq: 0,
        toSeq: 3,
        legs: [...blk1.legs, ...blk3.legs],
      }),
    ).toThrow(/missing sequence gap at seq=2/i);
  });
});

describe('Batch E1 — X5 Certified Pareto Frontier, Procurement, Counterfactual Oracle & Scarcity Calibration', () => {
  const world = generateSeedWorld({ seed: DEFAULT_DEMO_SEED, profile: 'S' });
  const solverInput = buildSolverInputFromSeedWorld(world, 'HARD_STALL');
  const basePlan = solveWavePlan(solverInput);

  it('X5: calibrated seed 20261222 spare cover days lie in realistic 20–55d scarcity windows', () => {
    const quarantinedLots = new Set(
      world.lotHealths.filter((l) => l.status === 'QUARANTINED').map((l) => `${l.skuClass}|${l.lotId}`),
    );
    const onHandBySku = new Map<string, number>();
    for (const u of world.serialUnits) {
      if (
        u.state === 'SPARE_AVAIL' &&
        u.locationRef.startsWith('cage:') &&
        !quarantinedLots.has(`${u.skuClass}|${u.lotId}`) &&
        u.ntfCount < 2
      ) {
        onHandBySku.set(u.skuClass, (onHandBySku.get(u.skuClass) ?? 0) + 1);
      }
    }
    const installedBySku = new Map<string, number>();
    const slotSku = new Map<string, string>();
    for (const s of world.slots) {
      slotSku.set(s.slotPath, s.requiredSku);
      installedBySku.set(s.requiredSku, (installedBySku.get(s.requiredSku) ?? 0) + 1);
    }
    const cutoff90d = Math.max(0, world.nowMs - 90 * 86_400_000);
    const fail90BySku = new Map<string, number>();
    for (const fe of world.faultEvents) {
      if ((fe.axis === 'CARD_HW' || fe.axis === 'SLOT_HW') && fe.observedAtMs >= cutoff90d) {
        const sku = slotSku.get(fe.slotPath);
        if (sku) fail90BySku.set(sku, (fail90BySku.get(sku) ?? 0) + 1);
      }
    }

    for (const sp of world.skuProfiles) {
      const onHand = onHandBySku.get(sp.skuClass) ?? 0;
      const installed = installedBySku.get(sp.skuClass) ?? 0;
      const fail90 = fail90BySku.get(sp.skuClass) ?? 0;
      const lambdaHat = (sp.lambdaPriorFail + fail90) / Math.max(1, sp.lambdaPriorGpuDays + installed * 90);
      const coverDays = onHand / (lambdaHat * installed);
      expect(coverDays, `SKU ${sp.skuClass} coverDays=${coverDays.toFixed(1)}`).toBeGreaterThanOrEqual(20);
      expect(coverDays, `SKU ${sp.skuClass} coverDays=${coverDays.toFixed(1)}`).toBeLessThanOrEqual(55);
    }
  });

  it('X5: computes & verifies complete supported Pareto frontier on seed 20261222 with tamper rejection', () => {
    // Warm up JIT once, then measure budget
    computeCertifiedParetoFrontier(solverInput);
    const t0 = performance.now();
    const frontier = computeCertifiedParetoFrontier(solverInput);
    const elapsedMs = performance.now() - t0;

    expect(frontier.points.length).toBeGreaterThanOrEqual(3);
    expect(frontier.segments.length).toBe(frontier.points.length - 1);
    expect(frontier.allCertificatesVerified).toBe(true);
    expect(frontier.completenessCaveat).toMatch(/unsupported integer/i);
    // Under heavy multi-worker test load keep generous 150ms ceiling; typically ~12-40ms
    expect(elapsedMs).toBeLessThan(150);

    // Strictly non-dominated ordering: cash strictly increases, scarcity strictly decreases
    for (let i = 0; i < frontier.points.length; i++) {
      const pt = frontier.points[i]!;
      expect(pt.verification.verified).toBe(true);
      expect(pt.verification.maxViolation).toBe(0);
      if (i > 0) {
        const prev = frontier.points[i - 1]!;
        expect(pt.cash60).toBeGreaterThan(prev.cash60);
        expect(pt.scar60).toBeLessThan(prev.scar60);
      }
    }
    for (const seg of frontier.segments) {
      expect(seg.verified).toBe(true);
      expect(seg.maxViolation).toBe(0);
    }

    // Tamper test on weighted certificate -> MUST fail verification
    const victim = frontier.points[1]!.certificate;
    const tamperedPotentials = {
      ...victim,
      potentials: victim.potentials.map((v, idx) => (idx === 1 ? v + 123_456 : v)),
    };
    expect(verifyWeightedDualCertificate(tamperedPotentials).verified).toBe(false);

    const tamperedWeights = { ...victim, alpha: victim.alpha + 1 };
    expect(verifyWeightedDualCertificate(tamperedWeights).verified).toBe(false);
  });

  it('X5: extractProcurementAdvice evaluates only stocked pools and matches manual +1 re-solve', () => {
    const skuMap = new Map(world.skuProfiles.map((s) => [s.skuClass, s]));
    const installedByPool = new Map<string, number>();
    const installedBySku = new Map<string, number>();
    const slotSku = new Map<string, string>();
    for (const s of world.slots) {
      slotSku.set(s.slotPath, s.requiredSku);
      const pk = `${s.homeCageId}|${s.requiredSku}`;
      installedByPool.set(pk, (installedByPool.get(pk) ?? 0) + 1);
      installedBySku.set(s.requiredSku, (installedBySku.get(s.requiredSku) ?? 0) + 1);
    }
    const cutoff90d = Math.max(0, world.nowMs - 90 * 86_400_000);
    const fail90BySku = new Map<string, number>();
    for (const fe of world.faultEvents) {
      if ((fe.axis === 'CARD_HW' || fe.axis === 'SLOT_HW') && fe.observedAtMs >= cutoff90d) {
        const sku = slotSku.get(fe.slotPath);
        if (sku) fail90BySku.set(sku, (fail90BySku.get(sku) ?? 0) + 1);
      }
    }

    const recompute = (cageId: string, sku: string, newOnHand: number) => {
      const sp = skuMap.get(sku)!;
      return computeScarcityCurve({
        cageId,
        sku,
        onHand: newOnHand,
        maxUnits: Math.max(1, solverInput.faults.length),
        installedCount: installedByPool.get(`${cageId}|${sku}`) ?? 0,
        leadTimeDays: sp.leadTimeDays,
        expediteCents: sp.expediteCents,
        trailingFailures90d: fail90BySku.get(sku) ?? 0,
        trailingGpuDays90d: Math.max(1, (installedBySku.get(sku) ?? 0) * 90),
        lambdaPriorFail: sp.lambdaPriorFail,
        lambdaPriorGpuDays: sp.lambdaPriorGpuDays,
      }).piCents;
    };

    const advice = extractProcurementAdvice(solverInput, undefined, { recomputePoolScarcity: recompute });
    // Must NEVER fabricate non-stocked B200 spares inside air-cooled SPC-B!
    expect(advice.some((a) => a.cageId === 'SPC-B' && a.sku === 'B200-SXM-LC')).toBe(false);

    const top = advice[0]!;
    expect(top.marginalSavingsCents).toBeGreaterThan(0);
    expect(top.lpDualShadowCents).toBeGreaterThan(0);
    expect(top.recommendation).toContain(top.cageId);
  });

  it('X5: deterministic 30-day counterfactual Monte Carlo oracle is bit-reproducible and honestly labeled', () => {
    const impactWorld: ImpactWorld = {
      slots: world.slots.map((s) => ({ slotPath: s.slotPath, nodePath: s.nodePath })),
      domains: world.domains,
      members: world.domainMembers.map((m) => ({ domainId: m.domainId, slotPath: m.slotPath })),
      idleRateCentsGpuHr: DEFAULT_IDLE_RATE_CENTS_GPU_HR,
    };
    const skuMap = new Map(world.skuProfiles.map((s) => [s.skuClass, s]));
    const faultSku = new Map(solverInput.faults.map((f) => [f.slotPath, f.requiredSku]));
    const optDraw = new Map<string, number>();
    const grdDraw = new Map<string, number>();
    for (const a of basePlan.assignments) {
      if (a.kind === 'SPARE' && a.sourceCage) {
        const pk = `${a.sourceCage}|${faultSku.get(a.slotPath) ?? ''}`;
        optDraw.set(pk, (optDraw.get(pk) ?? 0) + 1);
      }
    }
    for (const a of basePlan.greedy.assignments) {
      if (a.kind === 'SPARE' && a.sourceCage) {
        const pk = `${a.sourceCage}|${faultSku.get(a.slotPath) ?? ''}`;
        grdDraw.set(pk, (grdDraw.get(pk) ?? 0) + 1);
      }
    }
    const onHandByPool = new Map<string, number>();
    for (const u of solverInput.units) {
      if (u.lotQuarantined || u.ntfCount >= 2) continue;
      const pk = `${u.cageId}|${u.sku}`;
      onHandByPool.set(pk, (onHandByPool.get(pk) ?? 0) + 1);
    }
    const installedByPool = new Map<string, number>();
    const installedBySku = new Map<string, number>();
    for (const s of world.slots) {
      const pk = `${s.homeCageId}|${s.requiredSku}`;
      installedByPool.set(pk, (installedByPool.get(pk) ?? 0) + 1);
      installedBySku.set(s.requiredSku, (installedBySku.get(s.requiredSku) ?? 0) + 1);
    }

    const pools: CounterfactualPoolConfig[] = [...installedByPool.entries()].map(([pk, installedCount]) => {
      const [cageId, sku] = pk.split('|') as [string, string];
      const sp = skuMap.get(sku)!;
      const baseOnHand = onHandByPool.get(pk) ?? 0;
      const sampleSlot = world.slots.find((s) => s.homeCageId === cageId && s.requiredSku === sku)!;
      return {
        cageId,
        sku,
        installedCount,
        leadTimeDays: sp.leadTimeDays,
        expediteCents: sp.expediteCents,
        expediteEtaMin: sp.expediteEtaMin,
        swapMin: 120,
        avgRateCentsHr: computeSlotImpact(impactWorld, sampleSlot.slotPath, 'HARD_STALL').rateCentsHr,
        laborCents: 18_000,
        centralEtaExtraMin: 35,
        trailingFailures90d: 4,
        trailingGpuDays90d: Math.max(1, (installedBySku.get(sku) ?? 0) * 90),
        postOptimalOnHand: Math.max(0, baseOnHand - (optDraw.get(pk) ?? 0)),
        postGreedyOnHand: Math.max(0, baseOnHand - (grdDraw.get(pk) ?? 0)),
        lambdaPriorFail: sp.lambdaPriorFail,
        lambdaPriorGpuDays: sp.lambdaPriorGpuDays,
      };
    });

    const centralOpt = new Map<string, number>();
    const centralGrd = new Map<string, number>();
    for (const sp of world.skuProfiles) {
      const pk = `SPC-Z|${sp.skuClass}`;
      const base = onHandByPool.get(pk) ?? 0;
      centralOpt.set(sp.skuClass, Math.max(0, base - (optDraw.get(pk) ?? 0)));
      centralGrd.set(sp.skuClass, Math.max(0, base - (grdDraw.get(pk) ?? 0)));
    }

    const params = {
      planDigest: basePlan.planDigest,
      optimalImmediateCashCents: cost60ToDisplayCents(basePlan.optimalCash60),
      greedyImmediateCashCents: cost60ToDisplayCents(basePlan.greedy.greedyCash60),
      pools,
      centralSparesBySkuOptimal: centralOpt,
      centralSparesBySkuGreedy: centralGrd,
      horizonDays: 30,
      trials: 400,
    };

    const run1 = simulateCounterfactual30d(params);
    const run2 = simulateCounterfactual30d(params);

    expect(run1).toEqual(run2); // Bit-for-bit CRN determinism
    expect(run1.isEstimate).toBe(true); // I-FRONT-2 honest estimate label
    expect(run1.disclaimer).toMatch(/Monte Carlo/i);
    expect(run1.netSavingsCi95LoCents).toBeLessThanOrEqual(run1.netExpectedSavingsCents);
    expect(run1.netSavingsCi95HiCents).toBeGreaterThanOrEqual(run1.netExpectedSavingsCents);
    expect(run1.netExpectedSavingsCents).toBeGreaterThan(0);
    expect(run1.stockoutProbOptimal).toBeLessThan(run1.stockoutProbGreedy);
  });
});

describe('Batch E1 — X2 Physics-Based Thermal Twin & Closed-Form CDU Simulator', () => {
  it('X2: computeCoolantLoopBalance computes exact ΔT_loop and catches flow deficit', () => {
    const healthy = computeCoolantLoopBalance({
      cduId: 'CDU-4',
      totalPowerWatts: 500_000,
      flowRateLpm: 1_200, // 20.4 kg/s -> ΔT = 500000 / (20.4 * 3950) = 6.205 C
      supplyTempC: 32,
      measuredReturnTempC: 38.5,
    });
    expect(healthy.flowDeficitAlarm).toBe(false);
    expect(healthy.expectedDeltaTC).toBeCloseTo(6.205, 2);

    const deficit = computeCoolantLoopBalance({
      cduId: 'CDU-4',
      totalPowerWatts: 500_000,
      flowRateLpm: 1_200,
      supplyTempC: 32,
      measuredReturnTempC: 44.0, // ΔT = 12°C vs expected 6.2°C (+5.8°C excess!)
    });
    expect(deficit.flowDeficitAlarm).toBe(true);
  });

  it('X2 (I-TWIN-1 & I-TWIN-2): RLS guards flat/idle power as UNKNOWN and detects +25% R_th cold-plate fouling', () => {
    // 1. Flat constant power -> std(P) = 0 < 15W -> MUST return UNKNOWN (never "HEALTHY")
    const flatSamples: ThermalTelemetrySample[] = Array.from({ length: 10 }, (_, i) => ({
      timestampMs: BASE_MS + i * 60_000,
      gpuTempC: 60,
      powerWatts: 500,
      supplyTempC: 32,
    }));
    const flatRes = analyzeGpuThermalSeries({
      slotPath: 'H1.C4.R25.N01.G00',
      coolingClass: 'LIQUID_CDU',
      samples: flatSamples,
    });
    expect(flatRes.status).toBe('UNKNOWN');
    expect(flatRes.identifiable).toBe(false);
    expect(flatRes.advisoryOnly).toBe(true);

    // 2. Idle power (<40W) -> MUST return UNKNOWN
    const idleSamples: ThermalTelemetrySample[] = Array.from({ length: 10 }, (_, i) => ({
      timestampMs: BASE_MS + i * 60_000,
      gpuTempC: 33,
      powerWatts: 10 + (i % 2) * 20,
      supplyTempC: 32,
    }));
    const idleRes = analyzeGpuThermalSeries({
      slotPath: 'H1.C4.R25.N01.G00',
      coolingClass: 'LIQUID_CDU',
      samples: idleSamples,
    });
    expect(idleRes.status).toBe('UNKNOWN');

    // 3. Excited healthy vs +30% fouled trajectories governed by exact ODE C*dT/dt = P - (T - T_sup)/R_th
    const buildOdeSamples = (rthKW: number): ThermalTelemetrySample[] => {
      const prof = THERMAL_PROFILES.LIQUID_CDU;
      const out: ThermalTelemetrySample[] = [];
      let t = 32 + 450 * rthKW;
      for (let i = 0; i < 16; i++) {
        const p = 450 + ((i % 4) * 200);
        const tSs = 32 + p * rthKW;
        t = tSs + (t - tSs) * Math.exp(-5 / (rthKW * prof.thermalCapJK));
        out.push({ timestampMs: BASE_MS + i * 5_000, gpuTempC: t, powerWatts: p, supplyTempC: 32 });
      }
      return out;
    };

    const cleanRes = analyzeGpuThermalSeries({
      slotPath: 'H1.C4.R25.N01.G02',
      coolingClass: 'LIQUID_CDU',
      samples: buildOdeSamples(THERMAL_PROFILES.LIQUID_CDU.nominalRthKW),
    });
    expect(cleanRes.status).toBe('HEALTHY');
    expect(cleanRes.identifiable).toBe(true);
    expect(cleanRes.hazardMultiplier).toBe(1);
    expect(Math.abs(cleanRes.estimatedRthKW! - THERMAL_PROFILES.LIQUID_CDU.nominalRthKW)).toBeLessThan(0.002);

    const fouledRes = analyzeGpuThermalSeries({
      slotPath: 'H1.C4.R25.N01.G01',
      coolingClass: 'LIQUID_CDU',
      samples: buildOdeSamples(THERMAL_PROFILES.LIQUID_CDU.nominalRthKW * 1.3),
    });
    expect(fouledRes.status).toBe('FOULING_ALARM');
    expect(fouledRes.advisoryOnly).toBe(true); // I-TWIN-1
    expect(fouledRes.zScore!).toBeGreaterThanOrEqual(3.0);
    expect(fouledRes.driftPct!).toBeGreaterThanOrEqual(25);
    expect(fouledRes.hazardMultiplier).toBeGreaterThanOrEqual(1.8);
  });

  it('X2: closed-form CDU pump failure simulator runs across all 2,048 GPUs in < 20 ms with exact analytical time-to-throttle', () => {
    const world = generateSeedWorld({ seed: DEFAULT_DEMO_SEED, profile: 'S' });
    const impactWorld: ImpactWorld = {
      slots: world.slots.map((s) => ({ slotPath: s.slotPath, nodePath: s.nodePath })),
      domains: world.domains,
      members: world.domainMembers.map((m) => ({ domainId: m.domainId, slotPath: m.slotPath })),
      idleRateCentsGpuHr: DEFAULT_IDLE_RATE_CENTS_GPU_HR,
    };
    const thermalSeed = generateSeedThermalInputs(
      world.slots.map((s) => ({
        slotPath: s.slotPath,
        rowCode: s.rackPath.split('.')[1]!,
        coolingClass: s.coolingClass,
      })),
      DEFAULT_DEMO_SEED,
    );

    const t0 = performance.now();
    const sim = simulateCduFailure({
      targetRows: ['C4'],
      residualFlowFraction: 0.15,
      horizonSec: 600,
      slots: thermalSeed.simInputs,
      impactWorld,
      spareCapMode: 'HARD_STALL',
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(20);
    expect(sim.totalSlotsEvaluated).toBe(2048);
    expect(sim.affectedSlotsCount).toBe(512);
    expect(sim.throttlingSlotsCount).toBe(512);
    expect(sim.capacityAtRiskRateCentsHr).toBeGreaterThan(0);

    // The 3 seeded fouled cold-plates in C4 MUST appear in the earliest throttling slots
    const topEarliestPaths = new Set(sim.earliestThrottlingSlots.slice(0, 6).map((o) => o.slotPath));
    for (const fouled of thermalSeed.foulingSlotPaths) {
      expect(topEarliestPaths.has(fouled), `Expected fouled ${fouled} among earliest throttlers`).toBe(true);
    }

    // Verify closed-form ODE formula on earliest slot
    const first = sim.earliestThrottlingSlots[0]!;
    const inp = thermalSeed.simInputs.find((x) => x.slotPath === first.slotPath)!;
    const prof = THERMAL_PROFILES[inp.coolingClass];
    const rEff = (inp.rthKW ?? prof.nominalRthKW) / 0.15;
    const tau = rEff * prof.thermalCapJK;
    const tSs = inp.supplyTempC + inp.powerWatts * rEff;
    const expectedSec = -tau * Math.log((tSs - prof.throttleTempC) / (tSs - inp.currentTempC));
    expect(first.timeToThrottleSec!).toBeCloseTo(expectedSec, 6);
  });
});

describe('Batch E1 — X6 Convex Proactive Inter-Cage Pre-Positioning MCF Solver', () => {
  it('X6 (I-PREPOS-1 & I-PREPOS-2): rebalances surplus spares with verified certificate, rejects tamper, and never moves pending/reserved units', () => {
    const res = solvePrepositionWave({
      units: [
        // 4 eligible spares in central SPC-Z
        { serial: 'Z-01', cageId: 'SPC-Z', sku: 'B200-SXM-LC', pendingIntent: null, reserved: false },
        { serial: 'Z-02', cageId: 'SPC-Z', sku: 'B200-SXM-LC', pendingIntent: null, reserved: false },
        { serial: 'Z-03', cageId: 'SPC-Z', sku: 'B200-SXM-LC', pendingIntent: null, reserved: false },
        { serial: 'Z-04', cageId: 'SPC-Z', sku: 'B200-SXM-LC', pendingIntent: null, reserved: false },
        // I-PREPOS-2: MUST NEVER BE MOVED (pendingIntent, reserved, quarantined, ntf>=2)
        { serial: 'Z-LOCKED-INTENT', cageId: 'SPC-Z', sku: 'B200-SXM-LC', pendingIntent: '01INTENT123', reserved: false },
        { serial: 'Z-LOCKED-RESERVED', cageId: 'SPC-Z', sku: 'B200-SXM-LC', pendingIntent: null, reserved: true },
        { serial: 'Z-LOCKED-QUAR', cageId: 'SPC-Z', sku: 'B200-SXM-LC', lotQuarantined: true },
        { serial: 'Z-LOCKED-NTF', cageId: 'SPC-Z', sku: 'B200-SXM-LC', ntfCount: 2 },
        // 1 existing spare in high-demand SPC-D
        { serial: 'D-01', cageId: 'SPC-D', sku: 'B200-SXM-LC', pendingIntent: null, reserved: false },
      ],
      demandPools: [
        { cageId: 'SPC-D', sku: 'B200-SXM-LC', expectedDemandMu: 5.5, shortageCents: 850_000, maxSlots: 12 },
        { cageId: 'SPC-Z', sku: 'B200-SXM-LC', expectedDemandMu: 0, shortageCents: 850_000, maxSlots: 2 },
      ],
      transferCosts: [{ fromCageId: 'SPC-Z', toCageId: 'SPC-D', transferCents: 18_000 }],
    });

    expect(res.certificate.kind).toBe('PREPOSITION'); // I-PREPOS-1
    expect(res.verification.verified).toBe(true);
    expect(res.verification.maxViolation).toBe(0);
    expect(res.optimalObj60).toBeLessThan(res.statusQuoObj60);
    expect(res.netExpectedSavingsCents).toBeGreaterThan(0);
    expect(res.forecastDisclaimer).toMatch(/forecast/i);

    const movedSerials = res.transfers.flatMap((t) => t.serials);
    expect(movedSerials.length).toBe(4);
    expect(movedSerials).not.toContain('Z-LOCKED-INTENT');
    expect(movedSerials).not.toContain('Z-LOCKED-RESERVED');
    expect(movedSerials).not.toContain('Z-LOCKED-QUAR');
    expect(movedSerials).not.toContain('Z-LOCKED-NTF');

    // Tamper test on PrepositionCertificateV1 -> MUST fail verification
    const tamperedPotentials = {
      ...res.certificate,
      potentials: res.certificate.potentials.map((p, idx) => (idx === 1 ? p + 99_999 : p)),
    };
    expect(verifyPrepositionCertificate(tamperedPotentials).verified).toBe(false);

    const tamperedFlow = {
      ...res.certificate,
      arcs: res.certificate.arcs.map((a, idx) => (idx === 0 ? [a[0], a[1], a[2], a[3], a[4] === 0 ? 1 : 0] as [number, number, number, number, number] : a)),
    };
    expect(verifyPrepositionCertificate(tamperedFlow).verified).toBe(false);
  });
});
