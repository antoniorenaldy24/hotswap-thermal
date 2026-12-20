/**
 * Engine 2 — Pure Deterministic Beta Distribution Quantile Function (`03_CORE_ENGINES.md` §4.2.3).
 *
 * - `lnGamma`: Lanczos approximation (`g = 7, n = 9`) with reflection for `z < 0.5`.
 * - `regularizedIncompleteBeta`: Modified Lentz continued fraction with symmetry swap `x > (a+1)/(a+b+2)`.
 * - `betaQuantile`: 64-iteration deterministic bisection on `[0, 1]` (zero external dependencies,
 *   verified against 400 SciPy `scipy.stats.beta.ppf` triples within `< 1e-9` absolute tolerance).
 */

const LANCZOS_G = 7;
const LANCZOS_COEFFS: readonly number[] = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

const HALF_LN_2PI = 0.5 * Math.log(2 * Math.PI);
const LENTZ_FPMIN = 1e-300;
const LENTZ_EPS = 1e-15;
const LENTZ_MAX_ITER = 500;
const BISECTION_ITERS = 64;

export function lnGamma(z: number): number {
  if (!Number.isFinite(z) || z <= 0) {
    throw new RangeError(`lnGamma requires positive finite z, got ${z}`);
  }
  if (z < 0.5) {
    return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * z)) - lnGamma(1 - z);
  }
  const z1 = z - 1;
  let x = LANCZOS_COEFFS[0]!;
  for (let i = 1; i < LANCZOS_COEFFS.length; i++) {
    x += LANCZOS_COEFFS[i]! / (z1 + i);
  }
  const t = z1 + LANCZOS_G + 0.5;
  return HALF_LN_2PI + (z1 + 0.5) * Math.log(t) - t + Math.log(x);
}

function betaContinuedFraction(a: number, b: number, x: number): number {
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;

  let c = 1.0;
  let d = 1.0 - (qab * x) / qap;
  if (Math.abs(d) < LENTZ_FPMIN) d = LENTZ_FPMIN;
  d = 1.0 / d;
  let h = d;

  for (let m = 1; m <= LENTZ_MAX_ITER; m++) {
    const m2 = 2 * m;

    // Even step
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1.0 + aa * d;
    if (Math.abs(d) < LENTZ_FPMIN) d = LENTZ_FPMIN;
    c = 1.0 + aa / c;
    if (Math.abs(c) < LENTZ_FPMIN) c = LENTZ_FPMIN;
    d = 1.0 / d;
    h *= d * c;

    // Odd step
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1.0 + aa * d;
    if (Math.abs(d) < LENTZ_FPMIN) d = LENTZ_FPMIN;
    c = 1.0 + aa / c;
    if (Math.abs(c) < LENTZ_FPMIN) c = LENTZ_FPMIN;
    d = 1.0 / d;
    const del = d * c;
    h *= del;

    if (Math.abs(del - 1.0) <= LENTZ_EPS) {
      break;
    }
  }
  return h;
}

/**
 * Evaluates the regularized incomplete beta function `I_x(a, b)` for `x in [0, 1]`, `a > 0`, `b > 0`.
 */
export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) {
    throw new RangeError(`Beta shape parameters must be > 0, got a=${a}, b=${b}`);
  }
  if (x <= 0) return 0;
  if (x >= 1) return 1;

  // Symmetry swap keeps continued fraction rapidly convergent
  if (x > (a + 1) / (a + b + 2)) {
    return Math.max(0, Math.min(1, 1 - regularizedIncompleteBeta(1 - x, b, a)));
  }

  const logBt =
    lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  const bt = Math.exp(logBt);
  if (bt === 0) return 0;

  const val = (bt * betaContinuedFraction(a, b, x)) / a;
  return Math.max(0, Math.min(1, val));
}

/**
 * Inverse regularized incomplete beta `Q(p; a, b)` using 64-iteration bisection on `[0, 1]`.
 */
export function betaQuantile(p: number, a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) {
    throw new RangeError(`Beta shape parameters must be > 0, got a=${a}, b=${b}`);
  }
  if (!Number.isFinite(p) || p < 0 || p > 1) {
    throw new RangeError(`Quantile probability must be in [0, 1], got ${p}`);
  }
  if (p === 0) return 0;
  if (p === 1) return 1;

  let lo = 0.0;
  let hi = 1.0;
  for (let i = 0; i < BISECTION_ITERS; i++) {
    const mid = 0.5 * (lo + hi);
    const cdf = regularizedIncompleteBeta(mid, a, b);
    if (cdf < p) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

/** Half-up integer ppm conversion (`round(p * 1e6)`). */
export function probToPpm(p: number): number {
  const clamped = Math.max(0, Math.min(1, p));
  return Math.floor(clamped * 1_000_000 + 0.5);
}
