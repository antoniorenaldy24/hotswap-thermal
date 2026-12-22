/**
 * Engine 7 — Physics-Based Thermal Twin, Online RLS Thermal-Resistance (`R_th`) Fouling Detector,
 * and Closed-Form CDU Pump Failure Simulator (`X2`, `02_GRAND_PRIZE_ELEVATION_BLUEPRINT_95PLUS.md`).
 *
 * Pure deterministic core (`INV-05`, zero I/O, zero `Date.now()`):
 * - First-order GPU thermal mass ODE: `C · dT/dt = P − (T − T_supply) / R_th`
 * - Coolant distribution loop energy balance: `ΔT_loop = ΣP / (ṁ · c_p)`
 * - Scalar Recursive Least Squares (RLS) tracks `R_th` drift (K/W) per GPU to catch cold-plate fouling,
 *   TIM degradation, or micro-channel blockage BEFORE throttling and XID storms.
 * - Strict invariants:
 *   - `I-TWIN-1`: Advisory ONLY — never mutates hardware `slot_state` or recommends automatic swap.
 *   - `I-TWIN-2`: Skips RLS update and reports `UNKNOWN` (never `"cool"`) when telemetry is missing or
 *     power excitation is flat (`std(P) < 15 W` or `mean(P) < 40 W`).
 * - Closed-form `"What if CDU-3 fails?"` analytical simulator computes exact `timeToThrottleSec` for
 *   all 2,048 GPUs in < 5 ms and joins against `impactModel` job domains for `$/hr` at risk.
 */
import type { CoolingClass, SpareCapMode } from '../contracts/enums';
import { computeFleetImpact, type ImpactWorld } from './impactModel';
import { compareAscii } from './ports';
import { createXoshiro128StarStar } from './prng';

/** Specific heat capacity of 25% propylene-glycol / deionized water loop coolant (J / (kg · K)). */
export const COOLANT_SPECIFIC_HEAT_J_KG_K = 3_950;

export interface ThermalPhysicsProfile {
  coolingClass: CoolingClass;
  /** Nominal clean thermal resistance `R_th,0` (K/W). */
  nominalRthKW: number;
  /** Lumped GPU + cold-plate/heatsink thermal capacitance `C` (J/K). */
  thermalCapJK: number;
  /** Nominal supply coolant / intake air temperature (°C). */
  nominalSupplyTempC: number;
  /** Thermal throttle threshold (°C). */
  throttleTempC: number;
  /** Design TDP power (W). */
  tdpWatts: number;
}

export const THERMAL_PROFILES: Readonly<Record<CoolingClass, ThermalPhysicsProfile>> = {
  LIQUID_CDU: {
    coolingClass: 'LIQUID_CDU',
    nominalRthKW: 0.032,
    thermalCapJK: 420,
    nominalSupplyTempC: 32,
    throttleTempC: 83,
    tdpWatts: 1200,
  },
  AIR: {
    coolingClass: 'AIR',
    nominalRthKW: 0.068,
    thermalCapJK: 520,
    nominalSupplyTempC: 27,
    throttleTempC: 85,
    tdpWatts: 700,
  },
};

export interface ThermalTelemetrySample {
  timestampMs: number;
  gpuTempC: number;
  powerWatts: number;
  supplyTempC: number;
  memTempC?: number;
  coolantFlowLpm?: number;
}

export type ThermalHealthStatus = 'UNKNOWN' | 'HEALTHY' | 'DRIFT_WARN' | 'FOULING_ALARM';

export interface ThermalRlsEstimate {
  slotPath: string;
  coolingClass: CoolingClass;
  status: ThermalHealthStatus;
  /** Strictly advisory — `I-TWIN-1` guarantees thermal twin never mutates hardware `slot_state`. */
  advisoryOnly: true;
  identifiable: boolean;
  reason: string;
  sampleCount: number;
  nominalRthKW: number;
  estimatedRthKW: number | null;
  rthStdErrKW: number | null;
  driftPct: number | null;
  zScore: number | null;
  latestTempC: number | null;
  latestPowerW: number | null;
  latestSupplyTempC: number | null;
  /** Predicted steady-state junction temperature at full TDP using estimated `R_th`. */
  predictedTdpTempC: number | null;
  headroomAtTdpC: number | null;
  /** Normalized anomaly score in `[0, 1]` for the `THERMAL (H)` Rack Wall lens (0 = quiet grey). */
  anomalyIntensity: number;
  /** Multiplicative hazard weight (`>= 1.0`) feeding X6 Pre-Positioning Solver. */
  hazardMultiplier: number;
}

