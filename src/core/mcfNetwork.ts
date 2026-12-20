/**
 * Engine 4 — Canonical Compatibility-Constrained MCF Network Builder (`03_CORE_ENGINES.md` §4.4.1 & §4.4.3).
 *
 * Enforces INV-07 (physical compatibility, bay quarantine withholding, quarantined lot & NTF>=2 exclusion),
 * per-chassis `swapMin(f)` in both `F→B` and `F→SNK` arc formulas, `techCap(c)` on `T:c→SNK`,
 * convex scarcity arcs `P:(c,k)→T:c`, and exact `B <= 2^52` bounds guard (`E_COST_BOUND`).
 */
import { isCompatBitsSatisfied, MAX_COMPAT_BITS } from '../contracts/compat';
import { HotswapError } from '../contracts/errors';
import type {
  BlockedBaySummary,
  SolverCage,
  SolverFault,
  SolverInput,
  SolverUnit,
} from '../contracts/solver';
import { canonicalizeJson } from './jcs';
import { compareAscii, PURE_HASH_PORT, sha256Hex, type HashPort } from './ports';

/** Bounds guard ceiling (`03_CORE_ENGINES.md` §4.4.3): `2^52`. */
export const MAX_COST60_BOUND = 4_503_599_627_370_496n; // 2^52

export const BAY_BLOCKED_HEADLINE = 'Spare withheld: bay quarantined.';

export interface McfUnitBucket {
  nodeId: string;
  nodeIndex: number;
  cageId: string;
  sku: string;
  cooling: SolverUnit['cooling'];
  compatBits: number;
  vbios: number;
  /** Units sorted strictly by `(vbios desc, serial asc)` per `03` §4.4.4. */
  units: SolverUnit[];
}

export interface McfArcSpec {
  from: number;
  to: number;
  cap: number;
  cost: number;
  kind: 'SRC_F' | 'F_B' | 'F_EXPEDITE' | 'B_P' | 'P_T' | 'T_SNK';
  /** Metadata for assignment extraction & greedy baseline (never serialized into cert tuples). */
  faultIndex?: number;
  bucketIndex?: number;
  poolKey?: string;
  cageId?: string;
  etaMin?: number;
}

export interface BuiltMcfNetwork {
  normalizedInput: SolverInput;
  inputDigest: string;
  networkDigest: string;
  nodes: string[];
  srcIndex: number;
  snkIndex: number;
  arcs: McfArcSpec[];
  eligibleFaults: SolverFault[];
  blockedBays: BlockedBaySummary[];
  buckets: McfUnitBucket[];
  cagesById: ReadonlyMap<string, SolverCage>;
  expediteBySku: ReadonlyMap<string, { expediteCents: number; expediteEtaMin: number }>;
  etaMap: ReadonlyMap<string, number>;
  /** Pool key `${cageId}|${sku}` -> nondecreasing `60 * pi_j` arc costs for j=1..parallelCount. */
  poolScarcity60: ReadonlyMap<string, number[]>;
}

/**
 * Canonicalizes `SolverInput` so shuffled input order produces byte-identical digests,
 * networks, flows, and certificates (INV-05, T-MCF-08, T-CORE-DET-01).
 */
export function normalizeSolverInput(input: SolverInput): SolverInput {
  const faults = input.faults
    .slice()
    .sort((a, b) => compareAscii(a.slotPath, b.slotPath));

  const units = input.units
    .slice()
    .sort((a, b) => compareAscii(a.serial, b.serial));

  const cages = input.cages
    .slice()
    .sort((a, b) => compareAscii(a.cageId, b.cageId));

  const eta = input.eta
    .slice()
    .sort((a, b) => compareAscii(a.cageId, b.cageId) || compareAscii(a.rackPath, b.rackPath));

  const scarcity = input.scarcity
    .map((s) => ({
      cageId: s.cageId,
      sku: s.sku,
      piCents: s.piCents.slice(),
    }))
    .sort((a, b) => compareAscii(a.cageId, b.cageId) || compareAscii(a.sku, b.sku));

  const expedite = input.expedite
    .slice()
    .sort((a, b) => compareAscii(a.sku, b.sku));

  const pinned = input.pinned
    .slice()
    .sort((a, b) => compareAscii(a.slotPath, b.slotPath) || compareAscii(a.serial, b.serial));

  return {
    mode: input.mode,
    faults,
    units,
    cages,
    eta,
    scarcity,
    expedite,
    pinned,
  };
}

function assertNonNegSafeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HotswapError('E_VALIDATION', `${label} must be a non-negative safe integer, got ${value}`);
  }
}

export function isUnitCompatibleWithFault(
  unit: Pick<SolverUnit, 'sku' | 'cooling' | 'compatBits' | 'vbios' | 'lotQuarantined' | 'ntfCount'>,
  fault: Pick<SolverFault, 'requiredSku' | 'cooling' | 'compatBits' | 'minVbios' | 'bayOk'>,
): boolean {
  if (!fault.bayOk) return false;
  if (unit.lotQuarantined) return false;
  if (unit.ntfCount >= 2) return false;
  if (unit.sku !== fault.requiredSku) return false;
  if (unit.cooling !== fault.cooling) return false;
  if (!isCompatBitsSatisfied(unit.compatBits, fault.compatBits)) return false;
  if (unit.vbios < fault.minVbios) return false;
  return true;
}

/**
 * Constructs the canonical MCF network (`03_CORE_ENGINES.md` §4.4.3).
 * Used by both the solver AND Level-2 dual certificate re-derivation (server & browser).
 */
export function buildMcfNetwork(
  rawInput: SolverInput,
  hashPort: HashPort = PURE_HASH_PORT,
): BuiltMcfNetwork {
  const normalizedInput = normalizeSolverInput(rawInput);

  // Validate integer constraints & uniqueness on normalized inputs (INV-07, INV-09a)
  const cagesById = new Map<string, SolverCage>();
  for (const c of normalizedInput.cages) {
    if (cagesById.has(c.cageId)) {
      throw new HotswapError('E_VALIDATION', `Duplicate cageId in SolverInput.cages: ${c.cageId}`);
    }
    assertNonNegSafeInt(c.techCap, `cage ${c.cageId} techCap`);
    assertNonNegSafeInt(c.laborCents, `cage ${c.cageId} laborCents`);
    cagesById.set(c.cageId, c);
  }

  const expediteBySku = new Map<string, { expediteCents: number; expediteEtaMin: number }>();
  for (const e of normalizedInput.expedite) {
    if (expediteBySku.has(e.sku)) {
      throw new HotswapError('E_VALIDATION', `Duplicate SKU in SolverInput.expedite: ${e.sku}`);
    }
    assertNonNegSafeInt(e.expediteCents, `expedite ${e.sku} expediteCents`);
    assertNonNegSafeInt(e.expediteEtaMin, `expedite ${e.sku} expediteEtaMin`);
    expediteBySku.set(e.sku, { expediteCents: e.expediteCents, expediteEtaMin: e.expediteEtaMin });
  }

  const etaMap = new Map<string, number>();
  for (const e of normalizedInput.eta) {
    assertNonNegSafeInt(e.etaMin, `eta ${e.cageId}|${e.rackPath}`);
    etaMap.set(`${e.cageId}|${e.rackPath}`, e.etaMin);
  }

  const scarcityByPool = new Map<string, number[]>();
  for (const s of normalizedInput.scarcity) {
    let prev = 0;
    for (let i = 0; i < s.piCents.length; i++) {
      const pi = s.piCents[i]!;
      assertNonNegSafeInt(pi, `scarcity ${s.cageId}|${s.sku}[${i}]`);
      if (pi < prev) {
        throw new HotswapError(
          'E_VALIDATION',
          `Scarcity piCents must be nondecreasing for ${s.cageId}|${s.sku} (index ${i}: ${pi} < ${prev})`,
        );
      }
      prev = pi;
    }
    scarcityByPool.set(`${s.cageId}|${s.sku}`, s.piCents);
  }

  const pinnedSlots = new Set<string>();
  const pinnedSerials = new Set<string>();
  for (const p of normalizedInput.pinned) {
    pinnedSlots.add(p.slotPath);
    pinnedSerials.add(p.serial);
  }

  // Fault eligibility: bayOk && !pinned (enforce unique slotPath & integer bounds)
  const seenFaultSlots = new Set<string>();
  const eligibleFaults: SolverFault[] = [];
  const blockedBays: BlockedBaySummary[] = [];
  for (const f of normalizedInput.faults) {
    if (seenFaultSlots.has(f.slotPath)) {
      throw new HotswapError('E_VALIDATION', `Duplicate slotPath in SolverInput.faults: ${f.slotPath}`);
    }
    seenFaultSlots.add(f.slotPath);
    assertNonNegSafeInt(f.rateCentsHr, `fault ${f.slotPath} rateCentsHr`);
    assertNonNegSafeInt(f.swapMin, `fault ${f.slotPath} swapMin`);
    assertNonNegSafeInt(f.compatBits, `fault ${f.slotPath} compatBits`);
    if (f.compatBits > MAX_COMPAT_BITS) {
      throw new HotswapError('E_VALIDATION', `fault ${f.slotPath} compatBits exceeds 52-bit ceiling`);
    }
    assertNonNegSafeInt(f.minVbios, `fault ${f.slotPath} minVbios`);
    assertNonNegSafeInt(f.observedAtMs, `fault ${f.slotPath} observedAtMs`);
    if (pinnedSlots.has(f.slotPath)) continue;
    if (!f.bayOk) {
      blockedBays.push({ slotPath: f.slotPath, headline: BAY_BLOCKED_HEADLINE });
      continue;
    }
    if (!expediteBySku.has(f.requiredSku)) {
      throw new HotswapError(
        'E_VALIDATION',
        `Missing expedite profile for SKU ${f.requiredSku} (slot ${f.slotPath})`,
      );
    }
    eligibleFaults.push(f);
  }

  // Unit eligibility & bucketing (`INV-07`: !lotQuarantined && ntfCount < 2 && !pinned; unique serial)
  const seenUnitSerials = new Set<string>();
  const bucketMap = new Map<string, Omit<McfUnitBucket, 'nodeIndex'>>();
  for (const u of normalizedInput.units) {
    if (seenUnitSerials.has(u.serial)) {
      throw new HotswapError('E_VALIDATION', `Duplicate serial in SolverInput.units: ${u.serial}`);
    }
    seenUnitSerials.add(u.serial);
    assertNonNegSafeInt(u.compatBits, `unit ${u.serial} compatBits`);
    if (u.compatBits > MAX_COMPAT_BITS) {
      throw new HotswapError('E_VALIDATION', `unit ${u.serial} compatBits exceeds 52-bit ceiling`);
    }
    assertNonNegSafeInt(u.vbios, `unit ${u.serial} vbios`);
    assertNonNegSafeInt(u.ntfCount, `unit ${u.serial} ntfCount`);
    if (u.lotQuarantined || u.ntfCount >= 2 || pinnedSerials.has(u.serial)) continue;
    if (!cagesById.has(u.cageId)) {
      throw new HotswapError('E_VALIDATION', `Unit ${u.serial} references unknown cage ${u.cageId}`);
    }
    const key = `B:${u.cageId}|${u.sku}|${u.cooling}|${u.compatBits}|${u.vbios}`;
    let b = bucketMap.get(key);
    if (!b) {
      b = {
        nodeId: key,
        cageId: u.cageId,
        sku: u.sku,
        cooling: u.cooling,
        compatBits: u.compatBits,
        vbios: u.vbios,
        units: [],
      };
      bucketMap.set(key, b);
    }
    b.units.push(u);
  }

  const sortedBucketKeys = Array.from(bucketMap.keys()).sort(compareAscii);

  // Pool keys P:<cage>|<sku> derived from eligible buckets
  const poolUnitCount = new Map<string, number>();
  for (const key of sortedBucketKeys) {
    const b = bucketMap.get(key)!;
    // Canonical extraction order inside each bucket: (vbios desc, serial asc)
    b.units.sort((a, bUnit) => bUnit.vbios - a.vbios || compareAscii(a.serial, bUnit.serial));
    const poolKey = `${b.cageId}|${b.sku}`;
    poolUnitCount.set(poolKey, (poolUnitCount.get(poolKey) ?? 0) + b.units.length);
  }
  const sortedPoolKeys = Array.from(poolUnitCount.keys()).sort(compareAscii);
  const sortedCageIds = normalizedInput.cages.map((c) => c.cageId);

  // Canonical node list: SRC, F:<slot>, B:<...>, P:<cage>|<sku>, T:<cage>, SNK
  const nodes: string[] = [];
  const srcIndex = 0;
  nodes.push('SRC');

  const faultNodeIdx = new Array<number>(eligibleFaults.length);
  for (let i = 0; i < eligibleFaults.length; i++) {
    faultNodeIdx[i] = nodes.length;
    nodes.push(`F:${eligibleFaults[i]!.slotPath}`);
  }

  const buckets: McfUnitBucket[] = [];
  for (let i = 0; i < sortedBucketKeys.length; i++) {
    const raw = bucketMap.get(sortedBucketKeys[i]!)!;
    const nodeIndex = nodes.length;
    nodes.push(raw.nodeId);
    buckets.push({ ...raw, nodeIndex });
  }

  const poolNodeIdx = new Map<string, number>();
  for (const poolKey of sortedPoolKeys) {
    poolNodeIdx.set(poolKey, nodes.length);
    nodes.push(`P:${poolKey}`);
  }

  const cageNodeIdx = new Map<string, number>();
  for (const cageId of sortedCageIds) {
    cageNodeIdx.set(cageId, nodes.length);
    nodes.push(`T:${cageId}`);
  }

  const snkIndex = nodes.length;
  nodes.push('SNK');

  // Build arcs in strict canonical order & track bounds guard B
  const arcs: McfArcSpec[] = [];
  let sumMaxFaultOutgoing = 0n;

  // 1. SRC -> F:f
  for (let fi = 0; fi < eligibleFaults.length; fi++) {
    arcs.push({
      from: srcIndex,
      to: faultNodeIdx[fi]!,
      cap: 1,
      cost: 0,
      kind: 'SRC_F',
      faultIndex: fi,
    });
  }

  // 2. F:f -> B:b (compatible) and F:f -> SNK (EXPEDITE_RMA)
  for (let fi = 0; fi < eligibleFaults.length; fi++) {
    const f = eligibleFaults[fi]!;
    const fNode = faultNodeIdx[fi]!;
    let maxOut = 0n;

    for (let bi = 0; bi < buckets.length; bi++) {
      const b = buckets[bi]!;
      if (b.sku !== f.requiredSku) continue;
      if (b.cooling !== f.cooling) continue;
      if (!isCompatBitsSatisfied(b.compatBits, f.compatBits)) continue;
      if (b.vbios < f.minVbios) continue;

      const etaMin = etaMap.get(`${b.cageId}|${f.rackPath}`);
      if (etaMin === undefined) continue;

      const cage = cagesById.get(b.cageId)!;
      const costBig =
        BigInt(f.rateCentsHr) * BigInt(etaMin + f.swapMin) + 60n * BigInt(cage.laborCents);
      if (costBig > MAX_COST60_BOUND) {
        throw new HotswapError('E_COST_BOUND', `Arc F:${f.slotPath}->${b.nodeId} cost60 exceeds 2^52`);
      }
      if (costBig > maxOut) maxOut = costBig;

      arcs.push({
        from: fNode,
        to: b.nodeIndex,
        cap: 1,
        cost: Number(costBig),
        kind: 'F_B',
        faultIndex: fi,
        bucketIndex: bi,
        cageId: b.cageId,
        etaMin,
      });
    }

    // F:f -> SNK (EXPEDITE_RMA — guarantees feasibility of flow = F_eligible)
    const exp = expediteBySku.get(f.requiredSku)!;
    const expCostBig =
      60n * BigInt(exp.expediteCents) + BigInt(f.rateCentsHr) * BigInt(exp.expediteEtaMin + f.swapMin);
    if (expCostBig > MAX_COST60_BOUND) {
      throw new HotswapError('E_COST_BOUND', `Expedite arc for ${f.slotPath} cost60 exceeds 2^52`);
    }
    if (expCostBig > maxOut) maxOut = expCostBig;

    arcs.push({
      from: fNode,
      to: snkIndex,
      cap: 1,
      cost: Number(expCostBig),
      kind: 'F_EXPEDITE',
      faultIndex: fi,
      etaMin: exp.expediteEtaMin,
    });

    sumMaxFaultOutgoing += maxOut;
  }

  // 3. B:b -> P:(c,k)
  for (let bi = 0; bi < buckets.length; bi++) {
    const b = buckets[bi]!;
    const poolKey = `${b.cageId}|${b.sku}`;
    arcs.push({
      from: b.nodeIndex,
      to: poolNodeIdx.get(poolKey)!,
      cap: b.units.length,
      cost: 0,
      kind: 'B_P',
      bucketIndex: bi,
      poolKey,
      cageId: b.cageId,
    });
  }

  // 4. P:(c,k) -> T:c (parallel j = 1..min(m, F_eligible), cost = 60 * pi_j)
  const poolScarcity60 = new Map<string, number[]>();
  let maxScarcitySum = 0n;
  for (const poolKey of sortedPoolKeys) {
    const m = poolUnitCount.get(poolKey)!;
    const parallelCount = Math.min(m, eligibleFaults.length);
    const piList = scarcityByPool.get(poolKey) ?? [];
    const pipeIdx = poolKey.indexOf('|');
    const cageId = poolKey.slice(0, pipeIdx);
    const pNode = poolNodeIdx.get(poolKey)!;
    const tNode = cageNodeIdx.get(cageId)!;
    const costs60: number[] = [];

    for (let j = 1; j <= parallelCount; j++) {
      const piCents = piList[j - 1] ?? (piList.length > 0 ? piList[piList.length - 1]! : 0);
      const costBig = 60n * BigInt(piCents);
      if (costBig > MAX_COST60_BOUND) {
        throw new HotswapError('E_COST_BOUND', `Scarcity arc ${poolKey}[${j}] cost60 exceeds 2^52`);
      }
      maxScarcitySum += costBig;
      const costNum = Number(costBig);
      costs60.push(costNum);
      arcs.push({
        from: pNode,
        to: tNode,
        cap: 1,
        cost: costNum,
        kind: 'P_T',
        poolKey,
        cageId,
      });
    }
    poolScarcity60.set(poolKey, costs60);
  }

  // 5. T:c -> SNK (cap = techCap(c), cost = 0)
  for (const cageId of sortedCageIds) {
    const cage = cagesById.get(cageId)!;
    arcs.push({
      from: cageNodeIdx.get(cageId)!,
      to: snkIndex,
      cap: cage.techCap,
      cost: 0,
      kind: 'T_SNK',
      cageId,
    });
  }

  // Bounds guard (`03_CORE_ENGINES.md` §4.4.3): B = Σ_f max outgoing arc cost (and total objective bound) <= 2^52
  if (sumMaxFaultOutgoing > MAX_COST60_BOUND || sumMaxFaultOutgoing + maxScarcitySum > MAX_COST60_BOUND) {
    throw new HotswapError(
      'E_COST_BOUND',
      `MCF cost bound exceeded 2^52 (sumMaxFaultOutgoing=${sumMaxFaultOutgoing.toString()})`,
    );
  }

  const inputDigest = sha256Hex(canonicalizeJson(normalizedInput), hashPort);
  const canonicalNetworkObj = {
    nodes,
    arcs: arcs.map((a) => [a.from, a.to, a.cap, a.cost]),
  };
  const networkDigest = sha256Hex(canonicalizeJson(canonicalNetworkObj), hashPort);

  return {
    normalizedInput,
    inputDigest,
    networkDigest,
    nodes,
    srcIndex,
    snkIndex,
    arcs,
    eligibleFaults,
    blockedBays,
    buckets,
    cagesById,
    expediteBySku,
    etaMap,
    poolScarcity60,
  };
}
