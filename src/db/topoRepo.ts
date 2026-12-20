/**
 * Topology, Profiles, Cages, PCI/Host Mapping & Job Domains Repository (`02` §3.2 & §3.3.1 B3).
 */
import type { BayState, CoolingClass, DomainKind, SlotState } from '../contracts/enums';
import { compareAscii } from '../core/ports';
import {
  buildInPlaceholders,
  buildMultiRowPlaceholders,
  chunkMultiRowInsert,
  type DbClient,
  type SqlPrimitive,
} from './client';

export interface ChassisProfileRow extends Record<string, unknown> {
  chassis_type: string;
  gpus_per_node: number;
  fru_blast_gpus: number;
  swap_min: number;
  cooling_class: CoolingClass;
  demo_batch_id: string | null;
}

export interface SkuProfileRow extends Record<string, unknown> {
  sku_class: string;
  lead_time_days: number;
  expedite_cents: number;
  expedite_eta_min: number;
  lambda_prior_fail: number;
  lambda_prior_gpu_days: number;
  demo_batch_id: string | null;
}

export interface SpareCageRow {
  cage_id: string;
  site_code: string;
  hall: string;
  project_key: string;
  tech_cap_swaps: number;
  labor_cents: number;
  remote_hands_aaids: string;
  bridge_issue_key: string | null;
  version: number;
  demo_batch_id: string | null;
}

export interface TopoSlotRow extends Record<string, unknown> {
  slot_id: string;
  slot_path: string;
  node_path: string;
  rack_path: string;
  hall: string;
  row_code: string;
  gpu_index: number;
  chassis_type: string;
  cooling_class: CoolingClass;
  required_sku: string;
  compat_bits: number;
  min_vbios_int: number;
  home_cage_id: string;
  installed_sn: string | null;
  claim_wave_id: string | null;
  slot_state: SlotState;
  bay_state: BayState;
  bay_cleared_at: number;
  bay_reason: string | null;
  warn_until: number;
  assets_object_id: string | null;
  version: number;
  updated_at: number;
  demo_batch_id: string | null;
}

export interface JobDomainRow extends Record<string, unknown> {
  domain_id: string;
  domain_kind: DomainKind;
  name: string;
  gpu_count: number;
  replica_gpus: number;
  rate_cents_gpu_hr: number;
  ckpt_interval_min: number;
  restart_min: number;
  demo_batch_id: string | null;
}

export async function upsertChassisProfile(db: DbClient, row: ChassisProfileRow): Promise<void> {
  await db.execute(
    'INSERT INTO chassis_profile (chassis_type, gpus_per_node, fru_blast_gpus, swap_min, cooling_class, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE gpus_per_node = VALUES(gpus_per_node), fru_blast_gpus = VALUES(fru_blast_gpus), swap_min = VALUES(swap_min), cooling_class = VALUES(cooling_class)',
    [row.chassis_type, row.gpus_per_node, row.fru_blast_gpus, row.swap_min, row.cooling_class, row.demo_batch_id],
  );
}

export async function upsertSkuProfile(db: DbClient, row: SkuProfileRow): Promise<void> {
  await db.execute(
    'INSERT INTO sku_profile (sku_class, lead_time_days, expedite_cents, expedite_eta_min, lambda_prior_fail, lambda_prior_gpu_days, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE lead_time_days = VALUES(lead_time_days), expedite_cents = VALUES(expedite_cents), expedite_eta_min = VALUES(expedite_eta_min), lambda_prior_fail = VALUES(lambda_prior_fail), lambda_prior_gpu_days = VALUES(lambda_prior_gpu_days)',
    [
      row.sku_class,
      row.lead_time_days,
      row.expedite_cents,
      row.expedite_eta_min,
      row.lambda_prior_fail,
      row.lambda_prior_gpu_days,
      row.demo_batch_id,
    ],
  );
}

export async function upsertSpareCage(db: DbClient, row: Omit<SpareCageRow, 'version'>): Promise<void> {
  await db.execute(
    'INSERT INTO spare_cage (cage_id, site_code, hall, project_key, tech_cap_swaps, labor_cents, remote_hands_aaids, bridge_issue_key, version, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?) ON DUPLICATE KEY UPDATE site_code = VALUES(site_code), hall = VALUES(hall), project_key = VALUES(project_key), tech_cap_swaps = VALUES(tech_cap_swaps), labor_cents = VALUES(labor_cents), remote_hands_aaids = VALUES(remote_hands_aaids), bridge_issue_key = VALUES(bridge_issue_key), version = version + 1',
    [
      row.cage_id,
      row.site_code,
      row.hall,
      row.project_key,
      row.tech_cap_swaps,
      row.labor_cents,
      row.remote_hands_aaids,
      row.bridge_issue_key,
      row.demo_batch_id,
    ],
  );
}

