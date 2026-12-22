/**
 * Thermal Twin Rollup Ingestion & Live CDU Failure Simulator Service (`X2 · THERMAL TWIN`).
 *
 * Enforces strict invariants:
 * - `I-TWIN-1`: Strictly advisory — NEVER mutates `topo_slot.slot_state` or initiates swaps.
 * - `I-TWIN-2`: Missing telemetry or flat power excitation reports `UNKNOWN` (never "cool").
 * - Database load guard: `thermal_rollup` writes happen ONLY inside the background `asyncWorker`
 *   (`APPLY_THERMAL_TELEMETRY`), never on interactive resolvers or webtriggers.
 */
import type { CoolingClass, SpareCapMode } from '../../contracts/enums';
import type { ThermalSampleV1 } from '../../contracts/signals';
import type {
  ImpactDomainMember,
  ImpactJobDomain,
  ImpactSlot,
  ImpactWorld,
} from '../../core/impactModel';
import {
  analyzeGpuThermalSeries,
  computeCoolantLoopBalance,
  generateSeedThermalInputs,
  simulateCduFailure,
  THERMAL_PROFILES,
  type CduFailureSimulationResult,
  type CduSimSlotInput,
  type ThermalRlsEstimate,
} from '../../core/thermalTwin';
import type { PrngPort } from '../../core/ulid';
import type { DbClient } from '../../db/client';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { emitUiHint } from '../shared/hintEmitter';

export interface ThermalRollupRow {
  slot_path: string;
  bucket_kind: string;
  bucket_start_ms: number;
  gpu_temp_deci_c: number;
  mem_temp_deci_c: number;
  power_deci_w: number;
  supply_temp_deci_c: number;
  return_temp_deci_c: number;
  coolant_flow_ml_min: number;
  r_th_milli_c_per_w: number;
  r_th_confidence_ppm: number;
  sbe_count: number;
  dbe_count: number;
  pending_remaps: number;
  throttle_mask: number;
  sample_count: number;
  cdu_id: string | null;
  updated_at: number;
  demo_batch_id: string | null;
}

const ONE_MIN_MS = 60_000;
const FIFTEEN_MIN_MS = 15 * 60_000;

/**
 * Downsamples a batch of inbound `ThermalSampleV1` readings into 1-minute and 15-minute
 * `thermal_rollup` buckets (called ONLY from `asyncWorker` `APPLY_THERMAL_TELEMETRY`!).
 */
