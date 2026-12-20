/**
 * Wave Planning, Certified 1-Fault `planRetry(W, P)`, Certificate Re-Verification & Random Cascade Service
 * (`02` §3.3.4, `03` §4.4, `04` §5.2 `plan-wave` / `verify-certificate`, INV-07/08).
 */
import type { CertificateVerificationResult, DualCertificateV1 } from '../../contracts/certificate';
import type { RetryReason, SpareCapMode } from '../../contracts/enums';
import { HotswapError } from '../../contracts/errors';
import type {
  BlockedBaySummary,
  PlannedAssignment,
  SolverFault,
  SolverInput,
  SolverPinned,
  SolverUnit,
} from '../../contracts/solver';
import { generateRandomCascade, type GeneratedCascadeResult } from '../../core/cascadeGenerator';
import { verifyDualCertificate } from '../../core/dualCertificate';
import { computeFleetImpact, computeSlotImpact, type ImpactWorld } from '../../core/impactModel';
import { canonicalizeJson } from '../../core/jcs';
import { planRetry, solveWavePlan } from '../../core/mcfSolver';
import { compareAscii, sha256Hex } from '../../core/ports';
import { computeScarcityCurve } from '../../core/scarcity';
import { generateUlid, type PrngPort } from '../../core/ulid';
import type { DbClient } from '../../db/client';
import { listLotHealths } from '../../db/inventoryRepo';
import {
  getSlotByPath,
  listSpareCages,
  listUnclaimedFaultedSlots,
  type ChassisProfileRow,
  type JobDomainRow,
  type SkuProfileRow,
  type SpareCageRow,
  type TopoSlotRow,
} from '../../db/topoRepo';
import {
  getWaveById,
  insertSwapAssignment,
  insertWaveWithCertificate,
  loadVerifiedWaveCertJson,
  upsertRetryPlan,
  type RetryPlanRow,
} from '../../db/waveRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { ingestSignals } from '../faults/faultService';
import { emitUiHint } from '../shared/hintEmitter';

export const WAVE_PLAN_TTL_MS = 30 * 60_000; // 30 minutes (`02` §3.3.4)
export const RETRY_PLAN_TTL_MS = 30 * 60_000; // 30 minutes (`02` §3.3.4 H5)
export const MAX_SYNC_SOLVE_FAULTS = 256; // F > 256 routes to SOLVE_LARGE (`03` §4.4.4)

export interface PlanningServiceDeps {
  db: DbClient;
  realtime?: RealtimePublisherPort;
  prng?: PrngPort;
  idleRateCentsGpuHr?: number;
}

export interface LoadedPlanningContext {
  impactWorld: ImpactWorld;
  chassisMap: Map<string, ChassisProfileRow>;
  skuMap: Map<string, SkuProfileRow>;
  cages: SpareCageRow[];
  etaRows: Array<{ cage_id: string; rack_path: string; eta_min: number }>;
  quarantinedLots: Set<string>;
  units: SolverUnit[];
  installedByCageSku: Map<string, number>;
  failures90dBySku: Map<string, number>;
  installedBySku: Map<string, number>;
}

/**
 * Loads normalized planning state from SQL in bounded queries.
 */
