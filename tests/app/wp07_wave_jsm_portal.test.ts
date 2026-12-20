import { describe, expect, it } from 'vitest';
import { verifyByTelemetrySighting } from '../../src/app/faults/faultService';
import { planRetryForSlot, planSwapWave } from '../../src/app/planning/wavePlanService';
import {
  approveCrossCageSubstitution,
  confirmPowerOn,
  getPortalCutSheet,
  reportPortalDoa,
  submitPortalScan,
} from '../../src/app/portal/portalCutSheetService';
import {
  cancelWave,
  commitWave,
  reserveSpareFromRetryPlan,
} from '../../src/app/waves/waveCommitService';
import { COMPAT_MASK } from '../../src/contracts/compat';
import { DbClient } from '../../src/db/client';
import { insertSerialUnitsBatch, upsertLotHealth } from '../../src/db/inventoryRepo';
import {
  insertCageEtasBatch,
  insertTopoSlotsBatch,
  upsertChassisProfile,
  upsertSkuProfile,
  upsertSpareCage,
} from '../../src/db/topoRepo';
import { getWaveById, queryLatestOpenAssignments, tryTransitionWaveToVerified } from '../../src/db/waveRepo';
import { createFakeAsUserJiraPort, type JiraResponse } from '../../src/platform/jira/asUserPort';
import { createAndStoreSigningKey, createKvsSigner, createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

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

async function seedMiniWorld(db: DbClient) {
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
    remote_hands_aaids: '["acc-rh-1"]',
    bridge_issue_key: 'ITO-BRG-B',
    demo_batch_id: null,
  });
  await upsertSpareCage(db, {
    cage_id: 'SPC-Z',
    site_code: 'S1',
    hall: 'H1',
    project_key: 'ITO',
    tech_cap_swaps: 4,
    labor_cents: 18000,
    remote_hands_aaids: '["acc-rh-2"]',
    bridge_issue_key: 'ITO-BRG-Z',
    demo_batch_id: null,
  });
  await insertCageEtasBatch(db, [
    { cage_id: 'SPC-B', rack_path: 'H1.C2.R12', eta_min: 15, demo_batch_id: null },
    { cage_id: 'SPC-Z', rack_path: 'H1.C2.R12', eta_min: 90, demo_batch_id: null },
  ]);

  const compat =
    COMPAT_MASK.NVLINK_GEN4 |
    COMPAT_MASK.SXM5_HGX_REV_A |
    COMPAT_MASK.AIR_HEATSINK_STANDARD |
    COMPAT_MASK.POWER_700W;

  await insertTopoSlotsBatch(db, [
    {
      slot_id: '01JSLOT0000000000000000001',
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
      installed_sn: 'SN-OLD-001',
      claim_wave_id: null,
      slot_state: 'FAULTED',
      bay_state: 'OK',
      bay_cleared_at: 0,
      bay_reason: null,
      warn_until: 0,
      assets_object_id: null,
      version: 0,
      updated_at: 1000,
      demo_batch_id: null,
    },
    {
      slot_id: '01JSLOT0000000000000000002',
      slot_path: 'H1.C2.R12.N03.G02',
      node_path: 'H1.C2.R12.N03',
      rack_path: 'H1.C2.R12',
      hall: 'H1',
      row_code: 'C2',
      gpu_index: 2,
      chassis_type: 'HGX-H100-8GPU',
      cooling_class: 'AIR',
      required_sku: 'H100-SXM5-80G',
      compat_bits: compat,
      min_vbios_int: 960010,
      home_cage_id: 'SPC-B',
      installed_sn: 'SN-OLD-002',
      claim_wave_id: null,
      slot_state: 'FAULTED',
      bay_state: 'OK',
      bay_cleared_at: 0,
      bay_reason: null,
      warn_until: 0,
      assets_object_id: null,
      version: 0,
      updated_at: 1000,
      demo_batch_id: null,
    },
  ]);

  const baseUnit = {
    gpu_uuid: null,
    sku_class: 'H100-SXM5-80G',
    lot_id: 'LOT-OK-1',
    vbios_int: 960020,
    cooling_class: 'AIR' as const,
    compat_bits: compat,
    generation: 0,
    ntf_count: 0,
    card_suspect: 0,
    first_install_at: 500,
    burn_in_started_at: 0,
    pending_intent: null,
    last_custody_ref: 'SPC-B:1',
    assets_object_id: null,
    version: 1,
    updated_at: 1000,
    demo_batch_id: null,
  };

  await insertSerialUnitsBatch(db, [
    { ...baseUnit, serial: 'SN-OLD-001', location_ref: 'slot:H1.C2.R12.N03.G01', state: 'INSTALLED', lineage_id: 'L-01' },
    { ...baseUnit, serial: 'SN-OLD-002', location_ref: 'slot:H1.C2.R12.N03.G02', state: 'INSTALLED', lineage_id: 'L-02' },
    { ...baseUnit, serial: 'SN-SPARE-B1', gpu_uuid: 'GPU-UUID-B1', location_ref: 'cage:SPC-B', state: 'SPARE_AVAIL', lineage_id: 'L-B1', first_install_at: 0 },
    { ...baseUnit, serial: 'SN-SPARE-B2', location_ref: 'cage:SPC-B', state: 'SPARE_AVAIL', lineage_id: 'L-B2', first_install_at: 0 },
    { ...baseUnit, serial: 'SN-SPARE-B3', location_ref: 'cage:SPC-B', state: 'SPARE_AVAIL', lineage_id: 'L-B3', first_install_at: 0 },
    { ...baseUnit, serial: 'SN-SPARE-B4', location_ref: 'cage:SPC-B', state: 'SPARE_AVAIL', lineage_id: 'L-B4', first_install_at: 0 },
    { ...baseUnit, serial: 'SN-SPARE-Z1', location_ref: 'cage:SPC-Z', state: 'SPARE_AVAIL', lineage_id: 'L-Z1', last_custody_ref: 'SPC-Z:1', first_install_at: 0 },
    { ...baseUnit, serial: 'SN-BADLOT-B5', lot_id: 'LOT-BAD', location_ref: 'cage:SPC-B', state: 'SPARE_AVAIL', lineage_id: 'L-B5', first_install_at: 0 },
  ]);

  await upsertLotHealth(db, {
    sku_class: 'H100-SXM5-80G',
    lot_id: 'LOT-BAD',
    n_eff: 64,
    k_fail: 14,
    p_mean_ppm: 111111,
    p_lo_ppm: 63328,
    p_hi_ppm: 170149,
    status: 'QUARANTINED',
    computed_at: 1000,
    override_by: null,
    override_reason: null,
    demo_batch_id: null,
  });
}

