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
  serviceDeskId?: string | null;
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
    affectedDomainIds?: string[];
    touchedSyncDomainIds?: string[];
    touchedElasticDomainIds?: string[];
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
  bridgeState?: {
    ackState: 'REJECTED' | 'PENDING' | 'ACKED' | 'NONE';
    pendingCount: number;
    publishedCount: number;
    ackedCount: number;
    rejectedCount: number;
    totalCount: number;
  };
  rmaCases?: Array<Record<string, unknown>>;
  lineage?: Record<string, unknown> | null;
  units?: Array<Record<string, unknown>>;
  escalationPack?: Record<string, unknown> | null;
}

export interface WaveSummaryRow {
  wave_id: string;
  status: string;
  scope_path: string | null;
  spare_cap_mode: SpareCapMode;
  fault_count: number;
  expedite_count: number;
  blocked_bay_count: number;
  optimal_obj60: number;
  greedy_obj60: number;
  optimal_cash60: number;
  greedy_cash60: number;
  jira_issue_key: string | null;
  cert_verified: number;
  max_violation: number;
  verified_count?: number;
  total_count?: number;
  created_by: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

export interface WaveDetailResponse {
  ok: boolean;
  wave: WaveSummaryRow & { cert_sha256?: string; plan_digest?: string };
  assignments: Array<Record<string, unknown>>;
  custodyLegs?: Array<Record<string, unknown>>;
  retryPlans?: Array<Record<string, unknown>>;
  cageSignatures?: Record<string, { signed: boolean; keyId: string | null }>;
}

export interface RmaCaseRow {
  rma_id: string;
  serial: string;
  lineage_id: string;
  state: string;
  fault_axis: string;
  oem_rma_ref: string | null;
  jira_issue_key: string | null;
  replacement_serial: string | null;
  opened_at: number;
  updated_at: number;
  lemon_level?: number;
  generations?: number;
}

export interface DriftRunResponse {
  ok: boolean;
  run: {
    run_id: string;
    status: string;
    counts_json: string;
    started_at: number;
    finished_at: number | null;
  } | null;
  findings: Array<{
    finding_id: string;
    run_id: string;
    slot_path: string;
    ledger_sn: string | null;
    netbox_sn: string | null;
    telemetry_sn: string | null;
    t_covered: number;
    verdict: DriftVerdict;
    resolution: string;
    delta_id: string | null;
    patch_json?: string | null;
    delta_jira_issue_key?: string | null;
    cage_id?: string | null;
    created_at: number;
  }>;
}

export interface BridgeStateResponse {
  ok: boolean;
  jql: string;
  selectedIssueKey?: string | null;
  cages: Array<{ cageId: string; bridgeIssueKey: string | null }>;
  headerProperty: Record<string, unknown> | null;
  parts?: Array<{
    partKey: string;
    part: number;
    bytes: number;
    deltaCount: number;
    keyId: string | null;
    signed: boolean;
  }>;
  signatureState?: { signed: boolean; keyId: string | null };
  deltas: Array<Record<string, unknown>>;
  lastAckAt: number | null;
}

export interface CaptainAskResponse {
  ok: boolean;
  requiresConfirmation: boolean;
  tool: string;
  requestId?: string;
  markdown: string;
  source: 'LLM' | 'TEMPLATE_FALLBACK' | 'GUIDANCE';
  model: string;
  factsUsed: string[];
  confirmPayload?: Record<string, unknown>;
  envelope?: Record<string, unknown>;
}

export interface TabShellProps {
  hall: string;
  opsProjectKey: string | null;
  serviceDeskId?: string | null;
  jsmAvailable?: boolean;
  canEdit?: boolean;
  isAdmin?: boolean;
  capabilities?: BootstrapResponse['capabilities'];
  rtMode?: 'CONNECTING' | 'LIVE' | 'POLLING';
  onNavigateToSlot?: (slotPath: string) => void;
  onActivateDriftOverlay?: () => void;
  onActivateThermalLens?: () => void;
  onLogCommitted?: (slotPaths: string[], ignoredCount: number) => void;
  onRefreshFleet?: () => void;
}

// --- Batch E2 / E3 Frontier Resolver Types (`X1`–`X9`, `ARM-9`) ---

export interface HallTimelineResponse {
  ok: boolean;
  v: 1;
  hall: string;
  baseTsMs: number;
  totalSlots: number;
  slotIndex: string[];
  initialStates: number[];
  columns: {
    dtMs: number[];
    slotIdx: number[];
    stateCode: number[];
    kind: string[];
    cageId: string[];
    seq: number[];
    intentId: Array<string | null>;
    waveId: Array<string | null>;
    serial: Array<string | null>;
    sourceCageId: Array<string | null>;
  };
  eventCount: number;
  nextCursor: string | null;
  hasMore: boolean;
  cageHeads: Array<{
    cageId: string;
    seq: number;
    headHash: string;
    signedRootB64: string | null;
    sigKeyId: string | null;
  }>;
}

export interface ThermalAnomalyRow {
  slotPath: string;
  coolingClass: CoolingClass;
  status: 'UNKNOWN' | 'HEALTHY' | 'DRIFT_WARN' | 'FOULING_ALARM';
  advisoryOnly: true;
  identifiable: boolean;
  reason: string;
  sampleCount: number;
  nominalRthKW: number;
  estimatedRthKW: number | null;
  driftPct: number | null;
  zScore: number | null;
  latestTempC: number | null;
  latestPowerW: number | null;
  predictedTdpTempC: number | null;
  headroomAtTdpC: number | null;
  anomalyIntensity: number;
  hazardMultiplier: number;
}

export interface ThermalTwinResponse {
  ok: boolean;
  advisoryOnly: true;
  hall: string;
  dataSource: 'LIVE_ROLLUP' | 'SEED_MODEL' | 'UNKNOWN';
  totalSlots: number;
  unknownCount: number;
  healthyCount: number;
  driftWarnCount: number;
  foulingAlarmCount: number;
  cduLoopSummary: {
    totalPowerKw: number;
    supplyTempC: number;
    returnTempC: number;
    deltaTC: number;
    flowLpm: number;
  };
  anomalies: ThermalAnomalyRow[];
  lensIntensityBySlot: Record<string, number>;
}

export interface CduWhatIfResponse {
  ok: boolean;
  advisoryOnly: true;
  elapsedMs: number;
  simulation: {
    scenarioLabel?: string;
    targetRows: string[];
    residualFlowFraction: number;
    horizonSec: number;
    totalSlotsEvaluated?: number;
    affectedSlotsCount: number;
    throttlingSlotsCount: number;
    earliestThrottleSec: number | null;
    medianThrottleSec?: number | null;
    capacityAtRiskRateCentsHr: number;
    capacityAtRiskHeadline: string;
    throttlingSlotPaths: string[];
  };
}

export interface ParetoCornerPoint {
  index: number;
  label?: string;
  alpha: number;
  beta: number;
  cash60: number;
  scar60: number;
  cashCents: number;
  scarCents: number;
  expediteCount?: number;
  planDigest?: string;
  certSha256: string;
  verified: boolean;
  maxViolation: number;
  residualArcsChecked: number;
}

export interface ParetoFrontierResponse {
  ok: boolean;
  mode?: SpareCapMode;
  faultCount?: number;
  solvesExecuted?: number;
  allCertificatesVerified?: boolean;
  completenessCaveat?: string;
  points: ParetoCornerPoint[];
  segments: Array<{
    fromPointIndex: number;
    toPointIndex: number;
    alpha: number;
    beta: number;
    exactNormal: boolean;
    certSha256: string;
    verified: boolean;
    maxViolation: number;
    residualArcsChecked: number;
  }>;
  proof?: Record<string, unknown>;
}

export interface CounterfactualOracleResponse {
  ok: boolean;
  planDigest?: string;
  mode?: SpareCapMode;
  isEstimate: true;
  disclaimer: string;
  seedHex: string;
  horizonDays: number;
  trials: number;
  optimalImmediateCashCents: number;
  greedyImmediateCashCents: number;
  immediateCashDeltaCents: number;
  optimalFuture: {
    meanCents: number;
    p10Cents: number;
    p50Cents: number;
    p90Cents: number;
    ci95LoCents: number;
    ci95HiCents: number;
  };
  greedyFuture: {
    meanCents: number;
    p10Cents: number;
    p50Cents: number;
    p90Cents: number;
    ci95LoCents: number;
    ci95HiCents: number;
  };
  netExpectedSavingsCents: number;
  netSavingsCi95LoCents: number;
  netSavingsCi95HiCents: number;
  /** Fraction in [0, 1] */
  stockoutProbGreedy: number;
  /** Fraction in [0, 1] */
  stockoutProbOptimal: number;
  probOptimalBeatsGreedy: number;
  plainHeadline: string;
  proof?: Record<string, unknown>;
}

export interface PrePositioningResponse {
  ok: boolean;
  forecastDisclaimer: string;
  thermalHazardBoostedCages: string[];
  verification: {
    verified: boolean;
    kind: 'PREPOSITION';
    maxViolation: number;
    residualArcsChecked: number;
    certSha256: string;
  };
  plan: {
    transfers: Array<{
      fromCageId: string;
      toCageId: string;
      sku: string;
      count: number;
      serials: string[];
      transferCostCents: number;
    }>;
    statusQuoObj60: number;
    optimalObj60: number;
    netExpectedSavingsCents: number;
    totalTransferCostCents: number;
    summaryHeadline: string;
  };
}

export interface TamperAttackRow {
  id: number;
  code: string;
  name: string;
  detector: string;
  detected: boolean;
  detail: string;
}

export interface TamperMutationMatrixResponse {
  ok: boolean;
  totalAttacks: 10;
  detectedCount: number;
  detectionRatePct: number;
  matrixDigestSha256: string;
  rows: TamperAttackRow[];
}

export interface AgentAtcReceiptRow {
  receipt_id: string;
  request_id: string;
  tool: string;
  source: string;
  actor_aaid: string;
  verdict: string;
  input_digest: string;
  output_digest: string | null;
  error_code: string | null;
  denied_cages_json: string | null;
  sig_key_id: string | null;
  sig_b64: string | null;
  created_at: number;
}

export interface DispatchApprovalRow {
  approval_id: string;
  wave_id: string;
  slot_path: string | null;
  plan_digest: string;
  requested_by: string;
  request_source: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
  approved_by: string | null;
  decision_reason: string | null;
  jira_issue_key: string | null;
  expires_at: number;
  created_at: number;
  decided_at: number;
}

export interface LiveProofCardResponse {
  ok: boolean;
  card: {
    kind: 'WAVE_CERTIFICATE' | 'SERIAL_MERKLE_DISCLOSURE';
    fetchedAtMs: number;
    liveVerified: boolean;
    supersededByWaveId: string | null;
    supersededWarning: string | null;
    waveCard?: {
      waveId: string;
      status: string;
      jiraIssueKey: string | null;
      certSha256: string;
      planDigest: string;
      maxViolation: number;
      residualArcsChecked: number;
      optimalSavingsDisplay: string;
      certificate: Record<string, unknown>;
    };
    serialCard?: {
      serial: string;
      cageId: string;
      disclosureMode: string;
      anchorKind: string;
      anchorSignatureStatus: string;
      merkleRoot: string;
      disclosedLegCount: number;
      omittedOtherSerialLegs: number;
      totalCageLegsInRange: number;
      allProofsVerified: boolean;
      lemonEscalationHash: string | null;
      keyHistory: Array<{
        keyId: string;
        status: string;
        createdAt: number;
        retiredAt: number;
        publicKeySpkiB64Url: string;
      }>;
    };
  };
}

export interface PublishDossierResponse {
  ok: boolean;
  mode: 'PUBLISHED_CONFLUENCE' | 'DRY_PREVIEW_ONLY';
  pageId: string | null;
  webUiUrl: string | null;
  title: string;
  narrationSource: 'LLM' | 'TEMPLATE_FALLBACK';
  groundingFallbackReason?: string;
  proofDigestSha256: string;
  storageXhtml: string;
  markdown: string;
}

export interface IndustryLensProfile {
  id: 'AI_GPU_CLUSTER' | 'MEDICAL_MRI_CRYO' | 'TELECOM_5G_BASEBAND' | 'OFFSHORE_WIND_CONVERTER';
  name: string;
  tagline: string;
  unitNoun: string;
  unitNounPlural: string;
  depotNoun: string;
  bayNoun: string;
  skuExamples: string[];
  typicalUnitCostUsd: number;
  downtimeRateUsdPerHr: number;
  expediteFreightUsd: number;
  leadTimeDays: number;
  complianceStandard: string;
  custodyImperative: string;
  badBayEquivalent: string;
}

export interface IndustryLensesResponse {
  ok: boolean;
  lenses: IndustryLensProfile[];
  projection: {
    lens: IndustryLensProfile;
    fleetUnits: number;
    monthlyFaultRatePct: number;
    projectedMonthlyFaults: number;
    baselineAnnualDowntimeUsd: number;
    optimizedAnnualSavingsUsd: number;
    avoidedBadBayDestructionUsd: number;
    totalAnnualValueUsd: number;
    assumptionsNote: string;
  };
}

export interface AutomationRuleBlueprint {
  id: string;
  name: string;
  trigger: string;
  summary: string;
  actionsUsed: string[];
  guardNote: string;
  jsonTemplate: Record<string, unknown>;
}

export interface AssetsImportResponse {
  ok: boolean;
  assetsAvailable: boolean;
  workspaceId: string | null;
  objectsScanned: number;
  slotsImported: number;
  cagesEnsured: number;
  skippedInvalid: number;
  note: string;
}

export interface DetectiveHealthResponse {
  ok: boolean;
  lastSuccessAt: number | null;
  ageMs: number | null;
  stale: boolean;
  alarmMessage: string | null;
}
