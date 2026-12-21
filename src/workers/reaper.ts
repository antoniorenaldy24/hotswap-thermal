/**
 * Hourly Scheduled Reaper (`hourly-reaper`, `02` §3.4 P-REAPER, `04` §5.8 F-S0-04, `05` §6.11, `06` §7.6).
 *
 * Orchestrates:
 * 1. Core `runReaperSweep` (`src/db/reaper.ts`): stale STARTED move_intents, PENDING leg repair & lease-fenced
 *    orphan purge, UNSIGNED head signature backfill, stale COMMITTING revert, EXPIRED waves & 24h cert cleanup,
 *    orphan RESERVED release, dangling claims, >24h STALE_RESERVATION findings (no auto-release, D14),
 *    WARN expiry, and TTL pruning (`webhook_nonce`, `idempotency_record`, `ui_event.created_at`).
 * 2. Row 5: Unapplied `fault_event` (`applied_at = 0`, age > 60 s) -> idempotent `applyFaultPolicyToSlot`.
 * 3. Row 10: `INSTALLED_SCANNED` older than `swapPowerOnWindowMin` (default 30 min) -> `POWER_ON_PENDING` hint
 *    (**NEVER** auto-verifies, C3-P7).
 * 4. Row 11: Latest `FAILED_DOA` older than 60 s with no unexpired unconsumed `retry_plan` -> re-run DOA outbox steps 4–5.
 * 5. Row 15: `BURN_IN` serials with soak elapsed + `burn_in_result` PASS -> `RESTOCK` custody move.
 * 6. Pending `netbox_delta` retry (`06` §7.6) -> coalesced `PUBLISH_PROPERTIES`.
 * 7. F-S0-04 property mailbox ACK sweep (`pollPropertyMailboxAcks`).
 */
import { DEFAULT_BURN_IN_SOAK_HOURS } from '../core/burnIn';
import { parseLocationRef } from '../core/custody/shardRouter';
import { generateUlid, type PrngPort } from '../core/ulid';
import { applyFaultPolicyToSlot } from '../app/faults/faultService';
import { enqueueCoalescedFromMcp, type McpQueuePushLike } from '../app/jobs/enqueueFromMcp';
import { planRetryForSlot } from '../app/planning/wavePlanService';
import { emitUiHint } from '../app/shared/hintEmitter';
import { DbClient } from '../db/client';
import { executeCustodyMove } from '../db/move';
import { runReaperSweep, type ReaperSweepSummary } from '../db/reaper';
import { casTransitionRmaCase } from '../db/rmaRepo';
import { casUpdateBayState, getSlotByPath } from '../db/topoRepo';
import { insertSwapAssignment, tryTransitionWaveToVerified } from '../db/waveRepo';
import { createCryptoPrngPort } from '../platform/crypto';
import { createAsAppJiraPort, type AsAppJiraPort } from '../platform/jira/asAppPort';
import {
  createForgeKvsPort,
  createKvsSigner,
  getAppConfigV1,
  type KvsPort,
  type KvsSignerPort,
} from '../platform/kvs';
import {
  createForgeRealtimeTransport,
  RealtimePublisher,
  type RealtimePublisherPort,
} from '../platform/realtime';
import { pollPropertyMailboxAcks, type MailboxSyncResult } from './jobs/propertyMailbox';
import { ensureSchemaReady } from './migrate';

export interface ScheduledReaperDeps {
  db?: DbClient;
  jiraAsApp?: AsAppJiraPort;
  kvs?: KvsPort;
  signer?: KvsSignerPort;
  realtime?: RealtimePublisherPort;
  mcpQueue?: McpQueuePushLike;
  prng?: PrngPort;
  nowMs?: () => number;
  staleIntentAgeMs?: number;
  skipMailbox?: boolean;
}

export interface ScheduledReaperReport {
  ok: true;
  core: ReaperSweepSummary;
  faultsReapplied: number;
  powerOnPendingHints: number;
  doaOutboxRepaired: number;
  burnInRestocked: number;
  bridgeRetriesEnqueued: number;
  mailbox: MailboxSyncResult;
}