export async function applyThermalTelemetryBatch(
  deps: { db: DbClient; realtime?: RealtimePublisherPort; prng?: PrngPort },
  params: {
    samples: readonly ThermalSampleV1[];
    nowDbMs?: number;
    demoBatchId?: string | null;
  },
): Promise<{
  bucketsUpserted: number;
  foulingAlarms: string[];
  slotsTouched: number;
}> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  if (params.samples.length === 0) {
    return { bucketsUpserted: 0, foulingAlarms: [], slotsTouched: 0 };
  }

  // Group samples by slotPath
  const bySlot = new Map<string, ThermalSampleV1[]>();
  for (const s of params.samples) {
    const arr = bySlot.get(s.slotPath) ?? [];
    arr.push(s);
    bySlot.set(s.slotPath, arr);
  }

  let bucketsUpserted = 0;
  const foulingAlarms: string[] = [];

  for (const [slotPath, slotSamples] of bySlot) {
    const slotRows = await db.query<{ cooling_class: CoolingClass }>(
      'SELECT cooling_class FROM topo_slot WHERE slot_path = ? LIMIT 1',
      [slotPath],
    );
    const coolingClass: CoolingClass = slotRows[0]?.cooling_class ?? 'LIQUID_CDU';
    const prof = THERMAL_PROFILES[coolingClass];

    // Run pure RLS estimator on this slot's samples (`I-TWIN-2` guarded)
    const rls = analyzeGpuThermalSeries({
      slotPath,
      coolingClass,
      samples: slotSamples.map((s) => ({
        timestampMs: s.observedAtMs,
        gpuTempC: s.gpuTempC,
        powerWatts: s.powerW,
        supplyTempC: s.supplyTempC ?? prof.nominalSupplyTempC,
        memTempC: s.memTempC,
        coolantFlowLpm: s.coolantFlowLpm,
      })),
    });

    if (rls.status === 'FOULING_ALARM') {
      foulingAlarms.push(slotPath);
    }

    const rthMilli = Math.round((rls.estimatedRthKW ?? prof.nominalRthKW) * 1000);
    const confPpm = rls.identifiable ? Math.min(1_000_000, Math.round((rls.sampleCount / 20) * 1_000_000)) : 0;

    // Downsample into 1m and 15m buckets
    for (const [bucketKind, bucketMs] of [
      ['1m', ONE_MIN_MS],
      ['15m', FIFTEEN_MIN_MS],
    ] as const) {
      const grouped = new Map<number, ThermalSampleV1[]>();
      for (const s of slotSamples) {
        const bStart = Math.floor(s.observedAtMs / bucketMs) * bucketMs;
        const g = grouped.get(bStart) ?? [];
        g.push(s);
        grouped.set(bStart, g);
      }
      for (const [bucketStartMs, bucketSamples] of grouped) {
        const n = bucketSamples.length;
        const avgGpu = bucketSamples.reduce((acc, s) => acc + s.gpuTempC, 0) / n;
        const avgMem = bucketSamples.reduce((acc, s) => acc + (s.memTempC ?? s.gpuTempC + 6), 0) / n;
        const avgPwr = bucketSamples.reduce((acc, s) => acc + s.powerW, 0) / n;
        const avgSup = bucketSamples.reduce((acc, s) => acc + (s.supplyTempC ?? prof.nominalSupplyTempC), 0) / n;
        const avgRet = bucketSamples.reduce((acc, s) => acc + (s.returnTempC ?? avgSup + 7.5), 0) / n;
        const avgFlow = bucketSamples.reduce((acc, s) => acc + (s.coolantFlowLpm ?? 18), 0) / n;
        const maxSbe = bucketSamples.reduce((m, s) => Math.max(m, s.sbeCount ?? 0), 0);
        const maxDbe = bucketSamples.reduce((m, s) => Math.max(m, s.dbeCount ?? 0), 0);
        const maxRemaps = bucketSamples.reduce((m, s) => Math.max(m, s.pendingRemaps ?? 0), 0);
        const throttleMask = bucketSamples.reduce((m, s) => m | (s.throttleMask ?? 0), 0);
        const cduId = bucketSamples.find((s) => s.cduId)?.cduId ?? null;

        await db.execute(
          'INSERT INTO thermal_rollup (slot_path, bucket_kind, bucket_start_ms, gpu_temp_deci_c, mem_temp_deci_c, power_deci_w, supply_temp_deci_c, return_temp_deci_c, coolant_flow_ml_min, r_th_milli_c_per_w, r_th_confidence_ppm, sbe_count, dbe_count, pending_remaps, throttle_mask, sample_count, cdu_id, updated_at, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE gpu_temp_deci_c = VALUES(gpu_temp_deci_c), mem_temp_deci_c = VALUES(mem_temp_deci_c), power_deci_w = VALUES(power_deci_w), supply_temp_deci_c = VALUES(supply_temp_deci_c), return_temp_deci_c = VALUES(return_temp_deci_c), coolant_flow_ml_min = VALUES(coolant_flow_ml_min), r_th_milli_c_per_w = VALUES(r_th_milli_c_per_w), r_th_confidence_ppm = VALUES(r_th_confidence_ppm), sbe_count = VALUES(sbe_count), dbe_count = VALUES(dbe_count), pending_remaps = VALUES(pending_remaps), throttle_mask = VALUES(throttle_mask), sample_count = VALUES(sample_count), updated_at = VALUES(updated_at)',
          [
            slotPath,
            bucketKind,
            bucketStartMs,
            Math.round(avgGpu * 10),
            Math.round(avgMem * 10),
            Math.round(avgPwr * 10),
            Math.round(avgSup * 10),
            Math.round(avgRet * 10),
            Math.round(avgFlow * 1000),
            rthMilli,
            confPpm,
            maxSbe,
            maxDbe,
            maxRemaps,
            throttleMask,
            n,
            cduId,
            nowDb,
            params.demoBatchId ?? null,
          ],
        );
        bucketsUpserted++;
      }
    }
  }

  if (foulingAlarms.length > 0) {
    await emitUiHint(
      db,
      deps.realtime,
      'THERMAL_ALARM',
      { slotPaths: foulingAlarms.slice(0, 16) },
      { nowDbMs: nowDb, prng: deps.prng },
    );
  }

  return { bucketsUpserted, foulingAlarms, slotsTouched: bySlot.size };
}

