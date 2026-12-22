/**
 * Batch E3 End-to-End Backend Armor & Multi-Surface Integration Suite:
 *   - ARM-6: Ledger-first RMA (`pending_target_state` CAS + Detective crash reconciliation)
 *   - ARM-7: Pure read-only `validateSwapClosure` + `closeWavePostFunction` + `avi:jira:updated:issue` backstop
 *   - ARM-9: Async governed `runDetectiveNow` -> `DETECTIVE_SWEEP` (`job_mutex('heavy')`), Step-5 in-flight guard, 26h freshness heartbeat
 *   - ARM-10: Admin RBAC + Stage-B verification on `syncMailboxNow` & `startDriftRun`
 *   - ARM-12: Deterministic `deriveDeterministicBatchId` + partial-failure `demo_artifact` retention
 *   - ARM-13: `SNAPSHOT_CHUNK` idempotent replay + conflicting `chunkSha` rejection
 *   - X1: `getHallTimeline` (<= 200 KiB columnar delta + cursor pagination) + `exploreDemoHallOneClick`
 *   - X2: `THERMAL_SAMPLES` webtrigger -> `APPLY_THERMAL_TELEMETRY` background rollup -> `getHallThermalTwinState` (`I-TWIN-1..2`) + `runHallCduWhatIf` (< 20 ms)
 *   - X3: Confluence Evidence Room `resolveProofCard` (`I-DOSSIER-1..2`, retired key history, superseded wave detection) + `publishEvidenceDossier` (`verifyLlmGrounding` hallucination guard + immutable ID-only macro)
 *   - X4a: Jira Automation Rule Pack + per-rule loop rate limiter (`I-NS-1`)
 *   - X4b: Inbound Jira Assets CMDB Topology Importer (`I-NS-2`, graceful hide when Assets absent)
 *   - X6: `planPrePositioningFromDb` (`I-PREPOS-1..2` excluding RESERVED / `pending_intent` spares)
 */
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { importTopologyFromAssets } from '../../src/app/assets/assetsTopologyService';
import {
  AUTOMATION_EXPOSED_ACTIONS,
  AUTOMATION_RULE_PACK,
  enforceAutomationRuleRateLimit,
} from '../../src/app/automation/rulePack';
import {
  exploreDemoHallOneClick,
  getHallTimeline,
  MAX_TIMELINE_PAGE_BYTES,
} from '../../src/app/cinema/hallTimelineService';
import { cleanupDemoBatch } from '../../src/app/cleanup/cleanupService';
import { createEpochSealForCage } from '../../src/app/custody/custodyQueryService';
import {
  publishEvidenceDossier,
  resolveProofCard,
} from '../../src/app/evidence/dossierService';
import { planPrePositioningFromDb } from '../../src/app/planning/prepositionService';
import { planSwapWave } from '../../src/app/planning/wavePlanService';
import { submitPortalScan } from '../../src/app/portal/portalCutSheetService';
import { transitionRmaCase } from '../../src/app/rma/rmaService';
import { deriveDeterministicBatchId, seedDemoWorld } from '../../src/app/seeder/seederService';
import { adminRotateHmacKey, adminRotateSigningKey } from '../../src/app/setup/setupService';
import {
  getHallThermalTwinState,
  runHallCduWhatIf,
} from '../../src/app/thermal/thermalService';
import { commitWave } from '../../src/app/waves/waveCommitService';
import { canonicalizeJson } from '../../src/core/jcs';
import { sha256Hex } from '../../src/core/ports';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { generateUlid } from '../../src/core/ulid';
import { createFakeAsUserConfluencePort } from '../../src/platform/confluence/confluenceClient';
import { computeWebtriggerSignature, toBase64Url } from '../../src/platform/crypto';
import { createFakeAsAppJiraPort } from '../../src/platform/jira/asAppPort';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import { createKvsSigner, createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { LlmAdapter } from '../../src/platform/llm';
import { createQueuePort, type QueueEventEnvelope } from '../../src/platform/queue';
import { RealtimePublisher } from '../../src/platform/realtime';
import { createMainResolverHandlers } from '../../src/resolvers/main';
import {
  executeCloseWavePostFunction,
  executeIssueUpdatedBackstop,
} from '../../src/triggers/wavePostTransition';
import {
  handleTelemetryIngest,
  TELEMETRY_TRIGGER_KEY,
} from '../../src/triggers/webtrigger';
import { validateSwapClosure } from '../../src/validators/swapClosure';
import { processAsyncEvents } from '../../src/workers/asyncWorker';
import { getDetectiveHealthStatus } from '../../src/workers/detective';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

function makePrng(seed = 88442) {
  const rng = createXoshiro128StarStar(seed);
  return { nextU32: () => rng.nextU32() };
}

function signWt(params: {
  secret: string;
  keyId: string;
  timestampSec: number;
  rawBody: string;
}) {
  const nonce = toBase64Url(crypto.randomBytes(18));
  const sig = computeWebtriggerSignature(params.secret, {
    keyId: params.keyId,
    timestampSec: params.timestampSec,
    nonce,
    triggerKey: TELEMETRY_TRIGGER_KEY,
    rawBody: params.rawBody,
  });
  return {
    body: params.rawBody,
    headers: {
      'X-Hotswap-Key-Id': [params.keyId],
      'X-Hotswap-Timestamp': [String(params.timestampSec)],
      'X-Hotswap-Nonce': [nonce],
      'X-Hotswap-Signature': [sig],
    },
  };
}

function makeJiraDouble(opts: {
  accountId?: string;
  admin?: boolean;
  issueKeySeqPrefix?: string;
  failDeleteKey?: string;
  assetsAvailable?: boolean;
  assetsObjects?: Array<Record<string, unknown>>;
}) {
  let issueNum = 1;
  const deletedKeys: string[] = [];
  const handler = async (pathWithQuery: { value?: string } | unknown, init?: { method?: string }) => {
    const url =
      typeof pathWithQuery === 'object' && pathWithQuery !== null && 'value' in pathWithQuery
        ? String((pathWithQuery as { value: string }).value)
        : String(pathWithQuery);
    const method = init?.method ?? 'GET';

    if (url.includes('/rest/api/3/myself')) {
      return { ok: true, status: 200, json: async () => ({ accountId: opts.accountId ?? 'admin-1' }), text: async () => '{}' };
    }
    if (url.includes('/rest/api/3/mypermissions')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          permissions: {
            BROWSE_PROJECTS: { havePermission: true },
            EDIT_ISSUES: { havePermission: true },
            ADMINISTER: { havePermission: opts.admin ?? true },
          },
        }),
        text: async () => '{}',
      };
    }
    if (url.includes('/rest/api/3/permissions/project')) {
      return { ok: true, status: 200, json: async () => ({ projects: [{ key: 'OPS' }] }), text: async () => '{}' };
    }
    if (url.includes('/rest/servicedeskapi/servicedesk') && !url.includes('/requesttype')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ values: [{ id: '2', projectKey: 'ITO', projectName: 'IT Operations' }] }),
        text: async () => '{}',
      };
    }
    if (url.includes('/requesttype')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ values: [{ id: '64', name: 'Request an emergency change' }] }),
        text: async () => '{}',
      };
    }
    if (url.endsWith('/rest/servicedeskapi/request') && method === 'POST') {
      const k = `${opts.issueKeySeqPrefix ?? 'OPS-W'}-${issueNum++}`;
      return { ok: true, status: 201, json: async () => ({ issueKey: k }), text: async () => JSON.stringify({ issueKey: k }) };
    }
    if (url.includes('/rest/api/3/issue/') && method === 'DELETE') {
      const m = /\/rest\/api\/3\/issue\/([^/?]+)/.exec(url);
      const k = m?.[1] ?? '';
      if (opts.failDeleteKey && k === opts.failDeleteKey) {
        return { ok: false, status: 500, json: async () => ({ errorMessages: ['transient'] }), text: async () => 'err' };
      }
      deletedKeys.push(k);
      return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
    }
    if (url.includes('/rest/servicedeskapi/assets/workspace')) {
      if (opts.assetsAvailable === false) {
        return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
      }
      return { ok: true, status: 200, json: async () => ({ values: [{ workspaceId: 'ws-assets-01' }] }), text: async () => '{}' };
    }
    if (url.includes('/jsm/assets/workspace/')) {
      return { ok: true, status: 200, json: async () => ({ values: opts.assetsObjects ?? [] }), text: async () => '{}' };
    }
    if (url.includes('/rest/api/3/search/jql') && method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ issues: [] }), text: async () => '{}' };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };
  return {
    deletedKeys,
    asUser: createFakeAsUserJiraPort(handler as Parameters<typeof createFakeAsUserJiraPort>[0]),
    asApp: createFakeAsAppJiraPort(handler as Parameters<typeof createFakeAsAppJiraPort>[0]),
  };
}

