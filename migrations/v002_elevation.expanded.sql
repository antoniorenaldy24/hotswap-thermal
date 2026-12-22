ALTER TABLE cage_ledger_head ADD COLUMN lease_epoch BIGINT NOT NULL DEFAULT 0;

ALTER TABLE swap_wave ADD COLUMN commit_lease_owner CHAR(26) CHARACTER SET ascii COLLATE ascii_bin NULL;

ALTER TABLE swap_wave ADD COLUMN commit_lease_until BIGINT NOT NULL DEFAULT 0;

ALTER TABLE swap_wave ADD COLUMN commit_lease_epoch BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS agent_call_ledger (
  receipt_id CHAR(26) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  seq BIGINT NOT NULL,
  request_id CHAR(26) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  tool VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,                               
  actor_aaid VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  verdict VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,                              
  replayed TINYINT NOT NULL DEFAULT 0,
  input_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  output_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  authz_json MEDIUMTEXT NOT NULL,
  ledger_ref VARCHAR(64) CHARACTER SET ascii NULL,
  prev_receipt_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  receipt_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sig_b64 VARCHAR(128) CHARACTER SET ascii NULL,
  sig_key_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at BIGINT NOT NULL,
  demo_batch_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  UNIQUE KEY uk_request (request_id),
  KEY idx_created (created_at),
  KEY idx_seq (seq),
  KEY idx_tool_time (tool, created_at),
  KEY idx_actor_time (actor_aaid, created_at),
  KEY idx_demo (demo_batch_id));

CREATE TABLE IF NOT EXISTS dispatch_approval (
  approval_id CHAR(26) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  wave_id CHAR(26) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  slot_path VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin NULL,
  plan_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  requested_by VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_source VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,                       
  status VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,                               
  jira_issue_key VARCHAR(32) NULL,
  approver_aaids MEDIUMTEXT NOT NULL,
  decided_by VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
  decision_reason VARCHAR(512) CHARACTER SET utf8mb4 NULL,
  hold_expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  decided_at BIGINT NOT NULL DEFAULT 0,
  version INT NOT NULL DEFAULT 0,
  demo_batch_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  KEY idx_wave (wave_id, status),
  KEY idx_status_exp (status, hold_expires_at),
  KEY idx_issue (jira_issue_key),
  KEY idx_demo (demo_batch_id));
