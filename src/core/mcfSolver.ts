/**
 * Engine 4 — Successive Shortest Augmenting Path (SSAP) MCF Solver with Capped Johnson Potentials
 * (`03_CORE_ENGINES.md` §4.4.4, §4.4.7 step 5 `planRetry`, D7, INV-08).
 *
 * Complexity: O(F · E log V) using flat typed-array binary min-heap keyed `(dist, nodeIndex)`.
 * Capped potential update: `u[v] += min(dist[v], D)` guarantees `rc >= 0` on ALL residual arcs
 * (including unreachable nodes) after every augmentation iteration.
 */
import type {
  CertificateVerificationResult,
  DualCertificateV1,
} from '../contracts/certificate';
import { HotswapError } from '../contracts/errors';
import type {
  BlockedBaySummary,
  PlannedAssignment,
  SolverFault,
  SolverInput,
} from '../contracts/solver';
import { buildDualCertificate, verifyDualCertificate } from './dualCertificate';
import { cost60ToDisplayCents, explainWaveSavings, type ExplainSpec } from './explain';
import {
  buildHonestSavingsFraming,
  computeGreedyBaseline,
  type GreedyBaselineResult,
  type HonestSavingsFraming,
} from './greedyBaseline';
import { canonicalizeJson } from './jcs';
import { buildMcfNetwork, type BuiltMcfNetwork } from './mcfNetwork';
import { PURE_HASH_PORT, sha256Hex, type HashPort } from './ports';

export interface McfRawSolveResult {
  flowPerArc: number[];
  potentials: number[];
  flowValue: number;
  objective60: number;
  iterations: number;
}

export interface SolveMcfOptions {
  /** Optional diagnostic callback invoked after each augmentation (used by T-MCF-06 potential-invariant test). */
  onAfterIteration?: (iteration: number, minResidualRc: number) => void;
}

/**
 * Low-level SSAP solver over a canonical `BuiltMcfNetwork`.
 * Uses flat typed arrays for zero-GC-pressure Dijkstra (`F=256, V~400, E~15k` runs well under 250 ms).
 */