export async function runScheduledReaper(
  deps?: ScheduledReaperDeps,
): Promise<ScheduledReaperReport> {
  const nowMs = deps?.nowMs ?? (() => Date.now());
  const prng = deps?.prng ?? createCryptoPrngPort();
  const db = deps?.db ?? new DbClient({ clock: { nowMs }, deadlineMs: 600_000 });
  const kvs = deps?.kvs ?? createForgeKvsPort();
  const signer = deps?.signer ?? createKvsSigner(kvs);
  const realtime =
    deps?.realtime ?? new RealtimePublisher(createForgeRealtimeTransport(), nowMs);
  const jiraAsApp = deps?.jiraAsApp ?? createAsAppJiraPort();

  const nowDb = await db.nowDbMs();
  const reaperId = `reaper:${generateUlid({ nowMs: () => nowDb }, prng)}`;
  await ensureSchemaReady(db, kvs, reaperId);
  const cfg = await getAppConfigV1(kvs).catch(() => null);

  // 1. Core P-REAPER storage sweep
  const core = await runReaperSweep(db, {
    reaperId,
    signer,
    staleIntentAgeMs: deps?.staleIntentAgeMs,
    makeId: () => generateUlid({ nowMs: () => nowDb }, prng),
  });

  // 2. Row 5: Re-apply unapplied fault_events (`applied_at = 0`, age > 60 s)
  const unappliedFaults = await db.queryLimited<{
    dedupe_hash: string;
    slot_path: string;
    signal_code: string;
    serial: string | null;
    observed_at: number;
  }>(
    'SELECT dedupe_hash, slot_path, signal_code, serial, observed_at FROM fault_event WHERE applied_at = 0 AND observed_at <= ? ORDER BY observed_at ASC LIMIT ?',
    [nowDb - 60_000],
    100,
  );
  let faultsReapplied = 0;
  for (const f of unappliedFaults) {
    await applyFaultPolicyToSlot(
      {
        db,
        realtime,
        prng,
        xid63EscalateThreshold: cfg?.xid63EscalateThreshold,
      },
      {
        dedupeHash: String(f.dedupe_hash),
        slotPath: String(f.slot_path),
        signalCode: String(f.signal_code),
        serial: f.serial ? String(f.serial) : null,
        observedAtMs: Number(f.observed_at),
        nowDbMs: nowDb,
      },
    );
    faultsReapplied++;
  }

  // 3. Row 10: `INSTALLED_SCANNED` older than `swapPowerOnWindowMin` -> publish `POWER_ON_PENDING` hint (NEVER auto-verify!)
  const powerOnWindowMs = (cfg?.swapPowerOnWindowMin ?? 30) * 60_000;
  const pendingPowerOn = await db.queryLimited<{ wave_id: string; slot_path: string }>(
    "SELECT a.wave_id, a.slot_path FROM swap_assignment a JOIN swap_wave w ON w.wave_id = a.wave_id WHERE w.status = 'ACTIVE' AND a.scan_state = 'INSTALLED_SCANNED' AND a.installed_at > 0 AND a.installed_at <= ? AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = a.wave_id AND b.slot_path = a.slot_path) LIMIT ?",
    [nowDb - powerOnWindowMs],
    100,
  );
  let powerOnPendingHints = 0;
  const byWavePowerOn = new Map<string, string[]>();
  for (const r of pendingPowerOn) {
    const wid = String(r.wave_id);
    const list = byWavePowerOn.get(wid) ?? [];
    list.push(String(r.slot_path));
    byWavePowerOn.set(wid, list);
  }
  for (const [waveId, slotPaths] of byWavePowerOn) {
    await emitUiHint(db, realtime, 'POWER_ON_PENDING', { waveId, slotPaths }, { nowDbMs: nowDb, prng });
    powerOnPendingHints++;
  }

  // 4. Row 11: Latest `FAILED_DOA` older than 60 s with no unexpired unconsumed `retry_plan` -> re-run DOA outbox steps 4–5
  const orphanDoas = await db.queryLimited<{
    wave_id: string;
    slot_path: string;
    attempt: number;
    demo_batch_id: string | null;
  }>(
    "SELECT a.wave_id, a.slot_path, a.attempt, a.demo_batch_id FROM swap_assignment a JOIN swap_wave w ON w.wave_id = a.wave_id WHERE w.status = 'ACTIVE' AND a.scan_state = 'FAILED_DOA' AND a.installed_at <= ? AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = a.wave_id AND b.slot_path = a.slot_path) AND NOT EXISTS (SELECT 1 FROM retry_plan rp WHERE rp.wave_id = a.wave_id AND rp.slot_path = a.slot_path AND rp.for_attempt = a.attempt + 1 AND rp.consumed_at = 0 AND rp.expires_at > ?) LIMIT ?",
    [nowDb - 60_000, nowDb],
    50,
  );
  let doaOutboxRepaired = 0;
  for (const d of orphanDoas) {
    const wid = String(d.wave_id);
    const sp = String(d.slot_path);
    const doaCntRows = await db.query<{ cnt: number | string }>(
      "SELECT COUNT(*) AS cnt FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND scan_state = 'FAILED_DOA'",
      [wid, sp],
    );
    const doaCount = Number(doaCntRows[0]?.cnt ?? 0);
    if (doaCount >= 2) {
      const slot = await getSlotByPath(db, sp);
      if (slot && slot.bay_state === 'OK') {
        await casUpdateBayState(db, {
          slotPath: sp,
          expectedVersion: Number(slot.version),
          expectedBayState: 'OK',
          nextBayState: 'QUARANTINED',
          bayReason: 'REPEAT_DOA',
          nowDbMs: nowDb,
        });
      }
      await db.execute(
        'UPDATE topo_slot SET claim_wave_id = NULL, version = version + 1, updated_at = ? WHERE slot_path = ? AND claim_wave_id = ?',
        [nowDb, sp, wid],
      );
      await insertSwapAssignment(db, {
        wave_id: wid,
        slot_path: sp,
        attempt: Number(d.attempt) + 1,
        assign_kind: 'EXPEDITE_RMA',
        pulled_serial_expected: null,
        pulled_serial_scanned: null,
        assigned_serial: null,
        installed_serial_scanned: null,
        substitution_of: null,
        source_cage_id: null,
        eta_min: 0,
        edge_obj60: 0,
        edge_cash60: 0,
        plan_digest: null,
        scan_state: 'RELEASED',
        exception_code: 'BAY_QUARANTINED_REPEAT_DOA',
        scanned_by: reaperId,
        pull_intent_id: null,
        custody_intent_id: null,
        installed_at: 0,
        verified_at: 0,
        verify_evidence: null,
        version: 0,
        demo_batch_id: d.demo_batch_id,
      });
      await tryTransitionWaveToVerified(db, wid, { nowDbMs: nowDb });
      await emitUiHint(db, realtime, 'BAY_STATE_CHANGED', { slotPaths: [sp] }, { nowDbMs: nowDb, prng });
      doaOutboxRepaired++;
    } else {
      await planRetryForSlot(
        {
          db,
          realtime,
          prng,
          idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
        },
        {
          waveId: wid,
          slotPath: sp,
          reason: 'DOA_RETRY',
          nowDbMs: nowDb,
        },
      ).catch(() => undefined);
      doaOutboxRepaired++;
    }
  }

  // 5. Row 15: `BURN_IN` serials with soak elapsed, fresh in-soak PASS, and zero soak hardware faults -> RESTOCK + close RMA
  const soakHours = cfg?.burnInSoakHours ?? DEFAULT_BURN_IN_SOAK_HOURS;
  const soakCutoff = nowDb - soakHours * 3_600_000;
  const burnInCandidates = await db.queryLimited<{
    serial: string;
    location_ref: string;
    burn_in_started_at: number;
    version: number;
    demo_batch_id: string | null;
  }>(
    "SELECT serial, location_ref, burn_in_started_at, version, demo_batch_id FROM serial_unit WHERE state = 'BURN_IN' AND pending_intent IS NULL AND burn_in_started_at > 0 AND burn_in_started_at <= ? LIMIT ?",
    [soakCutoff],
    50,
  );
  let burnInRestocked = 0;
  for (const unit of burnInCandidates) {
    const startedAt = Number(unit.burn_in_started_at);
    const latestDiag = await db.query<{ verdict: string }>(
      'SELECT verdict FROM burn_in_result WHERE serial = ? AND started_at >= ? ORDER BY finished_at DESC LIMIT 1',
      [unit.serial, startedAt],
    );
    if (latestDiag[0]?.verdict !== 'PASS') continue;

    // Guard: reject auto-restock if ANY CARD_HW/SLOT_HW fault occurred during the burn-in soak window
    const soakFaults = await db.query<{ event_id: string }>(
      "SELECT event_id FROM fault_event WHERE serial = ? AND fault_axis IN ('CARD_HW', 'SLOT_HW') AND observed_at >= ? LIMIT 1",
      [unit.serial, startedAt],
    );
    if (soakFaults.length > 0) continue;

    let cageId: string | null = null;
    try {
      const loc = parseLocationRef(String(unit.location_ref));
      if (loc.kind === 'burnin') cageId = loc.cageId;
    } catch {
      cageId = null;
    }
    if (!cageId) continue;

    try {
      await executeCustodyMove(db, {
        intentId: generateUlid({ nowMs: () => nowDb }, prng),
        kind: 'RESTOCK',
        channel: 'REAPER',
        actorAaid: reaperId,
        items: [
          {
            serial: String(unit.serial),
            expectedVersion: Number(unit.version),
            fromState: 'BURN_IN',
            toState: 'SPARE_AVAIL',
            fromLoc: String(unit.location_ref),
            toLoc: `cage:${cageId}`,
            eventType: 'RESTOCK',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer,
        nowDbMs: nowDb,
        demoBatchId: unit.demo_batch_id,
      });

      // Close any linked RMA case waiting in `REPLACEMENT_RECEIVED` -> `CLOSED_RESTOCKED` (`02` §3.3.6, B8)
      const openRmas = await db.queryLimited<{ rma_id: string; version: number }>(
        "SELECT rma_id, version FROM rma_case WHERE replacement_serial = ? AND state = 'REPLACEMENT_RECEIVED' LIMIT ?",
        [unit.serial],
        10,
      );
      for (const rma of openRmas) {
        await casTransitionRmaCase(db, {
          rmaId: String(rma.rma_id),
          expectedVersion: Number(rma.version),
          expectedState: 'REPLACEMENT_RECEIVED',
          nextState: 'CLOSED_RESTOCKED',
          closedAt: nowDb,
        });
      }
      if (openRmas.length > 0) {
        await emitUiHint(
          db,
          realtime,
          'RMA_CHANGED',
          { serial: String(unit.serial) },
          { nowDbMs: nowDb, prng },
        );
      }

      burnInRestocked++;
    } catch {
      // Skip transient CAS/lease contention; next hourly pass retries cleanly
    }
  }

  // 6. Retry unpublished `PENDING` netbox_delta rows older than 60 s (`06` §7.6)
  const pendingIssues = await db.queryLimited<{ jira_issue_key: string }>(
    "SELECT DISTINCT jira_issue_key FROM netbox_delta WHERE ack_state = 'PENDING' AND jira_issue_key IS NOT NULL AND created_at <= ? LIMIT ?",
    [nowDb - 60_000],
    50,
  );
  let bridgeRetriesEnqueued = 0;
  for (const row of pendingIssues) {
    const issueKey = String(row.jira_issue_key);
    const enq = await enqueueCoalescedFromMcp(
      db,
      'PUBLISH_PROPERTIES',
      { issueKey },
      {
        coalesceKey: `bridge:${issueKey}`,
        createdBy: reaperId,
        delayInSeconds: 2,
        nowDbMs: nowDb,
        prng,
        queue: deps?.mcpQueue,
      },
    ).catch(() => ({ enqueued: false, jobId: '' }));
    if (enq.enqueued) bridgeRetriesEnqueued++;
  }

  // 7. F-S0-04 Property mailbox ACK fallback sweep (`04` §5.8)
  const mailbox: MailboxSyncResult = deps?.skipMailbox
    ? { issuesChecked: 0, processed: 0, rejected: 0, deltasUpdated: 0 }
    : await pollPropertyMailboxAcks({
        db,
        jiraAsApp,
        kvs,
        realtime,
        mcpQueue: deps?.mcpQueue,
        prng,
        nowMs,
      }).catch(() => ({ issuesChecked: 0, processed: 0, rejected: 0, deltasUpdated: 0 }));

  return {
    ok: true,
    core,
    faultsReapplied,
    powerOnPendingHints,
    doaOutboxRepaired,
    burnInRestocked,
    bridgeRetriesEnqueued,
    mailbox,
  };
}

/** Forge `hourly-reaper` entrypoint (`manifest.yml`: `workers/reaper.run`). */
export async function run(): Promise<ScheduledReaperReport> {
  return runScheduledReaper();
}