export async function listSpareCages(db: DbClient, limit = 200): Promise<SpareCageRow[]> {
  return db.queryLimited<SpareCageRow>(
    'SELECT cage_id, site_code, hall, project_key, tech_cap_swaps, labor_cents, remote_hands_aaids, bridge_issue_key, version, demo_batch_id FROM spare_cage ORDER BY cage_id ASC LIMIT ?',
    [],
    limit,
  );
}

export async function insertCageEtasBatch(
  db: DbClient,
  rows: ReadonlyArray<{ cage_id: string; rack_path: string; eta_min: number; demo_batch_id: string | null }>,
): Promise<void> {
  const prefix = 'INSERT IGNORE INTO cage_eta (cage_id, rack_path, eta_min, demo_batch_id) VALUES ';
  const chunks = chunkMultiRowInsert(prefix, rows, (r) => [r.cage_id, r.rack_path, r.eta_min, r.demo_batch_id]);
  for (const ch of chunks) {
    await db.execute(prefix + buildMultiRowPlaceholders(ch.items.length, 4), ch.params);
  }
}

export async function insertTopoSlotsBatch(db: DbClient, rows: readonly TopoSlotRow[]): Promise<void> {
  const prefix =
    'INSERT IGNORE INTO topo_slot (slot_id, slot_path, node_path, rack_path, hall, row_code, gpu_index, chassis_type, cooling_class, required_sku, compat_bits, min_vbios_int, home_cage_id, installed_sn, claim_wave_id, slot_state, bay_state, bay_cleared_at, bay_reason, warn_until, assets_object_id, version, updated_at, demo_batch_id) VALUES ';
  const chunks = chunkMultiRowInsert(prefix, rows, (r) => [
    r.slot_id,
    r.slot_path,
    r.node_path,
    r.rack_path,
    r.hall,
    r.row_code,
    r.gpu_index,
    r.chassis_type,
    r.cooling_class,
    r.required_sku,
    r.compat_bits,
    r.min_vbios_int,
    r.home_cage_id,
    r.installed_sn,
    r.claim_wave_id,
    r.slot_state,
    r.bay_state,
    r.bay_cleared_at,
    r.bay_reason,
    r.warn_until,
    r.assets_object_id,
    r.version,
    r.updated_at,
    r.demo_batch_id,
  ]);
  for (const ch of chunks) {
    await db.execute(prefix + buildMultiRowPlaceholders(ch.items.length, 24), ch.params);
  }
}

export async function getSlotByPath(db: DbClient, slotPath: string): Promise<TopoSlotRow | null> {
  const rows = await db.query<TopoSlotRow>(
    'SELECT slot_id, slot_path, node_path, rack_path, hall, row_code, gpu_index, chassis_type, cooling_class, required_sku, compat_bits, min_vbios_int, home_cage_id, installed_sn, claim_wave_id, slot_state, bay_state, bay_cleared_at, bay_reason, warn_until, assets_object_id, version, updated_at, demo_batch_id FROM topo_slot WHERE slot_path = ? LIMIT 1',
    [slotPath],
  );
  return rows[0] ?? null;
}

/** Keyset-paged slot scan in strict ASCII `slot_path` order (matches JS `compareAscii`, T-DB-04). */
export async function listSlotsKeyset(
  db: DbClient,
  afterSlotPath: string | null,
  limit = 2000,
): Promise<TopoSlotRow[]> {
  if (afterSlotPath === null) {
    return db.queryLimited<TopoSlotRow>(
      'SELECT slot_id, slot_path, node_path, rack_path, hall, row_code, gpu_index, chassis_type, cooling_class, required_sku, compat_bits, min_vbios_int, home_cage_id, installed_sn, claim_wave_id, slot_state, bay_state, bay_cleared_at, bay_reason, warn_until, assets_object_id, version, updated_at, demo_batch_id FROM topo_slot ORDER BY slot_path ASC LIMIT ?',
      [],
      limit,
    );
  }
  return db.queryLimited<TopoSlotRow>(
    'SELECT slot_id, slot_path, node_path, rack_path, hall, row_code, gpu_index, chassis_type, cooling_class, required_sku, compat_bits, min_vbios_int, home_cage_id, installed_sn, claim_wave_id, slot_state, bay_state, bay_cleared_at, bay_reason, warn_until, assets_object_id, version, updated_at, demo_batch_id FROM topo_slot WHERE slot_path > ? ORDER BY slot_path ASC LIMIT ?',
    [afterSlotPath],
    limit,
  );
}

