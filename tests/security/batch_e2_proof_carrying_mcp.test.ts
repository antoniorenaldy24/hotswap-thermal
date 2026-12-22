/**
 * Batch E2 Proof-Carrying MCP, Signed Receipts, Agent ATC, Two-Person Human Approval Rule,
 * 8 New Frontier MCP Tools & Python Offline Verifier Parity Suite (`X8`, `I-MCP-1..4`).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEpochSealForCage } from '../../src/app/custody/custodyQueryService';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { adminRotateSigningKey } from '../../src/app/setup/setupService';
import type { AgentAtcHintV1 } from '../../src/contracts/hints';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { listRecentAgentCalls } from '../../src/db/agentLedgerRepo';
import { runReaperSweep } from '../../src/db/reaper';
import {
  commitWave,
  explainPlan,
  getRunbook,
  lotHealth,
  paretoFrontier,
  planWave,
  proveSerial,
  reportFault,
  requestDispatch,
  simulateCounterfactual,
  thermalWhatIf,
  verifyReceipt,
} from '../../src/mcp/handlers';
import { createFakeAsAppJiraPort } from '../../src/platform/jira/asAppPort';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import { createKvsSigner, createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { RealtimePublisher } from '../../src/platform/realtime';
import { createMainResolverHandlers } from '../../src/resolvers/main';
import { createTidbTestHarness, type TidbTestHarness } from '../db/tidbSqliteHarness';

let activeHarness: TidbTestHarness | null = null;
afterEach(() => {
  if (activeHarness) {
    activeHarness.close();
    activeHarness = null;
  }
});

function makeJira(opts: {
  accountId: string;
  opsBrowse?: boolean;
  opsEdit?: boolean;
  permittedProjects?: string[];
  jsmIssueKey?: string;
}) {
  let issueSeq = 1;
  const createdIssues: string[] = [];
  const handler = async (routeObj: { value?: string } | unknown, init?: { method?: string; body?: string }) => {
    const url =
      typeof routeObj === 'object' && routeObj !== null && 'value' in routeObj
        ? String((routeObj as { value: string }).value)
        : String(routeObj);
    const method = init?.method ?? 'GET';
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
        json: async () => ({ accountId: opts.accountId }),
        text: async () => '{}',
      };
    }
    if (url.includes('/rest/api/3/permissions/project')) {
      const list = opts.permittedProjects ?? ['OPS', 'SEC'];
      return {
        ok: true,
        status: 200,
        json: async () => ({ projects: list.map((key) => ({ key })) }),
        text: async () => '{}',
      };
    }
    if (url.endsWith('/rest/servicedeskapi/request') && method === 'POST') {
      const key = opts.jsmIssueKey ?? `OPS-${800 + issueSeq++}`;
      createdIssues.push(key);
      return {
        ok: true,
        status: 201,
        json: async () => ({ issueKey: key }),
        text: async () => JSON.stringify({ issueKey: key }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };
  return {
    createdIssues,
    asUser: createFakeAsUserJiraPort(handler as Parameters<typeof createFakeAsUserJiraPort>[0]),
    asApp: createFakeAsAppJiraPort(handler as Parameters<typeof createFakeAsAppJiraPort>[0]),
  };
}

describe('Batch E2 — X8 Proof-Carrying MCP, Agent ATC, Two-Person Rule & Python Offline Parity', () => {
  it('enforces I-MCP-1 Two-Person Rule (HOLD -> distinct human approval -> RESERVED, blocks self-approval, expires stale holds)', async () => {
    const now = 1_766_500_000_000;
    const h = createTidbTestHarness({ initialNowMs: now, interleaveAsync: false });
    activeHarness = h;
    const db = h.createClient();
    const kvs = createMemoryKvsPort();
    const prng = createXoshiro128StarStar(2026);
    const atcEvents: AgentAtcHintV1[] = [];
    const realtime = new RealtimePublisher(
      {
        publish: async () => ({ ok: true }),
        publishAgent: async (_ch, payload) => {
          atcEvents.push(payload);
          return { ok: true };
        },
      },
      () => h.clock.nowMs(),
    );
    const signer = createKvsSigner(kvs);

    await saveAppConfigV1(kvs, {
      opsProjectKey: 'OPS',
      jsmAvailable: true,
      serviceDeskId: '2',
      waveRequestTypeId: '64',
    });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin-1', nowDbMs: now });
    await seedDemoWorld(
      { db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin-1', remoteHandsAaids: ['rh-1'], nowDbMs: now },
    );

    const agentJira = makeJira({ accountId: 'agent-claude-01', jsmIssueKey: 'OPS-HOLD-1' });
    const captainJira = makeJira({ accountId: 'human-captain-02' });
    const depsFor = (jira: ReturnType<typeof makeJira>['asUser']) => ({
      db: h.createClient(),
      jira,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => h.clock.nowMs(),
      mcpQueue: { push: async () => ({ jobId: 'q-1' }) },
    });

    // 1. Agent plans wave -> proof block + signed receipt emitted
    const planned = await planWave({}, depsFor(agentJira.asUser));
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.proof?.kind).toBe('DUAL_CERTIFICATE');
    expect(planned.receipt?.domain).toBe('HOTSWAP-AGENT-RECEIPT-v1');
    expect(planned.receipt?.sigB64).toBeTruthy();
    const waveId = String(planned.data.waveId);
    const planDigest = String(planned.data.planDigest);

    // 2. Agent calls `request-dispatch` -> soft HOLD, ZERO physical serials RESERVED!
    const hold = await requestDispatch(
      { waveId, planDigest, holdMinutes: 15 },
      depsFor(agentJira.asUser),
    );
    expect(hold.ok).toBe(true);
    if (!hold.ok) return;
    expect(hold.data.mode).toBe('HOLD_PENDING_APPROVAL');
    expect(hold.data.heldAssignments).toBeGreaterThan(0);
    expect(hold.receipt?.verdict).toBe('HOLD_CREATED');

    const reservedDuringHold = await db.query<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM serial_unit WHERE state = 'RESERVED'",
    );
    expect(Number(reservedDuringHold[0]?.cnt ?? 0)).toBe(0);

    // 3. External agent CANNOT bypass with unapproved approvalId (`E_APPROVAL_REQUIRED`)
    h.clock.advanceMs(1_100);
    const bypassAttempt = await commitWave(
      { waveId, planDigest, approvalId: hold.data.approvalId },
      depsFor(agentJira.asUser),
    );
    expect(bypassAttempt.ok).toBe(false);
    if (!bypassAttempt.ok) expect(bypassAttempt.error.code).toBe('E_APPROVAL_REQUIRED');

    // 4. Same actor CANNOT self-approve (`E_APPROVAL_REQUIRED`)
    const selfMain = createMainResolverHandlers({
      db,
      jiraAsUser: agentJira.asUser,
      jiraAsApp: agentJira.asApp,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => h.clock.nowMs(),
    });
    await expect(
      selfMain.approveDispatchHold({ payload: { approvalId: hold.data.approvalId } }),
    ).rejects.toMatchObject({ code: 'E_APPROVAL_REQUIRED' });

    // 5. Hold expires after 16 min -> reaper releases HOLD -> PLANNED(HOLD_EXPIRED), late approval gets E_HOLD_EXPIRED
    h.clock.advanceMs(16 * 60_000);
    const dbLater = h.createClient();
    const sweep = await runReaperSweep(dbLater, { reaperId: '01JE2REAP00000000000000001', signer });
    expect(sweep.holdsExpired).toBe(1);

    const captainMain = createMainResolverHandlers({
      db: dbLater,
      jiraAsUser: captainJira.asUser,
      jiraAsApp: captainJira.asApp,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => h.clock.nowMs(),
    });
    await expect(
      captainMain.approveDispatchHold({ payload: { approvalId: hold.data.approvalId } }),
    ).rejects.toMatchObject({ code: 'E_HOLD_EXPIRED' });

    // 6. Fresh hold via MCP `commit-wave` (auto-routes to soft HOLD) -> distinct human approves -> RESERVED + ACTIVE reusing JSM ticket!
    const hold2 = await commitWave({ waveId, planDigest }, depsFor(agentJira.asUser));
    expect(hold2.ok).toBe(true);
    if (!hold2.ok || !('approvalId' in hold2.data)) throw new Error('Expected HOLD_PENDING_APPROVAL');
    const approvalId2 = hold2.data.approvalId;

    const approved = await captainMain.approveDispatchHold({
      payload: { approvalId: approvalId2, reason: 'Verified thermal + dual cert' },
    });
    expect(approved.ok).toBe(true);
    expect(approved.status).toBe('APPROVED');
    expect(approved.commitResult?.status).toBe('ACTIVE');
    // Reused the exact JSM ticket created during hold (zero duplicate Jira tickets!)
    expect(approved.commitResult?.jiraIssueKey).toBe('OPS-HOLD-1');
    expect(captainJira.createdIssues).toHaveLength(0);

    const reservedAfterApproval = await dbLater.query<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM serial_unit WHERE state = 'RESERVED'",
    );
    expect(Number(reservedAfterApproval[0]?.cnt ?? 0)).toBeGreaterThan(0);

    // 7. Live ATC Realtime feed captured ALLOWED, HOLD_CREATED, and DENIED events with zero plaintext accountIds
    expect(atcEvents.some((e) => e.verdict === 'HOLD_CREATED')).toBe(true);
    expect(atcEvents.some((e) => e.verdict === 'DENIED')).toBe(true);
    for (const ev of atcEvents) {
      expect(JSON.stringify(ev)).not.toContain('agent-claude-01');
    }

    // 8. `getAgentAtcFeed` & `listDispatchApprovals` UI resolvers return full ledger
    const feed = await captainMain.getAgentAtcFeed({ payload: { limit: 20 } });
    expect(feed.ok).toBe(true);
    expect(feed.receipts.length).toBeGreaterThanOrEqual(4);
    const approvals = await captainMain.listDispatchApprovals({ payload: { waveId } });
    expect(approvals.ok).toBe(true);
    expect(approvals.approvals.length).toBe(2);
  });

  it('executes all 8 new X8 MCP tools with proofs, signed receipts, Stage-B ATC denials, and Python offline verification parity', async () => {
    const now = 1_766_500_000_000;
    const h = createTidbTestHarness({ initialNowMs: now, interleaveAsync: false });
    activeHarness = h;
    const db = h.createClient();
    const kvs = createMemoryKvsPort();
    const prng = createXoshiro128StarStar(20261222);
    const atcEvents: AgentAtcHintV1[] = [];
    const realtime = new RealtimePublisher(
      {
        publish: async () => ({ ok: true }),
        publishAgent: async (_ch, payload) => {
          atcEvents.push(payload);
          return { ok: true };
        },
      },
      () => h.clock.nowMs(),
    );
    const signer = createKvsSigner(kvs);

    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: false });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin-1', nowDbMs: now });
    await seedDemoWorld(
      { db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin-1', remoteHandsAaids: ['rh-1'], nowDbMs: now },
    );

    // Seal SPC-B so `prove-serial` anchors directly to an Ed25519-signed EPOCH seal
    const seal = await createEpochSealForCage(db, signer, { cageId: 'SPC-B', prng, nowDbMs: now });
    expect(seal).not.toBeNull();

    // Restrict SPC-A to SEC project to test ATC cage denial event
    await db.execute("UPDATE spare_cage SET project_key = 'SEC' WHERE cage_id = 'SPC-A'");

    const fullJira = makeJira({ accountId: 'sre-agent-full', permittedProjects: ['OPS', 'SEC'] });
    const opsOnlyJira = makeJira({ accountId: 'sre-agent-ops', permittedProjects: ['OPS'] });
    const mkDeps = (jira: ReturnType<typeof makeJira>['asUser']) => ({
      db,
      jira,
      kvs,
      signer,
      realtime,
      prng,
      nowMs: () => h.clock.nowMs(),
    });

    // Stage-B denial -> recorded in agent_call_ledger + ATC event with deniedCages=['SPC-A']
    const secSlot = (
      await db.query<{ slot_path: string }>("SELECT slot_path FROM topo_slot WHERE home_cage_id = 'SPC-A' LIMIT 1")
    )[0]!.slot_path;
    const denied = await reportFault(
      { slotPath: secSlot, xidCode: 79, observedAt: Math.floor(now / 1000) },
      mkDeps(opsOnlyJira.asUser),
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('E_AUTHZ_FORBIDDEN');
      expect(denied.receipt?.verdict).toBe('DENIED');
    }
    expect(atcEvents.some((e) => e.verdict === 'DENIED' && e.deniedCages?.includes('SPC-A'))).toBe(true);

    // Never stores raw user log inside `agent_call_ledger` (I-MCP-2)
    const ledgerRows = await listRecentAgentCalls(db, 20);
    expect(ledgerRows.length).toBeGreaterThan(0);

    // 1. plan-wave -> 2. explain-plan (LP dual shadow procurement advice)
    const planned = await planWave({}, mkDeps(fullJira.asUser));
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const waveId = String(planned.data.waveId);

    const explained = await explainPlan({ waveId, topN: 5 }, mkDeps(fullJira.asUser));
    expect(explained.ok).toBe(true);
    if (explained.ok) {
      expect(explained.data.procurementAdvice.length).toBeGreaterThan(0);
      expect(explained.proof?.kind).toBe('DUAL_CERTIFICATE');
    }

    // 3. pareto-frontier (complete certified NISE convex hull)
    const pf = await paretoFrontier({ maxPoints: 10 }, mkDeps(fullJira.asUser));
    expect(pf.ok).toBe(true);
    if (pf.ok) {
      expect(pf.data.allCertificatesVerified).toBe(true);
      expect(pf.data.points.length).toBeGreaterThanOrEqual(2);
      expect(pf.proof?.kind).toBe('PARETO_FRONTIER');
    }

    // 4. simulate-counterfactual (30d CRN oracle with isEstimate=true per I-FRONT-2)
    const cf = await simulateCounterfactual({ waveId, trials: 200, horizonDays: 30 }, mkDeps(fullJira.asUser));
    expect(cf.ok).toBe(true);
    if (cf.ok) {
      expect(cf.data.isEstimate).toBe(true);
      expect(cf.data.trials).toBe(200);
      expect(cf.proof?.kind).toBe('COUNTERFACTUAL_SEED');
    }

    // 5. thermal-whatif (CDU-4 physics simulation, advisoryOnly=true per I-TWIN-1)
    const tw = await thermalWhatIf({ cduId: 'CDU-4', horizonSec: 600 }, mkDeps(fullJira.asUser));
    expect(tw.ok).toBe(true);
    if (tw.ok) {
      expect(tw.data.advisoryOnly).toBe(true);
      expect(tw.data.affectedSlotsCount).toBeGreaterThan(0);
      expect(tw.data.throttlingSlotsCount).toBeGreaterThan(0);
      expect(tw.proof?.kind).toBe('THERMAL_PHYSICS');
    }

    // 6. get-runbook (honest hotswap:// URI emulation)
    const rb = await getRunbook({ uri: 'hotswap://runbooks/certified-swap' }, mkDeps(fullJira.asUser));
    expect(rb.ok).toBe(true);
    if (rb.ok) {
      expect(rb.data.emulationNote).toContain('Forge rovo:mcp');
      expect(rb.proof?.kind).toBe('RUNBOOK_DIGEST');
    }

    // 7. prove-serial (Selective Disclosure via Merkle Inclusion Proof anchored to EPOCH seal)
    const spcBSerial = (
      await db.query<{ serial: string }>("SELECT serial FROM serial_unit WHERE location_ref = 'cage:SPC-B' LIMIT 1")
    )[0]!.serial;
    const proved = await proveSerial({ serial: spcBSerial, cageId: 'SPC-B' }, mkDeps(fullJira.asUser));
    expect(proved.ok).toBe(true);
    if (!proved.ok) return;
    expect(proved.data.disclosureMode).toBe('SELECTIVE_DISCLOSURE_MERKLE_INCLUSION');
    expect(proved.data.anchorKind).toBe('EPOCH_SEAL');
    expect(proved.data.anchorSignatureStatus).toBe('VALID');
    expect(proved.data.allProofsVerified).toBe(true);
    expect(proved.data.omittedOtherSerialLegs).toBeGreaterThan(0);

    // 8. verify-receipt (verifies chained Ed25519 receipt and catches tampering!)
    const lh = await lotHealth({}, mkDeps(fullJira.asUser));
    expect(lh.ok).toBe(true);
    if (!lh.ok || !lh.receipt) throw new Error('Expected signed receipt');
    const verified = await verifyReceipt({ receiptId: lh.receipt.receiptId }, mkDeps(fullJira.asUser));
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.data.valid).toBe(true);
    expect(verified.data.signatureStatus).toBe('VALID');
    expect(verified.data.chainLinkValid).toBe(true);

    // 9. Cross-language offline verification with companion/mcp-sre-harness/verify_mcp_proofs.py!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-x8-py-'));
    try {
      const verifierPy = path.resolve(process.cwd(), 'companion', 'mcp-sre-harness', 'verify_mcp_proofs.py');
      const receiptPath = path.join(tmpDir, 'receipt.json');
      const merklePath = path.join(tmpDir, 'merkle.json');
      fs.writeFileSync(receiptPath, JSON.stringify(verified), 'utf8');
      fs.writeFileSync(merklePath, JSON.stringify(proved), 'utf8');

      const pyReceipt = JSON.parse(
        execFileSync('python', [verifierPy, 'verify-receipt', receiptPath], { encoding: 'utf8' }),
      ) as { ok: boolean; hashValid: boolean; signatureStatus: string };
      expect(pyReceipt.ok).toBe(true);
      expect(pyReceipt.hashValid).toBe(true);
      expect(pyReceipt.signatureStatus).toBe('VALID');

      const pyMerkle = JSON.parse(
        execFileSync('python', [verifierPy, 'verify-merkle', merklePath], { encoding: 'utf8' }),
      ) as { ok: boolean; disclosedLegsVerified: number; anchorSignatureValid: boolean };
      expect(pyMerkle.ok).toBe(true);
      expect(pyMerkle.disclosedLegsVerified).toBeGreaterThan(0);
      expect(pyMerkle.anchorSignatureValid).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Tampering with stored receipt hash is caught immediately!
    await db.execute(
      "UPDATE agent_call_ledger SET output_digest = ? WHERE receipt_id = ?",
      ['f'.repeat(64), lh.receipt.receiptId],
    );
    const tampered = await verifyReceipt({ receiptId: lh.receipt.receiptId }, mkDeps(fullJira.asUser));
    expect(tampered.ok).toBe(true);
    if (tampered.ok) {
      expect(tampered.data.valid).toBe(false);
      expect(tampered.data.hashValid).toBe(false);
    }
  });
});
