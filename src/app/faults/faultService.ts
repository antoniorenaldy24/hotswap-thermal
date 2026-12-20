/**
 * Fault Ingestion (`P-FAULT`), Log Dry-Run, Bad-Bay / Card-Suspect, Telemetry Sighting Auto-Verify,
 * Lot Health Recomputation, and Human Bay / Lot Governance (`02` §3.3.2/§3.3.5/§3.3.8/§3.4, `03` §4.1–4.2).
 */
import type { BayState, IngestChannel, SlotState } from '../../contracts/enums';
import { HotswapError } from '../../contracts/errors';
import type { ParsedSignal, ParseResult, SignalV1 } from '../../contracts/signals';
import {
  BAD_BAY_WINDOW_MS,
  computeLotPosterior,
  countLotObservations,
  evaluateBadBay,
  type LotUnitObservation,
} from '../../core/hazardEngine';
import {
  computeFaultDedupeHash,
  parseNvidiaLog,
  type ResolutionContext,
} from '../../core/logParser';
import { compareAscii } from '../../core/ports';
import {
  transitionBayState,
  transitionLotStatus,
  transitionSlotState,
} from '../../core/stateMachines';
import { generateUlid, type PrngPort } from '../../core/ulid';
import {
  classifySignalCode,
  classifyXidCode,
  isInertClassification,
  XID63_ESCALATE_DEFAULT,
  XID63_WINDOW_MS,
} from '../../core/xidTaxonomy';
import { runWithCasRetry } from '../../db/cas';
import type { DbClient } from '../../db/client';
import { findSlotOccupantAtTime, listAllCanonicalLegsForCage } from '../../db/custodyRepo';
import {
  countOccupancyScopedXid63,
  insertFaultEventIgnore,
  listSlotHwEventsInWindow,
  markFaultEventApplied,
} from '../../db/faultRepo';
import {
  getLotHealth,
  getSerialByUuid,
  getSerialUnit,
  listLotHealths,
  markSerialCardSuspect,
  upsertLotHealth,
} from '../../db/inventoryRepo';
import { insertAuditLog, openIntegrityFinding } from '../../db/securityRepo';
import {
  casUpdateBayState,
  casUpdateSlotState,
  getSlotByPath,
  type TopoSlotRow,
} from '../../db/topoRepo';
import { tryTransitionWaveToVerified } from '../../db/waveRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { emitUiHint } from '../shared/hintEmitter';

export const WARN_TTL_MS = 24 * 3_600_000;

export interface FaultServiceDeps {
  db: DbClient;
  realtime?: RealtimePublisherPort;
  prng?: PrngPort;
  xid63EscalateThreshold?: number;
}

/**
 * Loads PCI/host/UUID lookup maps from SQL to power Engine 1 `ResolutionContext`.
 */
