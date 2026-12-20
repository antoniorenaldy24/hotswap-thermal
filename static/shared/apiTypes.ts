/**
 * Typed UI Resolver Payload Interfaces matching `src/resolvers/main.ts` (`04` §5.11, `05` §6.2–§6.4).
 * Reuses canonical enums & contracts from `src/contracts/*` without redefining them.
 */
import type {
  BayState,
  CoolingClass,
  DriftVerdict,
  FaultAxis,
  FaultPolicy,
  LotStatus,
  SlotState,
  SpareCapMode,
} from '../../src/contracts/enums';
import type { HintV1 } from '../../src/contracts/hints';
import type { BlockedBaySummary, PlannedAssignment } from '../../src/contracts/solver';
import type { ExplainSpec } from '../../src/core/explain';
import type { BadBayResult } from '../../src/core/hazardEngine';

export interface SpareCoverKpi {
  sku: string;
  onHand: number;
  coverDays: number | null;
  explain: ExplainSpec;
}

export interface FleetKpiSnapshot {
  capacityOfflineRateCentsHr: number;
  capacityOfflineOneTimeCents: number;
  capacityOfflineHeadline: string;
  capacityOfflineExplain?: ExplainSpec;
  openFaultsByAxis: Record<string, number>;
  baysQuarantined: number;
  lotsOnHold: number;
  netboxPending: number;
  spareCover: SpareCoverKpi[];
}

export interface BootstrapResponse {
  ok: boolean;
  configured: boolean;
  opsProjectKey: string | null;
  jsmAvailable?: boolean;
  rovoDisabledOverride?: boolean;
  halls?: string[];
  spareCapMode: SpareCapMode;
  permissions?: {
    BROWSE_PROJECTS: boolean;
    EDIT_ISSUES: boolean;
    ADMINISTER: boolean;
  };
  capabilities: {
    jsmAvailable?: boolean;
    assetsAvailable?: boolean;
    llmAvailable?: boolean;
    llmModel?: string | null;
    mcpActive?: boolean;
    mcpLastInvokedAt?: number | null;
    probedAt?: number;
  } | null;
  kpi: FleetKpiSnapshot | null;
  activeDemoBatch: {
    batchId: string;
    seed: number;
    profile: string;
    status: string;
    createdAt: number;
  } | null;
}

export interface HallRackMeta {
  row: string;
  rack: string;
  startIdx: number;
  count: number;
  cooling: CoolingClass;
  homeCageId: string;
  firstSlot: string;
}

export interface HallCageDock {
  cageId: string;
  hall: string;
  techCapSwaps: number;
  techCapLabel: string;
  laborCents: number;
  onHandBySku: Record<string, number>;
}

export interface HallViewResponse {
  ok: boolean;
  hall: string;
  version: number;
  slotCount: number;
  /** Packed 4 bytes/cell in canonical slot_path order (`05` §6.3) */
  cells: string;
  /** 5-char fixed-width serial suffixes (`5 * slotCount` chars) for >= 4x zoom & search */
  serialSuffixes?: string;
  racks?: HallRackMeta[];
  /** Compact 1-char-per-slot fault axis codes (`'.'` or index into `FAULT_AXES`, `M8` <= 2 KiB worst-case) */
  faultAxisCodes?: string;
  /** Compact 1-char-per-slot open drift verdict codes (`'.'` or index into `DRIFT_VERDICTS`, `M8` <= 2 KiB worst-case) */
  driftCodes?: string;
  /** Optional sparse fallbacks for unit tests */
  faultAxes?: Record<number, FaultAxis>;
  driftVerdicts?: Record<number, DriftVerdict>;
  skus: string[];
  domains: string[];
  /** Per-domain single-slot Hard-Stall impact rate in cents/hr (index aligned with `domains`, `M6`) */
  domainRatesCentsHr?: number[];
  legendCounts: {
    HEALTHY: number;
    WARN: number;
    FAULTED: number;
    SWAP_IN_PROGRESS: number;
    EMPTY: number;
    BAY_QUARANTINED: number;
    BAY_INSPECTION: number;
    DRIFT: number;
  };
  cages: HallCageDock[];
  filteredCages?: string[];
}

export interface SlotDetailResponse {
  ok: boolean;
  slot: {
    slot_path: string;
    node_path: string;
    rack_path: string;
    hall: string;
    row_code: string;
    gpu_index: number;
    chassis_type: string;
    cooling_class: CoolingClass;
    required_sku: string;
    home_cage_id: string;
    installed_sn: string | null;
    slot_state: SlotState;
    bay_state: BayState;
    bay_cleared_at: number;
    bay_reason: string | null;
  };
  unit: {
    serial: string;
    gpu_uuid: string;
    sku_class: string;
    lot_id: string;
    state: string;
    lineage_id: string;
    generation: number;
    ntf_count: number;
    card_suspect: number;
  } | null;
  faults30d: Array<{
    dedupe_hash: string;
    event_id: string;
    slot_path: string;
    serial: string | null;
    signal_code: string;
    xid_code: number | null;
    fault_axis: FaultAxis;
    policy: FaultPolicy;
    observed_at: number;
    ingest_channel: string;
    raw_excerpt: string | null;
  }>;
  bayEvaluation: BadBayResult;
  bayExplain: ExplainSpec;
  impact: {
    slotPath: string;
    rateCentsHr: number;
    ckptPenaltyCents: number;
    affectedDomainIds: string[];
  };
  impactExplain: ExplainSpec;
  activeAssignments: Array<{
    wave_id: string;
    attempt: number;
    scan_state: string;
    assigned_serial: string | null;
  }>;
}

export interface SolvePlanResponse {
  ok: boolean;
  asyncJobId?: string;
  coalesced?: boolean;
  faultCount?: number;
  waveId?: string;
  planDigest?: string;
  expiresAt?: number;
  mode?: SpareCapMode;
  optimal?: {
    obj60: number;
    cash60: number;
    display: string;
  };
  greedy?: {
    obj60: number;
    cash60: number;
    baselineLabel: string;
  };
  savings?: {
    objectiveCents: number;
    cashCents: number;
    framingNote?: string;
  };
  assignments?: PlannedAssignment[];
  greedyAssignments?: PlannedAssignment[];
  blockedBays?: BlockedBaySummary[];
  certificate?: {
    verified: boolean;
    maxViolation: number;
    residualArcsChecked: number;
    certSha256: string;
    pinned: number;
  };
  impact?: {
    totalRateCentsHr: number;
    oneTimeCents: number;
    displayHeadline: string;
  };
  solverMs?: number;
  filteredCages?: string[];
}

export interface CertChunkResponse {
  ok: boolean;
  waveId: string;
  chunkNo: number;
  totalChunks: number;
  certSha256: string;
  body: string;
}

export interface RunCascadeResponse {
  ok: boolean;
  cascade: {
    seed: number;
    count: number;
    injectedSlotPaths: string[];
  };
  plan: SolvePlanResponse;
}

export interface EventsSinceResponse {
  ok: boolean;
  events: HintV1[];
}

export interface LotHealthRow {
  skuClass: string;
  lotId: string;
  nEff: number;
  kFail: number;
  pMeanPpm: number;
  pLoPpm: number;
  pHiPpm: number;
  status: LotStatus;
  display: string;
  explain: ExplainSpec;
}

export interface IssuePanelResponse {
  ok: boolean;
  kind: 'WAVE' | 'RMA' | 'NONE';
  wave?: Record<string, unknown>;
  assignments?: Array<Record<string, unknown>>;
  custodyLegs?: Array<Record<string, unknown>>;
  rmaCases?: Array<Record<string, unknown>>;
}
