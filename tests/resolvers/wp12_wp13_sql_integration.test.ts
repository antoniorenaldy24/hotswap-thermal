/**
 * WP-12 & WP-13 Real 41-Table SQL Integration & Security Tests (`B1–B10` Proof).
 *
 * Exercises the EXACT modified `main-resolver` and `portal-resolver` handlers against real 41-table SQLite/TiDB
 * seeded data (NO mocked SQL!), proving:
 * 1. `getPlan` queries real `retry_plan` columns (`serial`, `consumed_at`), joins `topo_slot` (`cooling_class`,
 *    `chassis_type`, `home_cage_id`), and returns `cageSignatures`.
 * 2. `listWaves` computes exact `verified_count`/`total_count` over latest attempts.
 * 3. `getIssuePanelData` returns `bridgeState` on Wave issues.
 * 4. `rmaTransition` rejects client-forged `burnInVerdict`/`diagLevel` bypass when DB only has `INCONCLUSIVE (level 2)`,
 *    and succeeds once `recordBurnIn` stores a real `level: 3` PASS diagnostic JSON.
 * 5. `parseLog` + `commitSignals` on the built-in `dmesg` sample (`PCI:0000:7b:00` + `nodeContext: 'H1.C2.R12.N03'`)
 *    resolves to `HERO_BAD_BAY_SLOT` (`H1.C2.R12.N03.G04`) and triggers Bad-Bay `QUARANTINED`.
 * 6. `getPortalCutSheet` returns `certSha256` + `chassisType`, and `reportException` succeeds after a pulled-serial mismatch.
 * 7. `getBridgeState` defaults to first bound cage bridge issue (returning `parts` sizes & `signatureState`) and
 *    `queueBridgePublish` enqueues coalesced `PUBLISH_PROPERTIES`.
 */
import { describe, expect, it } from 'vitest';
import { HERO_BAD_BAY_SLOT } from '../../src/core/seederModel';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { insertSigningKey } from '../../src/db/custodyRepo';
import { createFakeAsAppJiraPort } from '../../src/platform/jira/asAppPort';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import {
  createAndStoreSigningKey,
  createKvsSigner,
  createMemoryKvsPort,
  saveAppConfigV1,
} from '../../src/platform/kvs';
import { createQueuePort, type QueueEventEnvelope } from '../../src/platform/queue';
import { RealtimePublisher } from '../../src/platform/realtime';
import { createMainResolverHandlers } from '../../src/resolvers/main';
import { createPortalResolverHandlers } from '../../src/resolvers/portal';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

function makeFakeJiraPorts(propsStore: Map<string, unknown>, issueKeyRef = { next: 500 }) {
  const handler = async (pathWithQuery: unknown, init?: { method?: string; body?: string }) => {
    const url =
      typeof pathWithQuery === 'object' && pathWithQuery !== null && 'value' in pathWithQuery
        ? String((pathWithQuery as { value: string }).value)
        : String(pathWithQuery);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.includes('/rest/api/3/mypermissions')) {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          permissions: {
            BROWSE_PROJECTS: { havePermission: true },
            EDIT_ISSUES: { havePermission: true },
            ADMINISTER: { havePermission: true },
          },
        }),
        text: async () => '{}',
      };
    }
    if (url.includes('/rest/api/3/myself')) {
      return {
        status: 200,
        ok: true,
        json: async () => ({ accountId: 'acc-noc-1', displayName: 'NOC Admin' }),
        text: async () => '{}',
      };
    }
    if (url.includes('/rest/api/3/permissions/project')) {
      return {
        status: 200,
        ok: true,
        json: async () => ({ projects: [{ key: 'ITO' }] }),
        text: async () => '{}',
      };
    }
    if (method === 'POST' && (url.includes('/rest/servicedeskapi/request') || url.includes('/rest/api/3/issue'))) {
      const key = `ITO-${issueKeyRef.next++}`;
      return {
        status: 201,
        ok: true,
        json: async () => ({ issueKey: key, key }),
        text: async () => JSON.stringify({ key }),
      };
    }
    if (method === 'GET' && url.includes('/rest/servicedeskapi/request/')) {
      return {
        status: 200,
        ok: true,
        json: async () => ({ issueKey: url.split('/').pop() }),
        text: async () => '{}',
      };
    }
    const propMatch = /\/rest\/api\/3\/issue\/([^/]+)\/properties\/([^?]+)/.exec(url);
    if (propMatch) {
      const pk = `${propMatch[1]}:${propMatch[2]}`;
      if (method === 'GET') {
        const val = propsStore.get(pk);
        if (val === undefined) {
          return { status: 404, ok: false, json: async () => ({}), text: async () => '' };
        }
        return {
          status: 200,
          ok: true,
          json: async () => ({ value: val }),
          text: async () => JSON.stringify({ value: val }),
        };
      }
      if (method === 'PUT') {
        propsStore.set(pk, JSON.parse(init?.body ?? '{}'));
        return { status: 200, ok: true, json: async () => ({}), text: async () => '' };
      }
    }
    return { status: 200, ok: true, json: async () => ({}), text: async () => '{}' };
  };

  return {
    asUser: createFakeAsUserJiraPort(handler),
    asApp: createFakeAsAppJiraPort(handler),
  };
}