export async function loadResolutionContextFromDb(
  db: DbClient,
  defaultNodePath?: string,
): Promise<ResolutionContext> {
  const aliases = await db.queryLimited<{ hostname: string; node_path: string }>(
    'SELECT hostname, node_path FROM host_alias ORDER BY hostname ASC LIMIT ?',
    [],
    5000,
  );

  // Keyset-paged scans so Profile L (16,384+ GPUs) never truncates (M4)
  const pciRows: Array<{ node_path: string; pci_bus_id: string; slot_path: string }> = [];
  let pciNodeCursor: string | null = null;
  let pciBusCursor: string | null = null;
  for (;;) {
    const page: Array<{ node_path: string; pci_bus_id: string; slot_path: string }> =
      pciNodeCursor === null
        ? await db.queryLimited(
            'SELECT node_path, pci_bus_id, slot_path FROM node_pci_map ORDER BY node_path ASC, pci_bus_id ASC LIMIT ?',
            [],
            5000,
          )
        : await db.queryLimited(
            'SELECT node_path, pci_bus_id, slot_path FROM node_pci_map WHERE node_path > ? OR (node_path = ? AND pci_bus_id > ?) ORDER BY node_path ASC, pci_bus_id ASC LIMIT ?',
            [pciNodeCursor, pciNodeCursor, pciBusCursor!],
            5000,
          );
    pciRows.push(...page);
    if (page.length < 5000) break;
    const last = page[page.length - 1]!;
    pciNodeCursor = String(last.node_path);
    pciBusCursor = String(last.pci_bus_id);
  }

  const slots: Array<{ slot_path: string; node_path: string; gpu_index: number }> = [];
  let slotCursor: string | null = null;
  for (;;) {
    const page: Array<{ slot_path: string; node_path: string; gpu_index: number }> =
      slotCursor === null
        ? await db.queryLimited(
            'SELECT slot_path, node_path, gpu_index FROM topo_slot ORDER BY slot_path ASC LIMIT ?',
            [],
            5000,
          )
        : await db.queryLimited(
            'SELECT slot_path, node_path, gpu_index FROM topo_slot WHERE slot_path > ? ORDER BY slot_path ASC LIMIT ?',
            [slotCursor],
            5000,
          );
    slots.push(...page);
    if (page.length < 5000) break;
    slotCursor = String(page[page.length - 1]!.slot_path);
  }

  const serials: Array<{ serial: string; gpu_uuid: string | null }> = [];
  let serialCursor: string | null = null;
  for (;;) {
    const page: Array<{ serial: string; gpu_uuid: string | null }> =
      serialCursor === null
        ? await db.queryLimited(
            'SELECT serial, gpu_uuid FROM serial_unit WHERE gpu_uuid IS NOT NULL ORDER BY serial ASC LIMIT ?',
            [],
            5000,
          )
        : await db.queryLimited(
            'SELECT serial, gpu_uuid FROM serial_unit WHERE gpu_uuid IS NOT NULL AND serial > ? ORDER BY serial ASC LIMIT ?',
            [serialCursor],
            5000,
          );
    serials.push(...page);
    if (page.length < 5000) break;
    serialCursor = String(page[page.length - 1]!.serial);
  }

  const hostAlias = new Map<string, string>();
  for (const r of aliases) {
    hostAlias.set(String(r.hostname).toLowerCase(), String(r.node_path));
  }
  const nodePciMap = new Map<string, string>();
  for (const r of pciRows) {
    nodePciMap.set(`${String(r.node_path)}|${String(r.pci_bus_id).toLowerCase()}`, String(r.slot_path));
  }
  const nodeGpuIndexMap = new Map<string, string>();
  for (const r of slots) {
    nodeGpuIndexMap.set(`${String(r.node_path)}|${Number(r.gpu_index)}`, String(r.slot_path));
  }
  const uuidToSerial = new Map<string, string>();
  for (const r of serials) {
    if (r.gpu_uuid) uuidToSerial.set(String(r.gpu_uuid), String(r.serial));
  }

  return {
    hostAlias,
    nodePciMap,
    nodeGpuIndexMap,
    uuidToSerial,
    ...(defaultNodePath ? { defaultNodePath } : {}),
  };
}

/**
 * Dry-run NVIDIA log parser (`04` §5.2 `parse-nvidia-log`).
 * Persists NOTHING; redacts resolved slots belonging to cages outside `permittedCages` (Stage-B).
 */
export async function parseLogDryRun(
  db: DbClient,
  params: {
    rawLog: string;
    bootTimeMs?: number;
    defaultNodePath?: string;
    permittedCages?: ReadonlySet<string>;
    nowDbMs?: number;
  },
): Promise<ParseResult> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const ctx = await loadResolutionContextFromDb(db, params.defaultNodePath);
  const parsed = parseNvidiaLog(params.rawLog, {
    ingestTimeMs: nowDb,
    bootTimeMs: params.bootTimeMs,
    resolutionContext: ctx,
  });

  if (!params.permittedCages) {
    return parsed;
  }

  // Stage-B redaction: strip slot/serial disclosure for slots on non-browsable cages
  const slotHomeCage = new Map<string, string>();
  const resolvedPaths = Array.from(
    new Set(parsed.signals.map((s) => s.resolution.slotPath).filter((p): p is string => Boolean(p))),
  );
  for (const sp of resolvedPaths) {
    const row = await getSlotByPath(db, sp);
    if (row) slotHomeCage.set(sp, String(row.home_cage_id));
  }

  const redactedSignals = parsed.signals.map((sig) => {
    const sp = sig.resolution.slotPath;
    if (!sp) return sig;
    const cage = slotHomeCage.get(sp);
    if (cage && !params.permittedCages!.has(cage)) {
      return {
        ...sig,
        resolution: { status: 'NEEDS_NODE_CONTEXT' as const },
      };
    }
    return sig;
  });

  return { ...parsed, signals: redactedSignals };
}

export interface IngestSignalResult {
  signals: ParsedSignal[];
  persisted: Array<{ eventId: string; dedupeHash: string; dedupe: 'NEW' | 'DUPLICATE' }>;
  transitions: Array<{
    slotPath: string;
    slot: [SlotState, SlotState];
    bay: [BayState, BayState];
  }>;
  headlines: string[];
}

/**
 * Applies a single persisted `fault_event` to `topo_slot` and Bad-Bay/Card-Suspect state (`P-FAULT` steps 2–3).
 * Safe to re-run from `P-REAPER` if crashed between step 1 and step 3.
 */
