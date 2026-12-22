/**
 * Engine 4C — Convex Proactive Inter-Cage Pre-Positioning Solver (`X6`, `02_GRAND_PRIZE_ELEVATION_BLUEPRINT_95PLUS.md`).
 *
 * Pure deterministic core (`INV-05`):
 * - Extends exact-integer certified Min-Cost Flow from reactive swap planning to proactive spare rebalancing
 *   BEFORE stockouts occur!
 * - Exploits the convex tail probability `v_{c,k}(s) = roundHalfUp(shortageCents * P(Poisson(mu_{c,k}) >= s))`,
 *   where `mu_{c,k}` incorporates base failure rate, X2 Thermal Twin `R_th` fouling hazard multipliers,
 *   lot reliability posteriors, and early ECC/row-remap risk.
 * - Enforces `I-PREPOS-1`: emits `PrepositionCertificateV1` (`kind: 'PREPOSITION'`) verified exclusively by
 *   `verifyPrepositionCertificate` (never conflated with reactive `buildMcfNetwork`).
 * - Enforces `I-PREPOS-2`: strictly excludes any spare unit with `pendingIntent !== null` or `reserved === true`.
 */
import type { CertArcTuple } from '../contracts/certificate';
import { HotswapError } from '../contracts/errors';
import { cost60ToDisplayCents, formatCents } from './explain';
import { canonicalizeJson } from './jcs';
import { MAX_COST60_BOUND, type BuiltMcfNetwork, type McfArcSpec } from './mcfNetwork';
import { solveMcf } from './mcfSolver';
import { compareAscii, PURE_HASH_PORT, sha256Hex, type HashPort } from './ports';
import { poissonTailAtLeast, roundHalfUp } from './scarcity';

export interface PrepositionSpareUnit {
  serial: string;
  cageId: string;
  sku: string;
  /** `I-PREPOS-2`: MUST be null/false to be eligible for proactive transfer. */
  pendingIntent?: string | null;
  reserved?: boolean;
  lotQuarantined?: boolean;
  ntfCount?: number;
}

export interface PrepositionDemandPool {
  cageId: string;
  sku: string;
  /** Expected fault arrivals during replenishment lead time (incorporating X2 thermal + lot + ECC hazard). */
  expectedDemandMu: number;
  /** Shortage / expedite penalty in cents per stockout event. */
  shortageCents: number;
  /** Maximum buffer target slots modeled in this pool (typically `ceil(mu + 3*sqrt(mu)) + 2`, capped at 32). */
  maxSlots: number;
}

export interface PrepositionTransferCost {
  fromCageId: string;
  toCageId: string;
  /** Transfer labor + in-transit risk cost in cents per moved unit. */
  transferCents: number;
}

export interface PrepositionInput {
  units: readonly PrepositionSpareUnit[];
  demandPools: readonly PrepositionDemandPool[];
  transferCosts: readonly PrepositionTransferCost[];
  /** Default transfer cost (cents) when a cage pair is not listed explicitly (same-cage is always 0). */
  defaultTransferCents?: number;
}

export interface PrepositionCertificateV1 {
  v: 1;
  kind: 'PREPOSITION';
  units: 'cost60';
  inputDigest: string;
  networkDigest: string;
  inputs: PrepositionInput;
  nodes: string[];
  arcs: CertArcTuple[];
  potentials: number[];
  flowValue: number;
  objective60: number;
}

export interface PrepositionVerificationResult {
  verified: boolean;
  kind: 'PREPOSITION';
  maxViolation: number;
  residualArcsChecked: number;
  conservationOk: boolean;
  objectiveOk: boolean;
  networkOk: boolean;
  certSha256: string;
}

export interface PrepositionTransferAction {
  fromCageId: string;
  toCageId: string;
  sku: string;
  count: number;
  serials: string[];
  transferCostCents: number;
}

