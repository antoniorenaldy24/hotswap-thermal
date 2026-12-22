/**
 * CI-reproducible Single Source of Truth metrics dump for Seed 20261222 (Profile S).
 * Every number in README.md, docs/DEMO_SCRIPT.md, docs/DEVPOST_SUBMISSION.md, and docs/RELEASE_CHECKLIST.md
 * MUST match the output of `npx tsx tools/print-demo-metrics.ts`.
 */
import { performance } from 'node:perf_hooks';
import { cost60ToDisplayCents, formatCents } from '../src/core/explain';
import {
  computeFleetImpact,
  computeSlotImpact,
  DEFAULT_IDLE_RATE_CENTS_GPU_HR,
  type ImpactWorld,
} from '../src/core/impactModel';
import { solveWavePlan } from '../src/core/mcfSolver';
import {
  computeCertifiedParetoFrontier,
  extractProcurementAdvice,
  simulateCounterfactual30d,
  type CounterfactualPoolConfig,
} from '../src/core/paretoFrontier';
import { solvePrepositionWave, verifyPrepositionCertificate } from '../src/core/prepositionSolver';
import { DEFAULT_DEMO_SEED } from '../src/core/prng';
import { computeScarcityCurve } from '../src/core/scarcity';
import {
  buildSolverInputFromSeedWorld,
  generateSeedWorld,
  HERO_BAD_LOT_ID,
} from '../src/core/seederModel';
import {
  analyzeGpuThermalSeries,
  generateSeedThermalInputs,
  simulateCduFailure,
  THERMAL_PROFILES,
  type ThermalTelemetrySample,
} from '../src/core/thermalTwin';

const world = generateSeedWorld({ seed: DEFAULT_DEMO_SEED, profile: 'S' });
const impactWorld: ImpactWorld = {
  slots: world.slots.map((s) => ({ slotPath: s.slotPath, nodePath: s.nodePath })),
  domains: world.domains,
  members: world.domainMembers.map((m) => ({ domainId: m.domainId, slotPath: m.slotPath })),
  idleRateCentsGpuHr: DEFAULT_IDLE_RATE_CENTS_GPU_HR,
};
const faultedPaths = world.slots.filter((s) => s.slotState === 'FAULTED').map((s) => s.slotPath);
const hardImpact = computeFleetImpact(impactWorld, faultedPaths, 'HARD_STALL');
const ckptImpact = computeFleetImpact(impactWorld, faultedPaths, 'CHECKPOINT_RESTART');

// Fleet spare cover days (exact live SQL main.ts formula)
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
const installedByPool = new Map<string, number>();
const slotSku = new Map<string, string>();
for (const s of world.slots) {
  slotSku.set(s.slotPath, s.requiredSku);
  installedBySku.set(s.requiredSku, (installedBySku.get(s.requiredSku) ?? 0) + 1);
  const pk = `${s.homeCageId}|${s.requiredSku}`;
  installedByPool.set(pk, (installedByPool.get(pk) ?? 0) + 1);
}
const cutoff90d = Math.max(0, world.nowMs - 90 * 86_400_000);
const fail90BySku = new Map<string, number>();
for (const fe of world.faultEvents) {
  if ((fe.axis === 'CARD_HW' || fe.axis === 'SLOT_HW') && fe.observedAtMs >= cutoff90d) {
    const sku = slotSku.get(fe.slotPath);
    if (sku) fail90BySku.set(sku, (fail90BySku.get(sku) ?? 0) + 1);
  }
}

const spareCover = world.skuProfiles.map((sp) => {
  const onHand = onHandBySku.get(sp.skuClass) ?? 0;
  const installed = installedBySku.get(sp.skuClass) ?? 0;
  const fail90 = fail90BySku.get(sp.skuClass) ?? 0;
  const lambdaHat = (sp.lambdaPriorFail + fail90) / Math.max(1, sp.lambdaPriorGpuDays + installed * 90);
  const dailyDemand = lambdaHat * installed;
  const coverDays = dailyDemand > 0 ? Math.round((onHand / dailyDemand) * 10) / 10 : null;
  return { sku: sp.skuClass, onHand, installed, fail90, coverDays };
});

// Core MCF Solve (HARD_STALL)
const solverInput = buildSolverInputFromSeedWorld(world, 'HARD_STALL');
const tSolve0 = performance.now();
const plan = solveWavePlan(solverInput);
const solveMs = performance.now() - tSolve0;

// X5 Pareto Frontier
const tPar0 = performance.now();
const pareto = computeCertifiedParetoFrontier(solverInput);
const paretoMs = performance.now() - tPar0;