export async function applyFaultPolicyToSlot(
  deps: FaultServiceDeps,
  params: {
    dedupeHash: string;
    slotPath: string;
    signalCode: string;
    serial: string | null;
    observedAtMs: number;
    nowDbMs?: number;
  },
): Promise<{
  slotTransition?: [SlotState, SlotState];
  bayTransition?: [BayState, BayState];
  headline?: string;
}> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const entry = classifySignalCode(params.signalCode);

  // INV-06: APP_IGNORED (XID 13/31/43) and UNMAPPED are strictly inert — zero hardware state mutation
  if (isInertClassification(entry) || entry.policy === 'RECORD_ONLY') {
    await markFaultEventApplied(db, params.dedupeHash, nowDb);
    return {};
  }

  const slotInitial = await getSlotByPath(db, params.slotPath);
  if (!slotInitial) {
    await markFaultEventApplied(db, params.dedupeHash, nowDb);
    return {};
  }

  let effectivePolicy = entry.policy;
  const currentOccupantSn = slotInitial.installed_sn ? String(slotInitial.installed_sn) : null;
  if (entry.signalCode === 'XID:63') {
    // Occupancy-scoped XID:63 escalation (`03` §4.1.1 L12):
    // 1. Any prior XID:64 or SMI:REMAP_FAILURE on the current occupant immediately escalates XID:63 -> SWAP.
    let escalatedByRemap = false;
    if (currentOccupantSn) {
      const priorRemap = await db.query<{ event_id: string }>(
        "SELECT event_id FROM fault_event WHERE serial = ? AND signal_code IN ('XID:64', 'SMI:REMAP_FAILURE') LIMIT 1",
        [currentOccupantSn],
      );
      if (priorRemap.length > 0) {
        effectivePolicy = 'SWAP';
        escalatedByRemap = true;
      }
    }

    if (!escalatedByRemap) {
      // 2. Determine occupantInstalledAtMs strictly via canonical visibility on the home cage shard for currentOccupantSn
      let occupantInstalledAtMs = 0;
      const { legs: cageLegs } = await listAllCanonicalLegsForCage(db, String(slotInitial.home_cage_id));
      const slotLoc = `slot:${slotInitial.slot_path}`;
      for (const leg of cageLegs) {
        if (
          leg.locRef === slotLoc &&
          leg.delta === 1 &&
          (currentOccupantSn === null || leg.serial === currentOccupantSn) &&
          leg.createdAt > occupantInstalledAtMs
        ) {
          occupantInstalledAtMs = leg.createdAt;
        }
      }

      const counts = await countOccupancyScopedXid63(db, {
        slotPath: slotInitial.slot_path,
        currentSerial: currentOccupantSn,
        occupantInstalledAtMs,
        t30dMs: Math.max(0, nowDb - XID63_WINDOW_MS),
      });
      const threshold = deps.xid63EscalateThreshold ?? XID63_ESCALATE_DEFAULT;
      if (counts.total >= threshold) {
        effectivePolicy = 'SWAP';
      }
    }
  }

  let slotTransition: [SlotState, SlotState] | undefined;
  let bayTransition: [BayState, BayState] | undefined;
  let headline: string | undefined;

  // 1. Slot state transition via P-CAS — guarded by occupancy (`params.serial === null || params.serial === cur.installed_sn`)
  //    so a delayed fault for a previously-replaced serial NEVER corrupts a healthy replacement! (B10.1)
  if (effectivePolicy === 'OFFLINE' || effectivePolicy === 'SWAP') {
    await runWithCasRetry(`fault-slot-offline:${params.slotPath}`, async () => {
      const cur = await getSlotByPath(db, params.slotPath);
      if (!cur) return { ok: true as const, value: undefined };
      const curSn = cur.installed_sn ? String(cur.installed_sn) : null;
      if (params.serial !== null && params.serial !== curSn) {
        return { ok: true as const, value: undefined };
      }
      const fromState = cur.slot_state;
      if (fromState === 'HEALTHY' || fromState === 'WARN') {
        const nextState = transitionSlotState(fromState, 'FAULT_OFFLINE_OR_SWAP');
        const updated = await casUpdateSlotState(db, {
          slotPath: cur.slot_path,
          expectedVersion: Number(cur.version),
          expectedSlotState: fromState,
          nextSlotState: nextState,
          nowDbMs: nowDb,
        });
        if (!updated) return { ok: false as const };
        slotTransition = [fromState, nextState];
      }
      return { ok: true as const, value: undefined };
    });
  } else if (effectivePolicy === 'WARN') {
    const warnUntilMs = params.observedAtMs + WARN_TTL_MS;
    if (warnUntilMs > nowDb) {
      await runWithCasRetry(`fault-slot-warn:${params.slotPath}`, async () => {
        const cur = await getSlotByPath(db, params.slotPath);
        if (!cur) return { ok: true as const, value: undefined };
        const curSn = cur.installed_sn ? String(cur.installed_sn) : null;
        if (params.serial !== null && params.serial !== curSn) {
          return { ok: true as const, value: undefined };
        }
        const fromState = cur.slot_state;
        if (fromState === 'HEALTHY' || fromState === 'WARN') {
          const nextState = transitionSlotState(fromState, 'FAULT_WARN');
          const updated = await casUpdateSlotState(db, {
            slotPath: cur.slot_path,
            expectedVersion: Number(cur.version),
            expectedSlotState: fromState,
            nextSlotState: nextState,
            warnUntil: warnUntilMs,
            nowDbMs: nowDb,
          });
          if (!updated) return { ok: false as const };
          if (fromState !== nextState) slotTransition = [fromState, nextState];
        }
        return { ok: true as const, value: undefined };
      });
    }
  }

  // 2. Bad-Bay & Card-Suspect evaluation on SLOT_HW events (`03` §4.2.1)
  if (entry.axis === 'SLOT_HW') {
    const curSlot = await getSlotByPath(db, params.slotPath);
    if (curSlot) {
      const t0 = Math.max(nowDb - BAD_BAY_WINDOW_MS, Number(curSlot.bay_cleared_at));
      const slotEvents = await listSlotHwEventsInWindow(db, curSlot.slot_path, t0, nowDb);
      const evalRes = evaluateBadBay({
        slotPath: curSlot.slot_path,
        cooling: curSlot.cooling_class,
        currentBayState: curSlot.bay_state,
        bayClearedAtMs: Number(curSlot.bay_cleared_at),
        nowMs: nowDb,
        events: slotEvents.map((e) => ({
          serial: e.serial ? String(e.serial) : null,
          axis: e.fault_axis,
          signalCode: String(e.signal_code),
          observedAtMs: Number(e.observed_at),
        })),
      });

      if (evalRes.headline) headline = evalRes.headline;

      if (evalRes.shouldQuarantineBay && curSlot.bay_state === 'OK') {
        const bayOk = await runWithCasRetry(`fault-bay-quarantine:${curSlot.slot_path}`, async () => {
          const fresh = await getSlotByPath(db, curSlot.slot_path);
          if (!fresh || fresh.bay_state !== 'OK') return { ok: true as const, value: false };
          transitionBayState('OK', 'AUTO_BAD_BAY', { actorKind: 'AUTOMATION' });
          const upd = await casUpdateBayState(db, {
            slotPath: fresh.slot_path,
            expectedVersion: Number(fresh.version),
            expectedBayState: 'OK',
            nextBayState: 'QUARANTINED',
            bayReason: evalRes.headline ?? `BAD_BAY:${evalRes.distinctSerials.length}_CARDS`,
          });
          return upd ? { ok: true as const, value: true } : { ok: false as const };
        });
        if (bayOk) {
          bayTransition = ['OK', 'QUARANTINED'];
        }
      } else if (evalRes.verdict === 'CARD_SUSPECT' && evalRes.suspectSerial) {
        await markSerialCardSuspect(db, evalRes.suspectSerial, nowDb);
      }
    }
  }

  await markFaultEventApplied(db, params.dedupeHash, nowDb);
  return { slotTransition, bayTransition, headline };
}

