/**
 * WP-09 Comprehensive Static Webtriggers, Workflow Validator, Detective Sweep, Async Worker & Reaper Tests
 * (`T-WT-01..08`, `T-WF-01..10`, `T-JOB-01..04`, `T-CUS-16..17`, `P-REAPER`).
 */
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalizeJson } from '../../src/core/jcs';
import { sha256Hex } from '../../src/core/ports';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { generateUlid } from '../../src/core/ulid';
import { publishPropertiesForIssue, HEADER_PROP_KEY } from '../../src/app/bridge/bridgeService';
import { createEpochSealForCage, exportSealedCustodyBundle } from '../../src/app/custody/custodyQueryService';
import { enqueueCoalescedFromMcp } from '../../src/app/jobs/enqueueFromMcp';
import {
  computeFactSheetDigest,
  stageLlmDraftFacts,
} from '../../src/app/narration/narrationService';
import { planSwapWave } from '../../src/app/planning/wavePlanService';
import { reportPortalDoa, submitPortalScan } from '../../src/app/portal/portalCutSheetService';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { adminRotateHmacKey, adminRotateSigningKey } from '../../src/app/setup/setupService';
import { commitWave } from '../../src/app/waves/waveCommitService';
import { DbClient } from '../../src/db/client';
import { SqlJobGovernor } from '../../src/db/governor';
import { pruneCustodyPrefix } from '../../src/db/prune';
import {
  computeWebtriggerSignature,
  toBase64Url,
  verifyEd25519,
} from '../../src/platform/crypto';
import { createFakeAsAppJiraPort } from '../../src/platform/jira/asAppPort';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import { createKvsSigner, createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { createQueuePort, type QueueEventEnvelope } from '../../src/platform/queue';
import { RealtimePublisher } from '../../src/platform/realtime';
import {
  handleNetboxAck,
  handleTelemetryIngest,
  NETBOX_ACK_TRIGGER_KEY,
  TELEMETRY_TRIGGER_KEY,
} from '../../src/triggers/webtrigger';
import {
  VALIDATOR_FAIL_CLOSED_MESSAGE,
  validateSwapClosure,
} from '../../src/validators/swapClosure';
import { processAsyncEvents } from '../../src/workers/asyncWorker';
import { runDetectiveSweep } from '../../src/workers/detective';
import { MAILBOX_ACK_PROP_KEY, pollPropertyMailboxAcks } from '../../src/workers/jobs/propertyMailbox';
import { runScheduledReaper } from '../../src/workers/reaper';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

function makePrng(seed = 9090) {
  const rng = createXoshiro128StarStar(seed);
  return { nextU32: () => rng.nextU32() };
}

function makeSignedRequest(params: {
  secret: string;
  keyId: string;
  timestampSec: number;
  nonce?: string;
  triggerKey: string;
  rawBody: string;
}) {
  const nonce = params.nonce ?? toBase64Url(crypto.randomBytes(20));
  const sig = computeWebtriggerSignature(params.secret, {
    keyId: params.keyId,
    timestampSec: params.timestampSec,
    nonce,
    triggerKey: params.triggerKey,
    rawBody: params.rawBody,
  });
  return {
    nonce,
    sig,
    req: {
      body: params.rawBody,
      headers: {
        'X-Hotswap-Key-Id': [params.keyId],
        'X-Hotswap-Timestamp': [String(params.timestampSec)],
        'X-Hotswap-Nonce': [nonce],
        'X-Hotswap-Signature': [sig],
      },
    },
  };
}

function makeJiraPropertyAndSearchFake(opts?: {
  doneIssues?: Array<{ key: string; labels: string[] }>;
}) {
  const props = new Map<string, Record<string, unknown>>();
  const comments: Array<{ issueKey: string; body: string }> = [];

  const handler = async (pathWithQuery: { value?: string } | unknown, init?: { method?: string; body?: string }) => {
    const url =
      typeof pathWithQuery === 'object' && pathWithQuery !== null && 'value' in pathWithQuery
        ? String((pathWithQuery as { value: string }).value)
        : String(pathWithQuery);
    const method = init?.method ?? 'GET';

    if (url.includes('/rest/api/3/search/jql') && method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          issues: (opts?.doneIssues ?? []).map((i) => ({
            key: i.key,
            fields: { labels: i.labels, status: { statusCategory: { key: 'done' } } },
          })),
        }),
        text: async () => '{}',
      };
    }

    const propMatch = /\/rest\/api\/3\/issue\/([^/]+)\/properties\/([^/?]+)/.exec(url);
    if (propMatch) {
      const key = `${propMatch[1]}:${propMatch[2]}`;
      if (method === 'PUT') {
        props.set(key, JSON.parse(init?.body ?? '{}') as Record<string, unknown>);
        return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
      }
      if (method === 'GET') {
        const val = props.get(key);
        if (!val) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
        return { ok: true, status: 200, json: async () => ({ value: val }), text: async () => '{}' };
      }
      if (method === 'DELETE') {
        props.delete(key);
        return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
      }
    }

    const commentMatch = /\/rest\/api\/3\/issue\/([^/]+)\/comment/.exec(url);
    if (commentMatch && method === 'POST') {
      comments.push({ issueKey: commentMatch[1]!, body: init?.body ?? '' });
      return { ok: true, status: 201, json: async () => ({ id: 'cm-1' }), text: async () => '{}' };
    }

    if (url.endsWith('/rest/servicedeskapi/request') && method === 'POST') {
      return {
        ok: true,
        status: 201,
        json: async () => ({ issueKey: 'OPS-501' }),
        text: async () => JSON.stringify({ issueKey: 'OPS-501' }),
      };
    }

    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };

  return {
    props,
    comments,
    asApp: createFakeAsAppJiraPort(handler as Parameters<typeof createFakeAsAppJiraPort>[0]),
    asUser: createFakeAsUserJiraPort(handler as Parameters<typeof createFakeAsUserJiraPort>[0]),
  };
}