// X5 Procurement Advice (exact recomputed Gamma-Poisson scarcity for onHand + 1)
const skuMap = new Map(world.skuProfiles.map((s) => [s.skuClass, s]));
const procurement = extractProcurementAdvice(solverInput, undefined, {
  recomputePoolScarcity: (cageId, sku, newOnHand) => {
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
  },
}).filter((p) => p.marginalSavingsCents > 0);

// X5 30-day Counterfactual Oracle
const faultSkuMap = new Map(solverInput.faults.map((f) => [f.slotPath, f.requiredSku]));
const optDraw = new Map<string, number>();
const grdDraw = new Map<string, number>();
for (const a of plan.assignments) {
  if (a.kind === 'SPARE' && a.sourceCage) {
    const pk = `${a.sourceCage}|${faultSkuMap.get(a.slotPath) ?? ''}`;
    optDraw.set(pk, (optDraw.get(pk) ?? 0) + 1);
  }
}
for (const a of plan.greedy.assignments) {
  if (a.kind === 'SPARE' && a.sourceCage) {
    const pk = `${a.sourceCage}|${faultSkuMap.get(a.slotPath) ?? ''}`;
    grdDraw.set(pk, (grdDraw.get(pk) ?? 0) + 1);
  }
}

const onHandByPool = new Map<string, number>();
for (const u of solverInput.units) {
  if (u.lotQuarantined || u.ntfCount >= 2) continue;
  const pk = `${u.cageId}|${u.sku}`;
  onHandByPool.set(pk, (onHandByPool.get(pk) ?? 0) + 1);
}

const centralOpt = new Map<string, number>();
const centralGrd = new Map<string, number>();
for (const sp of world.skuProfiles) {
  const pk = `SPC-Z|${sp.skuClass}`;
  const base = onHandByPool.get(pk) ?? 0;
  centralOpt.set(sp.skuClass, Math.max(0, base - (optDraw.get(pk) ?? 0)));
  centralGrd.set(sp.skuClass, Math.max(0, base - (grdDraw.get(pk) ?? 0)));
}

const avgRateByPool = new Map<string, number>();
for (const [pk] of installedByPool) {
  const [cageId, sku] = pk.split('|') as [string, string];
  const sampleSlot = world.slots.find((s) => s.homeCageId === cageId && s.requiredSku === sku);
  avgRateByPool.set(
    pk,
    sampleSlot ? computeSlotImpact(impactWorld, sampleSlot.slotPath, 'HARD_STALL').rateCentsHr : 50_000,
  );
}

const cfPools: CounterfactualPoolConfig[] = [];
for (const [pk, installedCount] of installedByPool) {
  const [cageId, sku] = pk.split('|') as [string, string];
  const sp = skuMap.get(sku)!;
  const baseOnHand = onHandByPool.get(pk) ?? 0;
  cfPools.push({
    cageId,
    sku,
    installedCount,
    leadTimeDays: sp.leadTimeDays,
    expediteCents: sp.expediteCents,
    expediteEtaMin: sp.expediteEtaMin,
    swapMin: 120,
    avgRateCentsHr: avgRateByPool.get(pk) ?? 50_000,
    laborCents: 18_000,
    centralEtaExtraMin: 35,
    trailingFailures90d: fail90BySku.get(sku) ?? 0,
    trailingGpuDays90d: Math.max(1, (installedBySku.get(sku) ?? 0) * 90),
    postOptimalOnHand: Math.max(0, baseOnHand - (optDraw.get(pk) ?? 0)),
    postGreedyOnHand: Math.max(0, baseOnHand - (grdDraw.get(pk) ?? 0)),
    lambdaPriorFail: sp.lambdaPriorFail,
    lambdaPriorGpuDays: sp.lambdaPriorGpuDays,
  });
}

const cf = simulateCounterfactual30d({
  planDigest: plan.planDigest,
  optimalImmediateCashCents: cost60ToDisplayCents(plan.optimalCash60),
  greedyImmediateCashCents: cost60ToDisplayCents(plan.greedy.greedyCash60),
  pools: cfPools,
  centralSparesBySkuOptimal: centralOpt,
  centralSparesBySkuGreedy: centralGrd,
  horizonDays: 30,
  trials: 1000,
});

// X2 Thermal Twin
const thermalSeed = generateSeedThermalInputs(
  world.slots.map((s) => ({
    slotPath: s.slotPath,
    rowCode: s.rackPath.split('.')[1]!,
    coolingClass: s.coolingClass,
  })),
  DEFAULT_DEMO_SEED,
);

