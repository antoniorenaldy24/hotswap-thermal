/**
 * Pure Browser Dual Certificate Verifier, Log-Scale Reduced-Cost Histogram & Tamper Engine
 * (`03` §4.4.5, `05` §6.4, `UI-D7`, `UI-D8`, `T-UX-14..16`).
 *
 * Imports ONLY pure `src/core/*` and `src/contracts/*` (zero `node:*`, zero `@forge/*`).
 * Used verbatim inside `./verify.worker.js` and tested directly in Vitest.
 */
import type { CertificateVerificationResult, DualCertificateV1 } from '../../src/contracts/certificate';
import { verifyDualCertificate } from '../../src/core/dualCertificate';
import { GUILLOCHE_SEGMENTS } from './guilloche';

export interface HistogramBin {
  label: string;
  count: number;
  isViolation: boolean;
}

export interface ViolatingArcDetail {
  arcIndex: number;
  fromNode: string;
  toNode: string;
  direction: 'FWD' | 'REV';
  reducedCost: number;
  bucketIndex: number;
}

export interface DetailedCertReport {
  verification: CertificateVerificationResult;
  minReducedCost: number;
  histogram: HistogramBin[];
  /** Guilloche ring bucket indices (0..23) containing residual-arc or network violations */
  violatingBuckets: number[];
  violatingArcs: ViolatingArcDetail[];
  nodeCount: number;
  arcCount: number;
}

export interface VerifyProgressEvent {
  checkedArcs: number;
  totalArcs: number;
  progress: number; // 0..1
  completedBuckets: number;
}

export type TamperKind = 'PERTURB_POTENTIAL' | 'SWAP_ASSIGNMENTS';

const HIST_LABELS = [
  '< 0 (viol)',
  '0',
  '1–9',
  '10–99',
  '100–999',
  '1k–9.9k',
  '10k–99k',
  '≥ 100k',
] as const;

function classifyReducedCostBin(rc: bigint): number {
  if (rc < 0n) return 0;
  if (rc === 0n) return 1;
  if (rc < 10n) return 2;
  if (rc < 100n) return 3;
  if (rc < 1_000n) return 4;
  if (rc < 10_000n) return 5;
  if (rc < 100_000n) return 6;
  return 7;
}

/**
 * Runs exact L1 + L2 verification (`verifyDualCertificate`) plus collects real per-bucket progress,
 * log-scale reduced-cost histogram, and exact Guilloche ring fracture indices on violations.
 */
