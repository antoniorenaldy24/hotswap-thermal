-- HOTSWAP-THERMAL v001_init.sql — 41 TiDB-legal Forge SQL tables (SSOT 02 §3.2)
-- Macros expanded at build time by migrations/build.ts: ID, KEY, PATH, LOC, H64, AAID, DEMO, TS, TXT(n)

CREATE TABLE app_config (cfg_key KEY PRIMARY KEY, cfg_value MEDIUMTEXT NOT NULL, updated_at TS, updated_by AAID NOT NULL);

CREATE TABLE chassis_profile (
  chassis_type KEY PRIMARY KEY, gpus_per_node SMALLINT NOT NULL, fru_blast_gpus SMALLINT NOT NULL,
  swap_min SMALLINT NOT NULL, cooling_class KEY NOT NULL, demo_batch_id DEMO);

CREATE TABLE sku_profile (
  sku_class KEY PRIMARY KEY, lead_time_days SMALLINT NOT NULL, expedite_cents INT NOT NULL,
  expedite_eta_min INT NOT NULL, lambda_prior_fail INT NOT NULL DEFAULT 1,
  lambda_prior_gpu_days INT NOT NULL DEFAULT 4000, demo_batch_id DEMO);

CREATE TABLE spare_cage (
  cage_id KEY PRIMARY KEY, site_code KEY NOT NULL, hall KEY NOT NULL, project_key VARCHAR(16) NOT NULL,
  tech_cap_swaps SMALLINT NOT NULL,
  labor_cents INT NOT NULL,
  remote_hands_aaids MEDIUMTEXT NOT NULL,
  bridge_issue_key VARCHAR(32) NULL,
  version INT NOT NULL DEFAULT 0, demo_batch_id DEMO);

CREATE TABLE cage_eta (cage_id KEY NOT NULL, rack_path PATH NOT NULL, eta_min INT NOT NULL, demo_batch_id DEMO,
  PRIMARY KEY (cage_id, rack_path));

CREATE TABLE topo_slot (
  slot_id ID PRIMARY KEY, slot_path PATH NOT NULL, node_path PATH NOT NULL, rack_path PATH NOT NULL,
  hall KEY NOT NULL, row_code KEY NOT NULL, gpu_index TINYINT NOT NULL, chassis_type KEY NOT NULL,
  cooling_class KEY NOT NULL, required_sku KEY NOT NULL, compat_bits BIGINT NOT NULL DEFAULT 0,
  min_vbios_int INT NOT NULL DEFAULT 0, home_cage_id KEY NOT NULL, installed_sn KEY NULL,
  claim_wave_id ID NULL,
  slot_state KEY NOT NULL DEFAULT 'HEALTHY',         -- ENUM:SlotState:HEALTHY|WARN|FAULTED|SWAP_IN_PROGRESS|EMPTY
  bay_state KEY NOT NULL DEFAULT 'OK',               -- ENUM:BayState:OK|QUARANTINED|INSPECTION
  bay_cleared_at BIGINT NOT NULL DEFAULT 0, bay_reason TXT(255) NULL, warn_until BIGINT NOT NULL DEFAULT 0,
  assets_object_id VARCHAR(64) NULL, version INT NOT NULL DEFAULT 0, updated_at TS, demo_batch_id DEMO,
  UNIQUE KEY uk_path (slot_path), KEY idx_rack (rack_path), KEY idx_state (slot_state),
  KEY idx_bay (bay_state), KEY idx_cage (home_cage_id), KEY idx_claim (claim_wave_id), KEY idx_demo (demo_batch_id));

CREATE TABLE node_pci_map (node_path PATH NOT NULL, pci_bus_id VARCHAR(16) CHARACTER SET ascii NOT NULL,
  gpu_index TINYINT NOT NULL, slot_path PATH NOT NULL, demo_batch_id DEMO,
  PRIMARY KEY (node_path, pci_bus_id), UNIQUE KEY uk_slot (slot_path));

CREATE TABLE host_alias (hostname VARCHAR(253) CHARACTER SET ascii PRIMARY KEY, node_path PATH NOT NULL, demo_batch_id DEMO);

