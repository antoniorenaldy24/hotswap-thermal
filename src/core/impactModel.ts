/**
 * Engine 3 — Transparent Capacity-Offline Impact Model (`03_CORE_ENGINES.md` §4.3, INV-15).
 *
 * Exact integer arithmetic in cents/hr and cost60 (1/60-cent integer units).
 * Supports both `HARD_STALL` and `CHECKPOINT_RESTART` modes, FRU node drain deduplication,
 * and job-domain uniqueness.
 */
import type { DomainKind, SpareCapMode } from '../contracts/enums';
import {
  cost60ToDisplayCents,
  explainCapacityOffline,
  formatCents,
  formatCentsPerHr,
  IMPACT_ASSUMPTION_COPY,
  type ExplainSpec,
} from './explain';
import { compareAscii } from './ports';

export const DEFAULT_IDLE_RATE_CENTS_GPU_HR = 100;

export interface ImpactSlot {
  slotPath: string;
  nodePath: string;
}

export interface ImpactJobDomain {
  domainId: string;
  domainKind: DomainKind;
  name: string;
  gpuCount: number;
  replicaGpus: number;
  rateCentsGpuHr: number;
  ckptIntervalMin: number;
  restartMin: number;
}

export interface ImpactDomainMember {
  domainId: string;
  slotPath: string;
}

export interface ImpactWorld {
  slots: readonly ImpactSlot[];
  domains: readonly ImpactJobDomain[];
  members: readonly ImpactDomainMember[];
  idleRateCentsGpuHr?: number;
}

export interface SlotImpactResult {
  slotPath: string;
  nodePath: string;
  mode: SpareCapMode;
  drainedSlots: string[];
  rateCentsHr: number;
  ckptPenalty60: number;
  ckptPenaltyCents: number;
  displayRate: string;
  displayTotal: string;
  touchedSyncDomainIds: string[];
  touchedElasticDomainIds: string[];
  unallocatedSlotCount: number;
  assumptions: string;
}

export interface FleetImpactResult {
  mode: SpareCapMode;
  faultedSlotCount: number;
  drainedNodePaths: string[];
  drainedSlotCount: number;
  totalRateCentsHr: number;
  totalCkptPenalty60: number;
  totalCkptPenaltyCents: number;
  displayHeadline: string;
  touchedSyncDomainIds: string[];
  touchedElasticDomainIds: string[];
  unallocatedDrainedGpus: number;
  explain: ExplainSpec;
}

interface IndexedImpactWorld {
  idleRate: number;
  slotByPath: Map<string, ImpactSlot>;
  slotsByNode: Map<string, ImpactSlot[]>;
  domainById: Map<string, ImpactJobDomain>;
  /** Maps slotPath -> job domain (SYNC_TRAIN or ELASTIC_INF only; NVLINK ignored for rate). */
  jobDomainBySlot: Map<string, ImpactJobDomain>;
}

function indexImpactWorld(world: ImpactWorld): IndexedImpactWorld {
  const idleRate = world.idleRateCentsGpuHr ?? DEFAULT_IDLE_RATE_CENTS_GPU_HR;
  const slotByPath = new Map<string, ImpactSlot>();
  const slotsByNode = new Map<string, ImpactSlot[]>();

  const sortedSlots = world.slots.slice().sort((a, b) => compareAscii(a.slotPath, b.slotPath));
  for (const s of sortedSlots) {
    slotByPath.set(s.slotPath, s);
    let arr = slotsByNode.get(s.nodePath);
    if (!arr) {
      arr = [];
      slotsByNode.set(s.nodePath, arr);
    }
    arr.push(s);
  }

  const domainById = new Map<string, ImpactJobDomain>();
  for (const d of world.domains) {
    domainById.set(d.domainId, d);
  }

  const jobDomainBySlot = new Map<string, ImpactJobDomain>();
  const sortedMembers = world.members
    .slice()
    .sort((a, b) => compareAscii(a.slotPath, b.slotPath) || compareAscii(a.domainId, b.domainId));
  for (const m of sortedMembers) {
    const dom = domainById.get(m.domainId);
    if (!dom || dom.domainKind === 'NVLINK') continue;
    jobDomainBySlot.set(m.slotPath, dom);
  }

  return { idleRate, slotByPath, slotsByNode, domainById, jobDomainBySlot };
}