export async function loadPlanningContextFromDb(
  db: DbClient,
  options: {
    permittedCages?: ReadonlySet<string>;
    nowDbMs?: number;
    idleRateCentsGpuHr?: number;
  } = {},
): Promise<LoadedPlanningContext> {
  const nowDb = options.nowDbMs ?? (await db.nowDbMs());
  const cutoff90d = Math.max(0, nowDb - 90 * 86_400_000);

  const [
    chassisRows,
    skuRows,
    allCages,
    lotRows,
    domains,
    faultCounts90d,
  ] = await Promise.all([
    db.queryLimited<ChassisProfileRow>(
      'SELECT chassis_type, gpus_per_node, fru_blast_gpus, swap_min, cooling_class, demo_batch_id FROM chassis_profile LIMIT ?',
      [],
      200,
    ),
    db.queryLimited<SkuProfileRow>(
      'SELECT sku_class, lead_time_days, expedite_cents, expedite_eta_min, lambda_prior_fail, lambda_prior_gpu_days, demo_batch_id FROM sku_profile LIMIT ?',
      [],
      200,
    ),
    listSpareCages(db, 200),
    listLotHealths(db, undefined, 2000),
    db.queryLimited<JobDomainRow>(
      'SELECT domain_id, domain_kind, name, gpu_count, replica_gpus, rate_cents_gpu_hr, ckpt_interval_min, restart_min, demo_batch_id FROM job_domain LIMIT ?',
      [],
      1000,
    ),
    db.queryLimited<{ required_sku: string; cnt: number | string }>(
      "SELECT s.required_sku, COUNT(*) AS cnt FROM fault_event f JOIN topo_slot s ON s.slot_path = f.slot_path WHERE f.fault_axis IN ('CARD_HW', 'SLOT_HW') AND f.observed_at >= ? GROUP BY s.required_sku LIMIT ?",
      [cutoff90d],
      200,
    ),
  ]);

  // Keyset-paged scans for large tables so Profile L (16,384+ rows) stays strictly within LIMIT <= 10,000 (M4)
  const etaRows: Array<{ cage_id: string; rack_path: string; eta_min: number }> = [];
  let etaCageCursor: string | null = null;
  let etaRackCursor: string | null = null;
  for (;;) {
    const page: Array<{ cage_id: string; rack_path: string; eta_min: number }> =
      etaCageCursor === null
        ? await db.queryLimited(
            'SELECT cage_id, rack_path, eta_min FROM cage_eta ORDER BY cage_id ASC, rack_path ASC LIMIT ?',
            [],
            5000,
          )
        : await db.queryLimited(
            'SELECT cage_id, rack_path, eta_min FROM cage_eta WHERE cage_id > ? OR (cage_id = ? AND rack_path > ?) ORDER BY cage_id ASC, rack_path ASC LIMIT ?',
            [etaCageCursor, etaCageCursor, etaRackCursor!],
            5000,
          );
    etaRows.push(...page);
    if (page.length < 5000) break;
    const last = page[page.length - 1]!;
    etaCageCursor = String(last.cage_id);
    etaRackCursor = String(last.rack_path);
  }

  const availableSpares: Array<{
    serial: string;
    sku_class: string;
    lot_id: string;
    cooling_class: 'AIR' | 'LIQUID_CDU';
    compat_bits: number;
    vbios_int: number;
    location_ref: string;
    ntf_count: number;
  }> = [];
  let spareCursor: string | null = null;
  for (;;) {
    const page: typeof availableSpares =
      spareCursor === null
        ? await db.queryLimited(
            "SELECT serial, sku_class, lot_id, cooling_class, compat_bits, vbios_int, location_ref, ntf_count FROM serial_unit WHERE state = 'SPARE_AVAIL' AND pending_intent IS NULL ORDER BY serial ASC LIMIT ?",
            [],
            5000,
          )
        : await db.queryLimited(
            "SELECT serial, sku_class, lot_id, cooling_class, compat_bits, vbios_int, location_ref, ntf_count FROM serial_unit WHERE state = 'SPARE_AVAIL' AND pending_intent IS NULL AND serial > ? ORDER BY serial ASC LIMIT ?",
            [spareCursor],
            5000,
          );
    availableSpares.push(...page);
    if (page.length < 5000) break;
    spareCursor = String(page[page.length - 1]!.serial);
  }

  // Keyset-paged scans for large tables so Profile L (16,384+ rows) stays strictly within LIMIT <= 10,000
  const slotStats: Array<{ slot_path: string; node_path: string; home_cage_id: string; required_sku: string }> = [];
  let slotCursor: string | null = null;
  for (;;) {
    const page: Array<{ slot_path: string; node_path: string; home_cage_id: string; required_sku: string }> =
      slotCursor === null
        ? await db.queryLimited(
            'SELECT slot_path, node_path, home_cage_id, required_sku FROM topo_slot ORDER BY slot_path ASC LIMIT ?',
            [],
            5000,
          )
        : await db.queryLimited(
            'SELECT slot_path, node_path, home_cage_id, required_sku FROM topo_slot WHERE slot_path > ? ORDER BY slot_path ASC LIMIT ?',
            [slotCursor],
            5000,
          );
    slotStats.push(...page);
    if (page.length < 5000) break;
    slotCursor = String(page[page.length - 1]!.slot_path);
  }

  const members: Array<{ domain_id: string; slot_path: string }> = [];
  let memCursorSlot: string | null = null;
  let memCursorDom: string | null = null;
  for (;;) {
    const page: Array<{ domain_id: string; slot_path: string }> =
      memCursorSlot === null
        ? await db.queryLimited(
            'SELECT domain_id, slot_path FROM domain_member ORDER BY slot_path ASC, domain_id ASC LIMIT ?',
            [],
            5000,
          )
        : await db.queryLimited(
            'SELECT domain_id, slot_path FROM domain_member WHERE slot_path > ? OR (slot_path = ? AND domain_id > ?) ORDER BY slot_path ASC, domain_id ASC LIMIT ?',
            [memCursorSlot, memCursorSlot, memCursorDom!],
            5000,
          );
    members.push(...page);
    if (page.length < 5000) break;
    const last = page[page.length - 1]!;
    memCursorSlot = String(last.slot_path);
    memCursorDom = String(last.domain_id);
  }

  const cages = options.permittedCages
    ? allCages.filter((c) => options.permittedCages!.has(String(c.cage_id)))
    : allCages;
  const permittedCageIds = new Set(cages.map((c) => String(c.cage_id)));

  const chassisMap = new Map(chassisRows.map((c) => [String(c.chassis_type), c]));
  const skuMap = new Map(skuRows.map((s) => [String(s.sku_class), s]));

  const quarantinedLots = new Set<string>();
  for (const l of lotRows) {
    if (l.status === 'QUARANTINED') {
      quarantinedLots.add(`${l.sku_class}|${l.lot_id}`);
    }
  }

  const units: SolverUnit[] = [];
  for (const u of availableSpares) {
    if (!u.location_ref.startsWith('cage:')) continue;
    const cageId = u.location_ref.slice(5);
    if (!permittedCageIds.has(cageId)) continue;
    units.push({
      serial: String(u.serial),
      sku: String(u.sku_class),
      cooling: u.cooling_class,
      compatBits: Number(u.compat_bits),
      vbios: Number(u.vbios_int),
      cageId,
      lotQuarantined: quarantinedLots.has(`${u.sku_class}|${u.lot_id}`),
      ntfCount: Number(u.ntf_count),
    });
  }

  const installedByCageSku = new Map<string, number>();
  const installedBySku = new Map<string, number>();
  const impactSlots = slotStats.map((s) => {
    const ck = `${s.home_cage_id}|${s.required_sku}`;
    installedByCageSku.set(ck, (installedByCageSku.get(ck) ?? 0) + 1);
    installedBySku.set(String(s.required_sku), (installedBySku.get(String(s.required_sku)) ?? 0) + 1);
    return { slotPath: String(s.slot_path), nodePath: String(s.node_path) };
  });

  const failures90dBySku = new Map<string, number>();
  for (const f of faultCounts90d) {
    failures90dBySku.set(String(f.required_sku), Number(f.cnt));
  }

  const impactWorld: ImpactWorld = {
    slots: impactSlots,
    domains: domains.map((d) => ({
      domainId: String(d.domain_id),
      domainKind: d.domain_kind,
      name: String(d.name),
      gpuCount: Number(d.gpu_count),
      replicaGpus: Number(d.replica_gpus),
      rateCentsGpuHr: Number(d.rate_cents_gpu_hr),
      ckptIntervalMin: Number(d.ckpt_interval_min),
      restartMin: Number(d.restart_min),
    })),
    members: members.map((m) => ({
      domainId: String(m.domain_id),
      slotPath: String(m.slot_path),
    })),
    idleRateCentsGpuHr: options.idleRateCentsGpuHr,
  };

  return {
    impactWorld,
    chassisMap,
    skuMap,
    cages,
    etaRows: etaRows.filter((e) => permittedCageIds.has(String(e.cage_id))),
    quarantinedLots,
    units,
    installedByCageSku,
    failures90dBySku,
    installedBySku,
  };
}

