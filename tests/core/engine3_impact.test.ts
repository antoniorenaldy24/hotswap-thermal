import { describe, expect, it } from 'vitest';
import {
  computeFleetImpact,
  computeSlotImpact,
  type ImpactWorld,
} from '../../src/core/impactModel';
import { IMPACT_ASSUMPTION_COPY } from '../../src/core/explain';
import { buildMcfNetwork } from '../../src/core/mcfNetwork';
import { buildSolverInputFromSeedWorld, generateSeedWorld } from '../../src/core/seederModel';

function buildMiniWorld(): ImpactWorld {
  const slots = [];
  const members = [];
  // Two nodes in SYNC_TRAIN J-TRAIN-A (1024 GPUs total, rate 235 c/GPU-hr, restart 15m, ckpt 30m)
  for (const node of ['H1.C1.R01.N01', 'H1.C1.R01.N02']) {
    for (let g = 1; g <= 8; g++) {
      const sp = `${node}.G0${g}`;
      slots.push({ slotPath: sp, nodePath: node });
      members.push({ domainId: 'J-TRAIN-A', slotPath: sp });
      members.push({ domainId: `NVL-${node}`, slotPath: sp });
    }
  }
  // One node in ELASTIC_INF J-INF-C (replica_gpus = 8, rate = 520)
  for (let g = 1; g <= 8; g++) {
    const sp = `H1.C4.R25.N01.G0${g}`;
    slots.push({ slotPath: sp, nodePath: 'H1.C4.R25.N01' });
    members.push({ domainId: 'J-INF-C', slotPath: sp });
  }
  // One unallocated node (8 GPUs, idle rate 100)
  for (let g = 1; g <= 8; g++) {
    slots.push({ slotPath: `H1.C3.R23.N01.G0${g}`, nodePath: 'H1.C3.R23.N01' });
  }

  return {
    slots,
    domains: [
      {
        domainId: 'J-TRAIN-A',
        domainKind: 'SYNC_TRAIN',
        name: 'Train A',
        gpuCount: 1024,
        replicaGpus: 1,
        rateCentsGpuHr: 235,
        ckptIntervalMin: 30,
        restartMin: 15,
      },
      {
        domainId: 'J-INF-C',
        domainKind: 'ELASTIC_INF',
        name: 'Inf C',
        gpuCount: 512,
        replicaGpus: 8,
        rateCentsGpuHr: 520,
        ckptIntervalMin: 30,
        restartMin: 15,
      },
      {
        domainId: 'NVL-H1.C1.R01.N01',
        domainKind: 'NVLINK',
        name: 'NVLink N01',
        gpuCount: 8,
        replicaGpus: 8,
        rateCentsGpuHr: 0,
        ckptIntervalMin: 30,
        restartMin: 15,
      },
    ],
    members,
    idleRateCentsGpuHr: 100,
  };
}