CREATE TABLE job_domain (
  domain_id ID PRIMARY KEY,
  domain_kind KEY NOT NULL,                          -- ENUM:DomainKind:SYNC_TRAIN|ELASTIC_INF|NVLINK
  name TXT(128) NOT NULL, gpu_count INT NOT NULL, replica_gpus SMALLINT NOT NULL DEFAULT 1,
  rate_cents_gpu_hr INT NOT NULL DEFAULT 0, ckpt_interval_min SMALLINT NOT NULL DEFAULT 30,
  restart_min SMALLINT NOT NULL DEFAULT 15, demo_batch_id DEMO);

CREATE TABLE domain_member (
  domain_id ID NOT NULL, slot_path PATH NOT NULL,
  job_marker TINYINT NULL,
  demo_batch_id DEMO, PRIMARY KEY (domain_id, slot_path),
  UNIQUE KEY uk_one_job_per_slot (slot_path, job_marker), KEY idx_slot (slot_path));

CREATE TABLE serial_unit (
  serial KEY PRIMARY KEY, gpu_uuid VARCHAR(64) CHARACTER SET ascii NULL, sku_class KEY NOT NULL,
  lot_id VARCHAR(48) CHARACTER SET ascii NOT NULL, vbios_int INT NOT NULL, cooling_class KEY NOT NULL,
  compat_bits BIGINT NOT NULL DEFAULT 0, location_ref LOC NOT NULL,
  state KEY NOT NULL,                                -- ENUM:SerialState:INSTALLED|SPARE_AVAIL|RESERVED|PULLED|QUARANTINED|RMA_SHIPPED|BURN_IN|RETIRED_ARCHIVE
  lineage_id ID NOT NULL, generation SMALLINT NOT NULL DEFAULT 0, ntf_count SMALLINT NOT NULL DEFAULT 0,
  card_suspect TINYINT NOT NULL DEFAULT 0, first_install_at BIGINT NOT NULL DEFAULT 0,
  burn_in_started_at BIGINT NOT NULL DEFAULT 0, pending_intent ID NULL, last_custody_ref VARCHAR(48) NULL,
  assets_object_id VARCHAR(64) NULL, version INT NOT NULL DEFAULT 0, updated_at TS, demo_batch_id DEMO,
  UNIQUE KEY uk_uuid (gpu_uuid), KEY idx_pool (state, sku_class, location_ref), KEY idx_lot (sku_class, lot_id),
  KEY idx_lineage (lineage_id), KEY idx_pending (pending_intent), KEY idx_demo (demo_batch_id));

CREATE TABLE lot_health (
  sku_class KEY NOT NULL, lot_id VARCHAR(48) CHARACTER SET ascii NOT NULL, n_eff INT NOT NULL, k_fail INT NOT NULL,
  p_mean_ppm INT NOT NULL, p_lo_ppm INT NOT NULL, p_hi_ppm INT NOT NULL,
  status KEY NOT NULL,                               -- ENUM:LotStatus:INSUFFICIENT_N|OK|WATCH|QUARANTINED|RELEASED_OVERRIDE
  computed_at TS, override_by AAID NULL, override_reason TXT(512) NULL, demo_batch_id DEMO,
  PRIMARY KEY (sku_class, lot_id));

CREATE TABLE fault_event (
  dedupe_hash H64 PRIMARY KEY, event_id ID NOT NULL, slot_path PATH NOT NULL, serial KEY NULL,
  gpu_uuid VARCHAR(64) CHARACTER SET ascii NULL, signal_code VARCHAR(32) CHARACTER SET ascii NOT NULL,
  xid_code SMALLINT NULL,
  fault_axis KEY NOT NULL,                           -- ENUM:FaultAxis:SLOT_HW|CARD_HW|APP_IGNORED|UNMAPPED
  policy KEY NOT NULL,                               -- ENUM:FaultPolicy:OFFLINE|SWAP|RESET_REQUIRED|WARN|RECORD_ONLY
  observed_at TS,
  observed_src KEY NOT NULL,                         -- ENUM:ObservedSrc:ABSOLUTE|RELATIVE_BOOT|INGEST_TIME
  ingest_channel KEY NOT NULL,                       -- ENUM:IngestChannel:WEBTRIGGER|LOG_DROP|MCP|SEEDER|CASCADE|PORTAL
  raw_excerpt TXT(255) NULL, reporter AAID NULL, applied_at BIGINT NOT NULL DEFAULT 0, demo_batch_id DEMO,
  UNIQUE KEY uk_event (event_id), KEY idx_slot_axis_time (slot_path, fault_axis, observed_at),
  KEY idx_serial_time (serial, observed_at), KEY idx_unapplied (applied_at), KEY idx_demo (demo_batch_id));

