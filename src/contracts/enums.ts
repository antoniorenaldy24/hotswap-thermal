import { z } from 'zod';

/**
 * Authoritative Closed Enum Registry (`00_INDEX_INVARIANTS_GLOSSARY.md` §1.7).
 * DDL comments in `migrations/v001_init.sql` are checked against these exact sets (`T-DB-29`).
 */

export const COOLING_CLASSES = ['AIR', 'LIQUID_CDU'] as const;
export const CoolingClassSchema = z.enum(COOLING_CLASSES);
export type CoolingClass = z.infer<typeof CoolingClassSchema>;

export const SLOT_STATES = ['HEALTHY', 'WARN', 'FAULTED', 'SWAP_IN_PROGRESS', 'EMPTY'] as const;
export const SlotStateSchema = z.enum(SLOT_STATES);
export type SlotState = z.infer<typeof SlotStateSchema>;

export const BAY_STATES = ['OK', 'QUARANTINED', 'INSPECTION'] as const;
export const BayStateSchema = z.enum(BAY_STATES);
export type BayState = z.infer<typeof BayStateSchema>;

export const DOMAIN_KINDS = ['SYNC_TRAIN', 'ELASTIC_INF', 'NVLINK'] as const;
export const DomainKindSchema = z.enum(DOMAIN_KINDS);
export type DomainKind = z.infer<typeof DomainKindSchema>;

export const SERIAL_STATES = [
  'INSTALLED',
  'SPARE_AVAIL',
  'RESERVED',
  'PULLED',
  'QUARANTINED',
  'RMA_SHIPPED',
  'BURN_IN',
  'RETIRED_ARCHIVE',
] as const;
export const SerialStateSchema = z.enum(SERIAL_STATES);
export type SerialState = z.infer<typeof SerialStateSchema>;

export const LOT_STATUSES = ['INSUFFICIENT_N', 'OK', 'WATCH', 'QUARANTINED', 'RELEASED_OVERRIDE'] as const;
export const LotStatusSchema = z.enum(LOT_STATUSES);
export type LotStatus = z.infer<typeof LotStatusSchema>;

export const FAULT_AXES = ['SLOT_HW', 'CARD_HW', 'APP_IGNORED', 'UNMAPPED'] as const;
export const FaultAxisSchema = z.enum(FAULT_AXES);
export type FaultAxis = z.infer<typeof FaultAxisSchema>;

export const FAULT_POLICIES = ['OFFLINE', 'SWAP', 'RESET_REQUIRED', 'WARN', 'RECORD_ONLY'] as const;
export const FaultPolicySchema = z.enum(FAULT_POLICIES);
export type FaultPolicy = z.infer<typeof FaultPolicySchema>;

export const OBSERVED_SRCS = ['ABSOLUTE', 'RELATIVE_BOOT', 'INGEST_TIME'] as const;
export const ObservedSrcSchema = z.enum(OBSERVED_SRCS);
export type ObservedSrc = z.infer<typeof ObservedSrcSchema>;

export const INGEST_CHANNELS = ['WEBTRIGGER', 'LOG_DROP', 'MCP', 'SEEDER', 'CASCADE', 'PORTAL'] as const;
export const IngestChannelSchema = z.enum(INGEST_CHANNELS);
export type IngestChannel = z.infer<typeof IngestChannelSchema>;

export const MOVE_KINDS = [
  'GENESIS',
  'RESERVE',
  'RELEASE',
  'SWAP',
  'DOA_PULL',
  'BURN_IN_START',
  'RESTOCK',
  'BURN_IN_FAIL',
  'RMA_OUT',
  'RMA_RECEIVE',
  'ARCHIVE',
  'TRANSFER_OUT',
  'TRANSFER_IN',
  'RECONCILE',
] as const;
export const MoveKindSchema = z.enum(MOVE_KINDS);
export type MoveKind = z.infer<typeof MoveKindSchema>;

