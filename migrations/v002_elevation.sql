-- HOTSWAP-THERMAL v002_elevation.sql — Batch E2 TiDB Concurrency Fencing (ARM-2/ARM-4) & Proof-Carrying MCP + Two-Person Rule (X8)
-- Macros expanded at build time by migrations/build.ts: ID, KEY, PATH, LOC, H64, AAID, DEMO, TS, TXT(n)

ALTER TABLE cage_ledger_head ADD COLUMN lease_epoch BIGINT NOT NULL DEFAULT 0;

ALTER TABLE swap_wave ADD COLUMN commit_lease_owner ID NULL;

ALTER TABLE swap_wave ADD COLUMN commit_lease_until BIGINT NOT NULL DEFAULT 0;

ALTER TABLE swap_wave ADD COLUMN commit_lease_epoch BIGINT NOT NULL DEFAULT 0;

CREATE TABLE agent_call_ledger (
  receipt_id ID PRIMARY KEY,
  seq BIGINT NOT NULL,
  request_id ID NOT NULL,
  tool KEY NOT NULL,
  source KEY NOT NULL,                               -- ENUM:AgentCallSource:MCP|ROVO|AUTOMATION|CONSOLE|UI
  actor_aaid AAID NOT NULL,
  verdict KEY NOT NULL,                              -- ENUM:AgentCallVerdict:ALLOWED|DENIED|ERROR|HOLD_CREATED
  replayed TINYINT NOT NULL DEFAULT 0,
  input_digest H64 NOT NULL,
  output_digest H64 NOT NULL,
  authz_json MEDIUMTEXT NOT NULL,
  ledger_ref VARCHAR(64) CHARACTER SET ascii NULL,
  prev_receipt_hash H64 NOT NULL,
  receipt_hash H64 NOT NULL,
  sig_b64 VARCHAR(128) CHARACTER SET ascii NULL,
  sig_key_id KEY NULL,
  created_at TS,
  demo_batch_id DEMO,
  UNIQUE KEY uk_request (request_id),
  KEY idx_created (created_at),
  KEY idx_seq (seq),
  KEY idx_tool_time (tool, created_at),
  KEY idx_actor_time (actor_aaid, created_at),
  KEY idx_demo (demo_batch_id));

CREATE TABLE dispatch_approval (
  approval_id ID PRIMARY KEY,
  wave_id ID NOT NULL,
  slot_path PATH NULL,
  plan_digest H64 NOT NULL,
  requested_by AAID NOT NULL,
  request_source KEY NOT NULL,                       -- ENUM:AgentCallSource:MCP|ROVO|AUTOMATION|CONSOLE|UI
  status KEY NOT NULL,                               -- ENUM:DispatchApprovalStatus:PENDING|APPROVED|REJECTED|EXPIRED
  jira_issue_key VARCHAR(32) NULL,
  approver_aaids MEDIUMTEXT NOT NULL,
  decided_by AAID NULL,
  decision_reason TXT(512) NULL,
  hold_expires_at TS,
  created_at TS,
  decided_at BIGINT NOT NULL DEFAULT 0,
  version INT NOT NULL DEFAULT 0,
  demo_batch_id DEMO,
  KEY idx_wave (wave_id, status),
  KEY idx_status_exp (status, hold_expires_at),
  KEY idx_issue (jira_issue_key),
  KEY idx_demo (demo_batch_id));