/**
 * Exact integer cost60 calculation for `J.gpu_count * J.rate * (J.restart_min + J.ckpt_interval_min / 2)`.
 * Using `(2 * restart_min + ckpt_interval_min)` divided by 2 with half-up rounding if odd.
 */
function syncDomainCkptPenalty60(dom: ImpactJobDomain): number {
  const twiceMinutes = 2 * dom.restartMin + dom.ckptIntervalMin;
  const num = dom.gpuCount * dom.rateCentsGpuHr * twiceMinutes;
  return Math.floor((num + 1) / 2);
}

/**
 * Computes single-slot impact `rate(s)` and one-time `ckptPenalty(s)` (`03_CORE_ENGINES.md` §4.3).
 * Used per-fault as `rateCentsHr` in MCF arc costs (where `ckptPenalty` is excluded from arcs
 * because it is independent of spare choice and cannot change the argmin).
 */
export function computeSlotImpact(
  world: ImpactWorld,
  slotPath: string,
  mode: SpareCapMode,
): SlotImpactResult {
  const idx = indexImpactWorld(world);
  const slot = idx.slotByPath.get(slotPath);
  if (!slot) {
    throw new RangeError(`Unknown slotPath in impact model: ${slotPath}`);
  }

  const drained = idx.slotsByNode.get(slot.nodePath) ?? [slot];
  const syncDomains = new Map<string, ImpactJobDomain>();
  const elasticCounts = new Map<string, { dom: ImpactJobDomain; slots: number }>();
  let unallocatedSlotCount = 0;
  let maxJobRate = -1;

  for (const q of drained) {
    const dom = idx.jobDomainBySlot.get(q.slotPath);
    if (!dom) {
      unallocatedSlotCount++;
      continue;
    }
    if (dom.rateCentsGpuHr > maxJobRate) {
      maxJobRate = dom.rateCentsGpuHr;
    }
    if (dom.domainKind === 'SYNC_TRAIN') {
      syncDomains.set(dom.domainId, dom);
    } else if (dom.domainKind === 'ELASTIC_INF') {
      const entry = elasticCounts.get(dom.domainId);
      if (entry) {
        entry.slots++;
      } else {
        elasticCounts.set(dom.domainId, { dom, slots: 1 });
      }
    }
  }

  let rateCentsHr = 0;
  let ckptPenalty60 = 0;

  if (mode === 'HARD_STALL') {
    for (const dom of syncDomains.values()) {
      rateCentsHr += dom.gpuCount * dom.rateCentsGpuHr;
    }
    for (const { dom, slots } of elasticCounts.values()) {
      const replicaGpus = Math.max(1, dom.replicaGpus);
      const replicasTouched = Math.ceil(slots / replicaGpus);
      rateCentsHr += replicasTouched * replicaGpus * dom.rateCentsGpuHr;
    }
    rateCentsHr += unallocatedSlotCount * idx.idleRate;
  } else {
    const capacityRate = maxJobRate >= 0 ? maxJobRate : idx.idleRate;
    rateCentsHr = drained.length * capacityRate;
    for (const dom of syncDomains.values()) {
      ckptPenalty60 += syncDomainCkptPenalty60(dom);
    }
  }

  const ckptPenaltyCents = cost60ToDisplayCents(ckptPenalty60);
  const displayRate = formatCentsPerHr(rateCentsHr);
  const displayTotal =
    mode === 'CHECKPOINT_RESTART' && ckptPenaltyCents > 0
      ? `${displayRate} + ${formatCents(ckptPenaltyCents)} one-time restart cost`
      : displayRate;

  return {
    slotPath,
    nodePath: slot.nodePath,
    mode,
    drainedSlots: drained.map((s) => s.slotPath),
    rateCentsHr,
    ckptPenalty60,
    ckptPenaltyCents,
    displayRate,
    displayTotal,
    touchedSyncDomainIds: Array.from(syncDomains.keys()).sort(compareAscii),
    touchedElasticDomainIds: Array.from(elasticCounts.keys()).sort(compareAscii),
    unallocatedSlotCount,
    assumptions: IMPACT_ASSUMPTION_COPY,
  };
}

/**
 * Computes fleet-level `Capacity Offline Until Healthy` headline KPI across all faulted,
 * non-verified slots (`03_CORE_ENGINES.md` §4.3).
 *
 * Guarantees:
 * - FRU deduplication: multiple faulted slots on the same node drain that node once.
 * - Domain uniqueness: each touched SYNC_TRAIN job domain is counted once even across multiple drained nodes.
 */
