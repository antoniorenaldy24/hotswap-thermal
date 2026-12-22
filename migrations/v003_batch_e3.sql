-- HOTSWAP-THERMAL v003_batch_e3.sql — Batch E3 Ledger-First RMA (ARM-6), Thermal Twin Rollups (X2), & Idempotent Snapshot Chunks (ARM-13)
-- Macros expanded at build time by migrations/build.ts: ID, KEY, PATH, LOC, H64, AAID, DEMO, TS, TXT(n)

ALTER TABLE rma_case ADD COLUMN pending_target_state VARCHAR(32) CHARACTER SET ascii NULL;

CREATE TABLE thermal_rollup (
  slot_path PATH NOT NULL,
  bucket_kind KEY NOT NULL,
  bucket_start_ms TS,
  gpu_temp_deci_c INT NOT NULL,
  mem_temp_deci_c INT NOT NULL,
  power_deci_w INT NOT NULL,
  supply_temp_deci_c INT NOT NULL,
  return_temp_deci_c INT NOT NULL,
  coolant_flow_ml_min INT NOT NULL,
  r_th_milli_c_per_w INT NOT NULL,
  r_th_confidence_ppm INT NOT NULL DEFAULT 0,
  sbe_count INT NOT NULL DEFAULT 0,
  dbe_count INT NOT NULL DEFAULT 0,
  pending_remaps INT NOT NULL DEFAULT 0,
  throttle_mask INT NOT NULL DEFAULT 0,
  sample_count INT NOT NULL DEFAULT 1,
  cdu_id KEY NULL,
  updated_at TS,
  demo_batch_id DEMO,
  PRIMARY KEY (slot_path, bucket_kind, bucket_start_ms),
  KEY idx_bucket_time (bucket_kind, bucket_start_ms),
  KEY idx_cdu_time (cdu_id, bucket_start_ms),
  KEY idx_demo (demo_batch_id));

CREATE TABLE snapshot_chunk_log (
  snapshot_id ID NOT NULL,
  chunk_no SMALLINT NOT NULL,
  chunk_sha H64 NOT NULL,
  row_count INT NOT NULL,
  received_at TS,
  PRIMARY KEY (snapshot_id, chunk_no),
  KEY idx_received (received_at));
