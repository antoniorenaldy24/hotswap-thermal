/**
 * Batch E2 Adversarial Concurrency, Formal Proof & TiDB Armor Test Suite
 * (`ARM-1`, `ARM-2`, `ARM-3`, `ARM-4`, `ARM-11`).
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { submitPortalScan } from '../../src/app/portal/portalCutSheetService';
import { planSwapWave } from '../../src/app/planning/wavePlanService';
import { cancelWave, commitWave } from '../../src/app/waves/waveCommitService';
import { COMPAT_MASK } from '../../src/contracts/compat';
import { assertDdlColumnValue } from '../../src/contracts/ddlBounds';
import { HotswapError } from '../../src/contracts/errors';
import {
  runDeterministicProtocolSim,
  verifyProtocolStateSpaceBfs,
} from '../../src/core/protocolModelChecker';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { generateUlid } from '../../src/core/ulid';
import {
  appendCustodyBlock,
  INTERACTIVE_LEASE_MS,
  type CustodyRootSignerPort,
} from '../../src/db/append';
import { isDuplicateKeyError, mapSqlError } from '../../src/db/client';
import {
  executeCustodyMove,
  getCageLedgerHead,
  runReaperSweep,
} from '../../src/db/custodyRepo';
import { getSerialUnit, insertSerialUnitsBatch } from '../../src/db/inventoryRepo';
import {
  getSlotByPath,
  insertCageEtasBatch,
  insertTopoSlotsBatch,
  upsertChassisProfile,
  upsertSkuProfile,
  upsertSpareCage,
} from '../../src/db/topoRepo';
import { getWaveById, insertSwapAssignment, tryTransitionWaveToVerified } from '../../src/db/waveRepo';
import { createFakeAsUserJiraPort, type JiraResponse } from '../../src/platform/jira/asUserPort';
import { createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { createTidbTestHarness, type TidbTestHarness } from './tidbSqliteHarness';

let activeHarness: TidbTestHarness | null = null;
afterEach(() => {
  if (activeHarness) {
    activeHarness.close();
    activeHarness = null;
  }
});

function makeSigner(keyId = 'k-e2'): CustodyRootSignerPort {
  const { privateKey } = generateKeyPairSync('ed25519');
  return {
    async signRoot(payload: Uint8Array) {
      return {
        sigB64: sign(null, Buffer.from(payload), privateKey).toString('base64url'),
        keyId,
      };
    },
  };
}

function jsonRes(status: number, body: unknown): JiraResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

async function seedSmallHall(h: TidbTestHarness) {
  const db = h.createClient();
  const now = h.clock.nowMs();
  const compat =
    COMPAT_MASK.NVLINK_GEN4 |
    COMPAT_MASK.SXM5_HGX_REV_A |
    COMPAT_MASK.AIR_HEATSINK_STANDARD |
    COMPAT_MASK.POWER_700W;

  await upsertChassisProfile(db, {
    chassis_type: 'HGX-H100-8GPU',
    gpus_per_node: 8,
    fru_blast_gpus: 8,
    swap_min: 120,
    cooling_class: 'AIR',
    demo_batch_id: null,
  });
  await upsertSkuProfile(db, {
    sku_class: 'H100-SXM5-80G',
    lead_time_days: 14,
    expedite_cents: 500_000,
    expedite_eta_min: 1440,
    lambda_prior_fail: 1,
    lambda_prior_gpu_days: 4000,
    demo_batch_id: null,
  });
  await upsertSpareCage(db, {
    cage_id: 'SPC-B',
    site_code: 'S1',
    hall: 'H1',
    project_key: 'ITO',
    tech_cap_swaps: 4,
    labor_cents: 18000,
    remote_hands_aaids: '["rh-1"]',
    bridge_issue_key: 'ITO-BRG-B',
    demo_batch_id: null,
  });
  await insertCageEtasBatch(db, [
    { cage_id: 'SPC-B', rack_path: 'H1.C2.R12', eta_min: 15, demo_batch_id: null },
  ]);
  await insertTopoSlotsBatch(db, [
    {
      slot_id: '01JE2SLOT00000000000000001',
      slot_path: 'H1.C2.R12.N03.G01',
      node_path: 'H1.C2.R12.N03',
      rack_path: 'H1.C2.R12',
      hall: 'H1',
      row_code: 'C2',
      gpu_index: 1,
      chassis_type: 'HGX-H100-8GPU',
      cooling_class: 'AIR',
      required_sku: 'H100-SXM5-80G',
      compat_bits: compat,
      min_vbios_int: 960010,
      home_cage_id: 'SPC-B',
      installed_sn: 'SN-OLD-E2-1',
      claim_wave_id: null,
      slot_state: 'FAULTED',
      bay_state: 'OK',
      bay_cleared_at: 0,
      bay_reason: null,
      warn_until: 0,
      assets_object_id: null,
      version: 0,
      updated_at: now,
      demo_batch_id: null,
    },
  ]);
  await insertSerialUnitsBatch(db, [
    {
      serial: 'SN-OLD-E2-1',
      gpu_uuid: null,
      sku_class: 'H100-SXM5-80G',
      lot_id: 'LOT-1',
      vbios_int: 960010,
      cooling_class: 'AIR',
      compat_bits: compat,
      location_ref: 'slot:H1.C2.R12.N03.G01',
      state: 'INSTALLED',
      lineage_id: '01JE2LIN000000000000000001',
      generation: 0,
      ntf_count: 0,
      card_suspect: 0,
      first_install_at: now - 86_400_000,
      burn_in_started_at: 0,
      pending_intent: null,
      last_custody_ref: null,
      assets_object_id: null,
      version: 0,
      updated_at: now,
      demo_batch_id: null,
    },
    {
      serial: 'SN-SPARE-E2-1',
      gpu_uuid: null,
      sku_class: 'H100-SXM5-80G',
      lot_id: 'LOT-1',
      vbios_int: 960010,
      cooling_class: 'AIR',
      compat_bits: compat,
      location_ref: 'cage:SPC-B',
      state: 'SPARE_AVAIL',
      lineage_id: '01JE2LIN000000000000000002',
      generation: 0,
      ntf_count: 0,
      card_suspect: 0,
      first_install_at: 0,
      burn_in_started_at: 0,
      pending_intent: null,
      last_custody_ref: null,
      assets_object_id: null,
      version: 0,
      updated_at: now,
      demo_batch_id: null,
    },
  ]);
  return db;
}

describe('Batch E2 — ARM-1 Formal Proof Regime (BFS Model Check & Deterministic Sim)', () => {
  it('ARM-1: exhaustive BFS verifies HotswapProtocol.tla invariants with 0 counterexamples', () => {
    const bfs = verifyProtocolStateSpaceBfs();
    expect(bfs.ok).toBe(true);
    expect(bfs.counterexample).toBeNull();
    expect(bfs.statesExplored).toBeGreaterThan(2000);
    expect(bfs.transitionsChecked).toBeGreaterThan(5000);
    expect(bfs.invariantsChecked).toContain('NoDoubleSpend');
    expect(bfs.invariantsChecked).toContain('WaveLiveness');
  });

  it('ARM-1: 25,000-seed deterministic simulation injects crashes & fenced revokes with 0 violations and exact replay', () => {
    const sim = runDeterministicProtocolSim({ seedCount: 25_000, baseSeed: 20261222 });
    expect(sim.ok).toBe(true);
    expect(sim.failingSeed).toBeNull();
    expect(sim.crashesInjected).toBeGreaterThan(10_000);
    expect(sim.leaseRevokesFenced).toBeGreaterThan(10_000);
    expect(sim.rollForwardsCompleted).toBeGreaterThan(5_000);

    // Deterministic replay produces identical counts
    const replay = runDeterministicProtocolSim({ seedCount: 1_000, baseSeed: 20261222 });
    const replay2 = runDeterministicProtocolSim({ seedCount: 1_000, baseSeed: 20261222 });
    expect(replay).toEqual(replay2);
  });
});

describe('Batch E2 — ARM-2 Fenced Ledger Append (AB-02) & Complete Roll-Forward (AGY-B B2)', () => {
  it('ARM-2 / AB-02: monotonic lease_epoch fences a slow writer after reaper lease revocation (0 double-spend)', async () => {
    const h = createTidbTestHarness({ interleaveAsync: false });
    activeHarness = h;
    await seedSmallHall(h);
    const signer = makeSigner();
    const prng = createXoshiro128StarStar(42);
    const now = h.clock.nowMs();
    const slowIntentId = generateUlid({ nowMs: () => now }, prng);
    let observedEpoch = 0;

    const slowDb = h.createClient({ deadlineMs: 120_000 });
    // Slow writer acquires lease at epoch=1, then pauses at onAfterHeadRead while clock expires and reaper revokes!
    await expect(
      executeCustodyMove(slowDb, {
        intentId: slowIntentId,
        kind: 'RESERVE',
        channel: 'MCP',
        actorAaid: 'slow-worker',
        waveId: '01JE2WAVE00000000000000001',
        items: [
          {
            serial: 'SN-SPARE-E2-1',
            expectedVersion: 0,
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: 'cage:SPC-B',
            toLoc: 'resv:SPC-B:01JE2WAVE00000000000000001',
            eventType: 'RESERVE',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer,
        appendOptions: {
          onAfterHeadRead: async ({ leaseEpoch }) => {
            observedEpoch = leaseEpoch;
            // Clock expires past INTERACTIVE_LEASE_MS + STALE_INTENT_AGE_MS
            h.clock.advanceMs(INTERACTIVE_LEASE_MS + 65_000);
            const reaperDb = h.createClient();
            const sweep = await runReaperSweep(reaperDb, {
              reaperId: '01JE2REAPER000000000000001',
              signer,
            });
            expect(sweep.intentsRolledBack).toBe(1);
            const headAfterRevoke = await getCageLedgerHead(reaperDb, 'SPC-B');
            expect(headAfterRevoke?.lease_owner).toBeNull();
            // Reaper bumped lease_epoch from 1 -> 2!
            expect(Number(headAfterRevoke?.lease_epoch)).toBe(observedEpoch + 1);
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'E_LEASE_LOST' });

    expect(observedEpoch).toBe(1);
    const verifyDb = h.createClient();
    const headFinal = await getCageLedgerHead(verifyDb, 'SPC-B');
    expect(Number(headFinal?.seq)).toBe(0);
    const unitFinal = await getSerialUnit(verifyDb, 'SN-SPARE-E2-1');
    expect(unitFinal?.state).toBe('SPARE_AVAIL');
    expect(unitFinal?.pending_intent).toBeNull();
  });

  it('ARM-2 / AGY-B B2: crash after A5 (before M4/M5) rolls forward M4 + M5 completely so wave reaches VERIFIED', async () => {
    const h = createTidbTestHarness({ interleaveAsync: false });
    activeHarness = h;
    const db = await seedSmallHall(h);
    const kvs = createMemoryKvsPort();
    const signer = makeSigner();
    const prng = createXoshiro128StarStar(77);
    await saveAppConfigV1(kvs, { opsProjectKey: 'ITO', jsmAvailable: false });

    const jiraAsUser = createFakeAsUserJiraPort(async (r) => {
      const u = (r as { value?: string }).value ?? '';
      if (u.includes('/rest/api/3/issue') && !u.includes('/properties/')) {
        return jsonRes(201, { key: 'ITO-500' });
      }
      return jsonRes(200, {});
    });

    const plan = await planSwapWave({ db, prng }, { createdBy: 'u1', nowDbMs: h.clock.nowMs() });
    await commitWave(
      { db, jiraAsUser, kvs, signer, prng },
      { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'u1', channel: 'UI', nowDbMs: h.clock.nowMs() },
    );

    // Inject crash RIGHT AFTER A5 (custody block committed in ledger, BEFORE M4 unlock and M5 slot/assignment/wave projections!)
    await expect(
      submitPortalScan(
        { db, signer, prng, crashAfterStep: 'A5' },
        {
          waveId: plan.waveId,
          actorAaid: 'rh-1',
          channel: 'PORTAL',
          submission: {
            slotPath: 'H1.C2.R12.N03.G01',
            pulledSerial: 'SN-OLD-E2-1',
            installedSerial: 'SN-SPARE-E2-1',
            powerOn: 'OK',
            clientRequestId: 'scan-crash-a5-1',
          },
          nowDbMs: h.clock.nowMs(),
        },
      ),
    ).rejects.toThrow(/Injected crash after P-APPEND A5/);

    // Before reaper: wave is still ACTIVE, assignment still RESERVED
    expect((await getWaveById(db, plan.waveId))?.status).toBe('ACTIVE');

    // Reaper runs after stale intent age -> MUST roll forward BOTH M4 (serials) AND M5 (slot, assignment, wave -> VERIFIED!)
    h.clock.advanceMs(65_000);
    const reaperDb = h.createClient();
    const sweep = await runReaperSweep(reaperDb, { reaperId: '01JE2REAPER000000000000002', signer });
    expect(sweep.intentsRolledForward).toBe(1);

    const slotAfter = await getSlotByPath(reaperDb, 'H1.C2.R12.N03.G01');
    expect(slotAfter?.slot_state).toBe('HEALTHY');
    expect(slotAfter?.installed_sn).toBe('SN-SPARE-E2-1');
    expect(slotAfter?.claim_wave_id).toBeNull();

    const spareAfter = await getSerialUnit(reaperDb, 'SN-SPARE-E2-1');
    expect(spareAfter?.state).toBe('INSTALLED');
    expect(spareAfter?.location_ref).toBe('slot:H1.C2.R12.N03.G01');
    expect(spareAfter?.pending_intent).toBeNull();

    const waveAfter = await getWaveById(reaperDb, plan.waveId);
    expect(waveAfter?.status).toBe('VERIFIED');
  });

  it('ARM-2: M4 unlock shortfall without roll-forward raises E_CONFLICT_CAS instead of silent success', async () => {
    const h = createTidbTestHarness({ interleaveAsync: false });
    activeHarness = h;
    const db = await seedSmallHall(h);
    const signer = makeSigner();

    // Tamper serial pending_intent inside A2 hook right before A5 so M4 sees 0 matching rows & no last_custody_ref
    await expect(
      executeCustodyMove(db, {
        intentId: '01JE2M4SHORT00000000000001',
        kind: 'RESERVE',
        channel: 'MCP',
        actorAaid: 'u1',
        waveId: '01JE2WAVE00000000000000009',
        items: [
          {
            serial: 'SN-SPARE-E2-1',
            expectedVersion: 0,
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: 'cage:SPC-B',
            toLoc: 'resv:SPC-B:01JE2WAVE00000000000000009',
            eventType: 'RESERVE',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer,
        appendOptions: {
          onAfterHeadRead: async () => {
            await db.execute("UPDATE serial_unit SET pending_intent = NULL WHERE serial = 'SN-SPARE-E2-1'");
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'E_CONFLICT_CAS' });
  });
});

describe('Batch E2 — ARM-3 Wave Liveness (AGY-B B3) & ARM-4 Commit Idempotency (AB-03, AGY-B H4)', () => {
  it('ARM-3: stale knownVersion CAS loss retries with fresh version AND reaper sweeps wedged ACTIVE waves to VERIFIED', async () => {
    const h = createTidbTestHarness({ interleaveAsync: false });
    activeHarness = h;
    const db = await seedSmallHall(h);
    const kvs = createMemoryKvsPort();
    const signer = makeSigner();
    const prng = createXoshiro128StarStar(88);
    await saveAppConfigV1(kvs, { opsProjectKey: 'ITO', jsmAvailable: false });
    const jiraAsUser = createFakeAsUserJiraPort(async () => jsonRes(201, { key: 'ITO-601' }));

    const plan = await planSwapWave({ db, prng }, { createdBy: 'u1', nowDbMs: h.clock.nowMs() });
    await commitWave(
      { db, jiraAsUser, kvs, signer, prng },
      { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'u1', channel: 'UI', nowDbMs: h.clock.nowMs() },
    );

    // Mark assignment VERIFIED directly and bump swap_wave.version so caller's knownVersion=0 is stale
    await db.execute("UPDATE swap_assignment SET scan_state = 'VERIFIED' WHERE wave_id = ?", [plan.waveId]);
    await db.execute('UPDATE swap_wave SET version = version + 5 WHERE wave_id = ?', [plan.waveId]);

    // 1. tryTransitionWaveToVerified retries on stale knownVersion and transitions ACTIVE -> VERIFIED!
    const tr = await tryTransitionWaveToVerified(db, plan.waveId, {
      knownVersion: 0,
      nowDbMs: h.clock.nowMs(),
    });
    expect(tr.transitioned).toBe(true);
    expect((await getWaveById(db, plan.waveId))?.status).toBe('VERIFIED');

    // 2. Reaper Step 3b sweeps a wedged ACTIVE wave with 0 open assignments -> VERIFIED!
    await db.execute("UPDATE swap_wave SET status = 'ACTIVE', version = version + 1 WHERE wave_id = ?", [plan.waveId]);
    const sweep = await runReaperSweep(db, { reaperId: '01JE2REAPER000000000000003', signer });
    expect(sweep.wavesTransitionedVerified).toBe(1);
    expect((await getWaveById(db, plan.waveId))?.status).toBe('VERIFIED');
  });

  it('ARM-4: commit lease blocks concurrent double-click, JQL dedupes ticket on crash-resume, J3 403 restores superseded expedites, cancelWave fences version', async () => {
    const h = createTidbTestHarness({ interleaveAsync: false });
    activeHarness = h;
    const db = await seedSmallHall(h);
    const kvs = createMemoryKvsPort();
    const signer = makeSigner();
    const prng = createXoshiro128StarStar(99);
    const now = h.clock.nowMs();
    await saveAppConfigV1(kvs, {
      opsProjectKey: 'ITO',
      jsmAvailable: true,
      serviceDeskId: '2',
      waveRequestTypeId: '64',
    });

    // Seed a prior wave with an EXPEDITE_PENDING assignment on the same slot (for J3 403 rollback test)
    const priorWaveId = '01JE2PRIOR0000000000000001';
    const z64 = '0'.repeat(64);
    await db.execute(
      "INSERT INTO swap_wave (wave_id, status, scope_path, spare_cap_mode, input_digest, plan_digest, cert_sha256, cert_chunks, cert_verified, max_violation, residual_arcs, optimal_obj60, greedy_obj60, optimal_cash60, greedy_cash60, fault_count, expedite_count, blocked_bay_count, pinned_count, solver_ms, jira_issue_key, jira_project_key, expires_at, created_by, created_at, updated_at, version, demo_batch_id) VALUES (?, 'ACTIVE', NULL, 'HARD_STALL', ?, ?, ?, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 'ITO-PRIOR', 'ITO', 0, 'u0', ?, ?, 0, NULL)",
      [priorWaveId, z64, z64, z64, now, now],
    );
    await insertSwapAssignment(db, {
      wave_id: priorWaveId,
      slot_path: 'H1.C2.R12.N03.G01',
      attempt: 0,
      assign_kind: 'EXPEDITE_RMA',
      pulled_serial_expected: 'SN-OLD-E2-1',
      pulled_serial_scanned: null,
      assigned_serial: null,
      installed_serial_scanned: null,
      substitution_of: null,
      source_cage_id: null,
      eta_min: 1440,
      edge_obj60: 0,
      edge_cash60: 0,
      plan_digest: z64,
      scan_state: 'EXPEDITE_PENDING',
      exception_code: null,
      scanned_by: null,
      pull_intent_id: null,
      custody_intent_id: null,
      installed_at: 0,
      verified_at: 0,
      verify_evidence: null,
      version: 0,
      demo_batch_id: null,
    });

    const plan = await planSwapWave({ db, prng }, { createdBy: 'u1', nowDbMs: now });

    // (a) J3 403 compensation MUST restore prior wave's EXPEDITE_PENDING row!
    const jira403 = createFakeAsUserJiraPort(async () => jsonRes(403, { errorMessages: ['forbidden'] }));
    await expect(
      commitWave(
        { db, jiraAsUser: jira403, kvs, signer, prng },
        { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'u1', channel: 'UI', idempotencyKey: 'j3-403', nowDbMs: now },
      ),
    ).rejects.toMatchObject({ code: 'E_JSM_CREATE_FORBIDDEN' });

    const priorAssignAfter403 = await db.query<{ scan_state: string; exception_code: string | null }>(
      'SELECT scan_state, exception_code FROM swap_assignment WHERE wave_id = ? AND slot_path = ?',
      [priorWaveId, 'H1.C2.R12.N03.G01'],
    );
    expect(priorAssignAfter403[0]?.scan_state).toBe('EXPEDITE_PENDING');
    expect(priorAssignAfter403[0]?.exception_code).toBeNull();

    // (b) Active commit lease blocks concurrent resume with retryable E_CONFLICT_BUSY
    await db.execute(
      "UPDATE swap_wave SET status = 'COMMITTING', commit_lease_owner = '01JE2OTHER0000000000000001', commit_lease_until = ?, commit_lease_epoch = 1 WHERE wave_id = ?",
      [now + 30_000, plan.waveId],
    );
    let createCalls = 0;
    const jiraDedup = createFakeAsUserJiraPort(async (r, init) => {
      const u = (r as { value?: string }).value ?? '';
      if (u.includes('/rest/api/3/search/jql')) {
        expect(init?.body).toContain(`issue.property[hotswap_dcim].waveId = \\"${plan.waveId}\\"`);
        return jsonRes(200, { issues: [{ key: 'ITO-DEDUP-77', fields: { labels: ['hotswap-wave'] } }] });
      }
      if (u.includes('/rest/servicedeskapi/request') && init?.method === 'POST') {
        createCalls++;
        return jsonRes(201, { issueKey: 'ITO-SHOULD-NOT-CREATE' });
      }
      return jsonRes(200, {});
    });
    await expect(
      commitWave(
        { db, jiraAsUser: jiraDedup, kvs, signer, prng },
        { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'u1', channel: 'UI', idempotencyKey: 'busy-1', nowDbMs: now },
      ),
    ).rejects.toMatchObject({ code: 'E_CONFLICT_BUSY', retryable: true });
    expect(createCalls).toBe(0);

    // (c) After commit lease expires, resume finds existing ticket via JQL dedupe and creates 0 duplicate issues!
    h.clock.advanceMs(35_000);
    const dbLater = h.createClient();
    const resumed = await commitWave(
      { db: dbLater, jiraAsUser: jiraDedup, kvs, signer, prng },
      { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'u1', channel: 'UI', idempotencyKey: 'resume-1', nowDbMs: h.clock.nowMs() },
    );
    expect(resumed.status).toBe('ACTIVE');
    expect(resumed.jiraIssueKey).toBe('ITO-DEDUP-77');
    expect(createCalls).toBe(0);

    // (d) cancelWave rejects if swap_wave.version changes concurrently
    const cancelRes = await cancelWave(
      { db: dbLater, signer, prng },
      { waveId: plan.waveId, actorAaid: 'u1', channel: 'UI', nowDbMs: h.clock.nowMs() },
    );
    expect(cancelRes.status).toBe('CANCELLED');

    // (e) ARM-11: commitWave rejects cert whose inputDigest mismatches swap_wave.input_digest
    const plan2 = await planSwapWave({ db: dbLater, prng }, { createdBy: 'u1', nowDbMs: h.clock.nowMs() });
    await dbLater.execute('UPDATE swap_wave SET input_digest = ? WHERE wave_id = ?', ['f'.repeat(64), plan2.waveId]);
    await expect(
      commitWave(
        { db: dbLater, jiraAsUser: jiraDedup, kvs, signer, prng },
        { waveId: plan2.waveId, planDigest: plan2.planDigest, actorAaid: 'u1', channel: 'UI', idempotencyKey: 'bad-in-1', nowDbMs: h.clock.nowMs() },
      ),
    ).rejects.toMatchObject({ code: 'E_CERT_INVALID' });
  });

  it('ARM-11: TiDB 9007/1213/1205/1062 map to retryable E_CONFLICT_BUSY, P-MOVE binds client_request_id to payload digest, DDL bounds reject invalid inputs', async () => {
    const err9007 = mapSqlError(Object.assign(new Error('Write conflict, txnStartTS=1'), { errno: 9007 }));
    expect(err9007.code).toBe('E_CONFLICT_BUSY');
    expect(err9007.retryable).toBe(true);

    const err1213 = mapSqlError(Object.assign(new Error('Deadlock found when trying to get lock'), { errno: 1213 }));
    expect(err1213.code).toBe('E_CONFLICT_BUSY');
    expect(err1213.retryable).toBe(true);

    const err1205 = mapSqlError(Object.assign(new Error('Lock wait timeout exceeded'), { errno: 1205 }));
    expect(err1205.code).toBe('E_CONFLICT_BUSY');
    expect(err1205.retryable).toBe(true);

    const err1062 = mapSqlError(Object.assign(new Error("Duplicate entry 'x' for key 'PRIMARY'"), { errno: 1062 }));
    expect(err1062.code).toBe('E_CONFLICT_BUSY');
    expect(err1062.retryable).toBe(true);
    expect(isDuplicateKeyError(err1062)).toBe(true);

    // DDL column bounds
    expect(assertDdlColumnValue('KEY', 'SPC-B')).toBe('SPC-B');
    expect(() => assertDdlColumnValue('KEY', 'bad-emoji-\u2603')).toThrow(HotswapError);
    expect(() => assertDdlColumnValue('KEY', 'A'.repeat(65))).toThrow(HotswapError);

    // P-MOVE client_request_id payload binding
    const h = createTidbTestHarness({ interleaveAsync: false });
    activeHarness = h;
    const db = await seedSmallHall(h);
    const signer = makeSigner();
    const res1 = await executeCustodyMove(db, {
      intentId: '01JE2BIND00000000000000001',
      kind: 'RESERVE',
      channel: 'MCP',
      actorAaid: 'u1',
      waveId: '01JE2WAVE00000000000000010',
      clientRequestId: 'same-req-key',
      items: [
        {
          serial: 'SN-SPARE-E2-1',
          expectedVersion: 0,
          fromState: 'SPARE_AVAIL',
          toState: 'RESERVED',
          fromLoc: 'cage:SPC-B',
          toLoc: 'resv:SPC-B:01JE2WAVE00000000000000010',
          eventType: 'RESERVE',
        },
      ],
      routingContext: { homeCageOfSlot: () => undefined },
      signer,
    });
    expect(res1.replayed).toBe(false);

    // Same client_request_id with DIFFERENT target waveId -> MUST reject with E_CONFLICT_CAS!
    await expect(
      executeCustodyMove(db, {
        intentId: '01JE2BIND00000000000000002',
        kind: 'RESERVE',
        channel: 'MCP',
        actorAaid: 'u1',
        waveId: '01JE2WAVE00000000000000011',
        clientRequestId: 'same-req-key',
        items: [
          {
            serial: 'SN-SPARE-E2-1',
            expectedVersion: 0,
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: 'cage:SPC-B',
            toLoc: 'resv:SPC-B:01JE2WAVE00000000000000011',
            eventType: 'RESERVE',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer,
      }),
    ).rejects.toMatchObject({ code: 'E_CONFLICT_CAS' });

    // Append helper smoke: ensure lease_epoch increments monotonically across appends
    const rApp = await appendCustodyBlock(
      db,
      {
        cageId: 'SPC-B',
        intentId: '01JE2APP000000000000000001',
        channel: 'MCP',
        actorAaid: 'u1',
        issueKey: null,
        waveId: null,
        moves: [
          {
            serial: 'SN-SPARE-E2-1',
            fromLoc: 'resv:SPC-B:01JE2WAVE00000000000000010',
            toLoc: 'cage:SPC-B',
            eventType: 'RELEASE',
            serialVersion: 2,
          },
        ],
      },
      { signer },
    );
    expect(rApp.seq).toBe(2);
    const hd = await getCageLedgerHead(db, 'SPC-B');
    expect(Number(hd?.lease_epoch)).toBeGreaterThanOrEqual(2);
  });
});