/** Note: BENCH_IN is state-only and writes no custody legs. */
export const LEG_EVENT_TYPES = [
  'GENESIS',
  'RMA_RECEIVE',
  'RESERVE',
  'RELEASE',
  'SWAP_PULL',
  'SWAP_INSTALL',
  'BURN_IN_START',
  'RESTOCK',
  'BURN_IN_FAIL',
  'RMA_OUT',
  'ARCHIVE',
  'TRANSFER_OUT',
  'TRANSFER_IN',
  'RECONCILE',
] as const;
export const LegEventTypeSchema = z.enum(LEG_EVENT_TYPES);
export type LegEventType = z.infer<typeof LegEventTypeSchema>;

/** Hashed into `custody_leg.entry_hash` (`02_DATA_STATE_CONCURRENCY.md` §3.5, B8). */
export const CUSTODY_CHANNELS = [
  'PORTAL',
  'NOC_SIMULATED',
  'UI',
  'MCP',
  'SEEDER',
  'CASCADE',
  'REAPER',
  'SYSTEM',
] as const;
export const CustodyChannelSchema = z.enum(CUSTODY_CHANNELS);
export type CustodyChannel = z.infer<typeof CustodyChannelSchema>;

export const MOVE_INTENT_STATUSES = ['STARTED', 'DONE', 'ABORTED', 'ROLLED_FORWARD', 'ROLLED_BACK'] as const;
export const MoveIntentStatusSchema = z.enum(MOVE_INTENT_STATUSES);
export type MoveIntentStatus = z.infer<typeof MoveIntentStatusSchema>;

export const COMMIT_STATES = ['PENDING', 'COMMITTED'] as const;
export const CommitStateSchema = z.enum(COMMIT_STATES);
export type CommitState = z.infer<typeof CommitStateSchema>;

export const SEAL_KINDS = ['EPOCH', 'ARCHIVE_SERIAL'] as const;
export const SealKindSchema = z.enum(SEAL_KINDS);
export type SealKind = z.infer<typeof SealKindSchema>;

export const SPARE_CAP_MODES = ['HARD_STALL', 'CHECKPOINT_RESTART'] as const;
export const SpareCapModeSchema = z.enum(SPARE_CAP_MODES);
export type SpareCapMode = z.infer<typeof SpareCapModeSchema>;

export const WAVE_STATUSES = [
  'PLANNED',
  'EXPIRED',
  'COMMITTING',
  'ACTIVE',
  'VERIFIED',
  'CLOSED',
  'CANCELLED',
] as const;
export const WaveStatusSchema = z.enum(WAVE_STATUSES);
export type WaveStatus = z.infer<typeof WaveStatusSchema>;

export const ASSIGN_KINDS = ['SPARE', 'EXPEDITE_RMA'] as const;
export const AssignKindSchema = z.enum(ASSIGN_KINDS);
export type AssignKind = z.infer<typeof AssignKindSchema>;

export const SCAN_STATES = [
  'PLANNED',
  'HOLD',
  'RESERVED',
  'PULLED_SCANNED',
  'INSTALLED_SCANNED',
  'VERIFIED',
  'RELEASED',
  'EXCEPTION',
  'FAILED_DOA',
  'EXPEDITE_PENDING',
] as const;
export const ScanStateSchema = z.enum(SCAN_STATES);
export type ScanState = z.infer<typeof ScanStateSchema>;

export const VERIFY_EVIDENCES = ['PORTAL_POWER_ON_OK', 'NOC_CONFIRM', 'TELEMETRY_SIGHTING'] as const;
export const VerifyEvidenceSchema = z.enum(VERIFY_EVIDENCES);
export type VerifyEvidence = z.infer<typeof VerifyEvidenceSchema>;

export const RETRY_REASONS = ['DOA_RETRY', 'EXPEDITE_UPGRADE', 'EXCEPTION_REPLAN'] as const;
export const RetryReasonSchema = z.enum(RETRY_REASONS);
export type RetryReason = z.infer<typeof RetryReasonSchema>;