// Build synthetic 12-tick excited RLS trajectories for the 3 seeded fouling targets
const foulingReports = thermalSeed.foulingSlotPaths.map((slotPath) => {
  const sim = thermalSeed.simInputs.find((x) => x.slotPath === slotPath)!;
  const prof = THERMAL_PROFILES[sim.coolingClass];
  const samples: ThermalTelemetrySample[] = [];
  let temp = sim.supplyTempC + 400 * sim.rthKW!;
  for (let i = 0; i < 12; i++) {
    const power = 450 + ((i % 4) * 200);
    const tSs = sim.supplyTempC + power * sim.rthKW!;
    const dt = 60;
    const tau = sim.rthKW! * prof.thermalCapJK;
    temp = tSs + (temp - tSs) * Math.exp(-dt / tau);
    samples.push({
      timestampMs: world.nowMs - (12 - i) * 60_000,
      gpuTempC: temp,
      powerWatts: power,
      supplyTempC: sim.supplyTempC,
    });
  }
  return analyzeGpuThermalSeries({ slotPath, coolingClass: sim.coolingClass, samples });
});

const tCdu0 = performance.now();
const cduSim = simulateCduFailure({
  scenarioLabel: 'CDU-4 Pump Degradation (15% Residual Flow)',
  targetRows: ['C4'],
  residualFlowFraction: 0.15,
  horizonSec: 600,
  slots: thermalSeed.simInputs,
  impactWorld,
  spareCapMode: 'HARD_STALL',
});
const cduSimMs = performance.now() - tCdu0;

// X6 Pre-Positioning Wave (wired with X2 thermal fouling hazard multipliers)
const cageMults = new Map<string, number>();
for (const r of foulingReports) {
  const slot = world.slots.find((s) => s.slotPath === r.slotPath);
  if (slot) {
    cageMults.set(slot.homeCageId, Math.max(cageMults.get(slot.homeCageId) ?? 1, r.hazardMultiplier));
  }
}

const prepos = solvePrepositionWave({
  units: world.serialUnits
    .filter((u) => u.state === 'SPARE_AVAIL' && u.locationRef.startsWith('cage:'))
    .map((u) => ({
      serial: u.serial,
      sku: u.skuClass,
      cageId: u.locationRef.slice(5),
      lotQuarantined: quarantinedLots.has(`${u.skuClass}|${u.lotId}`),
      ntfCount: u.ntfCount,
      pendingIntent: null,
      reserved: false,
    })),
  demandPools: [...installedByPool.entries()].map(([pk, installedCount]) => {
    const [cageId, sku] = pk.split('|') as [string, string];
    const sp = skuMap.get(sku)!;
    const lambdaHat =
      (sp.lambdaPriorFail + (fail90BySku.get(sku) ?? 0)) /
      Math.max(1, sp.lambdaPriorGpuDays + (installedBySku.get(sku) ?? 0) * 90);
    const mult = cageMults.get(cageId) ?? 1;
    const mu = lambdaHat * installedCount * sp.leadTimeDays * mult;
    return {
      cageId,
      sku,
      expectedDemandMu: mu,
      shortageCents: sp.expediteCents,
      maxSlots: Math.min(32, Math.max(4, Math.ceil(mu + 3 * Math.sqrt(Math.max(0.25, mu))) + 2)),
    };
  }),
  transferCosts: [],
  defaultTransferCents: 18_000,
});
const preposVerify = verifyPrepositionCertificate(prepos.certificate);

const badLot = world.lotHealths.find((l) => l.lotId === HERO_BAD_LOT_ID)!;