CREATE TABLE cage_ledger_head (
  cage_id KEY PRIMARY KEY, seq INT NOT NULL DEFAULT 0, head_hash H64 NOT NULL, head_intent_id ID NULL,
  signed_root_b64 VARCHAR(128) CHARACTER SET ascii NULL, sig_key_id KEY NULL,
  lease_owner ID NULL, lease_until BIGINT NOT NULL DEFAULT 0,
  pruned_through_seq INT NOT NULL DEFAULT 0, pruned_anchor_hash H64 NULL, pruned_seal_id ID NULL,
  updated_at TS, demo_batch_id DEMO);

CREATE TABLE custody_leg (
  cage_id KEY NOT NULL, seq INT NOT NULL, leg SMALLINT NOT NULL, intent_id ID NOT NULL,
  prev_intent_id ID NULL,
  serial KEY NOT NULL, loc_ref LOC NOT NULL, delta TINYINT NOT NULL,
  event_type KEY NOT NULL,                           -- ENUM:LegEventType:GENESIS|RMA_RECEIVE|RESERVE|RELEASE|SWAP_PULL|SWAP_INSTALL|BURN_IN_START|RESTOCK|BURN_IN_FAIL|RMA_OUT|ARCHIVE|TRANSFER_OUT|TRANSFER_IN|RECONCILE
  channel KEY NOT NULL,                              -- ENUM:CustodyChannel:PORTAL|NOC_SIMULATED|UI|MCP|SEEDER|CASCADE|REAPER|SYSTEM
  serial_version INT NOT NULL, actor_aaid AAID NOT NULL, issue_key VARCHAR(32) NULL, wave_id ID NULL,
  prev_hash H64 NOT NULL, entry_hash H64 NOT NULL,
  commit_state KEY NOT NULL DEFAULT 'PENDING',       -- ENUM:CommitState:PENDING|COMMITTED
  created_at TS, demo_batch_id DEMO,
  PRIMARY KEY (cage_id, seq, leg), KEY idx_serial (serial, serial_version), KEY idx_intent (intent_id),
  KEY idx_prev_intent (prev_intent_id), KEY idx_loc_time (loc_ref, created_at), KEY idx_issue (issue_key),
  KEY idx_wave (wave_id), KEY idx_demo (demo_batch_id));

CREATE TABLE move_intent (
  intent_id ID PRIMARY KEY,
  kind KEY NOT NULL,                                 -- ENUM:MoveKind:GENESIS|RESERVE|RELEASE|SWAP|DOA_PULL|BURN_IN_START|RESTOCK|BURN_IN_FAIL|RMA_OUT|RMA_RECEIVE|ARCHIVE|TRANSFER_OUT|TRANSFER_IN|RECONCILE
  cage_id KEY NOT NULL,
  items_json MEDIUMTEXT NOT NULL,
  status KEY NOT NULL,                               -- ENUM:MoveIntentStatus:STARTED|DONE|ABORTED|ROLLED_FORWARD|ROLLED_BACK
  actor_aaid AAID NOT NULL, issue_key VARCHAR(32) NULL, wave_id ID NULL,
  client_request_id VARCHAR(64) CHARACTER SET ascii NULL, created_at TS, updated_at TS, demo_batch_id DEMO,
  UNIQUE KEY uk_client_req (client_request_id), KEY idx_status_time (status, created_at),
  KEY idx_cage_status (cage_id, status));

CREATE TABLE custody_seal (
  seal_id ID PRIMARY KEY, cage_id KEY NOT NULL,
  kind KEY NOT NULL,                                 -- ENUM:SealKind:EPOCH|ARCHIVE_SERIAL
  serial KEY NULL, from_seq INT NOT NULL, to_seq INT NOT NULL, leg_count INT NOT NULL, merkle_root H64 NOT NULL,
  to_head_hash H64 NULL, to_head_intent_id ID NULL,
  epoch_refs_json MEDIUMTEXT NULL,
  sig_b64 VARCHAR(128) CHARACTER SET ascii NOT NULL, sig_key_id KEY NOT NULL, sealed_at TS,
  exported_at BIGINT NOT NULL DEFAULT 0, export_sha256 H64 NULL, demo_batch_id DEMO,
  KEY idx_cage (cage_id, to_seq), KEY idx_serial (serial));