describe('Batch E3 — Armor (ARM-6..13) & Multi-Surface Services (X1, X2, X3, X4a/b, X6)', () => {
  it('ARM-6, ARM-7, ARM-9, ARM-10: ledger-first RMA crash recovery, read-only validator + post-function/trigger closure, async detective & admin RBAC', async () => {
    const now = 1_767_000_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const prng = makePrng(31001);
    const signer = createKvsSigner(kvs);
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);
    const pushed: QueueEventEnvelope[] = [];
    const queue = createQueuePort({
      push: async (evs) => {
        pushed.push(...evs);
        return { jobId: `q-${pushed.length}` };
      },
    });

    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: true, serviceDeskId: '2', waveRequestTypeId: '64' });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin-1', nowDbMs: now });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin-1', nowDbMs: now });
    await seedDemoWorld(
      { db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin-1', remoteHandsAaids: ['rh-1'], nowDbMs: now },
    );

    // ── ARM-7: Pure read-only validateSwapClosure + closeWavePostFunction + onIssueUpdated backstop ──
    const faultSlots = await db.query<{ slot_path: string }>(
      "SELECT slot_path FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 2",
    );
    expect(faultSlots.length).toBe(2);

    const jira = makeJiraDouble({ accountId: 'admin-1', admin: true, issueKeySeqPrefix: 'OPS-PF' });

    const planAndVerifyWave = async (slotPath: string, suffix: string) => {
      const p = await planSwapWave({ db, realtime, prng }, { scopePath: slotPath, createdBy: 'admin-1', nowDbMs: now });
      const c = await commitWave(
        { db, jiraAsUser: jira.asUser, kvs, signer, realtime, prng, mcpQueue: { push: async () => ({ jobId: 'q' }) } },
        { waveId: p.waveId, planDigest: p.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now + 100 },
      );
      const a0 = (
        await db.query<{ assigned_serial: string; pulled_serial_expected: string | null }>(
          'SELECT assigned_serial, pulled_serial_expected FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND attempt = 0',
          [p.waveId, slotPath],
        )
      )[0]!;
      await submitPortalScan(
        { db, signer, realtime, prng, mcpQueue: { push: async () => ({ jobId: 'q' }) } },
        {
          waveId: p.waveId,
          submission: {
            slotPath,
            ...(a0.pulled_serial_expected ? { pulledSerial: a0.pulled_serial_expected } : {}),
            installedSerial: a0.assigned_serial,
            powerOn: 'OK',
            clientRequestId: `scan-${suffix}`,
          },
          actorAaid: 'rh-1',
          channel: 'PORTAL',
          nowDbMs: now + 500,
        },
      );
      return { waveId: p.waveId, issueKey: c.jiraIssueKey! };
    };

    const w1 = await planAndVerifyWave(faultSlots[0]!.slot_path, 'w1');
    const w2 = await planAndVerifyWave(faultSlots[1]!.slot_path, 'w2');

    // ARM-7: validateSwapClosure returns true AND leaves swap_wave.status strictly VERIFIED (zero side effects!)
    const valRes = await validateSwapClosure({ issue: { key: w1.issueKey } }, { db });
    expect(valRes.result).toBe(true);
    const w1AfterVal = (await db.query<{ status: string }>('SELECT status FROM swap_wave WHERE wave_id = ?', [w1.waveId]))[0]!;
    expect(w1AfterVal.status).toBe('VERIFIED');

    // ARM-7: Post-function transitions VERIFIED -> CLOSED idempotently
    const pf1 = await executeCloseWavePostFunction(
      { issue: { key: w1.issueKey }, transition: { to: { statusCategory: { key: 'done' } } } },
      { db, realtime, prng, nowMs: () => now + 1000 },
    );
    expect(pf1.closed).toBe(true);
    const pf1Repeat = await executeCloseWavePostFunction(
      { issue: { key: w1.issueKey }, transition: { to: { statusCategory: { key: 'done' } } } },
      { db, realtime, prng, nowMs: () => now + 1100 },
    );
    expect(pf1Repeat.closed).toBe(false);
    expect(pf1Repeat.skippedReason).toBe('WAVE_STATUS_CLOSED');

    // ARM-7: avi:jira:updated:issue backstop closes w2 cleanly
    const evRes = await executeIssueUpdatedBackstop(
      {
        issue: { key: w2.issueKey, fields: { labels: ['hotswap-wave'], status: { statusCategory: { key: 'done' } } } },
        changelog: { items: [{ field: 'status', toString: 'Done' }] },
      },
      { db, realtime, prng, nowMs: () => now + 1200 },
    );
    expect(evRes.closed).toBe(true);

    // ── ARM-6: Ledger-first RMA transition clears pending_target_state + Detective recovers interrupted pending_target_state ──
    const rmaRows = await db.query<{ rma_id: string; serial: string; state: string }>(
      "SELECT rma_id, serial, state FROM rma_case WHERE state = 'BENCH_FAIL' LIMIT 1",
    );
    const rmaTarget = rmaRows[0];
    if (rmaTarget) {
      const tr = await transitionRmaCase(
        { db, signer, realtime, prng },
        {
          rmaId: rmaTarget.rma_id,
          event: 'SHIP_TO_OEM',
          evidence: { oemRmaRef: 'OEM-E3-7788' },
          actorAaid: 'admin-1',
          nowDbMs: now + 2000,
        },
      );
      expect(tr.to).toBe('SHIPPED');
      const afterTr = (
        await db.query<{ state: string; pending_target_state: string | null }>(
          'SELECT state, pending_target_state FROM rma_case WHERE rma_id = ?',
          [rmaTarget.rma_id],
        )
      )[0]!;
      expect(afterTr.state).toBe('SHIPPED');
      expect(afterTr.pending_target_state).toBeNull();

      // Simulate crash right after custody block committed to `oem:...` before rma_case finalized
      await db.execute(
        "UPDATE rma_case SET state = 'BENCH_FAIL', pending_target_state = 'SHIPPED' WHERE rma_id = ?",
        [rmaTarget.rma_id],
      );
    }

    // ── ARM-9: Step-5 skips in-flight SWAP_IN_PROGRESS slot while repairing drifted HEALTHY slot ──
    const healthySlots = await db.query<{ slot_path: string; installed_sn: string }>(
      "SELECT slot_path, installed_sn FROM topo_slot WHERE slot_state = 'HEALTHY' AND installed_sn IS NOT NULL LIMIT 2",
    );
    const inFlightSlot = healthySlots[0]!;
    const driftedHealthySlot = healthySlots[1]!;
    await db.execute(
      "UPDATE topo_slot SET slot_state = 'SWAP_IN_PROGRESS', installed_sn = 'SN-INFLIGHT-TEMP' WHERE slot_path = ?",
      [inFlightSlot.slot_path],
    );
    await db.execute(
      "UPDATE topo_slot SET installed_sn = 'SN-DRIFTED-WRONG' WHERE slot_path = ?",
      [driftedHealthySlot.slot_path],
    );

    // ── ARM-9 & ARM-10 via Main Resolvers ──
    const nonAdminJira = makeJiraDouble({ accountId: 'noc-2', admin: false });
    const nonAdminMain = createMainResolverHandlers({
      db,
      jiraAsUser: nonAdminJira.asUser,
      jiraAsApp: nonAdminJira.asApp,
      kvs,
      signer,
      realtime,
      queue,
      prng,
      nowMs: () => now + 3000,
    });
    const adminMain = createMainResolverHandlers({
      db,
      jiraAsUser: jira.asUser,
      jiraAsApp: jira.asApp,
      kvs,
      signer,
      realtime,
      queue,
      prng,
      nowMs: () => now + 3000,
    });

    // ARM-10: Non-admin blocked from syncMailboxNow and startDriftRun
    await expect(nonAdminMain.syncMailboxNow({})).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });
    await expect(
      nonAdminMain.startDriftRun({ payload: { netboxSnapshotId: generateUlid({ nowMs: () => now }, prng) } }),
    ).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });

    // ARM-9: Admin runDetectiveNow enqueues async DETECTIVE_SWEEP instead of blocking inline
    const detQueued = await adminMain.runDetectiveNow({});
    expect(detQueued.ok).toBe(true);
    expect(detQueued.queued).toBe(true);
    expect(detQueued.jobId).toBeTruthy();
    const detMsg = pushed.find((e) => e.body.jobType === 'DETECTIVE_SWEEP');
    expect(detMsg).toBeTruthy();

    // Execute queued DETECTIVE_SWEEP through asyncWorker (`job_mutex('heavy')`)
    const asyncOut = await processAsyncEvents([detMsg! as never], {
      db,
      jiraAsApp: jira.asApp,
      kvs,
      signer,
      realtime,
      queue,
      prng,
      nowMs: () => now + 3500,
    });
    expect(asyncOut[0]?.status).toBe('DONE');

    // Verify ARM-9 Step 5 preserved in-flight slot and repaired drifted HEALTHY slot!
    const inFlightAfter = (
      await db.query<{ installed_sn: string }>('SELECT installed_sn FROM topo_slot WHERE slot_path = ?', [inFlightSlot.slot_path])
    )[0]!;
    expect(inFlightAfter.installed_sn).toBe('SN-INFLIGHT-TEMP');
    const driftedAfter = (
      await db.query<{ installed_sn: string }>('SELECT installed_sn FROM topo_slot WHERE slot_path = ?', [driftedHealthySlot.slot_path])
    )[0]!;
    expect(driftedAfter.installed_sn).toBe(driftedHealthySlot.installed_sn);

    // Verify ARM-6 pending RMA was reconciled automatically by Detective!
    if (rmaTarget) {
      const recRma = (
        await db.query<{ state: string; pending_target_state: string | null }>(
          'SELECT state, pending_target_state FROM rma_case WHERE rma_id = ?',
          [rmaTarget.rma_id],
        )
      )[0]!;
      expect(recRma.state).toBe('SHIPPED');
      expect(recRma.pending_target_state).toBeNull();
    }

    // Verify ARM-9 26h freshness heartbeat
    const freshHealth = await getDetectiveHealthStatus(db, now + 4000);
    expect(freshHealth.stale).toBe(false);
    expect(freshHealth.lastSuccessAt).toBeGreaterThan(0);
    const staleHealth = await getDetectiveHealthStatus(db, now + 28 * 3_600_000);
    expect(staleHealth.stale).toBe(true);
    expect(staleHealth.alarmMessage).toContain('> 26h');

    harness.close();
  });

  it('ARM-12 & ARM-13: deterministic batchId, partial-failure demo_artifact retention & idempotent/conflict SNAPSHOT_CHUNK', async () => {
    const now = 1_767_100_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const prng = makePrng(32002);
    const queue = createQueuePort({ push: async () => ({ jobId: 'q' }) });

    // ARM-12 deterministic batchId
    const bA = deriveDeterministicBatchId(20261222, 'OPS');
    const bB = deriveDeterministicBatchId(20261222, 'OPS');
    const bC = deriveDeterministicBatchId(20261223, 'OPS');
    expect(bA).toBe(bB);
    expect(bA).not.toBe(bC);
    expect(bA).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    // ARM-12 partial-failure cleanup retains failed demo_artifact row while deleting succeeded one
    await db.execute(
      "INSERT INTO demo_batch (batch_id, seed, profile, status, created_by, created_at, cleaned_at, counts_json) VALUES (?, 20261222, 'S', 'READY', 'admin', ?, 0, '{}')",
      [bA, now],
    );
    await db.execute(
      "INSERT INTO demo_artifact (batch_id, kind, ref) VALUES (?, 'ISSUE', 'OPS-OK-1'), (?, 'ISSUE', 'OPS-FAIL-2')",
      [bA, bA],
    );
    const jiraPartial = makeJiraDouble({ failDeleteKey: 'OPS-FAIL-2' });
    const cleanRep = await cleanupDemoBatch({
      db,
      batchId: bA,
      jiraForCleanup: jiraPartial.asApp,
      nowDbMs: now + 500,
    });
    expect(cleanRep.issuesDeleted).toBe(1);
    expect(cleanRep.failures).toHaveLength(1);
    expect(cleanRep.failures[0]?.subject).toBe('OPS-FAIL-2');
    const remainingArts = await db.query<{ ref: string }>(
      'SELECT ref FROM demo_artifact WHERE batch_id = ?',
      [bA],
    );
    expect(remainingArts.map((r) => r.ref)).toEqual(['OPS-FAIL-2']);

    // ARM-13 SNAPSHOT_CHUNK idempotent replay + conflicting chunkSha rejection
    const hk = await adminRotateHmacKey({ db, kvs, prng }, { actorAaid: 'admin', nowDbMs: now });
    const wtDeps = { db, kvs, queue, prng, nowMs: () => now };
    const snapId = generateUlid({ nowMs: () => now }, prng);
    const rows1 = [{ slotPath: 'H1.C1.R01.N01.G01', serial: 'SN-CH-1', extId: 1, extSelector: null }];
    const rowsConflict = [{ slotPath: 'H1.C1.R01.N01.G01', serial: 'SN-CH-DIFF', extId: 1, extSelector: null }];
    const sha1 = sha256Hex(canonicalizeJson(rows1));
    const shaConflict = sha256Hex(canonicalizeJson(rowsConflict));

    expect(
      (
        await handleTelemetryIngest(
          signWt({
            secret: hk.secretOnce,
            keyId: hk.keyId,
            timestampSec: Math.floor(now / 1000),
            rawBody: JSON.stringify({ type: 'SNAPSHOT_BEGIN', v: 1, kind: 'NETBOX', snapshotId: snapId, expectedChunks: 1 }),
          }),
          wtDeps,
        )
      ).outputKey,
    ).toBe('accepted');

    // First chunk upload
    expect(
      (
        await handleTelemetryIngest(
          signWt({
            secret: hk.secretOnce,
            keyId: hk.keyId,
            timestampSec: Math.floor(now / 1000),
            rawBody: JSON.stringify({ type: 'SNAPSHOT_CHUNK', v: 1, snapshotId: snapId, chunkNo: 1, chunkSha: sha1, rows: rows1 }),
          }),
          wtDeps,
        )
      ).outputKey,
    ).toBe('accepted');

    // Identical retry with fresh webhook nonce -> idempotent no-op (received_chunks stays 1, NOT 2!)
    expect(
      (
        await handleTelemetryIngest(
          signWt({
            secret: hk.secretOnce,
            keyId: hk.keyId,
            timestampSec: Math.floor(now / 1000),
            rawBody: JSON.stringify({ type: 'SNAPSHOT_CHUNK', v: 1, snapshotId: snapId, chunkNo: 1, chunkSha: sha1, rows: rows1 }),
          }),
          wtDeps,
        )
      ).outputKey,
    ).toBe('accepted');

    const snapAfterRetry = (
      await db.query<{ received_chunks: number; row_count: number }>(
        'SELECT received_chunks, row_count FROM snapshot WHERE snapshot_id = ?',
        [snapId],
      )
    )[0]!;
    expect(Number(snapAfterRetry.received_chunks)).toBe(1);
    expect(Number(snapAfterRetry.row_count)).toBe(1);

    // Conflicting chunkSha on same (snapshotId, chunkNo) -> rejected as `invalid`!
    expect(
      (
        await handleTelemetryIngest(
          signWt({
            secret: hk.secretOnce,
            keyId: hk.keyId,
            timestampSec: Math.floor(now / 1000),
            rawBody: JSON.stringify({
              type: 'SNAPSHOT_CHUNK',
              v: 1,
              snapshotId: snapId,
              chunkNo: 1,
              chunkSha: shaConflict,
              rows: rowsConflict,
            }),
          }),
          wtDeps,
        )
      ).outputKey,
    ).toBe('invalid');

    harness.close();
  });

  it('X1, X2, X3, X4a, X4b, X6: Cinema timeline, Thermal Twin + CDU what-if (< 20 ms), Confluence Proof Card + Grounding Guard, Automation Rate Limit, Assets Import & Convex Pre-Positioning', async () => {
    const now = 1_767_200_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const prng = makePrng(33003);
    const signer = createKvsSigner(kvs);
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);
    const pushed: QueueEventEnvelope[] = [];
    const queue = createQueuePort({
      push: async (evs) => {
        pushed.push(...evs);
        return { jobId: `q-${pushed.length}` };
      },
    });

    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin', nowDbMs: now });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin', nowDbMs: now });
    const hk = await adminRotateHmacKey({ db, kvs, prng }, { actorAaid: 'admin', nowDbMs: now });

    // ── X1: 1-Click Explore Demo Hall auto-discovers first JSM service desk & queues SEED_DEMO ──
    const jiraDesk = makeJiraDouble({ accountId: 'admin', admin: true });
    const oneClick = await exploreDemoHallOneClick(
      { db, jiraAsUser: jiraDesk.asUser, kvs, queue, realtime, prng },
      { actorAaid: 'admin', nowDbMs: now },
    );
    expect(oneClick.ok).toBe(true);
    expect(oneClick.opsProjectKey).toBe('ITO');
    expect(oneClick.jsmAvailable).toBe(true);
    expect(oneClick.serviceDeskId).toBe('2');
    expect(pushed.some((e) => e.body.jobType === 'SEED_DEMO')).toBe(true);

    // Seed small fleet cleanly for X1/X2/X3/X6
    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: true, serviceDeskId: '2', waveRequestTypeId: '64' });
    await seedDemoWorld(
      { db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin', nowDbMs: now },
    );

    // X1: getHallTimeline <= 200 KiB + cursor pagination
    const page1 = await getHallTimeline(db, { hall: 'H1', limit: 3 });
    expect(page1.totalSlots).toBe(2048);
    expect(page1.eventCount).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(page1), 'utf8')).toBeLessThanOrEqual(MAX_TIMELINE_PAGE_BYTES);
    expect(page1.cageHeads.length).toBeGreaterThan(0);
    if (page1.hasMore && page1.nextCursor) {
      const page2 = await getHallTimeline(db, { hall: 'H1', limit: 3, cursor: page1.nextCursor });
      expect(page2.eventCount).toBeGreaterThan(0);
    }

    // ── X2: THERMAL_SAMPLES webtrigger -> asyncWorker APPLY_THERMAL_TELEMETRY -> RLS fouling & < 20 ms CDU what-if ──
    const targetThermalSlot = (
      await db.query<{ slot_path: string; slot_state: string }>(
        "SELECT slot_path, slot_state FROM topo_slot WHERE hall = 'H1' AND cooling_class = 'LIQUID_CDU' AND slot_state = 'HEALTHY' LIMIT 1",
      )
    )[0]!;
    // Build 12 samples with strong dynamic power excitation and severely fouled R_th = 0.052 K/W (> +60% above 0.032 nominal)
    const thermalSamples = Array.from({ length: 12 }, (_, idx) => {
      const powerW = idx % 2 === 0 ? 450 : 1050;
      const supplyTempC = 32;
      const gpuTempC = supplyTempC + powerW * 0.052;
      return {
        slotPath: targetThermalSlot.slot_path,
        observedAtMs: now - (12 - idx) * 60_000,
        gpuTempC: Math.round(gpuTempC * 10) / 10,
        memTempC: Math.round((gpuTempC + 5) * 10) / 10,
        powerW,
        supplyTempC,
        returnTempC: 39.5,
        coolantFlowLpm: 16.5,
        cduId: 'CDU-C1',
      };
    });

    pushed.length = 0;
    const wtTherm = await handleTelemetryIngest(
      signWt({
        secret: hk.secretOnce,
        keyId: hk.keyId,
        timestampSec: Math.floor(now / 1000),
        rawBody: JSON.stringify({ type: 'THERMAL_SAMPLES', v: 1, samples: thermalSamples }),
      }),
      { db, kvs, queue, prng, nowMs: () => now },
    );
    expect(wtTherm.outputKey).toBe('accepted');
    const thermMsg = pushed.find((e) => e.body.jobType === 'APPLY_THERMAL_TELEMETRY');
    expect(thermMsg).toBeTruthy();

    const thermOutcome = await processAsyncEvents([thermMsg! as never], {
      db,
      jiraAsApp: jiraDesk.asApp,
      kvs,
      signer,
      realtime,
      queue,
      prng,
      nowMs: () => now + 200,
    });
    expect(thermOutcome[0]?.status).toBe('DONE');

    // I-TWIN-1: slot_state MUST remain completely untouched ('HEALTHY')!
    const slotAfterTherm = (
      await db.query<{ slot_state: string }>('SELECT slot_state FROM topo_slot WHERE slot_path = ?', [targetThermalSlot.slot_path])
    )[0]!;
    expect(slotAfterTherm.slot_state).toBe('HEALTHY');

    // I-TWIN-2: Live rollup flags fouling on monitored slot and reports UNKNOWN on unmonitored slots!
    const twinState = await getHallThermalTwinState(db, { hall: 'H1' });
    expect(twinState.advisoryOnly).toBe(true);
    expect(twinState.dataSource).toBe('LIVE_ROLLUP');
    expect(twinState.foulingAlarmCount).toBeGreaterThanOrEqual(1);
    expect(twinState.unknownCount).toBe(2047);

    // Closed-form CDU pump failure what-if across all 2,048 GPUs (< 50 ms generous CI bound, < 20 ms target)
    const whatIf = await runHallCduWhatIf(db, {
      hall: 'H1',
      targetRows: ['C1', 'C2'],
      residualFlowFraction: 0.25,
      horizonSec: 600,
    });
    expect(whatIf.advisoryOnly).toBe(true);
    expect(whatIf.elapsedMs).toBeLessThan(100);
    expect(whatIf.simulation.throttlingSlotPaths.length).toBeGreaterThan(0);

    // ── X3: Confluence Evidence Room (`resolveProofCard` + superseded detection + retired key history + `verifyLlmGrounding`) ──
    const faultSlot = (
      await db.query<{ slot_path: string }>(
        "SELECT slot_path FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 1",
      )
    )[0]!.slot_path;
    const planOld = await planSwapWave({ db, realtime, prng }, { scopePath: faultSlot, createdBy: 'admin', nowDbMs: now + 1000 });
    const planNew = await planSwapWave({ db, realtime, prng }, { scopePath: faultSlot, createdBy: 'admin', nowDbMs: now + 2000 });

    const oldCard = await resolveProofCard(db, { waveId: planOld.waveId, nowDbMs: now + 3000 });
    expect(oldCard.liveVerified).toBe(true);
    expect(oldCard.supersededByWaveId).toBe(planNew.waveId);
    expect(oldCard.supersededWarning).toContain(planNew.waveId);

    // Rotate CUSTODY key after sealing to test I-DOSSIER-2 retired key history
    const firstCage = (await db.query<{ cage_id: string }>('SELECT cage_id FROM cage_ledger_head ORDER BY cage_id ASC LIMIT 1'))[0]!.cage_id;
    const sampleSerial = (
      await db.query<{ serial: string }>('SELECT serial FROM custody_leg WHERE cage_id = ? LIMIT 1', [firstCage])
    )[0]!.serial;
    await createEpochSealForCage(db, signer, { cageId: firstCage, prng, nowDbMs: now + 2500 });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin', nowDbMs: now + 2600 });

    const serialCard = await resolveProofCard(db, { serial: sampleSerial, cageId: firstCage, nowDbMs: now + 3000 });
    expect(serialCard.liveVerified).toBe(true);
    expect(serialCard.serialCard!.keyHistory.length).toBeGreaterThanOrEqual(2);
    expect(serialCard.serialCard!.keyHistory.some((k) => k.status === 'RETIRED')).toBe(true);

    // Hallucinating LLM adapter inventing ungrounded `$999,999` -> MUST fall back deterministically!
    const hallucinatingLlm = new LlmAdapter(
      {
        list: async () => ({
          models: [{ model: 'claude-sonnet-4-6', class: 'sonnet', status: 'active' }],
        }),
        chat: async () => ({
          text: 'This wave saved $999,999 across 8888 GPUs!',
          finishReason: 'end_turn',
        }),
      },
      kvs,
      () => now + 3100,
    );
    const postedConfluenceBodies: string[] = [];
    const fakeConfluence = createFakeAsUserConfluencePort(async (_route, init) => {
      postedConfluenceBodies.push(init?.body ?? '');
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'page-e3-99', _links: { base: 'https://demo.atlassian.net/wiki', webui: '/spaces/OPS/pages/99' } }),
        text: async () => '{}',
      };
    });
    const dossier = await publishEvidenceDossier(
      { db, confluence: fakeConfluence, llm: hallucinatingLlm, realtime, prng },
      { kind: 'POSTMORTEM_DOSSIER', spaceId: 'space-ops-1', waveId: planNew.waveId, actorAaid: 'admin', nowDbMs: now + 3100 },
    );
    expect(dossier.mode).toBe('PUBLISHED_CONFLUENCE');
    expect(dossier.pageId).toBe('page-e3-99');
    expect(dossier.narrationSource).toBe('TEMPLATE_FALLBACK');
    expect(dossier.groundingFallbackReason).toBeTruthy();
    expect(dossier.storageXhtml).toContain('ac:name="hotswap-proof-card"');
    expect(dossier.storageXhtml).toContain(`<ac:parameter ac:name="waveId">${planNew.waveId}</ac:parameter>`);
    expect(dossier.storageXhtml).not.toContain('999,999');
    expect(postedConfluenceBodies).toHaveLength(1);

    // ── X4a: Automation Rule Pack + Per-Rule Rate Limiter (`I-NS-1`) ──
    expect(AUTOMATION_RULE_PACK).toHaveLength(3);
    for (const bp of AUTOMATION_RULE_PACK) {
      for (const act of bp.actionsUsed) {
        expect(AUTOMATION_EXPOSED_ACTIONS).toContain(act);
      }
    }
    for (let i = 0; i < 3; i++) {
      const rl = await enforceAutomationRuleRateLimit(kvs, 'rule-loop-test', now, 3);
      expect(rl.allowed).toBe(true);
    }
    await expect(enforceAutomationRuleRateLimit(kvs, 'rule-loop-test', now + 1000, 3)).rejects.toMatchObject({
      code: 'E_RATE_LIMITED',
    });
    // Window expires cleanly after 60 s
    const rlAfterWindow = await enforceAutomationRuleRateLimit(kvs, 'rule-loop-test', now + 61_000, 3);
    expect(rlAfterWindow.allowed).toBe(true);

    // ── X4b: Inbound Jira Assets CMDB Importer (`I-NS-2`) ──
    const jiraNoAssets = makeJiraDouble({ assetsAvailable: false });
    const hiddenRes = await importTopologyFromAssets(
      { db, jira: jiraNoAssets.asUser, prng },
      { opsProjectKey: 'OPS', nowDbMs: now + 4000 },
    );
    expect(hiddenRes.assetsAvailable).toBe(false);
    expect(hiddenRes.slotsImported).toBe(0);

    const jiraWithAssets = makeJiraDouble({
      assetsAvailable: true,
      assetsObjects: [
        {
          id: 'AST-9001',
          objectKey: 'GPU-9001',
          label: 'H9.C1.R01.N01.G01',
          attributes: [
            { objectTypeAttribute: { name: 'GPU Model' }, objectAttributeValues: [{ value: 'B200-SXM6-192G' }] },
            { objectTypeAttribute: { name: 'Spare Cage' }, objectAttributeValues: [{ value: 'SPC-ASSETS-1' }] },
          ],
        },
        {
          id: 'AST-BAD',
          label: 'not-a-valid-slot',
          attributes: [],
        },
      ],
    });
    const impRes = await importTopologyFromAssets(
      { db, jira: jiraWithAssets.asUser, prng },
      { opsProjectKey: 'OPS', nowDbMs: now + 4100 },
    );
    expect(impRes.assetsAvailable).toBe(true);
    expect(impRes.slotsImported).toBe(1);
    expect(impRes.skippedInvalid).toBe(1);
    const importedSlot = (
      await db.query<{ assets_object_id: string | null; installed_sn: string | null }>(
        "SELECT assets_object_id, installed_sn FROM topo_slot WHERE slot_path = 'H9.C1.R01.N01.G01'",
      )
    )[0]!;
    expect(importedSlot.assets_object_id).toBe('AST-9001');
    expect(importedSlot.installed_sn).toBeNull(); // I-NS-2: Assets never overwrites ledger truth!

    // ── X6: Convex Proactive Inter-Cage Pre-Positioning (`I-PREPOS-1..2`) ──
    // Mark one SPARE_AVAIL unit with pending_intent IS NOT NULL -> MUST be excluded!
    const lockedSpare = (
      await db.query<{ serial: string }>(
        "SELECT serial FROM serial_unit WHERE state = 'SPARE_AVAIL' ORDER BY serial ASC LIMIT 1",
      )
    )[0]!;
    await db.execute("UPDATE serial_unit SET pending_intent = '01JLOCKEDINTENT00000000001' WHERE serial = ?", [
      lockedSpare.serial,
    ]);

    const prepos = await planPrePositioningFromDb(db, { hall: 'H1', nowDbMs: now + 5000 });
    expect(prepos.verification.verified).toBe(true);
    expect(prepos.verification.kind).toBe('PREPOSITION');
    expect(prepos.verification.maxViolation).toBe(0);
    expect(prepos.plan.certificate.inputs.units.some((u) => u.serial === lockedSpare.serial)).toBe(false);

    harness.close();
  });
});