/**
 * Full `P-FAULT` ingestion pipeline for `report-fault`, log drop, webtrigger `SIGNALS`, and `CASCADE`.
 */
export async function ingestSignals(
  deps: FaultServiceDeps,
  params: {
    ingestChannel: IngestChannel;
    reporter: string;
    rawLog?: string;
    structuredSignals?: readonly SignalV1[];
    bootTimeMs?: number;
    defaultNodePath?: string;
    demoBatchId?: string | null;
    /** Optional Stage-B cage check callback executed once resolved slots are known (before mutation). */
    assertSlotCagesPermitted?: (cageIds: readonly string[]) => Promise<void>;
    nowDbMs?: number;
  },
): Promise<IngestSignalResult> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const ctx = await loadResolutionContextFromDb(db, params.defaultNodePath);

  let parsedSignals: ParsedSignal[];
  if (params.rawLog) {
    parsedSignals = parseNvidiaLog(params.rawLog, {
      ingestTimeMs: nowDb,
      bootTimeMs: params.bootTimeMs,
      resolutionContext: ctx,
    }).signals;
  } else if (params.structuredSignals && params.structuredSignals.length > 0) {
    parsedSignals = parseNvidiaLog(JSON.stringify(params.structuredSignals), {
      ingestTimeMs: nowDb,
      bootTimeMs: params.bootTimeMs,
      resolutionContext: ctx,
    }).signals;
  } else {
    throw new HotswapError('E_VALIDATION', 'Either rawLog or structuredSignals must be provided');
  }

  // Enrich resolved slots and resolve historical occupant via custody H7 if serial not explicit
  const slotCache = new Map<string, TopoSlotRow>();
  const touchedCages = new Set<string>();

  for (const sig of parsedSignals) {
    const sp = sig.resolution.slotPath;
    if (!sp) continue;
    let slot = slotCache.get(sp);
    if (!slot) {
      const fetched = await getSlotByPath(db, sp);
      if (fetched) {
        slotCache.set(sp, fetched);
        slot = fetched;
      }
    }
    if (!slot) continue;
    touchedCages.add(String(slot.home_cage_id));

    if (!sig.resolution.attributedSerial) {
      if (sig.gpuUuid) {
        const unit = await getSerialByUuid(db, sig.gpuUuid);
        if (unit) sig.resolution.attributedSerial = String(unit.serial);
      }
      if (!sig.resolution.attributedSerial) {
        const occ = await findSlotOccupantAtTime(
          db,
          sp,
          String(slot.home_cage_id),
          sig.observedAtMs,
        );
        if (occ.serial) {
          sig.resolution.attributedSerial = occ.serial;
        } else if (occ.unattributedReason) {
          sig.resolution.unattributedReason = occ.unattributedReason;
        } else if (slot.installed_sn) {
          sig.resolution.attributedSerial = String(slot.installed_sn);
        }
      }
    }
  }

  if (params.assertSlotCagesPermitted && touchedCages.size > 0) {
    await params.assertSlotCagesPermitted([...touchedCages]);
  }

  const persisted: IngestSignalResult['persisted'] = [];
  const transitions: IngestSignalResult['transitions'] = [];
  const headlines: string[] = [];
  const faultSlotPaths: string[] = [];
  const changedSlotPaths: string[] = [];
  const quarantinedBaySlots: string[] = [];

  for (const sig of parsedSignals) {
    const sp = sig.resolution.slotPath;
    if (!sp || !slotCache.has(sp)) continue;

    const serial = sig.resolution.attributedSerial ?? sig.serial ?? null;
    const dedupeHash = computeFaultDedupeHash({
      slotPath: sp,
      gpuUuid: sig.gpuUuid ?? null,
      serial,
      signalCode: sig.signalCode,
      observedAtMs: sig.observedAtMs,
    });
    const eventId = generateUlid({ nowMs: () => nowDb }, prng);

    const ins = await insertFaultEventIgnore(db, {
      dedupe_hash: dedupeHash,
      event_id: eventId,
      slot_path: sp,
      serial,
      gpu_uuid: sig.gpuUuid ?? null,
      signal_code: sig.signalCode,
      xid_code: sig.xidCode ?? null,
      fault_axis: sig.axis,
      policy: sig.policy,
      observed_at: sig.observedAtMs,
      observed_src: sig.observedSrc,
      ingest_channel: params.ingestChannel,
      raw_excerpt: sig.rawExcerpt.slice(0, 255),
      reporter: params.reporter,
      applied_at: 0,
      demo_batch_id: params.demoBatchId ?? null,
    });

    if (!ins.inserted) {
      persisted.push({ eventId, dedupeHash, dedupe: 'DUPLICATE' });
      continue;
    }

    persisted.push({ eventId, dedupeHash, dedupe: 'NEW' });
    faultSlotPaths.push(sp);

    const effect = await applyFaultPolicyToSlot(deps, {
      dedupeHash,
      slotPath: sp,
      signalCode: sig.signalCode,
      serial,
      observedAtMs: sig.observedAtMs,
      nowDbMs: nowDb,
    });

    if (effect.slotTransition || effect.bayTransition) {
      const slotRow = slotCache.get(sp)!;
      transitions.push({
        slotPath: sp,
        slot: effect.slotTransition ?? [slotRow.slot_state, slotRow.slot_state],
        bay: effect.bayTransition ?? [slotRow.bay_state, slotRow.bay_state],
      });
    }
    if (effect.slotTransition) changedSlotPaths.push(sp);
    if (effect.bayTransition) quarantinedBaySlots.push(sp);
    if (effect.headline) headlines.push(effect.headline);
  }

  if (faultSlotPaths.length > 0) {
    await emitUiHint(db, deps.realtime, 'FAULT_RECORDED', { slotPaths: faultSlotPaths }, { nowDbMs: nowDb, prng });
  }
  if (changedSlotPaths.length > 0) {
    await emitUiHint(
      db,
      deps.realtime,
      'SLOT_STATE_CHANGED',
      { slotPaths: changedSlotPaths },
      { nowDbMs: nowDb, prng },
    );
  }
  if (quarantinedBaySlots.length > 0) {
    await emitUiHint(
      db,
      deps.realtime,
      'BAY_STATE_CHANGED',
      { slotPaths: quarantinedBaySlots },
      { nowDbMs: nowDb, prng },
    );
  }

  return { signals: parsedSignals, persisted, transitions, headlines };
}

