/**
 * WP-09 Main & Portal Resolver Tests (`TB-2`, `TB-3`, `T-SEC-01..25`, `04` §5.11, `05` §6.3/§6.9/§6.10, `06` §7.2).
 */
import { describe, expect, it } from 'vitest';
import { HotswapError } from '../../src/contracts/errors';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { generateUlid } from '../../src/core/ulid';
import { planSwapWave } from '../../src/app/planning/wavePlanService';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { adminRotateHmacKey, adminRotateSigningKey } from '../../src/app/setup/setupService';
import { commitWave } from '../../src/app/waves/waveCommitService';
import { createFakeAsAppJiraPort } from '../../src/platform/jira/asAppPort';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import { createKvsSigner, createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { createQueuePort, type QueueEventEnvelope } from '../../src/platform/queue';
import { RealtimePublisher } from '../../src/platform/realtime';
import { createMainResolverHandlers } from '../../src/resolvers/main';
import { createPortalResolverHandlers } from '../../src/resolvers/portal';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

function makePrng(seed = 5555) {
  const rng = createXoshiro128StarStar(seed);
  return { nextU32: () => rng.nextU32() };
}

function makeJiraDouble(opts: {
  accountId: string;
  browse?: boolean;
  edit?: boolean;
  admin?: boolean;
  permittedProjects?: string[];
  portalAccessStatus?: number;
  createdIssueKey?: string;
}) {
  const handler = async (pathWithQuery: { value?: string } | unknown, init?: { method?: string; body?: string }) => {
    const url =
      typeof pathWithQuery === 'object' && pathWithQuery !== null && 'value' in pathWithQuery
        ? String((pathWithQuery as { value: string }).value)
        : String(pathWithQuery);
    const method = init?.method ?? 'GET';

    if (url.includes('/rest/api/3/mypermissions')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          permissions: {
            BROWSE_PROJECTS: { havePermission: opts.browse ?? true },
            EDIT_ISSUES: { havePermission: opts.edit ?? true },
            ADMINISTER: { havePermission: opts.admin ?? false },
          },
        }),
        text: async () => '{}',
      };
    }
    if (url.includes('/rest/api/3/myself')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ accountId: opts.accountId }),
        text: async () => '{}',
      };
    }
    if (url.includes('/rest/api/3/permissions/project')) {
      const list = opts.permittedProjects ?? ['OPS'];
      return {
        ok: true,
        status: 200,
        json: async () => ({ projects: list.map((key) => ({ key })) }),
        text: async () => '{}',
      };
    }
    if (url.includes('/rest/servicedeskapi/request/') && method === 'GET') {
      const st = opts.portalAccessStatus ?? 200;
      return {
        ok: st >= 200 && st < 300,
        status: st,
        json: async () => ({ issueKey: opts.createdIssueKey ?? 'OPS-601' }),
        text: async () => '{}',
      };
    }
    if (url.endsWith('/rest/servicedeskapi/request') && method === 'POST') {
      return {
        ok: true,
        status: 201,
        json: async () => ({ issueKey: opts.createdIssueKey ?? 'OPS-601' }),
        text: async () => JSON.stringify({ issueKey: opts.createdIssueKey ?? 'OPS-601' }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };

  return {
    asUser: createFakeAsUserJiraPort(handler as Parameters<typeof createFakeAsUserJiraPort>[0]),
    asApp: createFakeAsAppJiraPort(handler as Parameters<typeof createFakeAsAppJiraPort>[0]),
  };
}

describe('WP-09: Main & Portal Resolvers (TB-2 / TB-3 Isolation, Packed Rack Wall, RBAC, Zero Secret Leakage)', () => {
  it('enforces Portal TB-3 waveCages authz, request-scoped privacy, and full portal scan -> powerOn -> VERIFIED flow (T-SEC-24)', async () => {
    const now = 1_766_800_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const prng = makePrng(6666);
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);
    const signer = createKvsSigner(kvs);

    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: true, serviceDeskId: '2', waveRequestTypeId: '64' });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin-1', nowDbMs: now });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin-1', nowDbMs: now });

    await seedDemoWorld(
      { db: db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin-1', remoteHandsAaids: ['rh-allowed'], nowDbMs: now },
    );

    const faultedSlot = (
      await db.query<{ slot_path: string }>(
        "SELECT slot_path FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 1",
      )
    )[0]!.slot_path;
    const plan = await planSwapWave(
      { db: db, realtime, prng },
      { scopePath: faultedSlot, createdBy: 'admin-1', nowDbMs: now },
    );
    const jiraAgent = makeJiraDouble({ accountId: 'admin-1', browse: true, edit: true, admin: true });
    await commitWave(
      {
        db: db,
        jiraAsUser: jiraAgent.asUser,
        kvs,
        signer,
        realtime,
        prng,
        mcpQueue: { push: async () => ({ jobId: 'q' }) },
      },
      { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now },
    );

    // 1. Missing portal request key -> E_NOT_FOUND
    const portalNoCtx = createPortalResolverHandlers({ db: db, jiraAsUser: jiraAgent.asUser, kvs, signer, realtime, prng, nowMs: () => now });
    await expect(portalNoCtx.getCutSheet({ context: {} })).rejects.toMatchObject({ code: 'E_NOT_FOUND' });

    // 2. Customer with JSM 403 -> E_PORTAL_FORBIDDEN
    const jiraNoJsm = makeJiraDouble({ accountId: 'rh-allowed', browse: false, edit: false, portalAccessStatus: 403 });
    const portal403 = createPortalResolverHandlers({ db: db, jiraAsUser: jiraNoJsm.asUser, kvs, signer, realtime, prng, nowMs: () => now });
    await expect(portal403.getCutSheet({ context: { extension: { request: { key: 'OPS-601' } } } })).rejects.toMatchObject({
      code: 'E_PORTAL_FORBIDDEN',
    });

    // 3. Customer with JSM 200 but NOT in waveRemoteHands(W) and lacking EDIT_ISSUES -> E_PORTAL_FORBIDDEN (T-SEC-24)
    const jiraStranger = makeJiraDouble({ accountId: 'rh-stranger', browse: false, edit: false, portalAccessStatus: 200 });
    const portalStranger = createPortalResolverHandlers({ db: db, jiraAsUser: jiraStranger.asUser, kvs, signer, realtime, prng, nowMs: () => now });
    await expect(portalStranger.getCutSheet({ context: { extension: { request: { key: 'OPS-601' } } } })).rejects.toMatchObject({
      code: 'E_PORTAL_FORBIDDEN',
    });

    // 4. Legitimate unlicensed portal remote-hands customer -> sees ONLY request-scoped cut-sheet & executes scan + power-on!
    const jiraRh = makeJiraDouble({ accountId: 'rh-allowed', browse: false, edit: false, portalAccessStatus: 200 });
    const portalRh = createPortalResolverHandlers({
      db: db,
      jiraAsUser: jiraRh.asUser,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => now,
      mcpQueue: { push: async () => ({ jobId: 'q' }) },
    });
    const ctx = { extension: { request: { key: 'OPS-601' } } };
    const sheet = await portalRh.getCutSheet({ context: ctx });
    expect(sheet.ok).toBe(true);
    expect(sheet.waveId).toBe(plan.waveId);
    expect(sheet.isLicensedAgentPreview).toBe(false);
    expect(sheet.assignments).toHaveLength(1);
    // Privacy: no fleet KPIs or full fleet serial tables leaked
    expect('kpi' in sheet).toBe(false);
    expect('cellsBase64' in sheet).toBe(false);

    const assign0 = (
      await db.query<{ pulled_serial_expected: string | null; assigned_serial: string }>(
        'SELECT pulled_serial_expected, assigned_serial FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND attempt = 0',
        [plan.waveId, faultedSlot],
      )
    )[0]!;

    const scanRes = await portalRh.submitScan({
      context: ctx,
      payload: {
        slotPath: faultedSlot,
        ...(assign0.pulled_serial_expected ? { pulledSerial: assign0.pulled_serial_expected } : {}),
        installedSerial: assign0.assigned_serial,
        powerOn: 'PENDING',
        clientRequestId: 'portal-req-1',
      },
    });
    expect(scanRes.outcome).toBe('INSTALLED_PENDING_POWER_ON');

    const pwrRes = await portalRh.confirmPowerOn({
      context: ctx,
      payload: { slotPath: faultedSlot, clientRequestId: 'portal-pwr-1' },
    });
    expect(pwrRes.verified).toBe(true);
    expect(pwrRes.waveVerified).toBe(true);

    // 5. Licensed agent previewing (`EDIT_ISSUES` on ops project) permitted with `isLicensedAgentPreview: true`
    const portalPreview = createPortalResolverHandlers({ db: db, jiraAsUser: jiraAgent.asUser, kvs, signer, realtime, prng, nowMs: () => now });
    const previewSheet = await portalPreview.getCutSheet({ context: ctx });
    expect(previewSheet.isLicensedAgentPreview).toBe(true);
    expect(previewSheet.status).toBe('VERIFIED');
  });

  it('validates packed getHallView (<= 64 KiB, exact 4-byte cells), NOC_SIMULATED channel, Admin RBAC & zero secret leakage', async () => {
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

    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: true, serviceDeskId: '2', waveRequestTypeId: '64' });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin-1', nowDbMs: now });
    await adminRotateSigningKey({ db: db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin-1', nowDbMs: now });
    const hmacRot = await adminRotateHmacKey({ db: db, kvs, prng }, { actorAaid: 'admin-1', nowDbMs: now });

    await seedDemoWorld(
      { db: db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin-1', nowDbMs: now },
    );

    const jiraNonAdmin = makeJiraDouble({ accountId: 'noc-1', browse: true, edit: true, admin: false });
    const jiraAdmin = makeJiraDouble({ accountId: 'admin-1', browse: true, edit: true, admin: true });

    const nonAdminMain = createMainResolverHandlers({
      db: db,
      jiraAsUser: jiraNonAdmin.asUser,
      jiraAsApp: jiraNonAdmin.asApp,
      kvs,
      signer,
      realtime,
      queue,
      prng,
      nowMs: () => now,
      getWebTriggerUrl: async (k) => `https://example.webtrigger.atlassian.app/${k}`,
    });

    const adminMain = createMainResolverHandlers({
      db: db,
      jiraAsUser: jiraAdmin.asUser,
      jiraAsApp: jiraAdmin.asApp,
      kvs,
      signer,
      realtime,
      queue,
      prng,
      nowMs: () => now,
      getWebTriggerUrl: async (k) => `https://example.webtrigger.atlassian.app/${k}`,
    });

    // 1. Non-admin rejected from ALL admin endpoints (T-SEC)
    await expect(nonAdminMain['admin.getSetup']()).rejects.toBeInstanceOf(HotswapError);
    await expect(nonAdminMain['admin.getSetup']()).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });
    await expect(nonAdminMain.rotateHmac()).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });
    await expect(nonAdminMain.rotateSigningKey({ payload: { purpose: 'CUSTODY' } })).rejects.toMatchObject({
      code: 'E_AUTHZ_FORBIDDEN',
    });
    await expect(nonAdminMain.seedDemo({ payload: { seed: 20261222, profile: 'S', clientRequestId: 's1' } })).rejects.toMatchObject({
      code: 'E_AUTHZ_FORBIDDEN',
    });

    // 2. Admin `admin.getSetup` returns public keys & webtrigger URLs, NEVER HMAC secret or private keys (`06` §7.2)
    const setupRes = await adminMain['admin.getSetup']();
    expect(setupRes.ok).toBe(true);
    const serializedSetup = JSON.stringify(setupRes);
    expect(serializedSetup).not.toContain(hmacRot.secretOnce);
    expect(serializedSetup).not.toContain('sk:custody');
    expect(serializedSetup).not.toContain('sk:bridge');
    expect(setupRes.webtriggerUrls.telemetryIngest).toContain('telemetry-ingest-wt');
    expect(setupRes.publicKeys.custody.length).toBeGreaterThanOrEqual(1);

    // 3. `getBootstrap` (incl. B7 `permissions.ADMINISTER`) & packed `getHallView` (2,048 GPUs <= 64 KiB, exact 4-byte binary cells)
    const boot = await nonAdminMain.getBootstrap();
    expect(boot.ok).toBe(true);
    expect(boot.configured).toBe(true);
    expect(boot.permissions?.ADMINISTER).toBe(false);
    expect(boot.kpi?.baysQuarantined).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(boot)).not.toContain(hmacRot.secretOnce);

    const adminBoot = await adminMain.getBootstrap();
    expect(adminBoot.permissions?.ADMINISTER).toBe(true);

    const hallView = await nonAdminMain.getHallView({ payload: { hall: 'H1' } });
    expect(hallView.ok).toBe(true);
    expect(hallView.slotCount).toBe(2048);
    expect(hallView.driftCodes?.length).toBe(2048);
    expect(hallView.faultAxisCodes?.length).toBe(2048);
    const decoded = Buffer.from(hallView.cells, 'base64');
    expect(decoded.byteLength).toBe(2048 * 4); // exact 4 bytes/cell (`05` §6.3)
    expect(Buffer.byteLength(JSON.stringify(hallView), 'utf8')).toBeLessThan(64 * 1024);
    expect(hallView.cages[0]?.techCapLabel).toContain('swaps per wave (admin-set)');

    // B4 regression: `domains` contains ONLY job domains (ZERO NVL-* pollution) and C4 last slot maps to `J-INF-C`
    expect(hallView.domains.every((d) => !d.startsWith('NVL-'))).toBe(true);
    let mappedJobCells = 0;
    for (let i = 0; i < hallView.slotCount; i++) {
      const domIdx = ((decoded[i * 4 + 2]! & 0x3f) << 8) | decoded[i * 4 + 3]!;
      if (domIdx > 0) mappedJobCells++;
    }
    expect(mappedJobCells).toBe(1920);
    const lastIdx = hallView.slotCount - 1;
    const lastDomIdx = ((decoded[lastIdx * 4 + 2]! & 0x3f) << 8) | decoded[lastIdx * 4 + 3]!;
    expect(hallView.domains[lastDomIdx]).toBe('J-INF-C');

    // M5 regression: parseLog oversized input returns E_INPUT_TOO_LARGE
    await expect(
      nonAdminMain.parseLog({ payload: { text: 'A'.repeat(262_145) } }),
    ).rejects.toMatchObject({ code: 'E_INPUT_TOO_LARGE' });

    // B5 regression: duplicate seedDemo coalesces and returns existing queued jobId without duplicate queue push
    const qBefore = pushed.length;
    const s1 = await adminMain.seedDemo({ payload: { seed: 20261222, profile: 'S', clientRequestId: 's-coal-1' } });
    const s2 = await adminMain.seedDemo({ payload: { seed: 20261222, profile: 'S', clientRequestId: 's-coal-2' } });
    expect(s1.coalesced).toBe(false);
    expect(s2.coalesced).toBe(true);
    expect(s2.jobId).toBe(s1.jobId);
    expect(pushed.length).toBe(qBefore + 1);

    // B7 regression: Stage-B cage authz enforced on getDriftRun (FILTER) & dismissFinding (REQUIRE_ALL)
    await db.execute("UPDATE spare_cage SET project_key = 'SEC' WHERE cage_id = 'SPC-B'");
    const restrictedJira = makeJiraDouble({
      accountId: 'restricted-noc',
      browse: true,
      edit: true,
      admin: false,
      permittedProjects: ['OPS'], // NO access to SEC / SPC-B!
    });
    const restrictedMain = createMainResolverHandlers({
      db: db,
      jiraAsUser: restrictedJira.asUser,
      jiraAsApp: restrictedJira.asApp,
      kvs,
      signer,
      realtime,
      queue,
      prng,
      nowMs: () => now,
    });
    const spcBSlot = (
      await db.query<{ slot_path: string }>("SELECT slot_path FROM topo_slot WHERE home_cage_id = 'SPC-B' LIMIT 1")
    )[0]!.slot_path;
    const runId = generateUlid({ nowMs: () => now }, prng);
    const findingId = generateUlid({ nowMs: () => now }, prng);
    const snapId = generateUlid({ nowMs: () => now }, prng);
    await db.execute(
      "INSERT INTO drift_run (run_id, netbox_snapshot_id, telemetry_snapshot_id, status, cursor_path, counts_json, started_at, finished_at, created_by, demo_batch_id) VALUES (?, ?, NULL, 'DONE', NULL, '{}', ?, ?, 'admin-1', NULL)",
      [runId, snapId, now, now],
    );
    await db.execute(
      "INSERT INTO drift_finding (finding_id, run_id, slot_path, ledger_sn, netbox_sn, telemetry_sn, t_covered, verdict, resolution, delta_id, created_at, demo_batch_id) VALUES (?, ?, ?, 'SN-1', 'SN-2', NULL, 0, 'UNRECORDED_SWAP', 'OPEN', NULL, ?, NULL)",
      [findingId, runId, spcBSlot, now],
    );
    const driftRes = await restrictedMain.getDriftRun({ payload: { runId } });
    expect(driftRes.findings).toHaveLength(0);
    expect(driftRes.filteredCages).toContain('SPC-B');
    await expect(
      restrictedMain.dismissFinding({ payload: { findingId, reason: 'unauthorized' } }),
    ).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });
    await db.execute("UPDATE spare_cage SET project_key = 'OPS' WHERE cage_id = 'SPC-B'");

    // 4. `getSlotDetail` exposes INV-15 `bayExplain` and `impactExplain`
    const firstFaultSlot = (
      await db.query<{ slot_path: string }>(
        "SELECT slot_path FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 1",
      )
    )[0]!.slot_path;
    const detail = await nonAdminMain.getSlotDetail({ payload: { slotPath: firstFaultSlot } });
    expect(detail.ok).toBe(true);
    expect(detail.bayExplain.formula.length).toBeGreaterThan(0);
    expect(detail.impactExplain.formula.length).toBeGreaterThan(0);

    // 5. `solve` -> `getCertChunk` -> `commitWave` -> `simulatePortalScan` records hashed `NOC_SIMULATED` channel (B8)
    const solved = await nonAdminMain.solve({ payload: { scopePath: firstFaultSlot, mode: 'HARD_STALL' } });
    expect(solved.ok).toBe(true);
    const waveId = (solved as { waveId: string }).waveId;
    const planDigest = (solved as { planDigest: string }).planDigest;

    const chunk0 = await nonAdminMain.getCertChunk({ payload: { waveId, n: 0 } });
    expect(chunk0.ok).toBe(true);
    expect(chunk0.body.length).toBeGreaterThan(10);

    const comm = await nonAdminMain.commitWave({
      payload: { waveId, planDigest, idempotencyKey: 'ui-cw-1' },
    });
    expect(comm.ok).toBe(true);

    const assign0 = (
      await db.query<{ pulled_serial_expected: string | null; assigned_serial: string }>(
        'SELECT pulled_serial_expected, assigned_serial FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND attempt = 0',
        [waveId, firstFaultSlot],
      )
    )[0]!;

    const sim = await nonAdminMain.simulatePortalScan({
      payload: {
        waveId,
        submission: {
          slotPath: firstFaultSlot,
          ...(assign0.pulled_serial_expected ? { pulledSerial: assign0.pulled_serial_expected } : {}),
          installedSerial: assign0.assigned_serial,
          powerOn: 'OK',
          clientRequestId: 'sim-req-1',
        },
      },
    });
    expect(sim.outcome).toBe('VERIFIED');

    const legs = await db.query<{ channel: string }>(
      "SELECT channel FROM custody_leg WHERE wave_id = ? AND event_type = 'SWAP_INSTALL'",
      [waveId],
    );
    expect(legs[0]?.channel).toBe('NOC_SIMULATED');

    const chainCheck = await nonAdminMain.verifyWaveChain({ payload: { waveId } });
    expect(chainCheck.verified).toBe(true);
  });
});