export function solveMcf(
  network: BuiltMcfNetwork,
  options?: SolveMcfOptions,
): McfRawSolveResult {
  const V = network.nodes.length;
  const E = network.arcs.length;
  const F = network.eligibleFaults.length;
  const src = network.srcIndex;
  const snk = network.snkIndex;

  if (F === 0) {
    return {
      flowPerArc: new Array<number>(E).fill(0),
      potentials: new Array<number>(V).fill(0),
      flowValue: 0,
      objective60: 0,
      iterations: 0,
    };
  }

  // Residual graph stored in CSR (Compressed Sparse Row) arrays for cache-friendly Dijkstra
  // Forward arc i -> edge 2*i; reverse arc i -> edge 2*i + 1
  const totalEdges = E * 2;
  const deg = new Int32Array(V);
  for (let i = 0; i < E; i++) {
    const a = network.arcs[i]!;
    if (a.cost < 0) {
      throw new HotswapError('E_VALIDATION', `Negative arc cost ${a.cost} at arc ${i}`);
    }
    deg[a.from] = deg[a.from]! + 1;
    deg[a.to] = deg[a.to]! + 1;
  }

  const head = new Int32Array(V + 1);
  for (let v = 0; v < V; v++) {
    head[v + 1] = head[v]! + deg[v]!;
  }
  const cursor = head.slice(0, V);

  // Store edges in CSR order, plus map forward/reverse edge slots cleanly
  const csrTo = new Int32Array(totalEdges);
  const csrCap = new Int32Array(totalEdges);
  const csrCost = new Float64Array(totalEdges);
  const csrRev = new Int32Array(totalEdges);
  const fwdPosOfArc = new Int32Array(E);

  for (let i = 0; i < E; i++) {
    const a = network.arcs[i]!;
    const pFwd = cursor[a.from]!;
    cursor[a.from] = pFwd + 1;
    const pRev = cursor[a.to]!;
    cursor[a.to] = pRev + 1;

    fwdPosOfArc[i] = pFwd;

    csrTo[pFwd] = a.to;
    csrCap[pFwd] = a.cap;
    csrCost[pFwd] = a.cost;
    csrRev[pFwd] = pRev;

    csrTo[pRev] = a.from;
    csrCap[pRev] = 0;
    csrCost[pRev] = -a.cost;
    csrRev[pRev] = pFwd;
  }

  const u = new Float64Array(V); // exact integers (bounded <= 2^52)
  const dist = new Float64Array(V);
  const parentNode = new Int32Array(V);
  const parentEdge = new Int32Array(V);

  // Reusable flat binary min-heap keyed by (dist, nodeIndex)
  let heapCap = Math.max(256, E * 2);
  let heapDist = new Float64Array(heapCap);
  let heapNode = new Int32Array(heapCap);
  let heapSize = 0;

  const heapPush = (d: number, node: number) => {
    if (heapSize === heapCap) {
      heapCap *= 2;
      const nd = new Float64Array(heapCap);
      nd.set(heapDist);
      heapDist = nd;
      const nn = new Int32Array(heapCap);
      nn.set(heapNode);
      heapNode = nn;
    }
    let idx = heapSize++;
    while (idx > 0) {
      const parent = (idx - 1) >>> 1;
      const pd = heapDist[parent]!;
      const pn = heapNode[parent]!;
      if (d < pd || (d === pd && node < pn)) {
        heapDist[idx] = pd;
        heapNode[idx] = pn;
        idx = parent;
      } else {
        break;
      }
    }
    heapDist[idx] = d;
    heapNode[idx] = node;
  };

  let flow = 0;
  let objective60 = 0;

  while (flow < F) {
    dist.fill(Infinity);
    parentNode.fill(-1);
    parentEdge.fill(-1);
    dist[src] = 0;
    heapSize = 0;
    heapPush(0, src);

    while (heapSize > 0) {
      const d = heapDist[0]!;
      const a = heapNode[0]!;
      heapSize--;
      if (heapSize > 0) {
        const lastD = heapDist[heapSize]!;
        const lastN = heapNode[heapSize]!;
        let idx = 0;
        const half = heapSize >>> 1;
        while (idx < half) {
          let child = (idx << 1) + 1;
          let cd = heapDist[child]!;
          let cn = heapNode[child]!;
          const right = child + 1;
          if (right < heapSize) {
            const rd = heapDist[right]!;
            const rn = heapNode[right]!;
            if (rd < cd || (rd === cd && rn < cn)) {
              child = right;
              cd = rd;
              cn = rn;
            }
          }
          if (lastD < cd || (lastD === cd && lastN <= cn)) {
            break;
          }
          heapDist[idx] = cd;
          heapNode[idx] = cn;
          idx = child;
        }
        heapDist[idx] = lastD;
        heapNode[idx] = lastN;
      }

      if (d !== dist[a]!) continue;
      // Exact early stop: every unsettled vertex has dist[w] >= d*(w) >= dist[snk] = D,
      // so capped potential update `u[v] += min(dist[v], D)` is bit-for-bit identical.
      if (a === snk) break;

      const ua = u[a]!;
      const start = head[a]!;
      const end = head[a + 1]!;
      for (let e = start; e < end; e++) {
        if (csrCap[e]! <= 0) continue;
        const b = csrTo[e]!;
        const rc = csrCost[e]! + ua - u[b]!;
        const nd = d + rc;
        if (nd < dist[b]!) {
          dist[b] = nd;
          parentNode[b] = a;
          parentEdge[b] = e;
          heapPush(nd, b);
        }
      }
    }

    const D = dist[snk]!;
    if (!Number.isFinite(D)) {
      throw new HotswapError('E_INTERNAL', `SSAP sink unreachable at flow=${flow}/${F}`);
    }

    // Capped Johnson potential update (`03` §4.4.4, D7): keeps rc >= 0 on ALL residual arcs
    for (let v = 0; v < V; v++) {
      const dv = dist[v]!;
      u[v] = u[v]! + (dv < D ? dv : D);
    }

    // Augment 1 unit along shortest path SNK -> SRC
    let cur = snk;
    while (cur !== src) {
      const e = parentEdge[cur]!;
      const rev = csrRev[e]!;
      csrCap[e] = csrCap[e]! - 1;
      csrCap[rev] = csrCap[rev]! + 1;
      objective60 += csrCost[e]!;
      cur = parentNode[cur]!;
    }

    flow++;

    if (options?.onAfterIteration) {
      let minRc = Infinity;
      for (let a = 0; a < V; a++) {
        const ua = u[a]!;
        for (let e = head[a]!; e < head[a + 1]!; e++) {
          if (csrCap[e]! > 0) {
            const rc = csrCost[e]! + ua - u[csrTo[e]!]!;
            if (rc < minRc) minRc = rc;
          }
        }
      }
      options.onAfterIteration(flow, minRc);
    }
  }

  const flowPerArc = new Array<number>(E);
  for (let i = 0; i < E; i++) {
    const a = network.arcs[i]!;
    flowPerArc[i] = a.cap - csrCap[fwdPosOfArc[i]!]!;
  }

  const potentials = new Array<number>(V);
  for (let v = 0; v < V; v++) {
    potentials[v] = u[v]!;
  }

  return {
    flowPerArc,
    potentials,
    flowValue: flow,
    objective60,
    iterations: flow,
  };
}

