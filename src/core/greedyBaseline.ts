/**
 * Engine 4 — Greedy Baseline Comparator (`03_CORE_ENGINES.md` §4.4.6, INV-08, INV-15).
 *
 * Baseline label: "Greedy baseline = first-come-first-served + nearest compatible spare".
 * Executes on the EXACT same network & cost model so `optimal_obj60 <= greedy_obj60` always holds.
 */
import type { PlannedAssignment } from '../contracts/solver';
import { cost60ToDisplayCents, formatCents, GREEDY_BASELINE_LABEL } from './explain';
import type { BuiltMcfNetwork, McfArcSpec } from './mcfNetwork';
import { compareAscii } from './ports';

export interface GreedyBaselineResult {
  baselineLabel: string;
  assignments: PlannedAssignment[];
  greedyObj60: number;
  greedyCash60: number;
  expediteCount: number;
}

export function computeGreedyBaseline(network: BuiltMcfNetwork): GreedyBaselineResult {
  const F = network.eligibleFaults.length;

  // Group outgoing F->B and F->SNK arcs by fault index
  const spareArcsByFault: McfArcSpec[][] = Array.from({ length: F }, () => []);
  const expediteArcByFault = new Array<McfArcSpec | undefined>(F);

  for (const arc of network.arcs) {
    if (arc.kind === 'F_B' && arc.faultIndex !== undefined) {
      spareArcsByFault[arc.faultIndex]!.push(arc);
    } else if (arc.kind === 'F_EXPEDITE' && arc.faultIndex !== undefined) {
      expediteArcByFault[arc.faultIndex] = arc;
    }
  }

  // Remaining capacities mirroring network constraints
  const bucketCursor = new Int32Array(network.buckets.length); // next unused unit index inside each bucket
  const remTech = new Map<string, number>();
  for (const [cageId, cage] of network.cagesById) {
    remTech.set(cageId, cage.techCap);
  }
  const poolUsed = new Map<string, number>();

  // Step 1: Process eligible faults in FCFS order: (observedAtMs asc, slotPath asc)
  const faultOrder = Array.from({ length: F }, (_, i) => i).sort((ia, ib) => {
    const fa = network.eligibleFaults[ia]!;
    const fb = network.eligibleFaults[ib]!;
    return fa.observedAtMs - fb.observedAtMs || compareAscii(fa.slotPath, fb.slotPath);
  });

  const assignmentsByFault = new Array<PlannedAssignment>(F);
  let greedyObj60 = 0;
  let greedyCash60 = 0;
  let expediteCount = 0;

  for (const fi of faultOrder) {
    const fault = network.eligibleFaults[fi]!;
    const candidates = spareArcsByFault[fi]!;

    // Step 2: Minimize (eta, arc cost60, bucket nodeId) among buckets with unit & techCap available
    let bestArc: McfArcSpec | null = null;
    let bestBucketId = '';

    for (const arc of candidates) {
      const bi = arc.bucketIndex!;
      const bucket = network.buckets[bi]!;
      if (bucketCursor[bi]! >= bucket.units.length) continue;
      if ((remTech.get(bucket.cageId) ?? 0) <= 0) continue;

      if (bestArc === null) {
        bestArc = arc;
        bestBucketId = bucket.nodeId;
      } else {
        const etaDiff = (arc.etaMin ?? 0) - (bestArc.etaMin ?? 0);
        if (
          etaDiff < 0 ||
          (etaDiff === 0 && arc.cost < bestArc.cost) ||
          (etaDiff === 0 && arc.cost === bestArc.cost && compareAscii(bucket.nodeId, bestBucketId) < 0)
        ) {
          bestArc = arc;
          bestBucketId = bucket.nodeId;
        }
      }
    }

    if (bestArc !== null) {
      const bi = bestArc.bucketIndex!;
      const bucket = network.buckets[bi]!;
      const unitIdx = bucketCursor[bi]!;
      bucketCursor[bi] = unitIdx + 1;
      const unit = bucket.units[unitIdx]!;

      remTech.set(bucket.cageId, (remTech.get(bucket.cageId) ?? 1) - 1);

      // Step 3: Charge pi for next unused unit index j of (cage, sku)
      const poolKey = `${bucket.cageId}|${bucket.sku}`;
      const usedIdx = poolUsed.get(poolKey) ?? 0;
      poolUsed.set(poolKey, usedIdx + 1);
      const scarcityArr = network.poolScarcity60.get(poolKey);
      const pi60 = scarcityArr?.[usedIdx] ?? 0;

      const edgeCash60 = bestArc.cost;
      const edgeObj60 = edgeCash60 + pi60;
      greedyCash60 += edgeCash60;
      greedyObj60 += edgeObj60;

      assignmentsByFault[fi] = {
        slotPath: fault.slotPath,
        kind: 'SPARE',
        serial: unit.serial,
        sourceCage: bucket.cageId,
        etaMin: bestArc.etaMin ?? 0,
        edgeObj60,
        edgeCash60,
        edgeCostCents: cost60ToDisplayCents(edgeObj60),
      };
    } else {
      // Step 4: Fallback to EXPEDITE_RMA
      const expArc = expediteArcByFault[fi]!;
      expediteCount++;
      greedyCash60 += expArc.cost;
      greedyObj60 += expArc.cost;

      assignmentsByFault[fi] = {
        slotPath: fault.slotPath,
        kind: 'EXPEDITE_RMA',
        etaMin: expArc.etaMin ?? 0,
        edgeObj60: expArc.cost,
        edgeCash60: expArc.cost,
        edgeCostCents: cost60ToDisplayCents(expArc.cost),
      };
    }
  }

  return {
    baselineLabel: GREEDY_BASELINE_LABEL,
    assignments: assignmentsByFault,
    greedyObj60,
    greedyCash60,
    expediteCount,
  };
}