export interface CoolantLoopBalanceInput {
  cduId: string;
  totalPowerWatts: number;
  /** Volumetric coolant flow rate in liters/minute (assumed density ~1.02 kg/L). */
  flowRateLpm: number;
  supplyTempC: number;
  measuredReturnTempC?: number;
}

export interface CoolantLoopBalanceResult {
  cduId: string;
  massFlowKgPerSec: number;
  expectedDeltaTC: number;
  expectedReturnTempC: number;
  measuredDeltaTC: number | null;
  flowDeficitAlarm: boolean;
  reason: string;
}

/**
 * Evaluates steady-state coolant loop energy balance `ΔT_loop = ΣP / (ṁ · c_p)`.
 * Flags flow deficit when flow drops below safe threshold or measured ΔT exceeds expected by > 3 °C.
 */
export function computeCoolantLoopBalance(input: CoolantLoopBalanceInput): CoolantLoopBalanceResult {
  const densityKgPerL = 1.02;
  const massFlowKgPerSec = Math.max(0, (input.flowRateLpm * densityKgPerL) / 60);
  if (massFlowKgPerSec <= 1e-6) {
    return {
      cduId: input.cduId,
      massFlowKgPerSec: 0,
      expectedDeltaTC: Number.POSITIVE_INFINITY,
      expectedReturnTempC: Number.POSITIVE_INFINITY,
      measuredDeltaTC:
        input.measuredReturnTempC !== undefined ? input.measuredReturnTempC - input.supplyTempC : null,
      flowDeficitAlarm: input.totalPowerWatts > 0,
      reason: 'Zero coolant mass flow detected while loop is powered.',
    };
  }

  const expectedDeltaTC = input.totalPowerWatts / (massFlowKgPerSec * COOLANT_SPECIFIC_HEAT_J_KG_K);
  const expectedReturnTempC = input.supplyTempC + expectedDeltaTC;
  const measuredDeltaTC =
    input.measuredReturnTempC !== undefined ? input.measuredReturnTempC - input.supplyTempC : null;
  const excessiveDelta = expectedDeltaTC > 14;
  const measuredExcess = measuredDeltaTC !== null && measuredDeltaTC - expectedDeltaTC > 3.0;
  const flowDeficitAlarm = excessiveDelta || measuredExcess;

  const reason = measuredExcess
    ? `Measured loop ΔT (${measuredDeltaTC!.toFixed(1)} °C) exceeds expected (${expectedDeltaTC.toFixed(1)} °C): partial loop restriction or sensor drift.`
    : excessiveDelta
      ? `Loop ΔT (${expectedDeltaTC.toFixed(1)} °C) exceeds 14 °C design ceiling at ${input.flowRateLpm.toFixed(1)} L/min.`
      : `Coolant loop nominal (ΔT ${expectedDeltaTC.toFixed(1)} °C at ${input.flowRateLpm.toFixed(1)} L/min).`;

  return {
    cduId: input.cduId,
    massFlowKgPerSec,
    expectedDeltaTC,
    expectedReturnTempC,
    measuredDeltaTC,
    flowDeficitAlarm,
    reason,
  };
}

/**
 * Estimates per-GPU thermal resistance `R_th` (K/W) using Recursive Least Squares (RLS)
 * over the dynamic heat-mass balance `T - T_supply = R_th * (P - C * dT/dt)`.
 *
 * Enforces `I-TWIN-2`: skips estimation and returns `UNKNOWN` when samples are insufficient (<4)
 * or power excitation is too flat (`std(P) < 15 W` or `mean(P) < 40 W`).
 */