export function verifyCertificateDetailed(
  cert: DualCertificateV1,
  onProgress?: (ev: VerifyProgressEvent) => void,
): DetailedCertReport {
  const counts = new Array<number>(HIST_LABELS.length).fill(0);
  const violatingBucketSet = new Set<number>();
  const violatingArcs: ViolatingArcDetail[] = [];

  const totalArcs = Array.isArray(cert.arcs) ? cert.arcs.length : 0;
  const V = Array.isArray(cert.nodes) ? cert.nodes.length : 0;
  let minRcBig: bigint | null = null;
  let checkedResidual = 0;

  const progressStride = Math.max(1, Math.floor(totalArcs / GUILLOCHE_SEGMENTS));

  for (let i = 0; i < totalArcs; i++) {
    const tup = cert.arcs[i];
    if (Array.isArray(tup) && tup.length === 5) {
      const [a, b, cap, cost, flow] = tup;
      if (a >= 0 && a < V && b >= 0 && b < V) {
        const ua = BigInt(cert.potentials[a] ?? 0);
        const ub = BigInt(cert.potentials[b] ?? 0);
        const cBig = BigInt(cost);
        const bucket = totalArcs > 0 ? Math.min(GUILLOCHE_SEGMENTS - 1, Math.floor((i * GUILLOCHE_SEGMENTS) / totalArcs)) : 0;

        if (flow < cap) {
          checkedResidual++;
          const rcFwd = cBig + ua - ub;
          if (minRcBig === null || rcFwd < minRcBig) minRcBig = rcFwd;
          counts[classifyReducedCostBin(rcFwd)]!++;
          if (rcFwd < 0n) {
            violatingBucketSet.add(bucket);
            if (violatingArcs.length < 50) {
              violatingArcs.push({
                arcIndex: i,
                fromNode: cert.nodes[a] ?? String(a),
                toNode: cert.nodes[b] ?? String(b),
                direction: 'FWD',
                reducedCost: Number(rcFwd),
                bucketIndex: bucket,
              });
            }
          }
        }
        if (flow > 0) {
          checkedResidual++;
          const rcRev = -cBig + ub - ua;
          if (minRcBig === null || rcRev < minRcBig) minRcBig = rcRev;
          counts[classifyReducedCostBin(rcRev)]!++;
          if (rcRev < 0n) {
            violatingBucketSet.add(bucket);
            if (violatingArcs.length < 50) {
              violatingArcs.push({
                arcIndex: i,
                fromNode: cert.nodes[b] ?? String(b),
                toNode: cert.nodes[a] ?? String(a),
                direction: 'REV',
                reducedCost: Number(rcRev),
                bucketIndex: bucket,
              });
            }
          }
        }
      }
    }

    if (onProgress && ((i + 1) % progressStride === 0 || i === totalArcs - 1)) {
      const progress = totalArcs > 0 ? (i + 1) / totalArcs : 1;
      onProgress({
        checkedArcs: checkedResidual,
        totalArcs,
        progress,
        completedBuckets: Math.min(GUILLOCHE_SEGMENTS, Math.round(progress * GUILLOCHE_SEGMENTS)),
      });
    }
  }

  // Authoritative L1 + L2 check from pure `src/core/dualCertificate.ts`
  const verification = verifyDualCertificate(cert);

  // If conservation/objective/network failed without a reduced-cost violation (e.g. swapped flows
  // breaking conservation or objective), fracture deterministic buckets so the seal visually breaches.
  if (!verification.verified && violatingBucketSet.size === 0) {
    violatingBucketSet.add(0);
    violatingBucketSet.add(6);
    violatingBucketSet.add(12);
    violatingBucketSet.add(18);
  }

  const histogram: HistogramBin[] = HIST_LABELS.map((label, idx) => ({
    label,
    count: counts[idx] ?? 0,
    isViolation: idx === 0 && (counts[0] ?? 0) > 0,
  }));

  const minReducedCost =
    minRcBig === null
      ? 0
      : minRcBig > BigInt(Number.MAX_SAFE_INTEGER)
        ? Number.MAX_SAFE_INTEGER
        : minRcBig < BigInt(Number.MIN_SAFE_INTEGER)
          ? Number.MIN_SAFE_INTEGER
          : Number(minRcBig);

  return {
    verification,
    minReducedCost,
    histogram,
    violatingBuckets: [...violatingBucketSet].sort((a, b) => a - b),
    violatingArcs,
    nodeCount: V,
    arcCount: totalArcs,
  };
}

/**
 * Produces a strictly local tampered deep clone for the Dual Certificate Tamper Test (`05` §6.4).
 * The original certificate object is NEVER mutated.
 */
