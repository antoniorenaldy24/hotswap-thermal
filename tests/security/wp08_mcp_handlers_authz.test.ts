/**
 * WP-08 Comprehensive MCP Handlers, Stage-A/B Authz, P-IDEMP, Console Parity & Confused-Deputy Tests
 * (`T-SEC-10..16`, `T-SEC-21`, `T-SEC-24..25`, `L-08`).
 */
import { describe, expect, it } from 'vitest';
import { canonicalizeJson } from '../../src/core/jcs';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { generateUlid } from '../../src/core/ulid';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { adminRotateSigningKey } from '../../src/app/setup/setupService';
import { planSwapWave } from '../../src/app/planning/wavePlanService';
import { createFakeAsAppJiraPort } from '../../src/platform/jira/asAppPort';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import {
  createKvsSigner,
  createMemoryKvsPort,
  saveAppConfigV1,
} from '../../src/platform/kvs';
import { RealtimePublisher } from '../../src/platform/realtime';
import { MCP_LAST_INVOKED_KVS_KEY } from '../../src/mcp/compose';
import {
  commitWave,
  lotHealth,
  MCP_HANDLER_MAP,
  netboxChangeset,
  parseNvidiaLog,
  planWave,
  reportFault,
  reserveSpare,
  verifyCertificate,
  whereIsSerial,
} from '../../src/mcp/handlers';
import { createMainResolverHandlers } from '../../src/resolvers/main';
import { runSyncPortalParticipantsJob } from '../../src/workers/jobs/syncPortalParticipants';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

function makePrng(seed = 8080) {
  const rng = createXoshiro128StarStar(seed);
  return { nextU32: () => rng.nextU32() };
}

function makeFakeJira(opts: {
  accountId?: string;
  opsBrowse?: boolean;
  opsEdit?: boolean;
  permittedBrowseProjects?: string[];
  permittedEditProjects?: string[];
  jsmCreateStatus?: number;
  jsmIssueKey?: string;
  participantAddStatus?: number;
}) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  let issueSeq = 0;
  const handler = async (pathWithQuery: { value?: string } | unknown, init?: { method?: string; body?: string }) => {
    const url =
      typeof pathWithQuery === 'object' && pathWithQuery !== null && 'value' in pathWithQuery
        ? String((pathWithQuery as { value: string }).value)
        : String(pathWithQuery);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body });

    if (url.includes('/rest/api/3/mypermissions')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          permissions: {
            BROWSE_PROJECTS: { havePermission: opts.opsBrowse ?? true },
            EDIT_ISSUES: { havePermission: opts.opsEdit ?? true },
            ADMINISTER: { havePermission: false },
          },
        }),
        text: async () => '{}',
      };
    }
    if (url.includes('/rest/api/3/myself')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ accountId: opts.accountId ?? 'aaid-mcp-user' }),
        text: async () => '{}',
      };
    }
    if (url.includes('/rest/api/3/permissions/project')) {
      const body = init?.body ? (JSON.parse(init.body) as { permissions?: string[] }) : {};
      const perm = body.permissions?.[0] ?? 'BROWSE_PROJECTS';
      const list =
        perm === 'EDIT_ISSUES'
          ? (opts.permittedEditProjects ?? ['OPS'])
          : (opts.permittedBrowseProjects ?? ['OPS']);
      return {
        ok: true,
        status: 200,
        json: async () => ({ projects: list.map((key) => ({ key })) }),
        text: async () => '{}',
      };
    }
    if (url.endsWith('/rest/servicedeskapi/request') && method === 'POST') {
      const status = opts.jsmCreateStatus ?? 201;
      if (status >= 200 && status < 300) {
        const key = opts.jsmIssueKey ?? `OPS-${701 + issueSeq++}`;
        return {
          ok: true,
          status,
          json: async () => ({ issueKey: key }),
          text: async () => JSON.stringify({ issueKey: key }),
        };
      }
      return { ok: false, status, json: async () => ({}), text: async () => 'forbidden' };
    }
    if (url.includes('/participant') && method === 'POST') {
      const status = opts.participantAddStatus ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => ({}),
        text: async () => (status >= 400 ? 'participant failed' : '{}'),
      };
    }
    if (url.includes('/rest/api/3/issue/') && url.endsWith('/comment') && method === 'POST') {
      return { ok: true, status: 201, json: async () => ({ id: 'c1' }), text: async () => '{}' };
    }
    if (url.includes('/rest/api/3/issue/') && method === 'PUT') {
      return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };

  return {
    calls,
    asUser: createFakeAsUserJiraPort(handler as Parameters<typeof createFakeAsUserJiraPort>[0]),
    asApp: createFakeAsAppJiraPort(handler as Parameters<typeof createFakeAsAppJiraPort>[0]),
  };
}