const report = {
  seed: DEFAULT_DEMO_SEED,
  worldDigest: world.worldDigest,
  counts: {
    slots: world.slots.length,
    serials: world.serialUnits.length,
    openFaults: faultedPaths.length,
    availSpares: world.serialUnits.filter((u) => u.state === 'SPARE_AVAIL').length,
  },
  impact: {
    hardStall: hardImpact.displayHeadline,
    checkpointRestart: ckptImpact.displayHeadline,
  },
  spareCover,
  heroBadLot: {
    lotId: badLot.lotId,
    kFail: badLot.kFail,
    nEff: badLot.nEff,
    pLoPpm: badLot.pLoPpm,
    pHiPpm: badLot.pHiPpm,
    status: badLot.status,
  },
  wavePlan: {
    solveMs: Number(solveMs.toFixed(2)),
    optimalObj60: plan.optimalObj60,
    greedyObj60: plan.greedy.greedyObj60,
    savingsObj60: plan.greedy.greedyObj60 - plan.optimalObj60,
    savingsObjDisplay: formatCents(cost60ToDisplayCents(plan.greedy.greedyObj60 - plan.optimalObj60)),
    savingsPct: Number((((plan.greedy.greedyObj60 - plan.optimalObj60) / plan.greedy.greedyObj60) * 100).toFixed(2)),
    optimalCash60: plan.optimalCash60,
    greedyCash60: plan.greedy.greedyCash60,
    savingsCashDisplay: formatCents(cost60ToDisplayCents(plan.greedy.greedyCash60 - plan.optimalCash60)),
    expediteCount: plan.expediteCount,
    arcsChecked: plan.verification.residualArcsChecked,
    maxViolation: plan.verification.maxViolation,
    certSha8: plan.verification.certSha256.slice(0, 8),
    planDigest8: plan.planDigest.slice(0, 8),
  },
  pareto: {
    ms: Number(paretoMs.toFixed(2)),
    pointCount: pareto.points.length,
    segmentCount: pareto.segments.length,
    allCertificatesVerified: pareto.allCertificatesVerified,
    points: pareto.points.map((p) => ({
      alpha: p.alpha,
      beta: p.beta,
      cashDisplay: formatCents(cost60ToDisplayCents(p.cash60)),
      scarDisplay: formatCents(cost60ToDisplayCents(p.scar60)),
      verified: p.verification.verified,
    })),
  },
  procurementTop3: procurement.slice(0, 3).map((p) => ({
    cageId: p.cageId,
    sku: p.sku,
    onHand: p.currentOnHand,
    drawn: p.unitsDrawnInWave,
    marginalSavingsDisplay: formatCents(p.marginalSavingsCents),
    lpDualShadowDisplay: formatCents(p.lpDualShadowCents),
    recommendation: p.recommendation,
  })),
  counterfactual30d: {
    isEstimate: cf.isEstimate,
    trials: cf.trials,
    immediateCashDeltaDisplay: formatCents(cf.immediateCashDeltaCents),
    netExpectedSavingsDisplay: formatCents(cf.netExpectedSavingsCents),
    ci95: [formatCents(cf.netSavingsCi95LoCents), formatCents(cf.netSavingsCi95HiCents)],
    probOptimalBeatsGreedy: Number(cf.probOptimalBeatsGreedy.toFixed(3)),
    optStockoutProb: Number(cf.stockoutProbOptimal.toFixed(3)),
    greedyStockoutProb: Number(cf.stockoutProbGreedy.toFixed(3)),
    plainHeadline: cf.plainHeadline,
  },
  thermalTwin: {
    foulingAlarmCount: foulingReports.filter((r) => r.status === 'FOULING_ALARM').length,
    foulingSlots: foulingReports.map((r) => ({
      slotPath: r.slotPath,
      status: r.status,
      driftPct: r.driftPct !== null ? Number(r.driftPct.toFixed(1)) : null,
      zScore: r.zScore !== null ? Number(r.zScore.toFixed(2)) : null,
      hazardMultiplier: Number(r.hazardMultiplier.toFixed(2)),
      advisoryOnly: r.advisoryOnly,
    })),
    cduSimMs: Number(cduSimMs.toFixed(2)),
    affectedSlotsCount: cduSim.affectedSlotsCount,
    throttlingSlotsCount: cduSim.throttlingSlotsCount,
    earliestThrottleSec: cduSim.earliestThrottleSec !== null ? Number(cduSim.earliestThrottleSec.toFixed(1)) : null,
    medianThrottleSec: cduSim.medianThrottleSec !== null ? Number(cduSim.medianThrottleSec.toFixed(1)) : null,
    atRiskRateDisplay: cduSim.capacityAtRiskHeadline,
  },
  preposition: {
    transferCount: prepos.transfers.length,
    totalMovedUnits: prepos.transfers.reduce((acc, t) => acc + t.count, 0),
    transfers: prepos.transfers.map((t) => ({
      from: t.fromCageId,
      to: t.toCageId,
      sku: t.sku,
      count: t.count,
    })),
    statusQuoDisplay: formatCents(cost60ToDisplayCents(prepos.statusQuoObj60)),
    optimalDisplay: formatCents(cost60ToDisplayCents(prepos.optimalObj60)),
    netExpectedSavingsDisplay: formatCents(prepos.netExpectedSavingsCents),
    totalTransferCostDisplay: formatCents(prepos.totalTransferCostCents),
    verified: preposVerify.verified,
    maxViolation: preposVerify.maxViolation,
  },
};

console.log(JSON.stringify(report, null, 2));