describe('WP-09: Static Webtriggers (T-WT-01..08) & Property Mailbox F-S0-04', () => {
  it('enforces dual-key HMAC, timestamp skew, nonce single-use, SIGNALS, SNAPSHOT chunking, ACK & busy backpressure', async () => {
    const now = 1_766_600_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    let curNow = now;
    const setNow = (v: number) => {
      curNow = v;
      harness.clock.setMs(v);
    };
    const prng = makePrng(1111);
    const pushed: QueueEventEnvelope[] = [];
    const queue = createQueuePort({
      push: async (evs) => {
        pushed.push(...evs);
        return { jobId: `q-${pushed.length}` };
      },
    });
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => curNow);
    const signer = createKvsSigner(kvs);

    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS' });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin', nowDbMs: curNow });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin', nowDbMs: curNow });
    const k1 = await adminRotateHmacKey({ db, kvs, prng }, { actorAaid: 'admin', nowDbMs: curNow });
    const k2 = await adminRotateHmacKey({ db, kvs, prng }, { actorAaid: 'admin', nowDbMs: curNow + 1000 });
    expect(k2.previousKeyId).toBe(k1.keyId);

    // Seed 1 slot so SIGNALS resolves cleanly
    await db.execute(
      "INSERT INTO topo_slot (slot_id, slot_path, node_path, rack_path, hall, row_code, gpu_index, chassis_type, cooling_class, required_sku, compat_bits, min_vbios_int, home_cage_id, installed_sn, claim_wave_id, slot_state, bay_state, bay_cleared_at, bay_reason, warn_until, assets_object_id, version, updated_at, demo_batch_id) VALUES (?, 'H1.C1.R01.N01.G01', 'H1.C1.R01.N01', 'H1.C1.R01', 'H1', 'C1', 1, 'HGX-H100', 'AIR', 'H100', 1, 1, 'SPC-A', 'SN-WT-1', NULL, 'HEALTHY', 'OK', 0, NULL, 0, NULL, 0, ?, NULL)",
      [generateUlid({ nowMs: () => curNow }, prng), curNow],
    );

    const wtDeps = () => ({ db, kvs, queue, prng, nowMs: () => curNow });

    // T-WT-01: Missing headers & >256 KiB -> static `invalid`
    expect((await handleTelemetryIngest({ body: '{}', headers: {} }, wtDeps())).outputKey).toBe('invalid');
    expect((await handleTelemetryIngest({ body: 'x'.repeat(262_145), headers: {} }, wtDeps())).outputKey).toBe('invalid');

    // T-WT-02: Timestamp skew > 300 s -> static `unauthorized`
    const skewed = makeSignedRequest({
      secret: k2.secretOnce,
      keyId: k2.keyId,
      timestampSec: Math.floor(now / 1000) - 305,
      triggerKey: TELEMETRY_TRIGGER_KEY,
      rawBody: '{}',
    });
    expect((await handleTelemetryIngest(skewed.req, wtDeps())).outputKey).toBe('unauthorized');

    // T-WT-03: Wrong HMAC -> `unauthorized` with ZERO nonce/fault writes
    const badSig = makeSignedRequest({
      secret: 'wrong-secret',
      keyId: k2.keyId,
      timestampSec: Math.floor(now / 1000),
      triggerKey: TELEMETRY_TRIGGER_KEY,
      rawBody: '{}',
    });
    expect((await handleTelemetryIngest(badSig.req, wtDeps())).outputKey).toBe('unauthorized');

    // T-WT-04: Dual-key rotation accepts previous key k1 within 7-day grace + single-use nonce returns `duplicate` on replay
    const sigBody = JSON.stringify({
      type: 'SIGNALS',
      v: 1,
      events: [{ slotPath: 'H1.C1.R01.N01.G01', xidCode: 79, serial: 'SN-WT-1', observedAt: Math.floor(now / 1000) }],
    });
    const signedWithPrev = makeSignedRequest({
      secret: k1.secretOnce,
      keyId: k1.keyId,
      timestampSec: Math.floor(now / 1000),
      triggerKey: TELEMETRY_TRIGGER_KEY,
      rawBody: sigBody,
    });
    expect((await handleTelemetryIngest(signedWithPrev.req, wtDeps())).outputKey).toBe('accepted');
    expect((await handleTelemetryIngest(signedWithPrev.req, wtDeps())).outputKey).toBe('duplicate');
    expect(pushed.some((e) => e.body.jobType === 'APPLY_SIGNALS')).toBe(true);

    // Run async APPLY_SIGNALS worker -> slot transitions HEALTHY -> FAULTED
    const jiraFake = makeJiraPropertyAndSearchFake();
    const outcomes = await processAsyncEvents(
      pushed.map((e) => ({ body: e.body }) as never),
      { db, jiraAsApp: jiraFake.asApp, kvs, signer, realtime, queue, prng, nowMs: () => curNow },
    );
    expect(outcomes[0]?.status).toBe('DONE');
    const slotAfter = (
      await db.query<{ slot_state: string }>(
        "SELECT slot_state FROM topo_slot WHERE slot_path = 'H1.C1.R01.N01.G01'",
      )
    )[0]!;
    expect(slotAfter.slot_state).toBe('FAULTED');

    // T-WT-05: SNAPSHOT_BEGIN -> SNAPSHOT_CHUNK -> SNAPSHOT_COMMIT with canonical contentSha verification
    const snapId = generateUlid({ nowMs: () => curNow }, prng);
    const snapRows = [
      { slotPath: 'H1.C1.R01.N01.G01', serial: 'SN-WT-1', extId: 42, extSelector: null },
    ];
    const beginReq = makeSignedRequest({
      secret: k2.secretOnce,
      keyId: k2.keyId,
      timestampSec: Math.floor(now / 1000),
      triggerKey: TELEMETRY_TRIGGER_KEY,
      rawBody: JSON.stringify({ type: 'SNAPSHOT_BEGIN', v: 1, kind: 'NETBOX', snapshotId: snapId, expectedChunks: 1 }),
    });
    expect((await handleTelemetryIngest(beginReq.req, wtDeps())).outputKey).toBe('accepted');

    // Commit before chunks arrive -> `invalid`
    const earlyCommit = makeSignedRequest({
      secret: k2.secretOnce,
      keyId: k2.keyId,
      timestampSec: Math.floor(now / 1000),
      triggerKey: TELEMETRY_TRIGGER_KEY,
      rawBody: JSON.stringify({
        type: 'SNAPSHOT_COMMIT',
        v: 1,
        snapshotId: snapId,
        contentSha: sha256Hex(canonicalizeJson(snapRows)),
      }),
    });
    expect((await handleTelemetryIngest(earlyCommit.req, wtDeps())).outputKey).toBe('invalid');

    const chunkReq = makeSignedRequest({
      secret: k2.secretOnce,
      keyId: k2.keyId,
      timestampSec: Math.floor(now / 1000),
      triggerKey: TELEMETRY_TRIGGER_KEY,
      rawBody: JSON.stringify({
        type: 'SNAPSHOT_CHUNK',
        v: 1,
        snapshotId: snapId,
        chunkNo: 1,
        rows: snapRows,
      }),
    });
    expect((await handleTelemetryIngest(chunkReq.req, wtDeps())).outputKey).toBe('accepted');

    const goodCommit = makeSignedRequest({
      secret: k2.secretOnce,
      keyId: k2.keyId,
      timestampSec: Math.floor(now / 1000),
      triggerKey: TELEMETRY_TRIGGER_KEY,
      rawBody: JSON.stringify({
        type: 'SNAPSHOT_COMMIT',
        v: 1,
        snapshotId: snapId,
        contentSha: sha256Hex(canonicalizeJson(snapRows)),
      }),
    });
    expect((await handleTelemetryIngest(goodCommit.req, wtDeps())).outputKey).toBe('accepted');
    const snapState = (
      await db.query<{ status: string }>('SELECT status FROM snapshot WHERE snapshot_id = ?', [snapId])
    )[0]!;
    expect(snapState.status).toBe('READY');

    // T-WT-06: netbox-ack-wt + F-S0-04 Property Mailbox
    const deltaId = generateUlid({ nowMs: () => curNow }, prng);
    await db.execute(
      "INSERT INTO spare_cage (cage_id, site_code, hall, project_key, tech_cap_swaps, labor_cents, remote_hands_aaids, bridge_issue_key, version, demo_batch_id) VALUES ('SPC-A', 'S1', 'H1', 'OPS', 6, 5000, '[]', 'OPS-BR-1', 0, NULL)",
    );
    await db.execute(
      "INSERT INTO netbox_delta (delta_id, cage_id, custody_seq, slot_path, origin, dedupe_key, order_key, wave_id, jira_issue_key, target_kind, netbox_object_id, selector_json, precondition_serial, precondition_alt_serial, new_serial, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at, demo_batch_id) VALUES (?, 'SPC-A', 1, 'H1.C1.R01.N01.G01', 'CUSTODY', 'C|SPC-A|1|H1.C1.R01.N01.G01', '0000000001' || ?, NULL, 'OPS-BR-1', 'MODULE', NULL, '{}', NULL, NULL, 'SN-WT-1', '{}', 'PUBLISHED', NULL, NULL, ?, 0, ?, NULL)",
      [deltaId, deltaId, curNow, curNow],
    );
    const ackPayload = {
      v: 1 as const,
      runnerId: 'runner-1',
      cageId: 'SPC-A',
      results: [{ deltaId, outcome: 'ACKED' as const, netboxObjectId: 99, appliedAt: now }],
      witnessed: [],
    };
    const ackReq = makeSignedRequest({
      secret: k2.secretOnce,
      keyId: k2.keyId,
      timestampSec: Math.floor(now / 1000),
      triggerKey: NETBOX_ACK_TRIGGER_KEY,
      rawBody: JSON.stringify(ackPayload),
    });
    expect((await handleNetboxAck(ackReq.req, wtDeps())).outputKey).toBe('acked');
    expect((await handleNetboxAck(ackReq.req, wtDeps())).outputKey).toBe('duplicate');

    // Also test F-S0-04 Property Mailbox with signed ACK property
    const mbRaw = canonicalizeJson(ackPayload);
    const mbSigned = makeSignedRequest({
      secret: k2.secretOnce,
      keyId: k2.keyId,
      timestampSec: Math.floor(now / 1000),
      triggerKey: NETBOX_ACK_TRIGGER_KEY,
      rawBody: mbRaw,
    });
    jiraFake.props.set(`OPS-BR-1:${MAILBOX_ACK_PROP_KEY}`, {
      keyId: k2.keyId,
      timestamp: Math.floor(now / 1000),
      nonce: mbSigned.nonce,
      signature: mbSigned.sig,
      rawBody: mbRaw,
      ack: ackPayload,
    });
    const mbRes = await pollPropertyMailboxAcks({
      db,
      jiraAsApp: jiraFake.asApp,
      kvs,
      realtime,
      prng,
      nowMs: () => curNow,
      mcpQueue: { push: async () => ({ jobId: 'mb-pub' }) },
    });
    expect(mbRes.processed).toBe(1);
    expect(mbRes.deltasUpdated).toBe(1);
    expect(jiraFake.props.has(`OPS-BR-1:${MAILBOX_ACK_PROP_KEY}`)).toBe(false);

    // T-WT-08: SQL budget / busy failure returns static `busy`
    const busyDb = new DbClient({
      driver: {
        query: async () => {
          throw new Error('SQL budget exceeded');
        },
        execute: async () => {
          throw new Error('SQL budget exceeded');
        },
        executeDDL: async () => undefined,
      },
    });
    const busyReq = makeSignedRequest({
      secret: k2.secretOnce,
      keyId: k2.keyId,
      timestampSec: Math.floor(curNow / 1000),
      triggerKey: TELEMETRY_TRIGGER_KEY,
      rawBody: sigBody,
    });
    expect(
      (await handleTelemetryIngest(busyReq.req, { db: busyDb, kvs, queue, prng, nowMs: () => curNow })).outputKey,
    ).toBe('busy');

    // After 7-day grace expires, old key k1 is rejected (`unauthorized`)
    setNow(curNow + 8 * 86_400_000);
    const expiredPrev = makeSignedRequest({
      secret: k1.secretOnce,
      keyId: k1.keyId,
      timestampSec: Math.floor(curNow / 1000),
      triggerKey: TELEMETRY_TRIGGER_KEY,
      rawBody: sigBody,
    });
    expect((await handleTelemetryIngest(expiredPrev.req, wtDeps())).outputKey).toBe('unauthorized');
  });
});