export async function buildSolverFaultsForSlots(
  db: DbClient,
  ctx: LoadedPlanningContext,
  slots: readonly TopoSlotRow[],
  mode: SpareCapMode,
  nowDb: number,
): Promise<SolverFault[]> {
  // Read earliest open fault timestamp per slot for deterministic greedy FCFS ordering
  const faultObsMap = new Map<string, number>();
  if (slots.length > 0) {
    const fRows = await db.queryLimited<{ slot_path: string; max_obs: number }>(
      "SELECT slot_path, MAX(observed_at) AS max_obs FROM fault_event WHERE fault_axis IN ('CARD_HW', 'SLOT_HW') GROUP BY slot_path LIMIT ?",
      [],
      5000,
    );
    for (const r of fRows) {
      faultObsMap.set(String(r.slot_path), Number(r.max_obs));
    }
  }

  return slots
    .slice()
    .sort((a, b) => compareAscii(a.slot_path, b.slot_path))
    .map((s) => {
      const chassis = ctx.chassisMap.get(String(s.chassis_type));
      const impact = computeSlotImpact(ctx.impactWorld, String(s.slot_path), mode);
      return {
        slotPath: String(s.slot_path),
        requiredSku: String(s.required_sku),
        cooling: s.cooling_class,
        compatBits: Number(s.compat_bits),
        minVbios: Number(s.min_vbios_int),
        rackPath: String(s.rack_path),
        rateCentsHr: impact.rateCentsHr,
        swapMin: Number(chassis?.swap_min ?? 120),
        observedAtMs: faultObsMap.get(String(s.slot_path)) ?? Number(s.updated_at || nowDb),
        bayOk: s.bay_state === 'OK',
      };
    });
}

export function buildSolverInputFromContext(
  ctx: LoadedPlanningContext,
  params: {
    mode: SpareCapMode;
    faults: readonly SolverFault[];
    pinned?: readonly SolverPinned[];
    cageTechCapOverride?: ReadonlyMap<string, number>;
  },
): SolverInput {
  const pinnedSerials = new Set((params.pinned ?? []).map((p) => p.serial));
  const eligibleOnHand = new Map<string, number>();
  for (const u of ctx.units) {
    if (u.lotQuarantined || u.ntfCount >= 2 || pinnedSerials.has(u.serial)) continue;
    const key = `${u.cageId}|${u.sku}`;
    eligibleOnHand.set(key, (eligibleOnHand.get(key) ?? 0) + 1);
  }

  const scarcity: SolverInput['scarcity'] = [];
  for (const [poolKey, onHand] of [...eligibleOnHand.entries()].sort((a, b) => compareAscii(a[0], b[0]))) {
    const [cageId, sku] = poolKey.split('|') as [string, string];
    const skuProf = ctx.skuMap.get(sku);
    const installedInCage = ctx.installedByCageSku.get(poolKey) ?? 0;
    const totalSkuInstalled = ctx.installedBySku.get(sku) ?? 0;
    const curve = computeScarcityCurve({
      cageId,
      sku,
      onHand,
      maxUnits: Math.max(1, params.faults.length),
      installedCount: installedInCage,
      leadTimeDays: Number(skuProf?.lead_time_days ?? 14),
      expediteCents: Number(skuProf?.expedite_cents ?? 500_000),
      trailingFailures90d: ctx.failures90dBySku.get(sku) ?? 0,
      trailingGpuDays90d: Math.max(1, totalSkuInstalled * 90),
      lambdaPriorFail: Number(skuProf?.lambda_prior_fail ?? 1),
      lambdaPriorGpuDays: Number(skuProf?.lambda_prior_gpu_days ?? 4000),
    });
    scarcity.push({ cageId, sku, piCents: curve.piCents });
  }

  const expedite: SolverInput['expedite'] = [...ctx.skuMap.values()]
    .sort((a, b) => compareAscii(a.sku_class, b.sku_class))
    .map((s) => ({
      sku: String(s.sku_class),
      expediteCents: Number(s.expedite_cents),
      expediteEtaMin: Number(s.expedite_eta_min),
    }));

  const cages: SolverInput['cages'] = ctx.cages
    .slice()
    .sort((a, b) => compareAscii(a.cage_id, b.cage_id))
    .map((c) => ({
      cageId: String(c.cage_id),
      techCap: params.cageTechCapOverride?.get(String(c.cage_id)) ?? Number(c.tech_cap_swaps),
      laborCents: Number(c.labor_cents),
    }));

  const eta: SolverInput['eta'] = ctx.etaRows
    .slice()
    .sort((a, b) => compareAscii(a.cage_id, b.cage_id) || compareAscii(a.rack_path, b.rack_path))
    .map((e) => ({
      cageId: String(e.cage_id),
      rackPath: String(e.rack_path),
      etaMin: Number(e.eta_min),
    }));

  return {
    mode: params.mode,
    faults: [...params.faults],
    units: ctx.units,
    cages,
    eta,
    scarcity,
    expedite,
    pinned: [...(params.pinned ?? [])],
  };
}