export function computeFleetImpact(
  world: ImpactWorld,
  faultedSlotPaths: readonly string[],
  mode: SpareCapMode,
): FleetImpactResult {
  const idx = indexImpactWorld(world);
  const uniqueSlots = Array.from(new Set(faultedSlotPaths)).sort(compareAscii);

  const drainedNodeSet = new Set<string>();
  for (const sp of uniqueSlots) {
    const slot = idx.slotByPath.get(sp);
    if (!slot) {
      throw new RangeError(`Unknown faulted slotPath in impact model: ${sp}`);
    }
    drainedNodeSet.add(slot.nodePath);
  }
  const drainedNodePaths = Array.from(drainedNodeSet).sort(compareAscii);

  const syncDomains = new Map<string, ImpactJobDomain>();
  const elasticCounts = new Map<string, { dom: ImpactJobDomain; slots: number }>();
  let unallocatedDrainedGpus = 0;
  let drainedSlotCount = 0;
  let checkpointRateSum = 0;

  for (const nodePath of drainedNodePaths) {
    const nodeSlots = idx.slotsByNode.get(nodePath) ?? [];
    drainedSlotCount += nodeSlots.length;
    let nodeMaxJobRate = -1;

    for (const q of nodeSlots) {
      const dom = idx.jobDomainBySlot.get(q.slotPath);
      if (!dom) {
        unallocatedDrainedGpus++;
        continue;
      }
      if (dom.rateCentsGpuHr > nodeMaxJobRate) {
        nodeMaxJobRate = dom.rateCentsGpuHr;
      }
      if (dom.domainKind === 'SYNC_TRAIN') {
        syncDomains.set(dom.domainId, dom);
      } else if (dom.domainKind === 'ELASTIC_INF') {
        const entry = elasticCounts.get(dom.domainId);
        if (entry) {
          entry.slots++;
        } else {
          elasticCounts.set(dom.domainId, { dom, slots: 1 });
        }
      }
    }

    const capRate = nodeMaxJobRate >= 0 ? nodeMaxJobRate : idx.idleRate;
    checkpointRateSum += nodeSlots.length * capRate;
  }

  let totalRateCentsHr = 0;
  let totalCkptPenalty60 = 0;

  if (mode === 'HARD_STALL') {
    for (const dom of syncDomains.values()) {
      totalRateCentsHr += dom.gpuCount * dom.rateCentsGpuHr;
    }
    for (const { dom, slots } of elasticCounts.values()) {
      const replicaGpus = Math.max(1, dom.replicaGpus);
      const replicasTouched = Math.ceil(slots / replicaGpus);
      totalRateCentsHr += replicasTouched * replicaGpus * dom.rateCentsGpuHr;
    }
    totalRateCentsHr += unallocatedDrainedGpus * idx.idleRate;
  } else {
    totalRateCentsHr = checkpointRateSum;
    for (const dom of syncDomains.values()) {
      totalCkptPenalty60 += syncDomainCkptPenalty60(dom);
    }
  }

  const totalCkptPenaltyCents = cost60ToDisplayCents(totalCkptPenalty60);
  const baseHeadline = formatCentsPerHr(totalRateCentsHr);
  const displayHeadline =
    mode === 'CHECKPOINT_RESTART' && totalCkptPenaltyCents > 0
      ? `${baseHeadline} + ${formatCents(totalCkptPenaltyCents)} one-time restart cost`
      : baseHeadline;

  const touchedSyncDomainIds = Array.from(syncDomains.keys()).sort(compareAscii);
  const touchedElasticDomainIds = Array.from(elasticCounts.keys()).sort(compareAscii);

  const explain = explainCapacityOffline({
    mode,
    totalRateCentsHr,
    ckptPenaltyCents: totalCkptPenaltyCents,
    drainedNodes: drainedNodePaths.length,
    syncJobCount: touchedSyncDomainIds.length,
    elasticJobCount: touchedElasticDomainIds.length,
    unallocatedDrainedGpus,
    idleRateCentsGpuHr: idx.idleRate,
  });

  return {
    mode,
    faultedSlotCount: uniqueSlots.length,
    drainedNodePaths,
    drainedSlotCount,
    totalRateCentsHr,
    totalCkptPenalty60,
    totalCkptPenaltyCents,
    displayHeadline,
    touchedSyncDomainIds,
    touchedElasticDomainIds,
    unallocatedDrainedGpus,
    explain,
  };
}