export interface WavePlanResult {
  inputDigest: string;
  networkDigest: string;
  planDigest: string;
  assignments: PlannedAssignment[];
  blockedBays: BlockedBaySummary[];
  optimalObj60: number;
  optimalCash60: number;
  greedy: GreedyBaselineResult;
  savings: HonestSavingsFraming;
  expediteCount: number;
  certificate: DualCertificateV1;
  verification: CertificateVerificationResult;
  explain: ExplainSpec;
}

/**
 * End-to-end pure deterministic Engine 4 wave solve:
 * builds canonical network -> solves SSAP -> extracts deterministic assignments ->
 * generates & verifies L1/L2 exact-integer dual certificate -> computes greedy comparator & framing.
 */
export function solveWavePlan(
  rawInput: SolverInput,
  hashPort: HashPort = PURE_HASH_PORT,
  options?: SolveMcfOptions,
): WavePlanResult {
  const network = buildMcfNetwork(rawInput, hashPort);
  const solved = solveMcf(network, options);

  const certificate = buildDualCertificate(
    network,
    solved.flowPerArc,
    solved.potentials,
    solved.flowValue,
    solved.objective60,
  );
  const verification = verifyDualCertificate(certificate, hashPort);
  if (!verification.verified || verification.maxViolation !== 0) {
    throw new HotswapError(
      'E_CERT_INVALID',
      `Solver produced invalid dual certificate (maxViolation=${verification.maxViolation})`,
    );
  }

  // Extract pool scarcity costs consumed by optimal flow (sorted ascending per pool)
  const poolUsedCosts = new Map<string, number[]>();
  for (let i = 0; i < network.arcs.length; i++) {
    const arc = network.arcs[i]!;
    if (arc.kind === 'P_T' && solved.flowPerArc[i]! > 0 && arc.poolKey) {
      let arr = poolUsedCosts.get(arc.poolKey);
      if (!arr) {
        arr = [];
        poolUsedCosts.set(arc.poolKey, arr);
      }
      arr.push(arc.cost);
    }
  }
  const poolCostCursor = new Map<string, number>();

  // Extract assignments in canonical fault order (`slotPath asc`)
  const bucketCursor = new Int32Array(network.buckets.length);
  const assignments: PlannedAssignment[] = new Array<PlannedAssignment>(network.eligibleFaults.length);
  let optimalCash60 = 0;
  let expediteCount = 0;

  for (let i = 0; i < network.arcs.length; i++) {
    const flow = solved.flowPerArc[i]!;
    if (flow === 0) continue;
    const arc = network.arcs[i]!;
    if (arc.kind === 'F_B') {
      const fi = arc.faultIndex!;
      const bi = arc.bucketIndex!;
      const fault = network.eligibleFaults[fi]!;
      const bucket = network.buckets[bi]!;
      const unitIdx = bucketCursor[bi]!;
      bucketCursor[bi] = unitIdx + 1;
      const unit = bucket.units[unitIdx]!;

      const poolKey = `${bucket.cageId}|${bucket.sku}`;
      const pCur = poolCostCursor.get(poolKey) ?? 0;
      poolCostCursor.set(poolKey, pCur + 1);
      const pi60 = poolUsedCosts.get(poolKey)?.[pCur] ?? 0;

      const edgeCash60 = arc.cost;
      const edgeObj60 = edgeCash60 + pi60;
      optimalCash60 += edgeCash60;

      assignments[fi] = {
        slotPath: fault.slotPath,
        kind: 'SPARE',
        serial: unit.serial,
        sourceCage: bucket.cageId,
        etaMin: arc.etaMin ?? 0,
        edgeObj60,
        edgeCash60,
        edgeCostCents: cost60ToDisplayCents(edgeObj60),
      };
    } else if (arc.kind === 'F_EXPEDITE') {
      const fi = arc.faultIndex!;
      const fault = network.eligibleFaults[fi]!;
      expediteCount++;
      optimalCash60 += arc.cost;
      assignments[fi] = {
        slotPath: fault.slotPath,
        kind: 'EXPEDITE_RMA',
        etaMin: arc.etaMin ?? 0,
        edgeObj60: arc.cost,
        edgeCash60: arc.cost,
        edgeCostCents: cost60ToDisplayCents(arc.cost),
      };
    }
  }

  const greedy = computeGreedyBaseline(network);

  // Derive preserved-pool hint for honest negative cash framing (`03` §4.4.6)
  let preservedPoolHint: { sku: string; cageId: string; stockoutDropPct?: number } | undefined;
  if (greedy.greedyCash60 - optimalCash60 < 0) {
    const faultSkuBySlot = new Map(network.eligibleFaults.map((f) => [f.slotPath, f.requiredSku]));
    const optDrawByPool = new Map<string, number>();
    const greedyDrawByPool = new Map<string, number>();
    for (const a of assignments) {
      if (a.kind === 'SPARE' && a.sourceCage) {
        const pk = `${a.sourceCage}|${faultSkuBySlot.get(a.slotPath) ?? ''}`;
        optDrawByPool.set(pk, (optDrawByPool.get(pk) ?? 0) + 1);
      }
    }
    for (const a of greedy.assignments) {
      if (a.kind === 'SPARE' && a.sourceCage) {
        const pk = `${a.sourceCage}|${faultSkuBySlot.get(a.slotPath) ?? ''}`;
        greedyDrawByPool.set(pk, (greedyDrawByPool.get(pk) ?? 0) + 1);
      }
    }
    let bestDelta60 = 0;
    for (const [pk, gDraw] of greedyDrawByPool) {
      const oDraw = optDrawByPool.get(pk) ?? 0;
      if (gDraw <= oDraw) continue;
      const prices = network.poolScarcity60.get(pk) ?? [];
      let savedPi60 = 0;
      for (let idx = oDraw; idx < gDraw; idx++) {
        savedPi60 += prices[idx] ?? 0;
      }
      if (savedPi60 > bestDelta60) {
        bestDelta60 = savedPi60;
        const pipe = pk.indexOf('|');
        const cageId = pk.slice(0, pipe);
        const sku = pk.slice(pipe + 1);
        const expCents = network.expediteBySku.get(sku)?.expediteCents ?? 0;
        const stockoutDropPct =
          expCents > 0 ? Math.min(100, (savedPi60 / (60 * expCents)) * 100) : undefined;
        preservedPoolHint = {
          sku,
          cageId,
          ...(stockoutDropPct !== undefined ? { stockoutDropPct } : {}),
        };
      }
    }
  }

  const savings = buildHonestSavingsFraming({
    optimalObj60: solved.objective60,
    greedyObj60: greedy.greedyObj60,
    optimalCash60,
    greedyCash60: greedy.greedyCash60,
    ...(preservedPoolHint ? { preservedPoolHint } : {}),
  });

  const planDigest = sha256Hex(
    canonicalizeJson({
      inputDigest: network.inputDigest,
      certSha256: verification.certSha256,
      assignments,
      blockedBays: network.blockedBays,
    }),
    hashPort,
  );

  // Collect distinct swapMin values for INV-15 explanation
  const swapMinSet = new Map<string, number>();
  for (const f of network.eligibleFaults) {
    swapMinSet.set(f.requiredSku, f.swapMin);
  }

  const explain = explainWaveSavings({
    optimalObj60: solved.objective60,
    greedyObj60: greedy.greedyObj60,
    optimalCash60,
    greedyCash60: greedy.greedyCash60,
    faultCount: network.eligibleFaults.length,
    expediteCount,
    blockedBayCount: network.blockedBays.length,
    cageTechCaps: network.normalizedInput.cages.map((c) => ({
      cageId: c.cageId,
      techCapSwaps: c.techCap,
    })),
    swapMinByChassis: Array.from(swapMinSet.entries()).map(([sku, swapMin]) => ({
      chassisType: sku,
      swapMin,
    })),
    mode: network.normalizedInput.mode,
  });

  return {
    inputDigest: network.inputDigest,
    networkDigest: network.networkDigest,
    planDigest,
    assignments,
    blockedBays: network.blockedBays,
    optimalObj60: solved.objective60,
    optimalCash60,
    greedy,
    savings,
    expediteCount,
    certificate,
    verification,
    explain,
  };
}