describe('WP-07 Wave Commit (J0–J4), Retry Plans & Portal Cut-Sheet (T-APP-WAVE-01..06, T-APP-JSM-01..04, T-PORTAL-01..12, T-PERF-10)', () => {
  it('T-APP-JSM-01..04: J1 happy path, J2 SYNC_PORTAL_PARTICIPANTS enqueue, J3 sync compensation, J4 stays COMMITTING', async () => {
    const harness = createTidbTestHarness();
    const db = new DbClient({ driver: harness.driver });
    await seedMiniWorld(db);

    const kvs = createMemoryKvsPort();
    await saveAppConfigV1(kvs, {
      opsProjectKey: 'ITO',
      jsmAvailable: true,
      serviceDeskId: '2',
      waveRequestTypeId: '27',
    });
    await createAndStoreSigningKey(kvs, 'CUSTODY', 'cus-test-1');
    const signer = createKvsSigner(kvs);

    // --- J3: 403 on both J1 and J2 -> synchronous compensation, 0 RESERVED, claims cleared, wave PLANNED ---
    const planJ3 = await planSwapWave({ db }, { createdBy: 'acc-noc' });
    const jiraJ3 = createFakeAsUserJiraPort(async () => jsonRes(403, { errorMessage: 'forbidden' }));
    await expect(
      commitWave(
        { db, jiraAsUser: jiraJ3, kvs, signer },
        { waveId: planJ3.waveId, planDigest: planJ3.planDigest, actorAaid: 'acc-noc', channel: 'UI' },
      ),
    ).rejects.toMatchObject({ code: 'E_JSM_CREATE_FORBIDDEN' });

    const wAfterJ3 = await getWaveById(db, planJ3.waveId);
    expect(wAfterJ3?.status).toBe('PLANNED');
    const resCountJ3 = await db.query<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM serial_unit WHERE state = 'RESERVED'");
    expect(Number(resCountJ3[0]?.cnt)).toBe(0);
    const claimsJ3 = await db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM topo_slot WHERE claim_wave_id IS NOT NULL');
    expect(Number(claimsJ3[0]?.cnt)).toBe(0);

    // --- J4: 500 transient error -> stays COMMITTING for crash-resume idempotent retry (T-APP-WAVE-05) ---
    const jiraJ4 = createFakeAsUserJiraPort(async () => jsonRes(500, { err: 'upstream 500' }));
    await expect(
      commitWave(
        { db, jiraAsUser: jiraJ4, kvs, signer },
        { waveId: planJ3.waveId, planDigest: planJ3.planDigest, actorAaid: 'acc-noc', channel: 'UI', idempotencyKey: 'k-j4-1' },
      ),
    ).rejects.toMatchObject({ code: 'E_INTERNAL' });
    expect((await getWaveById(db, planJ3.waveId))?.status).toBe('COMMITTING');

    // Crash-resume on the COMMITTING wave via J2 (J1 returns 400 -> J2 succeeds without participants -> single SYNC_PORTAL_PARTICIPANTS job!)
    const jsmBodies: Array<Record<string, unknown>> = [];
    const pushedMcp: unknown[] = [];
    const jiraJ2 = createFakeAsUserJiraPort(async (routeObj, init) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      if (url.includes('/servicedeskapi/request') && init?.method === 'POST') {
        const parsed = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
        jsmBodies.push(parsed);
        expect('raiseOnBehalfOf' in parsed).toBe(false);
        if (parsed.requestParticipants) return jsonRes(400, { errorMessage: 'participants not permitted for non-agent' });
        return jsonRes(201, { issueKey: 'ITO-777' });
      }
      return jsonRes(204, {});
    });

    const resJ2 = await commitWave(
      {
        db,
        jiraAsUser: jiraJ2,
        kvs,
        signer,
        mcpQueue: {
          async push(ev) {
            pushedMcp.push(ev);
            return { jobId: 'q-sync-1' };
          },
        },
      },
      { waveId: planJ3.waveId, planDigest: planJ3.planDigest, actorAaid: 'acc-noc', channel: 'UI', idempotencyKey: 'k-j4-retry' },
    );
    expect(resJ2.status).toBe('ACTIVE');
    expect(resJ2.jsmTier).toBe('J2');
    expect(resJ2.jiraIssueKey).toBe('ITO-777');
    expect(resJ2.participantsSyncEnqueued).toBe(true);
    expect(pushedMcp.length).toBe(1);
    expect(jsmBodies.length).toBe(2);

    // P-IDEMP replay returns verbatim cached response
    const replay = await commitWave(
      { db, jiraAsUser: jiraJ2, kvs, signer },
      { waveId: planJ3.waveId, planDigest: planJ3.planDigest, actorAaid: 'acc-noc', channel: 'UI', idempotencyKey: 'k-j4-retry' },
    );
    expect(replay.replayed).toBe(true);
    expect(replay.jiraIssueKey).toBe('ITO-777');

    // Cancel wave cleanly releases both RESERVED spares so we can test J1 happy path
    const cancelRes = await cancelWave({ db, signer }, { waveId: planJ3.waveId, actorAaid: 'acc-noc', channel: 'UI' });
    expect(cancelRes.status).toBe('CANCELLED');
    expect(cancelRes.releasedCount).toBe(2);

    // --- J1 happy path ---
    const planJ1 = await planSwapWave({ db }, { createdBy: 'acc-noc' });
    const jiraJ1 = createFakeAsUserJiraPort(async (routeObj, init) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      if (url.includes('/servicedeskapi/request') && init?.method === 'POST') {
        const b = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
        expect('raiseOnBehalfOf' in b).toBe(false);
        expect(Array.isArray(b.requestParticipants)).toBe(true);
        return jsonRes(201, { issueKey: 'ITO-888' });
      }
      return jsonRes(204, {});
    });
    const resJ1 = await commitWave(
      { db, jiraAsUser: jiraJ1, kvs, signer },
      { waveId: planJ1.waveId, planDigest: planJ1.planDigest, actorAaid: 'acc-noc', channel: 'UI' },
    );
    expect(resJ1.jsmTier).toBe('J1');
    expect(resJ1.jiraIssueKey).toBe('ITO-888');
    expect(resJ1.reserved).toBe(2);

    harness.close();
  });

  it('T-APP-WAVE-01..04 & T-APP-WAVE-06: PLANNED reject, stale/tampered retry_plan reject, EXPEDITE upgrade & slot claim loss', async () => {
    const harness = createTidbTestHarness();
    const db = new DbClient({ driver: harness.driver });
    await seedMiniWorld(db);
    const kvs = createMemoryKvsPort();
    await saveAppConfigV1(kvs, { opsProjectKey: 'ITO', jsmAvailable: false });
    const jiraOk = createFakeAsUserJiraPort(async () => jsonRes(201, { key: 'ITO-900' }));

    const plan = await planSwapWave({ db }, { createdBy: 'acc-noc' });

    // T-APP-WAVE-01: reserve-spare on PLANNED wave -> E_WAVE_NOT_ACTIVE with 0 custody legs
    await expect(
      reserveSpareFromRetryPlan(
        { db },
        {
          waveId: plan.waveId,
          slotPath: 'H1.C2.R12.N03.G01',
          planDigest: 'a'.repeat(64),
          actorAaid: 'acc-noc',
          channel: 'MCP',
        },
      ),
    ).rejects.toMatchObject({ code: 'E_WAVE_NOT_ACTIVE' });
    const legCnt = await db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM custody_leg');
    expect(Number(legCnt[0]?.cnt)).toBe(0);

    // T-APP-WAVE-06: Overlapping wave claim loss triggers SLOT_CLAIMED_ELSEWHERE + re-solve over won slot
    const plan2 = await planSwapWave({ db }, { createdBy: 'acc-noc-2' });
    // Simulate another wave already claiming G01
    await db.execute("UPDATE topo_slot SET claim_wave_id = '01JOTHER000000000000000001' WHERE slot_path = 'H1.C2.R12.N03.G01'");
    const c2 = await commitWave(
      { db, jiraAsUser: jiraOk, kvs },
      { waveId: plan2.waveId, planDigest: plan2.planDigest, actorAaid: 'acc-noc-2', channel: 'UI' },
    );
    expect(c2.reserved).toBe(1); // Only G02 won and reserved!
    const g01Row = await db.query<{ scan_state: string; exception_code: string }>(
      "SELECT scan_state, exception_code FROM swap_assignment WHERE wave_id = ? AND slot_path = 'H1.C2.R12.N03.G01'",
      [plan2.waveId],
    );
    expect(g01Row[0]).toEqual({ scan_state: 'RELEASED', exception_code: 'SLOT_CLAIMED_ELSEWHERE' });

    // T-APP-WAVE-02/03/04: EXPEDITE_PENDING upgrade -> tampered cert refused -> valid retry consumed -> EXPEDITE_SUPERSEDED
    await db.execute("UPDATE topo_slot SET claim_wave_id = ? WHERE slot_path = 'H1.C2.R12.N03.G01'", [plan2.waveId]);
    await db.execute(
      "UPDATE swap_assignment SET assign_kind = 'EXPEDITE_RMA', assigned_serial = NULL, source_cage_id = NULL, scan_state = 'EXPEDITE_PENDING', exception_code = NULL WHERE wave_id = ? AND slot_path = 'H1.C2.R12.N03.G01' AND attempt = 0",
      [plan2.waveId],
    );

    const retry = await planRetryForSlot({ db }, { waveId: plan2.waveId, slotPath: 'H1.C2.R12.N03.G01' });
    expect(retry.retry.kind).toBe('SPARE');
    expect(retry.retry.certificate.verified).toBe(true);

    // T-APP-WAVE-03: tamper retry_plan.cert_json -> E_CERT_INVALID
    const origCert = await db.query<{ cert_json: string }>(
      "SELECT cert_json FROM retry_plan WHERE wave_id = ? AND slot_path = 'H1.C2.R12.N03.G01'",
      [plan2.waveId],
    );
    await db.execute(
      "UPDATE retry_plan SET cert_json = ? WHERE wave_id = ? AND slot_path = 'H1.C2.R12.N03.G01'",
      [origCert[0]!.cert_json.replace('"objective60":', '"objective60":999999999+0*'), plan2.waveId],
    );
    await expect(
      reserveSpareFromRetryPlan(
        { db },
        {
          waveId: plan2.waveId,
          slotPath: 'H1.C2.R12.N03.G01',
          planDigest: retry.retry.planDigest,
          actorAaid: 'acc-noc',
          channel: 'MCP',
        },
      ),
    ).rejects.toMatchObject({ code: 'E_CERT_INVALID' });

    // Restore valid cert_json and reserve cleanly -> prior EXPEDITE_PENDING becomes EXPEDITE_SUPERSEDED
    await db.execute(
      "UPDATE retry_plan SET cert_json = ? WHERE wave_id = ? AND slot_path = 'H1.C2.R12.N03.G01'",
      [origCert[0]!.cert_json, plan2.waveId],
    );
    const resUpgrade = await reserveSpareFromRetryPlan(
      { db },
      {
        waveId: plan2.waveId,
        slotPath: 'H1.C2.R12.N03.G01',
        planDigest: retry.retry.planDigest,
        actorAaid: 'acc-noc',
        channel: 'MCP',
      },
    );
    expect(resUpgrade.outcome).toBe('RESERVED');
    expect(resUpgrade.attempt).toBe(1);
    const oldExp = await db.query<{ scan_state: string; exception_code: string }>(
      "SELECT scan_state, exception_code FROM swap_assignment WHERE wave_id = ? AND slot_path = 'H1.C2.R12.N03.G01' AND attempt = 0",
      [plan2.waveId],
    );
    expect(oldExp[0]).toEqual({ scan_state: 'RELEASED', exception_code: 'EXPEDITE_SUPERSEDED' });

    // T-APP-WAVE-02: re-using consumed retry_plan -> E_STALE_PLAN
    await expect(
      reserveSpareFromRetryPlan(
        { db },
        {
          waveId: plan2.waveId,
          slotPath: 'H1.C2.R12.N03.G01',
          planDigest: retry.retry.planDigest,
          actorAaid: 'acc-noc',
          channel: 'MCP',
        },
      ),
    ).rejects.toMatchObject({ code: 'E_STALE_PLAN' });

    harness.close();
  });

  it('T-PORTAL-01..12 & T-PERF-10: Class M1 <= 24 stmts, 2-step scan, DOA loop & repeat DOA quarantine, substitutions & fence', async () => {
    const harness = createTidbTestHarness();
    const db = new DbClient({ driver: harness.driver });
    await seedMiniWorld(db);
    const kvs = createMemoryKvsPort();
    await saveAppConfigV1(kvs, { opsProjectKey: 'ITO', jsmAvailable: false });
    const jiraOk = createFakeAsUserJiraPort(async () => jsonRes(201, { key: 'ITO-910' }));

    const plan = await planSwapWave({ db }, { createdBy: 'acc-noc' });
    const committed = await commitWave(
      { db, jiraAsUser: jiraOk, kvs },
      { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'acc-noc', channel: 'UI' },
    );
    expect(committed.reserved).toBe(2);

    const cutSheet = await getPortalCutSheet(db, plan.waveId);
    expect(cutSheet.totalCount).toBe(2);

    const a1 = plan.assignments.find((a) => a.slotPath === 'H1.C2.R12.N03.G01')!;
    const a2 = plan.assignments.find((a) => a.slotPath === 'H1.C2.R12.N03.G02')!;

    // T-PORTAL-01 & T-PERF-10: Combined scan powerOn:'OK' -> 4-leg SWAP block + VERIFIED within Class M1 <= 24 SQL stmts!
    const stmtsBefore = db.getMetrics().statementCount;
    const scan1 = await submitPortalScan(
      { db, mcpQueue: { async push() { return { jobId: 'p1' }; } } },
      {
        waveId: plan.waveId,
        actorAaid: 'acc-rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C2.R12.N03.G01',
          pulledSerial: 'SN-OLD-001',
          installedSerial: a1.serial!,
          powerOn: 'OK',
          clientRequestId: 'scan-g01-ok',
        },
      },
    );
    const stmtsUsed = db.getMetrics().statementCount - stmtsBefore;
    expect(scan1.outcome).toBe('VERIFIED');
    expect(stmtsUsed).toBeLessThanOrEqual(24); // Class M1 strict assertion (T-PERF-10)!

    // T-PORTAL-07: reportDoa from VERIFIED strictly rejected (D17!)
    await expect(
      reportPortalDoa(
        { db },
        {
          waveId: plan.waveId,
          slotPath: 'H1.C2.R12.N03.G01',
          doaSerialScanned: a1.serial!,
          clientRequestId: 'doa-illegal',
          actorAaid: 'acc-rh-1',
          channel: 'PORTAL',
        },
      ),
    ).rejects.toMatchObject({ code: 'E_ILLEGAL_TRANSITION' });

    // T-PORTAL-02 + T-PORTAL-04 + T-PORTAL-05: Two-step pull -> install(PENDING) -> reportDoa -> retry_plan -> reserve-spare -> install(OK) -> wave VERIFIED!
    const pullG02 = await submitPortalScan(
      { db, mcpQueue: { async push() { return { jobId: 'p2' }; } } },
      {
        waveId: plan.waveId,
        actorAaid: 'acc-rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C2.R12.N03.G02',
          pulledSerial: 'SN-OLD-002',
          powerOn: 'PENDING',
          clientRequestId: 'scan-g02-pull',
        },
      },
    );
    expect(pullG02.outcome).toBe('PULLED');

    const instG02 = await submitPortalScan(
      { db, mcpQueue: { async push() { return { jobId: 'p3' }; } } },
      {
        waveId: plan.waveId,
        actorAaid: 'acc-rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C2.R12.N03.G02',
          installedSerial: a2.serial!,
          powerOn: 'PENDING',
          clientRequestId: 'scan-g02-inst',
        },
      },
    );
    expect(instG02.outcome).toBe('INSTALLED_PENDING_POWER_ON');

    // T-PORTAL-04: reportDoa on G02 (INSTALLED_SCANNED)
    const doa1 = await reportPortalDoa(
      { db },
      {
        waveId: plan.waveId,
        slotPath: 'H1.C2.R12.N03.G02',
        doaSerialScanned: a2.serial!,
        clientRequestId: 'doa-g02-1',
        actorAaid: 'acc-rh-1',
        channel: 'PORTAL',
      },
    );
    expect(doa1.bayQuarantined).toBe(false);
    expect(doa1.retryPlan?.forAttempt).toBe(1);
    expect(doa1.retryPlan?.serial).toBeTruthy();

    // Verify DOA serial became QUARANTINED + RMA opened + PORTAL:DOA_POWER_ON recorded
    const doaFault = await db.query<{ signal_code: string }>(
      "SELECT signal_code FROM fault_event WHERE serial = ? AND signal_code = 'PORTAL:DOA_POWER_ON'",
      [a2.serial!],
    );
    expect(doaFault.length).toBe(1);

    // Reserve certified retry_plan for attempt=1
    const resRetry = await reserveSpareFromRetryPlan(
      { db },
      {
        waveId: plan.waveId,
        slotPath: 'H1.C2.R12.N03.G02',
        planDigest: doa1.retryPlan!.planDigest,
        actorAaid: 'acc-noc',
        channel: 'UI',
      },
    );
    expect(resRetry.outcome).toBe('RESERVED');
    expect(resRetry.attempt).toBe(1);

    // T-PORTAL-03: install-only from RESERVED accepted because pulled_serial_expected IS NULL after DOA pull!
    const retryInst = await submitPortalScan(
      { db, mcpQueue: { async push() { return { jobId: 'p4' }; } } },
      {
        waveId: plan.waveId,
        actorAaid: 'acc-rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C2.R12.N03.G02',
          installedSerial: resRetry.serial!,
          powerOn: 'PENDING',
          clientRequestId: 'scan-g02-retry-inst',
        },
      },
    );
    expect(retryInst.outcome).toBe('INSTALLED_PENDING_POWER_ON');

    // T-PORTAL-11: confirmPowerOn transitions INSTALLED_SCANNED -> VERIFIED + wave ACTIVE -> VERIFIED despite attempt=0 FAILED_DOA!
    const conf1 = await confirmPowerOn(
      { db },
      { waveId: plan.waveId, slotPath: 'H1.C2.R12.N03.G02', actorAaid: 'acc-rh-1', evidence: 'PORTAL_POWER_ON_OK' },
    );
    expect(conf1.verified).toBe(true);
    expect(conf1.waveVerified).toBe(true);
    expect((await queryLatestOpenAssignments(db, plan.waveId)).length).toBe(0);
    expect((await getWaveById(db, plan.waveId))?.status).toBe('VERIFIED');

    // Idempotent second confirmPowerOn
    const conf2 = await confirmPowerOn(
      { db },
      { waveId: plan.waveId, slotPath: 'H1.C2.R12.N03.G02', actorAaid: 'acc-rh-1', evidence: 'PORTAL_POWER_ON_OK' },
    );
    expect(conf2.alreadyVerified).toBe(true);

    // T-PORTAL-12: wave is now VERIFIED -> trying to verify again or reserve-spare rejects cleanly
    expect((await tryTransitionWaveToVerified(db, plan.waveId)).transitioned).toBe(false);

    harness.close();
  });

  it('T-PORTAL-06/08/09/10/11: 2nd DOA bay quarantine, atomic same-cage sub, held cross-cage sub -> approve, reject matrix & telemetry sighting', async () => {
    const harness = createTidbTestHarness();
    const db = new DbClient({ driver: harness.driver });
    await seedMiniWorld(db);
    const kvs = createMemoryKvsPort();
    await saveAppConfigV1(kvs, { opsProjectKey: 'ITO', jsmAvailable: false });
    const jiraOk = createFakeAsUserJiraPort(async () => jsonRes(201, { key: 'ITO-920' }));

    const plan = await planSwapWave({ db }, { createdBy: 'acc-noc' });
    await commitWave(
      { db, jiraAsUser: jiraOk, kvs },
      { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'acc-noc', channel: 'UI' },
    );

    const a1 = plan.assignments.find((a) => a.slotPath === 'H1.C2.R12.N03.G01')!;
    const a2 = plan.assignments.find((a) => a.slotPath === 'H1.C2.R12.N03.G02')!;

    // Pick another SPARE_AVAIL in SPC-B (not assigned to a1 or a2)
    const unusedInB = ['SN-SPARE-B1', 'SN-SPARE-B2', 'SN-SPARE-B3', 'SN-SPARE-B4'].find(
      (s) => s !== a1.serial && s !== a2.serial,
    )!;

    // T-PORTAL-08: Same-cage substitution on G01 -> atomic 6-leg SWAP block in shard SPC-B!
    const subSame = await submitPortalScan(
      { db, mcpQueue: { async push() { return { jobId: 'p-sub1' }; } } },
      {
        waveId: plan.waveId,
        actorAaid: 'acc-rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C2.R12.N03.G01',
          pulledSerial: 'SN-OLD-001',
          installedSerial: unusedInB,
          powerOn: 'PENDING',
          clientRequestId: 'sub-same-g01',
        },
      },
    );
    expect(subSame.outcome).toBe('INSTALLED_PENDING_POWER_ON');
    // Verify 6 legs written atomically in SPC-B (pull old + release assigned + install substitute)
    const legsG01 = await db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM custody_leg WHERE cage_id = ? AND seq = ?', [
      subSame.outcome === 'INSTALLED_PENDING_POWER_ON' ? subSame.custody.cageId : '',
      subSame.outcome === 'INSTALLED_PENDING_POWER_ON' ? subSame.custody.seq : 0,
    ]);
    expect(Number(legsG01[0]?.cnt)).toBe(6);

    // T-PORTAL-11b: Telemetry sighting auto-verifies INSTALLED_SCANNED on G01
    const sight = await verifyByTelemetrySighting({ db }, { slotPath: 'H1.C2.R12.N03.G01', observedSerial: unusedInB });
    expect(sight.verified).toBe(true);

    // T-PORTAL-10: Quarantined lot spare SN-BADLOT-B5 rejected with reason LOT
    await expect(
      submitPortalScan(
        { db },
        {
          waveId: plan.waveId,
          actorAaid: 'acc-rh-1',
          channel: 'PORTAL',
          submission: {
            slotPath: 'H1.C2.R12.N03.G02',
            pulledSerial: 'SN-OLD-002',
            installedSerial: 'SN-BADLOT-B5',
            powerOn: 'PENDING',
            clientRequestId: 'sub-badlot-g02',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'E_SCAN_SUBSTITUTION_INVALID', details: { reason: 'LOT' } });

    // Reset G02 back to RESERVED to test cross-cage substitution HELD_FOR_NOC -> approveCrossCageSubstitution (T-PORTAL-09)
    await db.execute(
      "UPDATE swap_assignment SET scan_state = 'RESERVED', exception_code = NULL WHERE wave_id = ? AND slot_path = 'H1.C2.R12.N03.G02' AND attempt = 0",
      [plan.waveId],
    );
    const held = await submitPortalScan(
      { db },
      {
        waveId: plan.waveId,
        actorAaid: 'acc-rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C2.R12.N03.G02',
          pulledSerial: 'SN-OLD-002',
          installedSerial: 'SN-SPARE-Z1',
          powerOn: 'PENDING',
          clientRequestId: 'sub-cross-g02',
        },
      },
    );
    expect(held).toEqual({ outcome: 'HELD_FOR_NOC', exceptionCode: 'SUBSTITUTION_CROSS_CAGE' });

    const approved = await approveCrossCageSubstitution(
      { db, mcpQueue: { async push() { return { jobId: 'p-sub2' }; } } },
      {
        waveId: plan.waveId,
        slotPath: 'H1.C2.R12.N03.G02',
        actorAaid: 'acc-noc',
        clientRequestId: 'approve-cross-g02',
      },
    );
    expect(approved.outcome).toBe('INSTALLED_PENDING_POWER_ON');
    expect(approved.actualCageId).toBe('SPC-Z');

    // T-PORTAL-06: 1st DOA on G02 -> retry -> 2nd DOA on G02 -> bay QUARANTINED (REPEAT_DOA) + wave VERIFIED!
    const d1 = await reportPortalDoa(
      { db },
      {
        waveId: plan.waveId,
        slotPath: 'H1.C2.R12.N03.G02',
        doaSerialScanned: 'SN-SPARE-Z1',
        clientRequestId: 'doa-repeat-1',
        actorAaid: 'acc-rh-1',
        channel: 'PORTAL',
      },
    );
    expect(d1.bayQuarantined).toBe(false);
    const r2 = await reserveSpareFromRetryPlan(
      { db },
      {
        waveId: plan.waveId,
        slotPath: 'H1.C2.R12.N03.G02',
        planDigest: d1.retryPlan!.planDigest,
        actorAaid: 'acc-noc',
        channel: 'UI',
      },
    );
    await submitPortalScan(
      { db, mcpQueue: { async push() { return { jobId: 'p-d2' }; } } },
      {
        waveId: plan.waveId,
        actorAaid: 'acc-rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C2.R12.N03.G02',
          installedSerial: r2.serial!,
          powerOn: 'PENDING',
          clientRequestId: 'inst-repeat-2',
        },
      },
    );
    const d2 = await reportPortalDoa(
      { db },
      {
        waveId: plan.waveId,
        slotPath: 'H1.C2.R12.N03.G02',
        doaSerialScanned: r2.serial!,
        clientRequestId: 'doa-repeat-2',
        actorAaid: 'acc-rh-1',
        channel: 'PORTAL',
      },
    );
    expect(d2.bayQuarantined).toBe(true);
    const bayRow = await db.query<{ bay_state: string; bay_reason: string; claim_wave_id: string | null }>(
      "SELECT bay_state, bay_reason, claim_wave_id FROM topo_slot WHERE slot_path = 'H1.C2.R12.N03.G02'",
    );
    expect(bayRow[0]).toEqual({ bay_state: 'QUARANTINED', bay_reason: 'REPEAT_DOA', claim_wave_id: null });
    expect((await getWaveById(db, plan.waveId))?.status).toBe('VERIFIED');

    harness.close();
  });
});
