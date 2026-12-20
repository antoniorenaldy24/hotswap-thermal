/**
 * Engine 4 — Convex Per-Unit Scarcity Shadow Prices (`03_CORE_ENGINES.md` §4.4.2, D6).
 *
 * This is the ONLY module in Engine 4 that uses floating-point arithmetic.
 * All outputs are quantized once here into nondecreasing integer cents (`piCents`)
 * and embedded into `SolverInput` so verifiers (server & browser) never recompute floats.
 */
import type { SolverScarcity } from '../contracts/solver';
import { lnGamma } from './betaQuantile';
import { explainSpareCoverDays, formatCents, type ExplainSpec } from './explain';

export const DEFAULT_LAMBDA_PRIOR_FAIL = 1;
export const DEFAULT_LAMBDA_PRIOR_GPU_DAYS = 4000;

/** Half-up non-negative rounding to integer cents. */
export function roundHalfUp(x: number): number {
  if (!Number.isFinite(x) || x <= 0) return 0;
  return Math.floor(x + 0.5);
}

/**
 * Computes `P(Poisson(mu) >= t)` using the stable forward pmf recurrence (`03` §4.4.2):
 * `p_0 = e^-mu`, `p_{i+1} = p_i * mu / (i + 1)`, `tail = 1 - sum_{i < t} p_i`, clamped to `[0, 1]`.
 * Falls back to log-space pmf evaluation only if `mu > 700` to avoid `exp(-mu)` double underflow.
 */
export function poissonTailAtLeast(mu: number, t: number): number {
  if (!Number.isFinite(mu) || mu < 0) {
    throw new RangeError(`Poisson mean mu must be finite and >= 0, got ${mu}`);
  }
  const threshold = Math.ceil(t);
  if (threshold <= 0) return 1;
  if (mu === 0) return 0;

  if (mu <= 700) {
    let p = Math.exp(-mu);
    let cdf = 0;
    for (let i = 0; i < threshold; i++) {
      cdf += p;
      if (cdf >= 1) return 0;
      p = (p * mu) / (i + 1);
    }
    return Math.max(0, Math.min(1, 1 - cdf));
  }

  // Log-space fallback for extreme mu > 700
  const lnMu = Math.log(mu);
  let cdf = 0;
  for (let i = 0; i < threshold; i++) {
    const lp = -mu + i * lnMu - lnGamma(i + 1);
    if (lp > -745) {
      cdf += Math.exp(lp);
      if (cdf >= 1) return 0;
    }
  }
  return Math.max(0, Math.min(1, 1 - cdf));
}

export interface ScarcityPoolInput {
  cageId: string;
  sku: string;
  /** Currently available eligible spare units `m` in `(cageId, sku)`. */
  onHand: number;
  /** Upper bound on units drawn in this wave (typically `F`, defaults to `onHand`). */
  maxUnits?: number;
  /** Installed slots of `sku` whose `home_cage_id = cageId`. */
  installedCount: number;
  /** Replenishment lead time in days `L_k`. */
  leadTimeDays: number;
  /** Expedite RMA cost in cents `expediteCents_k`. */
  expediteCents: number;
  /** Trailing 90-day fleet failures `f_k`. */
  trailingFailures90d: number;
  /** Trailing 90-day fleet GPU-days `gpuDays_k`. */
  trailingGpuDays90d: number;
  lambdaPriorFail?: number;
  lambdaPriorGpuDays?: number;
}

export interface ScarcityCurveResult extends SolverScarcity {
  lambdaHat: number;
  mu: number;
  tailProbs: number[];
  explain: ExplainSpec;
}

/**
 * Computes convex per-unit scarcity shadow prices `pi_1 .. pi_{min(m, F)}` (`03_CORE_ENGINES.md` §4.4.2):
 * - `lambdaHat = (a0 + f_k) / (b0 + gpuDays_k)`
 * - `mu = lambdaHat * N_{c,k} * L_k`
 * - `pi_j = round_half_up(expediteCents * P(Poisson(mu) >= m - j + 1))`
 */
export function computeScarcityCurve(input: ScarcityPoolInput): ScarcityCurveResult {
  const a0 = input.lambdaPriorFail ?? DEFAULT_LAMBDA_PRIOR_FAIL;
  const b0 = input.lambdaPriorGpuDays ?? DEFAULT_LAMBDA_PRIOR_GPU_DAYS;

  if (!Number.isInteger(input.onHand) || input.onHand < 0) {
    throw new RangeError(`onHand must be a non-negative integer, got ${input.onHand}`);
  }
  const denom = b0 + input.trailingGpuDays90d;
  if (denom <= 0) {
    throw new RangeError(`Gamma-Poisson denominator must be > 0, got ${denom}`);
  }

  const lambdaHat = (a0 + input.trailingFailures90d) / denom;
  const mu = lambdaHat * Math.max(0, input.installedCount) * Math.max(0, input.leadTimeDays);
  const count = Math.min(input.onHand, input.maxUnits ?? input.onHand);

  const piCents = new Array<number>(count);
  const tailProbs = new Array<number>(count);

  let prevPi = 0;
  for (let j = 1; j <= count; j++) {
    const t = input.onHand - j + 1;
    const tail = poissonTailAtLeast(mu, t);
    const rawPi = roundHalfUp(input.expediteCents * tail);
    // Monotonicity guard guarantees convex cost curve even under edge float rounding
    const pi = rawPi < prevPi ? prevPi : rawPi;
    piCents[j - 1] = pi;
    tailProbs[j - 1] = tail;
    prevPi = pi;
  }

  const coverExplain = explainSpareCoverDays({
    cageId: input.cageId,
    skuClass: input.sku,
    onHandUnits: input.onHand,
    installedCount: input.installedCount,
    trailingFailures90d: input.trailingFailures90d,
    trailingGpuDays90d: input.trailingGpuDays90d,
    priorFail: a0,
    priorGpuDays: b0,
    leadTimeDays: input.leadTimeDays,
  });

  const explain: ExplainSpec = {
    ...coverExplain,
    metricId: 'scarcity_shadow_price',
    title: `Convex Scarcity Shadow Prices (${input.cageId} / ${input.sku})`,
    displayValue:
      count > 0
        ? `π₁=${formatCents(piCents[0]!)} → π_${count}=${formatCents(piCents[count - 1]!)}`
        : '0 on-hand units',
    formula:
      'λ̂ = (a0+f)/(b0+gpuDays); μ = λ̂·N_{c,k}·L_k; π_j = round_half_up(expediteCents · P(Poisson(μ) ≥ m − j + 1))',
    intermediates: [
      ...coverExplain.intermediates,
      {
        label: 'Shadow Price Schedule (π₁..π_k)',
        value: piCents.map((c) => formatCents(c)).join(', ') || 'none',
      },
    ],
  };

  return {
    cageId: input.cageId,
    sku: input.sku,
    piCents,
    lambdaHat,
    mu,
    tailProbs,
    explain,
  };
}
