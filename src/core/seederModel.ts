/**
 * Pure Deterministic Demo World Seeder Model (`02_DATA_STATE_CONCURRENCY.md` §3.6, INV-05, INV-12, T-DEMO-01/04).
 *
 * Generates Profile S (2,048 GPUs, default seed `20261222`) and Profile L (16,384 GPUs, 8 halls H1..H8)
 * using integer-only `xoshiro128**` seeded by `splitmix32(seed)`.
 * Every generated row carries `demoBatchId` and produces a canonical `worldDigest`.
 */
import { COMPAT_MASK } from '../contracts/compat';
import type {
  BayState,
  CoolingClass,
  DomainKind,
  FaultAxis,
  FaultPolicy,
  RmaState,
  SerialState,
  SlotState,
  SpareCapMode,
} from '../contracts/enums';
import type { SolverInput } from '../contracts/solver';
import type { LedgerDriftRow, SnapshotDriftRow } from './driftReconciler';
import {
  computeLotPosterior,
  countLotObservations,
  type LotPosteriorResult,
  type LotUnitObservation,
} from './hazardEngine';
import {
  computeSlotImpact,
  DEFAULT_IDLE_RATE_CENTS_GPU_HR,
  type ImpactWorld,
} from './impactModel';
import { canonicalizeJson } from './jcs';
import { compareAscii, PURE_HASH_PORT, sha256Hex, type HashPort } from './ports';
import { createXoshiro128StarStar, DEFAULT_DEMO_SEED } from './prng';
import { computeScarcityCurve } from './scarcity';

export type SeedProfile = 'S' | 'L';

export const HERO_BAD_BAY_SLOT = 'H1.C2.R12.N03.G04';
export const HERO_LEMON_SLOT = 'H1.C3.R19.N05.G02';
export const HERO_LEMON_LINEAGE_ID = 'L-0007';
export const HERO_BAD_LOT_ID = 'LOT-H200-2609B';
export const DEFAULT_SEED_NOW_MS = 1_766_400_000_000; // 2025-12-22T10:40:00Z deterministic default

const HGX_PCI_BUSES = [
  '0000:1b:00.0',
  '0000:3b:00.0',
  '0000:5b:00.0',
  '0000:7b:00.0',
  '0000:9b:00.0',
  '0000:bb:00.0',
  '0000:db:00.0',
  '0000:fb:00.0',
] as const;

export interface SeedChassisProfile {
  chassisType: string;
  gpusPerNode: number;
  fruBlastGpus: number;
  swapMin: number;
  coolingClass: CoolingClass;
  demoBatchId: string;
}

export interface SeedSkuProfile {
  skuClass: string;
  leadTimeDays: number;
  expediteCents: number;
  expediteEtaMin: number;
  lambdaPriorFail: number;
  lambdaPriorGpuDays: number;
  demoBatchId: string;
}

export interface SeedSpareCage {
  cageId: string;
  siteCode: string;
  hall: string;
  projectKey: string;
  techCapSwaps: number;
  laborCents: number;
  demoBatchId: string;
}

export interface SeedCageEta {
  cageId: string;
  rackPath: string;
  etaMin: number;
  demoBatchId: string;
}

export interface SeedTopoSlot {
  slotPath: string;
  nodePath: string;
  rackPath: string;
  hall: string;
  rowCode: string;
  gpuIndex: number;
  chassisType: string;
  coolingClass: CoolingClass;
  requiredSku: string;
  compatBits: number;
  minVbiosInt: number;
  homeCageId: string;
  installedSn: string | null;
  slotState: SlotState;
  bayState: BayState;
  bayClearedAt: number;
  bayReason: string | null;
  demoBatchId: string;
}

export interface SeedNodePciMap {
  nodePath: string;
  pciBusId: string;
  gpuIndex: number;
  slotPath: string;
  demoBatchId: string;
}

export interface SeedHostAlias {
  hostname: string;
  nodePath: string;
  demoBatchId: string;
}

export interface SeedJobDomain {
  domainId: string;
  domainKind: DomainKind;
  name: string;
  gpuCount: number;
  replicaGpus: number;
  rateCentsGpuHr: number;
  ckptIntervalMin: number;
  restartMin: number;
  demoBatchId: string;
}

export interface SeedDomainMember {
  domainId: string;
  slotPath: string;
  jobMarker: 1 | null;
  demoBatchId: string;
}

export interface SeedSerialUnit {
  serial: string;
  gpuUuid: string;
  skuClass: string;
  lotId: string;
  vbiosInt: number;
  coolingClass: CoolingClass;
  compatBits: number;
  locationRef: string;
  state: SerialState;
  lineageId: string;
  generation: number;
  ntfCount: number;
  firstInstallAt: number;
  demoBatchId: string;
}

export interface SeedFaultEvent {
  slotPath: string;
  serial: string | null;
  signalCode: string;
  xidCode: number | null;
  axis: FaultAxis;
  policy: FaultPolicy;
  observedAtMs: number;
  rawExcerpt: string;
  isHistorical: boolean;
  demoBatchId: string;
}

export interface SeedRmaCase {
  rmaId: string;
  serial: string;
  lineageId: string;
  state: RmaState;
  faultAxis: FaultAxis;
  oemRmaRef: string | null;
  replacementSerial: string | null;
  openedAtMs: number;
  closedAtMs: number;
  demoBatchId: string;
}