/** Solver demand query (`02` §3.3.1 B3): `slot_state = 'FAULTED' AND claim_wave_id IS NULL`. */
export async function listUnclaimedFaultedSlots(
  db: DbClient,
  scopePrefix?: string,
  limit = 500,
): Promise<TopoSlotRow[]> {
  if (scopePrefix) {
    return db.queryLimited<TopoSlotRow>(
      "SELECT slot_id, slot_path, node_path, rack_path, hall, row_code, gpu_index, chassis_type, cooling_class, required_sku, compat_bits, min_vbios_int, home_cage_id, installed_sn, claim_wave_id, slot_state, bay_state, bay_cleared_at, bay_reason, warn_until, assets_object_id, version, updated_at, demo_batch_id FROM topo_slot WHERE slot_state = 'FAULTED' AND claim_wave_id IS NULL AND (slot_path = ? OR slot_path LIKE ?) ORDER BY slot_path ASC LIMIT ?",
      [scopePrefix, `${scopePrefix}.%`],
      limit,
    );
  }
  return db.queryLimited<TopoSlotRow>(
    "SELECT slot_id, slot_path, node_path, rack_path, hall, row_code, gpu_index, chassis_type, cooling_class, required_sku, compat_bits, min_vbios_int, home_cage_id, installed_sn, claim_wave_id, slot_state, bay_state, bay_cleared_at, bay_reason, warn_until, assets_object_id, version, updated_at, demo_batch_id FROM topo_slot WHERE slot_state = 'FAULTED' AND claim_wave_id IS NULL ORDER BY slot_path ASC LIMIT ?",
    [],
    limit,
  );
}

/**
 * Atomic slot ownership claim for `commit-wave` (`02` §3.3.1 B3, `03` §4.4.7 step 1, T-CONC-13).
 * Guarantees overlapping `commit-wave` calls claim each faulted slot at most once.
 */
export async function claimSlotsForWave(
  db: DbClient,
  waveId: string,
  slotPaths: readonly string[],
): Promise<{ won: string[]; lost: string[] }> {
  const uniqueSorted = Array.from(new Set(slotPaths)).sort(compareAscii);
  if (uniqueSorted.length === 0) return { won: [], lost: [] };

  const nowDb = await db.nowDbMs();
  const inPh = buildInPlaceholders(uniqueSorted.length);
  await db.execute(
    `UPDATE topo_slot SET claim_wave_id = ?, version = version + 1, updated_at = ? WHERE slot_path IN ${inPh} AND slot_state = 'FAULTED' AND claim_wave_id IS NULL`,
    [waveId, nowDb, ...uniqueSorted],
  );

  // Read back won slots (canonical ownership check)
  const wonRows = await db.queryLimited<{ slot_path: string }>(
    `SELECT slot_path FROM topo_slot WHERE claim_wave_id = ? AND slot_path IN ${inPh} ORDER BY slot_path ASC LIMIT ?`,
    [waveId, ...uniqueSorted],
    uniqueSorted.length,
  );
  const wonSet = new Set(wonRows.map((r) => String(r.slot_path)));
  const won = uniqueSorted.filter((p) => wonSet.has(p));
  const lost = uniqueSorted.filter((p) => !wonSet.has(p));
  return { won, lost };
}

export async function clearWaveSlotClaims(
  db: DbClient,
  waveId: string,
  slotPaths?: readonly string[],
): Promise<number> {
  const nowDb = await db.nowDbMs();
  if (slotPaths && slotPaths.length > 0) {
    const unique = Array.from(new Set(slotPaths)).sort(compareAscii);
    const res = await db.execute(
      `UPDATE topo_slot SET claim_wave_id = NULL, version = version + 1, updated_at = ? WHERE claim_wave_id = ? AND slot_path IN ${buildInPlaceholders(unique.length)}`,
      [nowDb, waveId, ...unique],
    );
    return res.affectedRows;
  }
  const res = await db.execute(
    'UPDATE topo_slot SET claim_wave_id = NULL, version = version + 1, updated_at = ? WHERE claim_wave_id = ?',
    [nowDb, waveId],
  );
  return res.affectedRows;
}