export interface PlanWaveOutput {
  waveId: string;
  planDigest: string;
  expiresAt: number;
  mode: SpareCapMode;
  optimal: { obj60: number; cash60: number; display: string };
  greedy: { obj60: number; cash60: number; baselineLabel: string };
  savings: { objectiveCents: number; cashCents: number; framingNote?: string };
  assignments: PlannedAssignment[];
  blockedBays: BlockedBaySummary[];
  certificate: {
    verified: boolean;
    maxViolation: number;
    residualArcsChecked: number;
    certSha256: string;
    pinned: number;
  };
  impact: {
    totalRateCentsHr: number;
    oneTimeCents: number;
    displayHeadline: string;
  };
  filteredCages?: string[];
  solverMs: number;
  rawPlan: ReturnType<typeof solveWavePlan>;
}

/**
 * Solves and persists a certified `PLANNED` swap wave (`04` §5.2 `plan-wave`, INV-08).
 */
export async function planSwapWave(
  deps: PlanningServiceDeps,
  params: {
    scopePath?: string;
    mode?: SpareCapMode;
    createdBy: string;
    permittedCages?: ReadonlySet<string>;
    filteredCages?: string[];
    demoBatchId?: string | null;
    nowDbMs?: number;
  },
): Promise<PlanWaveOutput> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const mode: SpareCapMode = params.mode ?? 'HARD_STALL';

  const allFaulted = await listUnclaimedFaultedSlots(db, params.scopePath, MAX_SYNC_SOLVE_FAULTS + 10);
  const faulted = params.permittedCages
    ? allFaulted.filter((s) => params.permittedCages!.has(String(s.home_cage_id)))
    : allFaulted;

  const ctx = await loadPlanningContextFromDb(db, {
    permittedCages: params.permittedCages,
    nowDbMs: nowDb,
    idleRateCentsGpuHr: deps.idleRateCentsGpuHr,
  });

  const solverFaults = await buildSolverFaultsForSlots(db, ctx, faulted, mode, nowDb);
  const solverInput = buildSolverInputFromContext(ctx, { mode, faults: solverFaults });

  const t0 = Date.now();
  const solved = solveWavePlan(solverInput);
  const solverMs = Math.max(0, Date.now() - t0);

  // INV-08: refuse uncertified plan
  if (!solved.verification.verified || solved.verification.maxViolation !== 0) {
    throw new HotswapError('E_CERT_INVALID', 'Dual certificate verification failed for planned wave', {
      maxViolation: solved.verification.maxViolation,
    });
  }

  const waveId = generateUlid({ nowMs: () => nowDb }, prng);
  const expiresAt = nowDb + WAVE_PLAN_TTL_MS;
  const canonicalCertJson = canonicalizeJson(solved.certificate);

  await insertWaveWithCertificate(
    db,
    {
      wave_id: waveId,
      status: 'PLANNED',
      scope_path: params.scopePath ?? null,
      spare_cap_mode: mode,
      input_digest: solved.inputDigest,
      plan_digest: solved.planDigest,
      cert_sha256: solved.verification.certSha256,
      cert_verified: 1,
      max_violation: solved.verification.maxViolation,
      residual_arcs: solved.verification.residualArcsChecked,
      optimal_obj60: solved.optimalObj60,
      greedy_obj60: solved.greedy.greedyObj60,
      optimal_cash60: solved.optimalCash60,
      greedy_cash60: solved.greedy.greedyCash60,
      fault_count: solved.assignments.length,
      expedite_count: solved.expediteCount,
      blocked_bay_count: solved.blockedBays.length,
      pinned_count: 0,
      solver_ms: solverMs,
      jira_issue_key: null,
      jira_project_key: null,
      expires_at: expiresAt,
      created_by: params.createdBy,
      created_at: nowDb,
      updated_at: nowDb,
      demo_batch_id: params.demoBatchId ?? null,
    },
    canonicalCertJson,
  );

  const slotByPath = new Map(faulted.map((s) => [String(s.slot_path), s]));
  for (const a of solved.assignments) {
    const slotRow = slotByPath.get(a.slotPath);
    await insertSwapAssignment(db, {
      wave_id: waveId,
      slot_path: a.slotPath,
      attempt: 0,
      assign_kind: a.kind,
      pulled_serial_expected: slotRow?.installed_sn ? String(slotRow.installed_sn) : null,
      pulled_serial_scanned: null,
      assigned_serial: a.serial ?? null,
      installed_serial_scanned: null,
      substitution_of: null,
      source_cage_id: a.sourceCage ?? null,
      eta_min: a.etaMin,
      edge_obj60: a.edgeObj60,
      edge_cash60: a.edgeCash60,
      plan_digest: solved.planDigest,
      scan_state: 'PLANNED',
      exception_code: null,
      scanned_by: null,
      pull_intent_id: null,
      custody_intent_id: null,
      installed_at: 0,
      verified_at: 0,
      verify_evidence: null,
      version: 0,
      demo_batch_id: params.demoBatchId ?? null,
    });
  }

  const fleetImpact = computeFleetImpact(
    ctx.impactWorld,
    faulted.map((s) => String(s.slot_path)),
    mode,
  );

  await emitUiHint(db, deps.realtime, 'WAVE_PLANNED', { waveId }, { nowDbMs: nowDb, prng });

  return {
    waveId,
    planDigest: solved.planDigest,
    expiresAt,
    mode,
    optimal: {
      obj60: solved.optimalObj60,
      cash60: solved.optimalCash60,
      display: solved.savings.objectiveSavingsDisplay,
    },
    greedy: {
      obj60: solved.greedy.greedyObj60,
      cash60: solved.greedy.greedyCash60,
      baselineLabel: solved.savings.baselineLabel,
    },
    savings: {
      objectiveCents: solved.savings.objectiveSavingsCents,
      cashCents: solved.savings.cashSavingsCents,
      ...(solved.savings.negativeCashNote ? { framingNote: solved.savings.negativeCashNote } : {}),
    },
    assignments: solved.assignments,
    blockedBays: solved.blockedBays,
    certificate: {
      verified: true,
      maxViolation: solved.verification.maxViolation,
      residualArcsChecked: solved.verification.residualArcsChecked,
      certSha256: solved.verification.certSha256,
      pinned: 0,
    },
    impact: {
      totalRateCentsHr: fleetImpact.totalRateCentsHr,
      oneTimeCents: fleetImpact.totalCkptPenaltyCents,
      displayHeadline: fleetImpact.displayHeadline,
    },
    ...(params.filteredCages && params.filteredCages.length > 0 ? { filteredCages: params.filteredCages } : {}),
    solverMs,
    rawPlan: solved,
  };
}