/**
 * Telemetry sighting power-on verification (`02` §3.3.5 row 6, T-PORTAL-11):
 * If an `ACTIVE` wave has a latest `INSTALLED_SCANNED` assignment on `slotPath` whose installed serial
 * (or its UUID) matches the telemetry sighting, verifies the assignment (`TELEMETRY_SIGHTING`),
 * sets slot `HEALTHY`, clears `claim_wave_id`, and evaluates wave `ACTIVE -> VERIFIED`.
 */
export async function verifyByTelemetrySighting(
  deps: FaultServiceDeps,
  params: {
    slotPath: string;
    observedSerial?: string | null;
    observedGpuUuid?: string | null;
    nowDbMs?: number;
  },
): Promise<{ verified: boolean; waveId?: string; waveVerified?: boolean }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());

  const rows = await db.query<{
    wave_id: string;
    wave_version: number;
    attempt: number;
    installed_serial_scanned: string | null;
    assignment_version: number;
    slot_version: number;
  }>(
    "SELECT w.wave_id, w.version AS wave_version, a.attempt, a.installed_serial_scanned, a.version AS assignment_version, s.version AS slot_version FROM swap_assignment a JOIN swap_wave w ON w.wave_id = a.wave_id JOIN topo_slot s ON s.slot_path = a.slot_path WHERE a.slot_path = ? AND w.status = 'ACTIVE' AND a.scan_state = 'INSTALLED_SCANNED' AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = a.wave_id AND b.slot_path = a.slot_path) LIMIT 1",
    [params.slotPath],
  );
  const row = rows[0];
  if (!row || !row.installed_serial_scanned) return { verified: false };

  let matched = false;
  if (params.observedSerial && params.observedSerial === row.installed_serial_scanned) {
    matched = true;
  } else if (params.observedGpuUuid) {
    const unit = await getSerialUnit(db, String(row.installed_serial_scanned));
    if (unit && unit.gpu_uuid && String(unit.gpu_uuid) === params.observedGpuUuid) {
      matched = true;
    }
  }
  if (!matched) return { verified: false };

  const updAssign = await db.execute(
    "UPDATE swap_assignment SET scan_state = 'VERIFIED', verified_at = ?, verify_evidence = 'TELEMETRY_SIGHTING', version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'INSTALLED_SCANNED' AND version = ?",
    [nowDb, row.wave_id, params.slotPath, row.attempt, row.assignment_version],
  );
  if (updAssign.affectedRows !== 1) return { verified: false };

  await casUpdateSlotState(db, {
    slotPath: params.slotPath,
    expectedVersion: Number(row.slot_version),
    nextSlotState: 'HEALTHY',
    installedSn: String(row.installed_serial_scanned),
    clearClaim: true,
    nowDbMs: nowDb,
  });

  const waveRes = await tryTransitionWaveToVerified(db, String(row.wave_id), {
    nowDbMs: nowDb,
    knownVersion: Number(row.wave_version),
  });

  await emitUiHint(
    db,
    deps.realtime,
    'ASSIGNMENT_SCANNED',
    { waveId: String(row.wave_id), slotPaths: [params.slotPath] },
    { nowDbMs: nowDb, prng: deps.prng },
  );
  if (waveRes.transitioned) {
    await emitUiHint(
      db,
      deps.realtime,
      'WAVE_VERIFIED',
      { waveId: String(row.wave_id) },
      { nowDbMs: nowDb, prng: deps.prng },
    );
  }
  return { verified: true, waveId: String(row.wave_id), waveVerified: waveRes.transitioned };
}