export const ASSIGNMENT_REASONS = [
  'PULLED_MISMATCH',
  'WRONG_CARD_IN_SLOT',
  'LABEL_UNREADABLE',
  'OTHER',
  'SUBSTITUTION_CROSS_CAGE',
  'SUBSTITUTION_REJECTED',
  'WAVE_CANCELLED',
  'WAVE_NOT_ACTIVE',
  'COMMIT_REVERTED',
  'SLOT_CLAIMED_ELSEWHERE',
  'EXPEDITE_SUPERSEDED',
  'EXPEDITE_HANDED_OFF',
  'BAY_QUARANTINED_REPEAT_DOA',
  'HOLD_EXPIRED',
  'HOLD_REJECTED',
] as const;
export const AssignmentReasonSchema = z.enum(ASSIGNMENT_REASONS);
export type AssignmentReason = z.infer<typeof AssignmentReasonSchema>;

export const SUBSTITUTION_REJECT_REASONS = [
  'STATE',
  'SKU',
  'COOLING',
  'COMPAT',
  'VBIOS',
  'LOT',
  'NTF',
  'RESERVED_ELSEWHERE',
  'NOT_A_SPARE',
  'INSTALLED_ELSEWHERE',
  'UNKNOWN_SERIAL',
] as const;
export const SubstitutionRejectReasonSchema = z.enum(SUBSTITUTION_REJECT_REASONS);
export type SubstitutionRejectReason = z.infer<typeof SubstitutionRejectReasonSchema>;

export const RMA_STATES = [
  'OPEN_BENCH',
  'BENCH_PASS_NTF',
  'BENCH_FAIL',
  'RMA_REQUESTED',
  'SHIPPED',
  'REPLACEMENT_RECEIVED',
  'CLOSED_RESTOCKED',
  'CLOSED_CREDIT',
  'CLOSED_SCRAPPED',
  'CLOSED_NTF',
] as const;
export const RmaStateSchema = z.enum(RMA_STATES);
export type RmaState = z.infer<typeof RmaStateSchema>;

export const BURN_IN_VERDICTS = ['PASS', 'FAIL', 'INCONCLUSIVE'] as const;
export const BurnInVerdictSchema = z.enum(BURN_IN_VERDICTS);
export type BurnInVerdict = z.infer<typeof BurnInVerdictSchema>;

export const DELTA_ORIGINS = ['CUSTODY', 'DRIFT'] as const;
export const DeltaOriginSchema = z.enum(DELTA_ORIGINS);
export type DeltaOrigin = z.infer<typeof DeltaOriginSchema>;

export const NETBOX_TARGET_KINDS = ['MODULE', 'INVENTORY_ITEM'] as const;
export const NetboxTargetKindSchema = z.enum(NETBOX_TARGET_KINDS);
export type NetboxTargetKind = z.infer<typeof NetboxTargetKindSchema>;

export const ACK_STATES = ['PENDING', 'PUBLISHED', 'ACKED', 'REJECTED', 'SUPERSEDED'] as const;
export const AckStateSchema = z.enum(ACK_STATES);
export type AckState = z.infer<typeof AckStateSchema>;

export const DRIFT_VERDICTS = [
  'IN_FLIGHT',
  'CONVERGED',
  'NETBOX_STALE',
  'UNRECORDED_SWAP',
  'WALKDOWN_REQ',
  'CONFLICT_3WAY',
  'CONVERGED_UNOBSERVED',
  'UNVERIFIED_DIVERGENCE',
] as const;
export const DriftVerdictSchema = z.enum(DRIFT_VERDICTS);
export type DriftVerdict = z.infer<typeof DriftVerdictSchema>;