export interface SeedWorldModel {
  seed: number;
  profile: SeedProfile;
  demoBatchId: string;
  nowMs: number;
  chassisProfiles: SeedChassisProfile[];
  skuProfiles: SeedSkuProfile[];
  cages: SeedSpareCage[];
  etas: SeedCageEta[];
  slots: SeedTopoSlot[];
  pciMaps: SeedNodePciMap[];
  hostAliases: SeedHostAlias[];
  domains: SeedJobDomain[];
  domainMembers: SeedDomainMember[];
  serialUnits: SeedSerialUnit[];
  faultEvents: SeedFaultEvent[];
  rmaCases: SeedRmaCase[];
  lotHealths: LotPosteriorResult[];
  netboxSnapshot: SnapshotDriftRow[];
  telemetrySnapshot: SnapshotDriftRow[];
  telemetryCoveredNodes: string[];
  worldDigest: string;
}

const ROW_SPEC = {
  C1: {
    chassisType: 'HGX-H100-8GPU',
    skuClass: 'H100-SXM5-80G',
    skuShort: 'H100',
    coolingClass: 'AIR' as CoolingClass,
    compatBits:
      COMPAT_MASK.NVLINK_GEN4 |
      COMPAT_MASK.SXM5_HGX_REV_A |
      COMPAT_MASK.AIR_HEATSINK_STANDARD |
      COMPAT_MASK.POWER_700W,
    minVbiosInt: 960010,
    homeCageSuffix: 'SPC-A',
    rackStart: 1,
    rackEnd: 8,
  },
  C2: {
    chassisType: 'HGX-H100-8GPU',
    skuClass: 'H100-SXM5-80G',
    skuShort: 'H100',
    coolingClass: 'AIR' as CoolingClass,
    compatBits:
      COMPAT_MASK.NVLINK_GEN4 |
      COMPAT_MASK.SXM5_HGX_REV_A |
      COMPAT_MASK.AIR_HEATSINK_STANDARD |
      COMPAT_MASK.POWER_700W,
    minVbiosInt: 960010,
    homeCageSuffix: 'SPC-B',
    rackStart: 9,
    rackEnd: 16,
  },
  C3: {
    chassisType: 'HGX-H200-8GPU',
    skuClass: 'H200-SXM5-141G',
    skuShort: 'H200',
    coolingClass: 'AIR' as CoolingClass,
    compatBits:
      COMPAT_MASK.NVLINK_GEN4 |
      COMPAT_MASK.SXM5_HGX_REV_B |
      COMPAT_MASK.AIR_HEATSINK_STANDARD |
      COMPAT_MASK.POWER_700W,
    minVbiosInt: 960020,
    homeCageSuffix: 'SPC-C',
    rackStart: 17,
    rackEnd: 24,
  },
  C4: {
    chassisType: 'HGX-B200-8GPU-LC',
    skuClass: 'B200-SXM-LC',
    skuShort: 'B200',
    coolingClass: 'LIQUID_CDU' as CoolingClass,
    compatBits:
      COMPAT_MASK.NVLINK_GEN5 |
      COMPAT_MASK.SXM6_BLACKWELL |
      COMPAT_MASK.LIQUID_DIRECT_COLDPLATE_V1 |
      COMPAT_MASK.POWER_1200W,
    minVbiosInt: 970010,
    homeCageSuffix: 'SPC-D',
    rackStart: 25,
    rackEnd: 32,
  },
} as const;

const ROWS = ['C1', 'C2', 'C3', 'C4'] as const;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function pad5(n: number): string {
  return String(n).padStart(5, '0');
}

function makeUuid(prng: ReturnType<typeof createXoshiro128StarStar>): string {
  const hex = (n: number) => n.toString(16).padStart(8, '0');
  const a = hex(prng.nextU32());
  const b = hex(prng.nextU32());
  const c = hex(prng.nextU32());
  const d = hex(prng.nextU32());
  return `GPU-${a}-${b.slice(0, 4)}-${b.slice(4)}-${c.slice(0, 4)}-${c.slice(4)}${d.slice(0, 4)}`;
}