export function analyzeGpuThermalSeries(params: {
  slotPath: string;
  coolingClass: CoolingClass;
  samples: readonly ThermalTelemetrySample[];
  profileOverride?: Partial<ThermalPhysicsProfile>;
  forgettingFactor?: number;
}): ThermalRlsEstimate {
  const baseProfile = THERMAL_PROFILES[params.coolingClass];
  const profile: ThermalPhysicsProfile = { ...baseProfile, ...(params.profileOverride ?? {}) };
  const lambda = Math.max(0.85, Math.min(0.999, params.forgettingFactor ?? 0.96));

  const valid = params.samples
    .filter(
      (s) =>
        Number.isFinite(s.timestampMs) &&
        Number.isFinite(s.gpuTempC) &&
        Number.isFinite(s.powerWatts) &&
        Number.isFinite(s.supplyTempC) &&
        s.powerWatts >= 0,
    )
    .slice()
    .sort((a, b) => a.timestampMs - b.timestampMs);

  const latest = valid.length > 0 ? valid[valid.length - 1]! : null;
  if (valid.length < 4) {
    return {
      slotPath: params.slotPath,
      coolingClass: params.coolingClass,
      status: 'UNKNOWN',
      advisoryOnly: true,
      identifiable: false,
      reason: `Insufficient thermal telemetry (${valid.length}/4 samples required); state is unknown, not cool.`,
      sampleCount: valid.length,
      nominalRthKW: profile.nominalRthKW,
      estimatedRthKW: null,
      rthStdErrKW: null,
      driftPct: null,
      zScore: null,
      latestTempC: latest?.gpuTempC ?? null,
      latestPowerW: latest?.powerWatts ?? null,
      latestSupplyTempC: latest?.supplyTempC ?? null,
      predictedTdpTempC: null,
      headroomAtTdpC: null,
      anomalyIntensity: 0,
      hazardMultiplier: 1,
    };
  }

  // Excitation check (I-TWIN-2): verify sufficient power level and variation for RLS identifiability
  let sumP = 0;
  for (const s of valid) sumP += s.powerWatts;
  const meanP = sumP / valid.length;
  let varP = 0;
  for (const s of valid) {
    const dp = s.powerWatts - meanP;
    varP += dp * dp;
  }
  const stdP = Math.sqrt(varP / valid.length);

  if (meanP < 40 || stdP < 15) {
    return {
      slotPath: params.slotPath,
      coolingClass: params.coolingClass,
      status: 'UNKNOWN',
      advisoryOnly: true,
      identifiable: false,
      reason:
        meanP < 40
          ? `GPU near idle (mean ${meanP.toFixed(1)} W < 40 W); thermal resistance unidentifiable.`
          : `Power profile nearly constant (std ${stdP.toFixed(1)} W < 15 W); skipping RLS update.`,
      sampleCount: valid.length,
      nominalRthKW: profile.nominalRthKW,
      estimatedRthKW: null,
      rthStdErrKW: null,
      driftPct: null,
      zScore: null,
      latestTempC: latest?.gpuTempC ?? null,
      latestPowerW: latest?.powerWatts ?? null,
      latestSupplyTempC: latest?.supplyTempC ?? null,
      predictedTdpTempC: null,
      headroomAtTdpC: null,
      anomalyIntensity: 0,
      hazardMultiplier: 1,
    };
  }

  // Scalar RLS on `y_k = T_k - T_supply,k = R_th * phi_k`, where `phi_k = P_k - C * (dT/dt)`
  let theta = profile.nominalRthKW;
  let cov = 1e-4; // initial prior variance on R_th (K/W)^2
  let residualSqEma = 0.25; // (°C)^2 innovation variance estimate
  let effectiveObs = 0;

  for (let i = 1; i < valid.length; i++) {
    const prev = valid[i - 1]!;
    const cur = valid[i]!;
    const dtSec = (cur.timestampMs - prev.timestampMs) / 1000;
    if (dtSec <= 0) continue;

    // Only include dynamic dT/dt correction when samples are reasonably spaced (<= 180 s)
    const dTdt = dtSec <= 180 ? (cur.gpuTempC - prev.gpuTempC) / dtSec : 0;
    const phi = cur.powerWatts - profile.thermalCapJK * dTdt;
    if (phi < 30) continue; // skip transient cool-down inversions where regressor crosses zero

    const y = cur.gpuTempC - cur.supplyTempC;
    if (y <= 0) continue;

    const denom = lambda + cov * phi * phi;
    const gain = (cov * phi) / denom;
    const innov = y - theta * phi;
    theta = Math.max(0.005, theta + gain * innov);
    cov = Math.max(1e-10, (cov - gain * phi * cov) / lambda);
    residualSqEma = 0.85 * residualSqEma + 0.15 * innov * innov;
    effectiveObs++;
  }

  if (effectiveObs < 3) {
    return {
      slotPath: params.slotPath,
      coolingClass: params.coolingClass,
      status: 'UNKNOWN',
      advisoryOnly: true,
      identifiable: false,
      reason: 'Too few valid positive heat-flux intervals for RLS convergence.',
      sampleCount: valid.length,
      nominalRthKW: profile.nominalRthKW,
      estimatedRthKW: null,
      rthStdErrKW: null,
      driftPct: null,
      zScore: null,
      latestTempC: latest?.gpuTempC ?? null,
      latestPowerW: latest?.powerWatts ?? null,
      latestSupplyTempC: latest?.supplyTempC ?? null,
      predictedTdpTempC: null,
      headroomAtTdpC: null,
      anomalyIntensity: 0,
      hazardMultiplier: 1,
    };
  }

  // Posterior standard error combining RLS covariance and observed temperature innovation floor (0.4 °C)
  const noiseVar = Math.max(0.16, residualSqEma);
  const rthStdErrKW = Math.max(0.0008, Math.sqrt(cov * noiseVar));
  const driftPct = ((theta - profile.nominalRthKW) / profile.nominalRthKW) * 100;
  const zScore = (theta - profile.nominalRthKW) / rthStdErrKW;

  const supplyNow = latest?.supplyTempC ?? profile.nominalSupplyTempC;
  const predictedTdpTempC = supplyNow + profile.tdpWatts * theta;
  const headroomAtTdpC = profile.throttleTempC - predictedTdpTempC;

  let status: ThermalHealthStatus = 'HEALTHY';
  let reason = `Thermal resistance nominal (${theta.toFixed(4)} vs ${profile.nominalRthKW.toFixed(4)} K/W; +${driftPct.toFixed(1)}%).`;
  let anomalyIntensity = 0;
  let hazardMultiplier = 1;

  if (driftPct >= 18 && zScore >= 3.0) {
    status = 'FOULING_ALARM';
    reason = `Advisory: R_th rose +${driftPct.toFixed(1)}% (${theta.toFixed(4)} vs ${profile.nominalRthKW.toFixed(4)} K/W, z=${zScore.toFixed(1)}) — cold-plate fouling or TIM degradation signature before throttling.`;
    anomalyIntensity = Math.min(1, 0.65 + (driftPct - 18) / 40);
    hazardMultiplier = Math.min(4.0, 1.8 + (driftPct - 18) / 25);
  } else if (driftPct >= 10 && zScore >= 2.0) {
    status = 'DRIFT_WARN';
    reason = `Advisory: R_th drifted +${driftPct.toFixed(1)}% (${theta.toFixed(4)} K/W, z=${zScore.toFixed(1)}) — schedule preventive thermal inspection.`;
    anomalyIntensity = Math.min(0.6, 0.25 + (driftPct - 10) / 25);
    hazardMultiplier = Math.min(1.8, 1.2 + (driftPct - 10) / 30);
  }

  return {
    slotPath: params.slotPath,
    coolingClass: params.coolingClass,
    status,
    advisoryOnly: true,
    identifiable: true,
    reason,
    sampleCount: valid.length,
    nominalRthKW: profile.nominalRthKW,
    estimatedRthKW: theta,
    rthStdErrKW,
    driftPct,
    zScore,
    latestTempC: latest?.gpuTempC ?? null,
    latestPowerW: latest?.powerWatts ?? null,
    latestSupplyTempC: latest?.supplyTempC ?? null,
    predictedTdpTempC,
    headroomAtTdpC,
    anomalyIntensity,
    hazardMultiplier,
  };
}