/**
 * Certified 1-fault retry solve `planRetry(W, P)` (`02` §3.3.4 H5, `03` §4.4.7 step 5, INV-08).
 * Restricted strictly to `ACTIVE` waves whose latest row for `slotPath` ∈ `{FAILED_DOA, EXPEDITE_PENDING}`.
 */
export async function planRetryForSlot(
  deps: PlanningServiceDeps,
  params: {
    waveId: string;
    slotPath: string;
    reason?: RetryReason;
    permittedCages?: ReadonlySet<string>;
    nowDbMs?: number;
  },
): Promise<{
  retry: {
    waveId: string;
    slotPath: string;
    forAttempt: number;
    planDigest: string;
    expiresAt: number;
    kind: PlannedAssignment['kind'];
    serial?: string;
    sourceCage?: string;
    etaMin: number;
    certificate: {
      verified: boolean;
      maxViolation: number;
      residualArcsChecked: number;
      certSha256: string;
    };
  };
  row: RetryPlanRow;
}> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());

  const wave = await getWaveById(db, params.waveId);
  if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${params.waveId} not found`);
  if (wave.status !== 'ACTIVE') {
    throw new HotswapError('E_WAVE_NOT_ACTIVE', `Cannot plan retry on wave ${params.waveId} in status ${wave.status}`);
  }

  const latestRows = await db.query<{ attempt: number; scan_state: string }>(
    'SELECT attempt, scan_state FROM swap_assignment WHERE wave_id = ? AND slot_path = ? ORDER BY attempt DESC LIMIT 1',
    [params.waveId, params.slotPath],
  );
  const latest = latestRows[0];
  if (!latest || (latest.scan_state !== 'FAILED_DOA' && latest.scan_state !== 'EXPEDITE_PENDING')) {
    throw new HotswapError(
      'E_ILLEGAL_TRANSITION',
      `planRetry requires latest assignment in {FAILED_DOA, EXPEDITE_PENDING}, found ${latest?.scan_state ?? 'NONE'}`,
    );
  }

  const slot = await getSlotByPath(db, params.slotPath);
  if (!slot) throw new HotswapError('E_NOT_FOUND', `Slot ${params.slotPath} not found`);
  if (slot.bay_state !== 'OK') {
    throw new HotswapError(
      'E_ILLEGAL_TRANSITION',
      `Cannot planRetry for non-OK bay ${params.slotPath} (bay_state=${slot.bay_state})`,
    );
  }

  // Active SPARE usage in W per source_cage_id (`03` §4.4.7 step 5)
  const usageRows = await db.queryLimited<{ source_cage_id: string; cnt: number | string }>(
    "SELECT a.source_cage_id, COUNT(*) AS cnt FROM swap_assignment a WHERE a.wave_id = ? AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = ? AND b.slot_path = a.slot_path) AND a.assign_kind = 'SPARE' AND a.source_cage_id IS NOT NULL AND a.scan_state NOT IN ('RELEASED', 'FAILED_DOA') GROUP BY a.source_cage_id LIMIT ?",
    [params.waveId, params.waveId],
    200,
  );
  const activeWaveSpareUsageByCage: Record<string, number> = {};
  for (const r of usageRows) {
    activeWaveSpareUsageByCage[String(r.source_cage_id)] = Number(r.cnt);
  }

  const ctx = await loadPlanningContextFromDb(db, {
    permittedCages: params.permittedCages,
    nowDbMs: nowDb,
    idleRateCentsGpuHr: deps.idleRateCentsGpuHr,
  });
  const [fault] = await buildSolverFaultsForSlots(db, ctx, [slot], wave.spare_cap_mode, nowDb);
  const baseInput = buildSolverInputFromContext(ctx, { mode: wave.spare_cap_mode, faults: [fault!] });

  const retryRes = planRetry({
    mode: wave.spare_cap_mode,
    fault: fault!,
    units: baseInput.units,
    cages: baseInput.cages,
    activeWaveSpareUsageByCage,
    eta: baseInput.eta,
    scarcity: baseInput.scarcity,
    expedite: baseInput.expedite,
  });

  const forAttempt = Number(latest.attempt) + 1;
  const reason: RetryReason =
    params.reason ?? (latest.scan_state === 'FAILED_DOA' ? 'DOA_RETRY' : 'EXPEDITE_UPGRADE');
  const expiresAt = nowDb + RETRY_PLAN_TTL_MS;
  const certJson = canonicalizeJson(retryRes.certificate);

  const rowToStore: Omit<RetryPlanRow, 'version'> = {
    wave_id: params.waveId,
    slot_path: params.slotPath,
    for_attempt: forAttempt,
    reason,
    assign_kind: retryRes.assignment.kind,
    serial: retryRes.assignment.serial ?? null,
    source_cage_id: retryRes.assignment.sourceCage ?? null,
    eta_min: retryRes.assignment.etaMin,
    edge_obj60: retryRes.assignment.edgeObj60,
    edge_cash60: retryRes.assignment.edgeCash60,
    input_digest: retryRes.inputDigest,
    plan_digest: retryRes.planDigest,
    cert_sha256: retryRes.certSha256,
    cert_json: certJson,
    cert_verified: 1,
    expires_at: expiresAt,
    consumed_at: 0,
    created_at: nowDb,
    demo_batch_id: wave.demo_batch_id,
  };

  await upsertRetryPlan(db, rowToStore);
  await emitUiHint(
    db,
    deps.realtime,
    'RETRY_PLAN_READY',
    { waveId: params.waveId, slotPaths: [params.slotPath] },
    { nowDbMs: nowDb, prng: deps.prng },
  );

  return {
    retry: {
      waveId: params.waveId,
      slotPath: params.slotPath,
      forAttempt,
      planDigest: retryRes.planDigest,
      expiresAt,
      kind: retryRes.assignment.kind,
      ...(retryRes.assignment.serial ? { serial: retryRes.assignment.serial } : {}),
      ...(retryRes.assignment.sourceCage ? { sourceCage: retryRes.assignment.sourceCage } : {}),
      etaMin: retryRes.assignment.etaMin,
      certificate: {
        verified: retryRes.verification.verified,
        maxViolation: retryRes.verification.maxViolation,
        residualArcsChecked: retryRes.verification.residualArcsChecked,
        certSha256: retryRes.verification.certSha256,
      },
    },
    row: { ...rowToStore, version: 0 },
  };
}

/**
 * Lean 4-statement Class M1 certified `planRetry(W, P)` helper for inline DOA outbox (`02` §3.3.5, `T-PERF-10`):
 * uses pre-fetched slot/chassis/SKU/node-impact context from `reportPortalDoa` and queries ONLY:
 * 1) `spare_cage` + `cage_eta` + wave active spare usage + installed-by-cage-sku + 90d SKU faults (1 stmt)
 * 2) `serial_unit LEFT JOIN lot_health` for `required_sku` spares (1 stmt)
 * 3) `upsertRetryPlan` (`INSERT IGNORE`, 1 stmt on fresh `forAttempt`)
 * 4) `emitUiHint('RETRY_PLAN_READY')` (1 stmt)
 */
export async function solveAndStoreRetryPlanLean(
  deps: PlanningServiceDeps,
  params: {
    waveId: string;
    mode: SpareCapMode;
    demoBatchId: string | null;
    forAttempt: number;
    reason: RetryReason;
    slotPath: string;
    rackPath: string;
    requiredSku: string;
    cooling: 'AIR' | 'LIQUID_CDU';
    compatBits: number;
    minVbios: number;
    swapMin: number;
    rateCentsHr: number;
    skuProfile: {
      leadTimeDays: number;
      expediteCents: number;
      expediteEtaMin: number;
      lambdaPriorFail: number;
      lambdaPriorGpuDays: number;
    };
    nowDbMs: number;
  },
): Promise<{
  forAttempt: number;
  planDigest: string;
  kind: PlannedAssignment['kind'];
  serial?: string;
}> {
  const { db } = deps;
  const nowDb = params.nowDbMs;
  const cutoff90d = Math.max(0, nowDb - 90 * 86_400_000);

  // Statement 1: Cages + ETA to slot's rack + active wave usage + installed counts + 90d SKU failures
  const cageRows = await db.queryLimited<{
    cage_id: string;
    tech_cap_swaps: number;
    labor_cents: number;
    eta_min: number | null;
    used_in_wave: number | string;
    installed_in_cage: number | string;
    failures_90d_sku: number | string;
  }>(
    "SELECT c.cage_id, c.tech_cap_swaps, c.labor_cents, e.eta_min, (SELECT COUNT(*) FROM swap_assignment a WHERE a.wave_id = ? AND a.source_cage_id = c.cage_id AND a.assign_kind = 'SPARE' AND a.scan_state NOT IN ('RELEASED', 'FAILED_DOA') AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = a.wave_id AND b.slot_path = a.slot_path)) AS used_in_wave, (SELECT COUNT(*) FROM topo_slot ts WHERE ts.home_cage_id = c.cage_id AND ts.required_sku = ?) AS installed_in_cage, (SELECT COUNT(*) FROM fault_event fe JOIN topo_slot fs ON fs.slot_path = fe.slot_path WHERE fs.required_sku = ? AND fe.fault_axis IN ('CARD_HW', 'SLOT_HW') AND fe.observed_at >= ?) AS failures_90d_sku FROM spare_cage c LEFT JOIN cage_eta e ON e.cage_id = c.cage_id AND e.rack_path = ? ORDER BY c.cage_id ASC LIMIT ?",
    [params.waveId, params.requiredSku, params.requiredSku, cutoff90d, params.rackPath],
    200,
  );

  // Statement 2: Eligible spares for requiredSku with lot_health status
  const spareRows = await db.queryLimited<{
    serial: string;
    sku_class: string;
    cooling_class: 'AIR' | 'LIQUID_CDU';
    compat_bits: number;
    vbios_int: number;
    location_ref: string;
    ntf_count: number;
    lot_status: string | null;
  }>(
    "SELECT su.serial, su.sku_class, su.cooling_class, su.compat_bits, su.vbios_int, su.location_ref, su.ntf_count, lh.status AS lot_status FROM serial_unit su LEFT JOIN lot_health lh ON lh.sku_class = su.sku_class AND lh.lot_id = su.lot_id WHERE su.state = 'SPARE_AVAIL' AND su.sku_class = ? AND su.pending_intent IS NULL ORDER BY su.serial ASC LIMIT ?",
    [params.requiredSku],
    5000,
  );

  const cages: SolverInput['cages'] = [];
  const eta: SolverInput['eta'] = [];
  const activeWaveSpareUsageByCage: Record<string, number> = {};
  const installedByCage = new Map<string, number>();
  let totalSkuInstalled = 0;
  let failures90dSku = 0;

  for (const c of cageRows) {
    const cid = String(c.cage_id);
    cages.push({
      cageId: cid,
      techCap: Number(c.tech_cap_swaps),
      laborCents: Number(c.labor_cents),
    });
    if (c.eta_min !== null && c.eta_min !== undefined) {
      eta.push({ cageId: cid, rackPath: params.rackPath, etaMin: Number(c.eta_min) });
    }
    const used = Number(c.used_in_wave ?? 0);
    if (used > 0) activeWaveSpareUsageByCage[cid] = used;
    const inst = Number(c.installed_in_cage ?? 0);
    installedByCage.set(cid, inst);
    totalSkuInstalled += inst;
    failures90dSku = Number(c.failures_90d_sku ?? 0);
  }

  const cageIdSet = new Set(cages.map((c) => c.cageId));
  const units: SolverUnit[] = [];
  const eligibleOnHandByCage = new Map<string, number>();
  for (const s of spareRows) {
    if (!String(s.location_ref).startsWith('cage:')) continue;
    const cid = String(s.location_ref).slice(5);
    if (!cageIdSet.has(cid)) continue;
    const lotQuarantined = s.lot_status === 'QUARANTINED';
    const ntfCount = Number(s.ntf_count);
    units.push({
      serial: String(s.serial),
      sku: String(s.sku_class),
      cooling: s.cooling_class,
      compatBits: Number(s.compat_bits),
      vbios: Number(s.vbios_int),
      cageId: cid,
      lotQuarantined,
      ntfCount,
    });
    if (!lotQuarantined && ntfCount < 2) {
      eligibleOnHandByCage.set(cid, (eligibleOnHandByCage.get(cid) ?? 0) + 1);
    }
  }

  const scarcity: SolverInput['scarcity'] = [];
  for (const [cid, onHand] of [...eligibleOnHandByCage.entries()].sort((a, b) => compareAscii(a[0], b[0]))) {
    const curve = computeScarcityCurve({
      cageId: cid,
      sku: params.requiredSku,
      onHand,
      maxUnits: 1,
      installedCount: installedByCage.get(cid) ?? 0,
      leadTimeDays: params.skuProfile.leadTimeDays,
      expediteCents: params.skuProfile.expediteCents,
      trailingFailures90d: failures90dSku,
      trailingGpuDays90d: Math.max(1, totalSkuInstalled * 90),
      lambdaPriorFail: params.skuProfile.lambdaPriorFail,
      lambdaPriorGpuDays: params.skuProfile.lambdaPriorGpuDays,
    });
    scarcity.push({ cageId: cid, sku: params.requiredSku, piCents: curve.piCents });
  }

  const fault: SolverFault = {
    slotPath: params.slotPath,
    requiredSku: params.requiredSku,
    cooling: params.cooling,
    compatBits: params.compatBits,
    minVbios: params.minVbios,
    rackPath: params.rackPath,
    rateCentsHr: params.rateCentsHr,
    swapMin: params.swapMin,
    observedAtMs: nowDb,
    bayOk: true,
  };

  const retryRes = planRetry({
    mode: params.mode,
    fault,
    units,
    cages,
    activeWaveSpareUsageByCage,
    eta,
    scarcity,
    expedite: [
      {
        sku: params.requiredSku,
        expediteCents: params.skuProfile.expediteCents,
        expediteEtaMin: params.skuProfile.expediteEtaMin,
      },
    ],
  });

  const expiresAt = nowDb + RETRY_PLAN_TTL_MS;
  const certJson = canonicalizeJson(retryRes.certificate);

  // Statement 3: Store certified retry_plan
  await upsertRetryPlan(db, {
    wave_id: params.waveId,
    slot_path: params.slotPath,
    for_attempt: params.forAttempt,
    reason: params.reason,
    assign_kind: retryRes.assignment.kind,
    serial: retryRes.assignment.serial ?? null,
    source_cage_id: retryRes.assignment.sourceCage ?? null,
    eta_min: retryRes.assignment.etaMin,
    edge_obj60: retryRes.assignment.edgeObj60,
    edge_cash60: retryRes.assignment.edgeCash60,
    input_digest: retryRes.inputDigest,
    plan_digest: retryRes.planDigest,
    cert_sha256: retryRes.certSha256,
    cert_json: certJson,
    cert_verified: 1,
    expires_at: expiresAt,
    consumed_at: 0,
    created_at: nowDb,
    demo_batch_id: params.demoBatchId,
  });

  // Statement 4: Publish RETRY_PLAN_READY hint
  await emitUiHint(
    db,
    deps.realtime,
    'RETRY_PLAN_READY',
    { waveId: params.waveId, slotPaths: [params.slotPath] },
    { nowDbMs: nowDb, prng: deps.prng },
  );

  return {
    forAttempt: params.forAttempt,
    planDigest: retryRes.planDigest,
    kind: retryRes.assignment.kind,
    ...(retryRes.assignment.serial ? { serial: retryRes.assignment.serial } : {}),
  };
}

/**
 * Independent L1 + L2 + L3 certificate verification (`04` §5.2 `verify-certificate`, `03` §4.4.5).
 */
export async function verifyWaveCertificateFromDb(
  db: DbClient,
  waveId: string,
  nowDbMs?: number,
): Promise<{
  l1: boolean;
  l2: boolean;
  l3: boolean;
  verified: boolean;
  maxViolation: number;
  residualArcsChecked: number;
  certSha256: string;
  verifiedAt: number;
}> {
  const nowDb = nowDbMs ?? (await db.nowDbMs());
  const wave = await getWaveById(db, waveId);
  if (!wave) throw new HotswapError('E_NOT_FOUND', `Wave ${waveId} not found`);

  const loaded = await loadVerifiedWaveCertJson(db, waveId);
  if (!loaded.ok || !loaded.certJson) {
    return {
      l1: false,
      l2: false,
      l3: false,
      verified: false,
      maxViolation: 0,
      residualArcsChecked: 0,
      certSha256: String(wave.cert_sha256),
      verifiedAt: nowDb,
    };
  }

  let cert: DualCertificateV1;
  try {
    cert = JSON.parse(loaded.certJson) as DualCertificateV1;
  } catch {
    return {
      l1: false,
      l2: false,
      l3: false,
      verified: false,
      maxViolation: 0,
      residualArcsChecked: 0,
      certSha256: sha256Hex(loaded.certJson),
      verifiedAt: nowDb,
    };
  }

  const v: CertificateVerificationResult = verifyDualCertificate(cert);
  const l1 = v.conservationOk && v.objectiveOk && v.maxViolation === 0;
  const l2 = v.networkOk;
  const l3 = cert.inputDigest === String(wave.input_digest);
  const verified = v.verified && l1 && l2 && l3;

  return {
    l1,
    l2,
    l3,
    verified,
    maxViolation: v.maxViolation,
    residualArcsChecked: v.residualArcsChecked,
    certSha256: v.certSha256,
    verifiedAt: nowDb,
  };
}

/**
 * Unscripted random cascade generator + auto-solve (`03` §4.4.8, F-11).
 */
export async function runRandomCascadeAndPlan(
  deps: PlanningServiceDeps,
  params: {
    seed: number;
    count: number;
    actorAaid: string;
    mode?: SpareCapMode;
    permittedCages?: ReadonlySet<string>;
    demoBatchId?: string | null;
    nowDbMs?: number;
  },
): Promise<{
  cascade: GeneratedCascadeResult;
  plan: PlanWaveOutput;
}> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());

  const healthySlots = await db.queryLimited<{
    slot_path: string;
    installed_sn: string | null;
    home_cage_id: string;
  }>(
    "SELECT slot_path, installed_sn, home_cage_id FROM topo_slot WHERE slot_state = 'HEALTHY' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT ?",
    [],
    5000,
  );
  const eligible = (params.permittedCages
    ? healthySlots.filter((s) => params.permittedCages!.has(String(s.home_cage_id)))
    : healthySlots
  ).map((s) => ({
    slotPath: String(s.slot_path),
    serial: s.installed_sn ? String(s.installed_sn) : null,
  }));

  const cascade = generateRandomCascade({
    seed: params.seed,
    count: params.count,
    nowMs: nowDb,
    healthyOkSlots: eligible,
  });

  await ingestSignals(
    { db, realtime: deps.realtime, prng: deps.prng },
    {
      ingestChannel: 'CASCADE',
      reporter: params.actorAaid,
      structuredSignals: cascade.signals.map((s) => ({
        slotPath: s.slotPath,
        signalCode: s.signalCode,
        ...(s.xidCode !== undefined ? { xidCode: s.xidCode } : {}),
        ...(s.serial ? { serial: s.serial } : {}),
        observedAt: s.observedAtMs,
        rawExcerpt: `CASCADE seed=${params.seed} ${s.signalCode}`,
      })),
      demoBatchId: params.demoBatchId ?? null,
      nowDbMs: nowDb,
    },
  );

  const plan = await planSwapWave(deps, {
    mode: params.mode ?? 'HARD_STALL',
    createdBy: params.actorAaid,
    permittedCages: params.permittedCages,
    demoBatchId: params.demoBatchId ?? null,
    nowDbMs: nowDb,
  });

  return { cascade, plan };
}