describe('Engine 3 — Capacity-Offline Impact Model (T-IMP-01..05)', () => {
  it('T-IMP-01: reproduces SSOT worked example exactly ($2,406.40/hr & $18.80/hr + $1,203.20)', () => {
    const world = buildMiniWorld();

    const hs = computeSlotImpact(world, 'H1.C1.R01.N01.G01', 'HARD_STALL');
    expect(hs.rateCentsHr).toBe(240_640);
    expect(hs.displayRate).toBe('$2,406.40/hr');
    expect(hs.ckptPenaltyCents).toBe(0);

    const cr = computeSlotImpact(world, 'H1.C1.R01.N01.G01', 'CHECKPOINT_RESTART');
    expect(cr.rateCentsHr).toBe(1_880);
    expect(cr.displayRate).toBe('$18.80/hr');
    expect(cr.ckptPenalty60).toBe(1024 * 235 * 30);
    expect(cr.ckptPenaltyCents).toBe(120_320);
    expect(cr.displayTotal).toBe('$18.80/hr + $1,203.20 one-time restart cost');
  });

  it('T-IMP-02: FRU dedupe counts multiple faulted slots on the same node only once', () => {
    const world = buildMiniWorld();
    const one = computeFleetImpact(world, ['H1.C1.R01.N01.G01'], 'HARD_STALL');
    const twoSameNode = computeFleetImpact(
      world,
      ['H1.C1.R01.N01.G01', 'H1.C1.R01.N01.G04'],
      'HARD_STALL',
    );
    expect(twoSameNode.drainedNodePaths).toEqual(['H1.C1.R01.N01']);
    expect(twoSameNode.totalRateCentsHr).toBe(one.totalRateCentsHr);

    const crTwoSameNode = computeFleetImpact(
      world,
      ['H1.C1.R01.N01.G01', 'H1.C1.R01.N01.G04'],
      'CHECKPOINT_RESTART',
    );
    expect(crTwoSameNode.totalRateCentsHr).toBe(1_880);
    expect(crTwoSameNode.totalCkptPenaltyCents).toBe(120_320);
  });

  it('T-IMP-03: domain uniqueness counts SYNC_TRAIN once across multiple faulted nodes and computes ELASTIC_INF replicas', () => {
    const world = buildMiniWorld();
    const twoNodesSameSync = computeFleetImpact(
      world,
      ['H1.C1.R01.N01.G01', 'H1.C1.R01.N02.G08'],
      'HARD_STALL',
    );
    expect(twoNodesSameSync.drainedNodePaths.length).toBe(2);
    expect(twoNodesSameSync.totalRateCentsHr).toBe(240_640); // counted ONCE!

    // In CHECKPOINT_RESTART, both nodes lose capacity (16 GPUs * 235 = 3,760), ckptPenalty still ONCE
    const crTwoNodes = computeFleetImpact(
      world,
      ['H1.C1.R01.N01.G01', 'H1.C1.R01.N02.G08'],
      'CHECKPOINT_RESTART',
    );
    expect(crTwoNodes.totalRateCentsHr).toBe(16 * 235);
    expect(crTwoNodes.totalCkptPenaltyCents).toBe(120_320);

    // ELASTIC_INF: 8 drained GPUs / replica_gpus=8 = 1 replica * 8 * 520 = 4,160 c/hr
    const elastic = computeSlotImpact(world, 'H1.C4.R25.N01.G03', 'HARD_STALL');
    expect(elastic.rateCentsHr).toBe(4_160);
  });

  it('T-IMP-04: mode switch changes MCF arc costs solely by rate(f) (ckptPenalty excluded from arcs)', () => {
    const seedWorld = generateSeedWorld({ profile: 'S' });
    const inHs = buildSolverInputFromSeedWorld(seedWorld, 'HARD_STALL');
    const inCr = buildSolverInputFromSeedWorld(seedWorld, 'CHECKPOINT_RESTART');
    const netHs = buildMcfNetwork(inHs);
    const netCr = buildMcfNetwork(inCr);

    expect(netHs.arcs.length).toBe(netCr.arcs.length);
    for (let i = 0; i < netHs.arcs.length; i++) {
      const aHs = netHs.arcs[i]!;
      const aCr = netCr.arcs[i]!;
      expect(aHs.kind).toBe(aCr.kind);
      if (aHs.kind === 'F_B' || aHs.kind === 'F_EXPEDITE') {
        const fHs = netHs.eligibleFaults[aHs.faultIndex!]!;
        const fCr = netCr.eligibleFaults[aCr.faultIndex!]!;
        const deltaRate = fHs.rateCentsHr - fCr.rateCentsHr;
        const duration = (aHs.etaMin ?? 0) + fHs.swapMin;
        expect(aHs.cost - aCr.cost).toBe(deltaRate * duration);
      } else {
        expect(aHs.cost).toBe(aCr.cost);
      }
    }
  });

  it('T-IMP-05: handles unallocated idleRate and emits verbatim assumption copy + INV-15 explain', () => {
    const world = buildMiniWorld();
    const unalloc = computeSlotImpact(world, 'H1.C3.R23.N01.G02', 'HARD_STALL');
    expect(unalloc.rateCentsHr).toBe(8 * 100);
    expect(unalloc.assumptions).toBe(IMPACT_ASSUMPTION_COPY);

    const fleet = computeFleetImpact(world, ['H1.C3.R23.N01.G02'], 'CHECKPOINT_RESTART');
    expect(fleet.explain.metricId).toBe('capacity_offline');
    expect(fleet.explain.assumptions[0]).toBe(IMPACT_ASSUMPTION_COPY);
  });
});