// ============================================================================
// Closed-Form CDU Pump Failure What-If Simulator (< 20 ms for 2,048 GPUs)
// ============================================================================

export interface CduSimSlotInput {
  slotPath: string;
  rowCode: string;
  coolingClass: CoolingClass;
  currentTempC: number;
  powerWatts: number;
  supplyTempC: number;
  /** Optional RLS-estimated `R_th`; defaults to clean nominal profile if absent. */
  rthKW?: number;
}

export interface CduSimSlotOutcome {
  slotPath: string;
  initialTempC: number;
  steadyStateTempC: number;
  timeToThrottleSec: number | null; // null if steadyState < throttleTempC (never throttles)
  willThrottleWithinHorizon: boolean;
  tempAtHorizonC: number;
}

export interface CduFailureSimulationResult {
  scenarioLabel: string;
  targetRows: string[];
  residualFlowFraction: number;
  horizonSec: number;
  totalSlotsEvaluated: number;
  affectedSlotsCount: number;
  throttlingSlotsCount: number;
  earliestThrottleSec: number | null;
  medianThrottleSec: number | null;
  /** Real-time $/hr compute capacity at risk across all impacted job domains (`impactModel`). */
  capacityAtRiskRateCentsHr: number;
  capacityAtRiskHeadline: string;
  /** Top 16 earliest-throttling GPUs for immediate triage UI & MCP output. */
  earliestThrottlingSlots: CduSimSlotOutcome[];
  /** Per-slot time-to-throttle map (seconds, or null) for Rack Wall `THERMAL (H)` heatmap overlay. */
  outcomesBySlot: ReadonlyMap<string, CduSimSlotOutcome>;
}