export function generateSeedWorld(
  params: {
    seed?: number;
    profile?: SeedProfile;
    demoBatchId?: string;
    nowMs?: number;
    opsProjectKey?: string;
  } = {},
  hashPort: HashPort = PURE_HASH_PORT,
): SeedWorldModel {
  const seed = (params.seed ?? DEFAULT_DEMO_SEED) >>> 0;
  const profile: SeedProfile = params.profile ?? 'S';
  const demoBatchId = params.demoBatchId ?? `demo-${profile.toLowerCase()}-${seed}`;
  const nowMs = params.nowMs ?? DEFAULT_SEED_NOW_MS;
  const projectKey = params.opsProjectKey ?? 'OPS';
  const prng = createXoshiro128StarStar(seed);

  const hallCount = profile === 'L' ? 8 : 1;
  const halls = Array.from({ length: hallCount }, (_, i) => `H${i + 1}`);

  const chassisProfiles: SeedChassisProfile[] = [
    { chassisType: 'HGX-H100-8GPU', gpusPerNode: 8, fruBlastGpus: 8, swapMin: 120, coolingClass: 'AIR', demoBatchId },
    { chassisType: 'HGX-H200-8GPU', gpusPerNode: 8, fruBlastGpus: 8, swapMin: 120, coolingClass: 'AIR', demoBatchId },
    { chassisType: 'HGX-B200-8GPU-LC', gpusPerNode: 8, fruBlastGpus: 8, swapMin: 120, coolingClass: 'LIQUID_CDU', demoBatchId },
  ];

  // Calibrated fleet Gamma-Poisson failure priors reflecting realistic AI cluster annualized turnover
  // so operational spare cover days sit in realistic 25–45d scarcity windows (not 880d–1390d) (`X5`).
  const skuProfiles: SeedSkuProfile[] = [
    {
      skuClass: 'H100-SXM5-80G',
      leadTimeDays: 14,
      expediteCents: 450_000,
      expediteEtaMin: 1440,
      lambdaPriorFail: 175,
      lambdaPriorGpuDays: 4000,
      demoBatchId,
    },
    {
      skuClass: 'H200-SXM5-141G',
      leadTimeDays: 21,
      expediteCents: 650_000,
      expediteEtaMin: 1440,
      lambdaPriorFail: 48,
      lambdaPriorGpuDays: 4000,
      demoBatchId,
    },
    {
      skuClass: 'B200-SXM-LC',
      leadTimeDays: 28,
      expediteCents: 850_000,
      expediteEtaMin: 1440,
      lambdaPriorFail: 68,
      lambdaPriorGpuDays: 4000,
      demoBatchId,
    },
  ];

  const cages: SeedSpareCage[] = [];
  const etas: SeedCageEta[] = [];
  const slots: SeedTopoSlot[] = [];
  const pciMaps: SeedNodePciMap[] = [];
  const hostAliases: SeedHostAlias[] = [];
  const domains: SeedJobDomain[] = [];
  const domainMembers: SeedDomainMember[] = [];
  const serialUnits: SeedSerialUnit[] = [];
  const faultEvents: SeedFaultEvent[] = [];
  const rmaCases: SeedRmaCase[] = [];

  const cageIdFor = (hall: string, suffix: string) => (hall === 'H1' ? suffix : `${hall}-${suffix}`);

  let h100Counter = 1;
  let h200Counter = 1;
  let b200Counter = 1;
  let b200AirCounter = 1;
  let lineageCounter = 100;

  const nextSerial = (skuShort: 'H100' | 'H200' | 'B200' | 'B200A'): string => {
    if (skuShort === 'H100') return `DEMO-H100-${pad5(h100Counter++)}`;
    if (skuShort === 'H200') return `DEMO-H200-${pad5(h200Counter++)}`;
    if (skuShort === 'B200') return `DEMO-B200-${pad5(b200Counter++)}`;
    return `DEMO-B200A-${pad5(b200AirCounter++)}`;
  };

  const healthyLotBySku: Record<string, readonly string[]> = {
    'H100-SXM5-80G': ['LOT-H100-2510A', 'LOT-H100-2511A', 'LOT-H100-2601A'],
    'H200-SXM5-141G': ['LOT-H200-2604A', 'LOT-H200-2606A'],
    'B200-SXM-LC': ['LOT-B200-2607A', 'LOT-B200-2608A'],
  };

  let badLotInstalledAssigned = 0;

  for (const hall of halls) {
    // 5 cages per hall (H1 uses exact canonical names SPC-A/B/C/D/Z)
    const hallCages: Array<{ id: string; rowIdx: number; cap: number }> = [
      { id: cageIdFor(hall, 'SPC-A'), rowIdx: 0, cap: 2 },
      { id: cageIdFor(hall, 'SPC-B'), rowIdx: 1, cap: 2 },
      { id: cageIdFor(hall, 'SPC-C'), rowIdx: 2, cap: 1 },
      { id: cageIdFor(hall, 'SPC-D'), rowIdx: 3, cap: 2 },
      { id: cageIdFor(hall, 'SPC-Z'), rowIdx: -1, cap: 4 },
    ];

    for (const c of hallCages) {
      cages.push({
        cageId: c.id,
        siteCode: 'SJC1',
        hall,
        projectKey,
        techCapSwaps: c.cap,
        laborCents: 18_000,
        demoBatchId,
      });
    }

    // Job domains for this hall
    const domTrainA = hall === 'H1' ? 'J-TRAIN-A' : `${hall}-J-TRAIN-A`;
    const domTrainB = hall === 'H1' ? 'J-TRAIN-B' : `${hall}-J-TRAIN-B`;
    const domInfC = hall === 'H1' ? 'J-INF-C' : `${hall}-J-INF-C`;

    domains.push(
      {
        domainId: domTrainA,
        domainKind: 'SYNC_TRAIN',
        name: `${domTrainA} Frontier Pretrain`,
        gpuCount: 1024,
        replicaGpus: 1,
        rateCentsGpuHr: 235,
        ckptIntervalMin: 30,
        restartMin: 15,
        demoBatchId,
      },
      {
        domainId: domTrainB,
        domainKind: 'SYNC_TRAIN',
        name: `${domTrainB} Reasoning RL`,
        gpuCount: 384,
        replicaGpus: 1,
        rateCentsGpuHr: 330,
        ckptIntervalMin: 30,
        restartMin: 15,
        demoBatchId,
      },
      {
        domainId: domInfC,
        domainKind: 'ELASTIC_INF',
        name: `${domInfC} Serving Fleet`,
        gpuCount: 512,
        replicaGpus: 8,
        rateCentsGpuHr: 520,
        ckptIntervalMin: 30,
        restartMin: 15,
        demoBatchId,
      },
    );

    for (let rIdx = 0; rIdx < ROWS.length; rIdx++) {
      const rowCode = ROWS[rIdx]!;
      const spec = ROW_SPEC[rowCode];
      const homeCageId = cageIdFor(hall, spec.homeCageSuffix);

      for (let rackNum = spec.rackStart; rackNum <= spec.rackEnd; rackNum++) {
        const rackCode = `R${pad2(rackNum)}`;
        const rackPath = `${hall}.${rowCode}.${rackCode}`;

        // Populate ETAs from all 5 cages in this hall to this rack
        for (const c of hallCages) {
          let etaMin: number;
          if (c.rowIdx === -1) {
            // Central SPC-Z: 90..180 min
            etaMin = 120 + prng.nextInt(51); // 120..170 min (inside 90..180)
          } else if (c.rowIdx === rIdx) {
            // Local row cage: 12..20 min
            etaMin = 12 + prng.nextInt(9);
          } else {
            const dist = Math.abs(c.rowIdx - rIdx);
            etaMin = 35 + (dist - 1) * 22 + prng.nextInt(10);
          }
          etas.push({ cageId: c.id, rackPath, etaMin, demoBatchId });
        }

        for (let nNum = 1; nNum <= 8; nNum++) {
          const nodeCode = `N${pad2(nNum)}`;
          const nodePath = `${rackPath}.${nodeCode}`;
          const hostname = `${hall.toLowerCase()}-${rackCode.toLowerCase()}-${nodeCode.toLowerCase()}`;
          hostAliases.push({ hostname, nodePath, demoBatchId });

          const nvlinkDomId = `NVL-${nodePath}`;
          domains.push({
            domainId: nvlinkDomId,
            domainKind: 'NVLINK',
            name: `NVLink ${nodePath}`,
            gpuCount: 8,
            replicaGpus: 8,
            rateCentsGpuHr: 0,
            ckptIntervalMin: 30,
            restartMin: 15,
            demoBatchId,
          });

          for (let gIdx = 0; gIdx < 8; gIdx++) {
            const gpuCode = `G${pad2(gIdx + 1)}`;
            const slotPath = `${nodePath}.${gpuCode}`;
            const pciBusId = HGX_PCI_BUSES[gIdx]!;
            pciMaps.push({ nodePath, pciBusId, gpuIndex: gIdx, slotPath, demoBatchId });

            const isHeroLemonSlot = slotPath === HERO_LEMON_SLOT;
            const serial = isHeroLemonSlot
              ? 'DEMO-H200-90008'
              : nextSerial(spec.skuShort);

            // Assign 50 mature installed H200 units in H1 to LOT-H200-2609B (+ 14 early-failed below => n_eff=64, k=14)
            let lotId: string;
            if (
              hall === 'H1' &&
              spec.skuClass === 'H200-SXM5-141G' &&
              !isHeroLemonSlot &&
              badLotInstalledAssigned < 50
            ) {
              lotId = HERO_BAD_LOT_ID;
              badLotInstalledAssigned++;
            } else {
              const lots = healthyLotBySku[spec.skuClass]!;
              lotId = lots[prng.nextInt(lots.length)]!;
            }

            const lineageId = isHeroLemonSlot ? HERO_LEMON_LINEAGE_ID : `LIN-${pad5(lineageCounter++)}`;
            const generation = isHeroLemonSlot ? 1 : 0;

            slots.push({
              slotPath,
              nodePath,
              rackPath,
              hall,
              rowCode,
              gpuIndex: gIdx,
              chassisType: spec.chassisType,
              coolingClass: spec.coolingClass,
              requiredSku: spec.skuClass,
              compatBits: spec.compatBits,
              minVbiosInt: spec.minVbiosInt,
              homeCageId,
              installedSn: serial,
              slotState: 'HEALTHY',
              bayState: 'OK',
              bayClearedAt: 0,
              bayReason: null,
              demoBatchId,
            });

            serialUnits.push({
              serial,
              gpuUuid: makeUuid(prng),
              skuClass: spec.skuClass,
              lotId,
              vbiosInt: spec.minVbiosInt + prng.nextInt(4),
              coolingClass: spec.coolingClass,
              compatBits: spec.compatBits,
              locationRef: `slot:${slotPath}`,
              state: 'INSTALLED',
              lineageId,
              generation,
              ntfCount: 0,
              firstInstallAt: nowMs - 45 * 86_400_000,
              demoBatchId,
            });

            // Job domain membership
            if (rackNum <= 16) {
              domainMembers.push({ domainId: domTrainA, slotPath, jobMarker: 1, demoBatchId });
            } else if (rackNum <= 22) {
              domainMembers.push({ domainId: domTrainB, slotPath, jobMarker: 1, demoBatchId });
            } else if (rackNum >= 25) {
              domainMembers.push({ domainId: domInfC, slotPath, jobMarker: 1, demoBatchId });
            }
            // NVLink domain membership (jobMarker = null)
            domainMembers.push({ domainId: nvlinkDomId, slotPath, jobMarker: null, demoBatchId });
          }
        }
      }
    }

    // Spares per hall (exact Profile S counts = 140 per hall)
    const addSpares = (
      cageSuffix: string,
      count: number,
      skuClass: string,
      skuShort: 'H100' | 'H200' | 'B200' | 'B200A',
      coolingClass: CoolingClass,
      compatBits: number,
      minVbios: number,
      badLotCount = 0,
    ) => {
      const cageId = cageIdFor(hall, cageSuffix);
      for (let i = 0; i < count; i++) {
        const isBadLot = hall === 'H1' && i < badLotCount;
        const lots = healthyLotBySku[skuClass] ?? ['LOT-B200A-2605A'];
        const lotId = isBadLot ? HERO_BAD_LOT_ID : lots[i % lots.length]!;
        serialUnits.push({
          serial: nextSerial(skuShort),
          gpuUuid: makeUuid(prng),
          skuClass,
          lotId,
          vbiosInt: minVbios + (i % 3),
          coolingClass,
          compatBits,
          locationRef: `cage:${cageId}`,
          state: 'SPARE_AVAIL',
          lineageId: `LIN-${pad5(lineageCounter++)}`,
          generation: 0,
          ntfCount: 0,
          firstInstallAt: 0,
          demoBatchId,
        });
      }
    };

    // Exact 140 spares per hall (`02` §3.6):
    // H100: A 24, B 20, Z 30
    addSpares('SPC-A', 24, 'H100-SXM5-80G', 'H100', 'AIR', ROW_SPEC.C1.compatBits, ROW_SPEC.C1.minVbiosInt);
    addSpares('SPC-B', 20, 'H100-SXM5-80G', 'H100', 'AIR', ROW_SPEC.C2.compatBits, ROW_SPEC.C2.minVbiosInt);
    addSpares('SPC-Z', 30, 'H100-SXM5-80G', 'H100', 'AIR', ROW_SPEC.C1.compatBits, ROW_SPEC.C1.minVbiosInt);
    // H200: C 4, Z 26 (12 from LOT-H200-2609B)
    addSpares('SPC-C', 4, 'H200-SXM5-141G', 'H200', 'AIR', ROW_SPEC.C3.compatBits, ROW_SPEC.C3.minVbiosInt);
    addSpares('SPC-Z', 26, 'H200-SXM5-141G', 'H200', 'AIR', ROW_SPEC.C3.compatBits, ROW_SPEC.C3.minVbiosInt, 12);
    // B200-LC: D 8, Z 16
    addSpares('SPC-D', 8, 'B200-SXM-LC', 'B200', 'LIQUID_CDU', ROW_SPEC.C4.compatBits, ROW_SPEC.C4.minVbiosInt);
    addSpares('SPC-Z', 16, 'B200-SXM-LC', 'B200', 'LIQUID_CDU', ROW_SPEC.C4.compatBits, ROW_SPEC.C4.minVbiosInt);
    // B200-AIR decoys (incompatible cooling class AIR vs LIQUID_CDU): Z 12
    const b200AirCompat =
      COMPAT_MASK.NVLINK_GEN5 |
      COMPAT_MASK.SXM6_BLACKWELL |
      COMPAT_MASK.AIR_HEATSINK_STANDARD |
      COMPAT_MASK.POWER_1000W;
    addSpares('SPC-Z', 12, 'B200-SXM-LC', 'B200A', 'AIR', b200AirCompat, ROW_SPEC.C4.minVbiosInt);
  }

  // --- Hero Scenarios in H1 ---
  const slotByPath = new Map(slots.map((s) => [s.slotPath, s]));

  // 1. Hero Bad Bay H1.C2.R12.N03.G04: historical XID:79 on prior serial A (day -19); currently HEALTHY/OK
  const priorBadBaySerial = 'DEMO-H100-90001';
  serialUnits.push({
    serial: priorBadBaySerial,
    gpuUuid: makeUuid(prng),
    skuClass: 'H100-SXM5-80G',
    lotId: 'LOT-H100-2510A',
    vbiosInt: 960012,
    coolingClass: 'AIR',
    compatBits: ROW_SPEC.C2.compatBits,
    locationRef: 'bench:SPC-B',
    state: 'QUARANTINED',
    lineageId: `LIN-${pad5(lineageCounter++)}`,
    generation: 0,
    ntfCount: 0,
    firstInstallAt: nowMs - 60 * 86_400_000,
    demoBatchId,
  });
  faultEvents.push({
    slotPath: HERO_BAD_BAY_SLOT,
    serial: priorBadBaySerial,
    signalCode: 'XID:79',
    xidCode: 79,
    axis: 'SLOT_HW',
    policy: 'OFFLINE',
    observedAtMs: nowMs - 19 * 86_400_000,
    rawExcerpt: `NVRM: Xid (PCI:0000:7b:00.0): 79, pid='<unknown>', GPU has fallen off the bus.`,
    isHistorical: true,
    demoBatchId,
  });

  // 2. Bad Lot LOT-H200-2609B: 14 early-failed units in QUARANTINED (+ 50 mature installed = n_eff 64, k 14)
  for (let i = 1; i <= 14; i++) {
    const failedSerial = `DEMO-H200-${pad5(80_000 + i)}`;
    serialUnits.push({
      serial: failedSerial,
      gpuUuid: makeUuid(prng),
      skuClass: 'H200-SXM5-141G',
      lotId: HERO_BAD_LOT_ID,
      vbiosInt: 960020,
      coolingClass: 'AIR',
      compatBits: ROW_SPEC.C3.compatBits,
      locationRef: 'bench:SPC-C',
      state: 'QUARANTINED',
      lineageId: `LIN-${pad5(lineageCounter++)}`,
      generation: 0,
      ntfCount: 0,
      firstInstallAt: nowMs - 40 * 86_400_000,
      demoBatchId,
    });
    faultEvents.push({
      slotPath: `H1.C3.R18.N0${((i - 1) % 8) + 1}.G0${((i - 1) % 8) + 1}`,
      serial: failedSerial,
      signalCode: 'XID:48',
      xidCode: 48,
      axis: 'CARD_HW',
      policy: 'SWAP',
      observedAtMs: nowMs - (40 - (10 + (i % 15))) * 86_400_000,
      rawExcerpt: `NVRM: Xid (PCI:0000:1b:00.0): 48, Double Bit ECC Error on ${failedSerial}`,
      isHistorical: true,
      demoBatchId,
    });
  }

  // 3. Lemon Lineage L-0007: Gen 0 failed XID:48 on day -80 and was RMA'd; Gen 1 at H1.C3.R19.N05.G02
  const lemonGen0Serial = 'DEMO-H200-90007';
  serialUnits.push({
    serial: lemonGen0Serial,
    gpuUuid: makeUuid(prng),
    skuClass: 'H200-SXM5-141G',
    lotId: 'LOT-H200-2604A',
    vbiosInt: 960020,
    coolingClass: 'AIR',
    compatBits: ROW_SPEC.C3.compatBits,
    locationRef: 'external:archive',
    state: 'RETIRED_ARCHIVE',
    lineageId: HERO_LEMON_LINEAGE_ID,
    generation: 0,
    ntfCount: 0,
    firstInstallAt: nowMs - 140 * 86_400_000,
    demoBatchId,
  });
  faultEvents.push({
    slotPath: HERO_LEMON_SLOT,
    serial: lemonGen0Serial,
    signalCode: 'XID:48',
    xidCode: 48,
    axis: 'CARD_HW',
    policy: 'SWAP',
    observedAtMs: nowMs - 80 * 86_400_000,
    rawExcerpt: `NVRM: Xid (PCI:0000:3b:00.0): 48, Double Bit ECC Error on ${lemonGen0Serial}`,
    isHistorical: true,
    demoBatchId,
  });
  rmaCases.push({
    rmaId: '01HSWDEM00RMA0000000000007',
    serial: lemonGen0Serial,
    lineageId: HERO_LEMON_LINEAGE_ID,
    state: 'CLOSED_RESTOCKED',
    faultAxis: 'CARD_HW',
    oemRmaRef: 'OEM-NV-260981',
    replacementSerial: 'DEMO-H200-90008',
    openedAtMs: nowMs - 80 * 86_400_000,
    closedAtMs: nowMs - 65 * 86_400_000,
    demoBatchId,
  });

  // 4. 9 Open Faults (Hero Cascade across C1–C4, 1 bay-blocked + 8 eligible, guarantees optimal <= 0.90 * greedy)
  const heroOpenFaults: Array<{
    slotPath: string;
    signalCode: string;
    xidCode: number;
    axis: FaultAxis;
    policy: FaultPolicy;
    ageMin: number;
    preQuarantineBay?: boolean;
  }> = [
    // 1 bay-blocked in C1 (excluded from solver arcs; headline "Spare withheld: bay quarantined.")
    {
      slotPath: 'H1.C1.R02.N01.G01',
      signalCode: 'XID:79',
      xidCode: 79,
      axis: 'SLOT_HW',
      policy: 'OFFLINE',
      ageMin: 60,
      preQuarantineBay: true,
    },
    // C3 unallocated R23 & R24 arrive FIRST -> greedy consumes SPC-C (techCap=1) on 800 c/hr node!
    {
      slotPath: 'H1.C3.R23.N01.G01',
      signalCode: 'XID:48',
      xidCode: 48,
      axis: 'CARD_HW',
      policy: 'SWAP',
      ageMin: 55,
    },
    {
      slotPath: 'H1.C3.R24.N02.G03',
      signalCode: 'XID:94',
      xidCode: 94,
      axis: 'CARD_HW',
      policy: 'SWAP',
      ageMin: 50,
    },
    // C4 elastic inference (J-INF-C, 4,160 c/hr)
    {
      slotPath: 'H1.C4.R25.N01.G02',
      signalCode: 'XID:48',
      xidCode: 48,
      axis: 'CARD_HW',
      policy: 'SWAP',
      ageMin: 45,
    },
    {
      slotPath: 'H1.C4.R26.N04.G05',
      signalCode: 'XID:94',
      xidCode: 94,
      axis: 'CARD_HW',
      policy: 'SWAP',
      ageMin: 40,
    },
    {
      slotPath: 'H1.C4.R27.N03.G07',
      signalCode: 'XID:64',
      xidCode: 64,
      axis: 'CARD_HW',
      policy: 'SWAP',
      ageMin: 35,
    },
    // C1 & C2 high-impact J-TRAIN-A (240,640 c/hr)
    {
      slotPath: 'H1.C1.R03.N02.G04',
      signalCode: 'XID:48',
      xidCode: 48,
      axis: 'CARD_HW',
      policy: 'SWAP',
      ageMin: 20,
    },
    {
      slotPath: 'H1.C2.R10.N05.G06',
      signalCode: 'XID:94',
      xidCode: 94,
      axis: 'CARD_HW',
      policy: 'SWAP',
      ageMin: 15,
    },
    // C3 high-impact J-TRAIN-B Lemon gen-1 arrives LAST -> greedy forced to SPC-Z while optimal gives it SPC-C!
    {
      slotPath: HERO_LEMON_SLOT,
      signalCode: 'XID:95',
      xidCode: 95,
      axis: 'CARD_HW',
      policy: 'SWAP',
      ageMin: 5,
    },
  ];

  for (const hf of heroOpenFaults) {
    const slot = slotByPath.get(hf.slotPath)!;
    slot.slotState = 'FAULTED';
    if (hf.preQuarantineBay) {
      slot.bayState = 'QUARANTINED';
      slot.bayReason =
        `GPU 1 in R02/N01 is down: the 2nd different card in 12 days to hit a slot-class fault (XID 79) in this bay.\n` +
        `It's the slot, not the card. Inspect the PCIe riser, power rail and airflow / fan wall before installing another spare.`;
    }
    faultEvents.push({
      slotPath: hf.slotPath,
      serial: slot.installedSn,
      signalCode: hf.signalCode,
      xidCode: hf.xidCode,
      axis: hf.axis,
      policy: hf.policy,
      observedAtMs: nowMs - hf.ageMin * 60_000,
      rawExcerpt: `NVRM: Xid (PCI:${HGX_PCI_BUSES[slot.gpuIndex]!}): ${hf.xidCode}, fault on ${slot.installedSn ?? 'slot'}`,
      isHistorical: false,
      demoBatchId,
    });
  }

  // 5. Lot Health Posteriors computed directly from actual seeded serialUnits + CARD_HW faultEvents (INV-15, S8)
  const earliestCardHwBySerial = new Map<string, number>();
  for (const fe of faultEvents) {
    if (fe.axis === 'CARD_HW' && fe.serial !== null) {
      const prev = earliestCardHwBySerial.get(fe.serial);
      if (prev === undefined || fe.observedAtMs < prev) {
        earliestCardHwBySerial.set(fe.serial, fe.observedAtMs);
      }
    }
  }

  const obsByLotKey = new Map<string, { skuClass: string; lotId: string; units: LotUnitObservation[] }>();
  for (const u of serialUnits) {
    const k = `${u.skuClass}|${u.lotId}`;
    let grp = obsByLotKey.get(k);
    if (!grp) {
      grp = { skuClass: u.skuClass, lotId: u.lotId, units: [] };
      obsByLotKey.set(k, grp);
    }
    const quarantinedCardHwMs =
      u.state === 'QUARANTINED' || u.state === 'RMA_SHIPPED' || u.state === 'RETIRED_ARCHIVE'
        ? (earliestCardHwBySerial.get(u.serial) ?? null)
        : null;
    grp.units.push({
      serial: u.serial,
      firstInstallAtMs: u.firstInstallAt,
      cardHwQuarantineObservedAtMs: quarantinedCardHwMs,
    });
  }

  const lotHealths: LotPosteriorResult[] = Array.from(obsByLotKey.values())
    .sort((a, b) => compareAscii(a.skuClass, b.skuClass) || compareAscii(a.lotId, b.lotId))
    .map((grp) => {
      const counts = countLotObservations(grp.units, nowMs);
      return computeLotPosterior({
        skuClass: grp.skuClass,
        lotId: grp.lotId,
        nEff: counts.nEff,
        kFail: counts.kFail,
      });
    });

  // 6. NetBox & Telemetry Snapshots (`02` §3.6: 6 NETBOX_STALE, 2 UNRECORDED_SWAP, 1 WALKDOWN_REQ, 1 CONFLICT_3WAY; C4 uncovered)
  const netboxSnapshot: SnapshotDriftRow[] = [];
  const telemetrySnapshot: SnapshotDriftRow[] = [];
  const telemetryCoveredNodeSet = new Set<string>();

  const netboxStaleSlots = new Set([
    'H1.C1.R01.N01.G01',
    'H1.C1.R01.N02.G02',
    'H1.C1.R04.N01.G03',
    'H1.C2.R09.N01.G04',
    'H1.C2.R11.N02.G05',
    'H1.C3.R17.N01.G06',
  ]);
  const unrecordedSwapSlots = new Set(['H1.C1.R05.N01.G01', 'H1.C2.R13.N02.G02']);
  const walkdownSlots = new Set(['H1.C3.R20.N01.G03']);
  const conflict3WaySlots = new Set(['H1.C2.R15.N03.G04']);

  let extIdSeq = 8000;
  for (const s of slots) {
    const isCovered = s.rowCode !== 'C4'; // C1-C3 covered; C4 uncovered -> CONVERGED_UNOBSERVED
    if (isCovered) {
      telemetryCoveredNodeSet.add(s.nodePath);
    }

    let nbSn = s.installedSn;
    let telSn = s.installedSn;

    if (netboxStaleSlots.has(s.slotPath)) {
      nbSn = `DEMO-STALE-${pad5(extIdSeq)}`;
    } else if (unrecordedSwapSlots.has(s.slotPath)) {
      const rogue = `DEMO-UNREC-${pad5(extIdSeq)}`;
      nbSn = rogue;
      telSn = rogue;
    } else if (walkdownSlots.has(s.slotPath)) {
      telSn = `DEMO-WALK-${pad5(extIdSeq)}`;
    } else if (conflict3WaySlots.has(s.slotPath)) {
      nbSn = `DEMO-CONF-NB-${pad5(extIdSeq)}`;
      telSn = `DEMO-CONF-TL-${pad5(extIdSeq)}`;
    }

    const rackLow = s.rackPath.split('.')[2]!.toLowerCase();
    const nodeLow = s.nodePath.split('.')[3]!.toLowerCase();
    netboxSnapshot.push({
      slotPath: s.slotPath,
      serial: nbSn,
      extId: extIdSeq++,
      extSelector: JSON.stringify({
        device: `${s.hall.toLowerCase()}-${rackLow}-${nodeLow}`,
        module_bay: `GPU${s.gpuIndex + 1}`,
      }),
    });

    if (isCovered) {
      telemetrySnapshot.push({
        slotPath: s.slotPath,
        serial: telSn,
      });
    }
  }

  const telemetryCoveredNodes = Array.from(telemetryCoveredNodeSet).sort();

  // Compute deterministic world digest covering all seeded entities (T-DEMO-01)
  const worldDigest = sha256Hex(
    canonicalizeJson({
      seed,
      profile,
      nowMs,
      cages: cages.map((c) => [c.cageId, c.techCapSwaps, c.laborCents]),
      slotCount: slots.length,
      firstSlot: slots[0]?.slotPath,
      lastSlot: slots[slots.length - 1]?.slotPath,
      serialCount: serialUnits.length,
      sampleSerials: serialUnits.slice(0, 10).map((u) => [u.serial, u.gpuUuid, u.lotId, u.locationRef]),
      openFaults: faultEvents
        .filter((f) => !f.isHistorical)
        .map((f) => [f.slotPath, f.signalCode, f.observedAtMs]),
      lotPosteriors: lotHealths.map((l) => [l.lotId, l.status, l.pLoPpm, l.pHiPpm]),
    }),
    hashPort,
  );

  return {
    seed,
    profile,
    demoBatchId,
    nowMs,
    chassisProfiles,
    skuProfiles,
    cages,
    etas,
    slots,
    pciMaps,
    hostAliases,
    domains,
    domainMembers,
    serialUnits,
    faultEvents,
    rmaCases,
    lotHealths,
    netboxSnapshot,
    telemetrySnapshot,
    telemetryCoveredNodes,
    worldDigest,
  };
}