CREATE TABLE signing_key (key_id KEY PRIMARY KEY, purpose KEY NOT NULL, alg KEY NOT NULL,
  public_key_b64 VARCHAR(64) CHARACTER SET ascii NOT NULL, created_at TS, retired_at BIGINT NOT NULL DEFAULT 0);

CREATE TABLE swap_wave (
  wave_id ID PRIMARY KEY,
  status KEY NOT NULL,                               -- ENUM:WaveStatus:PLANNED|EXPIRED|COMMITTING|ACTIVE|VERIFIED|CLOSED|CANCELLED
  scope_path VARCHAR(160) CHARACTER SET ascii NULL,
  spare_cap_mode KEY NOT NULL,                       -- ENUM:SpareCapMode:HARD_STALL|CHECKPOINT_RESTART
  input_digest H64 NOT NULL, plan_digest H64 NOT NULL, cert_sha256 H64 NOT NULL, cert_chunks SMALLINT NOT NULL,
  cert_verified TINYINT NOT NULL, max_violation BIGINT NOT NULL, residual_arcs INT NOT NULL,
  optimal_obj60 BIGINT NOT NULL, greedy_obj60 BIGINT NOT NULL, optimal_cash60 BIGINT NOT NULL, greedy_cash60 BIGINT NOT NULL,
  fault_count SMALLINT NOT NULL, expedite_count SMALLINT NOT NULL, blocked_bay_count SMALLINT NOT NULL,
  pinned_count SMALLINT NOT NULL DEFAULT 0, solver_ms INT NOT NULL,
  jira_issue_key VARCHAR(32) NULL, jira_project_key VARCHAR(16) NULL, expires_at BIGINT NOT NULL,
  created_by AAID NOT NULL, created_at TS, updated_at TS, version INT NOT NULL DEFAULT 0, demo_batch_id DEMO,
  UNIQUE KEY uk_issue (jira_issue_key), KEY idx_status (status, created_at), KEY idx_demo (demo_batch_id));

CREATE TABLE swap_assignment (
  wave_id ID NOT NULL, slot_path PATH NOT NULL, attempt SMALLINT NOT NULL DEFAULT 0,
  assign_kind KEY NOT NULL,                          -- ENUM:AssignKind:SPARE|EXPEDITE_RMA
  pulled_serial_expected KEY NULL, pulled_serial_scanned KEY NULL, assigned_serial KEY NULL,
  installed_serial_scanned KEY NULL, substitution_of KEY NULL, source_cage_id KEY NULL,
  eta_min INT NOT NULL, edge_obj60 BIGINT NOT NULL, edge_cash60 BIGINT NOT NULL,
  plan_digest H64 NULL,
  scan_state KEY NOT NULL,                           -- ENUM:ScanState:PLANNED|HOLD|RESERVED|PULLED_SCANNED|INSTALLED_SCANNED|VERIFIED|RELEASED|EXCEPTION|FAILED_DOA|EXPEDITE_PENDING
  exception_code KEY NULL,                           -- ENUM:AssignmentReason:PULLED_MISMATCH|WRONG_CARD_IN_SLOT|LABEL_UNREADABLE|OTHER|SUBSTITUTION_CROSS_CAGE|SUBSTITUTION_REJECTED|WAVE_CANCELLED|WAVE_NOT_ACTIVE|COMMIT_REVERTED|SLOT_CLAIMED_ELSEWHERE|EXPEDITE_SUPERSEDED|EXPEDITE_HANDED_OFF|BAY_QUARANTINED_REPEAT_DOA|HOLD_EXPIRED|HOLD_REJECTED
  scanned_by AAID NULL, pull_intent_id ID NULL, custody_intent_id ID NULL,
  installed_at BIGINT NOT NULL DEFAULT 0, verified_at BIGINT NOT NULL DEFAULT 0,
  verify_evidence KEY NULL,                          -- ENUM:VerifyEvidence:PORTAL_POWER_ON_OK|NOC_CONFIRM|TELEMETRY_SIGHTING
  version INT NOT NULL DEFAULT 0, demo_batch_id DEMO,
  PRIMARY KEY (wave_id, slot_path, attempt), KEY idx_assigned (assigned_serial), KEY idx_state (scan_state),
  KEY idx_slot_state (slot_path, scan_state));