export interface HonestSavingsFraming {
  baselineLabel: string;
  objectiveSavings60: number;
  objectiveSavingsCents: number;
  cashSavings60: number;
  cashSavingsCents: number;
  objectiveSavingsDisplay: string;
  cashSavingsDisplay: string;
  gapIsZero: boolean;
  zeroGapNote?: string;
  negativeCashNote?: string;
}

/**
 * Produces honest objective vs cash-equivalent savings framing (`03_CORE_ENGINES.md` §4.4.6 & §4.4.8, INV-08).
 */
export function buildHonestSavingsFraming(params: {
  optimalObj60: number;
  greedyObj60: number;
  optimalCash60: number;
  greedyCash60: number;
  preservedPoolHint?: { sku: string; cageId: string; stockoutDropPct?: number };
}): HonestSavingsFraming {
  const objectiveSavings60 = params.greedyObj60 - params.optimalObj60;
  const cashSavings60 = params.greedyCash60 - params.optimalCash60;
  const objectiveSavingsCents = cost60ToDisplayCents(objectiveSavings60);
  const cashSavingsCents = cost60ToDisplayCents(cashSavings60);
  const gapIsZero = objectiveSavings60 === 0;

  let negativeCashNote: string | undefined;
  if (cashSavings60 < 0) {
    const extraCash = formatCents(Math.abs(cashSavingsCents));
    const sku = params.preservedPoolHint?.sku ?? 'scarce GPU';
    const cage = params.preservedPoolHint?.cageId ?? 'local cage';
    const riskSuffix =
      params.preservedPoolHint?.stockoutDropPct !== undefined
        ? `(stockout risk ↓ ${params.preservedPoolHint.stockoutDropPct.toFixed(1)}%)`
        : '(reduced stockout risk)';
    negativeCashNote = `Optimal spends ${extraCash} more now to keep the last ${sku} in ${cage} for higher-impact faults ${riskSuffix}.`;
  }

  return {
    baselineLabel: GREEDY_BASELINE_LABEL,
    objectiveSavings60,
    objectiveSavingsCents,
    cashSavings60,
    cashSavingsCents,
    objectiveSavingsDisplay: formatCents(objectiveSavingsCents),
    cashSavingsDisplay: formatCents(cashSavingsCents),
    gapIsZero,
    ...(gapIsZero
      ? { zeroGapNote: 'Greedy is already optimal for this cascade (gap 0). Certificate still verified.' }
      : {}),
    ...(negativeCashNote ? { negativeCashNote } : {}),
  };
}