export interface PrepositionPlanResult {
  transfers: PrepositionTransferAction[];
  /** Objective (shortage risk + transfer cost) in cost60 with current distribution (0 transfers). */
  statusQuoObj60: number;
  /** Certified optimal objective in cost60 after rebalancing. */
  optimalObj60: number;
  /** Net expected shortage reduction minus transfer cost (cents). */
  netExpectedSavingsCents: number;
  totalTransferCostCents: number;
  certificate: PrepositionCertificateV1;
  verification: PrepositionVerificationResult;
  /** Honest scope label (`X6` §2): certificate proves optimality given forecast inputs, not the forecast itself. */
  forecastDisclaimer: string;
  summaryHeadline: string;
}

interface BuiltPrepositionNetwork {
  normalizedInput: PrepositionInput;
  inputDigest: string;
  networkDigest: string;
  nodes: string[];
  srcIndex: number;
  snkIndex: number;
  arcs: McfArcSpec[];
  demandSlotCount: number;
  eligibleUnitsByPool: Map<string, PrepositionSpareUnit[]>;
  demandSlots: Array<{ cageId: string; sku: string; slotRank: number; unfilledCost60: number }>;
  sourcePools: Array<{ poolKey: string; cageId: string; sku: string; nodeIndex: number; cap: number }>;
}

function normalizePrepositionInput(raw: PrepositionInput): PrepositionInput {
  return {
    units: raw.units
      .slice()
      .sort((a, b) => compareAscii(a.serial, b.serial)),
    demandPools: raw.demandPools
      .slice()
      .sort((a, b) => compareAscii(a.cageId, b.cageId) || compareAscii(a.sku, b.sku)),
    transferCosts: raw.transferCosts
      .slice()
      .sort((a, b) => compareAscii(a.fromCageId, b.fromCageId) || compareAscii(a.toCageId, b.toCageId)),
    defaultTransferCents: raw.defaultTransferCents ?? 25_000,
  };
}