CREATE TABLE retry_plan (
  wave_id ID NOT NULL, slot_path PATH NOT NULL, for_attempt SMALLINT NOT NULL,
  reason KEY NOT NULL,                               -- ENUM:RetryReason:DOA_RETRY|EXPEDITE_UPGRADE|EXCEPTION_REPLAN
  assign_kind KEY NOT NULL,                          -- ENUM:AssignKind:SPARE|EXPEDITE_RMA
  serial KEY NULL, source_cage_id KEY NULL, eta_min INT NOT NULL, edge_obj60 BIGINT NOT NULL, edge_cash60 BIGINT NOT NULL,
  input_digest H64 NOT NULL, plan_digest H64 NOT NULL, cert_sha256 H64 NOT NULL, cert_json MEDIUMTEXT NOT NULL,
  cert_verified TINYINT NOT NULL, expires_at BIGINT NOT NULL, consumed_at BIGINT NOT NULL DEFAULT 0,
  version INT NOT NULL DEFAULT 0, created_at TS, demo_batch_id DEMO,
  PRIMARY KEY (wave_id, slot_path, for_attempt), KEY idx_exp (consumed_at, expires_at));

CREATE TABLE wave_cert_chunk (wave_id ID NOT NULL, chunk_no SMALLINT NOT NULL, body MEDIUMTEXT NOT NULL,
  demo_batch_id DEMO, PRIMARY KEY (wave_id, chunk_no));

CREATE TABLE lineage (lineage_id ID PRIMARY KEY, root_serial KEY NOT NULL, generations SMALLINT NOT NULL DEFAULT 1,
  rma_count_365d SMALLINT NOT NULL DEFAULT 0, lemon_level TINYINT NOT NULL DEFAULT 0, escalation_pack_id ID NULL,
  updated_at TS, demo_batch_id DEMO);

CREATE TABLE rma_case (
  rma_id ID PRIMARY KEY, serial KEY NOT NULL, lineage_id ID NOT NULL,
  state KEY NOT NULL,                                -- ENUM:RmaState:OPEN_BENCH|BENCH_PASS_NTF|BENCH_FAIL|RMA_REQUESTED|SHIPPED|REPLACEMENT_RECEIVED|CLOSED_RESTOCKED|CLOSED_CREDIT|CLOSED_SCRAPPED|CLOSED_NTF
  trigger_event_id ID NULL, fault_axis KEY NOT NULL, oem_rma_ref VARCHAR(64) NULL, jira_issue_key VARCHAR(32) NULL,
  replacement_serial KEY NULL, opened_at TS, updated_at TS, closed_at BIGINT NOT NULL DEFAULT 0,
  version INT NOT NULL DEFAULT 0, demo_batch_id DEMO,
  KEY idx_serial (serial), KEY idx_lineage (lineage_id, opened_at), KEY idx_state (state));

CREATE TABLE burn_in_result (result_id ID PRIMARY KEY, serial KEY NOT NULL, rma_id ID NULL, source KEY NOT NULL,
  level TINYINT NOT NULL,
  verdict KEY NOT NULL,                              -- ENUM:BurnInVerdict:PASS|FAIL|INCONCLUSIVE
  details_json MEDIUMTEXT NOT NULL, started_at TS, finished_at TS,
  recorded_by AAID NOT NULL, demo_batch_id DEMO, KEY idx_serial (serial, finished_at));

CREATE TABLE escalation_pack (pack_id ID PRIMARY KEY, lineage_id ID NOT NULL, lemon_level TINYINT NOT NULL,
  sha256 H64 NOT NULL, markdown MEDIUMTEXT NOT NULL, bundle_json MEDIUMTEXT NOT NULL, cover_letter MEDIUMTEXT NULL,
  cover_source KEY NOT NULL, created_at TS, created_by AAID NOT NULL, demo_batch_id DEMO, KEY idx_lineage (lineage_id));