export const JOB_TYPES = [
  'SEED_DEMO',
  'CLEANUP_DEMO',
  'SOLVE_LARGE',
  'APPLY_SIGNALS',
  'APPLY_ACK',
  'ESCALATION_PACK',
  'LLM_DRAFT',
  'PUBLISH_PROPERTIES',
  'LOT_RECOMPUTE',
  'DRIFT_RUN',
  'SYNC_PORTAL_PARTICIPANTS',
  'PRUNE_CUSTODY',
  'DETECTIVE_SWEEP',
  'APPLY_THERMAL_TELEMETRY',
] as const;
export const JobTypeSchema = z.enum(JOB_TYPES);
export type JobType = z.infer<typeof JobTypeSchema>;

export const JOB_STATUSES = ['QUEUED', 'RUNNING', 'PAUSED_BUDGET', 'DONE', 'FAILED', 'CANCELLED'] as const;
export const JobStatusSchema = z.enum(JOB_STATUSES);
export type JobStatus = z.infer<typeof JobStatusSchema>;

/** Only job types permitted through `enqueueFromMcp` (`04` §5.5 item 7). */
export const MCP_ENQUEUEABLE_JOB_TYPES = [
  'SYNC_PORTAL_PARTICIPANTS',
  'PUBLISH_PROPERTIES',
  'LLM_DRAFT',
] as const;
export const McpEnqueueableSchema = z.enum(MCP_ENQUEUEABLE_JOB_TYPES);
export type McpEnqueueable = z.infer<typeof McpEnqueueableSchema>;

export const INTEGRITY_FINDING_KINDS = [
  'VALIDATOR_BYPASS',
  'PROPERTY_TAMPER',
  'CHAIN_BREAK',
  'SIG_INVALID',
  'ORPHAN_INTENT',
  'STALE_RESERVATION',
  'DOMAIN_OVERLAP',
  'OVERRIDE_USED',
  'PROJECTION_DRIFT',
  'ASSETS_WRITEBACK_FAILED',
] as const;
export const IntegrityFindingKindSchema = z.enum(INTEGRITY_FINDING_KINDS);
export type IntegrityFindingKind = z.infer<typeof IntegrityFindingKindSchema>;

export const HINT_TYPES = [
  'FAULT_RECORDED',
  'SLOT_STATE_CHANGED',
  'BAY_STATE_CHANGED',
  'WAVE_PLANNED',
  'WAVE_COMMITTED',
  'ASSIGNMENT_SCANNED',
  'RETRY_PLAN_READY',
  'POWER_ON_PENDING',
  'WAVE_VERIFIED',
  'WAVE_CLOSED',
  'LOT_STATUS_CHANGED',
  'RMA_CHANGED',
  'DRIFT_RUN_PROGRESS',
  'BRIDGE_ACKED',
  'JOB_PROGRESS',
  'SEED_PROGRESS',
  'SEED_DONE',
  'CLEANUP_DONE',
  'LLM_DRAFT_READY',
  'INTEGRITY_FINDING',
  'AGENT_CALL',
  'DISPATCH_HOLD_CREATED',
  'DISPATCH_APPROVED',
  'DISPATCH_HOLD_EXPIRED',
  'THERMAL_ALARM',
  'DOSSIER_PUBLISHED',
] as const;
export const HintTypeSchema = z.enum(HINT_TYPES);
export type HintType = z.infer<typeof HintTypeSchema>;

export const AGENT_CALL_SOURCES = ['MCP', 'ROVO', 'AUTOMATION', 'CONSOLE', 'UI'] as const;
export const AgentCallSourceSchema = z.enum(AGENT_CALL_SOURCES);
export type AgentCallSource = z.infer<typeof AgentCallSourceSchema>;

export const AGENT_CALL_VERDICTS = ['ALLOWED', 'DENIED', 'ERROR', 'HOLD_CREATED'] as const;
export const AgentCallVerdictSchema = z.enum(AGENT_CALL_VERDICTS);
export type AgentCallVerdict = z.infer<typeof AgentCallVerdictSchema>;

export const DISPATCH_APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED'] as const;
export const DispatchApprovalStatusSchema = z.enum(DISPATCH_APPROVAL_STATUSES);
export type DispatchApprovalStatus = z.infer<typeof DispatchApprovalStatusSchema>;
