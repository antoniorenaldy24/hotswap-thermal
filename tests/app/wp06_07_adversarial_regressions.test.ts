import { describe, expect, it } from 'vitest';
import {
  applySignedNetboxAck,
  exportNetboxChangeset,
  publishPropertiesForIssue,
} from '../../src/app/bridge/bridgeService';
import { cleanupDemoBatch } from '../../src/app/cleanup/cleanupService';
import {
  createEpochSealForCage,
  exportSealedCustodyBundle,
  whereIsSerial,
} from '../../src/app/custody/custodyQueryService';
import { runDriftReconciliation } from '../../src/app/drift/driftService';
import { ingestSignals, recomputeLotHealthAll } from '../../src/app/faults/faultService';
import { verifyLlmGrounding } from '../../src/app/narration/grounding';
import { planRetryForSlot, planSwapWave } from '../../src/app/planning/wavePlanService';
import {
  approveCrossCageSubstitution,
  confirmPowerOn,
  reportPortalDoa,
  reportPortalException,
  submitPortalScan,
} from '../../src/app/portal/portalCutSheetService';
import { generateLemonEscalationPack } from '../../src/app/rma/rmaService';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import {
  adminRotateSigningKey,
  probeValidatorLive,
} from '../../src/app/setup/setupService';
import {
  commitWave,
  reserveSpareFromRetryPlan,
} from '../../src/app/waves/waveCommitService';
import type { FactSheetV1 } from '../../src/contracts/factsheet';
import { compileNetboxPatch } from '../../src/core/netboxPatch';
import { generateUlid } from '../../src/core/ulid';
import { appendCustodyBlock, ensureCageLedgerHead } from '../../src/db/append';
import { insertNetboxDeltaWithSupersession } from '../../src/db/bridgeRepo';
import { DbClient, type SqlDriver, type SqlPrimitive } from '../../src/db/client';
import { listAllCanonicalLegsForCage } from '../../src/db/custodyRepo';
import { insertSnapshot, insertSnapshotRowsBatch } from '../../src/db/driftRepo';
import { SqlJobGovernor } from '../../src/db/governor';
import { insertSerialUnitsBatch } from '../../src/db/inventoryRepo';
import { pruneCustodyPrefix } from '../../src/db/prune';
import { insertRmaCase, upsertLineage } from '../../src/db/rmaRepo';
import {
  insertCageEtasBatch,
  insertDomainMembersBatch,
  insertJobDomainsBatch,
  insertTopoSlotsBatch,
  upsertChassisProfile,
  upsertSkuProfile,
  upsertSpareCage,
} from '../../src/db/topoRepo';
import { createCryptoPrngPort, verifyEd25519 } from '../../src/platform/crypto';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import { createKvsSigner, createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

function jsonRes(status: number, body: unknown) {
  const txt = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return txt;
    },
    async json() {
      return typeof body === 'string' ? { message: body } : body;
    },
  };
}

function createCountingDriver(base: SqlDriver) {
  let count = 0;
  const log: string[] = [];
  const driver: SqlDriver = {
    async query<T extends object>(sql: string, params: readonly SqlPrimitive[]) {
      count++;
      log.push(`Q:${sql.slice(0, 80)}`);
      return base.query<T>(sql, params);
    },
    async execute(sql: string, params: readonly SqlPrimitive[]) {
      count++;
      log.push(`E:${sql.slice(0, 80)}`);
      return base.execute(sql, params);
    },
    async executeDDL(sql: string) {
      count++;
      return base.executeDDL(sql);
    },
  };
  return {
    driver,
    reset() {
      count = 0;
      log.length = 0;
    },
    getCount() {
      return count;
    },
    getLog() {
      return [...log];
    },
  };
}

async function seedMinimalWaveWorld(
  db: DbClient,
  opts: {
    now: number;
    slots?: number;
    sparesInA?: number;
    sparesInB?: number;
    techCapA?: number;
    techCapB?: number;
  },
) {
  const now = opts.now;
  const numSlots = opts.slots ?? 1;
  const sparesInA = opts.sparesInA ?? 3;
  const sparesInB = opts.sparesInB ?? 2;

  await upsertChassisProfile(db, {
    chassis_type: 'HGX-H100-8',
    gpus_per_node: 8,
    fru_blast_gpus: 8,
    swap_min: 90,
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
    cage_id: 'SPC-A',
    site_code: 'S1',
    hall: 'H1',
    project_key: 'OPS',
    tech_cap_swaps: opts.techCapA ?? 8,
    labor_cents: 15_000,
    remote_hands_aaids: JSON.stringify(['rh-1']),
    bridge_issue_key: 'OPS-1',
    demo_batch_id: null,
  });
  await upsertSpareCage(db, {
    cage_id: 'SPC-B',
    site_code: 'S1',
    hall: 'H1',
    project_key: 'OPS',
    tech_cap_swaps: opts.techCapB ?? 8,
    labor_cents: 25_000,
    remote_hands_aaids: JSON.stringify(['rh-1']),
    bridge_issue_key: 'OPS-2',
    demo_batch_id: null,
  });
  await insertCageEtasBatch(db, [
    { cage_id: 'SPC-A', rack_path: 'H1.C1.R01', eta_min: 15, demo_batch_id: null },
    { cage_id: 'SPC-B', rack_path: 'H1.C1.R01', eta_min: 45, demo_batch_id: null },
  ]);
  await insertJobDomainsBatch(db, [
    {
      domain_id: 'J-TRAIN-1',
      domain_kind: 'SYNC_TRAIN',
      name: 'Train-1',
      gpu_count: 1024,
      replica_gpus: 0,
      rate_cents_gpu_hr: 235,
      ckpt_interval_min: 30,
      restart_min: 15,
      demo_batch_id: null,
    },
  ]);

  const slotRows = [];
  const memberRows = [];
  const serialRows = [];
  for (let i = 1; i <= numSlots; i++) {
    const sp = `H1.C1.R01.N01.G0${i}`;
    const sn = `SN-OLD-${String(i).padStart(2, '0')}`;
    slotRows.push({
      slot_id: `01ARZ3NDEKTSV4RRFFQ69G5F0${i}`,
      slot_path: sp,
      node_path: 'H1.C1.R01.N01',
      rack_path: 'H1.C1.R01',
      hall: 'H1',
      row_code: 'C1',
      gpu_index: i,
      chassis_type: 'HGX-H100-8',
      cooling_class: 'AIR' as const,
      required_sku: 'H100-SXM5-80G',
      compat_bits: 1,
      min_vbios_int: 960000,
      home_cage_id: 'SPC-A',
      installed_sn: sn,
      claim_wave_id: null,
      slot_state: 'FAULTED' as const,
      bay_state: 'OK' as const,
      bay_cleared_at: 0,
      bay_reason: null,
      warn_until: 0,
      assets_object_id: null,
      version: 0,
      updated_at: now,
      demo_batch_id: null,
    });
    memberRows.push({ domain_id: 'J-TRAIN-1', slot_path: sp, job_marker: 1 as const, demo_batch_id: null });
    serialRows.push({
      serial: sn,
      gpu_uuid: null,
      sku_class: 'H100-SXM5-80G',
      lot_id: 'LOT-OK-1',
      vbios_int: 960020,
      cooling_class: 'AIR' as const,
      compat_bits: 1,
      location_ref: `slot:${sp}`,
      state: 'INSTALLED' as const,
      lineage_id: `LIN-OLD-${i}`,
      generation: 0,
      ntf_count: 0,
      card_suspect: 0,
      first_install_at: now - 40 * 86_400_000,
      burn_in_started_at: 0,
      pending_intent: null,
      last_custody_ref: 'SPC-A:1',
      assets_object_id: null,
      version: 1,
      updated_at: now,
      demo_batch_id: null,
    });
  }
  for (let i = 1; i <= sparesInA; i++) {
    serialRows.push({
      serial: `SN-SPA-${String(i).padStart(2, '0')}`,
      gpu_uuid: null,
      sku_class: 'H100-SXM5-80G',
      lot_id: 'LOT-OK-1',
      vbios_int: 960020,
      cooling_class: 'AIR' as const,
      compat_bits: 1,
      location_ref: 'cage:SPC-A',
      state: 'SPARE_AVAIL' as const,
      lineage_id: `LIN-SPA-${i}`,
      generation: 0,
      ntf_count: 0,
      card_suspect: 0,
      first_install_at: 0,
      burn_in_started_at: 0,
      pending_intent: null,
      last_custody_ref: 'SPC-A:1',
      assets_object_id: null,
      version: 1,
      updated_at: now,
      demo_batch_id: null,
    });
  }
  for (let i = 1; i <= sparesInB; i++) {
    serialRows.push({
      serial: `SN-SPB-${String(i).padStart(2, '0')}`,
      gpu_uuid: null,
      sku_class: 'H100-SXM5-80G',
      lot_id: 'LOT-OK-1',
      vbios_int: 960020,
      cooling_class: 'AIR' as const,
      compat_bits: 1,
      location_ref: 'cage:SPC-B',
      state: 'SPARE_AVAIL' as const,
      lineage_id: `LIN-SPB-${i}`,
      generation: 0,
      ntf_count: 0,
      card_suspect: 0,
      first_install_at: 0,
      burn_in_started_at: 0,
      pending_intent: null,
      last_custody_ref: 'SPC-B:1',
      assets_object_id: null,
      version: 1,
      updated_at: now,
      demo_batch_id: null,
    });
  }
  await insertTopoSlotsBatch(db, slotRows);
  await insertDomainMembersBatch(db, memberRows);
  await insertSerialUnitsBatch(db, serialRows);
}

