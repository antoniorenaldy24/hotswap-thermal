/**
 * INV-15 Explainability Popover Builders (`00` INV-15, `03` §4.0, `06` T-UX-08).
 * Every displayed metric exposes its exact formula, inputs, intermediates, and assumptions
 * generated from the same deterministic core calculations.
 */
import type { SpareCapMode } from '../contracts/enums';

export interface ExplainEntry {
  label: string;
  value: string | number;
  unit?: string;
}

export interface ExplainSpec {
  metricId: string;
  title: string;
  displayValue: string;
  formula: string;
  inputs: ExplainEntry[];
  intermediates: ExplainEntry[];
  assumptions: string[];
}

/** Formats integer cents with commas and 2 decimals (e.g. 240640 -> "$2,406.40", -500 -> "-$5.00"). */
export function formatCents(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(Math.round(cents));
  const dollars = Math.floor(abs / 100);
  const rem = abs % 100;
  const dollarStr = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const remStr = rem < 10 ? `0${rem}` : String(rem);
  return `${neg ? '-' : ''}$${dollarStr}.${remStr}`;
}

export function formatCentsPerHr(centsPerHr: number): string {
  return `${formatCents(centsPerHr)}/hr`;
}

/** Round half-up from cost60 (1/60-cent integer units) to integer cents for display only. */
export function cost60ToDisplayCents(cost60: number): number {
  if (cost60 >= 0) {
    return Math.floor((cost60 + 30) / 60);
  }
  return -Math.floor((-cost60 + 30) / 60);
}

/** Formats ppm (0..1_000_000) as percentage with 1 decimal (e.g. 63328 -> "6.3%"). */
export function formatPpmPercent(ppm: number, decimals = 1): string {
  const pct = ppm / 10_000;
  return `${pct.toFixed(decimals)}%`;
}

export const IMPACT_ASSUMPTION_COPY =
  'Host drained from fault detection until VERIFIED. Synchronous jobs stall in Hard-Stall mode. In Checkpoint-Restart mode, jobs resume on standby nodes after restart plus half a checkpoint interval of lost progress.';

export const GREEDY_BASELINE_LABEL =
  'Greedy baseline = first-come-first-served + nearest compatible spare';

export function explainCapacityOffline(params: {
  mode: SpareCapMode;
  totalRateCentsHr: number;
  ckptPenaltyCents: number;
  drainedNodes: number;
  syncJobCount: number;
  elasticJobCount: number;
  unallocatedDrainedGpus: number;
  idleRateCentsGpuHr: number;
}): ExplainSpec {
  const baseDisplay = formatCentsPerHr(params.totalRateCentsHr);
  const displayValue =
    params.mode === 'CHECKPOINT_RESTART' && params.ckptPenaltyCents > 0
      ? `${baseDisplay} + ${formatCents(params.ckptPenaltyCents)} one-time restart cost`
      : baseDisplay;

  const formula =
    params.mode === 'HARD_STALL'
      ? 'rate = Σ(J_sync.gpu_count · J_sync.rate) + Σ(replicasTouched · J_elastic.replica_gpus · J_elastic.rate) + |unallocated ∩ R| · idleRate'
      : 'rate = Σ_node (|R(node)| · capacityRate(node)); ckptPenalty = Σ(J_sync.gpu_count · J_sync.rate · (restart_min + ckpt_interval_min/2) / 60)';

  return {
    metricId: 'capacity_offline',
    title: 'Capacity Offline Until Healthy',
    displayValue,
    formula,
    inputs: [
      { label: 'Spare Capacity Mode', value: params.mode },
      { label: 'Drained Hosts (FRU deduped)', value: params.drainedNodes, unit: 'nodes' },
      { label: 'Sync Training Domains Touched', value: params.syncJobCount, unit: 'jobs' },
      { label: 'Elastic Inference Domains Touched', value: params.elasticJobCount, unit: 'jobs' },
      { label: 'Unallocated Drained GPUs', value: params.unallocatedDrainedGpus, unit: 'GPUs' },
      { label: 'Idle GPU Rate', value: formatCentsPerHr(params.idleRateCentsGpuHr) },
    ],
    intermediates: [
      { label: 'Hourly Capacity Offline', value: baseDisplay },
      { label: 'One-Time Checkpoint Restart Penalty', value: formatCents(params.ckptPenaltyCents) },
    ],
    assumptions: [IMPACT_ASSUMPTION_COPY],
  };
}