/**
 * Extracts a ready-to-solve `SolverInput` for the seeded open faults (used by `T-DEMO-04` and demo hero flow).
 */
export function buildSolverInputFromSeedWorld(
  world: SeedWorldModel,
  mode: SpareCapMode = 'HARD_STALL',
): SolverInput {
  const impactWorld: ImpactWorld = {
    slots: world.slots.map((s) => ({ slotPath: s.slotPath, nodePath: s.nodePath })),
    domains: world.domains,
    members: world.domainMembers.map((m) => ({ domainId: m.domainId, slotPath: m.slotPath })),
    idleRateCentsGpuHr: DEFAULT_IDLE_RATE_CENTS_GPU_HR,
  };

  const chassisSwapMin = new Map(world.chassisProfiles.map((c) => [c.chassisType, c.swapMin]));
  const openFaultEventBySlot = new Map<string, SeedFaultEvent>();
  for (const fe of world.faultEvents) {
    if (!fe.isHistorical) openFaultEventBySlot.set(fe.slotPath, fe);
  }

  const faults = world.slots
    .filter((s) => s.slotState === 'FAULTED')
    .map((s) => {
      const imp = computeSlotImpact(impactWorld, s.slotPath, mode);
      const ev = openFaultEventBySlot.get(s.slotPath);
      return {
        slotPath: s.slotPath,
        requiredSku: s.requiredSku,
        cooling: s.coolingClass,
        compatBits: s.compatBits,
        minVbios: s.minVbiosInt,
        rackPath: s.rackPath,
        rateCentsHr: imp.rateCentsHr,
        swapMin: chassisSwapMin.get(s.chassisType) ?? 120,
        observedAtMs: ev?.observedAtMs ?? world.nowMs,
        bayOk: s.bayState === 'OK',
      };
    });

  const quarantinedLots = new Set(
    world.lotHealths
      .filter((l) => l.status === 'QUARANTINED')
      .map((l) => `${l.skuClass}|${l.lotId}`),
  );

  const units = world.serialUnits
    .filter((u) => u.state === 'SPARE_AVAIL' && u.locationRef.startsWith('cage:'))
    .map((u) => ({
      serial: u.serial,
      sku: u.skuClass,
      cooling: u.coolingClass,
      compatBits: u.compatBits,
      vbios: u.vbiosInt,
      cageId: u.locationRef.slice(5),
      lotQuarantined: quarantinedLots.has(`${u.skuClass}|${u.lotId}`),
      ntfCount: u.ntfCount,
    }));

  const skuByClass = new Map(world.skuProfiles.map((s) => [s.skuClass, s]));

  // Match live SQL `loadPlanningContextFromDb` / `buildSolverInputFromContext` verbatim so
  // pure seeder metrics and live TiDB UI metrics agree to the exact single cost60 unit!
  const installedByPool = new Map<string, number>();
  const installedBySku = new Map<string, number>();
  const slotSkuMap = new Map<string, string>();
  for (const s of world.slots) {
    slotSkuMap.set(s.slotPath, s.requiredSku);
    const k = `${s.homeCageId}|${s.requiredSku}`;
    installedByPool.set(k, (installedByPool.get(k) ?? 0) + 1);
    installedBySku.set(s.requiredSku, (installedBySku.get(s.requiredSku) ?? 0) + 1);
  }
  const cutoff90d = Math.max(0, world.nowMs - 90 * 86_400_000);
  const failures90dBySku = new Map<string, number>();
  for (const fe of world.faultEvents) {
    if ((fe.axis === 'CARD_HW' || fe.axis === 'SLOT_HW') && fe.observedAtMs >= cutoff90d) {
      const sku = slotSkuMap.get(fe.slotPath);
      if (sku) {
        failures90dBySku.set(sku, (failures90dBySku.get(sku) ?? 0) + 1);
      }
    }
  }
  const onHandByPool = new Map<string, number>();
  for (const u of units) {
    if (u.lotQuarantined || u.ntfCount >= 2) continue;
    const k = `${u.cageId}|${u.sku}`;
    onHandByPool.set(k, (onHandByPool.get(k) ?? 0) + 1);
  }

  const scarcity = [];
  for (const [poolKey, onHand] of [...onHandByPool.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const pipe = poolKey.indexOf('|');
    const cageId = poolKey.slice(0, pipe);
    const sku = poolKey.slice(pipe + 1);
    const skuProf = skuByClass.get(sku)!;
    const installedInCage = installedByPool.get(poolKey) ?? 0;
    const totalSkuInstalled = installedBySku.get(sku) ?? 0;
    const curve = computeScarcityCurve({
      cageId,
      sku,
      onHand,
      maxUnits: Math.max(1, faults.length),
      installedCount: installedInCage,
      leadTimeDays: skuProf.leadTimeDays,
      expediteCents: skuProf.expediteCents,
      trailingFailures90d: failures90dBySku.get(sku) ?? 0,
      trailingGpuDays90d: Math.max(1, totalSkuInstalled * 90),
      lambdaPriorFail: skuProf.lambdaPriorFail,
      lambdaPriorGpuDays: skuProf.lambdaPriorGpuDays,
    });
    scarcity.push({ cageId, sku, piCents: curve.piCents });
  }

  return {
    mode,
    faults,
    units,
    cages: world.cages.map((c) => ({
      cageId: c.cageId,
      techCap: c.techCapSwaps,
      laborCents: c.laborCents,
    })),
    eta: world.etas.map((e) => ({ cageId: e.cageId, rackPath: e.rackPath, etaMin: e.etaMin })),
    scarcity,
    expedite: world.skuProfiles.map((s) => ({
      sku: s.skuClass,
      expediteCents: s.expediteCents,
      expediteEtaMin: s.expediteEtaMin,
    })),
    pinned: [],
  };
}

export function buildLedgerDriftRowsFromSeedWorld(world: SeedWorldModel): LedgerDriftRow[] {
  return world.slots.map((s) => ({
    slotPath: s.slotPath,
    installedSn: s.installedSn,
    slotState: s.slotState,
  }));
}