/**
 * Closed-form analytical `"What if CDU-3 pump fails?"` simulator:
 * `T(t) = T_ss + (T0 - T_ss) * exp(-t / (R_eff * C))`, where `R_eff = R_th / residualFlowFraction`.
 * Evaluates all 2,048 GPUs in O(N) (< 5 ms) and joins with `impactModel` for $/hr at risk.
 */
export function simulateCduFailure(params: {
  scenarioLabel?: string;
  targetRows: readonly string[];
  /** Fraction of nominal cooling capacity remaining after pump/loop fault, e.g. `0.15` (15% backup flow). */
  residualFlowFraction: number;
  /** Horizon in seconds (default 600 s = 10 min). */
  horizonSec?: number;
  slots: readonly CduSimSlotInput[];
  impactWorld?: ImpactWorld;
  spareCapMode?: SpareCapMode;
}): CduFailureSimulationResult {
  const flowFrac = Math.max(0.05, Math.min(1.0, params.residualFlowFraction));
  const horizonSec = Math.max(30, Math.min(7200, params.horizonSec ?? 600));
  const targetRowSet = new Set(params.targetRows.map((r) => r.toUpperCase()));

  const outcomesBySlot = new Map<string, CduSimSlotOutcome>();
  const throttlingList: CduSimSlotOutcome[] = [];
  let affectedSlotsCount = 0;

  for (let i = 0; i < params.slots.length; i++) {
    const s = params.slots[i]!;
    if (!targetRowSet.has(s.rowCode.toUpperCase())) continue;
    affectedSlotsCount++;

    const prof = THERMAL_PROFILES[s.coolingClass];
    const rBase = s.rthKW ?? prof.nominalRthKW;
    const rEff = rBase / flowFrac;
    const tau = rEff * prof.thermalCapJK; // thermal time constant (seconds)
    const tSs = s.supplyTempC + s.powerWatts * rEff;
    const t0 = s.currentTempC;
    const tThrottle = prof.throttleTempC;

    const tempAtHorizonC = tSs + (t0 - tSs) * Math.exp(-horizonSec / tau);

    let timeToThrottleSec: number | null = null;
    if (t0 >= tThrottle) {
      timeToThrottleSec = 0;
    } else if (tSs > tThrottle) {
      // Exact closed-form inversion of T(t) = tThrottle
      const ratio = (tSs - tThrottle) / (tSs - t0);
      timeToThrottleSec = ratio > 0 && ratio < 1 ? -tau * Math.log(ratio) : 0;
    }

    const willThrottleWithinHorizon = timeToThrottleSec !== null && timeToThrottleSec <= horizonSec;
    const out: CduSimSlotOutcome = {
      slotPath: s.slotPath,
      initialTempC: t0,
      steadyStateTempC: tSs,
      timeToThrottleSec,
      willThrottleWithinHorizon,
      tempAtHorizonC,
    };
    outcomesBySlot.set(s.slotPath, out);
    if (willThrottleWithinHorizon) {
      throttlingList.push(out);
    }
  }

  throttlingList.sort(
    (a, b) =>
      (a.timeToThrottleSec ?? Number.POSITIVE_INFINITY) - (b.timeToThrottleSec ?? Number.POSITIVE_INFINITY) ||
      compareAscii(a.slotPath, b.slotPath),
  );

  const earliestThrottleSec = throttlingList.length > 0 ? throttlingList[0]!.timeToThrottleSec : null;
  const medianThrottleSec =
    throttlingList.length > 0
      ? throttlingList[Math.floor(throttlingList.length / 2)]!.timeToThrottleSec
      : null;

  let capacityAtRiskRateCentsHr = 0;
  let capacityAtRiskHeadline = '$0.00/hr at risk';
  if (params.impactWorld && throttlingList.length > 0) {
    const imp = computeFleetImpact(
      params.impactWorld,
      throttlingList.map((o) => o.slotPath),
      params.spareCapMode ?? 'HARD_STALL',
    );
    capacityAtRiskRateCentsHr = imp.totalRateCentsHr;
    capacityAtRiskHeadline = imp.displayHeadline;
  }

  return {
    scenarioLabel:
      params.scenarioLabel ??
      `CDU Pump Fault on ${params.targetRows.join(', ')} (${Math.round(flowFrac * 100)}% residual flow)`,
    targetRows: [...params.targetRows],
    residualFlowFraction: flowFrac,
    horizonSec,
    totalSlotsEvaluated: params.slots.length,
    affectedSlotsCount,
    throttlingSlotsCount: throttlingList.length,
    earliestThrottleSec,
    medianThrottleSec,
    capacityAtRiskRateCentsHr,
    capacityAtRiskHeadline,
    earliestThrottlingSlots: throttlingList.slice(0, 16),
    outcomesBySlot,
  };
}