CREATE TABLE netbox_delta (
  delta_id ID PRIMARY KEY, cage_id KEY NOT NULL, custody_seq INT NOT NULL, slot_path PATH NOT NULL,
  origin KEY NOT NULL,                               -- ENUM:DeltaOrigin:CUSTODY|DRIFT
  dedupe_key VARCHAR(160) CHARACTER SET ascii NOT NULL,
  order_key CHAR(36) CHARACTER SET ascii NOT NULL,
  wave_id ID NULL, jira_issue_key VARCHAR(32) NULL,
  target_kind KEY NOT NULL,                          -- ENUM:NetboxTargetKind:MODULE|INVENTORY_ITEM
  netbox_object_id INT NULL, selector_json VARCHAR(512) NOT NULL,
  precondition_serial KEY NULL, precondition_alt_serial KEY NULL, new_serial KEY NULL,
  patch_json MEDIUMTEXT NOT NULL,
  ack_state KEY NOT NULL DEFAULT 'PENDING',          -- ENUM:AckState:PENDING|PUBLISHED|ACKED|REJECTED|SUPERSEDED
  reject_reason TXT(255) NULL, runner_id VARCHAR(64) NULL, published_at BIGINT NOT NULL DEFAULT 0,
  acked_at BIGINT NOT NULL DEFAULT 0, created_at TS, demo_batch_id DEMO,
  UNIQUE KEY uk_dedupe (dedupe_key), KEY idx_cage_seq_slot (cage_id, custody_seq, slot_path),
  KEY idx_ack (ack_state, cage_id, custody_seq), KEY idx_slot_pending (slot_path, ack_state, order_key),
  KEY idx_issue (jira_issue_key));

CREATE TABLE snapshot (snapshot_id ID PRIMARY KEY, kind KEY NOT NULL, source KEY NOT NULL, status KEY NOT NULL,
  expected_chunks SMALLINT NOT NULL, received_chunks SMALLINT NOT NULL DEFAULT 0, row_count INT NOT NULL DEFAULT 0,
  content_sha H64 NULL, coverage_json MEDIUMTEXT NULL, created_at TS, created_by VARCHAR(128) NOT NULL, demo_batch_id DEMO);

CREATE TABLE snapshot_row (snapshot_id ID NOT NULL, slot_path PATH NOT NULL, serial KEY NULL, ext_id INT NULL,
  ext_selector VARCHAR(256) NULL, demo_batch_id DEMO, PRIMARY KEY (snapshot_id, slot_path));

CREATE TABLE drift_run (run_id ID PRIMARY KEY, netbox_snapshot_id ID NOT NULL, telemetry_snapshot_id ID NULL,
  status KEY NOT NULL, cursor_path PATH NULL, counts_json VARCHAR(1024) NOT NULL, started_at TS,
  finished_at BIGINT NOT NULL DEFAULT 0, created_by AAID NOT NULL, demo_batch_id DEMO);

CREATE TABLE drift_finding (finding_id ID PRIMARY KEY, run_id ID NOT NULL, slot_path PATH NOT NULL,
  ledger_sn KEY NULL, netbox_sn KEY NULL, telemetry_sn KEY NULL, t_covered TINYINT NOT NULL,
  verdict KEY NOT NULL,                              -- ENUM:DriftVerdict:IN_FLIGHT|CONVERGED|NETBOX_STALE|UNRECORDED_SWAP|WALKDOWN_REQ|CONFLICT_3WAY|CONVERGED_UNOBSERVED|UNVERIFIED_DIVERGENCE
  resolution KEY NOT NULL DEFAULT 'OPEN', delta_id ID NULL, created_at TS, demo_batch_id DEMO,
  UNIQUE KEY uk_run_slot (run_id, slot_path), KEY idx_run_verdict (run_id, verdict));

CREATE TABLE webhook_nonce (nonce_hash H64 PRIMARY KEY, key_id KEY NOT NULL, expires_at TS, KEY idx_exp (expires_at));
CREATE TABLE idempotency_record (idem_hash H64 PRIMARY KEY, tool KEY NOT NULL, response_json MEDIUMTEXT NOT NULL,
  created_at TS, expires_at TS, KEY idx_exp (expires_at));
CREATE TABLE llm_cache (fact_digest H64 NOT NULL, kind KEY NOT NULL, output MEDIUMTEXT NOT NULL, model KEY NOT NULL,
  created_at TS, PRIMARY KEY (fact_digest, kind));