function buildPrepositionNetwork(
  rawInput: PrepositionInput,
  hashPort: HashPort = PURE_HASH_PORT,
): BuiltPrepositionNetwork {
  const normalizedInput = normalizePrepositionInput(rawInput);
  const defaultTransfer = Math.max(0, Math.trunc(normalizedInput.defaultTransferCents ?? 25_000));

  const transferMap = new Map<string, number>();
  for (const tc of normalizedInput.transferCosts) {
    if (!Number.isSafeInteger(tc.transferCents) || tc.transferCents < 0) {
      throw new HotswapError('E_VALIDATION', `Invalid transferCents for ${tc.fromCageId}->${tc.toCageId}`);
    }
    transferMap.set(`${tc.fromCageId}|${tc.toCageId}`, tc.transferCents);
  }

  // I-PREPOS-2: Strictly exclude any unit with pending_intent, reserved, quarantined lot, or NTF >= 2
  const eligibleUnitsByPool = new Map<string, PrepositionSpareUnit[]>();
  for (const u of normalizedInput.units) {
    if (u.pendingIntent !== null && u.pendingIntent !== undefined && u.pendingIntent !== '') continue;
    if (u.reserved) continue;
    if (u.lotQuarantined) continue;
    if ((u.ntfCount ?? 0) >= 2) continue;
    const key = `${u.cageId}|${u.sku}`;
    let list = eligibleUnitsByPool.get(key);
    if (!list) {
      list = [];
      eligibleUnitsByPool.set(key, list);
    }
    list.push(u);
  }

  const demandSlots: Array<{ cageId: string; sku: string; slotRank: number; unfilledCost60: number }> = [];
  for (const dp of normalizedInput.demandPools) {
    const cap = Math.max(0, Math.min(32, Math.trunc(dp.maxSlots)));
    let prevBenefit = Number.POSITIVE_INFINITY;
    for (let s = 1; s <= cap; s++) {
      const tail = poissonTailAtLeast(Math.max(0, dp.expectedDemandMu), s);
      const rawCents = roundHalfUp(dp.shortageCents * tail);
      // Guard non-increasing convexity
      const benefitCents = Math.min(prevBenefit, rawCents);
      prevBenefit = benefitCents;
      if (benefitCents <= 0) break;
      const costBig = 60n * BigInt(benefitCents);
      if (costBig > MAX_COST60_BOUND) {
        throw new HotswapError('E_COST_BOUND', `Preposition shortage cost60 exceeds 2^52 for ${dp.cageId}|${dp.sku}`);
      }
      demandSlots.push({
        cageId: dp.cageId,
        sku: dp.sku,
        slotRank: s,
        unfilledCost60: Number(costBig),
      });
    }
  }

  const nodes: string[] = ['SRC'];
  const srcIndex = 0;

  const demandNodeIdx: number[] = [];
  for (const ds of demandSlots) {
    demandNodeIdx.push(nodes.length);
    nodes.push(`D:${ds.cageId}|${ds.sku}|${ds.slotRank}`);
  }

  const sortedPoolKeys = Array.from(eligibleUnitsByPool.keys()).sort(compareAscii);
  const sourcePools: BuiltPrepositionNetwork['sourcePools'] = [];
  for (const pk of sortedPoolKeys) {
    const [cageId, sku] = pk.split('|') as [string, string];
    const units = eligibleUnitsByPool.get(pk)!;
    const nodeIndex = nodes.length;
    nodes.push(`U:${pk}`);
    sourcePools.push({ poolKey: pk, cageId, sku, nodeIndex, cap: units.length });
  }

  const snkIndex = nodes.length;
  nodes.push('SNK');

  const arcs: McfArcSpec[] = [];

  // 1. SRC -> D_{c,k,s} (cap 1, cost 0)
  for (let i = 0; i < demandSlots.length; i++) {
    arcs.push({
      from: srcIndex,
      to: demandNodeIdx[i]!,
      cap: 1,
      cost: 0,
      kind: 'SRC_F',
      faultIndex: i,
    });
  }

  // 2. D_{c,k,s} -> U_{srcCage,k} (same SKU; cost 0 if same cage, 60*transferCents if cross-cage)
  //    and D_{c,k,s} -> SNK (unfilled arc costing 60 * shortage_benefit(s))
  for (let i = 0; i < demandSlots.length; i++) {
    const ds = demandSlots[i]!;
    const dNode = demandNodeIdx[i]!;
    for (let pi = 0; pi < sourcePools.length; pi++) {
      const sp = sourcePools[pi]!;
      if (sp.sku !== ds.sku) continue;
      const moveCents =
        sp.cageId === ds.cageId
          ? 0
          : (transferMap.get(`${sp.cageId}|${ds.cageId}`) ?? defaultTransfer);
      const costBig = 60n * BigInt(moveCents);
      if (costBig > MAX_COST60_BOUND) {
        throw new HotswapError('E_COST_BOUND', `Transfer cost60 exceeds 2^52 for ${sp.cageId}->${ds.cageId}`);
      }
      arcs.push({
        from: dNode,
        to: sp.nodeIndex,
        cap: 1,
        cost: Number(costBig),
        kind: 'F_B',
        faultIndex: i,
        bucketIndex: pi,
        cageId: sp.cageId,
      });
    }
    arcs.push({
      from: dNode,
      to: snkIndex,
      cap: 1,
      cost: ds.unfilledCost60,
      kind: 'F_EXPEDITE',
      faultIndex: i,
    });
  }

  // 3. U_{srcCage,k} -> SNK (cap = eligible unit count, cost 0)
  for (let pi = 0; pi < sourcePools.length; pi++) {
    const sp = sourcePools[pi]!;
    arcs.push({
      from: sp.nodeIndex,
      to: snkIndex,
      cap: sp.cap,
      cost: 0,
      kind: 'T_SNK',
      bucketIndex: pi,
      cageId: sp.cageId,
      poolKey: sp.poolKey,
    });
  }

  const inputDigest = sha256Hex(canonicalizeJson(normalizedInput), hashPort);
  const networkDigest = sha256Hex(
    canonicalizeJson({
      kind: 'PREPOSITION',
      nodes,
      arcs: arcs.map((a) => [a.from, a.to, a.cap, a.cost]),
    }),
    hashPort,
  );

  return {
    normalizedInput,
    inputDigest,
    networkDigest,
    nodes,
    srcIndex,
    snkIndex,
    arcs,
    demandSlotCount: demandSlots.length,
    eligibleUnitsByPool,
    demandSlots,
    sourcePools,
  };
}