export interface HallThermalTwinSnapshot {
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
  anomalies: ThermalRlsEstimate[];
  /** Sparse map of slotPath -> anomaly intensity in (0, 1] for the `THERMAL (H)` Rack Wall lens (healthy slots stay grey). */
  lensIntensityBySlot: Record<string, number>;
}

export async function getHallThermalTwinState(
  db: DbClient,
  params: {
    hall: string;
    permittedCages?: ReadonlySet<string>;
    seedFallback?: boolean;
  },
): Promise<HallThermalTwinSnapshot> {
  const slots = await db.queryLimited<{
    slot_path: string;
    row_code: string;
    cooling_class: CoolingClass;
    home_cage_id: string;
    demo_batch_id: string | null;
  }>(
    'SELECT slot_path, row_code, cooling_class, home_cage_id, demo_batch_id FROM topo_slot WHERE hall = ? ORDER BY slot_path ASC LIMIT ?',
    [params.hall],
    2500,
  );
  const visible = params.permittedCages
    ? slots.filter((s) => params.permittedCages!.has(String(s.home_cage_id)))
    : slots;

  const rollups = await db.queryLimited<ThermalRollupRow>(
    "SELECT slot_path, bucket_kind, bucket_start_ms, gpu_temp_deci_c, mem_temp_deci_c, power_deci_w, supply_temp_deci_c, return_temp_deci_c, coolant_flow_ml_min, r_th_milli_c_per_w, r_th_confidence_ppm, sbe_count, dbe_count, pending_remaps, throttle_mask, sample_count, cdu_id, updated_at, demo_batch_id FROM thermal_rollup WHERE bucket_kind = '1m' ORDER BY bucket_start_ms DESC LIMIT ?",
    [],
    4000,
  );

  const bySlotRollups = new Map<string, ThermalRollupRow[]>();
  for (const r of rollups) {
    const sp = String(r.slot_path);
    const arr = bySlotRollups.get(sp) ?? [];
    arr.push(r);
    bySlotRollups.set(sp, arr);
  }

  const hasLiveRollups = bySlotRollups.size > 0;
  const isSeededHall = visible.some((s) => s.demo_batch_id !== null);
  const useSeedModel = !hasLiveRollups && (params.seedFallback ?? isSeededHall);

  const anomalies: ThermalRlsEstimate[] = [];
  const lensIntensityBySlot: Record<string, number> = {};
  let unknownCount = 0;
  let healthyCount = 0;
  let driftWarnCount = 0;
  let foulingAlarmCount = 0;
  let totalPowerW = 0;
  let supplySum = 0;
  let supplyCnt = 0;

  if (hasLiveRollups) {
    for (const s of visible) {
      const rows = bySlotRollups.get(String(s.slot_path));
      if (!rows || rows.length === 0) {
        unknownCount++;
        continue;
      }
      const rls = analyzeGpuThermalSeries({
        slotPath: String(s.slot_path),
        coolingClass: s.cooling_class,
        samples: rows.map((r) => ({
          timestampMs: Number(r.bucket_start_ms),
          gpuTempC: Number(r.gpu_temp_deci_c) / 10,
          powerWatts: Number(r.power_deci_w) / 10,
          supplyTempC: Number(r.supply_temp_deci_c) / 10,
          memTempC: Number(r.mem_temp_deci_c) / 10,
          coolantFlowLpm: Number(r.coolant_flow_ml_min) / 1000,
        })),
      });
      totalPowerW += Number(rows[0]!.power_deci_w) / 10;
      supplySum += Number(rows[0]!.supply_temp_deci_c) / 10;
      supplyCnt++;

      if (rls.status === 'UNKNOWN') unknownCount++;
      else if (rls.status === 'HEALTHY') healthyCount++;
      else if (rls.status === 'DRIFT_WARN') {
        driftWarnCount++;
        anomalies.push(rls);
        lensIntensityBySlot[rls.slotPath] = rls.anomalyIntensity;
      } else {
        foulingAlarmCount++;
        anomalies.push(rls);
        lensIntensityBySlot[rls.slotPath] = rls.anomalyIntensity;
      }
    }
  } else if (useSeedModel && visible.length > 0) {
    const seeded = generateSeedThermalInputs(
      visible.map((s) => ({
        slotPath: String(s.slot_path),
        rowCode: String(s.row_code),
        coolingClass: s.cooling_class,
      })),
    );
    const fouledSet = new Set(seeded.foulingSlotPaths);
    for (const sim of seeded.simInputs) {
      const prof = THERMAL_PROFILES[sim.coolingClass];
      totalPowerW += sim.powerWatts;
      supplySum += sim.supplyTempC;
      supplyCnt++;
      const rth = sim.rthKW ?? prof.nominalRthKW;
      const driftPct = ((rth - prof.nominalRthKW) / prof.nominalRthKW) * 100;
      if (fouledSet.has(sim.slotPath) || driftPct >= 20) {
        foulingAlarmCount++;
        const est: ThermalRlsEstimate = {
          slotPath: sim.slotPath,
          coolingClass: sim.coolingClass,
          status: 'FOULING_ALARM',
          advisoryOnly: true,
          identifiable: true,
          reason: `Cold-plate R_th elevated +${driftPct.toFixed(1)}% above clean baseline (seed thermal model).`,
          sampleCount: 24,
          nominalRthKW: prof.nominalRthKW,
          estimatedRthKW: rth,
          rthStdErrKW: 0.0012,
          driftPct: Math.round(driftPct * 10) / 10,
          zScore: Math.round(((rth - prof.nominalRthKW) / 0.0012) * 10) / 10,
          latestTempC: sim.currentTempC,
          latestPowerW: sim.powerWatts,
          latestSupplyTempC: sim.supplyTempC,
          predictedTdpTempC: Math.round((sim.supplyTempC + prof.tdpWatts * rth) * 10) / 10,
          headroomAtTdpC: Math.round((prof.throttleTempC - (sim.supplyTempC + prof.tdpWatts * rth)) * 10) / 10,
          anomalyIntensity: Math.min(1, Math.max(0.45, driftPct / 35)),
          hazardMultiplier: Math.round((1 + driftPct / 40) * 100) / 100,
        };
        anomalies.push(est);
        lensIntensityBySlot[sim.slotPath] = est.anomalyIntensity;
      } else {
        healthyCount++;
      }
    }
  } else {
    unknownCount = visible.length;
  }

  const avgSupply = supplyCnt > 0 ? supplySum / supplyCnt : 32;
  const flowLpm = Math.max(120, Math.round((totalPowerW / 1000) * 1.4));
  const loop = computeCoolantLoopBalance({
    cduId: 'CDU-ALL',
    totalPowerWatts: totalPowerW,
    flowRateLpm: flowLpm,
    supplyTempC: avgSupply,
  });

  anomalies.sort((a, b) => b.anomalyIntensity - a.anomalyIntensity);

  return {
    advisoryOnly: true,
    hall: params.hall,
    dataSource: hasLiveRollups ? 'LIVE_ROLLUP' : useSeedModel ? 'SEED_MODEL' : 'UNKNOWN',
    totalSlots: visible.length,
    unknownCount,
    healthyCount,
    driftWarnCount,
    foulingAlarmCount,
    cduLoopSummary: {
      totalPowerKw: Math.round((totalPowerW / 1000) * 10) / 10,
      supplyTempC: Math.round(avgSupply * 10) / 10,
      returnTempC: Math.round(loop.expectedReturnTempC * 10) / 10,
      deltaTC: Math.round(loop.expectedDeltaTC * 10) / 10,
      flowLpm,
    },
    anomalies: anomalies.slice(0, 64),
    lensIntensityBySlot,
  };
}