CREATE TABLE job (job_id ID PRIMARY KEY,
  job_type KEY NOT NULL,                             -- ENUM:JobType:SEED_DEMO|CLEANUP_DEMO|SOLVE_LARGE|APPLY_SIGNALS|APPLY_ACK|ESCALATION_PACK|LLM_DRAFT|PUBLISH_PROPERTIES|LOT_RECOMPUTE|DRIFT_RUN|SYNC_PORTAL_PARTICIPANTS|PRUNE_CUSTODY|DETECTIVE_SWEEP|APPLY_THERMAL_TELEMETRY
  status KEY NOT NULL,                               -- ENUM:JobStatus:QUEUED|RUNNING|PAUSED_BUDGET|DONE|FAILED|CANCELLED
  coalesce_key VARCHAR(96) CHARACTER SET ascii NULL, queued_marker TINYINT NULL,
  lease_owner ID NULL, lease_until BIGINT NOT NULL DEFAULT 0, cursor_json MEDIUMTEXT NOT NULL, params_json MEDIUMTEXT NOT NULL,
  progress_ppm INT NOT NULL DEFAULT 0, sql_ms_total BIGINT NOT NULL DEFAULT 0, attempts SMALLINT NOT NULL DEFAULT 0,
  last_error TXT(512) NULL, created_by AAID NOT NULL, created_at TS, updated_at TS, demo_batch_id DEMO,
  KEY idx_status (status, job_type), UNIQUE KEY uk_coalesce (job_type, coalesce_key, queued_marker));
CREATE TABLE job_mutex (mutex_key KEY PRIMARY KEY, owner ID NULL, lease_until BIGINT NOT NULL DEFAULT 0);

CREATE TABLE integrity_finding (finding_id ID PRIMARY KEY,
  kind KEY NOT NULL,                                 -- ENUM:IntegrityFindingKind:VALIDATOR_BYPASS|PROPERTY_TAMPER|CHAIN_BREAK|SIG_INVALID|ORPHAN_INTENT|STALE_RESERVATION|DOMAIN_OVERLAP|OVERRIDE_USED|PROJECTION_DRIFT|ASSETS_WRITEBACK_FAILED
  subject_ref VARCHAR(128) NOT NULL, severity KEY NOT NULL, status KEY NOT NULL DEFAULT 'OPEN',
  open_marker TINYINT NULL DEFAULT 1,
  details_json MEDIUMTEXT NOT NULL, detected_at TS, resolved_at BIGINT NOT NULL DEFAULT 0, resolved_by AAID NULL, demo_batch_id DEMO,
  UNIQUE KEY uk_kind_subject_open (kind, subject_ref, open_marker), KEY idx_kind_status (kind, status));

CREATE TABLE ui_event (event_id ID PRIMARY KEY,
  type KEY NOT NULL,                                 -- ENUM:HintType:FAULT_RECORDED|SLOT_STATE_CHANGED|BAY_STATE_CHANGED|WAVE_PLANNED|WAVE_COMMITTED|ASSIGNMENT_SCANNED|RETRY_PLAN_READY|POWER_ON_PENDING|WAVE_VERIFIED|WAVE_CLOSED|LOT_STATUS_CHANGED|RMA_CHANGED|DRIFT_RUN_PROGRESS|BRIDGE_ACKED|JOB_PROGRESS|SEED_PROGRESS|SEED_DONE|CLEANUP_DONE|LLM_DRAFT_READY|INTEGRITY_FINDING|AGENT_CALL|DISPATCH_HOLD_CREATED|DISPATCH_APPROVED|DISPATCH_HOLD_EXPIRED|THERMAL_ALARM|DOSSIER_PUBLISHED
  refs_json VARCHAR(2048) NOT NULL, created_at TS, KEY idx_created (created_at));
CREATE TABLE audit_log (audit_id ID PRIMARY KEY, actor_aaid AAID NOT NULL, action KEY NOT NULL, subject VARCHAR(128) NOT NULL,
  details_json MEDIUMTEXT NOT NULL, created_at TS, KEY idx_time (created_at));
CREATE TABLE demo_batch (batch_id KEY PRIMARY KEY, seed BIGINT NOT NULL, profile KEY NOT NULL, status KEY NOT NULL,
  created_by AAID NOT NULL, created_at TS, cleaned_at BIGINT NOT NULL DEFAULT 0, counts_json MEDIUMTEXT NOT NULL);
CREATE TABLE demo_artifact (batch_id KEY NOT NULL, kind KEY NOT NULL, ref VARCHAR(128) NOT NULL, PRIMARY KEY (batch_id, kind, ref));