/**
 * Independently verifies a `PrepositionCertificateV1` (`I-PREPOS-1`: typed dispatch strictly
 * reconstructs the `PREPOSITION` network, never `buildMcfNetwork`).
 */
export function verifyPrepositionCertificate(
  cert: PrepositionCertificateV1,
  hashPort: HashPort = PURE_HASH_PORT,
): PrepositionVerificationResult {
  let certSha256 = '0'.repeat(64);
  let canonicalOk = true;
  try {
    certSha256 = sha256Hex(canonicalizeJson(cert), hashPort);
  } catch {
    canonicalOk = false;
  }

  let integersOk =
    canonicalOk &&
    cert.v === 1 &&
    cert.kind === 'PREPOSITION' &&
    cert.units === 'cost60' &&
    Array.isArray(cert.nodes) &&
    cert.nodes.length >= 2 &&
    cert.nodes[0] === 'SRC' &&
    cert.nodes[cert.nodes.length - 1] === 'SNK' &&
    Array.isArray(cert.potentials) &&
    cert.potentials.length === cert.nodes.length &&
    Array.isArray(cert.arcs) &&
    Number.isSafeInteger(cert.flowValue) &&
    cert.flowValue >= 0 &&
    Number.isSafeInteger(cert.objective60);

  const V = Array.isArray(cert.nodes) ? cert.nodes.length : 0;
  const src = 0;
  const snk = V - 1;
  if (integersOk) {
    for (let v = 0; v < V; v++) {
      if (!Number.isSafeInteger(cert.potentials[v])) {
        integersOk = false;
        break;
      }
    }
  }

  let conservationOk = integersOk;
  let objectiveOk = integersOk;
  let residualArcsChecked = 0;
  let maxViolationBig = 0n;

  if (integersOk) {
    const balance = new Array<bigint>(V).fill(0n);
    let computedObjBig = 0n;
    for (let i = 0; i < cert.arcs.length; i++) {
      const tup = cert.arcs[i];
      if (!Array.isArray(tup) || tup.length !== 5) {
        integersOk = false;
        conservationOk = false;
        objectiveOk = false;
        break;
      }
      const [a, b, cap, cost, flow] = tup;
      if (
        !Number.isSafeInteger(a) ||
        !Number.isSafeInteger(b) ||
        !Number.isSafeInteger(cap) ||
        !Number.isSafeInteger(cost) ||
        !Number.isSafeInteger(flow) ||
        a < 0 ||
        a >= V ||
        b < 0 ||
        b >= V ||
        cap < 0 ||
        cost < 0 ||
        flow < 0 ||
        flow > cap
      ) {
        integersOk = false;
        conservationOk = false;
        objectiveOk = false;
        break;
      }
      if (flow > 0) {
        const fBig = BigInt(flow);
        balance[a] = balance[a]! - fBig;
        balance[b] = balance[b]! + fBig;
        computedObjBig += BigInt(cost) * fBig;
      }
      if (a === src && flow !== cap) conservationOk = false;

      const ua = BigInt(cert.potentials[a]!);
      const ub = BigInt(cert.potentials[b]!);
      const cBig = BigInt(cost);
      if (flow < cap) {
        residualArcsChecked++;
        const rcFwd = cBig + ua - ub;
        if (rcFwd < 0n && -rcFwd > maxViolationBig) maxViolationBig = -rcFwd;
      }
      if (flow > 0) {
        residualArcsChecked++;
        const rcRev = -cBig + ub - ua;
        if (rcRev < 0n && -rcRev > maxViolationBig) maxViolationBig = -rcRev;
      }
    }
    if (integersOk) {
      const flowBig = BigInt(cert.flowValue);
      if (balance[src] !== -flowBig || balance[snk] !== flowBig) conservationOk = false;
      for (let v = 1; v < snk; v++) {
        if (balance[v] !== 0n) {
          conservationOk = false;
          break;
        }
      }
      objectiveOk = computedObjBig === BigInt(cert.objective60);
    }
  }

  let networkOk = false;
  try {
    const rebuilt = buildPrepositionNetwork(cert.inputs, hashPort);
    if (
      rebuilt.inputDigest === cert.inputDigest &&
      rebuilt.networkDigest === cert.networkDigest &&
      rebuilt.demandSlotCount === cert.flowValue &&
      rebuilt.nodes.length === cert.nodes.length &&
      rebuilt.arcs.length === cert.arcs.length
    ) {
      let ok = true;
      for (let i = 0; i < rebuilt.nodes.length; i++) {
        if (rebuilt.nodes[i] !== cert.nodes[i]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        for (let i = 0; i < rebuilt.arcs.length; i++) {
          const r = rebuilt.arcs[i]!;
          const c = cert.arcs[i]!;
          if (r.from !== c[0] || r.to !== c[1] || r.cap !== c[2] || r.cost !== c[3]) {
            ok = false;
            break;
          }
        }
      }
      networkOk = ok;
    }
  } catch {
    networkOk = false;
  }

  const maxViolation =
    maxViolationBig > BigInt(Number.MAX_SAFE_INTEGER)
      ? Number.MAX_SAFE_INTEGER
      : Number(maxViolationBig);

  return {
    verified: integersOk && conservationOk && objectiveOk && networkOk && maxViolation === 0,
    kind: 'PREPOSITION',
    maxViolation,
    residualArcsChecked,
    conservationOk,
    objectiveOk,
    networkOk,
    certSha256,
  };
}

/**
 * Computes the certified proactive inter-cage spare rebalancing plan (`X6`).
 */
export function solvePrepositionWave(
  input: PrepositionInput,
  hashPort: HashPort = PURE_HASH_PORT,
): PrepositionPlanResult {
  const net = buildPrepositionNetwork(input, hashPort);

  // Status-quo objective (zero cross-cage transfers): each cage fills its own highest-value demand slots first
  let statusQuoObj60 = 0;
  const localAvail = new Map<string, number>();
  for (const sp of net.sourcePools) localAvail.set(sp.poolKey, sp.cap);
  for (const ds of net.demandSlots) {
    const pk = `${ds.cageId}|${ds.sku}`;
    const rem = localAvail.get(pk) ?? 0;
    if (rem > 0) {
      localAvail.set(pk, rem - 1);
    } else {
      statusQuoObj60 += ds.unfilledCost60;
    }
  }

  // Adapt BuiltPrepositionNetwork shape to invoke canonical SSAP solver
  const solverView = {
    nodes: net.nodes,
    srcIndex: net.srcIndex,
    snkIndex: net.snkIndex,
    arcs: net.arcs,
    eligibleFaults: new Array(net.demandSlotCount),
  } as unknown as BuiltMcfNetwork;

  const raw = solveMcf(solverView);

  const arcs: CertArcTuple[] = net.arcs.map((a, idx) => [
    a.from,
    a.to,
    a.cap,
    a.cost,
    raw.flowPerArc[idx]!,
  ]);

  const certificate: PrepositionCertificateV1 = {
    v: 1,
    kind: 'PREPOSITION',
    units: 'cost60',
    inputDigest: net.inputDigest,
    networkDigest: net.networkDigest,
    inputs: net.normalizedInput,
    nodes: net.nodes.slice(),
    arcs,
    potentials: raw.potentials.slice(),
    flowValue: raw.flowValue,
    objective60: raw.objective60,
  };
  const verification = verifyPrepositionCertificate(certificate, hashPort);

  // Extract cross-cage transfers cleanly (keep-in-place arcs `fromCage === toCage` require no physical move)
  const unitCursorByPool = new Map<string, number>();
  // First allocate keep-in-place units so moved serials are deterministically distinct
  const transferGrouped = new Map<string, { fromCageId: string; toCageId: string; sku: string; count: number; cost60: number }>();

  for (let i = 0; i < net.arcs.length; i++) {
    if (raw.flowPerArc[i]! <= 0) continue;
    const arc = net.arcs[i]!;
    if (arc.kind !== 'F_B') continue;
    const ds = net.demandSlots[arc.faultIndex!]!;
    const sp = net.sourcePools[arc.bucketIndex!]!;
    if (sp.cageId === ds.cageId) {
      unitCursorByPool.set(sp.poolKey, (unitCursorByPool.get(sp.poolKey) ?? 0) + 1);
    }
  }

  for (let i = 0; i < net.arcs.length; i++) {
    if (raw.flowPerArc[i]! <= 0) continue;
    const arc = net.arcs[i]!;
    if (arc.kind !== 'F_B') continue;
    const ds = net.demandSlots[arc.faultIndex!]!;
    const sp = net.sourcePools[arc.bucketIndex!]!;
    if (sp.cageId === ds.cageId) continue;

    const k = `${sp.cageId}|${ds.cageId}|${ds.sku}`;
    const existing = transferGrouped.get(k);
    if (existing) {
      existing.count++;
      existing.cost60 += arc.cost;
    } else {
      transferGrouped.set(k, {
        fromCageId: sp.cageId,
        toCageId: ds.cageId,
        sku: ds.sku,
        count: 1,
        cost60: arc.cost,
      });
    }
  }

  const transfers: PrepositionTransferAction[] = [];
  let totalTransferCost60 = 0;
  for (const k of Array.from(transferGrouped.keys()).sort(compareAscii)) {
    const g = transferGrouped.get(k)!;
    const poolKey = `${g.fromCageId}|${g.sku}`;
    const poolUnits = net.eligibleUnitsByPool.get(poolKey) ?? [];
    const startIdx = unitCursorByPool.get(poolKey) ?? 0;
    const serials = poolUnits.slice(startIdx, startIdx + g.count).map((u) => u.serial);
    unitCursorByPool.set(poolKey, startIdx + g.count);
    totalTransferCost60 += g.cost60;

    transfers.push({
      fromCageId: g.fromCageId,
      toCageId: g.toCageId,
      sku: g.sku,
      count: g.count,
      serials,
      transferCostCents: cost60ToDisplayCents(g.cost60),
    });
  }

  const netSavings60 = Math.max(0, statusQuoObj60 - raw.objective60);
  const netExpectedSavingsCents = cost60ToDisplayCents(netSavings60);
  const totalTransferCostCents = cost60ToDisplayCents(totalTransferCost60);

  const summaryHeadline =
    transfers.length > 0
      ? `Pre-position ${transfers.reduce((a, t) => a + t.count, 0)} spare(s) across ${transfers.length} route(s): spend ${formatCents(totalTransferCostCents)} transfer labor to cut expected lead-time shortage risk by ${formatCents(netExpectedSavingsCents + totalTransferCostCents)} (net ${formatCents(netExpectedSavingsCents)}).`
      : 'Current spare distribution is already certified optimal for forecasted demand (0 transfers recommended).';

  return {
    transfers,
    statusQuoObj60,
    optimalObj60: raw.objective60,
    netExpectedSavingsCents,
    totalTransferCostCents,
    certificate,
    verification,
    forecastDisclaimer:
      'Dual certificate proves exact optimality given the demand forecast (incorporating thermal, lot, and ECC hazard inputs); it does not certify the forecast itself.',
    summaryHeadline,
  };
}