export async function casUpdateSlotState(
  db: DbClient,
  params: {
    slotPath: string;
    expectedVersion: number;
    expectedSlotState?: SlotState;
    nextSlotState: SlotState;
    installedSn?: string | null;
    clearClaim?: boolean;
    warnUntil?: number;
    nowDbMs?: number;
  },
): Promise<boolean> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const sets: string[] = ['slot_state = ?', 'version = version + 1', 'updated_at = ?'];
  const args: SqlPrimitive[] = [params.nextSlotState, nowDb];

  if (params.installedSn !== undefined) {
    sets.push('installed_sn = ?');
    args.push(params.installedSn);
  }
  if (params.clearClaim) {
    sets.push('claim_wave_id = NULL');
  }
  if (params.warnUntil !== undefined) {
    sets.push('warn_until = ?');
    args.push(params.warnUntil);
  }

  let where = 'WHERE slot_path = ? AND version = ?';
  args.push(params.slotPath, params.expectedVersion);
  if (params.expectedSlotState !== undefined) {
    where += ' AND slot_state = ?';
    args.push(params.expectedSlotState);
  }

  const res = await db.execute(`UPDATE topo_slot SET ${sets.join(', ')} ${where}`, args);
  return res.affectedRows === 1;
}

export async function casUpdateBayState(
  db: DbClient,
  params: {
    slotPath: string;
    expectedVersion: number;
    expectedBayState: BayState;
    nextBayState: BayState;
    bayReason: string | null;
    bayClearedAt?: number;
    nowDbMs?: number;
  },
): Promise<boolean> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const sets: string[] = ['bay_state = ?', 'bay_reason = ?', 'version = version + 1', 'updated_at = ?'];
  const args: SqlPrimitive[] = [params.nextBayState, params.bayReason, nowDb];
  if (params.bayClearedAt !== undefined) {
    sets.push('bay_cleared_at = ?');
    args.push(params.bayClearedAt);
  }
  args.push(params.slotPath, params.expectedVersion, params.expectedBayState);
  const res = await db.execute(
    `UPDATE topo_slot SET ${sets.join(', ')} WHERE slot_path = ? AND version = ? AND bay_state = ?`,
    args,
  );
  return res.affectedRows === 1;
}

export async function insertNodePciMapsBatch(
  db: DbClient,
  rows: ReadonlyArray<{ node_path: string; pci_bus_id: string; gpu_index: number; slot_path: string; demo_batch_id: string | null }>,
): Promise<void> {
  const prefix = 'INSERT IGNORE INTO node_pci_map (node_path, pci_bus_id, gpu_index, slot_path, demo_batch_id) VALUES ';
  const chunks = chunkMultiRowInsert(prefix, rows, (r) => [r.node_path, r.pci_bus_id, r.gpu_index, r.slot_path, r.demo_batch_id]);
  for (const ch of chunks) {
    await db.execute(prefix + buildMultiRowPlaceholders(ch.items.length, 5), ch.params);
  }
}

export async function insertHostAliasesBatch(
  db: DbClient,
  rows: ReadonlyArray<{ hostname: string; node_path: string; demo_batch_id: string | null }>,
): Promise<void> {
  const prefix = 'INSERT IGNORE INTO host_alias (hostname, node_path, demo_batch_id) VALUES ';
  const chunks = chunkMultiRowInsert(prefix, rows, (r) => [r.hostname, r.node_path, r.demo_batch_id]);
  for (const ch of chunks) {
    await db.execute(prefix + buildMultiRowPlaceholders(ch.items.length, 3), ch.params);
  }
}

export async function insertJobDomainsBatch(db: DbClient, rows: readonly JobDomainRow[]): Promise<void> {
  const prefix =
    'INSERT IGNORE INTO job_domain (domain_id, domain_kind, name, gpu_count, replica_gpus, rate_cents_gpu_hr, ckpt_interval_min, restart_min, demo_batch_id) VALUES ';
  const chunks = chunkMultiRowInsert(prefix, rows, (r) => [
    r.domain_id,
    r.domain_kind,
    r.name,
    r.gpu_count,
    r.replica_gpus,
    r.rate_cents_gpu_hr,
    r.ckpt_interval_min,
    r.restart_min,
    r.demo_batch_id,
  ]);
  for (const ch of chunks) {
    await db.execute(prefix + buildMultiRowPlaceholders(ch.items.length, 9), ch.params);
  }
}

export async function insertDomainMembersBatch(
  db: DbClient,
  rows: ReadonlyArray<{ domain_id: string; slot_path: string; job_marker: 1 | null; demo_batch_id: string | null }>,
): Promise<void> {
  const prefix = 'INSERT IGNORE INTO domain_member (domain_id, slot_path, job_marker, demo_batch_id) VALUES ';
  const chunks = chunkMultiRowInsert(prefix, rows, (r) => [r.domain_id, r.slot_path, r.job_marker, r.demo_batch_id]);
  for (const ch of chunks) {
    await db.execute(prefix + buildMultiRowPlaceholders(ch.items.length, 4), ch.params);
  }
}