export function explainWaveSavings(params: {
  optimalObj60: number;
  greedyObj60: number;
  optimalCash60: number;
  greedyCash60: number;
  faultCount: number;
  expediteCount: number;
  blockedBayCount: number;
  cageTechCaps: Array<{ cageId: string; techCapSwaps: number }>;
  swapMinByChassis: Array<{ chassisType: string; swapMin: number }>;
  mode: SpareCapMode;
}): ExplainSpec {
  const objSavingsCents = cost60ToDisplayCents(params.greedyObj60 - params.optimalObj60);
  const cashSavingsCents = cost60ToDisplayCents(params.greedyCash60 - params.optimalCash60);
  const objPct =
    params.greedyObj60 > 0
      ? (((params.greedyObj60 - params.optimalObj60) / params.greedyObj60) * 100).toFixed(1)
      : '0.0';

  const inputs: ExplainEntry[] = [
    { label: 'Baseline', value: GREEDY_BASELINE_LABEL },
    { label: 'Mode', value: params.mode },
    { label: 'Eligible Faults', value: params.faultCount },
    { label: 'Blocked Bays (Withheld)', value: params.blockedBayCount },
    { label: 'Expedite RMA Count', value: params.expediteCount },
    ...params.cageTechCaps.map((c) => ({
      label: `tech_cap_swaps (${c.cageId})`,
      value: c.techCapSwaps,
      unit: 'swaps/wave',
    })),
    ...params.swapMinByChassis.map((ch) => ({
      label: `swap_min (${ch.chassisType})`,
      value: ch.swapMin,
      unit: 'min',
    })),
  ];

  const assumptions = [
    'Arc costs use exact 1/60-cent integer units (cost60) verified by the dual certificate (maxViolation = 0).',
    'Objective savings include convex scarcity shadow prices π_j; cash-equivalent savings exclude π_j.',
  ];
  if (params.mode === 'CHECKPOINT_RESTART') {
    assumptions.push(
      'One-time checkpoint restart penalty is independent of spare choice and excluded from MCF arc costs (cannot change argmin), but included in displayed impact totals.',
    );
  }

  return {
    metricId: 'wave_savings',
    title: 'Certified Savings vs Greedy Baseline',
    displayValue: `${formatCents(objSavingsCents)} objective (${objPct}%) · ${formatCents(cashSavingsCents)} cash-equivalent`,
    formula:
      'objectiveSavings60 = greedy_obj60 − optimal_obj60; cashSavings60 = greedy_cash60 − optimal_cash60; arcCost60(f→b) = rate(f)·(eta(b.cage, f.rack) + swap_min(f)) + 60·labor(b.cage) + 60·π_j',
    inputs,
    intermediates: [
      { label: 'Optimal Objective (incl. scarcity)', value: formatCents(cost60ToDisplayCents(params.optimalObj60)) },
      { label: 'Greedy Objective (incl. scarcity)', value: formatCents(cost60ToDisplayCents(params.greedyObj60)) },
      { label: 'Optimal Cash-Equivalent', value: formatCents(cost60ToDisplayCents(params.optimalCash60)) },
      { label: 'Greedy Cash-Equivalent', value: formatCents(cost60ToDisplayCents(params.greedyCash60)) },
    ],
    assumptions,
  };
}

export function explainSpareCoverDays(params: {
  cageId: string;
  skuClass: string;
  onHandUnits: number;
  installedCount: number;
  trailingFailures90d: number;
  trailingGpuDays90d: number;
  priorFail: number;
  priorGpuDays: number;
  leadTimeDays: number;
}): ExplainSpec {
  const lambdaHat = (params.priorFail + params.trailingFailures90d) / (params.priorGpuDays + params.trailingGpuDays90d);
  const dailyDemand = lambdaHat * params.installedCount;
  const coverDays = dailyDemand > 0 ? params.onHandUnits / dailyDemand : Infinity;
  const displayValue = Number.isFinite(coverDays) ? `${coverDays.toFixed(1)} days` : '∞ days (0 installed)';

  return {
    metricId: 'spare_cover_days',
    title: `Spare Cover Days (${params.cageId} / ${params.skuClass})`,
    displayValue,
    formula: 'λ̂ = (a0 + f_90d) / (b0 + gpuDays_90d); dailyDemand = λ̂ · N_installed; coverDays = onHand / dailyDemand',
    inputs: [
      { label: 'Available Spares (onHand)', value: params.onHandUnits, unit: 'units' },
      { label: 'Installed GPUs (Home Cage)', value: params.installedCount, unit: 'GPUs' },
      { label: 'Trailing 90d Failures (f_k)', value: params.trailingFailures90d },
      { label: 'Trailing 90d GPU-Days', value: params.trailingGpuDays90d },
      { label: 'Gamma-Poisson Prior (a0, b0)', value: `(${params.priorFail}, ${params.priorGpuDays})` },
      { label: 'Replenishment Lead Time (L_k)', value: params.leadTimeDays, unit: 'days' },
    ],
    intermediates: [
      { label: 'Posterior Failure Rate (λ̂)', value: `${(lambdaHat * 1000).toFixed(4)} / 1k GPU-days` },
      { label: 'Expected Daily Demand', value: `${dailyDemand.toFixed(4)} units/day` },
      { label: 'Expected Lead-Time Demand (μ)', value: `${(dailyDemand * params.leadTimeDays).toFixed(3)} units` },
    ],
    assumptions: [
      'Uses Gamma-Poisson posterior failure rate over trailing 90-day fleet history with constant lead time L_k.',
    ],
  };
}