export function tamperCertificateCopy(
  cert: DualCertificateV1,
  kind: TamperKind,
): { tampered: DualCertificateV1; description: string } {
  const clone: DualCertificateV1 = JSON.parse(JSON.stringify(cert)) as DualCertificateV1;

  if (kind === 'PERTURB_POTENTIAL') {
    // Pick an interior node carrying active flow so subtracting 1 guarantees reduced-cost violation
    let targetIdx = Math.min(1, clone.potentials.length - 1);
    for (const [a, b, _cap, _cost, flow] of clone.arcs) {
      if (flow > 0 && a > 0 && a < clone.nodes.length - 1) {
        targetIdx = a;
        break;
      }
      if (flow > 0 && b > 0 && b < clone.nodes.length - 1) {
        targetIdx = b;
        break;
      }
    }
    const prev = clone.potentials[targetIdx] ?? 0;
    clone.potentials[targetIdx] = prev - 1;
    const nodeName = clone.nodes[targetIdx] ?? `node[${targetIdx}]`;
    return {
      tampered: clone,
      description: `Perturbed potential u[${nodeName}] from ${prev} to ${prev - 1} (-1)`,
    };
  }

  // SWAP_ASSIGNMENTS (`B3`): produce a strictly suboptimal local swap (`rcFwd > 0n`) so the
  // verifier detects a genuine residual-arc reduced-cost violation (`maxViolation >= 1`,
  // `minReducedCost < 0`, `violatingArcs.length >= 1`, real fractured Guilloche bucket(s)).
  const activeFaultArcs: number[] = [];
  const inactiveFaultArcsByFrom = new Map<number, number[]>();
  const arcByEndpoints = new Map<string, number>();

  for (let i = 0; i < clone.arcs.length; i++) {
    const [a, b, cap, _cost, flow] = clone.arcs[i]!;
    const fromLabel = clone.nodes[a] ?? '';
    if (!fromLabel.startsWith('F:')) continue;
    arcByEndpoints.set(`${a}->${b}`, i);
    if (flow > 0) {
      activeFaultArcs.push(i);
    } else if (cap > 0) {
      const list = inactiveFaultArcsByFrom.get(a) ?? [];
      list.push(i);
      inactiveFaultArcsByFrom.set(a, list);
    }
  }

  const forwardReducedCost = (arcIdx: number): bigint => {
    const [a, b, _cap, cost] = clone.arcs[arcIdx]!;
    return BigInt(cost) + BigInt(clone.potentials[a] ?? 0) - BigInt(clone.potentials[b] ?? 0);
  };

  // Strategy 1 (preferred): swap two active fault assignments `(F1->B1, F2->B2)` onto `(F1->B2, F2->B1)`
  // preserving 100% flow conservation while strictly violating dual optimality (`rcFwd > 0n`)!
  let bestSwap: { i1: number; i2: number; alt1: number; alt2: number; violBig: bigint } | null = null;
  for (let x = 0; x < activeFaultArcs.length; x++) {
    const i1 = activeFaultArcs[x]!;
    const [f1, b1] = clone.arcs[i1]!;
    for (let y = x + 1; y < activeFaultArcs.length; y++) {
      const i2 = activeFaultArcs[y]!;
      const [f2, b2] = clone.arcs[i2]!;
      if (f1 === f2 || b1 === b2) continue;
      const alt1 = arcByEndpoints.get(`${f1}->${b2}`);
      const alt2 = arcByEndpoints.get(`${f2}->${b1}`);
      if (alt1 === undefined || alt2 === undefined) continue;
      const a1 = clone.arcs[alt1]!;
      const a2 = clone.arcs[alt2]!;
      if (a1[4] >= a1[2] || a2[4] >= a2[2]) continue;
      const rc1 = forwardReducedCost(alt1);
      const rc2 = forwardReducedCost(alt2);
      const maxRc = rc1 > rc2 ? rc1 : rc2;
      if (maxRc > 0n && (!bestSwap || maxRc > bestSwap.violBig)) {
        bestSwap = { i1, i2, alt1, alt2, violBig: maxRc };
      }
    }
  }

  if (bestSwap) {
    const arc1 = clone.arcs[bestSwap.i1]!;
    const arc2 = clone.arcs[bestSwap.i2]!;
    const alt1 = clone.arcs[bestSwap.alt1]!;
    const alt2 = clone.arcs[bestSwap.alt2]!;
    arc1[4] -= 1;
    arc2[4] -= 1;
    alt1[4] += 1;
    alt2[4] += 1;
    return {
      tampered: clone,
      description: `Swapped assignments between ${clone.nodes[arc1[0]]} (${clone.nodes[arc1[1]]} → ${clone.nodes[alt1[1]]}) and ${clone.nodes[arc2[0]]} (${clone.nodes[arc2[1]]} → ${clone.nodes[alt2[1]]})`,
    };
  }

  // Strategy 2: divert 1 unit of flow on an active fault onto an alternate arc with strictly positive `rcFwd > 0n`
  let bestDivert: { actIdx: number; altIdx: number; rc: bigint } | null = null;
  for (const actIdx of activeFaultArcs) {
    const [fNode] = clone.arcs[actIdx]!;
    const candidates = inactiveFaultArcsByFrom.get(fNode) ?? [];
    for (const altIdx of candidates) {
      const rc = forwardReducedCost(altIdx);
      if (rc > 0n && (!bestDivert || rc > bestDivert.rc)) {
        bestDivert = { actIdx, altIdx, rc };
      }
    }
  }
  if (bestDivert) {
    const actArc = clone.arcs[bestDivert.actIdx]!;
    const altArc = clone.arcs[bestDivert.altIdx]!;
    actArc[4] -= 1;
    altArc[4] += 1;
    return {
      tampered: clone,
      description: `Swapped assignment on ${clone.nodes[actArc[0]]} from ${clone.nodes[actArc[1]]} to strictly suboptimal ${clone.nodes[altArc[1]]}`,
    };
  }

  // Fallback for degenerate single-arc/0-fault certs: perturb potential & objective
  if (clone.potentials.length > 1) {
    clone.potentials[1] = (clone.potentials[1] ?? 0) - 1;
  }
  clone.objective60 = clone.objective60 + 1;
  return {
    tampered: clone,
    description: 'Perturbed degenerate certificate assignment & objective60 by +1',
  };
}