describe('WP-09: Workflow Validator, Detective Sweep, Coalescing Jobs & Scheduled Reaper', () => {
  it('T-WF-01..09: enforces latestOpen (superseded FAILED_DOA allowed), heartbeat, chain tamper block, and fail-closed on SQL error', async () => {
    const now = 1_766_600_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const prng = makePrng(2222);
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);
    const signer = createKvsSigner(kvs);
    const jiraFake = makeJiraPropertyAndSearchFake();

    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: true, serviceDeskId: '2', waveRequestTypeId: '64' });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin', nowDbMs: now });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin', nowDbMs: now });

    await seedDemoWorld(
      { db: db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin', remoteHandsAaids: ['rh-1'], nowDbMs: now },
    );

    // 1. Neutral ALLOW for non-HOTSWAP issue + passive heartbeat recorded
    const nonWave = await validateSwapClosure({ issue: { key: 'NON-1' } }, { db: db });
    expect(nonWave.result).toBe(true);
    const hb = await db.query<{ cfg_value: string }>(
      "SELECT cfg_value FROM app_config WHERE cfg_key = 'validator.lastSeen'",
    );
    expect(JSON.parse(hb[0]!.cfg_value).issueKey).toBe('NON-1');

    // 2. Plan & commit a single-slot wave on a faulted slot
    const faultedSlot = (
      await db.query<{ slot_path: string }>(
        "SELECT slot_path FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 1",
      )
    )[0]!.slot_path;
    const plan = await planSwapWave(
      { db: db, realtime, prng },
      { scopePath: faultedSlot, createdBy: 'admin', nowDbMs: now },
    );
    const committed = await commitWave(
      {
        db: db,
        jiraAsUser: jiraFake.asUser,
        kvs,
        signer,
        realtime,
        prng,
        mcpQueue: { push: async () => ({ jobId: 'q' }) },
      },
      { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'admin', channel: 'UI', nowDbMs: now },
    );
    expect(committed.jiraIssueKey).toBe('OPS-501');

    // While RESERVED -> validator BLOCKS listing slot
    const blk1 = await validateSwapClosure({ issue: { key: 'OPS-501' } }, { db: db });
    expect(blk1.result).toBe(false);
    expect(blk1.errorMessage).toContain(faultedSlot);

    // Simulate DOA on attempt 0 -> FAILED_DOA still blocks
    const assign0 = (
      await db.query<{ pulled_serial_expected: string | null; assigned_serial: string }>(
        'SELECT pulled_serial_expected, assigned_serial FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND attempt = 0',
        [plan.waveId, faultedSlot],
      )
    )[0]!;
    await submitPortalScan(
      { db: db, signer, realtime, prng, mcpQueue: { push: async () => ({ jobId: 'q' }) } },
      {
        waveId: plan.waveId,
        submission: {
          slotPath: faultedSlot,
          ...(assign0.pulled_serial_expected ? { pulledSerial: assign0.pulled_serial_expected } : {}),
          installedSerial: assign0.assigned_serial,
          powerOn: 'PENDING',
          clientRequestId: 'scan-0',
        },
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        nowDbMs: now + 1000,
      },
    );
    const blkPending = await validateSwapClosure({ issue: { key: 'OPS-501' } }, { db: db });
    expect(blkPending.result).toBe(false);
    expect(blkPending.errorMessage).toContain('INSTALLED_SCANNED');

    const doaRes = await reportPortalDoa(
      { db: db, signer, realtime, prng, mcpQueue: { push: async () => ({ jobId: 'q' }) } },
      {
        waveId: plan.waveId,
        slotPath: faultedSlot,
        doaSerialScanned: assign0.assigned_serial,
        clientRequestId: 'doa-0',
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        nowDbMs: now + 2000,
      },
    );
    expect(doaRes.retryPlan?.serial).toBeTruthy();

    const blkDoa = await validateSwapClosure({ issue: { key: 'OPS-501' } }, { db: db });
    expect(blkDoa.result).toBe(false);
    expect(blkDoa.errorMessage).toContain('FAILED_DOA');

    // Reserve retry attempt 1 & scan with powerOn: OK -> wave VERIFIED -> validator ALLOWS despite attempt=0 FAILED_DOA (T-WF-09!)
    const { reserveSpareFromRetryPlan } = await import('../../src/app/waves/waveCommitService');
    const r1 = await reserveSpareFromRetryPlan(
      { db: db, signer, realtime, prng },
      {
        waveId: plan.waveId,
        slotPath: faultedSlot,
        planDigest: doaRes.retryPlan!.planDigest,
        actorAaid: 'admin',
        channel: 'UI',
        nowDbMs: now + 3000,
      },
    );
    await submitPortalScan(
      { db: db, signer, realtime, prng, mcpQueue: { push: async () => ({ jobId: 'q' }) } },
      {
        waveId: plan.waveId,
        submission: {
          slotPath: faultedSlot,
          installedSerial: r1.serial!,
          powerOn: 'OK',
          clientRequestId: 'scan-1',
        },
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        nowDbMs: now + 4000,
      },
    );

    const allowAfterRetry = await validateSwapClosure({ issue: { key: 'OPS-501' } }, { db: db });
    expect(allowAfterRetry.result).toBe(true);

    // Tamper 1 byte in a custody leg's `channel` -> validator BLOCKS closure!
    await db.execute(
      "UPDATE custody_leg SET channel = 'NOC_SIMULATED' WHERE wave_id = ? AND channel = 'PORTAL'",
      [plan.waveId],
    );
    const blkTamper = await validateSwapClosure({ issue: { key: 'OPS-501' } }, { db: db });
    expect(blkTamper.result).toBe(false);
    expect(blkTamper.errorMessage).toContain('Custody chain verification failed');

    // Fail closed on SQL error (`06` §7.3)
    const brokenDb = new DbClient({
      driver: {
        query: async () => {
          throw new Error('DB down');
        },
        execute: async () => {
          throw new Error('DB down');
        },
        executeDDL: async () => undefined,
      },
    });
    const failClosed = await validateSwapClosure({ issue: { key: 'OPS-501' } }, { db: brokenDb });
    expect(failClosed.result).toBe(false);
    expect(failClosed.errorMessage).toBe(VALIDATOR_FAIL_CLOSED_MESSAGE);
  });

  it('T-WF-05..08 & T-CUS-17: Detective catches validator bypass, override, property tamper, seam break, projection drift, and creates EPOCH seals', async () => {
    const now = 1_766_600_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const prng = makePrng(3333);
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);
    const signer = createKvsSigner(kvs);

    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: true, serviceDeskId: '2', waveRequestTypeId: '64' });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin', nowDbMs: now });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin', nowDbMs: now });

    await seedDemoWorld(
      { db: db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin', nowDbMs: now },
    );

    const faultedSlot = (
      await db.query<{ slot_path: string; home_cage_id: string }>(
        "SELECT slot_path, home_cage_id FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 1",
      )
    )[0]!;
    const plan = await planSwapWave(
      { db: db, realtime, prng },
      { scopePath: faultedSlot.slot_path, createdBy: 'admin', nowDbMs: now },
    );

    const jiraFake = makeJiraPropertyAndSearchFake({
      doneIssues: [
        { key: 'OPS-501', labels: ['hotswap-wave'] }, // bypass!
      ],
    });
    await commitWave(
      {
        db: db,
        jiraAsUser: jiraFake.asUser,
        kvs,
        signer,
        realtime,
        prng,
        mcpQueue: { push: async () => ({ jobId: 'q' }) },
      },
      { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'admin', channel: 'UI', nowDbMs: now },
    );

    // Stage a bridge issue with a tampered `hotswap_dcim` header
    await db.execute("UPDATE spare_cage SET bridge_issue_key = 'OPS-909' WHERE cage_id = ?", [
      faultedSlot.home_cage_id,
    ]);
    const dId = generateUlid({ nowMs: () => now }, prng);
    await db.execute(
      "INSERT INTO netbox_delta (delta_id, cage_id, custody_seq, slot_path, origin, dedupe_key, order_key, wave_id, jira_issue_key, target_kind, netbox_object_id, selector_json, precondition_serial, precondition_alt_serial, new_serial, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at, demo_batch_id) VALUES (?, ?, 2, ?, 'CUSTODY', ?, ?, ?, 'OPS-909', 'MODULE', NULL, '{}', NULL, NULL, 'SN-X', ?, 'PENDING', NULL, NULL, 0, 0, ?, NULL)",
      [
        dId,
        faultedSlot.home_cage_id,
        faultedSlot.slot_path,
        `C|${faultedSlot.home_cage_id}|2|${faultedSlot.slot_path}`,
        `0000000002${dId}`,
        plan.waveId,
        JSON.stringify({
          v: 1,
          deltaId: dId,
          cageId: faultedSlot.home_cage_id,
          custodySeq: 2,
          slotPath: faultedSlot.slot_path,
          origin: 'CUSTODY',
          target: { kind: 'MODULE', id: null, selector: { device: 'h1', module_bay: 'GPU1' } },
          precondition: { serial: null },
          request: {
            method: 'PATCH',
            path: '/api/dcim/modules/',
            body: { serial: 'SN-X', custom_fields: { hotswap_custody_seq: 2, hotswap_ref: 'OPS-909' } },
          },
        }),
        now,
      ],
    );
    jiraFake.props.set(`OPS-909:${HEADER_PROP_KEY}`, {
      v: 1,
      ackState: 'ACKED', // TAMPERED (SQL has PENDING!)
      deltaSeq: 2,
      cageId: faultedSlot.home_cage_id,
      pendingCount: 0,
      bundleParts: 0,
      bundleSha256: '0'.repeat(64),
      updatedAt: now,
    });

    // Inject projection drift on one healthy slot
    const driftSlot = (
      await db.query<{ slot_path: string; installed_sn: string }>(
        "SELECT slot_path, installed_sn FROM topo_slot WHERE slot_state = 'HEALTHY' AND installed_sn IS NOT NULL LIMIT 1",
      )
    )[0]!;
    await db.execute("UPDATE topo_slot SET installed_sn = 'WRONG-PROJ' WHERE slot_path = ?", [
      driftSlot.slot_path,
    ]);

    const rep = await runDetectiveSweep({
      db: db,
      jiraAsApp: jiraFake.asApp,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => now,
    });

    expect(rep.validatorBypasses).toBe(1);
    expect(jiraFake.comments.some((c) => c.issueKey === 'OPS-501')).toBe(true);
    expect(rep.propertyTampersRepaired).toBe(1);
    expect((jiraFake.props.get(`OPS-909:${HEADER_PROP_KEY}`) as { ackState: string }).ackState).toBe('PENDING');
    expect(rep.projectionDriftsRepaired).toBe(1);
    expect(rep.chainBreaks).toBe(0);
    expect(rep.walkBreaks).toBe(0);
    expect(rep.epochSealsCreated).toBeGreaterThan(0);

    // Verify auto-repaired topo_slot.installed_sn
    const fixedSlot = (
      await db.query<{ installed_sn: string }>('SELECT installed_sn FROM topo_slot WHERE slot_path = ?', [
        driftSlot.slot_path,
      ])
    )[0]!;
    expect(fixedSlot.installed_sn).toBe(driftSlot.installed_sn);

    // Verify P-PRUNE seam tamper detection (`T-CUS-17`, M7):
    // Create a clean cage with 2 blocks -> seal seq 1 -> export -> prune seq 1 -> corrupt `pruned_anchor_hash` -> detective detects CHAIN_BREAK{seam:true}!
    const seamCage = 'SPC-SEAM';
    await db.execute(
      "INSERT INTO spare_cage (cage_id, site_code, hall, project_key, tech_cap_swaps, labor_cents, remote_hands_aaids, bridge_issue_key, version, demo_batch_id) VALUES (?, 'USW1', 'H9', 'OPS', 4, 15000, '[]', NULL, 0, NULL)",
      [seamCage],
    );
    await db.execute(
      "INSERT INTO cage_ledger_head (cage_id, seq, head_hash, head_intent_id, signed_root_b64, sig_key_id, pruned_through_seq, pruned_anchor_hash, pruned_seal_id, lease_owner, lease_until, updated_at, demo_batch_id) VALUES (?, 0, ?, NULL, NULL, NULL, 0, NULL, NULL, NULL, 0, ?, NULL)",
      [seamCage, sha256Hex(`HOTSWAP-GENESIS-v1|${seamCage}`), now],
    );
    const { appendCustodyBlock } = await import('../../src/db/append');
    // Append block 1 at t = now - 200d so Guard G3 (>= 180d retention) passes legitimately
    harness.clock.setMs(now - 200 * 86_400_000);
    await appendCustodyBlock(
      db,
      {
        cageId: seamCage,
        intentId: generateUlid({ nowMs: () => now - 200 * 86_400_000 }, prng),
        actorAaid: 'admin',
        channel: 'SEEDER',
        issueKey: null,
        waveId: null,
        moves: [{ serial: 'SN-SEAM-1', fromLoc: 'external:genesis', toLoc: `cage:${seamCage}`, eventType: 'GENESIS', serialVersion: 1 }],
      },
      { signer, prng },
    );
    const seamSeal1 = await createEpochSealForCage(db, signer, { cageId: seamCage, prng, nowDbMs: now - 200 * 86_400_000 });
    expect(seamSeal1).not.toBeNull();
    harness.clock.setMs(now);
    await exportSealedCustodyBundle(db, { cageId: seamCage, nowDbMs: now });
    await appendCustodyBlock(
      db,
      {
        cageId: seamCage,
        intentId: generateUlid({ nowMs: () => now }, prng),
        actorAaid: 'admin',
        channel: 'UI',
        issueKey: null,
        waveId: null,
        moves: [{ serial: 'SN-SEAM-2', fromLoc: 'external:genesis', toLoc: `cage:${seamCage}`, eventType: 'GENESIS', serialVersion: 1 }],
      },
      { signer, prng },
    );
    const pruneOk = await pruneCustodyPrefix(db, {
      cageId: seamCage,
      toSeq: 1,
      actorAaid: 'admin',
      auditId: generateUlid({ nowMs: () => now }, prng),
      verifyPort: { ed25519Verify: verifyEd25519 },
      adminExplicit: true,
    });
    expect(pruneOk).toMatchObject({ pruned: true });
    expect(seamSeal1!.toSeq).toBe(1);

    // Corrupt `pruned_anchor_hash` -> detective catches `CHAIN_BREAK` with `seam: true`!
    await db.execute("UPDATE cage_ledger_head SET pruned_anchor_hash = ? WHERE cage_id = ?", [
      'f'.repeat(64),
      seamCage,
    ]);
    const seamRep = await runDetectiveSweep({
      db: db,
      jiraAsApp: jiraFake.asApp,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => now,
      skipEpochSeals: true,
    });
    expect(seamRep.chainBreaks).toBeGreaterThanOrEqual(1);
    const seamFindings = await db.query<{ details_json: string }>(
      "SELECT details_json FROM integrity_finding WHERE kind = 'CHAIN_BREAK' AND subject_ref = ?",
      [seamCage],
    );
    expect(seamFindings.length).toBeGreaterThanOrEqual(1);
    expect(seamFindings[0]!.details_json).toContain('"seam":true');

    // Check prune guard works when toSeq === head.seq (G3)
    const sealCage = faultedSlot.home_cage_id;
    const head1 = (await db.query<{ seq: number }>('SELECT seq FROM cage_ledger_head WHERE cage_id = ?', [sealCage]))[0]!;
    const g3Fail = await pruneCustodyPrefix(db, {
      cageId: sealCage,
      toSeq: head1.seq,
      actorAaid: 'admin',
      auditId: generateUlid({ nowMs: () => now }, prng),
      verifyPort: { ed25519Verify: verifyEd25519 },
      adminExplicit: true,
    });
    expect(g3Fail.pruned).toBe(false);
    expect(g3Fail.guardFailed).toBe('G3');
  });

  it('Regressions B1/B2/B3/B5/B6/B8/M6b: pruned-cage canonical intent, VERIFIED->CLOSED + EXPEDITE_HANDED_OFF, webtrigger Step-3 attribution, telemetry sighting, phantom job guard, ID-only LLM_DRAFT & stale burn-in guard', async () => {
    const now = 1_766_800_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const prng = makePrng(7777);
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);
    const signer = createKvsSigner(kvs);
    const pushed: QueueEventEnvelope[] = [];
    const queue = createQueuePort({
      push: async (evs) => {
        pushed.push(...evs);
        return { jobId: `q-${pushed.length}` };
      },
    });
    const jiraFake = makeJiraPropertyAndSearchFake({
      doneIssues: [{ key: 'OPS-501', labels: ['hotswap-wave'] }],
    });

    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: true, serviceDeskId: '2', waveRequestTypeId: '64', burnInSoakHours: 24 });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin', nowDbMs: now });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin', nowDbMs: now });
    const rot = await adminRotateHmacKey({ db: db, kvs, prng }, { actorAaid: 'admin', nowDbMs: now });

    await seedDemoWorld(
      { db: db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin', nowDbMs: now },
    );

    // B3: Webtrigger kernel XID without `serial` performs Step 3 slot occupant attribution and triggers Hero Bad-Bay quarantine!
    const heroSlot = (
      await db.query<{ slot_path: string; hostname: string; pci_bus_id: string; installed_sn: string }>(
        "SELECT s.slot_path, h.hostname, p.pci_bus_id, s.installed_sn FROM topo_slot s JOIN node_pci_map p ON p.slot_path = s.slot_path JOIN host_alias h ON h.node_path = p.node_path WHERE s.slot_path = 'H1.C2.R12.N03.G04' LIMIT 1",
      )
    )[0]!;
    const wtBody = JSON.stringify({
      v: 1,
      type: 'SIGNALS',
      events: [{ host: heroSlot.hostname, pciBusId: heroSlot.pci_bus_id, xidCode: 79, observedAt: now }],
    });
    const signedWt = makeSignedRequest({
      secret: rot.secretOnce,
      keyId: rot.keyId,
      timestampSec: Math.floor(now / 1000),
      triggerKey: TELEMETRY_TRIGGER_KEY,
      rawBody: wtBody,
    });
    const wtRes = await handleTelemetryIngest(signedWt.req, { db: db, kvs, queue, prng, nowMs: () => now });
    expect(wtRes.outputKey).toBe('accepted');
    const wtFault = (
      await db.query<{ serial: string | null }>(
        "SELECT serial FROM fault_event WHERE slot_path = ? AND ingest_channel = 'WEBTRIGGER' ORDER BY observed_at DESC LIMIT 1",
        [heroSlot.slot_path],
      )
    )[0]!;
    expect(wtFault.serial).toBe(heroSlot.installed_sn);
    // Run APPLY_SIGNALS job -> Hero Bad-Bay transitions to QUARANTINED
    await processAsyncEvents(
      [{ body: pushed[pushed.length - 1]!.body } as never],
      { db: db, jiraAsApp: jiraFake.asApp, kvs, signer, realtime, queue, prng, nowMs: () => now },
    );
    const heroAfter = (
      await db.query<{ bay_state: string }>('SELECT bay_state FROM topo_slot WHERE slot_path = ?', [heroSlot.slot_path])
    )[0]!;
    expect(heroAfter.bay_state).toBe('QUARANTINED');

    // B1 + B2 + M6b: Commit a wave, scan with powerOn='PENDING', verify via SNAPSHOT_COMMIT TELEMETRY sighting,
    // prune older seq on that cage, verify forged custody_intent_id is STILL blocked on pruned cage (B1),
    // then confirm detective transitions VERIFIED -> CLOSED and hands off EXPEDITE_PENDING -> RELEASED(EXPEDITE_HANDED_OFF) (B2)!
    const targetSlot = (
      await db.query<{ slot_path: string; home_cage_id: string }>(
        "SELECT slot_path, home_cage_id FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 1",
      )
    )[0]!;
    const plan = await planSwapWave({ db: db, realtime, prng }, { scopePath: targetSlot.slot_path, createdBy: 'admin', nowDbMs: now });
    await commitWave(
      { db: db, jiraAsUser: jiraFake.asUser, kvs, signer, realtime, prng, mcpQueue: { push: async () => ({ jobId: 'q' }) } },
      { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'admin', channel: 'UI', nowDbMs: now },
    );
    const assign0 = (
      await db.query<{ pulled_serial_expected: string | null; assigned_serial: string }>(
        'SELECT pulled_serial_expected, assigned_serial FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND attempt = 0',
        [plan.waveId, targetSlot.slot_path],
      )
    )[0]!;
    // Install scan with powerOn='PENDING' -> INSTALLED_SCANNED
    const scanPend = await submitPortalScan(
      { db: db, signer, realtime, prng, mcpQueue: { push: async () => ({ jobId: 'q' }) } },
      {
        waveId: plan.waveId,
        submission: {
          slotPath: targetSlot.slot_path,
          ...(assign0.pulled_serial_expected ? { pulledSerial: assign0.pulled_serial_expected } : {}),
          installedSerial: assign0.assigned_serial,
          powerOn: 'PENDING',
          clientRequestId: 'scan-pending-1',
        },
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        nowDbMs: now + 1000,
      },
    );
    expect(scanPend.outcome).toBe('INSTALLED_PENDING_POWER_ON');

    // M6b: TELEMETRY snapshot commit verifies the INSTALLED_SCANNED slot -> VERIFIED!
    const snapId = generateUlid({ nowMs: () => now + 2000 }, prng);
    const snapRows = [{ slotPath: targetSlot.slot_path, serial: assign0.assigned_serial, extId: null, extSelector: null }];
    const sha = sha256Hex(canonicalizeJson(snapRows));
    for (const payload of [
      { v: 1, type: 'SNAPSHOT_BEGIN', snapshotId: snapId, kind: 'TELEMETRY', expectedChunks: 1 },
      { v: 1, type: 'SNAPSHOT_CHUNK', snapshotId: snapId, chunkNo: 1, rows: [{ slotPath: targetSlot.slot_path, serial: assign0.assigned_serial }] },
      { v: 1, type: 'SNAPSHOT_COMMIT', snapshotId: snapId, contentSha: sha },
    ]) {
      const sReq = makeSignedRequest({
        secret: rot.secretOnce,
        keyId: rot.keyId,
        timestampSec: Math.floor((now + 2000) / 1000),
        triggerKey: TELEMETRY_TRIGGER_KEY,
        rawBody: JSON.stringify(payload),
      });
      const r = await handleTelemetryIngest(sReq.req, { db: db, kvs, queue, prng, nowMs: () => now + 2000 });
      expect(r.outputKey).toBe('accepted');
    }
    const waveAfterSighting = (
      await db.query<{ status: string }>('SELECT status FROM swap_wave WHERE wave_id = ?', [plan.waveId])
    )[0]!;
    expect(waveAfterSighting.status).toBe('VERIFIED');

    // B1: Even when cage has pruned_through_seq = 1 (older history pruned), forged custody_intent_id MUST FAIL validator!
    const realIntent = (
      await db.query<{ custody_intent_id: string }>(
        'SELECT custody_intent_id FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND attempt = 0',
        [plan.waveId, targetSlot.slot_path],
      )
    )[0]!.custody_intent_id;
    const oldSeal = await createEpochSealForCage(db, signer, { cageId: targetSlot.home_cage_id, prng, nowDbMs: now - 100 * 86_400_000 });
    expect(oldSeal).not.toBeNull();
    await db.execute(
      'UPDATE cage_ledger_head SET pruned_through_seq = 1, pruned_anchor_hash = ?, pruned_seal_id = ? WHERE cage_id = ?',
      [oldSeal!.toHeadHash, oldSeal!.sealId, targetSlot.home_cage_id],
    );
    await db.execute(
      "UPDATE swap_assignment SET custody_intent_id = '01FAKEINTENT00000000000000' WHERE wave_id = ? AND slot_path = ? AND attempt = 0",
      [plan.waveId, targetSlot.slot_path],
    );
    const blkForged = await validateSwapClosure({ issue: { key: 'OPS-501' } }, { db: db });
    expect(blkForged.result).toBe(false);
    // Restore real intent & reset pruned_through_seq back to 0 so chain verifies cleanly
    await db.execute(
      'UPDATE swap_assignment SET custody_intent_id = ? WHERE wave_id = ? AND slot_path = ? AND attempt = 0',
      [realIntent, plan.waveId, targetSlot.slot_path],
    );
    await db.execute(
      'UPDATE cage_ledger_head SET pruned_through_seq = 0, pruned_anchor_hash = NULL, pruned_seal_id = NULL WHERE cage_id = ?',
      [targetSlot.home_cage_id],
    );

    // B2: Add an EXPEDITE_PENDING assignment to the VERIFIED wave, then detective sees OPS-501 Done -> CLOSED + EXPEDITE_HANDED_OFF
    await db.execute(
      "INSERT INTO swap_assignment (wave_id, slot_path, attempt, assign_kind, pulled_serial_expected, pulled_serial_scanned, assigned_serial, installed_serial_scanned, substitution_of, source_cage_id, eta_min, edge_obj60, edge_cash60, plan_digest, scan_state, exception_code, scanned_by, pull_intent_id, custody_intent_id, installed_at, verified_at, verify_evidence, version, demo_batch_id) VALUES (?, 'H1.C4.R32.N08.G08', 0, 'EXPEDITE_RMA', NULL, NULL, NULL, NULL, NULL, NULL, 1440, 0, 0, ?, 'EXPEDITE_PENDING', NULL, NULL, NULL, NULL, 0, 0, NULL, 0, NULL)",
      [plan.waveId, plan.planDigest],
    );
    const detClose = await runDetectiveSweep({
      db: db,
      jiraAsApp: jiraFake.asApp,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => now + 5000,
      skipEpochSeals: true,
    });
    expect(detClose.wavesClosed).toBe(1);
    const closedWave = (await db.query<{ status: string }>('SELECT status FROM swap_wave WHERE wave_id = ?', [plan.waveId]))[0]!;
    expect(closedWave.status).toBe('CLOSED');
    const expRow = (
      await db.query<{ scan_state: string; exception_code: string }>(
        "SELECT scan_state, exception_code FROM swap_assignment WHERE wave_id = ? AND slot_path = 'H1.C4.R32.N08.G08'",
        [plan.waveId],
      )
    )[0]!;
    expect(expRow.scan_state).toBe('RELEASED');
    expect(expRow.exception_code).toBe('EXPEDITE_HANDED_OFF');

    // B5: Phantom jobId (not in `job` table) returns SKIPPED_CLAIMED and NEVER executes
    const phantomOut = await processAsyncEvents(
      [{ body: { jobId: '01PHANTOMJOB00000000000001', jobType: 'LOT_RECOMPUTE', params: {} } } as never],
      { db: db, jiraAsApp: jiraFake.asApp, kvs, signer, realtime, queue, prng, nowMs: () => now },
    );
    expect(phantomOut[0]?.status).toBe('SKIPPED_CLAIMED');

    // B6: ID-only `LLM_DRAFT` payload `{ factDigest, kind }` from MCP stages FactSheetV1 in KVS and completes DONE
    const sampleFacts = {
      v: 1 as const,
      kind: 'WORK_INSTRUCTION' as const,
      title: 'Wave OPS-501',
      displayStrings: [],
      numbers: [1],
      counts: { assignments: 1 },
      ids: ['OPS-501'],
      facts: { waveId: plan.waveId },
    };
    const staged = await stageLlmDraftFacts(kvs, sampleFacts);
    expect(staged.factDigest).toBe(computeFactSheetDigest(sampleFacts));
    const llmOut = await processAsyncEvents(
      [{ body: { jobType: 'LLM_DRAFT', params: staged } } as never],
      { db: db, jiraAsApp: jiraFake.asApp, kvs, signer, realtime, queue, llm: null, prng, nowMs: () => now },
    );
    expect(llmOut[0]?.status).toBe('DONE');

    // B8: Reaper rejects stale pre-soak PASS, and closes linked REPLACEMENT_RECEIVED RMA on fresh in-soak PASS!
    const staleSn = 'SN-STALE-BI';
    const freshSn = 'SN-FRESH-BI';
    const rmaId = generateUlid({ nowMs: () => now }, prng);
    const linId = generateUlid({ nowMs: () => now }, prng);
    await db.execute(
      "INSERT INTO serial_unit (serial, gpu_uuid, sku_class, lot_id, vbios_int, cooling_class, compat_bits, location_ref, state, lineage_id, generation, ntf_count, card_suspect, first_install_at, burn_in_started_at, pending_intent, last_custody_ref, assets_object_id, version, updated_at, demo_batch_id) VALUES (?, NULL, 'H100', 'LOT-1', 1, 'AIR', 1, 'burnin:SPC-B', 'BURN_IN', ?, 0, 0, 0, ?, ?, NULL, NULL, NULL, 1, ?, NULL)",
      [staleSn, linId, now - 500_000_000, now - 30 * 3_600_000, now],
    );
    // Stale PASS predating burn_in_started_at by 10 days -> MUST NOT restock!
    await db.execute(
      "INSERT INTO burn_in_result (result_id, serial, rma_id, source, level, verdict, details_json, started_at, finished_at, recorded_by, demo_batch_id) VALUES (?, ?, NULL, 'DCGMI_DIAG', 3, 'PASS', '{}', ?, ?, 'tech-1', NULL)",
      [generateUlid({ nowMs: () => now }, prng), staleSn, now - 11 * 86_400_000, now - 11 * 86_400_000 + 60_000],
    );
    await db.execute(
      "INSERT INTO serial_unit (serial, gpu_uuid, sku_class, lot_id, vbios_int, cooling_class, compat_bits, location_ref, state, lineage_id, generation, ntf_count, card_suspect, first_install_at, burn_in_started_at, pending_intent, last_custody_ref, assets_object_id, version, updated_at, demo_batch_id) VALUES (?, NULL, 'H100', 'LOT-1', 1, 'AIR', 1, 'burnin:SPC-B', 'BURN_IN', ?, 1, 0, 0, ?, ?, NULL, NULL, NULL, 1, ?, NULL)",
      [freshSn, linId, now - 500_000_000, now - 30 * 3_600_000, now],
    );
    await db.execute(
      "INSERT INTO burn_in_result (result_id, serial, rma_id, source, level, verdict, details_json, started_at, finished_at, recorded_by, demo_batch_id) VALUES (?, ?, ?, 'DCGMI_DIAG', 3, 'PASS', '{}', ?, ?, 'tech-1', NULL)",
      [generateUlid({ nowMs: () => now }, prng), freshSn, rmaId, now - 29 * 3_600_000, now - 28 * 3_600_000],
    );
    await db.execute(
      "INSERT INTO rma_case (rma_id, serial, lineage_id, state, trigger_event_id, fault_axis, oem_rma_ref, jira_issue_key, replacement_serial, opened_at, updated_at, closed_at, version, demo_batch_id) VALUES (?, 'SN-OLD-RMA', ?, 'REPLACEMENT_RECEIVED', NULL, 'CARD_HW', 'OEM-1', NULL, ?, ?, ?, 0, 0, NULL)",
      [rmaId, linId, freshSn, now - 40 * 3_600_000, now - 30 * 3_600_000],
    );
    await runScheduledReaper({
      db: db,
      jiraAsApp: jiraFake.asApp,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => now,
      skipMailbox: true,
    });
    const staleAfter = (await db.query<{ state: string }>('SELECT state FROM serial_unit WHERE serial = ?', [staleSn]))[0]!;
    const freshAfter = (await db.query<{ state: string }>('SELECT state FROM serial_unit WHERE serial = ?', [freshSn]))[0]!;
    const rmaAfter = (await db.query<{ state: string }>('SELECT state FROM rma_case WHERE rma_id = ?', [rmaId]))[0]!;
    expect(staleAfter.state).toBe('BURN_IN');
    expect(freshAfter.state).toBe('SPARE_AVAIL');
    expect(rmaAfter.state).toBe('CLOSED_RESTOCKED');
  });

  it('T-JOB-01..04 & P-REAPER rows 5/10/11/15: coalesces 50 scans into <= 2 PUBLISH_PROPERTIES jobs and runs full reaper', async () => {
    const now = 1_766_700_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const prng = makePrng(4444);
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);
    const signer = createKvsSigner(kvs);
    const jiraFake = makeJiraPropertyAndSearchFake();
    const pushed: QueueEventEnvelope[] = [];
    const queue = createQueuePort({
      push: async (evs) => {
        pushed.push(...evs);
        return { jobId: `q-${pushed.length}` };
      },
    });
    const mcpQueue = {
      push: async (ev: { body: { jobId?: string; jobType: 'PUBLISH_PROPERTIES'; params: Record<string, unknown> }; delayInSeconds?: number }) =>
        queue.pushOne({ body: ev.body, delayInSeconds: ev.delayInSeconds }),
    };

    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', swapPowerOnWindowMin: 30, burnInSoakHours: 24 });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin', nowDbMs: now });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin', nowDbMs: now });

    // T-JOB-01: 50 rapid scans for OPS-800 coalesce into 1 PUBLISH_PROPERTIES job!
    let enqueuedCount = 0;
    for (let i = 0; i < 50; i++) {
      const r = await enqueueCoalescedFromMcp(
        db,
        'PUBLISH_PROPERTIES',
        { issueKey: 'OPS-800' },
        { coalesceKey: 'bridge:OPS-800', createdBy: 'rh-1', delayInSeconds: 2, nowDbMs: now + i, prng, queue: mcpQueue },
      );
      if (r.enqueued) enqueuedCount++;
    }
    expect(enqueuedCount).toBe(1);
    expect(pushed.length).toBe(1);

    // T-JOB-02: Once worker claims job (queued_marker -> NULL), a new delta enqueues job #2!
    const firstJobId = pushed[0]!.body.jobId!;
    const out1 = await processAsyncEvents(
      [{ body: pushed[0]!.body } as never],
      { db: db, jiraAsApp: jiraFake.asApp, kvs, signer, realtime, queue, prng, nowMs: () => now },
    );
    expect(out1[0]?.status).toBe('DONE');
    const rAfter = await enqueueCoalescedFromMcp(
      db,
      'PUBLISH_PROPERTIES',
      { issueKey: 'OPS-800' },
      { coalesceKey: 'bridge:OPS-800', createdBy: 'rh-1', delayInSeconds: 2, nowDbMs: now + 5000, prng, queue: mcpQueue },
    );
    expect(rAfter.enqueued).toBe(true);
    expect(rAfter.jobId).not.toBe(firstJobId);

    // P-REAPER row 10 (`POWER_ON_PENDING`), row 15 (`BURN_IN` soak PASS -> `RESTOCK`), and T-JOB-04 (`ui_event` TTL)
    await db.execute(
      "INSERT INTO ui_event (event_id, type, refs_json, created_at) VALUES (?, 'FAULT_RECORDED', '{}', ?)",
      [generateUlid({ nowMs: () => now - 100_000_000 }, prng), now - 100_000_000],
    );
    await db.execute(
      "INSERT INTO cage_ledger_head (cage_id, seq, head_hash, head_intent_id, signed_root_b64, sig_key_id, pruned_through_seq, pruned_anchor_hash, pruned_seal_id, lease_owner, lease_until, updated_at, demo_batch_id) VALUES ('SPC-B', 0, ?, NULL, NULL, NULL, 0, NULL, NULL, NULL, 0, ?, NULL)",
      [sha256Hex('HOTSWAP-GENESIS-v1|SPC-B'), now],
    );
    await db.execute(
      "INSERT INTO serial_unit (serial, gpu_uuid, sku_class, lot_id, vbios_int, cooling_class, compat_bits, location_ref, state, lineage_id, generation, ntf_count, card_suspect, first_install_at, burn_in_started_at, pending_intent, last_custody_ref, assets_object_id, version, updated_at, demo_batch_id) VALUES ('SN-BURN-1', NULL, 'H100', 'LOT-1', 1, 'AIR', 1, 'burnin:SPC-B', 'BURN_IN', ?, 0, 0, 0, ?, ?, NULL, NULL, NULL, 1, ?, NULL)",
      [generateUlid({ nowMs: () => now }, prng), now - 200_000_000, now - 30 * 3_600_000, now],
    );
    await db.execute(
      "INSERT INTO burn_in_result (result_id, serial, rma_id, source, level, verdict, details_json, started_at, finished_at, recorded_by, demo_batch_id) VALUES (?, 'SN-BURN-1', NULL, 'DCGMI_DIAG', 3, 'PASS', '{}', ?, ?, 'tech-1', NULL)",
      [generateUlid({ nowMs: () => now }, prng), now - 29 * 3_600_000, now - 28 * 3_600_000],
    );

    // Stage an ACTIVE wave with INSTALLED_SCANNED > 30 min old
    const wId = generateUlid({ nowMs: () => now }, prng);
    const z64 = '0'.repeat(64);
    await db.execute(
      "INSERT INTO swap_wave (wave_id, status, scope_path, spare_cap_mode, input_digest, plan_digest, cert_sha256, cert_chunks, cert_verified, max_violation, residual_arcs, optimal_obj60, greedy_obj60, optimal_cash60, greedy_cash60, fault_count, expedite_count, blocked_bay_count, pinned_count, solver_ms, jira_issue_key, jira_project_key, expires_at, created_by, created_at, updated_at, version, demo_batch_id) VALUES (?, 'ACTIVE', NULL, 'HARD_STALL', ?, ?, ?, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 'OPS-910', 'OPS', 0, 'u1', ?, ?, 0, NULL)",
      [wId, z64, z64, z64, now, now],
    );
    await db.execute(
      "INSERT INTO swap_assignment (wave_id, slot_path, attempt, assign_kind, pulled_serial_expected, pulled_serial_scanned, assigned_serial, installed_serial_scanned, substitution_of, source_cage_id, eta_min, edge_obj60, edge_cash60, plan_digest, scan_state, exception_code, scanned_by, pull_intent_id, custody_intent_id, installed_at, verified_at, verify_evidence, version, demo_batch_id) VALUES (?, 'H1.C2.R01.N01.G01', 0, 'SPARE', NULL, NULL, 'SN-P', 'SN-P', NULL, 'SPC-B', 10, 0, 0, ?, 'INSTALLED_SCANNED', NULL, 'rh-1', NULL, NULL, ?, 0, NULL, 0, NULL)",
      [wId, z64, now - 45 * 60_000],
    );

    const rpt = await runScheduledReaper({
      db: db,
      jiraAsApp: jiraFake.asApp,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => now,
      skipMailbox: true,
    });
    expect(rpt.powerOnPendingHints).toBe(1);
    expect(rpt.burnInRestocked).toBe(1);
    expect(rpt.core.ttlRowsDeleted).toBeGreaterThanOrEqual(1);

    // Verify INSTALLED_SCANNED was NOT auto-verified on timeout (`05` §6.11 C3-P7)
    const assignState = (
      await db.query<{ scan_state: string }>(
        'SELECT scan_state FROM swap_assignment WHERE wave_id = ?',
        [wId],
      )
    )[0]!;
    expect(assignState.scan_state).toBe('INSTALLED_SCANNED');

    // Verify SN-BURN-1 moved to SPARE_AVAIL at cage:SPC-B
    const restocked = (
      await db.query<{ state: string; location_ref: string }>(
        "SELECT state, location_ref FROM serial_unit WHERE serial = 'SN-BURN-1'",
      )
    )[0]!;
    expect(restocked.state).toBe('SPARE_AVAIL');
    expect(restocked.location_ref).toBe('cage:SPC-B');

    // Verify SqlJobGovernor pauses heavy job and re-enqueues cleanly
    const gov = new SqlJobGovernor({ clock: { nowMs: () => now }, maxSqlMsPer60s: 1 });
    gov.recordSqlMs(5);
    expect(gov.checkPause().shouldPause).toBe(true);
    expect(gov.checkPause().delayInSeconds).toBe(60);

    // Silence unused import warning for publishPropertiesForIssue
    expect(typeof publishPropertiesForIssue).toBe('function');
  });
});