export interface RetryPlanInput {
  mode: SolverInput['mode'];
  fault: SolverFault;
  units: SolverInput['units'];
  cages: SolverInput['cages'];
  /**
   * Number of active (non-RELEASED, non-FAILED_DOA) SPARE assignments already held in wave W
   * per `source_cage_id` (`03_CORE_ENGINES.md` §4.4.7 step 5, H5).
   */
  activeWaveSpareUsageByCage: Readonly<Record<string, number>>;
  eta: SolverInput['eta'];
  scarcity: SolverInput['scarcity'];
  expedite: SolverInput['expedite'];
}

export interface RetryPlanResult {
  assignment: PlannedAssignment;
  inputDigest: string;
  planDigest: string;
  certSha256: string;
  certificate: DualCertificateV1;
  verification: CertificateVerificationResult;
}

/**
 * Certified 1-fault retry solve `planRetry(W, P)` (`03_CORE_ENGINES.md` §4.4.7 step 5, H5, INV-08).
 * Subtracts wave W's active SPARE usage from each cage's `techCap` and asserts `verified && maxViolation === 0`.
 */
export function planRetry(
  input: RetryPlanInput,
  hashPort: HashPort = PURE_HASH_PORT,
): RetryPlanResult {
  if (!input.fault.bayOk) {
    throw new HotswapError(
      'E_ILLEGAL_TRANSITION',
      `Cannot planRetry for quarantined bay ${input.fault.slotPath}`,
    );
  }

  const adjustedCages = input.cages.map((c) => ({
    ...c,
    techCap: Math.max(0, c.techCap - (input.activeWaveSpareUsageByCage[c.cageId] ?? 0)),
  }));

  const wavePlan = solveWavePlan(
    {
      mode: input.mode,
      faults: [input.fault],
      units: input.units,
      cages: adjustedCages,
      eta: input.eta,
      scarcity: input.scarcity,
      expedite: input.expedite,
      pinned: [],
    },
    hashPort,
  );

  const assignment = wavePlan.assignments[0];
  if (!assignment || !wavePlan.verification.verified || wavePlan.verification.maxViolation !== 0) {
    throw new HotswapError('E_CERT_INVALID', `planRetry failed certification for ${input.fault.slotPath}`);
  }

  return {
    assignment,
    inputDigest: wavePlan.inputDigest,
    planDigest: wavePlan.planDigest,
    certSha256: wavePlan.verification.certSha256,
    certificate: wavePlan.certificate,
    verification: wavePlan.verification,
  };
}
