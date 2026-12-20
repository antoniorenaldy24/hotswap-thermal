import { describe, expect, it } from 'vitest';
import {
  applySignedNetboxAck,
  exportNetboxChangeset,
  HEADER_PROP_KEY,
  publishPropertiesForIssue,
} from '../../src/app/bridge/bridgeService';
import { cleanupDemoBatch } from '../../src/app/cleanup/cleanupService';
import {
  createEpochSealForCage,
  exportSealedCustodyBundle,
  whereIsSerial,
} from '../../src/app/custody/custodyQueryService';
import {
  approveUnrecordedSwapReconcile,
  runDriftReconciliation,
} from '../../src/app/drift/driftService';
import { enqueueCoalescedFromMcp } from '../../src/app/jobs/enqueueFromMcp';
import { planSwapWave } from '../../src/app/planning/wavePlanService';
import {
  generateLemonEscalationPack,
  recordBurnInResult,
  transitionRmaCase,
} from '../../src/app/rma/rmaService';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import {
  adminRotateHmacKey,
  adminRotateSigningKey,
  bindExistingBridgeIssue,
  createCageBridgeIssue,
  getValidatorHeartbeat,
  probeValidatorLive,
} from '../../src/app/setup/setupService';
import { verifyGlobalWalkContinuity } from '../../src/core/custodyCrypto';
import { HERO_LEMON_LINEAGE_ID } from '../../src/core/seederModel';
import { DbClient } from '../../src/db/client';
import { listCanonicalLegsForSerial } from '../../src/db/custodyRepo';
import { claimJobForExecution } from '../../src/db/jobRepo';
import { recordValidatorHeartbeat } from '../../src/db/securityRepo';
import { createFakeAsUserJiraPort, type JiraResponse } from '../../src/platform/jira/asUserPort';
import { createKvsSigner, createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { verifyEd25519 } from '../../src/platform/crypto';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

function jsonRes(status: number, body: unknown): JiraResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

describe('WP-07 Seeder/Cleanup, Bridge, Drift, RMA Lemon Pack, Custody Seals & Admin Setup', () => {
  it('T-DEMO-01..06, T-DRIFT, T-JOB-01..03, T-RMA, T-CUSTODY & T-WF-10 end-to-end on real 41-table SQL', async () => {
    const harness = createTidbTestHarness();
    const db = new DbClient({ driver: harness.driver });
    const kvs = createMemoryKvsPort();
    await saveAppConfigV1(kvs, { opsProjectKey: 'ITO', jsmAvailable: true });

    // Admin Step 3: rotate HMAC + Ed25519 custody & bridge keys
    const hmacRot = await adminRotateHmacKey({ db, kvs }, { actorAaid: 'acc-admin' });
    expect(hmacRot.secretOnce.length).toBeGreaterThan(20);
    const cusKey = await adminRotateSigningKey({ db, kvs }, { purpose: 'CUSTODY', actorAaid: 'acc-admin' });
    const brgKey = await adminRotateSigningKey({ db, kvs }, { purpose: 'BRIDGE', actorAaid: 'acc-admin' });
    const signer = createKvsSigner(kvs);

    // Fake Jira tracking created issues, properties, comments, attachments & deletes
    let issueSeq = 100;
    const propWrites: Array<{ key: string; propKey: string; value: unknown }> = [];
    const propStore = new Map<string, unknown>();
    const comments: string[] = [];
    const attachments: string[] = [];
    let forceDelete403 = false;

    const fakeJira = createFakeAsUserJiraPort(async (routeObj, init) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      const method = init?.method ?? 'GET';
      if (url === '/rest/api/3/issue' && method === 'POST') {
        issueSeq++;
        return jsonRes(201, { key: `ITO-${issueSeq}` });
      }
      const propMatch = /\/rest\/api\/3\/issue\/([^/]+)\/properties\/([^/?]+)/.exec(url);
      if (propMatch) {
        const k = `${propMatch[1]}:${propMatch[2]}`;
        if (method === 'PUT') {
          const val = JSON.parse(init?.body ?? '{}');
          propWrites.push({ key: propMatch[1]!, propKey: propMatch[2]!, value: val });
          propStore.set(k, val);
          return jsonRes(200, {});
        }
        if (method === 'GET') {
          return propStore.has(k) ? jsonRes(200, { value: propStore.get(k) }) : jsonRes(404, {});
        }
        if (method === 'DELETE') {
          propStore.delete(k);
          return jsonRes(204, {});
        }
      }
      if (url.includes('/comment') && method === 'POST') {
        comments.push(init?.body ?? '');
        return jsonRes(201, { id: 'c1' });
      }
      if (url.includes('/attachments') && method === 'POST') {
        attachments.push(init?.body ?? '');
        return jsonRes(200, [{ id: 'a1' }]);
      }
      if (url.includes('/transitions') && method === 'GET') {
        return jsonRes(200, {
          transitions: [{ id: '31', name: 'Done', to: { statusCategory: { key: 'done' } } }],
        });
      }
      if (url.includes('/transitions') && method === 'POST') {
        // Simulate attached validator blocking ONLY the validator probe issue (not demo cleanup neutralization)
        if (!forceDelete403) {
          return jsonRes(400, '1 slot not verified: H1.C1.R01.N01.G01 (HOTSWAP custody gate)');
        }
        return jsonRes(204, {});
      }
      const issueMatch = /\/rest\/api\/3\/issue\/([^/?]+)/.exec(url);
      if (issueMatch && method === 'GET') {
        return jsonRes(200, { key: issueMatch[1], fields: { project: { key: 'ITO' }, summary: 'Bridge', labels: [] } });
      }
      if (issueMatch && method === 'PUT') {
        return jsonRes(204, {});
      }
      if (issueMatch && method === 'DELETE') {
        return forceDelete403 ? jsonRes(403, {}) : jsonRes(204, {});
      }
      return jsonRes(200, {});
    });

    // 1. Seed Profile S (2,048 GPUs, default seed 20261222)
    const seeded = await seedDemoWorld(
      { db, signer, jiraForArtifacts: fakeJira },
      { seed: 20261222, profile: 'S', opsProjectKey: 'ITO', actorAaid: 'acc-admin', remoteHandsAaids: ['acc-rh-1'] },
    );
    expect(seeded.slotsSeeded).toBe(2048);
    expect(seeded.jiraArtifactsCreated.length).toBe(8); // 5 bridge + 2 wave + 1 RMA

    // T-DEMO-02: Collision/active guard blocks second seed while active
    await expect(
      seedDemoWorld({ db }, { seed: 20261222, profile: 'S', opsProjectKey: 'ITO', actorAaid: 'acc-admin' }),
    ).rejects.toMatchObject({ code: 'E_SEED_ACTIVE' });

    // T-DEMO-04: Plan hero cascade -> optimal <= 0.90 * greedy and dual certificate verified
    const heroPlan = await planSwapWave({ db }, { createdBy: 'acc-admin', mode: 'HARD_STALL' });
    expect(heroPlan.certificate.verified).toBe(true);
    expect(heroPlan.certificate.maxViolation).toBe(0);
    expect(heroPlan.optimal.obj60).toBeLessThanOrEqual(heroPlan.greedy.obj60 * 0.9);

    // 2. Drift reconciliation over seeded NetBox + Telemetry snapshots (T-DRIFT)
    const driftRes = await runDriftReconciliation(
      { db, signer, mcpQueue: { async push() { return { jobId: 'pub-1' }; } } },
      {
        netboxSnapshotId: seeded.netboxSnapshotId,
        telemetrySnapshotId: seeded.telemetrySnapshotId,
        actorAaid: 'acc-admin',
        demoBatchId: seeded.batchId,
      },
    );
    expect(driftRes.status).toBe('DONE');
    expect(driftRes.counts.NETBOX_STALE).toBeGreaterThanOrEqual(6);
    expect(driftRes.counts.UNRECORDED_SWAP).toBeGreaterThanOrEqual(2);
    expect(driftRes.counts.CONVERGED_UNOBSERVED).toBeGreaterThan(0);
    expect(driftRes.deltasQueued).toBeGreaterThanOrEqual(6);

    // Human-approved RECONCILE on an UNRECORDED_SWAP finding
    const unrecRows = await db.query<{ finding_id: string; slot_path: string }>(
      "SELECT finding_id, slot_path FROM drift_finding WHERE run_id = ? AND verdict = 'UNRECORDED_SWAP' LIMIT 1",
      [driftRes.runId],
    );
    const recRes = await approveUnrecordedSwapReconcile(
      { db, signer },
      {
        findingId: unrecRows[0]!.finding_id,
        actorAaid: 'acc-admin',
        hasEditIssues: true,
        clientRequestId: 'reconcile-1',
      },
    );
    expect(recRes.custody.seq).toBeGreaterThanOrEqual(2);

    // Verify INV-09c global walk continuity holds across seeded genesis (version=1) + post-seed RECONCILE (version=2)!
    const recSlot = await db.query<{ installed_sn: string | null }>(
      'SELECT installed_sn FROM topo_slot WHERE slot_path = ?',
      [recRes.slotPath],
    );
    if (recSlot[0]?.installed_sn) {
      const legs = await listCanonicalLegsForSerial(db, recSlot[0].installed_sn);
      const walk = verifyGlobalWalkContinuity(
        legs,
        new Map([[recSlot[0].installed_sn, `slot:${recRes.slotPath}`]]),
      );
      expect(walk.ok).toBe(true);
    }

    // 3. T-JOB-01..03: Coalescing & header-last async property bridge + signed ACK + netbox-changeset
    const bridgeIssueRows = await db.query<{ jira_issue_key: string; delta_id: string; cage_id: string }>(
      "SELECT jira_issue_key, delta_id, cage_id FROM netbox_delta WHERE jira_issue_key IS NOT NULL AND ack_state = 'PENDING' LIMIT 1",
    );
    const bridgeIssueKey = bridgeIssueRows[0]!.jira_issue_key;
    const sampleDeltaId = bridgeIssueRows[0]!.delta_id;
    const sampleCage = bridgeIssueRows[0]!.cage_id;

    // 50 rapid coalesced enqueues produce <= 1 new job while queued (`T-JOB-01`)
    const mcpPushes: unknown[] = [];
    let lastJobId = '';
    for (let i = 0; i < 50; i++) {
      const r = await enqueueCoalescedFromMcp(
        db,
        'PUBLISH_PROPERTIES',
        { issueKey: 'ITO-COALESCE-TEST' },
        {
          coalesceKey: 'bridge:ITO-COALESCE-TEST',
          createdBy: 'acc-rh-1',
          queue: {
            async push(ev) {
              mcpPushes.push(ev);
              return { jobId: `j-${mcpPushes.length}` };
            },
          },
        },
      );
      if (r.enqueued) lastJobId = r.jobId;
    }
    expect(mcpPushes.length).toBe(1);

    // T-JOB-02: Once claimed (queued_marker -> NULL), a concurrent new delta enqueues the next job!
    expect(await claimJobForExecution(db, lastJobId, 'worker-1')).toBe(true);
    const nextEnq = await enqueueCoalescedFromMcp(
      db,
      'PUBLISH_PROPERTIES',
      { issueKey: 'ITO-COALESCE-TEST' },
      {
        coalesceKey: 'bridge:ITO-COALESCE-TEST',
        createdBy: 'acc-rh-1',
        queue: {
          async push(ev) {
            mcpPushes.push(ev);
            return { jobId: `j-${mcpPushes.length}` };
          },
        },
      },
    );
    expect(nextEnq.enqueued).toBe(true);
    expect(mcpPushes.length).toBe(2);

    // Header-last property bridge write (`04` §5.9)
    propWrites.length = 0;
    const pubRes = await publishPropertiesForIssue({
      db,
      jiraPort: fakeJira,
      signer,
      issueKey: bridgeIssueKey,
      workerOwnerId: 'worker-bridge-1',
    });
    expect(pubRes.bundleParts).toBeGreaterThanOrEqual(1);
    expect(propWrites[propWrites.length - 1]?.propKey).toBe(HEADER_PROP_KEY); // HEADER WRITTEN LAST!
    expect(propWrites[0]?.propKey).toBe('hotswap_dcim_patches_01');

    // Verify Ed25519 signature on MCP netbox-changeset export
    const cs = await exportNetboxChangeset({ db, signer, cageId: sampleCage, sinceSeq: 0 });
    expect(cs.deltas.length).toBeGreaterThanOrEqual(1);
    expect(
      verifyEd25519(
        brgKey.publicKeySpkiB64Url,
        `HOTSWAP-NETBOX-BUNDLE-v1|${cs.bundleSig.canonicalSha256}`,
        cs.bundleSig.sigB64,
      ),
    ).toBe(true);

    // Apply signed ACK
    const ackRes = await applySignedNetboxAck({
      db,
      ack: {
        v: 1,
        runnerId: 'runner-01',
        cageId: sampleCage,
        results: [{ deltaId: sampleDeltaId, outcome: 'ACKED', appliedAt: Date.now() }],
        witnessed: [{ cageId: sampleCage, seq: 1, headHash: 'a'.repeat(64) }],
      },
      mcpQueue: { async push() { return { jobId: 'repub-1' }; } },
    });
    expect(ackRes.updated).toBe(1);

    // 4. Custody epoch seal, export & where-is-serial
    const seal = await createEpochSealForCage(db, signer, { cageId: sampleCage, demoBatchId: seeded.batchId });
    expect(seal?.kind).toBe('EPOCH');
    const exp = await exportSealedCustodyBundle(db, { cageId: sampleCage });
    expect(exp.sealsMarked).toContain(seal!.sealId);

    const anySerialRow = await db.query<{ serial: string }>(
      "SELECT serial FROM serial_unit WHERE state = 'INSTALLED' LIMIT 1",
    );
    const trace = await whereIsSerial(db, { serial: anySerialRow[0]!.serial });
    expect(trace.chain.signature).toBe('VALID');
    expect(trace.chain.keyId).toBe(cusKey.keyId);

    // 5. RMA transition + burn-in + Lemon x2 escalation pack with Jira comment & attachment
    const nowDb = await db.nowDbMs();
    const gen1Rows = await db.query<{ serial: string }>(
      'SELECT serial FROM serial_unit WHERE lineage_id = ? AND generation = 1 LIMIT 1',
      [HERO_LEMON_LINEAGE_ID],
    );
    const gen1Serial = gen1Rows[0]!.serial;
    const gen1RmaId = '01JRMA00000000000000000002';
    await db.execute(
      "INSERT INTO rma_case (rma_id, serial, lineage_id, state, trigger_event_id, fault_axis, oem_rma_ref, jira_issue_key, replacement_serial, opened_at, updated_at, closed_at, version, demo_batch_id) VALUES (?, ?, ?, 'OPEN_BENCH', '01JEV000000000000000000002', 'CARD_HW', NULL, 'ITO-108', NULL, ?, ?, 0, 0, ?)",
      [gen1RmaId, gen1Serial, HERO_LEMON_LINEAGE_ID, nowDb, nowDb, seeded.batchId],
    );

    const bi = await recordBurnInResult(
      { db },
      {
        serial: gen1Serial,
        rmaId: gen1RmaId,
        diagJson: {
          'DCGM GPU Diagnostic': {
            version: '3.3.0',
            test_categories: [
              {
                category: 'Hardware',
                tests: [{ name: 'Diagnostic', results: [{ gpu_id: 0, status: 'Fail', info: 'ECC uncorrectable' }] }],
              },
            ],
          },
        },
        startedAtMs: nowDb - 3600_000,
        actorAaid: 'acc-rma',
      },
    );
    expect(bi.verdict).toBe('FAIL');

    const rmaTr = await transitionRmaCase(
      { db, signer },
      {
        rmaId: gen1RmaId,
        event: 'BENCH_DIAG_FAIL',
        evidence: { burnInVerdict: 'FAIL' },
        actorAaid: 'acc-rma',
      },
    );
    expect(rmaTr.to).toBe('BENCH_FAIL');
    expect(rmaTr.lemonLevel).toBe(2);

    const pack = await generateLemonEscalationPack(
      { db, signer, jiraForDelivery: fakeJira },
      { lineageId: HERO_LEMON_LINEAGE_ID, actorAaid: 'acc-rma', jiraIssueKey: 'ITO-108' },
    );
    expect(pack.lemonLevel).toBe(2);
    expect(pack.jiraCommentPosted).toBe(true);
    expect(pack.jiraAttachmentUploaded).toBe(true);
    expect(comments.length).toBeGreaterThanOrEqual(1);
    expect(attachments.length).toBeGreaterThanOrEqual(1);

    // 6. Admin Step 2 bridge issue create/bind + Step 5 probeValidatorLive (ATTACHED) & heartbeat (T-WF-10, T-UX-41)
    const createdBrg = await createCageBridgeIssue(
      { db, kvs, jiraAsUser: fakeJira },
      { cageId: 'SPC-A', actorAaid: 'acc-admin' },
    );
    expect(createdBrg.issueKey).toMatch(/^ITO-/);
    const boundBrg = await bindExistingBridgeIssue(
      { db, kvs, jiraAsUser: fakeJira },
      { cageId: 'SPC-A', issueKey: createdBrg.issueKey, actorAaid: 'acc-admin' },
    );
    expect(boundBrg.issueKey).toBe(createdBrg.issueKey);

    await recordValidatorHeartbeat(db, 'ITO-555');
    expect((await getValidatorHeartbeat(db))?.issueKey).toBe('ITO-555');

    const probe = await probeValidatorLive({ db, kvs, jiraAsUser: fakeJira }, { actorAaid: 'acc-admin' });
    expect(probe.status).toBe('ATTACHED');
    expect(probe.cleanupOk).toBe(true);

    // 7. T-DEMO-05: 1-Click Cleanup with 403 delete fallback leaves ZERO demo rows!
    forceDelete403 = true;
    const clean = await cleanupDemoBatch({
      db,
      batchId: seeded.batchId,
      jiraForCleanup: fakeJira,
    });
    expect(clean.rowsDeleted).toBeGreaterThan(2000);
    expect(clean.issuesNeutralized).toBe(8);
    expect(clean.failures.length).toBe(0);

    const remainingSlots = await db.query<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM topo_slot WHERE demo_batch_id = ?',
      [seeded.batchId],
    );
    const remainingLegs = await db.query<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM custody_leg WHERE demo_batch_id = ?',
      [seeded.batchId],
    );
    expect(Number(remainingSlots[0]?.cnt)).toBe(0);
    expect(Number(remainingLegs[0]?.cnt)).toBe(0);

    harness.close();
  });
});
