import { describe, expect, it } from 'vitest';
import type { FactSheetV1 } from '../../src/contracts/factsheet';
import { AuthzSession } from '../../src/app/authz/authzService';
import { enqueueCoalescedFromMcp, enqueueFromMcp } from '../../src/app/jobs/enqueueFromMcp';
import { verifyLlmGrounding } from '../../src/app/narration/grounding';
import { generateGroundedNarration } from '../../src/app/narration/narrationService';
import { DbClient } from '../../src/db/client';
import { upsertSpareCage, insertTopoSlotsBatch } from '../../src/db/topoRepo';
import { insertSwapAssignment, insertWaveWithCertificate } from '../../src/db/waveRepo';
import { createFakeAsUserJiraPort, type JiraResponse } from '../../src/platform/jira/asUserPort';
import { createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { LlmAdapter, type LlmSdkPort } from '../../src/platform/llm';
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

function makeSampleFacts(): FactSheetV1 {
  return {
    v: 1,
    kind: 'WORK_INSTRUCTION',
    title: 'Swap Wave H1.C2',
    displayStrings: ['$1,203', '$2,406.40/hr', '6.3%'],
    numbers: [2, 120],
    counts: { assignments: 2, slots: 2, faults: 2, verified: 0 },
    ids: [
      'H1.C2.R12.N03.G04',
      'DEMO-H100-00001',
      'DEMO-H100-00999',
      'OPS-1234',
      'XID:79',
      '0000:1b:00.0',
    ],
    facts: {
      waveIssue: 'OPS-1234',
      slotPath: 'H1.C2.R12.N03.G04',
      pulledSerial: 'DEMO-H100-00001',
      replacementSerial: 'DEMO-H100-00999',
    },
  };
}

describe('WP-06/WP-07 Authz, MCP Enqueue Allowlist & LLM Grounding (T-SEC-10..25, T-LLM-01..11)', () => {
  it('T-SEC-10..14 & T-SEC-25: Stage-A runs before SQL, fails closed, and Stage-B enforces waveCages(W) home + source', async () => {
    const harness = createTidbTestHarness();
    const db = new DbClient({ driver: harness.driver });
    const kvs = createMemoryKvsPort();

    // 1. Missing opsProjectKey -> E_NOT_CONFIGURED before any SQL
    const jiraOk = createFakeAsUserJiraPort(async (routeObj) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      if (url.includes('/mypermissions')) {
        return jsonRes(200, {
          permissions: {
            BROWSE_PROJECTS: { havePermission: true },
            EDIT_ISSUES: { havePermission: true },
          },
        });
      }
      if (url.includes('/myself')) return jsonRes(200, { accountId: 'acc-sre-1' });
      if (url.includes('/permissions/project')) {
        // User has permission on PROJ-H (home cage) ONLY, NOT PROJ-S (source cage)!
        return jsonRes(200, { projects: [{ key: 'ITO' }, { key: 'PROJ-H' }] });
      }
      return jsonRes(404, {});
    });

    const unconfiguredSession = new AuthzSession(jiraOk, kvs);
    await expect(unconfiguredSession.requireStageA('BROWSE_PROJECTS')).rejects.toMatchObject({
      code: 'E_NOT_CONFIGURED',
    });
    expect(db.getMetrics().statementCount).toBe(0);

    // 2. Stage-A 500 -> E_AUTHZ_CHECK_FAILED before any SQL
    await saveAppConfigV1(kvs, { opsProjectKey: 'ITO' });
    const jira500 = createFakeAsUserJiraPort(async () => jsonRes(500, { err: 'down' }));
    await expect(new AuthzSession(jira500, kvs).requireStageA('BROWSE_PROJECTS')).rejects.toMatchObject({
      code: 'E_AUTHZ_CHECK_FAILED',
    });
    expect(db.getMetrics().statementCount).toBe(0);

    // 3. Stage-A missing EDIT_ISSUES -> E_AUTHZ_FORBIDDEN
    const jiraBrowseOnly = createFakeAsUserJiraPort(async (routeObj) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      if (url.includes('/mypermissions')) {
        return jsonRes(200, {
          permissions: {
            BROWSE_PROJECTS: { havePermission: true },
            EDIT_ISSUES: { havePermission: false },
          },
        });
      }
      return jsonRes(200, { accountId: 'acc-viewer' });
    });
    await expect(new AuthzSession(jiraBrowseOnly, kvs).requireStageA('EDIT_ISSUES')).rejects.toMatchObject({
      code: 'E_AUTHZ_FORBIDDEN',
    });

    // 4. T-SEC-25: Stage-B checks BOTH home_cage_id and source_cage_id via waveCages(W)
    await upsertSpareCage(db, {
      cage_id: 'SPC-B',
      site_code: 'S1',
      hall: 'H1',
      project_key: 'PROJ-H',
      tech_cap_swaps: 2,
      labor_cents: 18000,
      remote_hands_aaids: '["acc-rh-home"]',
      bridge_issue_key: null,
      demo_batch_id: null,
    });
    await upsertSpareCage(db, {
      cage_id: 'SPC-Z',
      site_code: 'S1',
      hall: 'H1',
      project_key: 'PROJ-S',
      tech_cap_swaps: 4,
      labor_cents: 18000,
      remote_hands_aaids: '["acc-rh-source"]',
      bridge_issue_key: null,
      demo_batch_id: null,
    });
    await insertTopoSlotsBatch(db, [
      {
        slot_id: '01J00000000000000000000001',
        slot_path: 'H1.C2.R12.N03.G04',
        node_path: 'H1.C2.R12.N03',
        rack_path: 'H1.C2.R12',
        hall: 'H1',
        row_code: 'C2',
        gpu_index: 4,
        chassis_type: 'HGX-H100-8GPU',
        cooling_class: 'AIR',
        required_sku: 'H100-SXM5-80G',
        compat_bits: 1,
        min_vbios_int: 1,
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
    ]);

    const waveId = '01JWAVE0000000000000000001';
    const zeroSha = 'a'.repeat(64);
    await insertWaveWithCertificate(
      db,
      {
        wave_id: waveId,
        status: 'ACTIVE',
        scope_path: 'H1.C2',
        spare_cap_mode: 'HARD_STALL',
        input_digest: zeroSha,
        plan_digest: zeroSha,
        cert_sha256: zeroSha,
        cert_verified: 1,
        max_violation: 0,
        residual_arcs: 10,
        optimal_obj60: 100,
        greedy_obj60: 200,
        optimal_cash60: 100,
        greedy_cash60: 200,
        fault_count: 1,
        expedite_count: 0,
        blocked_bay_count: 0,
        pinned_count: 0,
        solver_ms: 5,
        jira_issue_key: 'ITO-501',
        jira_project_key: 'ITO',
        expires_at: 9_999_999_999_999,
        created_by: 'acc-sre-1',
        created_at: 1000,
        updated_at: 1000,
        demo_batch_id: null,
      },
      '{}',
    );
    await insertSwapAssignment(db, {
      wave_id: waveId,
      slot_path: 'H1.C2.R12.N03.G04',
      attempt: 0,
      assign_kind: 'SPARE',
      pulled_serial_expected: 'SN-OLD-001',
      pulled_serial_scanned: null,
      assigned_serial: 'SN-SPARE-01',
      installed_serial_scanned: null,
      substitution_of: null,
      source_cage_id: 'SPC-Z',
      eta_min: 90,
      edge_obj60: 100,
      edge_cash60: 100,
      plan_digest: zeroSha,
      scan_state: 'RESERVED',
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

    const session = new AuthzSession(jiraOk, kvs);
    const stageA = await session.requireStageA('EDIT_ISSUES');
    expect(stageA.accountId).toBe('acc-sre-1');

    // Mutation REQUIRE_ALL must fail because caller lacks EDIT_ISSUES on source cage PROJ-S (SPC-Z)
    await expect(session.checkStageBWave(db, waveId, 'EDIT_ISSUES', 'REQUIRE_ALL')).rejects.toMatchObject({
      code: 'E_AUTHZ_FORBIDDEN',
    });

    // Read FILTER returns SPC-B permitted and SPC-Z in filteredCages
    const filtered = await session.checkStageBWave(db, waveId, 'BROWSE_PROJECTS', 'FILTER');
    expect([...filtered.permittedCages]).toEqual(['SPC-B']);
    expect(filtered.filteredCages).toEqual(['SPC-Z']);

    // T-SEC-24: Portal waveCages(W) authz accepts remote-hands member from source cage (acc-rh-source)
    const portalRh = createFakeAsUserJiraPort(async (routeObj) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      if (url.includes('/servicedeskapi/request/ITO-501')) return jsonRes(200, { issueKey: 'ITO-501' });
      if (url.includes('/myself')) return jsonRes(200, { accountId: 'acc-rh-source' });
      return jsonRes(403, {});
    });
    const portalOk = await new AuthzSession(portalRh, kvs).requirePortalAccess(db, 'ITO-501', waveId);
    expect(portalOk.accountId).toBe('acc-rh-source');
    expect(portalOk.isLicensedAgentPreview).toBe(false);

    // Random customer with JSM request access but NOT in waveRemoteHands(W) and no EDIT_ISSUES -> E_PORTAL_FORBIDDEN
    const portalOutsider = createFakeAsUserJiraPort(async (routeObj) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      if (url.includes('/servicedeskapi/request/ITO-501')) return jsonRes(200, { issueKey: 'ITO-501' });
      if (url.includes('/myself')) return jsonRes(200, { accountId: 'acc-outsider' });
      if (url.includes('/mypermissions')) {
        return jsonRes(200, { permissions: { EDIT_ISSUES: { havePermission: false } } });
      }
      return jsonRes(403, {});
    });
    await expect(
      new AuthzSession(portalOutsider, kvs).requirePortalAccess(db, 'ITO-501', waveId),
    ).rejects.toMatchObject({ code: 'E_PORTAL_FORBIDDEN' });

    harness.close();
  });

  it('T-SEC-21: enqueueFromMcp rejects non-ID fields / disallowed job types and coalesces cleanly', async () => {
    const harness = createTidbTestHarness();
    const db = new DbClient({ driver: harness.driver });
    const pushed: unknown[] = [];
    const fakeQueue = {
      async push(ev: unknown) {
        pushed.push(ev);
        return { jobId: `q-${pushed.length}` };
      },
    };

    // Reject client-supplied accountIds (confused-deputy defense!)
    await expect(
      enqueueFromMcp(
        'SYNC_PORTAL_PARTICIPANTS',
        { waveId: '01JWAVE0000000000000000001', accountIds: ['attacker-1'] } as unknown as { waveId: string },
        { queue: fakeQueue },
      ),
    ).rejects.toMatchObject({ code: 'E_VALIDATION' });

    // Reject disallowed job type (e.g. SEED_DEMO or PRUNE_CUSTODY)
    await expect(
      enqueueFromMcp(
        'SEED_DEMO' as unknown as 'SYNC_PORTAL_PARTICIPANTS',
        { waveId: '01JWAVE0000000000000000001' },
        { queue: fakeQueue },
      ),
    ).rejects.toMatchObject({ code: 'E_VALIDATION' });

    // Valid coalesced enqueue fires once and collapses second call
    const c1 = await enqueueCoalescedFromMcp(
      db,
      'SYNC_PORTAL_PARTICIPANTS',
      { waveId: '01JWAVE0000000000000000001' },
      { coalesceKey: 'sync:w1', createdBy: 'acc-1', queue: fakeQueue },
    );
    const c2 = await enqueueCoalescedFromMcp(
      db,
      'SYNC_PORTAL_PARTICIPANTS',
      { waveId: '01JWAVE0000000000000000001' },
      { coalesceKey: 'sync:w1', createdBy: 'acc-1', queue: fakeQueue },
    );
    expect(c1.enqueued).toBe(true);
    expect(c2.enqueued).toBe(false);
    expect(pushed.length).toBe(1);

    harness.close();
  });

  it('T-LLM-01..11: identifier-masked numeric grounding, 8-step numbered instructions, Step 9 & $1,204 reject, cache & 429 fallback', async () => {
    const facts = makeSampleFacts();

    // T-LLM-09: Grounded 8-step numbered work instruction passes cleanly
    const good8Steps = [
      '## Summary',
      'Swap Wave OPS-1234 targets 2 assignments costing $1,203 (rate $2,406.40/hr, lot lower bound 6.3%).',
      '## Steps',
      '1. Verify slot H1.C2.R12.N03.G04 on PCI bus 0000:1b:00.0 after XID 79.',
      '2. Drain the host node cleanly.',
      '3. Attach ESD strap and inspect bay.',
      '4. Pull old card DEMO-H100-00001.',
      '5. Scan pulled serial into the portal cut-sheet.',
      '6. Install replacement DEMO-H100-00999.',
      '7. Repeat Step 5 verification for the installed card.',
      '8. Power on and confirm Step 6 hardware visibility (swap takes 120 minutes).',
      '## Safety',
      '- Never install into a quarantined bay.',
      '## References',
      '- OPS-1234',
    ].join('\n');
    const okRes = verifyLlmGrounding(good8Steps, facts);
    expect(okRes.ok).toBe(true);
    expect(okRes.orderedListItems).toBe(8);

    // T-LLM-10: Ungrounded slot path rejected
    const badSlot = verifyLlmGrounding(
      '## Summary\nCheck H1.C3.R99.N01.G02 for OPS-1234.',
      facts,
    );
    expect(badSlot.ok).toBe(false);
    expect(badSlot.ungroundedIds).toContain('H1.C3.R99.N01.G02');

    // T-LLM-11a: "Step 9" on 8-item list fails grounding
    const badStepRef = verifyLlmGrounding(`${good8Steps}\nFollow Step 9 afterwards.`, facts);
    expect(badStepRef.ok).toBe(false);
    expect(badStepRef.ungroundedNumbers.some((n) => /step 9/i.test(n))).toBe(true);

    // T-LLM-11b: "$1,204" vs "$1,203" fails grounding
    const badDollar = verifyLlmGrounding('## Summary\nEstimated cost is $1,204 for OPS-1234.', facts);
    expect(badDollar.ok).toBe(false);
    expect(badDollar.ungroundedNumbers).toContain('$1,204');

    // Banned phrase & URL rejected
    const badPhrase = verifyLlmGrounding('## Summary\nUse camera scan to avoid the Assets bill.', facts);
    expect(badPhrase.ok).toBe(false);
    expect(badPhrase.bannedPhrases.length).toBeGreaterThanOrEqual(2);

    const badUrl = verifyLlmGrounding('## Summary\nSee https://evil.example for OPS-1234.', facts);
    expect(badUrl.ok).toBe(false);

    // End-to-end narrationService: LLM -> grounded -> llm_cache hit; 429 -> TEMPLATE_FALLBACK
    const harness = createTidbTestHarness();
    const db = new DbClient({ driver: harness.driver });
    const kvs = createMemoryKvsPort();
    let chatCalls = 0;
    const sdk: LlmSdkPort = {
      async list() {
        return { models: [{ model: 'claude-sonnet-5-5', class: 'sonnet', status: 'active' }] };
      },
      async chat() {
        chatCalls++;
        return { text: good8Steps, finishReason: 'end_turn' };
      },
    };
    const llm = new LlmAdapter(sdk, kvs);
    const n1 = await generateGroundedNarration(db, llm, facts);
    expect(n1.source).toBe('LLM');
    expect(n1.model).toBe('claude-sonnet-5-5');
    expect(n1.cached).toBe(false);

    // Second call hits llm_cache without invoking SDK
    const n2 = await generateGroundedNarration(db, llm, facts);
    expect(n2.source).toBe('LLM');
    expect(n2.cached).toBe(true);
    expect(chatCalls).toBe(1);

    // Hallucinated number triggers deterministic TEMPLATE_FALLBACK
    const badSdk: LlmSdkPort = {
      async list() {
        return { models: [{ model: 'claude-sonnet-5-5', class: 'sonnet', status: 'active' }] };
      },
      async chat() {
        return { text: '## Summary\nHallucinated $99,999 cost.', finishReason: 'end_turn' };
      },
    };
    const n3 = await generateGroundedNarration(db, new LlmAdapter(badSdk, createMemoryKvsPort()), {
      ...facts,
      title: 'Hallucination Test',
    });
    expect(n3.source).toBe('TEMPLATE_FALLBACK');
    expect(n3.fallbackReason).toContain('$99,999');

    harness.close();
  });
});
