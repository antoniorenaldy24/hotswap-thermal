/**
 * Batch E3 Mandatory CI Mutation Gate (`I-THEATER-1`), Hall Cinema Replay (`I-CINEMA-1`),
 * Pure Ledger Projection Rebuilder (`ARM-6`), and Specialized Industry Lenses (`X9`).
 */
import { describe, expect, it } from 'vitest';
import {
  replayHallSlotStatesAtFrame,
  SLOT_STATE_TO_CODE,
  type HallTimelinePageV1,
} from '../../src/app/cinema/hallTimelineService';
import { planSwapWave } from '../../src/app/planning/wavePlanService';
import { submitPortalScan } from '../../src/app/portal/portalCutSheetService';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { adminRotateSigningKey } from '../../src/app/setup/setupService';
import {
  getTamperSandboxBundle,
  resetSandboxCageHeadForDemo,
  runTamperMutationMatrix,
} from '../../src/app/tamper/tamperTheaterService';
import { commitWave } from '../../src/app/waves/waveCommitService';
import { buildCustodyBlock, computeGenesisHeadHash } from '../../src/core/custodyCrypto';
import { verifyDualCertificate } from '../../src/core/dualCertificate';
import {
  computeIndustryImpactProjection,
  INDUSTRY_LENSES,
} from '../../src/core/industryLenses';
import { createXoshiro128StarStar } from '../../src/core/prng';
import {
  diffRebuiltVsLiveProjections,
  rebuildProjectionsFromLedger,
} from '../../src/core/projectionRebuilder';
import { generateUlid } from '../../src/core/ulid';
import { createFakeAsAppJiraPort } from '../../src/platform/jira/asAppPort';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import { createKvsSigner, createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { RealtimePublisher } from '../../src/platform/realtime';
import { runDetectiveSweep } from '../../src/workers/detective';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

function makePrng(seed = 30301) {
  const rng = createXoshiro128StarStar(seed);
  return { nextU32: () => rng.nextU32() };
}

function makeJiraDouble(opts: { issueKey?: string; doneIssues?: Array<{ key: string; labels: string[] }> }) {
  const handler = async (pathWithQuery: { value?: string } | unknown, init?: { method?: string }) => {
    const url =
      typeof pathWithQuery === 'object' && pathWithQuery !== null && 'value' in pathWithQuery
        ? String((pathWithQuery as { value: string }).value)
        : String(pathWithQuery);
    const method = init?.method ?? 'GET';

    if (url.includes('/rest/servicedeskapi/request') && method === 'POST') {
      return {
        ok: true,
        status: 201,
        json: async () => ({ issueKey: opts.issueKey ?? 'OPS-E3-701' }),
        text: async () => JSON.stringify({ issueKey: opts.issueKey ?? 'OPS-E3-701' }),
      };
    }
    if (url.includes('/rest/api/3/search/jql') && method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          issues: (opts.doneIssues ?? []).map((i) => ({
            key: i.key,
            fields: { labels: i.labels, status: { statusCategory: { key: 'done' } } },
          })),
        }),
        text: async () => '{}',
      };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };
  return {
    asUser: createFakeAsUserJiraPort(handler as Parameters<typeof createFakeAsUserJiraPort>[0]),
    asApp: createFakeAsAppJiraPort(handler as Parameters<typeof createFakeAsAppJiraPort>[0]),
  };
}