/**
 * Generates deterministic synthetic telemetry samples for a seeded hall (with 3 seeded cold-plate
 * fouling anomalies in liquid-cooled row `C4` for immediate Thermal Twin demonstration).
 */
export function generateSeedThermalInputs(
  slots: readonly { slotPath: string; rowCode: string; coolingClass: CoolingClass }[],
  seed = 20261222,
): {
  simInputs: CduSimSlotInput[];
  foulingSlotPaths: string[];
} {
  const prng = createXoshiro128StarStar((seed ^ 0x54484552) >>> 0);
  const foulingTargets = new Set(['H1.C4.R25.N01.G01', 'H1.C4.R27.N03.G04', 'H1.C4.R30.N02.G06']);
  const simInputs: CduSimSlotInput[] = [];
  const foulingSlotPaths: string[] = [];

  for (const s of slots) {
    const prof = THERMAL_PROFILES[s.coolingClass];
    const isFouled = foulingTargets.has(s.slotPath);
    if (isFouled) foulingSlotPaths.push(s.slotPath);

    // Deterministic jitter in [-0.02, +0.02] for healthy, +0.26..+0.34 for fouled cold-plates
    const u = (prng.nextU32() / 4_294_967_296) * 2 - 1;
    const rthKW = isFouled
      ? prof.nominalRthKW * (1.28 + 0.05 * Math.abs(u))
      : prof.nominalRthKW * (1 + 0.02 * u);
    const loadFrac = 0.72 + 0.14 * ((prng.nextU32() / 4_294_967_296));
    const powerWatts = Math.round(prof.tdpWatts * loadFrac);
    const supplyTempC = prof.nominalSupplyTempC + 0.5 * u;
    const currentTempC = Math.round((supplyTempC + powerWatts * rthKW) * 10) / 10;

    simInputs.push({
      slotPath: s.slotPath,
      rowCode: s.rowCode,
      coolingClass: s.coolingClass,
      currentTempC,
      powerWatts,
      supplyTempC,
      rthKW,
    });
  }

  return { simInputs, foulingSlotPaths };
}
