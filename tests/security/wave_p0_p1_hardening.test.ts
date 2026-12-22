/**
 * Wave P0 & P1 Hardening Regression Suite (Cold-Site Setup, Unlicensed Portal Customer,
 * Stage-B RMA Write Isolation, TiDB BIGINT/affectedRows Safeguards, MCP Context Isolation,
 * Validator Neutral-ALLOW & Ack Size Cap).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { AuthzSession } from '../../src/app/authz/authzService';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { HotswapError } from '../../src/contracts/errors';
import { UlidSchema } from '../../src/contracts/ids';
import { generateSeedWorld } from '../../src/core/seederModel';
import { acquireJobMutex, MIGRATE_MUTEX_KEY, renewJobMutex } from '../../src/db/governor';
import { insertRmaCase } from '../../src/db/rmaRepo';
import { composeMcpDeps } from '../../src/mcp/compose';
import { createFakeAsUserJiraPort, type JiraResponse } from '../../src/platform/jira/asUserPort';
import { createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { createMainResolverHandlers } from '../../src/resolvers/main';
import { handleNetboxAck } from '../../src/triggers/webtrigger';
import { validateSwapClosure } from '../../src/validators/swapClosure';
import { ensureSchemaReady, SCHEMA_V001_READY_KVS_KEY } from '../../src/workers/migrate';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

function jsonRes(status: number, body: unknown): JiraResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('Wave P0 & P1 Pre-Submission Hardening', () => {
  it('P0-1: manifest.yml declares unlicensedAccess: [customer, unlicensed] on portalRequestDetail', () => {
    const manifestPath = path.resolve(__dirname, '../../manifest.yml');
    const doc = parseYaml(fs.readFileSync(manifestPath, 'utf8')) as {
      modules?: { 'jiraServiceManagement:portalRequestDetail'?: Array<{ key?: string; unlicensedAccess?: string[] }> };
    };
    const portalMods = doc.modules?.['jiraServiceManagement:portalRequestDetail'] ?? [];
    expect(portalMods.length).toBe(1);
    expect(portalMods[0]?.unlicensedAccess).toEqual(['customer', 'unlicensed']);
  });

  it('P0-2: ensureSchemaReady probes demo_artifact (#41) and throws retryable E_CONFLICT_BUSY when locked', async () => {
    const h = await createTidbTestHarness();
    const db = h.createClient();
    const kvs = createMemoryKvsPort();
    // Simulate a partial migration where table #38 (`ui_event`) exists, but #41 (`demo_artifact`) is absent
    await db.executeDDL('DROP TABLE demo_artifact');
    // Hold the migrate lock from another worker
    const locked = await acquireJobMutex(db, MIGRATE_MUTEX_KEY, 'other-worker', 60_000);
    expect(locked).toBe(true);

    await expect(ensureSchemaReady(db, kvs, 'caller-2')).rejects.toMatchObject({
      code: 'E_CONFLICT_BUSY',
    });
    expect(await kvs.get(SCHEMA_V001_READY_KVS_KEY)).toBeUndefined();
    h.close();
  });

  it('P0-4: saveSetup rejects missing Jira project (404 -> E_VALIDATION) and auto-fills matching serviceDeskId', async () => {
    const h = await createTidbTestHarness();
    const db = h.createClient();
    const kvs = createMemoryKvsPort();

    const jiraAsUser = createFakeAsUserJiraPort(async (routeObj) => {
      const url = (routeObj as { value?: string }).value ?? String(routeObj);
      if (url.includes('/mypermissions')) {
        return jsonRes(200, {
          permissions: {
            BROWSE_PROJECTS: { havePermission: true },
            EDIT_ISSUES: { havePermission: true },
            ADMINISTER: { havePermission: true },
          },
        });
      }
      if (url.includes('/myself')) return jsonRes(200, { accountId: 'acc-admin' });
      if (url.includes('/rest/api/3/project/MISSING')) return jsonRes(404, { errorMessages: ['Not found'] });
      if (url.includes('/rest/api/3/project/OPS')) return jsonRes(200, { key: 'OPS', name: 'Operations' });
      if (url.includes('/rest/servicedeskapi/servicedesk')) {
        return jsonRes(200, { values: [{ id: '7', projectKey: 'OPS', projectName: 'Operations' }] });
      }
      return jsonRes(404, {});
    });

    const main = createMainResolverHandlers({ db, kvs, jiraAsUser });

    await expect(main.saveSetup({ payload: { opsProjectKey: 'MISSING' } })).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });

    const saved = await main.saveSetup({ payload: { opsProjectKey: 'OPS' } });
    expect(saved.ok).toBe(true);
    expect(saved.config.opsProjectKey).toBe('OPS');
    expect(saved.config.serviceDeskId).toBe('7');
    h.close();
  });

  it('P0-6 + C2: unlicensed portal customer succeeds via context.accountId when /myself returns 403; preview enforces Stage-B', async () => {
    const h = await createTidbTestHarness();
    const db = h.createClient();
    const kvs = createMemoryKvsPort();
    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', serviceDeskId: '7', jsmAvailable: true });
    await seedDemoWorld(
      { db },
      {
        seed: 20261222,
        profile: 'S',
        opsProjectKey: 'OPS',
        actorAaid: 'acc-admin',
        remoteHandsAaids: ['cust-unlicensed-1'],
        nowDbMs: 1_797_700_000_000,
      },
    );
    const waveId = '01HSWP06TEST00000000000001';
    const zeroSha = '0'.repeat(64);
    await db.execute(
      "INSERT INTO swap_wave (wave_id, status, scope_path, spare_cap_mode, input_digest, plan_digest, cert_sha256, cert_chunks, cert_verified, max_violation, residual_arcs, optimal_obj60, greedy_obj60, optimal_cash60, greedy_cash60, fault_count, expedite_count, blocked_bay_count, pinned_count, solver_ms, jira_issue_key, jira_project_key, expires_at, created_by, created_at, updated_at, version, demo_batch_id) VALUES (?, 'ACTIVE', NULL, 'HARD_STALL', ?, ?, ?, 0, 1, 0, 0, 100, 200, 100, 200, 1, 0, 0, 0, 1, 'OPS-501', 'OPS', 0, 'acc-admin', 1, 1, 0, NULL)",
      [waveId, zeroSha, zeroSha, zeroSha],
    );
    await db.execute(
      "INSERT INTO swap_assignment (wave_id, slot_path, attempt, assign_kind, pulled_serial_expected, pulled_serial_scanned, assigned_serial, installed_serial_scanned, substitution_of, source_cage_id, eta_min, edge_obj60, edge_cash60, plan_digest, scan_state, exception_code, scanned_by, pull_intent_id, custody_intent_id, installed_at, verified_at, verify_evidence, version, demo_batch_id) VALUES (?, 'H1.C1.R01.N01.G01', 0, 'SPARE', NULL, NULL, NULL, NULL, NULL, 'SPC-A', 10, 100, 100, ?, 'RESERVED', NULL, NULL, NULL, NULL, 0, 0, NULL, 0, NULL)",
      [waveId, zeroSha],
    );

    // 1. Unlicensed customer: /servicedeskapi/request returns 200, /myself returns 403 Forbidden!
    const customerJira = createFakeAsUserJiraPort(async (routeObj) => {
      const url = (routeObj as { value?: string }).value ?? String(routeObj);
      if (url.includes('/rest/servicedeskapi/request/OPS-501')) return jsonRes(200, { issueKey: 'OPS-501' });
      if (url.includes('/rest/api/3/myself')) return jsonRes(403, { errorMessages: ['Customer forbidden'] });
      return jsonRes(403, {});
    });
    const custAuthz = await new AuthzSession(customerJira, kvs).requirePortalAccess(
      db,
      'OPS-501',
      waveId,
      'cust-unlicensed-1',
    );
    expect(custAuthz.accountId).toBe('cust-unlicensed-1');
    expect(custAuthz.isLicensedAgentPreview).toBe(false);

    // 2. Licensed agent previewing WITHOUT Stage-B EDIT_ISSUES permission on cage's project -> denied!
    await db.execute("UPDATE spare_cage SET project_key = 'SEC' WHERE cage_id = 'SPC-A'");
    const restrictedAgentJira = createFakeAsUserJiraPort(async (routeObj) => {
      const url = (routeObj as { value?: string }).value ?? String(routeObj);
      if (url.includes('/rest/servicedeskapi/request/OPS-501')) return jsonRes(200, { issueKey: 'OPS-501' });
      if (url.includes('/rest/api/3/mypermissions')) {
        return jsonRes(200, { permissions: { EDIT_ISSUES: { havePermission: true } } });
      }
      if (url.includes('/rest/api/3/permissions/project')) {
        return jsonRes(200, { projects: [{ key: 'OPS' }] }); // Missing 'SEC'!
      }
      return jsonRes(200, { accountId: 'agent-no-sec' });
    });
    await expect(
      new AuthzSession(restrictedAgentJira, kvs).requirePortalAccess(db, 'OPS-501', waveId, 'agent-no-sec'),
    ).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });
    h.close();
  });

  it('P0-8: renewJobMutex strictly advances lease_until even within the same millisecond', async () => {
    const fixedNow = 1_797_700_000_000;
    const h = await createTidbTestHarness({ initialNowMs: fixedNow });
    const db = h.createClient();
    const acq = await acquireJobMutex(db, 'heavy', 'worker-1', 60_000);
    expect(acq).toBe(true);
    const before = await db.query<{ lease_until: number }>(
      "SELECT lease_until FROM job_mutex WHERE mutex_key = 'heavy'",
    );
    const renewed = await renewJobMutex(db, 'heavy', 'worker-1', 60_000);
    expect(renewed).toBe(true);
    const after = await db.query<{ lease_until: number }>(
      "SELECT lease_until FROM job_mutex WHERE mutex_key = 'heavy'",
    );
    expect(Number(after[0]!.lease_until)).toBeGreaterThan(Number(before[0]!.lease_until));
    h.close();
  });

  it('P0-9: seeded RMA ID satisfies UlidSchema', () => {
    const world = generateSeedWorld({
      seed: 20261222,
      profile: 'S',
      demoBatchId: '01HSWSEEDBATCH000000000001',
      nowMs: 1_797_700_000_000,
      opsProjectKey: 'OPS',
    });
    for (const r of world.rmaCases) {
      expect(UlidSchema.safeParse(r.rmaId).success).toBe(true);
    }
  });

  it('P0-10: RMA write resolvers enforce Stage-B and getIssuePanelData binds to trusted Forge context', async () => {
    const h = await createTidbTestHarness();
    const db = h.createClient();
    const kvs = createMemoryKvsPort();
    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: true });
    await seedDemoWorld(
      { db },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'acc-admin', nowDbMs: 1_797_700_000_000 },
    );
    // Restrict SPC-A to project 'SEC' and place a unit + RMA case in bench:SPC-A
    await db.execute("UPDATE spare_cage SET project_key = 'SEC' WHERE cage_id = 'SPC-A'");
    const secSerial = (
      await db.query<{ serial: string }>("SELECT serial FROM serial_unit WHERE location_ref = 'cage:SPC-A' LIMIT 1")
    )[0]!.serial;
    await db.execute("UPDATE serial_unit SET location_ref = 'bench:SPC-A', state = 'RMA_PENDING' WHERE serial = ?", [
      secSerial,
    ]);
    const secRmaId = '01HSWSECRMA000000000000001';
    await insertRmaCase(db, {
      rma_id: secRmaId,
      serial: secSerial,
      lineage_id: 'L-SEC-1',
      state: 'OPEN_BENCH',
      trigger_event_id: null,
      fault_axis: 'CARD_HW',
      oem_rma_ref: null,
      jira_issue_key: 'SEC-99',
      replacement_serial: null,
      opened_at: 1_797_700_000_000,
      updated_at: 1_797_700_000_000,
      closed_at: 0,
      demo_batch_id: null,
    });

    const opsOnlyJira = createFakeAsUserJiraPort(async (routeObj) => {
      const url = (routeObj as { value?: string }).value ?? String(routeObj);
      if (url.includes('/myself')) return jsonRes(200, { accountId: 'ops-user' });
      if (url.includes('/mypermissions')) {
        return jsonRes(200, {
          permissions: {
            BROWSE_PROJECTS: { havePermission: true },
            EDIT_ISSUES: { havePermission: true },
            ADMINISTER: { havePermission: false },
          },
        });
      }
      if (url.includes('/permissions/project')) {
        return jsonRes(200, { projects: [{ key: 'OPS' }] }); // NO 'SEC' access!
      }
      return jsonRes(200, {});
    });

    const main = createMainResolverHandlers({ db, kvs, jiraAsUser: opsOnlyJira });

    // Cross-cage RMA write MUST fail with E_AUTHZ_FORBIDDEN
    await expect(
      main.rmaTransition({ payload: { rmaId: secRmaId, event: 'BENCH_DIAG_FAIL' } }),
    ).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });

    // Cross-cage burn-in write MUST fail with E_AUTHZ_FORBIDDEN
    await expect(
      main.recordBurnIn({
        payload: {
          serial: secSerial,
          rmaId: secRmaId,
          diagJson: { DCGM_GPU_DIAG: { runtime_version: '3.3', test_categories: [] } },
          startedAtMs: 1_797_700_000_000,
        },
      }),
    ).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });

    // Cross-cage issue panel RMA read MUST fail with E_AUTHZ_FORBIDDEN AND ignore spoofed payload.issueKey
    await expect(
      main.getIssuePanelData({
        payload: { issueKey: 'OPS-999' },
        context: { extension: { issue: { key: 'SEC-99' } } },
      }),
    ).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });

    // Non-admin getValidatorHeartbeat MUST fail with E_AUTHZ_FORBIDDEN (AGY-C H1)
    await expect(main.getValidatorHeartbeat()).rejects.toBeInstanceOf(HotswapError);
    h.close();
  });

  it('P1-1 / AB-05 / AGY-B H1: MCP ignores Forge context, validator allows non-HOTSWAP, ack >190 KiB rejected as invalid', async () => {
    // P1-1: Forge invocation context passed as arg2 must NOT override composeMcpDeps
    const fakeForgeCtx = {
      cloudId: 'cloud-123',
      localId: 'local-123',
      moduleKey: 'mcp-lot-health',
      source: 'CONSOLE', // colliding key name!
    } as unknown as Parameters<typeof composeMcpDeps>[0];
    const composed = composeMcpDeps(fakeForgeCtx);
    expect(composed.source).toBe('MCP');

    // AB-05: Non-HOTSWAP issue returns neutral ALLOW even if app_config table (heartbeat write) is broken
    const h = await createTidbTestHarness();
    const db = h.createClient();
    await db.executeDDL('DROP TABLE app_config');
    const valRes = await validateSwapClosure({ issue: { key: 'UNRELATED-42' } }, { db });
    expect(valRes.result).toBe(true);
    h.close();

    // AGY-B H1: Oversized (>190 KiB) ACK fails fast with static 'invalid' (400), not 'busy' (503)
    const oversizedAck = await handleNetboxAck({
      body: 'x'.repeat(195_000),
      headers: {},
    });
    expect(oversizedAck.outputKey).toBe('invalid');
  });
});