describe('Batch E3 — 10-Attack Tamper Mutation Gate (I-THEATER-1), Cinema Replay (I-CINEMA-1), Projection Rebuilder (ARM-6) & X9 Lenses', () => {
  it('I-THEATER-1: detects 10/10 (100%) adversarial attacks against REAL verifiers, REAL Portal, REAL Detective & REAL SQL', async () => {
    const now = 1_766_900_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const prng = makePrng(77007);
    const signer = createKvsSigner(kvs);
    const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);

    await saveAppConfigV1(kvs, { opsProjectKey: 'OPS', jsmAvailable: true, serviceDeskId: '2', waveRequestTypeId: '64' });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin-e3', nowDbMs: now });
    await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin-e3', nowDbMs: now });

    await seedDemoWorld(
      { db, signer, realtime, prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin-e3', remoteHandsAaids: ['rh-e3'], nowDbMs: now },
    );

    const faultedSlot = (
      await db.query<{ slot_path: string }>(
        "SELECT slot_path FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 1",
      )
    )[0]!.slot_path;

    const plan = await planSwapWave(
      { db, realtime, prng },
      { scopePath: faultedSlot, createdBy: 'admin-e3', nowDbMs: now },
    );
    const jira = makeJiraDouble({
      issueKey: 'OPS-E3-701',
      doneIssues: [{ key: 'OPS-E3-701', labels: ['hotswap-wave'] }],
    });
    const committed = await commitWave(
      {
        db,
        jiraAsUser: jira.asUser,
        kvs,
        signer,
        realtime,
        prng,
        mcpQueue: { push: async () => ({ jobId: 'q-e3-1' }) },
      },
      { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'admin-e3', channel: 'UI', nowDbMs: now },
    );
    expect(committed.jiraIssueKey).toBe('OPS-E3-701');

    const assign = (
      await db.query<{ assigned_serial: string; pulled_serial_expected: string | null }>(
        'SELECT assigned_serial, pulled_serial_expected FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND attempt = 0',
        [plan.waveId, faultedSlot],
      )
    )[0]!;

    const legsBefore = (
      await db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM custody_leg')
    )[0]!.cnt;

    const matrix = await runTamperMutationMatrix({
      db,
      probePortalWrongSerial: async () => {
        let errCode = '';
        try {
          await submitPortalScan(
            { db, signer, realtime, prng, mcpQueue: { push: async () => ({ jobId: 'q' }) } },
            {
              waveId: plan.waveId,
              submission: {
                slotPath: faultedSlot,
                pulledSerial: 'SN-ROGUE-WRONG-99999',
                installedSerial: assign.assigned_serial,
                powerOn: 'OK',
                clientRequestId: 'rogue-portal-scan-1',
              },
              actorAaid: 'rh-e3',
              channel: 'PORTAL',
              nowDbMs: now + 5000,
            },
          );
        } catch (err) {
          errCode = (err as { code?: string })?.code ?? 'ERR';
        }
        const assignAfter = (
          await db.query<{ scan_state: string; exception_code: string | null }>(
            'SELECT scan_state, exception_code FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND attempt = 0',
            [plan.waveId, faultedSlot],
          )
        )[0]!;
        const legsAfter = (
          await db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM custody_leg')
        )[0]!.cnt;
        const detected =
          errCode === 'E_SCAN_PULLED_MISMATCH' &&
          assignAfter.scan_state === 'EXCEPTION' &&
          assignAfter.exception_code === 'PULLED_MISMATCH' &&
          legsAfter === legsBefore;
        return {
          detected,
          detail: `errCode=${errCode}, scanState=${assignAfter.scan_state}, exception=${assignAfter.exception_code}, custodyLegsDelta=${legsAfter - legsBefore}`,
        };
      },
      probeValidatorBypassDetective: async () => {
        const sweep = await runDetectiveSweep({
          db,
          jiraAsApp: jira.asApp,
          kvs,
          signer,
          realtime,
          prng,
          nowMs: () => now + 10_000,
          skipEpochSeals: true,
        });
        const findings = await db.query<{ kind: string; subject_ref: string }>(
          "SELECT kind, subject_ref FROM integrity_finding WHERE kind = 'VALIDATOR_BYPASS' AND subject_ref = 'OPS-E3-701'",
        );
        const detected = sweep.validatorBypasses >= 1 && findings.length === 1;
        return {
          detected,
          detail: `validatorBypasses=${sweep.validatorBypasses}, findings=${findings.length}`,
        };
      },
    });

    expect(matrix.ok).toBe(true);
    expect(matrix.totalAttacks).toBe(10);
    expect(matrix.detectedCount).toBe(10);
    expect(matrix.detectionRatePct).toBe(100);
    expect(matrix.matrixDigestSha256).toMatch(/^[0-9a-f]{64}$/);
    for (let id = 1; id <= 10; id++) {
      const row = matrix.rows.find((r) => r.id === id);
      expect(row?.detected, `Attack #${id} (${row?.code}) must be detected`).toBe(true);
    }

    // Verify sandbox bundle export + certificate verification + I-THEATER-2 sandbox reset guard
    const bundle = await getTamperSandboxBundle(db, { waveId: plan.waveId });
    expect(bundle.legs.length).toBeGreaterThan(0);
    expect(bundle.sampleCertificate).not.toBeNull();
    const certCheck = verifyDualCertificate(bundle.sampleCertificate!);
    expect(certCheck.verified).toBe(true);
    expect(certCheck.maxViolation).toBe(0);
    const resetRes = await resetSandboxCageHeadForDemo(db, now + 20_000);
    expect(resetRes.updated).toBe(0); // no SPC-SANDBOX head in DB, prod/other cages untouched!

    harness.close();
  });

  it('I-CINEMA-1: property-based replayHallSlotStatesAtFrame matches live slot transitions across 100 random timelines', () => {
    const rng = createXoshiro128StarStar(9102026);
    const numSlots = 64;
    const statePool = [
      SLOT_STATE_TO_CODE.HEALTHY,
      SLOT_STATE_TO_CODE.WARN,
      SLOT_STATE_TO_CODE.FAULTED,
      SLOT_STATE_TO_CODE.SWAP_IN_PROGRESS,
      SLOT_STATE_TO_CODE.EMPTY,
    ];

    for (let trial = 0; trial < 100; trial++) {
      const initialStates = new Array<number>(numSlots).fill(SLOT_STATE_TO_CODE.HEALTHY);
      const liveStates = new Uint8Array(initialStates);
      const columns: HallTimelinePageV1['columns'] = {
        dtMs: [],
        slotIdx: [],
        stateCode: [],
        kind: [],
        cageId: [],
        seq: [],
        intentId: [],
        waveId: [],
        serial: [],
        sourceCageId: [],
      };
      const eventCount = 20 + (rng.nextU32() % 80);
      const snapshots: Uint8Array[] = [];

      for (let i = 0; i < eventCount; i++) {
        const idx = rng.nextU32() % numSlots;
        const nextSt = statePool[rng.nextU32() % statePool.length]!;
        liveStates[idx] = nextSt;
        columns.dtMs.push(rng.nextU32() % 5000);
        columns.slotIdx.push(idx);
        columns.stateCode.push(nextSt);
        columns.kind.push('FAULT');
        columns.cageId.push('SPC-A');
        columns.seq.push(i + 1);
        columns.intentId.push(null);
        columns.waveId.push(null);
        columns.serial.push(null);
        columns.sourceCageId.push(null);
        snapshots.push(new Uint8Array(liveStates));
      }

      // Check initial, midpoint, and final frame exact byte equality
      const mid = Math.floor(eventCount / 2);
      expect(Array.from(replayHallSlotStatesAtFrame({ initialStates, columns }, -1))).toEqual(initialStates);
      expect(Array.from(replayHallSlotStatesAtFrame({ initialStates, columns }, mid))).toEqual(
        Array.from(snapshots[mid]!),
      );
      expect(Array.from(replayHallSlotStatesAtFrame({ initialStates, columns }, eventCount - 1))).toEqual(
        Array.from(liveStates),
      );
    }
  });

  it('ARM-6: rebuildProjectionsFromLedger reconstructs exact serial/slot projections and skips in-flight slots', () => {
    const prng = makePrng(6161);
    const t0 = 1_766_900_000_000;
    const cageId = 'SPC-A';
    const gHash = computeGenesisHeadHash(cageId);
    const i1 = generateUlid({ nowMs: () => t0 }, prng);
    const b1 = buildCustodyBlock({
      cageId,
      seq: 1,
      intentId: i1,
      prevIntentId: null,
      prevHeadHash: gHash,
      channel: 'SEEDER',
      actorAaid: 'admin',
      issueKey: null,
      waveId: null,
      createdAt: t0,
      moves: [
        { serial: 'SN-A1', fromLoc: 'external:genesis', toLoc: 'slot:H1.C1.R01.N01.G01', eventType: 'GENESIS', serialVersion: 1 },
        { serial: 'SN-A2', fromLoc: 'external:genesis', toLoc: 'cage:SPC-A', eventType: 'GENESIS', serialVersion: 1 },
      ],
    });
    const i2 = generateUlid({ nowMs: () => t0 + 1000 }, prng);
    const b2 = buildCustodyBlock({
      cageId,
      seq: 2,
      intentId: i2,
      prevIntentId: i1,
      prevHeadHash: b1.newHeadHash,
      channel: 'PORTAL',
      actorAaid: 'rh-1',
      issueKey: 'OPS-1',
      waveId: '01JWAVE0000000000000000001',
      createdAt: t0 + 1000,
      moves: [
        { serial: 'SN-A1', fromLoc: 'slot:H1.C1.R01.N01.G01', toLoc: 'bench:SPC-A', eventType: 'SWAP_PULL', serialVersion: 2 },
        { serial: 'SN-A2', fromLoc: 'cage:SPC-A', toLoc: 'slot:H1.C1.R01.N01.G01', eventType: 'SWAP_INSTALL', serialVersion: 2 },
      ],
    });

    const rebuilt = rebuildProjectionsFromLedger([...b1.legs, ...b2.legs]);
    expect(rebuilt.blocksProcessed).toBe(2);
    expect(rebuilt.serials.get('SN-A1')?.locationRef).toBe('bench:SPC-A');
    expect(rebuilt.serials.get('SN-A1')?.expectedState).toBe('PULLED');
    expect(rebuilt.serials.get('SN-A2')?.locationRef).toBe('slot:H1.C1.R01.N01.G01');
    expect(rebuilt.slotOccupants.get('H1.C1.R01.N01.G01')).toBe('SN-A2');

    // In-flight slot MUST be skipped by diffRebuiltVsLiveProjections (`ARM-9`), while drifted healthy slot IS caught
    const drifts = diffRebuiltVsLiveProjections({
      rebuilt,
      liveSerialLocations: new Map([
        ['SN-A1', 'bench:SPC-A'],
        ['SN-A2', 'slot:H1.C1.R01.N01.G01'],
      ]),
      liveSlots: [
        { slotPath: 'H1.C1.R01.N01.G01', installedSn: 'SN-STALE', slotState: 'SWAP_IN_PROGRESS', claimWaveId: 'W1' },
      ],
    });
    expect(drifts).toHaveLength(0);

    const driftsHealthy = diffRebuiltVsLiveProjections({
      rebuilt,
      liveSerialLocations: new Map([
        ['SN-A1', 'bench:SPC-A'],
        ['SN-A2', 'slot:H1.C1.R01.N01.G01'],
      ]),
      liveSlots: [
        { slotPath: 'H1.C1.R01.N01.G01', installedSn: 'SN-STALE', slotState: 'HEALTHY', claimWaveId: null },
      ],
    });
    expect(driftsHealthy).toHaveLength(1);
    expect(driftsHealthy[0]?.kind).toBe('SLOT_OCCUPANT_DRIFT');
    expect(driftsHealthy[0]?.rebuiltValue).toBe('SN-A2');
  });

  it('X9: computes deterministic cross-vertical Specialized Industries ROI projections across all 4 lenses', () => {
    expect(INDUSTRY_LENSES).toHaveLength(4);
    for (const lens of INDUSTRY_LENSES) {
      const proj = computeIndustryImpactProjection({
        lensId: lens.id,
        fleetUnits: 1024,
        monthlyFaultRatePct: 2.0,
        solverSavingsPct: 18,
      });
      expect(proj.lens.id).toBe(lens.id);
      expect(proj.baselineAnnualDowntimeUsd).toBeGreaterThan(0);
      expect(proj.optimizedAnnualSavingsUsd).toBeGreaterThan(0);
      expect(proj.avoidedBadBayDestructionUsd).toBeGreaterThan(0);
      expect(proj.totalAnnualValueUsd).toBe(
        proj.optimizedAnnualSavingsUsd + proj.avoidedBadBayDestructionUsd,
      );
    }
  });
});