describe('WP-12 & WP-13 Real 41-Table SQL Integration Suite (B1–B10 Verification)', () => {
  it('verifies getPlan (retry_plan + topo_slot + cageSignatures), listWaves counts, IssuePanel bridgeState, RMA evidence enforcement, Hero Bad-Bay log sample, Portal mismatch->exception, and Bridge viewer parts', async () => {
    const now = 1_766_800_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const signer = createKvsSigner(kvs);
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);
    const propsStore = new Map<string, unknown>();
    const jira = makeFakeJiraPorts(propsStore);
    const queuedJobs: QueueEventEnvelope[] = [];
    const queue = createQueuePort({
      async push(events) {
        const list = Array.isArray(events) ? events : [events];
        queuedJobs.push(...list);
        return { jobId: `q-${queuedJobs.length}` };
      },
    });

    await saveAppConfigV1(kvs, { opsProjectKey: 'ITO', jsmAvailable: true });
    const cusKey = await createAndStoreSigningKey(kvs, 'CUSTODY', 'cus-int-01');
    const brgKey = await createAndStoreSigningKey(kvs, 'BRIDGE', 'brg-int-01');
    const nowDb = await db.nowDbMs();
    await insertSigningKey(db, {
      key_id: cusKey.keyId,
      purpose: 'CUSTODY',
      alg: 'Ed25519',
      public_key_b64: cusKey.publicKeySpkiB64Url,
      created_at: nowDb,
      retired_at: 0,
    });
    await insertSigningKey(db, {
      key_id: brgKey.keyId,
      purpose: 'BRIDGE',
      alg: 'Ed25519',
      public_key_b64: brgKey.publicKeySpkiB64Url,
      created_at: nowDb,
      retired_at: 0,
    });

    await seedDemoWorld(
      { db, signer },
      { seed: 20261222, profile: 'S', opsProjectKey: 'ITO', actorAaid: 'acc-noc-1' },
    );
    await db.execute("UPDATE spare_cage SET bridge_issue_key = 'ITO-90' WHERE cage_id = 'SPC-A'");

    const main = createMainResolverHandlers({
      db,
      kvs,
      signer,
      realtime,
      jiraAsUser: jira.asUser,
      jiraAsApp: jira.asApp,
      queue,
      nowMs: () => now,
    });

    const portal = createPortalResolverHandlers({
      db,
      kvs,
      signer,
      realtime,
      jiraAsUser: jira.asUser,
      nowMs: () => now,
    });

    // 1. B4: Built-in dmesg sample (PCI:0000:7b:00 + H1.C2.R12.N03) resolves to HERO_BAD_BAY_SLOT & triggers Bad-Bay QUARANTINED!
    const dmesgSample = `[184221.402110] NVRM: Xid (PCI:0000:7b:00): 79, pid='<unknown>', name=<unknown>, GPU has fallen off the bus.\n[184222.018944] NVRM: Xid (PCI:0000:7b:00): 13, pid=41982, name=pt_main_thread, Graphics Exception: ESR 0x404490=0x80000002`;
    const parsed = await main.parseLog({ payload: { text: dmesgSample, nodeContext: 'H1.C2.R12.N03' } });
    expect(parsed.signals.length).toBe(2);
    expect(parsed.signals[0]!.resolution.slotPath).toBe(HERO_BAD_BAY_SLOT);
    expect(parsed.signals[1]!.axis).toBe('APP_IGNORED');

    const committedLog = await main.commitSignals({
      payload: {
        signals: parsed.signals.map((s) => ({
          slotPath: s.resolution.slotPath,
          pciBusId: s.pciBusId,
          xidCode: s.xidCode,
          signalCode: s.signalCode,
          observedAt: s.observedAtMs,
          rawExcerpt: s.rawExcerpt,
        })),
        clientRequestId: 'log-int-1',
      },
    });
    expect(committedLog.transitions.some((t) => t.slotPath === HERO_BAD_BAY_SLOT && t.bay[1] === 'QUARANTINED')).toBe(
      true,
    );

    // 2. B1 + B5 + B8: Solve -> Commit Wave -> getPlan (with unconsumed retry_plan + topo_slot JOIN + cageSignatures), listWaves, getIssuePanelData
    const solved = (await main.solve({ payload: { mode: 'HARD_STALL' } })) as {
      ok: boolean;
      waveId: string;
      planDigest: string;
      assignments: Array<{ slotPath: string }>;
    };
    expect(solved.ok).toBe(true);
    const committed = await main.commitWave({
      payload: {
        waveId: solved.waveId,
        planDigest: solved.planDigest,
        clientRequestId: 'commit-int-1',
      },
    });
    const waveId = solved.waveId;
    const issueKey = String((committed as { jiraIssueKey: string }).jiraIssueKey);

    // Insert a real unconsumed retry_plan row to exercise exact `retry_plan` DDL columns (`serial`, `consumed_at`)!
    const firstSlot = String(solved.assignments[0]!.slotPath);
    await db.execute(
      "INSERT INTO retry_plan (wave_id, slot_path, for_attempt, reason, assign_kind, serial, source_cage_id, eta_min, edge_obj60, edge_cash60, input_digest, plan_digest, cert_sha256, cert_json, cert_verified, expires_at, consumed_at, created_at) VALUES (?, ?, 1, 'DOA_RETRY', 'SPARE', 'SN-RETRY-001', 'SPC-A', 15, 6000, 6000, ?, ?, ?, '{}', 1, ?, 0, ?)",
      [waveId, firstSlot, 'c'.repeat(64), 'a'.repeat(64), 'b'.repeat(64), nowDb + 900_000, nowDb],
    );

    const planRes = await main.getPlan({ payload: { waveId } });
    expect(planRes.ok).toBe(true);
    expect(planRes.retryPlans.length).toBe(1);
    expect(planRes.retryPlans[0]!.serial).toBe('SN-RETRY-001');
    expect(planRes.assignments[0]!.cooling_class).toBeTruthy();
    expect(planRes.assignments[0]!.chassis_type).toBeTruthy();
    expect(Object.keys(planRes.cageSignatures).length).toBeGreaterThanOrEqual(1);

    const listRes = await main.listWaves();
    const listedWave = (listRes.waves as Array<Record<string, unknown>>).find((w) => String(w.wave_id) === waveId)!;
    expect(Number(listedWave.total_count)).toBe(solved.assignments.length);
    expect(Number(listedWave.verified_count)).toBe(0);

    const panelRes = await main.getIssuePanelData({ payload: { issueKey } });
    expect(panelRes.kind).toBe('WAVE');
    expect((panelRes as { bridgeState?: { ackState: string } }).bridgeState).toBeDefined();

    // 3. B6: Portal getCutSheet returns certSha256 & chassisType; pulled mismatch -> reportException succeeds!
    const portalCtx = { extension: { request: { key: issueKey } } };
    const cutSheet = await portal.getCutSheet({ context: portalCtx });
    expect(cutSheet.certSha256).toHaveLength(64);
    expect(cutSheet.assignments[0]!.chassisType).toBeTruthy();

    await expect(
      portal.submitScan({
        context: portalCtx,
        payload: {
          slotPath: firstSlot,
          pulledSerial: 'SN-WRONG-99999',
          powerOn: 'PENDING',
          clientRequestId: 'scan-mis-1',
        },
      }),
    ).rejects.toThrow(/does not match|mismatch/i);

    const excRes = (await portal.reportException({
      context: portalCtx,
      payload: {
        slotPath: firstSlot,
        code: 'WRONG_CARD_IN_SLOT',
        note: 'Physical label differs',
        clientRequestId: 'exc-after-mis-1',
      },
    })) as { ok: boolean; exceptionCode: string };
    expect(excRes.ok).toBe(true);
    expect(excRes.exceptionCode).toBe('WRONG_CARD_IN_SLOT');

    // 4. B3 + B4: RMA transition CANNOT be bypassed by forged client evidence; succeeds after real level-3 PASS burn-in!
    const cleanUnitRow = await db.query<{ serial: string; lineage_id: string }>(
      "SELECT serial, lineage_id FROM serial_unit WHERE state = 'SPARE_AVAIL' ORDER BY serial ASC LIMIT 1",
    );
    const openSerial = cleanUnitRow[0]!.serial;
    const openRmaId = '01J00000000000000000RMATST';
    await db.execute(
      "INSERT INTO rma_case (rma_id, serial, lineage_id, state, trigger_event_id, fault_axis, oem_rma_ref, jira_issue_key, replacement_serial, opened_at, updated_at, closed_at, version, demo_batch_id) VALUES (?, ?, ?, 'OPEN_BENCH', '01J000000000000000000EV001', 'CARD_HW', NULL, NULL, NULL, ?, ?, 0, 0, NULL)",
      [openRmaId, openSerial, cleanUnitRow[0]!.lineage_id, nowDb, nowDb],
    );

    // Record a level-2 INCONCLUSIVE burn-in first
    await main.recordBurnIn({
      payload: {
        serial: openSerial,
        rmaId: openRmaId,
        diagJson: {
          'DCGM GPU Diagnostic': {
            level: 2,
            test_categories: [{ category: 'Hardware', tests: [{ name: 'Diagnostic', results: [{ gpu_id: 0, status: 'Pass' }] }] }],
          },
        },
        startedAtMs: nowDb + 1_000,
        finishedAtMs: nowDb + 2_000,
      },
    });

    // Attacker tries to forge burnInVerdict='PASS', diagLevel=3 in payload -> MUST REJECT!
    await expect(
      main.rmaTransition({
        payload: {
          rmaId: openRmaId,
          event: 'BENCH_DIAG_PASS',
          evidence: { burnInVerdict: 'PASS', diagLevel: 3 } as Record<string, unknown>,
        },
      }),
    ).rejects.toThrow(/level >= 3|PASS/i);

    // Record real level-3 PASS burn-in (exact RmaLotsTab sample format) -> now BENCH_DIAG_PASS succeeds!
    const burnRes = await main.recordBurnIn({
      payload: {
        serial: openSerial,
        rmaId: openRmaId,
        diagJson: {
          'DCGM GPU Diagnostic': {
            version: '3.3.5',
            level: 3,
            test_categories: [
              { category: 'Hardware', tests: [{ name: 'Diagnostic', results: [{ gpu_id: 0, status: 'Pass' }] }] },
              { category: 'Stress', tests: [{ name: 'SM Stress', results: [{ gpu_id: 0, status: 'Pass' }] }] },
            ],
          },
        },
        startedAtMs: nowDb + 5_000,
        finishedAtMs: nowDb + 26 * 3_600_000,
      },
    });
    expect(burnRes.verdict).toBe('PASS');
    expect(burnRes.level).toBe(3);

    const rmaOk = await main.rmaTransition({
      payload: { rmaId: openRmaId, event: 'BENCH_DIAG_PASS', clientRequestId: 'rma-pass-1' },
    });
    expect(rmaOk.to).toBe('BENCH_PASS_NTF');

    // 5. B7: getBridgeState defaults to first bound cage bridge issue & returns parts/signatureState; queueBridgePublish enqueues job!
    propsStore.set('ITO-90:hotswap_dcim', { v: 1, ackState: 'PENDING', bundleParts: 1 });
    propsStore.set('ITO-90:hotswap_dcim_patches_01', {
      v: 1,
      part: 1,
      parts: 1,
      issueKey: 'ITO-90',
      cageId: 'SPC-A',
      deltas: [{ deltaId: 'D1' }],
      keyId: brgKey.keyId,
      sig: 'sig-placeholder',
    });

    const bridgeState = await main.getBridgeState({ payload: {} });
    expect(bridgeState.selectedIssueKey).toBe('ITO-90');
    expect(bridgeState.parts.length).toBe(1);
    expect(bridgeState.parts[0]!.bytes).toBeGreaterThan(20);
    expect(bridgeState.signatureState.signed).toBe(true);

    const qRes = await main.queueBridgePublish({ payload: { issueKey: 'ITO-90' } });
    expect(qRes.ok).toBe(true);
    expect(queuedJobs.length).toBeGreaterThanOrEqual(1);
  });
});