/**
 * Runs closed-form `"What if CDU-X pump fails?"` across up to 2,048 GPUs in `< 20 ms`,
 * joined with live `job_domain` + `domain_member` for exact `$/hr` at risk (`X2`).
 */
export async function runHallCduWhatIf(
  db: DbClient,
  params: {
    hall: string;
    targetRows: readonly string[];
    residualFlowFraction: number;
    horizonSec?: number;
    spareCapMode?: SpareCapMode;
    permittedCages?: ReadonlySet<string>;
  },
): Promise<{
  advisoryOnly: true;
  elapsedMs: number;
  simulation: Omit<CduFailureSimulationResult, 'outcomesBySlot'> & {
    throttlingSlotPaths: string[];
  };
}> {
  const slots = await db.queryLimited<{
    slot_path: string;
    node_path: string;
    row_code: string;
    cooling_class: CoolingClass;
    home_cage_id: string;
    chassis_type: string;
  }>(
    'SELECT slot_path, node_path, row_code, cooling_class, home_cage_id, chassis_type FROM topo_slot WHERE hall = ? ORDER BY slot_path ASC LIMIT ?',
    [params.hall],
    2500,
  );
  const visible = params.permittedCages
    ? slots.filter((s) => params.permittedCages!.has(String(s.home_cage_id)))
    : slots;

  const [domainRows, memberRows] = await Promise.all([
    db.queryLimited<{
      domain_id: string;
      domain_kind: 'SYNC_TRAIN' | 'ELASTIC_INF' | 'NVLINK';
      name: string;
      gpu_count: number;
      replica_gpus: number;
      rate_cents_gpu_hr: number;
      ckpt_interval_min: number;
      restart_min: number;
    }>(
      'SELECT domain_id, domain_kind, name, gpu_count, replica_gpus, rate_cents_gpu_hr, ckpt_interval_min, restart_min FROM job_domain LIMIT ?',
      [],
      500,
    ),
    db.queryLimited<{ domain_id: string; slot_path: string }>(
      'SELECT domain_id, slot_path FROM domain_member LIMIT ?',
      [],
      5000,
    ),
  ]);

  const impactSlots: ImpactSlot[] = visible.map((s) => ({
    slotPath: String(s.slot_path),
    nodePath: String(s.node_path),
  }));
  const impactDomains: ImpactJobDomain[] = domainRows.map((d) => ({
    domainId: String(d.domain_id),
    domainKind: d.domain_kind,
    name: String(d.name),
    gpuCount: Number(d.gpu_count),
    replicaGpus: Number(d.replica_gpus),
    rateCentsGpuHr: Number(d.rate_cents_gpu_hr),
    ckptIntervalMin: Number(d.ckpt_interval_min),
    restartMin: Number(d.restart_min),
  }));
  const impactMembers: ImpactDomainMember[] = memberRows.map((m) => ({
    domainId: String(m.domain_id),
    slotPath: String(m.slot_path),
  }));
  const impactWorld: ImpactWorld = {
    slots: impactSlots,
    domains: impactDomains,
    members: impactMembers,
    idleRateCentsGpuHr: 350,
  };

  // Overlay latest live rollup temps/R_th if present; otherwise deterministic thermal model
  const seeded = generateSeedThermalInputs(
    visible.map((s) => ({
      slotPath: String(s.slot_path),
      rowCode: String(s.row_code),
      coolingClass: s.cooling_class,
    })),
  );
  const latestRollups = await db.queryLimited<{
    slot_path: string;
    gpu_temp_deci_c: number;
    power_deci_w: number;
    supply_temp_deci_c: number;
    r_th_milli_c_per_w: number;
  }>(
    "SELECT slot_path, gpu_temp_deci_c, power_deci_w, supply_temp_deci_c, r_th_milli_c_per_w FROM thermal_rollup WHERE bucket_kind = '1m' ORDER BY bucket_start_ms DESC LIMIT ?",
    [],
    2500,
  );
  const rollupMap = new Map<string, (typeof latestRollups)[number]>();
  for (const r of latestRollups) {
    if (!rollupMap.has(String(r.slot_path))) rollupMap.set(String(r.slot_path), r);
  }
  const simInputs: CduSimSlotInput[] = seeded.simInputs.map((base) => {
    const live = rollupMap.get(base.slotPath);
    if (!live) return base;
    return {
      ...base,
      currentTempC: Number(live.gpu_temp_deci_c) / 10,
      powerWatts: Number(live.power_deci_w) / 10,
      supplyTempC: Number(live.supply_temp_deci_c) / 10,
      rthKW: Number(live.r_th_milli_c_per_w) / 1000,
    };
  });

  const t0 = performance.now();
  const sim = simulateCduFailure({
    slots: simInputs,
    targetRows: params.targetRows,
    residualFlowFraction: params.residualFlowFraction,
    horizonSec: params.horizonSec ?? 600,
    impactWorld,
    spareCapMode: params.spareCapMode ?? 'HARD_STALL',
  });
  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

  const { outcomesBySlot, ...rest } = sim;
  const throttlingSlotPaths: string[] = [];
  for (const [sp, out] of outcomesBySlot) {
    if (out.willThrottleWithinHorizon) throttlingSlotPaths.push(sp);
  }

  return {
    advisoryOnly: true,
    elapsedMs,
    simulation: {
      ...rest,
      throttlingSlotPaths,
    },
  };
}