describe('WP-06/WP-07 Adversarial Regressions (Round 1 Audit B1–B14 & M1–M5)', () => {
  it('B1 & B2: createEpochSealForCage (fromSeq=0) -> export -> pruneCustodyPrefix succeeds, and tampered custody leg reports INVALID', async () => {
    const harness = createTidbTestHarness({ interleaveAsync: false });
    const db = new DbClient({ driver: harness.driver });
    const kvs = createMemoryKvsPort();
    await adminRotateSigningKey({ db, kvs }, { purpose: 'CUSTODY', actorAaid: 'admin-1' });
    const signer = createKvsSigner(kvs);
    const now = await db.nowDbMs();

    await seedMinimalWaveWorld(db, { now, slots: 1, sparesInA: 1, sparesInB: 0 });
    await ensureCageLedgerHead(db, 'SPC-A', null, now);

    // Append 3 custody blocks (seq 1..3)
    for (let s = 1; s <= 3; s++) {
      await appendCustodyBlock(
        db,
        {
          cageId: 'SPC-A',
          intentId: generateUlid({ nowMs: () => now + s }, createCryptoPrngPort()),
          channel: 'UI',
          actorAaid: 'admin-1',
          issueKey: null,
          waveId: null,
          moves: [
            {
              serial: 'SN-SPA-01',
              fromLoc: s % 2 === 1 ? 'cage:SPC-A' : 'bench:SPC-A',
              toLoc: s % 2 === 1 ? 'bench:SPC-A' : 'cage:SPC-A',
              eventType: 'RECONCILE',
              serialVersion: s,
            },
          ],
        },
        { signer, nowDbMs: now + s },
      );
    }

    // B1: First EPOCH seal MUST have fromSeq === 0 (exclusive lower bound) and pass P-PRUNE G1!
    const seal = await createEpochSealForCage(db, signer, { cageId: 'SPC-A', nowDbMs: now + 100 });
    expect(seal).not.toBeNull();
    expect(seal!.fromSeq).toBe(0);
    expect(seal!.toSeq).toBe(3);
    expect(seal!.legCount).toBe(6);

    const exported = await exportSealedCustodyBundle(db, { cageId: 'SPC-A', nowDbMs: now + 200 });
    expect(exported.sealsMarked).toContain(seal!.sealId);

    // Append seq=4 BEFORE pruning seq 1..3 because P-PRUNE G3 strictly requires toSeq < head.seq and sealed_at < nowDb!
    await appendCustodyBlock(
      db,
      {
        cageId: 'SPC-A',
        intentId: generateUlid({ nowMs: () => now + 500 }, createCryptoPrngPort()),
        channel: 'UI',
        actorAaid: 'admin-1',
        issueKey: null,
        waveId: null,
        moves: [
          {
            serial: 'SN-SPA-01',
            fromLoc: 'bench:SPC-A',
            toLoc: 'cage:SPC-A',
            eventType: 'RECONCILE',
            serialVersion: 4,
          },
        ],
      },
      { signer, nowDbMs: now + 500 },
    );

    harness.clock.advanceMs(5000);
    const pruned = await pruneCustodyPrefix(db, {
      cageId: 'SPC-A',
      toSeq: 3,
      actorAaid: 'admin-1',
      auditId: generateUlid({ nowMs: () => now + 600 }, createCryptoPrngPort()),
      verifyPort: { ed25519Verify: verifyEd25519 },
      minRetentionDays: 0,
      adminExplicit: true,
    });
    expect(pruned.pruned).toBe(true);
    expect(pruned.toSeq).toBe(3);
    expect(pruned.rowsDeleted).toBe(6);

    const validTrace = await whereIsSerial(db, { serial: 'SN-SPA-01', nowDbMs: now + 600 });
    expect(validTrace.chain.signature).toBe('VALID');
    expect(validTrace.chain.pruned?.[0]?.sealId).toBe(seal!.sealId);

    // B2: Tamper a leg while keeping head.signed_root_b64 intact -> MUST report INVALID (never VALID)!
    await db.execute("UPDATE custody_leg SET entry_hash = ? WHERE cage_id = 'SPC-A' AND seq = 4 AND leg = 0", [
      'f'.repeat(64),
    ]);
    const tamperedTrace = await whereIsSerial(db, { serial: 'SN-SPA-01', nowDbMs: now + 700 });
    expect(tamperedTrace.chain.signature).toBe('INVALID');
    expect(tamperedTrace.chain.verifiedLegs).toBe(0);

    harness.close();
  });

  it('B3, B4, B5, B6, B7 & M3: Class M1 <= 24 stmts on ALL hot paths, clientRequestId replays, attempt>=2 retry, CAS-loss replan, DOA-vs-PowerOn race & DOA NetBox delta', async () => {
    const harness = createTidbTestHarness({ interleaveAsync: false });
    const counter = createCountingDriver(harness.driver);
    const db = new DbClient({ driver: counter.driver });
    const kvs = createMemoryKvsPort();
    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: false });
    await adminRotateSigningKey({ db, kvs }, { purpose: 'CUSTODY', actorAaid: 'admin-1' });
    const signer = createKvsSigner(kvs);
    const now = await db.nowDbMs();

    // 1. Cold-cage submitPortalScan (powerOn:'OK', last slot -> wave VERIFIED) <= 24 stmts (B7)
    await seedMinimalWaveWorld(db, { now, slots: 1, sparesInA: 4, sparesInB: 2 });
    const fakeJira = createFakeAsUserJiraPort(async (routeObj, init) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      if (url === '/rest/api/3/issue' && init?.method === 'POST') return jsonRes(201, { key: 'OPS-501' });
      return jsonRes(200, {});
    });

    const plan1 = await planSwapWave({ db }, { createdBy: 'admin-1', mode: 'HARD_STALL', nowDbMs: now });
    await commitWave(
      { db, kvs, jiraAsUser: fakeJira, signer },
      { waveId: plan1.waveId, planDigest: plan1.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now },
    );
    // Clear cage_ledger_head for a completely cold cage on SPC-A? Actually commit reserved on SPC-A (warm); test cold cage directly on a fresh slot in SPC-C or test warm+same-cage-sub!
    const assigned1 = plan1.assignments[0]!.serial!;
    const otherSpareInA = ['SN-SPA-01', 'SN-SPA-02', 'SN-SPA-03', 'SN-SPA-04'].find((s) => s !== assigned1)!;

    // Test same-cage substitution + last slot -> VERIFIED <= 24 stmts! (B7 worst-case submitPortalScan)
    counter.reset();
    const subScan = await submitPortalScan(
      { db, signer, mcpQueue: { async push() { return { jobId: 'j-1' }; } } },
      {
        waveId: plan1.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C1.R01.N01.G01',
          pulledSerial: 'SN-OLD-01',
          installedSerial: otherSpareInA,
          powerOn: 'OK',
          clientRequestId: 'req-sub-verified-1',
        },
      },
    );
    expect(subScan.outcome).toBe('VERIFIED');
    expect(counter.getCount()).toBeLessThanOrEqual(24);

    // Cold-cage submitPortalScan (home cage SPC-A has ZERO cage_ledger_head row, spare reserved from SPC-B) -> <= 24 stmts!
    const coldH = createTidbTestHarness({ interleaveAsync: false });
    const coldCnt = createCountingDriver(coldH.driver);
    const coldDb = new DbClient({ driver: coldCnt.driver });
    const coldKvs = createMemoryKvsPort();
    await saveAppConfigV1(coldKvs, { opsProjectKey: 'OPS', jsmAvailable: false });
    await adminRotateSigningKey({ db: coldDb, kvs: coldKvs }, { purpose: 'CUSTODY', actorAaid: 'admin-1' });
    const coldSigner = createKvsSigner(coldKvs);
    const coldNow = await coldDb.nowDbMs();
    await seedMinimalWaveWorld(coldDb, { now: coldNow, slots: 1, sparesInA: 0, sparesInB: 1 });
    const coldPlan = await planSwapWave({ db: coldDb }, { createdBy: 'admin-1', mode: 'HARD_STALL', nowDbMs: coldNow });
    await commitWave(
      { db: coldDb, kvs: coldKvs, jiraAsUser: fakeJira, signer: coldSigner },
      { waveId: coldPlan.waveId, planDigest: coldPlan.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: coldNow },
    );
    const coldHeadsBefore = await coldDb.query<{ cage_id: string }>("SELECT cage_id FROM cage_ledger_head WHERE cage_id = 'SPC-A'");
    expect(coldHeadsBefore.length).toBe(0);
    coldCnt.reset();
    const coldScan = await submitPortalScan(
      { db: coldDb, signer: coldSigner, mcpQueue: { async push() { return { jobId: 'j-cold' }; } } },
      {
        waveId: coldPlan.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C1.R01.N01.G01',
          pulledSerial: 'SN-OLD-01',
          installedSerial: coldPlan.assignments[0]!.serial!,
          powerOn: 'OK',
          clientRequestId: 'req-cold-1',
        },
      },
    );
    expect(coldScan.outcome).toBe('VERIFIED');
    expect(coldCnt.getCount()).toBeLessThanOrEqual(24);
    coldH.close();

    // B5: Replay exact same clientRequestId AFTER wave became VERIFIED -> returns VERIFIED verbatim!
    const subReplay = await submitPortalScan(
      { db, signer },
      {
        waveId: plan1.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C1.R01.N01.G01',
          pulledSerial: 'SN-OLD-01',
          installedSerial: otherSpareInA,
          powerOn: 'OK',
          clientRequestId: 'req-sub-verified-1',
        },
      },
    );
    expect(subReplay).toEqual(subScan);

    // M3: reportPortalException on non-ACTIVE (VERIFIED) wave MUST throw E_WAVE_NOT_ACTIVE
    await expect(
      reportPortalException(
        { db },
        {
          waveId: plan1.waveId,
          slotPath: 'H1.C1.R01.N01.G01',
          code: 'OTHER',
          note: 'late note',
          actorAaid: 'rh-1',
        },
      ),
    ).rejects.toMatchObject({ code: 'E_WAVE_NOT_ACTIVE' });

    // 2. Fresh world for cold-cage scan, HELD_FOR_NOC replay, approveSubstitution replay, 1st DOA (<=24),
    //    B4 CAS-loss replan, B3 attempt>=2, 2nd DOA REPEAT_DOA (<=24), and B6 DOA-vs-PowerOn race!
    const harness2 = createTidbTestHarness({ interleaveAsync: false });
    const counter2 = createCountingDriver(harness2.driver);
    const db2 = new DbClient({ driver: counter2.driver });
    const kvs2 = createMemoryKvsPort();
    await saveAppConfigV1(kvs2, { opsProjectKey: 'OPS', jsmAvailable: false });
    await adminRotateSigningKey({ db: db2, kvs: kvs2 }, { purpose: 'CUSTODY', actorAaid: 'admin-1' });
    const signer2 = createKvsSigner(kvs2);
    const now2 = await db2.nowDbMs();

    await seedMinimalWaveWorld(db2, { now: now2, slots: 2, sparesInA: 4, sparesInB: 2 });
    const plan2 = await planSwapWave({ db: db2 }, { createdBy: 'admin-1', mode: 'HARD_STALL', nowDbMs: now2 });
    await commitWave(
      { db: db2, kvs: kvs2, jiraAsUser: fakeJira, signer: signer2 },
      { waveId: plan2.waveId, planDigest: plan2.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now2 },
    );

    const a1 = plan2.assignments.find((a) => a.slotPath === 'H1.C1.R01.N01.G01')!;
    const a2 = plan2.assignments.find((a) => a.slotPath === 'H1.C1.R01.N01.G02')!;

    // 2a. Cross-cage HELD_FOR_NOC + replay (B5) + approveCrossCageSubstitution + replay (B5) + <= 24 stmts (B7)
    const held1 = await submitPortalScan(
      { db: db2, signer: signer2 },
      {
        waveId: plan2.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C1.R01.N01.G02',
          pulledSerial: 'SN-OLD-02',
          installedSerial: 'SN-SPB-01',
          powerOn: 'PENDING',
          clientRequestId: 'req-held-1',
        },
      },
    );
    expect(held1.outcome).toBe('HELD_FOR_NOC');

    const heldReplay = await submitPortalScan(
      { db: db2, signer: signer2 },
      {
        waveId: plan2.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C1.R01.N01.G02',
          pulledSerial: 'SN-OLD-02',
          installedSerial: 'SN-SPB-01',
          powerOn: 'PENDING',
          clientRequestId: 'req-held-1',
        },
      },
    );
    expect(heldReplay).toEqual(held1);

    counter2.reset();
    const approved = await approveCrossCageSubstitution(
      { db: db2, signer: signer2, mcpQueue: { async push() { return { jobId: 'j-2' }; } } },
      { waveId: plan2.waveId, slotPath: 'H1.C1.R01.N01.G02', actorAaid: 'noc-1', clientRequestId: 'req-approve-1' },
    );
    expect(approved.outcome).toBe('INSTALLED_PENDING_POWER_ON');
    expect(counter2.getCount()).toBeLessThanOrEqual(24);

    const approvedReplay = await approveCrossCageSubstitution(
      { db: db2, signer: signer2 },
      { waveId: plan2.waveId, slotPath: 'H1.C1.R01.N01.G02', actorAaid: 'noc-1', clientRequestId: 'req-approve-1' },
    );
    expect(approvedReplay).toEqual(approved);

    // Confirm power-on on slot 2 (<= 24 stmts)
    counter2.reset();
    const pwr2 = await confirmPowerOn(
      { db: db2 },
      { waveId: plan2.waveId, slotPath: 'H1.C1.R01.N01.G02', actorAaid: 'rh-1', evidence: 'PORTAL_POWER_ON_OK' },
    );
    expect(pwr2.verified).toBe(true);
    expect(counter2.getCount()).toBeLessThanOrEqual(24);

    // 2b. Scan slot 1 PENDING -> 1st DOA <= 24 stmts (B7) + DOA_PULL netbox_delta emitted (B6) + replay (B5)!
    await submitPortalScan(
      { db: db2, signer: signer2 },
      {
        waveId: plan2.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C1.R01.N01.G01',
          pulledSerial: 'SN-OLD-01',
          installedSerial: a1.serial!,
          powerOn: 'PENDING',
          clientRequestId: 'req-s1-inst-0',
        },
      },
    );

    counter2.reset();
    const doa1 = await reportPortalDoa(
      { db: db2, signer: signer2, mcpQueue: { async push() { return { jobId: 'j-doa-1' }; } } },
      {
        waveId: plan2.waveId,
        slotPath: 'H1.C1.R01.N01.G01',
        doaSerialScanned: a1.serial!,
        clientRequestId: 'req-doa-1',
        actorAaid: 'rh-1',
        channel: 'PORTAL',
      },
    );
    expect(doa1.outcome).toBe('DOA_RECORDED');
    expect(doa1.bayQuarantined).toBe(false);
    expect(doa1.retryPlan?.forAttempt).toBe(1);
    expect(counter2.getCount()).toBeLessThanOrEqual(24);

    // B6: Verify DOA_PULL emitted a live CUSTODY netbox_delta with new_serial = NULL!
    const doaDeltas = await db2.query<{ new_serial: string | null; ack_state: string }>(
      "SELECT new_serial, ack_state FROM netbox_delta WHERE slot_path = 'H1.C1.R01.N01.G01' AND ack_state = 'PENDING'",
    );
    expect(doaDeltas.length).toBe(1);
    expect(doaDeltas[0]!.new_serial).toBeNull();

    // B5: Replay 1st DOA exact same clientRequestId -> returns original result verbatim!
    const doa1Replay = await reportPortalDoa(
      { db: db2, signer: signer2 },
      {
        waveId: plan2.waveId,
        slotPath: 'H1.C1.R01.N01.G01',
        doaSerialScanned: a1.serial!,
        clientRequestId: 'req-doa-1',
        actorAaid: 'rh-1',
        channel: 'PORTAL',
      },
    );
    expect(doa1Replay).toEqual(doa1);

    // B4: Simulate spare CAS loss on retry_plan(for_attempt=1) -> must UNCONSUME so planRetryForSlot succeeds!
    const stolenSpare = doa1.retryPlan!.serial!;
    await db2.execute("UPDATE serial_unit SET state = 'RESERVED', location_ref = 'resv:SPC-A:OTHER' WHERE serial = ?", [
      stolenSpare,
    ]);
    await expect(
      reserveSpareFromRetryPlan(
        { db: db2, signer: signer2 },
        {
          waveId: plan2.waveId,
          slotPath: 'H1.C1.R01.N01.G01',
          planDigest: doa1.retryPlan!.planDigest,
          actorAaid: 'noc-1',
          channel: 'UI',
        },
      ),
    ).rejects.toMatchObject({ code: 'E_CONFLICT_CAS' });

    const replanned1 = await planRetryForSlot(
      { db: db2 },
      { waveId: plan2.waveId, slotPath: 'H1.C1.R01.N01.G01', reason: 'DOA_RETRY' },
    );
    expect(replanned1.retry.forAttempt).toBe(1);
    expect(replanned1.retry.serial).not.toBe(stolenSpare);

    counter2.reset();
    const res1 = await reserveSpareFromRetryPlan(
      { db: db2, signer: signer2 },
      {
        waveId: plan2.waveId,
        slotPath: 'H1.C1.R01.N01.G01',
        planDigest: replanned1.retry.planDigest,
        actorAaid: 'noc-1',
        channel: 'UI',
      },
    );
    expect(res1.attempt).toBe(1);
    expect(counter2.getCount()).toBeLessThanOrEqual(24);

    // Install attempt=1 PENDING -> 2nd DOA (REPEAT_DOA -> bay quarantined + wave VERIFIED) <= 24 stmts (B7)!
    await submitPortalScan(
      { db: db2, signer: signer2 },
      {
        waveId: plan2.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C1.R01.N01.G01',
          installedSerial: res1.serial!,
          powerOn: 'PENDING',
          clientRequestId: 'req-s1-inst-1',
        },
      },
    );

    counter2.reset();
    const doa2 = await reportPortalDoa(
      { db: db2, signer: signer2, mcpQueue: { async push() { return { jobId: 'j-doa-2' }; } } },
      {
        waveId: plan2.waveId,
        slotPath: 'H1.C1.R01.N01.G01',
        doaSerialScanned: res1.serial!,
        clientRequestId: 'req-doa-2',
        actorAaid: 'rh-1',
        channel: 'PORTAL',
      },
    );
    expect(doa2.bayQuarantined).toBe(true);
    expect(counter2.getCount()).toBeLessThanOrEqual(24);

    // Verify B3 explicitly: for_attempt = 2 works cleanly when for_attempt = 1 already exists in retry_plan!
    const harness3 = createTidbTestHarness({ interleaveAsync: false });
    const db3 = new DbClient({ driver: harness3.driver });
    const kvs3 = createMemoryKvsPort();
    await saveAppConfigV1(kvs3, { opsProjectKey: 'OPS', jsmAvailable: false });
    const now3 = await db3.nowDbMs();
    await seedMinimalWaveWorld(db3, { now: now3, slots: 1, sparesInA: 4, sparesInB: 0 });
    const plan3 = await planSwapWave({ db: db3 }, { createdBy: 'admin-1', mode: 'HARD_STALL', nowDbMs: now3 });
    await commitWave(
      { db: db3, kvs: kvs3, jiraAsUser: fakeJira },
      { waveId: plan3.waveId, planDigest: plan3.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now3 },
    );
    // Simulate attempt 0 EXPEDITE_PENDING -> upgrade attempt 1 -> FAILED_DOA -> planRetry attempt 2 -> reserve attempt 2!
    await db3.execute(
      "UPDATE swap_assignment SET scan_state = 'EXPEDITE_PENDING', assign_kind = 'EXPEDITE_RMA', assigned_serial = NULL, source_cage_id = NULL WHERE wave_id = ? AND attempt = 0",
      [plan3.waveId],
    );
    const rp1 = await planRetryForSlot({ db: db3 }, { waveId: plan3.waveId, slotPath: 'H1.C1.R01.N01.G01' });
    expect(rp1.retry.forAttempt).toBe(1);
    const r1 = await reserveSpareFromRetryPlan(
      { db: db3 },
      { waveId: plan3.waveId, slotPath: 'H1.C1.R01.N01.G01', planDigest: rp1.retry.planDigest, actorAaid: 'noc-1', channel: 'UI' },
    );
    expect(r1.attempt).toBe(1);
    await db3.execute(
      "UPDATE swap_assignment SET scan_state = 'FAILED_DOA' WHERE wave_id = ? AND slot_path = 'H1.C1.R01.N01.G01' AND attempt = 1",
      [plan3.waveId],
    );
    const rp2 = await planRetryForSlot({ db: db3 }, { waveId: plan3.waveId, slotPath: 'H1.C1.R01.N01.G01' });
    expect(rp2.retry.forAttempt).toBe(2);
    const r2 = await reserveSpareFromRetryPlan(
      { db: db3 },
      { waveId: plan3.waveId, slotPath: 'H1.C1.R01.N01.G01', planDigest: rp2.retry.planDigest, actorAaid: 'noc-1', channel: 'UI' },
    );
    expect(r2.attempt).toBe(2);

    // Verify B6 concurrency race: confirmPowerOn vs reportPortalDoa -> EXACTLY ONE succeeds, ZERO split-brain!
    const harness4 = createTidbTestHarness({ interleaveAsync: true });
    const db4 = new DbClient({ driver: harness4.driver });
    const kvs4 = createMemoryKvsPort();
    await saveAppConfigV1(kvs4, { opsProjectKey: 'OPS', jsmAvailable: false });
    const now4 = await db4.nowDbMs();
    await seedMinimalWaveWorld(db4, { now: now4, slots: 1, sparesInA: 3, sparesInB: 0 });
    const plan4 = await planSwapWave({ db: db4 }, { createdBy: 'admin-1', mode: 'HARD_STALL', nowDbMs: now4 });
    await commitWave(
      { db: db4, kvs: kvs4, jiraAsUser: fakeJira },
      { waveId: plan4.waveId, planDigest: plan4.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now4 },
    );
    const inst4 = plan4.assignments[0]!.serial!;
    const noopQueue = { async push() { return { jobId: 'race-q' }; } };
    await submitPortalScan(
      { db: db4, mcpQueue: noopQueue },
      {
        waveId: plan4.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: 'H1.C1.R01.N01.G01',
          pulledSerial: 'SN-OLD-01',
          installedSerial: inst4,
          powerOn: 'PENDING',
          clientRequestId: 'req-race-inst',
        },
      },
    );
    const [racePwr, raceDoa] = await Promise.allSettled([
      confirmPowerOn(
        { db: db4 },
        { waveId: plan4.waveId, slotPath: 'H1.C1.R01.N01.G01', actorAaid: 'rh-1', evidence: 'PORTAL_POWER_ON_OK' },
      ),
      reportPortalDoa(
        { db: db4, mcpQueue: noopQueue },
        {
          waveId: plan4.waveId,
          slotPath: 'H1.C1.R01.N01.G01',
          doaSerialScanned: inst4,
          clientRequestId: 'req-race-doa',
          actorAaid: 'rh-1',
          channel: 'PORTAL',
        },
      ),
    ]);
    const wins = [racePwr, raceDoa].filter((r) => r.status === 'fulfilled').length;
    expect(wins).toBe(1);
    if (racePwr.status === 'fulfilled') {
      const rmas = await db4.query<{ rma_id: string }>('SELECT rma_id FROM rma_case');
      expect(rmas.length).toBe(0);
    } else {
      const slotRow = await db4.query<{ slot_state: string }>(
        "SELECT slot_state FROM topo_slot WHERE slot_path = 'H1.C1.R01.N01.G01'",
      );
      expect(slotRow[0]!.slot_state).toBe('FAULTED');
    }

    expect(a2.serial).toBeTruthy();
    harness.close();
    harness2.close();
    harness3.close();
    harness4.close();
  });

  it('B8, B9 & M1: J2 enqueues SYNC_PORTAL_PARTICIPANTS strictly AFTER ACTIVE+issueKey, pinned re-solve respects tech_cap_swaps, J0 403 reverts EXPEDITE_PENDING, 100% lost claims throws E_CONFLICT_CAS', async () => {
    const harness = createTidbTestHarness({ interleaveAsync: false });
    const db = new DbClient({ driver: harness.driver });
    const kvs = createMemoryKvsPort();
    await saveAppConfigV1(kvs, {
      opsProjectKey: 'OPS',
      jsmAvailable: true,
      serviceDeskId: '1',
      waveRequestTypeId: '10',
    });
    const now = await db.nowDbMs();

    // B8: J2 ordering assertion
    await seedMinimalWaveWorld(db, { now, slots: 1, sparesInA: 1, sparesInB: 0 });
    let jsmCallCount = 0;
    const j2Jira = createFakeAsUserJiraPort(async (routeObj, init) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      if (url === '/rest/servicedeskapi/request' && init?.method === 'POST') {
        jsmCallCount++;
        return jsmCallCount === 1 ? jsonRes(400, { errorMessage: 'participants disallowed' }) : jsonRes(201, { issueKey: 'OPS-J2' });
      }
      return jsonRes(200, {});
    });

    const planJ2 = await planSwapWave({ db }, { createdBy: 'admin-1', mode: 'HARD_STALL', nowDbMs: now });
    let observedStatusAtPush = '';
    let observedKeyAtPush: string | null = null;
    await commitWave(
      {
        db,
        kvs,
        jiraAsUser: j2Jira,
        mcpQueue: {
          async push() {
            const rows = await db.query<{ status: string; jira_issue_key: string | null }>(
              'SELECT status, jira_issue_key FROM swap_wave WHERE wave_id = ?',
              [planJ2.waveId],
            );
            observedStatusAtPush = String(rows[0]?.status ?? '');
            observedKeyAtPush = rows[0]?.jira_issue_key ? String(rows[0].jira_issue_key) : null;
            return { jobId: 'sync-j2' };
          },
        },
      },
      { waveId: planJ2.waveId, planDigest: planJ2.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now },
    );
    expect(observedStatusAtPush).toBe('ACTIVE');
    expect(observedKeyAtPush).toBe('OPS-J2');

    // B9.1 + B9.2 + B9.3 + M1 on a fresh harness
    const harness2 = createTidbTestHarness({ interleaveAsync: false });
    const db2 = new DbClient({ driver: harness2.driver });
    const kvs2 = createMemoryKvsPort();
    await saveAppConfigV1(kvs2, { opsProjectKey: 'OPS', jsmAvailable: false });
    const now2 = await db2.nowDbMs();

    // 3 slots, SPC-A techCap=1 (2 spares), SPC-B techCap=1 (2 spares) -> initial plan: 1 SPC-A, 1 SPC-B, 1 EXPEDITE_RMA
    await seedMinimalWaveWorld(db2, { now: now2, slots: 3, sparesInA: 2, sparesInB: 2, techCapA: 1, techCapB: 1 });
    const planB9 = await planSwapWave({ db: db2 }, { createdBy: 'admin-1', mode: 'HARD_STALL', nowDbMs: now2 });
    const spbAssign = planB9.assignments.find((a) => a.sourceCage === 'SPC-B')!;
    expect(spbAssign).toBeDefined();

    // Steal SPC-B's planned serial so SPC-A succeeds (pinned=1, exhausting SPC-A techCap=1!) and SPC-B triggers pinned re-solve
    await db2.execute("UPDATE serial_unit SET state = 'RESERVED', location_ref = 'resv:SPC-B:EXT' WHERE serial = ?", [
      spbAssign.serial!,
    ]);

    // J0 403 -> also verifies B9.3 (EXPEDITE_PENDING reverted to PLANNED) after pinned re-solve respected techCapA=1!
    const forbiddenJira = createFakeAsUserJiraPort(async () => jsonRes(403, { errorMessages: ['Forbidden'] }));
    await expect(
      commitWave(
        { db: db2, kvs: kvs2, jiraAsUser: forbiddenJira },
        { waveId: planB9.waveId, planDigest: planB9.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now2 },
      ),
    ).rejects.toMatchObject({ code: 'E_JSM_CREATE_FORBIDDEN' });

    const post403 = await db2.query<{ source_cage_id: string | null; scan_state: string }>(
      'SELECT source_cage_id, scan_state FROM swap_assignment WHERE wave_id = ? AND attempt = 0',
      [planB9.waveId],
    );
    // B9.1: SPC-A must NEVER have > 1 assignment (tech_cap_swaps = 1)
    expect(post403.filter((r) => r.source_cage_id === 'SPC-A').length).toBeLessThanOrEqual(1);
    // B9.3: ALL assignments reverted cleanly to PLANNED (zero leftover EXPEDITE_PENDING)
    expect(post403.every((r) => r.scan_state === 'PLANNED')).toBe(true);

    // M1: 100% lost slot claims throws E_CONFLICT_CAS and creates ZERO Jira issues!
    await db2.execute("UPDATE topo_slot SET claim_wave_id = 'OTHER-WAVE'");
    let jiraCreated = 0;
    const spyJira = createFakeAsUserJiraPort(async () => {
      jiraCreated++;
      return jsonRes(201, { key: 'OPS-NEVER' });
    });
    const freshWave = await db2.query<{ plan_digest: string }>('SELECT plan_digest FROM swap_wave WHERE wave_id = ?', [
      planB9.waveId,
    ]);
    await expect(
      commitWave(
        { db: db2, kvs: kvs2, jiraAsUser: spyJira },
        {
          waveId: planB9.waveId,
          planDigest: String(freshWave[0]!.plan_digest),
          actorAaid: 'admin-1',
          channel: 'UI',
          nowDbMs: now2 + 1000,
          idempotencyKey: 'commit-all-lost',
        },
      ),
    ).rejects.toMatchObject({ code: 'E_CONFLICT_CAS' });
    expect(jiraCreated).toBe(0);

    harness.close();
    harness2.close();
  });

  it('B10: delayed old-serial fault cannot corrupt healthy replacement; benign XID:63 excluded from lot failures; WARN uses observedAtMs; Bad-Bay stores exact headline; XID:64 escalates XID:63', async () => {
    const harness = createTidbTestHarness({ interleaveAsync: false });
    const db = new DbClient({ driver: harness.driver });
    const now = await db.nowDbMs();

    await seedMinimalWaveWorld(db, { now, slots: 3, sparesInA: 0, sparesInB: 0 });
    await db.execute("UPDATE topo_slot SET slot_state = 'HEALTHY'");

    // B10.1: Delayed XID:48 for old serial SN-OLD-REPLACED on G01 (now hosting SN-OLD-01) must NOT fault G01!
    await ingestSignals(
      { db },
      {
        ingestChannel: 'MCP',
        reporter: 'noc-1',
        nowDbMs: now,
        structuredSignals: [
          {
            slotPath: 'H1.C1.R01.N01.G01',
            serial: 'SN-OLD-REPLACED',
            signalCode: 'XID:48',
            observedAt: Math.floor((now - 60_000) / 1000),
          },
        ],
      },
    );
    const g01 = await db.query<{ slot_state: string }>(
      "SELECT slot_state FROM topo_slot WHERE slot_path = 'H1.C1.R01.N01.G01'",
    );
    expect(g01[0]!.slot_state).toBe('HEALTHY');

    // B10.2: Benign single XID:63 (RESET_REQUIRED) on healthy INSTALLED card must NOT count as lot early failure!
    await ingestSignals(
      { db },
      {
        ingestChannel: 'MCP',
        reporter: 'noc-1',
        nowDbMs: now,
        structuredSignals: [
          {
            slotPath: 'H1.C1.R01.N01.G01',
            serial: 'SN-OLD-01',
            signalCode: 'XID:63',
            observedAt: Math.floor(now / 1000),
          },
        ],
      },
    );
    await recomputeLotHealthAll({ db }, { nowDbMs: now });
    const lot = await db.query<{ k_fail: number }>(
      "SELECT k_fail FROM lot_health WHERE sku_class = 'H100-SXM5-80G' AND lot_id = 'LOT-OK-1'",
    );
    expect(Number(lot[0]?.k_fail ?? 0)).toBe(0);

    // B10.3: WARN (DCGM:THERMAL_VIOLATION) sets warn_until = observedAtMs + 24h (not nowDb + 24h)
    const obs10hAgo = Math.floor((now - 10 * 3_600_000) / 1000) * 1000;
    await ingestSignals(
      { db },
      {
        ingestChannel: 'MCP',
        reporter: 'noc-1',
        nowDbMs: now,
        structuredSignals: [
          {
            slotPath: 'H1.C1.R01.N01.G02',
            serial: 'SN-OLD-02',
            signalCode: 'DCGM:THERMAL_VIOLATION',
            observedAt: Math.floor(obs10hAgo / 1000),
          },
        ],
      },
    );
    const g02 = await db.query<{ slot_state: string; warn_until: number }>(
      "SELECT slot_state, warn_until FROM topo_slot WHERE slot_path = 'H1.C1.R01.N01.G02'",
    );
    expect(g02[0]!.slot_state).toBe('WARN');
    expect(Number(g02[0]!.warn_until)).toBe(obs10hAgo + 24 * 3_600_000);

    // B10.4: Bad-Bay quarantine stores exact SSOT headline in topo_slot.bay_reason
    await ingestSignals(
      { db },
      {
        ingestChannel: 'MCP',
        reporter: 'noc-1',
        nowDbMs: now,
        structuredSignals: [
          {
            slotPath: 'H1.C1.R01.N01.G02',
            serial: 'SN-PREV-A',
            signalCode: 'XID:79',
            observedAt: Math.floor((now - 5 * 86_400_000) / 1000),
          },
          {
            slotPath: 'H1.C1.R01.N01.G02',
            serial: 'SN-OLD-02',
            signalCode: 'XID:79',
            observedAt: Math.floor(now / 1000),
          },
        ],
      },
    );
    const g02Bay = await db.query<{ bay_state: string; bay_reason: string | null }>(
      "SELECT bay_state, bay_reason FROM topo_slot WHERE slot_path = 'H1.C1.R01.N01.G02'",
    );
    expect(g02Bay[0]!.bay_state).toBe('QUARANTINED');
    expect(g02Bay[0]!.bay_reason).toContain("It's the slot, not the card.");

    // B10.5: Prior XID:64 on SN-OLD-03 immediately escalates a single XID:63 to SWAP -> FAULTED!
    await db.execute(
      "INSERT INTO fault_event (dedupe_hash, event_id, slot_path, serial, gpu_uuid, signal_code, xid_code, fault_axis, policy, observed_at, observed_src, ingest_channel, raw_excerpt, reporter, applied_at, demo_batch_id) VALUES (?, ?, 'H1.C1.R01.N01.G03', 'SN-OLD-03', NULL, 'XID:64', 64, 'CARD_HW', 'SWAP', ?, 'INGEST_TIME', 'MCP', 'remap fail', 'noc-1', ?, NULL)",
      ['a'.repeat(64), '01ARZ3NDEKTSV4RRFFQ69G5F99', now - 1000, now - 1000],
    );
    await ingestSignals(
      { db },
      {
        ingestChannel: 'MCP',
        reporter: 'noc-1',
        nowDbMs: now,
        structuredSignals: [
          {
            slotPath: 'H1.C1.R01.N01.G03',
            serial: 'SN-OLD-03',
            signalCode: 'XID:63',
            observedAt: Math.floor(now / 1000),
          },
        ],
      },
    );
    const g03 = await db.query<{ slot_state: string }>(
      "SELECT slot_state FROM topo_slot WHERE slot_path = 'H1.C1.R01.N01.G03'",
    );
    expect(g03[0]!.slot_state).toBe('FAULTED');

    harness.close();
  });

  it('B11: grounding verifier blocks all 7 adversarial bypasses (signed inversion, lowercase slot, digitless cage, 8-hex PCI, heading+number, non-http/protocol-relative URLs) while allowing faithful negative numbers', () => {
    const facts: FactSheetV1 = {
      v: 1,
      kind: 'WORK_INSTRUCTION',
      title: 'Wave Work Instruction',
      ids: ['H1.C1.R01.N01.G01', 'SN-SPA-01', 'SPC-A', '0000:1b:00.0'],
      numbers: [1203, -500],
      displayStrings: ['$1,203', '6.1%–19.0%'],
      counts: { assignments: 1 },
      facts: { slot: 'H1.C1.R01.N01.G01' },
    };

    // 1. Negative sign inversion MUST FAIL; faithful negative number -500 MUST PASS
    expect(verifyLlmGrounding('Savings are -$1,203 on H1.C1.R01.N01.G01.', facts).ok).toBe(false);
    expect(verifyLlmGrounding('Delta is -500 and range is 6.1%–19.0% for H1.C1.R01.N01.G01.', facts).ok).toBe(true);
    // 2. Lowercase slot path bypass MUST FAIL
    expect(verifyLlmGrounding('Check h9.c9.r99.n99.g99 immediately.', facts).ok).toBe(false);
    // 3. Digitless cage ID bypass MUST FAIL
    expect(verifyLlmGrounding('Pull spare from SPC-Z instead.', facts).ok).toBe(false);
    // 4. 8-hex PCI bypass MUST FAIL
    expect(verifyLlmGrounding('Fault on 00000000:ff:00.0 detected.', facts).ok).toBe(false);
    // 5. Heading + number chaining MUST FAIL
    expect(verifyLlmGrounding('## 99. Hallucinated Priority', facts).ok).toBe(false);
    // 6. All forbidden URL schemes & protocol-relative URLs MUST FAIL
    expect(verifyLlmGrounding('Click javascript:alert(1) now.', facts).ok).toBe(false);
    expect(verifyLlmGrounding('Email mailto:ops@example.com for help.', facts).ok).toBe(false);
    expect(verifyLlmGrounding('Open data:text/html,hi to proceed.', facts).ok).toBe(false);
    expect(verifyLlmGrounding('Visit //evil.example/payload for logs.', facts).ok).toBe(false);
  });

  it('B12 & M5: generateLemonEscalationPack detects tampered cage chain (never hardcoded valid) and preserves prunedHistory after P-PRUNE', async () => {
    const harness = createTidbTestHarness({ interleaveAsync: false });
    const db = new DbClient({ driver: harness.driver });
    const kvs = createMemoryKvsPort();
    await adminRotateSigningKey({ db, kvs }, { purpose: 'CUSTODY', actorAaid: 'admin-1' });
    const signer = createKvsSigner(kvs);
    const now = await db.nowDbMs();

    await seedMinimalWaveWorld(db, { now, slots: 1, sparesInA: 1, sparesInB: 0 });
    await ensureCageLedgerHead(db, 'SPC-A', null, now);
    await appendCustodyBlock(
      db,
      {
        cageId: 'SPC-A',
        intentId: generateUlid({ nowMs: () => now }, createCryptoPrngPort()),
        channel: 'UI',
        actorAaid: 'admin-1',
        issueKey: null,
        waveId: null,
        moves: [
          {
            serial: 'SN-OLD-01',
            fromLoc: 'cage:SPC-A',
            toLoc: 'slot:H1.C1.R01.N01.G01',
            eventType: 'SWAP_INSTALL',
            serialVersion: 1,
          },
        ],
      },
      { signer, nowDbMs: now },
    );

    await upsertLineage(db, {
      lineage_id: 'LIN-OLD-1',
      root_serial: 'SN-OLD-01',
      generations: 2,
      rma_count_365d: 2,
      lemon_level: 2,
      escalation_pack_id: null,
      updated_at: now,
      demo_batch_id: null,
    });
    await insertRmaCase(db, {
      rma_id: 'RMA-1',
      serial: 'SN-OLD-01',
      lineage_id: 'LIN-OLD-1',
      state: 'BENCH_FAIL',
      trigger_event_id: null,
      fault_axis: 'CARD_HW',
      oem_rma_ref: null,
      jira_issue_key: null,
      replacement_serial: null,
      opened_at: now - 10_000,
      updated_at: now - 10_000,
      closed_at: 0,
      demo_batch_id: null,
    });
    await insertRmaCase(db, {
      rma_id: 'RMA-2',
      serial: 'SN-OLD-01',
      lineage_id: 'LIN-OLD-1',
      state: 'BENCH_FAIL',
      trigger_event_id: null,
      fault_axis: 'CARD_HW',
      oem_rma_ref: null,
      jira_issue_key: null,
      replacement_serial: null,
      opened_at: now - 5_000,
      updated_at: now - 5_000,
      closed_at: 0,
      demo_batch_id: null,
    });

    // Tamper leg 0 -> Lemon pack MUST report verified: false, rootSignatureStatus: 'INVALID'!
    await db.execute("UPDATE custody_leg SET entry_hash = ? WHERE cage_id = 'SPC-A' AND seq = 1 AND leg = 0", [
      'e'.repeat(64),
    ]);
    const tamperedPack = await generateLemonEscalationPack(
      { db, signer },
      { lineageId: 'LIN-OLD-1', actorAaid: 'noc-1', nowDbMs: now },
    );
    const parsedBundle = JSON.parse(tamperedPack.bundleJson) as {
      chainRoots: Array<{ cageId: string; verified: boolean; rootSignatureStatus: string }>;
    };
    expect(parsedBundle.chainRoots[0]?.verified).toBe(false);
    expect(parsedBundle.chainRoots[0]?.rootSignatureStatus).toBe('INVALID');

    // M5: After pruning cage legs completely, prunedHistory still appears via last_custody_ref + pruned_seal_id
    await db.execute("UPDATE cage_ledger_head SET pruned_through_seq = 1, pruned_seal_id = 'SEAL-PRUNED-1' WHERE cage_id = 'SPC-A'");
    await db.execute("DELETE FROM custody_leg WHERE cage_id = 'SPC-A' AND seq <= 1");
    const prunedPack = await generateLemonEscalationPack(
      { db, signer },
      { lineageId: 'LIN-OLD-1', actorAaid: 'noc-1', nowDbMs: now + 100 },
    );
    const prunedBundle = JSON.parse(prunedPack.bundleJson) as {
      prunedHistory?: Array<{ cageId: string; sealId: string }>;
    };
    expect(prunedBundle.prunedHistory?.some((p) => p.cageId === 'SPC-A' && p.sealId === 'SEAL-PRUNED-1')).toBe(true);

    harness.close();
  });

  it('B13 & M5: bridge handles > 1,000 deltas (32-part backpressure, newest primaryCage, oldest REJECTED, chunked PUBLISHED), cursor overrides sinceSeq, and ACK persists netboxObjectId', async () => {
    const harness = createTidbTestHarness({ interleaveAsync: false });
    const db = new DbClient({ driver: harness.driver });
    const kvs = createMemoryKvsPort();
    await adminRotateSigningKey({ db, kvs }, { purpose: 'BRIDGE', actorAaid: 'admin-1' });
    const signer = createKvsSigner(kvs);
    const now = await db.nowDbMs();

    await seedMinimalWaveWorld(db, { now, slots: 1, sparesInA: 0, sparesInB: 0 });
    const prng = createCryptoPrngPort();

    // Insert 1 oldest REJECTED delta (seq 1, SPC-A) + 1,250 PENDING deltas (seq 2..1251, newest in SPC-B)
    const rejId = generateUlid({ nowMs: () => now }, prng);
    const rejCompiled = compileNetboxPatch({
      deltaId: rejId,
      cageId: 'SPC-A',
      custodySeq: 1,
      slotPath: 'H1.C1.R01.N01.G00',
      origin: 'CUSTODY',
      targetKind: 'MODULE',
      netboxObjectId: null,
      selector: { device: 'h1-c1-r01-n01', module_bay: 'GPU0' },
      preconditionSerial: null,
      newSerial: 'SN-REJ',
      hotswapRef: 'OPS-999',
    });
    await insertNetboxDeltaWithSupersession(db, {
      delta_id: rejId,
      cage_id: 'SPC-A',
      custody_seq: 1,
      slot_path: 'H1.C1.R01.N01.G00',
      origin: 'CUSTODY',
      dedupe_key: rejCompiled.dedupeKey,
      order_key: rejCompiled.orderKey,
      wave_id: null,
      jira_issue_key: 'OPS-999',
      target_kind: 'MODULE',
      netbox_object_id: null,
      selector_json: JSON.stringify({ device: 'h1-c1-r01-n01', module_bay: 'GPU0' }),
      precondition_serial: null,
      precondition_alt_serial: null,
      new_serial: 'SN-REJ',
      patch_json: JSON.stringify(rejCompiled.patch),
      created_at: now,
      demo_batch_id: null,
    });
    await db.execute("UPDATE netbox_delta SET ack_state = 'REJECTED' WHERE delta_id = ?", [rejId]);

    let firstPendingOrderKey = '';
    let sampleDeltaId = '';
    for (let i = 1; i <= 1250; i++) {
      const did = generateUlid({ nowMs: () => now + i }, prng);
      const cage = i === 1250 ? 'SPC-B' : 'SPC-A';
      const sp = `H1.C1.R${String(Math.floor(i / 8) + 1).padStart(2, '0')}.N01.G0${(i % 8) + 1}`;
      const seq = i + 1;
      const compiled = compileNetboxPatch({
        deltaId: did,
        cageId: cage,
        custodySeq: seq,
        slotPath: sp,
        origin: 'CUSTODY',
        targetKind: 'MODULE',
        netboxObjectId: null,
        selector: { device: `node-${i}`, module_bay: `GPU${(i % 8) + 1}` },
        preconditionSerial: null,
        newSerial: `SN-NEW-${String(i).padStart(4, '0')}-${'X'.repeat(40)}`,
        hotswapRef: 'OPS-999',
      });
      if (i === 1) {
        firstPendingOrderKey = compiled.orderKey;
        sampleDeltaId = did;
      }
      await db.execute(
        "INSERT INTO netbox_delta (delta_id, cage_id, custody_seq, slot_path, origin, dedupe_key, order_key, wave_id, jira_issue_key, target_kind, netbox_object_id, selector_json, precondition_serial, precondition_alt_serial, new_serial, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at, demo_batch_id) VALUES (?, ?, ?, ?, 'CUSTODY', ?, ?, NULL, 'OPS-999', 'MODULE', NULL, ?, NULL, NULL, ?, ?, 'PENDING', NULL, NULL, 0, 0, ?, NULL)",
        [
          did,
          cage,
          seq,
          sp,
          compiled.dedupeKey,
          compiled.orderKey,
          JSON.stringify({ device: `node-${i}`, module_bay: `GPU${(i % 8) + 1}` }),
          `SN-NEW-${i}`,
          JSON.stringify(compiled.patch),
          now + i,
        ],
      );
    }

    const storedProps = new Map<string, Record<string, unknown>>();
    const brgJira = createFakeAsUserJiraPort(async (routeObj, init) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      const m = /\/properties\/([^/?]+)/.exec(url);
      if (m && init?.method === 'PUT') {
        storedProps.set(m[1]!, JSON.parse(init.body ?? '{}'));
        return jsonRes(200, {});
      }
      if (m && init?.method === 'GET') {
        return storedProps.has(m[1]!) ? jsonRes(200, { value: storedProps.get(m[1]!) }) : jsonRes(404, {});
      }
      return jsonRes(200, {});
    });

    const pub = await publishPropertiesForIssue({
      db,
      jiraPort: brgJira,
      signer,
      issueKey: 'OPS-999',
      workerOwnerId: 'w-1',
      nowDbMs: now + 5000,
    });
    // Oldest REJECTED beyond 1,000 rows MUST still be seen!
    expect(pub.ackState).toBe('REJECTED');
    expect(storedProps.get('hotswap_dcim')?.cageId).toBe('SPC-B');
    expect(storedProps.get('hotswap_dcim')?.pendingCount).toBe(1250);
    expect(pub.bundleParts).toBeLessThanOrEqual(32);
    expect(pub.publishedMarkedCount).toBe(pub.includedDeltaCount);

    // B13.4: cursor overrides sinceSeq even when sinceSeq > remaining rows' custody_seq!
    const cs = await exportNetboxChangeset({
      db,
      signer,
      sinceSeq: 999_999,
      cursor: firstPendingOrderKey,
      limit: 5,
    });
    expect(cs.deltas.length).toBe(5);
    expect(cs.deltas[0]!.custodySeq).toBe(3);

    // M5: applySignedNetboxAck persists netboxObjectId!
    await applySignedNetboxAck({
      db,
      nowDbMs: now + 6000,
      mcpQueue: { async push() { return { jobId: 'ack-q' }; } },
      ack: {
        v: 1,
        runnerId: 'runner-1',
        cageId: 'SPC-A',
        results: [{ deltaId: sampleDeltaId, outcome: 'ACKED', netboxObjectId: 4242, appliedAt: now + 6000 }],
        witnessed: [],
      },
    });
    const ackedRow = await db.query<{ netbox_object_id: number | null; ack_state: string }>(
      'SELECT netbox_object_id, ack_state FROM netbox_delta WHERE delta_id = ?',
      [sampleDeltaId],
    );
    expect(ackedRow[0]!.ack_state).toBe('ACKED');
    expect(Number(ackedRow[0]!.netbox_object_id)).toBe(4242);

    harness.close();
  });

  it('B14 & M2: prod collision blocks seedDemoWorld (E_SEED_COLLISION), cleanup reports 403 fallback failures honestly, drift resume preserves counts, and probeValidatorLive missing Done returns INCONCLUSIVE', async () => {
    const harness = createTidbTestHarness({ interleaveAsync: false });
    const db = new DbClient({ driver: harness.driver });
    const kvs = createMemoryKvsPort();
    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: false });
    const now = await db.nowDbMs();

    // B14.1: Non-demo spare_cage 'SPC-A' collides -> seedDemoWorld throws E_SEED_COLLISION without overwriting it!
    await upsertSpareCage(db, {
      cage_id: 'SPC-A',
      site_code: 'PROD-SITE',
      hall: 'H9',
      project_key: 'PROD',
      tech_cap_swaps: 99,
      labor_cents: 1000,
      remote_hands_aaids: '[]',
      bridge_issue_key: null,
      demo_batch_id: null,
    });
    await expect(
      seedDemoWorld({ db }, { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin-1', nowDbMs: now }),
    ).rejects.toMatchObject({ code: 'E_SEED_COLLISION' });
    const prodCage = await db.query<{ site_code: string }>("SELECT site_code FROM spare_cage WHERE cage_id = 'SPC-A'");
    expect(prodCage[0]!.site_code).toBe('PROD-SITE');

    // M2: probeValidatorLive with NO Done-category transition MUST return INCONCLUSIVE (not NOT_ATTACHED)!
    const noDoneJira = createFakeAsUserJiraPort(async (routeObj, init) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      if (url === '/rest/api/3/issue' && init?.method === 'POST') return jsonRes(201, { key: 'OPS-P1' });
      if (url.includes('/transitions') && init?.method === 'GET') {
        return jsonRes(200, { transitions: [{ id: '11', name: 'In Progress', to: { statusCategory: { key: 'indeterminate' } } }] });
      }
      if (init?.method === 'DELETE') return jsonRes(204, {});
      return jsonRes(200, {});
    });
    const probeRes = await probeValidatorLive({ db, kvs, jiraAsUser: noDoneJira }, { actorAaid: 'admin-1', nowDbMs: now });
    expect(probeRes.status).toBe('INCONCLUSIVE');
    expect(probeRes.cleanupOk).toBe(true);

    // B14.2: cleanupDemoBatch with 403 delete + failing fallback transition MUST record failure & issuesNeutralized === 0!
    await db.execute(
      "INSERT INTO demo_batch (batch_id, seed, profile, status, created_by, created_at, cleaned_at, counts_json) VALUES ('BATCH-1', 1, 'S', 'ACTIVE', 'admin-1', ?, 0, '{}')",
      [now],
    );
    await db.execute("INSERT INTO demo_artifact (batch_id, kind, ref) VALUES ('BATCH-1', 'ISSUE', 'OPS-901')");
    const failingFallbackJira = createFakeAsUserJiraPort(async (routeObj, init) => {
      const url = String((routeObj as unknown as { value?: string }).value ?? routeObj);
      if (init?.method === 'DELETE') return jsonRes(403, {});
      if (url.includes('/transitions') && init?.method === 'GET') {
        return jsonRes(200, { transitions: [{ id: '31', name: 'Done', to: { statusCategory: { key: 'done' } } }] });
      }
      if (url.includes('/transitions') && init?.method === 'POST') return jsonRes(403, { errorMessages: ['Denied'] });
      if (init?.method === 'PUT') return jsonRes(204, {});
      return jsonRes(200, { key: 'OPS-901', fields: { summary: 'Demo' } });
    });
    const cleanFail = await cleanupDemoBatch({ db, batchId: 'BATCH-1', jiraForCleanup: failingFallbackJira, nowDbMs: now });
    expect(cleanFail.issuesNeutralized).toBe(0);
    expect(cleanFail.failures.length).toBe(1);

    // B14.3: runDriftReconciliation resume after PAUSED_BUDGET hydrates prior counts!
    await insertSnapshot(db, {
      snapshot_id: 'SNAP-NB-1',
      kind: 'NETBOX',
      source: 'CLI',
      status: 'READY',
      expected_chunks: 1,
      received_chunks: 1,
      row_count: 2,
      content_sha: '0'.repeat(64),
      coverage_json: null,
      created_at: now,
      created_by: 'admin-1',
      demo_batch_id: null,
    });
    await insertSnapshotRowsBatch(db, [
      { snapshot_id: 'SNAP-NB-1', slot_path: 'H1.C1.R01.N01.G01', serial: 'SN-NB-1', ext_id: 1, ext_selector: null, demo_batch_id: null },
      { snapshot_id: 'SNAP-NB-1', slot_path: 'H1.C1.R01.N01.G02', serial: 'SN-NB-2', ext_id: 2, ext_selector: null, demo_batch_id: null },
    ]);
    // Insert a paused drift_run at cursor H1.C1.R01.N01.G01 with 1 prior WALKDOWN_REQ counted
    await db.execute(
      "INSERT INTO drift_run (run_id, netbox_snapshot_id, telemetry_snapshot_id, status, cursor_path, counts_json, started_at, finished_at, created_by, demo_batch_id) VALUES ('DRIFT-RESUME-1', 'SNAP-NB-1', NULL, 'PAUSED_BUDGET', 'H1.C1.R01.N01.G01', ?, ?, 0, 'admin-1', NULL)",
      [
        JSON.stringify({
          IN_FLIGHT: 0,
          CONVERGED: 0,
          NETBOX_STALE: 0,
          UNRECORDED_SWAP: 0,
          WALKDOWN_REQ: 1,
          CONFLICT_3WAY: 0,
          CONVERGED_UNOBSERVED: 0,
          UNVERIFIED_DIVERGENCE: 0,
        }),
        now,
      ],
    );
    const gov = new SqlJobGovernor({ maxSqlMsPer60s: 60_000, maxWallMs: 60_000 });
    const resumed = await runDriftReconciliation(
      { db },
      {
        runId: 'DRIFT-RESUME-1',
        netboxSnapshotId: 'SNAP-NB-1',
        actorAaid: 'admin-1',
        resumeCursorPath: 'H1.C1.R01.N01.G01',
        governor: gov,
        nowDbMs: now + 100,
      },
    );
    expect(resumed.status).toBe('DONE');
    // Must preserve hydrated page-1 WALKDOWN_REQ (1) AND add resumed page-2 UNVERIFIED_DIVERGENCE (1)!
    expect(resumed.counts.WALKDOWN_REQ).toBe(1);
    expect(resumed.counts.UNVERIFIED_DIVERGENCE).toBe(1);

    harness.close();
  });

  it('R2-1..R2-7: composite (seq,leg) pagination across multi-page blocks + orphans, cross-slot replay isolation, worst-case Class M1 <= 24 with live expedites, Unicode minus & .5 grounding', async () => {
    const harness = createTidbTestHarness({ interleaveAsync: false });
    const db = new DbClient({ driver: harness.driver });
    const now = await db.nowDbMs();

    // R2-1: Single block with 60 legs (30 moves) + 15 orphan PENDING rows at seq=1, paged at pageSize=20 -> all 60 canonical legs intact!
    await ensureCageLedgerHead(db, 'SPC-BIG', null, now);
    const moves = Array.from({ length: 30 }, (_, i) => ({
      serial: `SN-BIG-${String(i + 1).padStart(3, '0')}`,
      fromLoc: 'external:genesis',
      toLoc: 'cage:SPC-BIG',
      eventType: 'GENESIS' as const,
      serialVersion: 1,
    }));
    await appendCustodyBlock(
      db,
      {
        cageId: 'SPC-BIG',
        intentId: generateUlid({ nowMs: () => now }, createCryptoPrngPort()),
        channel: 'SEEDER',
        actorAaid: 'admin-1',
        issueKey: null,
        waveId: null,
        moves,
      },
      { nowDbMs: now },
    );
    // Inject 15 orphan PENDING legs at seq=1 with a different intent_id
    for (let j = 0; j < 15; j++) {
      await db.execute(
        "INSERT INTO custody_leg (cage_id, seq, leg, intent_id, prev_intent_id, serial, loc_ref, delta, event_type, channel, serial_version, actor_aaid, issue_key, wave_id, prev_hash, entry_hash, commit_state, created_at, demo_batch_id) VALUES ('SPC-BIG', 1, ?, '01ORPHANINTENT000000000000', NULL, 'SN-ORPH', 'cage:SPC-BIG', 1, 'GENESIS', 'SEEDER', 1, 'admin-1', NULL, NULL, ?, ?, 'PENDING', ?, NULL)",
        [1000 + j, '0'.repeat(64), '1'.repeat(64), now],
      );
    }
    const paged = await listAllCanonicalLegsForCage(db, 'SPC-BIG', 0, 1, 20);
    expect(paged.legs.length).toBe(60);
    expect(paged.legs[0]!.leg).toBe(0);
    expect(paged.legs[59]!.leg).toBe(59);

    // R2-3 & R2-4: Worst-case Class M1 <= 24 (cold home cage + same-cage sub + last slot VERIFIED + live_expedite_count > 0)
    // AND cross-slot clientRequestId isolation!
    const h2 = createTidbTestHarness({ interleaveAsync: false });
    const cnt2 = createCountingDriver(h2.driver);
    const db2 = new DbClient({ driver: cnt2.driver });
    const kvs2 = createMemoryKvsPort();
    await saveAppConfigV1(kvs2, { opsProjectKey: 'OPS', jsmAvailable: false });
    await adminRotateSigningKey({ db: db2, kvs: kvs2 }, { purpose: 'CUSTODY', actorAaid: 'admin-1' });
    const signer2 = createKvsSigner(kvs2);
    const now2 = await db2.nowDbMs();

    // 2 slots in SPC-A (cold home cage), 0 spares in SPC-A, 2 spares in SPC-B with techCapB=1 -> 1 SPARE from SPC-B + 1 EXPEDITE_PENDING!
    await seedMinimalWaveWorld(db2, { now: now2, slots: 2, sparesInA: 0, sparesInB: 2, techCapA: 4, techCapB: 1 });
    const fakeJira = createFakeAsUserJiraPort(async () => jsonRes(201, { key: 'OPS-R2' }));
    const planR2 = await planSwapWave({ db: db2 }, { createdBy: 'admin-1', mode: 'HARD_STALL', nowDbMs: now2 });
    await commitWave(
      { db: db2, kvs: kvs2, jiraAsUser: fakeJira, signer: signer2 },
      { waveId: planR2.waveId, planDigest: planR2.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now2 },
    );
    const sparedAssign = planR2.assignments.find((a) => a.kind === 'SPARE')!;
    const expediteAssign = planR2.assignments.find((a) => a.kind === 'EXPEDITE_RMA')!;
    const otherSpareInB = ['SN-SPB-01', 'SN-SPB-02'].find((s) => s !== sparedAssign.serial)!;
    const pulledSn = sparedAssign.slotPath.endsWith('G01') ? 'SN-OLD-01' : 'SN-OLD-02';

    // Confirm home cage SPC-A is completely cold (0 rows in cage_ledger_head)
    expect((await db2.query("SELECT cage_id FROM cage_ledger_head WHERE cage_id = 'SPC-A'")).length).toBe(0);

    cnt2.reset();
    const worstScan = await submitPortalScan(
      { db: db2, signer: signer2, mcpQueue: { async push() { return { jobId: 'q-worst' }; } } },
      {
        waveId: planR2.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: sparedAssign.slotPath,
          pulledSerial: pulledSn,
          installedSerial: otherSpareInB,
          powerOn: 'OK',
          clientRequestId: 'req-worst-slot1',
        },
      },
    );
    expect(worstScan.outcome).toBe('VERIFIED');
    expect(cnt2.getCount()).toBeLessThanOrEqual(24);

    // R2-3: Reusing req-worst-slot1 on the OTHER slot (expediteAssign.slotPath) MUST NOT replay Slot 1's custody!
    await expect(
      submitPortalScan(
        { db: db2, signer: signer2 },
        {
          waveId: planR2.waveId,
          actorAaid: 'rh-1',
          channel: 'PORTAL',
          submission: {
            slotPath: expediteAssign.slotPath,
            pulledSerial: 'SN-OLD-02',
            installedSerial: 'SN-SPB-01',
            powerOn: 'OK',
            clientRequestId: 'req-worst-slot1',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'E_WAVE_NOT_ACTIVE' });

    // R2-4b: 2nd DOA (REPEAT_DOA) + live_expedite_count > 0 + wave VERIFIED <= 24 stmts!
    const h3 = createTidbTestHarness({ interleaveAsync: false });
    const cnt3 = createCountingDriver(h3.driver);
    const db3 = new DbClient({ driver: cnt3.driver });
    const kvs3 = createMemoryKvsPort();
    await saveAppConfigV1(kvs3, { opsProjectKey: 'OPS', jsmAvailable: false });
    await adminRotateSigningKey({ db: db3, kvs: kvs3 }, { purpose: 'CUSTODY', actorAaid: 'admin-1' });
    const signer3 = createKvsSigner(kvs3);
    const now3 = await db3.nowDbMs();

    await seedMinimalWaveWorld(db3, { now: now3, slots: 2, sparesInA: 3, sparesInB: 0, techCapA: 1, techCapB: 0 });
    const planDoaExp = await planSwapWave({ db: db3 }, { createdBy: 'admin-1', mode: 'HARD_STALL', nowDbMs: now3 });
    await commitWave(
      { db: db3, kvs: kvs3, jiraAsUser: fakeJira, signer: signer3 },
      { waveId: planDoaExp.waveId, planDigest: planDoaExp.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now3 },
    );
    const spSlot = planDoaExp.assignments.find((a) => a.kind === 'SPARE')!;
    const noopQ = { async push() { return { jobId: 'q-doa-exp' }; } };
    await submitPortalScan(
      { db: db3, signer: signer3, mcpQueue: noopQ },
      {
        waveId: planDoaExp.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: spSlot.slotPath,
          pulledSerial: spSlot.slotPath.endsWith('G01') ? 'SN-OLD-01' : 'SN-OLD-02',
          installedSerial: spSlot.serial!,
          powerOn: 'PENDING',
          clientRequestId: 'req-d0',
        },
      },
    );
    const d1 = await reportPortalDoa(
      { db: db3, signer: signer3, mcpQueue: noopQ },
      {
        waveId: planDoaExp.waveId,
        slotPath: spSlot.slotPath,
        doaSerialScanned: spSlot.serial!,
        clientRequestId: 'req-doa-exp-1',
        actorAaid: 'rh-1',
        channel: 'PORTAL',
      },
    );
    const r1 = await reserveSpareFromRetryPlan(
      { db: db3, signer: signer3 },
      {
        waveId: planDoaExp.waveId,
        slotPath: spSlot.slotPath,
        planDigest: d1.retryPlan!.planDigest,
        actorAaid: 'noc-1',
        channel: 'UI',
      },
    );
    await submitPortalScan(
      { db: db3, signer: signer3, mcpQueue: noopQ },
      {
        waveId: planDoaExp.waveId,
        actorAaid: 'rh-1',
        channel: 'PORTAL',
        submission: {
          slotPath: spSlot.slotPath,
          installedSerial: r1.serial!,
          powerOn: 'PENDING',
          clientRequestId: 'req-d1',
        },
      },
    );
    cnt3.reset();
    const d2 = await reportPortalDoa(
      { db: db3, signer: signer3, mcpQueue: noopQ },
      {
        waveId: planDoaExp.waveId,
        slotPath: spSlot.slotPath,
        doaSerialScanned: r1.serial!,
        clientRequestId: 'req-doa-exp-2',
        actorAaid: 'rh-1',
        channel: 'PORTAL',
      },
    );
    expect(d2.bayQuarantined).toBe(true);
    expect(cnt3.getCount()).toBeLessThanOrEqual(24);

    // R2-7: Grounding blocks Unicode minus `−$1,203` and leading-dot `.5`
    const facts: FactSheetV1 = {
      v: 1,
      kind: 'WORK_INSTRUCTION',
      title: 'Test',
      ids: ['H1.C1.R01.N01.G01'],
      numbers: [1203],
      displayStrings: ['$1,203'],
      counts: {},
      facts: {},
    };
    expect(verifyLlmGrounding('Savings are \u2212$1,203 on H1.C1.R01.N01.G01.', facts).ok).toBe(false);
    expect(verifyLlmGrounding('Failure rate is .5 on H1.C1.R01.N01.G01.', facts).ok).toBe(false);
    expect(verifyLlmGrounding('Visit //localhost/admin on H1.C1.R01.N01.G01.', facts).ok).toBe(false);

    harness.close();
    h2.close();
    h3.close();
  });
});
