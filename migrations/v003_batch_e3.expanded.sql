ALTER TABLE rma_case ADD COLUMN pending_target_state VARCHAR(32) CHARACTER SET ascii NULL;

CREATE TABLE IF NOT EXISTS thermal_rollup (
  slot_path VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  bucket_kind VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  bucket_start_ms BIGINT NOT NULL,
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
  cdu_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  updated_at BIGINT NOT NULL,
  demo_batch_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  PRIMARY KEY (slot_path, bucket_kind, bucket_start_ms),
  KEY idx_bucket_time (bucket_kind, bucket_start_ms),
  KEY idx_cdu_time (cdu_id, bucket_start_ms),
  KEY idx_demo (demo_batch_id));

CREATE TABLE IF NOT EXISTS snapshot_chunk_log (
  snapshot_id CHAR(26) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  chunk_no SMALLINT NOT NULL,
  chunk_sha CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  row_count INT NOT NULL,
  received_at BIGINT NOT NULL,
  PRIMARY KEY (snapshot_id, chunk_no),
  KEY idx_received (received_at));