describe('WP-08: MCP 9-Tool Handlers, Stage-A/B Authz, P-IDEMP & Console Parity', () => {
  it('enforces Stage-A BEFORE any Forge SQL statement (T-SEC-10..13)', async () => {
    const harness = createTidbTestHarness();
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const jiraUnauth = makeFakeJira({ opsBrowse: false, opsEdit: false });

    // 1. Unconfigured opsProjectKey -> E_NOT_CONFIGURED with 0 SQL statements
    db.resetMetrics();
    const resUnconf = await lotHealth({}, { db, jira: jiraUnauth.asUser, kvs });
    expect(resUnconf.ok).toBe(false);
    if (!resUnconf.ok) expect(resUnconf.error.code).toBe('E_NOT_CONFIGURED');
    expect(db.getMetrics().statementCount).toBe(0);

    // 2. Configured but caller lacks BROWSE_PROJECTS -> E_AUTHZ_FORBIDDEN with 0 SQL statements
    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS' });
    db.resetMetrics();
    const resForb = await lotHealth({}, { db, jira: jiraUnauth.asUser, kvs });
    expect(resForb.ok).toBe(false);
    if (!resForb.ok) expect(resForb.error.code).toBe('E_AUTHZ_FORBIDDEN');
    expect(db.getMetrics().statementCount).toBe(0);

    // 3. Caller has BROWSE but lacks EDIT_ISSUES on report-fault -> E_AUTHZ_FORBIDDEN with 0 SQL statements
    const jiraReadOnly = makeFakeJira({ opsBrowse: true, opsEdit: false });
    db.resetMetrics();
    const resEditForb = await reportFault(
      { observedAt: 1766400000, xidCode: 79, slotPath: 'H1.C1.R01.N01.G01' },
      { db, jira: jiraReadOnly.asUser, kvs },
    );
    expect(resEditForb.ok).toBe(false);
    if (!resEditForb.ok) expect(resEditForb.error.code).toBe('E_AUTHZ_FORBIDDEN');
    expect(db.getMetrics().statementCount).toBe(0);

    // 4. Oversized rawLog (> 256 KiB and > 5,000 lines) -> E_INPUT_TOO_LARGE
    const jiraOk = makeFakeJira({ opsBrowse: true, opsEdit: true });
    const bigLog = await parseNvidiaLog(
      { rawLog: 'a'.repeat(262_145) },
      { db, jira: jiraOk.asUser, kvs },
    );
    expect(bigLog.ok).toBe(false);
    if (!bigLog.ok) expect(bigLog.error.code).toBe('E_INPUT_TOO_LARGE');

    const tooManyLines = await parseNvidiaLog(
      { rawLog: Array.from({ length: 5002 }, () => 'ok').join('\n') },
      { db, jira: jiraOk.asUser, kvs },
    );
    expect(tooManyLines.ok).toBe(false);
    if (!tooManyLines.ok) expect(tooManyLines.error.code).toBe('E_INPUT_TOO_LARGE');
  });

  it('executes all 9 MCP tools with Stage-B filtering, waveCages enforcement, P-IDEMP, and byte-equal Console parity (T-SEC-14/25, L-08)', async () => {
    const now = 1_766_500_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const prng = makePrng(2026);
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);
    const signer = createKvsSigner(kvs);

    await saveAppConfigV1(kvs, {
      opsProjectKey: 'OPS',
      jsmAvailable: true,
      serviceDeskId: '2',
      waveRequestTypeId: '64',
    });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin-1', nowDbMs: now });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin-1', nowDbMs: now });

    await seedDemoWorld(
      { db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin-1', remoteHandsAaids: ['rh-1'], nowDbMs: now },
    );

    // Move cage SPC-A to restricted project SEC so Stage-B filtering & rejection are tested directly!
    await db.execute("UPDATE spare_cage SET project_key = 'SEC' WHERE cage_id = 'SPC-A'");

    const jiraRestricted = makeFakeJira({
      accountId: 'aaid-ops-only',
      opsBrowse: true,
      opsEdit: true,
      permittedBrowseProjects: ['OPS'],
      permittedEditProjects: ['OPS'],
    });
    const jiraFull = makeFakeJira({
      accountId: 'aaid-full',
      opsBrowse: true,
      opsEdit: true,
      permittedBrowseProjects: ['OPS', 'SEC'],
      permittedEditProjects: ['OPS', 'SEC'],
    });

    const baseDeps = (jira: ReturnType<typeof makeFakeJira>['asUser']) => ({
      db,
      jira,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => now,
      mcpQueue: { push: async () => ({ jobId: 'q-1' }) },
    });

    // 1. `lot-health` + Console byte-identical parity (L-08)
    const lotMcp = await lotHealth({}, baseDeps(jiraFull.asUser));
    expect(lotMcp.ok).toBe(true);
    if (lotMcp.ok) {
      expect(lotMcp.data.rule).toEqual({ alpha0: 0.5, beta0: 66, theta: 0.05, nMin: 5 });
      expect(lotMcp.data.lots.length).toBeGreaterThan(0);
    }
    // External MCP recorded lastInvokedAt
    expect(await kvs.get(MCP_LAST_INVOKED_KVS_KEY)).toBeDefined();

    // Console uses identical handler path -> byte-equal `data`!
    const mainHandlers = createMainResolverHandlers({
      db,
      jiraAsUser: jiraFull.asUser,
      jiraAsApp: jiraFull.asApp,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => now,
    });
    const lotConsole = await mainHandlers.mcpConsoleExecute({
      payload: { tool: 'lot-health', input: {} },
    });
    expect(lotConsole.ok).toBe(true);
    if (lotMcp.ok && lotConsole.ok) {
      expect(canonicalizeJson(lotConsole.data)).toBe(canonicalizeJson(lotMcp.data));
    }

    // 2. `parse-nvidia-log` redacts slot on restricted cage SPC-A while keeping OPS slots
    const restrictedSlot = (
      await db.query<{ slot_path: string }>(
        "SELECT slot_path FROM topo_slot WHERE home_cage_id = 'SPC-A' LIMIT 1",
      )
    )[0]!.slot_path;
    const opsSlot = (
      await db.query<{ slot_path: string; installed_sn: string }>(
        "SELECT slot_path, installed_sn FROM topo_slot WHERE home_cage_id = 'SPC-B' AND slot_state = 'HEALTHY' LIMIT 1",
      )
    )[0]!;

    const parseRedacted = await parseNvidiaLog(
      {
        rawLog: JSON.stringify([
          { slotPath: restrictedSlot, xidCode: 79, observedAt: Math.floor(now / 1000) },
          { slotPath: opsSlot.slot_path, xidCode: 13, observedAt: Math.floor(now / 1000) },
        ]),
      },
      baseDeps(jiraRestricted.asUser),
    );
    expect(parseRedacted.ok).toBe(true);
    if (parseRedacted.ok) {
      const s0 = parseRedacted.data.signals[0]!;
      const s1 = parseRedacted.data.signals[1]!;
      expect(s0.resolution.slotPath).toBeUndefined();
      expect(s0.resolution.status).toBe('NEEDS_NODE_CONTEXT');
      expect(s1.resolution.slotPath).toBe(opsSlot.slot_path);
    }

    // 3. `report-fault`: Stage-B rejects SEC slot, succeeds on OPS slot + P-IDEMP replay
    const rfDenied = await reportFault(
      { slotPath: restrictedSlot, xidCode: 79, observedAt: Math.floor(now / 1000) },
      baseDeps(jiraRestricted.asUser),
    );
    expect(rfDenied.ok).toBe(false);
    if (!rfDenied.ok) expect(rfDenied.error.code).toBe('E_AUTHZ_FORBIDDEN');

    const rf1 = await reportFault(
      {
        slotPath: opsSlot.slot_path,
        xidCode: 79,
        serial: opsSlot.installed_sn,
        observedAt: Math.floor(now / 1000),
        idempotencyKey: 'rf-idem-1',
      },
      baseDeps(jiraRestricted.asUser),
    );
    expect(rf1.ok).toBe(true);
    if (rf1.ok) {
      expect(rf1.replayed).toBeUndefined();
      const persisted = rf1.data.persisted as Array<{ eventId: string; dedupe: string }>;
      expect(persisted[0]?.dedupe).toBe('NEW');
    }
    const rfReplay = await reportFault(
      {
        slotPath: opsSlot.slot_path,
        xidCode: 79,
        serial: opsSlot.installed_sn,
        observedAt: Math.floor(now / 1000),
        idempotencyKey: 'rf-idem-1',
      },
      baseDeps(jiraRestricted.asUser),
    );
    expect(rfReplay.ok).toBe(true);
    if (rfReplay.ok && rf1.ok) {
      expect(rfReplay.replayed).toBe(true);
      expect(canonicalizeJson(rfReplay.data)).toBe(canonicalizeJson(rf1.data));
    }

    // 4. `where-is-serial`: Stage-B blocks serial in SPC-A, succeeds for OPS serial
    const secSerial = (
      await db.query<{ serial: string }>(
        "SELECT serial FROM serial_unit WHERE location_ref = 'cage:SPC-A' LIMIT 1",
      )
    )[0]!.serial;
    const wisDenied = await whereIsSerial({ serial: secSerial }, baseDeps(jiraRestricted.asUser));
    expect(wisDenied.ok).toBe(false);
    if (!wisDenied.ok) expect(wisDenied.error.code).toBe('E_AUTHZ_FORBIDDEN');

    const wisOk = await whereIsSerial({ serial: opsSlot.installed_sn }, baseDeps(jiraFull.asUser));
    expect(wisOk.ok).toBe(true);
    if (wisOk.ok) {
      expect(wisOk.data.chain.signature).toBe('VALID');
      expect(wisOk.data.legs.length).toBeGreaterThan(0);
    }

    // 5. `plan-wave`: restricted user filters out SPC-A and reports `details.filteredCages`
    const planFiltered = await planWave({}, baseDeps(jiraRestricted.asUser));
    expect(planFiltered.ok).toBe(true);
    if (planFiltered.ok) {
      const details = planFiltered.data.details as { filteredCages?: string[] } | undefined;
      expect(details?.filteredCages).toContain('SPC-A');
    }

    // 6. Full user plans wave touching SPC-A -> restricted user CANNOT commit or verify-certificate (`T-SEC-25`)
    const fullPlan = await planSwapWave(
      { db, realtime, prng },
      { createdBy: 'aaid-full', nowDbMs: now },
    );
    const waveCages = await db.query<{ cage_id: string }>(
      'SELECT DISTINCT s.home_cage_id AS cage_id FROM swap_assignment a JOIN topo_slot s ON s.slot_path = a.slot_path WHERE a.wave_id = ? UNION SELECT DISTINCT source_cage_id AS cage_id FROM swap_assignment WHERE wave_id = ? AND source_cage_id IS NOT NULL',
      [fullPlan.waveId, fullPlan.waveId],
    );
    const touchesSec = waveCages.some((c: { cage_id: string }) => c.cage_id === 'SPC-A');
    if (touchesSec) {
      const commitDenied = await commitWave(
        { waveId: fullPlan.waveId, planDigest: fullPlan.planDigest },
        baseDeps(jiraRestricted.asUser),
      );
      expect(commitDenied.ok).toBe(false);
      if (!commitDenied.ok) expect(commitDenied.error.code).toBe('E_AUTHZ_FORBIDDEN');

      const certDenied = await verifyCertificate(
        { waveId: fullPlan.waveId },
        baseDeps(jiraRestricted.asUser),
      );
      expect(certDenied.ok).toBe(false);
      if (!certDenied.ok) expect(certDenied.error.code).toBe('E_AUTHZ_FORBIDDEN');
    }

    // 7. `verify-certificate` + `commit-wave` + P-IDEMP replay by authorized user
    const certOk = await verifyCertificate({ waveId: fullPlan.waveId }, baseDeps(jiraFull.asUser));
    expect(certOk.ok).toBe(true);
    if (certOk.ok) {
      expect(certOk.data.verified).toBe(true);
      expect(certOk.data.l1).toBe(true);
      expect(certOk.data.l2).toBe(true);
      expect(certOk.data.l3).toBe(true);
      expect(certOk.data.maxViolation).toBe(0);
    }

    // `reserve-spare` refuses PLANNED wave before commit (`E_WAVE_NOT_ACTIVE`)
    const firstSlot = fullPlan.assignments[0]!.slotPath;
    const resvPlanned = await reserveSpare(
      { waveId: fullPlan.waveId, slotPath: firstSlot, planDigest: '0'.repeat(64) },
      baseDeps(jiraFull.asUser),
    );
    expect(resvPlanned.ok).toBe(false);
    if (!resvPlanned.ok) expect(resvPlanned.error.code).toBe('E_WAVE_NOT_ACTIVE');

    // 7. External MCP `commit-wave` enforces Two-Person Rule (soft HOLD -> human approval -> ACTIVE),
    //    plus Console direct commit + P-IDEMP replay
    const mcpHold = await commitWave(
      { waveId: fullPlan.waveId, planDigest: fullPlan.planDigest, idempotencyKey: 'cw-1' },
      baseDeps(jiraFull.asUser),
    );
    expect(mcpHold.ok).toBe(true);
    let approvalId = '';
    if (mcpHold.ok) {
      expect('mode' in mcpHold.data && mcpHold.data.mode).toBe('HOLD_PENDING_APPROVAL');
      expect(mcpHold.receipt?.domain).toBe('HOTSWAP-AGENT-RECEIPT-v1');
      expect(mcpHold.receipt?.verdict).toBe('HOLD_CREATED');
      if ('approvalId' in mcpHold.data) approvalId = mcpHold.data.approvalId;
    }
    expect(approvalId.length).toBe(26);

    // Idempotent replay of MCP hold request returns identical approvalId
    const mcpHoldReplay = await commitWave(
      { waveId: fullPlan.waveId, planDigest: fullPlan.planDigest, idempotencyKey: 'cw-1' },
      baseDeps(jiraFull.asUser),
    );
    expect(mcpHoldReplay.ok).toBe(true);
    if (mcpHoldReplay.ok && 'approvalId' in mcpHoldReplay.data) {
      expect(mcpHoldReplay.data.approvalId).toBe(approvalId);
      expect(mcpHoldReplay.data.replayed).toBe(true);
    }

    // Distinct human cage captain approves via main resolver -> converts HOLD -> RESERVED + ACTIVE!
    const jiraApprover = makeFakeJira({
      accountId: 'aaid-human-approver',
      opsBrowse: true,
      opsEdit: true,
      permittedBrowseProjects: ['OPS', 'SEC'],
      permittedEditProjects: ['OPS', 'SEC'],
      jsmIssueKey: 'OPS-701',
    });
    const approverMain = createMainResolverHandlers({
      db,
      jiraAsUser: jiraApprover.asUser,
      jiraAsApp: jiraApprover.asApp,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => now,
    });
    const approved = await approverMain.approveDispatchHold({
      payload: { approvalId, reason: 'Cage captain verified dual cert' },
    });
    expect(approved.ok).toBe(true);
    expect(approved.status).toBe('APPROVED');
    expect(approved.commitResult?.status).toBe('ACTIVE');
    expect(approved.commitResult?.jiraIssueKey).toBe('OPS-701');

    // Fault one healthy slot so a fresh wave can verify direct CONSOLE commit + P-IDEMP replay
    await db.execute(
      "UPDATE topo_slot SET slot_state = 'FAULTED', updated_at = ? WHERE slot_path = (SELECT slot_path FROM topo_slot WHERE slot_state = 'HEALTHY' AND claim_wave_id IS NULL LIMIT 1)",
      [now + 5],
    );
    const consoleReplayWave = await planSwapWave(
      { db, realtime, prng },
      { createdBy: 'aaid-full', nowDbMs: now + 10 },
    );
    const consoleCommit1 = await commitWave(
      { waveId: consoleReplayWave.waveId, planDigest: consoleReplayWave.planDigest, idempotencyKey: 'cw-console-1' },
      { ...baseDeps(jiraFull.asUser), source: 'CONSOLE' },
    );
    expect(consoleCommit1.ok).toBe(true);
    const consoleCommit2 = await commitWave(
      { waveId: consoleReplayWave.waveId, planDigest: consoleReplayWave.planDigest, idempotencyKey: 'cw-console-1' },
      { ...baseDeps(jiraFull.asUser), source: 'CONSOLE' },
    );
    expect(consoleCommit2.ok).toBe(true);
    if (consoleCommit2.ok) expect(consoleCommit2.replayed).toBe(true);

    // 8. `netbox-changeset`: Stage-B omits restricted cage SPC-A
    const nbRestricted = await netboxChangeset({ sinceSeq: 0 }, baseDeps(jiraRestricted.asUser));
    expect(nbRestricted.ok).toBe(true);
    if (nbRestricted.ok) {
      expect(nbRestricted.data.perCageHead.some((c) => c.cageId === 'SPC-A')).toBe(false);
      expect(nbRestricted.data.details?.filteredCages).toContain('SPC-A');
    }

    // Verify all 17 handlers (9 core + 8 X8 frontier tools) are wired in MCP_HANDLER_MAP
    expect(Object.keys(MCP_HANDLER_MAP)).toHaveLength(17);
  });

  it('T-SEC-21: SYNC_PORTAL_PARTICIPANTS ignores attacker-supplied accountIds and falls back on 4xx', async () => {
    const now = 1_766_500_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const prng = makePrng(9911);
    const waveId = generateUlid({ nowMs: () => now }, prng);

    // Seed cage with legitimate remote hands `rh-legit-1` and an ACTIVE wave with jira_issue_key
    await db.execute(
      "INSERT INTO spare_cage (cage_id, site_code, hall, project_key, tech_cap_swaps, labor_cents, remote_hands_aaids, bridge_issue_key, version, demo_batch_id) VALUES ('SPC-B', 'S1', 'H1', 'OPS', 6, 5000, ?, NULL, 0, NULL)",
      [JSON.stringify(['rh-legit-1', 'rh-legit-2'])],
    );
    await db.execute(
      "INSERT INTO topo_slot (slot_id, slot_path, node_path, rack_path, hall, row_code, gpu_index, chassis_type, cooling_class, required_sku, compat_bits, min_vbios_int, home_cage_id, installed_sn, claim_wave_id, slot_state, bay_state, bay_cleared_at, bay_reason, warn_until, assets_object_id, version, updated_at, demo_batch_id) VALUES (?, 'H1.C2.R01.N01.G01', 'H1.C2.R01.N01', 'H1.C2.R01', 'H1', 'C2', 1, 'HGX-H100', 'AIR', 'H100', 1, 1, 'SPC-B', NULL, ?, 'SWAP_IN_PROGRESS', 'OK', 0, NULL, 0, NULL, 0, ?, NULL)",
      [generateUlid({ nowMs: () => now }, prng), waveId, now],
    );
    const z64 = '0'.repeat(64);
    await db.execute(
      "INSERT INTO swap_wave (wave_id, status, scope_path, spare_cap_mode, input_digest, plan_digest, cert_sha256, cert_chunks, cert_verified, max_violation, residual_arcs, optimal_obj60, greedy_obj60, optimal_cash60, greedy_cash60, fault_count, expedite_count, blocked_bay_count, pinned_count, solver_ms, jira_issue_key, jira_project_key, expires_at, created_by, created_at, updated_at, version, demo_batch_id) VALUES (?, 'ACTIVE', NULL, 'HARD_STALL', ?, ?, ?, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 'OPS-900', 'OPS', 0, 'u1', ?, ?, 0, NULL)",
      [waveId, z64, z64, z64, now, now],
    );
    await db.execute(
      "INSERT INTO swap_assignment (wave_id, slot_path, attempt, assign_kind, pulled_serial_expected, pulled_serial_scanned, assigned_serial, installed_serial_scanned, substitution_of, source_cage_id, eta_min, edge_obj60, edge_cash60, plan_digest, scan_state, exception_code, scanned_by, pull_intent_id, custody_intent_id, installed_at, verified_at, verify_evidence, version, demo_batch_id) VALUES (?, 'H1.C2.R01.N01.G01', 0, 'SPARE', NULL, NULL, 'SN-1', NULL, NULL, 'SPC-B', 10, 0, 0, ?, 'RESERVED', NULL, NULL, NULL, NULL, 0, 0, NULL, 0, NULL)",
      [waveId, z64],
    );

    // Pass attacker-supplied `accountIds` alongside `waveId` -> consumer MUST ignore attacker list!
    const jiraOk = makeFakeJira({ participantAddStatus: 200 });
    const res1 = await runSyncPortalParticipantsJob({
      db,
      jiraAsApp: jiraOk.asApp,
      rawParams: { waveId, accountIds: ['attacker-evil-aaid'] },
      prng,
      nowDbMs: now,
    });
    expect(res1.status).toBe('SYNCED');
    expect(res1.participantCount).toBe(2);
    const partCall = jiraOk.calls.find((c) => c.url.includes('/participant'));
    expect(partCall).toBeDefined();
    expect(partCall?.body).toContain('rh-legit-1');
    expect(partCall?.body).not.toContain('attacker-evil-aaid');

    // On 4xx from Jira -> posts fallback comment & audit_log
    const jira403 = makeFakeJira({ participantAddStatus: 403 });
    const res2 = await runSyncPortalParticipantsJob({
      db,
      jiraAsApp: jira403.asApp,
      rawParams: { waveId },
      prng,
      nowDbMs: now,
    });
    expect(res2.status).toBe('FALLBACK_COMMENT');
    expect(jira403.calls.some((c) => c.url.endsWith('/comment'))).toBe(true);
  });
});