/**
 * Recomputes Beta-Binomial lot early-failure posteriors across all lots (`03` §4.2.3).
 * Preserves sticky `QUARANTINED` / `RELEASED_OVERRIDE` via `upsertLotHealth` & `computeLotPosterior`.
 */
export async function recomputeLotHealthAll(
  deps: FaultServiceDeps,
  options: { nowDbMs?: number; demoBatchId?: string | null } = {},
): Promise<{ recomputed: number; quarantinedLots: string[] }> {
  const { db } = deps;
  const nowDb = options.nowDbMs ?? (await db.nowDbMs());

  // Keyset-page serial_unit so Profile L (16,384+ GPUs) never truncates (M4)
  const units: Array<{ serial: string; sku_class: string; lot_id: string; state: string; first_install_at: number }> =
    [];
  let uCursor: string | null = null;
  for (;;) {
    const page: Array<{ serial: string; sku_class: string; lot_id: string; state: string; first_install_at: number }> =
      uCursor === null
        ? await db.queryLimited(
            'SELECT serial, sku_class, lot_id, state, first_install_at FROM serial_unit ORDER BY serial ASC LIMIT ?',
            [],
            5000,
          )
        : await db.queryLimited(
            'SELECT serial, sku_class, lot_id, state, first_install_at FROM serial_unit WHERE serial > ? ORDER BY serial ASC LIMIT ?',
            [uCursor],
            5000,
          );
    units.push(...page);
    if (page.length < 5000) break;
    uCursor = String(page[page.length - 1]!.serial);
  }

  // Keyset-page earliest CARD_HW fault per serial (`03` §4.2.3)
  const earliestFaultBySerial = new Map<string, number>();
  let fCursor: string | null = null;
  for (;;) {
    const page: Array<{ serial: string; min_obs: number }> =
      fCursor === null
        ? await db.queryLimited(
            "SELECT serial, MIN(observed_at) AS min_obs FROM fault_event WHERE fault_axis = 'CARD_HW' AND serial IS NOT NULL GROUP BY serial ORDER BY serial ASC LIMIT ?",
            [],
            5000,
          )
        : await db.queryLimited(
            "SELECT serial, MIN(observed_at) AS min_obs FROM fault_event WHERE fault_axis = 'CARD_HW' AND serial IS NOT NULL AND serial > ? GROUP BY serial ORDER BY serial ASC LIMIT ?",
            [fCursor],
            5000,
          );
    for (const f of page) {
      earliestFaultBySerial.set(String(f.serial), Number(f.min_obs));
    }
    if (page.length < 5000) break;
    fCursor = String(page[page.length - 1]!.serial);
  }

  const existingLots = await listLotHealths(db, undefined, 2000);

  // Also include serials that entered RMA (non-CLOSED_NTF) for CARD_HW even if later moved to BURN_IN
  const cardHwRmaSerials = new Set<string>();
  let rmaCursor: string | null = null;
  for (;;) {
    const page: Array<{ serial: string }> =
      rmaCursor === null
        ? await db.queryLimited(
            "SELECT DISTINCT serial FROM rma_case WHERE fault_axis = 'CARD_HW' AND state <> 'CLOSED_NTF' ORDER BY serial ASC LIMIT ?",
            [],
            5000,
          )
        : await db.queryLimited(
            "SELECT DISTINCT serial FROM rma_case WHERE fault_axis = 'CARD_HW' AND state <> 'CLOSED_NTF' AND serial > ? ORDER BY serial ASC LIMIT ?",
            [rmaCursor],
            5000,
          );
    for (const r of page) cardHwRmaSerials.add(String(r.serial));
    if (page.length < 5000) break;
    rmaCursor = String(page[page.length - 1]!.serial);
  }

  const prevStatusMap = new Map<string, typeof existingLots[number]['status']>();
  for (const l of existingLots) {
    prevStatusMap.set(`${l.sku_class}|${l.lot_id}`, l.status);
  }

  const byLot = new Map<string, { skuClass: string; lotId: string; obs: LotUnitObservation[] }>();
  for (const u of units) {
    const key = `${u.sku_class}|${u.lot_id}`;
    let bucket = byLot.get(key);
    if (!bucket) {
      bucket = { skuClass: String(u.sku_class), lotId: String(u.lot_id), obs: [] };
      byLot.set(key, bucket);
    }
    // `03` §4.2.3: Early failure = unit entered QUARANTINED (or RMA_SHIPPED / RETIRED_ARCHIVE / non-NTF CARD_HW RMA) due to CARD_HW.
    // Healthy INSTALLED cards with a benign single XID:63 (RESET_REQUIRED) are strictly excluded! (B10.2)
    const sn = String(u.serial);
    const enteredQuarantine =
      u.state === 'QUARANTINED' ||
      u.state === 'RMA_SHIPPED' ||
      u.state === 'RETIRED_ARCHIVE' ||
      cardHwRmaSerials.has(sn);
    bucket.obs.push({
      serial: sn,
      firstInstallAtMs: Number(u.first_install_at),
      cardHwQuarantineObservedAtMs: enteredQuarantine ? (earliestFaultBySerial.get(sn) ?? null) : null,
    });
  }

  let recomputed = 0;
  const quarantinedLots: string[] = [];
  let anyChanged = false;

  for (const key of [...byLot.keys()].sort(compareAscii)) {
    const b = byLot.get(key)!;
    const prevStatus = prevStatusMap.get(key);
    const counts = countLotObservations(b.obs, nowDb);
    const post = computeLotPosterior({
      skuClass: b.skuClass,
      lotId: b.lotId,
      nEff: counts.nEff,
      kFail: counts.kFail,
      previousStatus: prevStatus,
    });

    await upsertLotHealth(db, {
      sku_class: b.skuClass,
      lot_id: b.lotId,
      n_eff: post.nEff,
      k_fail: post.kFail,
      p_mean_ppm: post.pMeanPpm,
      p_lo_ppm: post.pLoPpm,
      p_hi_ppm: post.pHiPpm,
      status: post.status,
      computed_at: nowDb,
      override_by: null,
      override_reason: null,
      demo_batch_id: options.demoBatchId ?? null,
    });

    recomputed++;
    if (post.status === 'QUARANTINED') quarantinedLots.push(b.lotId);
    if (prevStatus !== post.status) anyChanged = true;
  }

  if (anyChanged) {
    await emitUiHint(db, deps.realtime, 'LOT_STATUS_CHANGED', {}, { nowDbMs: nowDb, prng: deps.prng });
  }
  return { recomputed, quarantinedLots };
}

