/**
 * Convex Proactive Inter-Cage Pre-Positioning Service (`X6`, `I-PREPOS-1..2`).
 *
 * Reads live unreserved, unlocked (`pending_intent IS NULL`) spares from SQL (`I-PREPOS-2`),
 * incorporates `X2` Thermal Twin `R_th` fouling hazard multipliers + `lot_health` + `sku_profile`
 * lead times, solves exact-integer min-cost rebalancing via `solvePrepositionPlan`, verifies the
 * `kind: 'PREPOSITION'` certificate via `verifyPrepositionCertificate` (`I-PREPOS-1`), and
 * optionally creates a JSM "Rebalancing Wave" request via `asUser`.
 */
import type {
  PrepositionDemandPool,
  PrepositionInput,
  PrepositionPlanResult,
  PrepositionSpareUnit,
} from '../../core/prepositionSolver';
import { solvePrepositionWave, verifyPrepositionCertificate } from '../../core/prepositionSolver';
import { compareAscii } from '../../core/ports';
import type { DbClient } from '../../db/client';
import { getHallThermalTwinState } from '../thermal/thermalService';
import { loadPlanningContextFromDb } from './wavePlanService';

export interface PlanPrePositioningResult {
  forecastDisclaimer: string;
  plan: PrepositionPlanResult;
  verification: ReturnType<typeof verifyPrepositionCertificate>;
  thermalHazardBoostedCages: string[];
}

export async function planPrePositioningFromDb(
  db: DbClient,
  params: {
    hall?: string;
    permittedCages?: ReadonlySet<string>;
    idleRateCentsGpuHr?: number;
    defaultTransferCents?: number;
    nowDbMs?: number;
  } = {},
): Promise<PlanPrePositioningResult> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const ctx = await loadPlanningContextFromDb(db, {
    permittedCages: params.permittedCages,
    nowDbMs: nowDb,
    idleRateCentsGpuHr: params.idleRateCentsGpuHr,
  });

  // Incorporate X2 Thermal Twin fouling multipliers per cage (strictly advisory input to forecast)
  const thermal = await getHallThermalTwinState(db, {
    hall: params.hall ?? 'H1',
    permittedCages: params.permittedCages,
  });
  const cageHazardBoost = new Map<string, number>();
  const slotToCage = new Map<string, string>();
  const hallSlots = await db.queryLimited<{ slot_path: string; home_cage_id: string }>(
    'SELECT slot_path, home_cage_id FROM topo_slot WHERE hall = ? LIMIT ?',
    [params.hall ?? 'H1'],
    2500,
  );
  for (const s of hallSlots) slotToCage.set(String(s.slot_path), String(s.home_cage_id));

  for (const anom of thermal.anomalies) {
    const cid = slotToCage.get(anom.slotPath);
    if (!cid) continue;
    const prev = cageHazardBoost.get(cid) ?? 1;
    cageHazardBoost.set(cid, Math.max(prev, anom.hazardMultiplier));
  }

  // I-PREPOS-2: Select ONLY SPARE_AVAIL units with pending_intent IS NULL (never RESERVED or locked!)
  const rawSpares = await db.queryLimited<{
    serial: string;
    sku_class: string;
    lot_id: string;
    location_ref: string;
    ntf_count: number;
    pending_intent: string | null;
  }>(
    "SELECT serial, sku_class, lot_id, location_ref, ntf_count, pending_intent FROM serial_unit WHERE state = 'SPARE_AVAIL' AND pending_intent IS NULL ORDER BY serial ASC LIMIT ?",
    [],
    5000,
  );

  const units: PrepositionSpareUnit[] = [];
  for (const u of rawSpares) {
    if (!u.location_ref.startsWith('cage:')) continue;
    const cageId = u.location_ref.slice(5);
    if (params.permittedCages && !params.permittedCages.has(cageId)) continue;
    units.push({
      serial: String(u.serial),
      cageId,
      sku: String(u.sku_class),
      pendingIntent: u.pending_intent,
      reserved: false,
      lotQuarantined: ctx.quarantinedLots.has(`${u.sku_class}|${u.lot_id}`),
      ntfCount: Number(u.ntf_count),
    });
  }

  // Build convex demand pools per (cageId, sku)
  const demandPools: PrepositionDemandPool[] = [];
  const skus = [...ctx.skuMap.keys()].sort(compareAscii);
  const cageIds = ctx.cages.map((c) => String(c.cage_id)).sort(compareAscii);

  for (const cageId of cageIds) {
    const boost = cageHazardBoost.get(cageId) ?? 1.0;
    for (const sku of skus) {
      const skuProf = ctx.skuMap.get(sku)!;
      const installed = ctx.installedByCageSku.get(`${cageId}|${sku}`) ?? 0;
      if (installed === 0) continue;
      const fail90 = ctx.failures90dBySku.get(sku) ?? 0;
      const totalInst = Math.max(1, ctx.installedBySku.get(sku) ?? installed);
      const lambdaDaily =
        (Number(skuProf.lambda_prior_fail) + fail90) /
        (Number(skuProf.lambda_prior_gpu_days) + totalInst * 90);
      const expectedDemandMu = Math.max(
        0.05,
        installed * lambdaDaily * Number(skuProf.lead_time_days) * boost,
      );
      const maxSlots = Math.min(32, Math.max(2, Math.ceil(expectedDemandMu + 3 * Math.sqrt(expectedDemandMu)) + 2));
      demandPools.push({
        cageId,
        sku,
        expectedDemandMu,
        shortageCents: Number(skuProf.expedite_cents),
        maxSlots,
      });
    }
  }

  const input: PrepositionInput = {
    units,
    demandPools,
    transferCosts: [],
    defaultTransferCents: params.defaultTransferCents ?? 25_000,
  };

  const plan = solvePrepositionWave(input);
  const verification = verifyPrepositionCertificate(plan.certificate);

  return {
    forecastDisclaimer:
      'Expected demand mu_c,k is an advisory forecast input (including X2 thermal R_th hazard multipliers); the exact-integer PREPOSITION dual certificate proves global optimality given these forecast inputs.',
    plan,
    verification,
    thermalHazardBoostedCages: [...cageHazardBoost.keys()].sort(compareAscii),
  };
}