/**
 * Human-only bay lifecycle transition (`02` §3.3.2, INV-06).
 */
export async function transitionBayHuman(
  deps: FaultServiceDeps,
  params: {
    slotPath: string;
    to: BayState;
    actorAaid: string;
    hasEditIssues: boolean;
    hasAdminister: boolean;
    checklist?: { riserChecked: boolean; powerChecked: boolean; coolingChecked: boolean };
    reason: string;
    nowDbMs?: number;
  },
): Promise<{ from: BayState; to: BayState }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  const slot = await getSlotByPath(db, params.slotPath);
  if (!slot) throw new HotswapError('E_NOT_FOUND', `Slot ${params.slotPath} not found`);

  const from = slot.bay_state;
  const event =
    from === 'QUARANTINED' && params.to === 'INSPECTION'
      ? 'START_INSPECTION'
      : from === 'INSPECTION' && params.to === 'OK'
        ? 'INSPECTOR_CLEAR'
        : from === 'QUARANTINED' && params.to === 'OK'
          ? 'ADMIN_OVERRIDE_CLEAR'
          : null;

  if (!event) {
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Illegal human bay transition ${from} -> ${params.to}`);
  }

  const outcome = transitionBayState(from, event, {
    actorKind: 'HUMAN',
    hasEditIssues: params.hasEditIssues,
    hasAdminister: params.hasAdminister,
    checklist: params.checklist,
    reason: params.reason,
  });

  const updated = await casUpdateBayState(db, {
    slotPath: slot.slot_path,
    expectedVersion: Number(slot.version),
    expectedBayState: from,
    nextBayState: outcome.to,
    bayClearedAt: outcome.to === 'OK' ? nowDb : undefined,
    bayReason: outcome.to === 'OK' ? null : params.reason.slice(0, 255),
    nowDbMs: nowDb,
  });
  if (!updated) throw new HotswapError('E_CONFLICT_CAS', `Concurrent bay update on ${slot.slot_path}`);

  await insertAuditLog(db, {
    auditId: generateUlid({ nowMs: () => nowDb }, prng),
    actorAaid: params.actorAaid,
    action: `BAY_${event}`,
    subject: slot.slot_path,
    detailsJson: JSON.stringify({ from, to: outcome.to, reason: params.reason, checklist: params.checklist ?? null }),
  });

  if (outcome.raisesOverrideFinding) {
    await openIntegrityFinding(db, {
      findingId: generateUlid({ nowMs: () => nowDb }, prng),
      kind: 'OVERRIDE_USED',
      severity: 'MEDIUM',
      subjectRef: slot.slot_path,
      detailsJson: JSON.stringify({ actorAaid: params.actorAaid, reason: params.reason }),
    });
  }

  await emitUiHint(db, deps.realtime, 'BAY_STATE_CHANGED', { slotPaths: [slot.slot_path] }, { nowDbMs: nowDb, prng });
  return { from, to: outcome.to };
}

/**
 * Admin-only sticky lot quarantine override (`02` §3.3.8, INV-06).
 */
export async function overrideLotQuarantine(
  deps: FaultServiceDeps,
  params: {
    skuClass: string;
    lotId: string;
    actorAaid: string;
    hasAdminister: boolean;
    reason: string;
    nowDbMs?: number;
  },
): Promise<{ status: 'RELEASED_OVERRIDE' }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  const existing = await getLotHealth(db, params.skuClass, params.lotId);
  if (!existing) {
    throw new HotswapError('E_NOT_FOUND', `Lot ${params.skuClass}/${params.lotId} not found`);
  }

  const next = transitionLotStatus(existing.status, 'RELEASED_OVERRIDE', {
    actorKind: 'HUMAN',
    hasAdminister: params.hasAdminister,
    reason: params.reason,
  });

  await upsertLotHealth(db, {
    ...existing,
    status: next,
    computed_at: nowDb,
    override_by: params.actorAaid,
    override_reason: params.reason.slice(0, 255),
  });

  await insertAuditLog(db, {
    auditId: generateUlid({ nowMs: () => nowDb }, prng),
    actorAaid: params.actorAaid,
    action: 'LOT_RELEASED_OVERRIDE',
    subject: `${params.skuClass}|${params.lotId}`,
    detailsJson: JSON.stringify({ reason: params.reason }),
  });

  await openIntegrityFinding(db, {
    findingId: generateUlid({ nowMs: () => nowDb }, prng),
    kind: 'OVERRIDE_USED',
    severity: 'MEDIUM',
    subjectRef: `lot:${params.skuClass}:${params.lotId}`,
    detailsJson: JSON.stringify({ actorAaid: params.actorAaid, reason: params.reason }),
  });

  await emitUiHint(db, deps.realtime, 'LOT_STATUS_CHANGED', {}, { nowDbMs: nowDb, prng });
  return { status: 'RELEASED_OVERRIDE' };
}

export { classifyXidCode };
