import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { CustodySealV1 } from '../../src/contracts/custody';
import { HotswapError } from '../../src/contracts/errors';
import {
  prepareArchiveSerialSeal,
  prepareEpochSeal,
  verifyCageChain,
  verifyGlobalWalkContinuity,
} from '../../src/core/custodyCrypto';
import type { Ed25519VerifyPort } from '../../src/core/ports';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { generateUlid } from '../../src/core/ulid';
import {
  appendCustodyBlock,
  ASYNC_LEASE_MS,
  INTERACTIVE_LEASE_MS,
  isIntentCommitted,
  type CustodyRootSignerPort,
} from '../../src/db/append';
import { insertNetboxDeltaWithSupersession } from '../../src/db/bridgeRepo';
import { runWithCasRetry } from '../../src/db/cas';
import {
  executeCustodyMove,
  findSlotOccupantAtTime,
  getCageLedgerHead,
  getCustodySeal,
  insertCustodySeal,
  insertSigningKey,
  listCanonicalLegsForCage,
  listCanonicalLegsForSerial,
  markSealExported,
  pruneCustodyPrefix,
  recoverStaleIntentIfExpired,
  resumePruneDeletion,
  runReaperSweep,
} from '../../src/db/custodyRepo';
import { computeBudgetMaxStatements, SqlJobGovernor } from '../../src/db/governor';
import { getSerialUnit, insertSerialUnitsBatch } from '../../src/db/inventoryRepo';
import { enqueueJobRow, insertUiEvent } from '../../src/db/jobRepo';
import { consumeWebhookNonce, putIdempotencyRecord } from '../../src/db/securityRepo';
import {
  casUpdateSlotState,
  claimSlotsForWave,
  getSlotByPath,
  insertTopoSlotsBatch,
  type TopoSlotRow,
} from '../../src/db/topoRepo';
import {
  fenceWaveActive,
  getWaveById,
  insertSwapAssignment,
  insertWaveWithCertificate,
  tryTransitionWaveToVerified,
} from '../../src/db/waveRepo';
import { createTidbTestHarness, type TidbTestHarness } from './tidbSqliteHarness';

let activeHarness: TidbTestHarness | null = null;

afterEach(() => {
  if (activeHarness) {
    activeHarness.close();
    activeHarness = null;
  }
});

function mkHarness(): TidbTestHarness {
  activeHarness = createTidbTestHarness({ applyAll41Migrations: true, interleaveAsync: true });
  return activeHarness;
}

function makeEd25519Signer(keyId = 'k1') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubB64Url = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const signBytes = (msg: Uint8Array) => sign(null, Buffer.from(msg), privateKey).toString('base64url');
  const signer: CustodyRootSignerPort = {
    async signRoot(payload: Uint8Array) {
      return { sigB64: signBytes(payload), keyId };
    },
  };
  return { keyId, pubB64Url, signBytes, signer };
}

const NODE_VERIFY_PORT: Ed25519VerifyPort = {
  ed25519Verify(publicKeyB64Url: string, message: Uint8Array, signatureB64Url: string): boolean {
    try {
      return verify(
        null,
        Buffer.from(message),
        { key: Buffer.from(publicKeyB64Url, 'base64url'), format: 'der', type: 'spki' },
        Buffer.from(signatureB64Url, 'base64url'),
      );
    } catch {
      return false;
    }
  },
};

const ZERO_SLEEP = async () => {
  await Promise.resolve();
};
const SHORT_RETRY_SLEEP = async () => {
  await new Promise((resolve) => setTimeout(resolve, 2));
};

function makeSlotRow(slotPath: string, homeCageId: string, installedSn: string | null, slotState: TopoSlotRow['slot_state'], now: number, prng: ReturnType<typeof createXoshiro128StarStar>): TopoSlotRow {
  return {
    slot_id: generateUlid({ nowMs: () => now }, prng),
    slot_path: slotPath,
    node_path: slotPath.slice(0, slotPath.lastIndexOf('.')),
    rack_path: slotPath.split('.').slice(0, 3).join('.'),
    hall: slotPath.split('.')[0]!,
    row_code: slotPath.split('.')[1]!,
    gpu_index: 0,
    chassis_type: 'HGX-H100-8GPU',
    cooling_class: 'AIR',
    required_sku: 'H100-SXM5-80G',
    compat_bits: 1,
    min_vbios_int: 960010,
    home_cage_id: homeCageId,
    installed_sn: installedSn,
    claim_wave_id: null,
    slot_state: slotState,
    bay_state: 'OK',
    bay_cleared_at: 0,
    bay_reason: null,
    warn_until: 0,
    assets_object_id: null,
    version: 0,
    updated_at: now,
    demo_batch_id: null,
  };
}

describe('WP-05 Custody Protocols & Concurrency Verification (T-CUS-07..19, T-CONC-01..13)', () => {
  it('T-CONC-01: 32 parallel reservations competing for 5 units -> EXACTLY 5 winners, 0 double-allocations, linear chain', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(101);
    const { signer, pubB64Url, keyId } = makeEd25519Signer('k1');
    const now = h.clock.nowMs();
    const units = Array.from({ length: 5 }, (_, i) => `SPARE-Z-${String(i + 1).padStart(3, '0')}`);

    await insertSerialUnitsBatch(
      db,
      units.map((sn) => ({
        serial: sn,
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: 'cage:SPC-Z',
        state: 'SPARE_AVAIL',
        lineage_id: generateUlid({ nowMs: () => now }, prng),
        generation: 0,
        ntf_count: 0,
        card_suspect: 0,
        first_install_at: 0,
        burn_in_started_at: 0,
        pending_intent: null,
        last_custody_ref: null,
        assets_object_id: null,
        version: 0,
        updated_at: now,
        demo_batch_id: null,
      })),
    );

    // Launch 32 concurrent workers racing to reserve the 5 units
    const workers = Array.from({ length: 32 }, (_, wIdx) => async () => {
      const targetSerial = units[wIdx % 5]!;
      const waveId = generateUlid({ nowMs: () => now + wIdx }, prng);
      const intentId = generateUlid({ nowMs: () => now + 100 + wIdx }, prng);
      const client = h.createClient();
      try {
        const res = await executeCustodyMove(client, {
          intentId,
          kind: 'RESERVE',
          channel: 'MCP',
          actorAaid: `worker-${wIdx}`,
          waveId,
          items: [
            {
              serial: targetSerial,
              expectedVersion: 0,
              fromState: 'SPARE_AVAIL',
              toState: 'RESERVED',
              fromLoc: 'cage:SPC-Z',
              toLoc: `resv:SPC-Z:${waveId}`,
              eventType: 'RESERVE',
            },
          ],
          routingContext: { homeCageOfSlot: () => undefined },
          signer,
          appendOptions: { sleep: SHORT_RETRY_SLEEP, prng },
        });
        return { won: true as const, serial: targetSerial, waveId, seq: res.seq, errCode: null as string | null };
      } catch (err) {
        expect(err).toBeInstanceOf(HotswapError);
        const code = (err as HotswapError).code;
        expect(['E_CONFLICT_CAS', 'E_CONFLICT_BUSY']).toContain(code);
        return { won: false as const, serial: targetSerial, waveId, seq: 0, errCode: code };
      }
    });

    const outcomes = await Promise.all(workers.map((fn) => fn()));
    const winners = outcomes.filter((o) => o.won);
    expect(winners.length).toBe(5);
    expect(new Set(winners.map((w) => w.serial)).size).toBe(5);

    // Minor 1 regression: M2 shortfall exposes losers in details, and duplicate intent_id without clientRequestId rejects
    const dupIntentId = generateUlid({ nowMs: () => now + 900 }, prng);
    await expect(
      executeCustodyMove(h.createClient(), {
        intentId: dupIntentId,
        kind: 'RESERVE',
        channel: 'MCP',
        actorAaid: 'late-worker',
        waveId: generateUlid({ nowMs: () => now + 901 }, prng),
        items: [
          {
            serial: units[0]!,
            expectedVersion: 0, // stale!
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: 'cage:SPC-Z',
            toLoc: `resv:SPC-Z:${generateUlid({ nowMs: () => now + 902 }, prng)}`,
            eventType: 'RESERVE',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof HotswapError) || err.code !== 'E_CONFLICT_CAS') return false;
      const losers = err.details?.losers as Array<{ serial: string }> | undefined;
      return Array.isArray(losers) && losers.length === 1 && losers[0]!.serial === units[0];
    });
    // Reuse same intent_id without clientRequestId -> rejected with E_CONFLICT_CAS (never commits second block!)
    await expect(
      executeCustodyMove(h.createClient(), {
        intentId: dupIntentId,
        kind: 'RESERVE',
        channel: 'MCP',
        actorAaid: 'late-worker',
        items: [
          {
            serial: units[0]!,
            expectedVersion: 0,
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: 'cage:SPC-Z',
            toLoc: 'cage:SPC-A',
            eventType: 'TRANSFER_OUT',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer,
      }),
    ).rejects.toMatchObject({ code: 'E_CONFLICT_CAS' });

    // Verify chain integrity on SPC-Z
    const { head, legs } = await listCanonicalLegsForCage(db, 'SPC-Z');
    expect(head!.seq).toBe(5);
    const ver = verifyCageChain({
      head: {
        cageId: 'SPC-Z',
        seq: Number(head!.seq),
        headHash: String(head!.head_hash),
        headIntentId: head!.head_intent_id,
        signedRootB64: head!.signed_root_b64,
        sigKeyId: head!.sig_key_id,
        prunedThroughSeq: Number(head!.pruned_through_seq),
        prunedAnchorHash: head!.pruned_anchor_hash,
        prunedSealId: head!.pruned_seal_id,
      },
      legs,
      publicKeysById: new Map([[keyId, pubB64Url]]),
      verifyPort: NODE_VERIFY_PORT,
    });
    expect(ver.ok).toBe(true);
    expect(ver.rootSignatureStatus).toBe('VALID');
  });

  it('T-CONC-02: lease expiry mid-append + straggler writer -> canonical chain stays linear and orphan PENDING purged', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(202);
    const { signer, pubB64Url, keyId } = makeEd25519Signer('k1');
    const intentA = generateUlid({ nowMs: () => h.clock.nowMs() }, prng);
    const intentB = generateUlid({ nowMs: () => h.clock.nowMs() + 1 }, prng);

    // Worker A acquires lease, then stalls past lease expiry; Worker B steals lease and commits seq=1!
    await expect(
      appendCustodyBlock(
        db,
        {
          cageId: 'SPC-A',
          intentId: intentA,
          channel: 'UI',
          actorAaid: 'worker-A',
          issueKey: null,
          waveId: null,
          moves: [{ serial: 'SN-A', fromLoc: 'external:genesis', toLoc: 'cage:SPC-A', eventType: 'GENESIS', serialVersion: 1 }],
        },
        {
          signer,
          sleep: ZERO_SLEEP,
          onAfterLeaseAcquired: async () => {
            // Advance clock past Worker A's 15s lease so Worker B lawfully takes over and commits seq=1
            h.clock.advanceMs(INTERACTIVE_LEASE_MS + 1000);
            await appendCustodyBlock(
              h.createClient(),
              {
                cageId: 'SPC-A',
                intentId: intentB,
                channel: 'UI',
                actorAaid: 'worker-B',
                issueKey: null,
                waveId: null,
                moves: [{ serial: 'SN-B', fromLoc: 'external:genesis', toLoc: 'cage:SPC-A', eventType: 'GENESIS', serialVersion: 1 }],
              },
              { signer, sleep: ZERO_SLEEP },
            );
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'E_LEASE_LOST' });

    // Canonical chain has ONLY Worker B's block at seq=1
    const { head, legs } = await listCanonicalLegsForCage(db, 'SPC-A');
    expect(head!.seq).toBe(1);
    expect(head!.head_intent_id).toBe(intentB);
    expect(legs.length).toBe(2);
    expect(legs.every((l) => l.intentId === intentB)).toBe(true);

    const ver = verifyCageChain({
      head: {
        cageId: 'SPC-A',
        seq: Number(head!.seq),
        headHash: String(head!.head_hash),
        headIntentId: head!.head_intent_id,
        signedRootB64: head!.signed_root_b64,
        sigKeyId: head!.sig_key_id,
        prunedThroughSeq: 0,
        prunedAnchorHash: null,
        prunedSealId: null,
      },
      legs,
      publicKeysById: new Map([[keyId, pubB64Url]]),
      verifyPort: NODE_VERIFY_PORT,
    });
    expect(ver.ok).toBe(true);

    // Blocking 2 regression: post-A2 lease expiry + straggler A3/A4 against Worker C's committed PRE-A6 canonical block!
    // Worker A2 reads seq=1 at A2, stalls past lease expiry; Worker C commits seq=2 (crashing after A5, legs still PENDING!);
    // Worker A2 then resumes at A3 -> fenced A3 MUST NOT delete Worker C's canonical seq=2 PENDING legs and MUST fail E_LEASE_LOST!
    const intentStraggler = generateUlid({ nowMs: () => h.clock.nowMs() + 10 }, prng);
    const intentPreA6 = generateUlid({ nowMs: () => h.clock.nowMs() + 11 }, prng);
    await expect(
      appendCustodyBlock(
        h.createClient(),
        {
          cageId: 'SPC-A',
          intentId: intentStraggler,
          channel: 'UI',
          actorAaid: 'straggler-A2',
          issueKey: null,
          waveId: null,
          moves: [{ serial: 'SN-STRAG', fromLoc: 'external:genesis', toLoc: 'cage:SPC-A', eventType: 'GENESIS', serialVersion: 1 }],
        },
        {
          signer,
          sleep: ZERO_SLEEP,
          onAfterHeadRead: async () => {
            h.clock.advanceMs(INTERACTIVE_LEASE_MS + 1000);
            await expect(
              appendCustodyBlock(
                h.createClient(),
                {
                  cageId: 'SPC-A',
                  intentId: intentPreA6,
                  channel: 'UI',
                  actorAaid: 'worker-C',
                  issueKey: null,
                  waveId: null,
                  moves: [{ serial: 'SN-C', fromLoc: 'external:genesis', toLoc: 'cage:SPC-A', eventType: 'GENESIS', serialVersion: 1 }],
                },
                { signer, sleep: ZERO_SLEEP, crashAfterStep: 'A5' },
              ),
            ).rejects.toThrow(/Injected crash after P-APPEND A5/);
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'E_LEASE_LOST' });

    const afterStrag = await listCanonicalLegsForCage(h.createClient(), 'SPC-A');
    expect(afterStrag.head!.seq).toBe(2);
    expect(afterStrag.head!.head_intent_id).toBe(intentPreA6);
    expect(afterStrag.legs.length).toBe(4);
    const ver2 = verifyCageChain({
      head: {
        cageId: 'SPC-A',
        seq: Number(afterStrag.head!.seq),
        headHash: String(afterStrag.head!.head_hash),
        headIntentId: afterStrag.head!.head_intent_id,
        signedRootB64: afterStrag.head!.signed_root_b64,
        sigKeyId: afterStrag.head!.sig_key_id,
        prunedThroughSeq: 0,
        prunedAnchorHash: null,
        prunedSealId: null,
      },
      legs: afterStrag.legs,
      publicKeysById: new Map([[keyId, pubB64Url]]),
      verifyPort: NODE_VERIFY_PORT,
    });
    expect(ver2.ok).toBe(true);
  });

  it('T-CONC-03: crash injection at EVERY P-MOVE step (M1, M2, A4, A5, M4) -> P-REAPER converges cleanly', async () => {
    const steps: Array<{ step: 'M1' | 'M2' | 'A4' | 'A5' | 'M4'; expectCommitted: boolean }> = [
      { step: 'M1', expectCommitted: false },
      { step: 'M2', expectCommitted: false },
      { step: 'A4', expectCommitted: false },
      { step: 'A5', expectCommitted: true },
      { step: 'M4', expectCommitted: true },
    ];

    for (const { step, expectCommitted } of steps) {
      const h = mkHarness();
      const db = h.createClient();
      const prng = createXoshiro128StarStar(300 + step.charCodeAt(1));
      const { signer } = makeEd25519Signer('k1');
      const now = h.clock.nowMs();
      const waveId = generateUlid({ nowMs: () => now }, prng);
      const intentId = generateUlid({ nowMs: () => now + 1 }, prng);

      await insertSerialUnitsBatch(db, [
        {
          serial: 'SN-CRASH',
          gpu_uuid: null,
          sku_class: 'H100-SXM5-80G',
          lot_id: 'LOT-1',
          vbios_int: 960010,
          cooling_class: 'AIR',
          compat_bits: 1,
          location_ref: 'cage:SPC-A',
          state: 'SPARE_AVAIL',
          lineage_id: generateUlid({ nowMs: () => now }, prng),
          generation: 0,
          ntf_count: 0,
          card_suspect: 0,
          first_install_at: 0,
          burn_in_started_at: 0,
          pending_intent: null,
          last_custody_ref: null,
          assets_object_id: null,
          version: 0,
          updated_at: now,
          demo_batch_id: null,
        },
      ]);

      await expect(
        executeCustodyMove(db, {
          intentId,
          kind: 'RESERVE',
          channel: 'UI',
          actorAaid: 'op-1',
          waveId,
          items: [
            {
              serial: 'SN-CRASH',
              expectedVersion: 0,
              fromState: 'SPARE_AVAIL',
              toState: 'RESERVED',
              fromLoc: 'cage:SPC-A',
              toLoc: `resv:SPC-A:${waveId}`,
              eventType: 'RESERVE',
            },
          ],
          routingContext: { homeCageOfSlot: () => undefined },
          signer,
          crashAfterStep: step,
        }),
      ).rejects.toThrow(/Injected crash/);

      // Advance clock > 60s and run P-REAPER in a fresh invocation client
      h.clock.advanceMs(65_000);
      const reaperDb = h.createClient();
      const sweep = await runReaperSweep(reaperDb, { reaperId: 'reaper-1', signer });

      const unit = await getSerialUnit(reaperDb, 'SN-CRASH');
      expect(unit!.pending_intent).toBeNull();

      if (expectCommitted) {
        expect(sweep.intentsRolledForward).toBe(1);
        expect(unit!.state).toBe('RESERVED');
        expect(unit!.location_ref).toBe(`resv:SPC-A:${waveId}`);
        expect(unit!.last_custody_ref).toBe('SPC-A:1');
        expect((await isIntentCommitted(reaperDb, 'SPC-A', intentId)).committed).toBe(true);
      } else {
        expect(sweep.intentsRolledBack).toBe(1);
        expect(unit!.state).toBe('SPARE_AVAIL');
        expect(unit!.location_ref).toBe('cage:SPC-A');
        expect((await isIntentCommitted(reaperDb, 'SPC-A', intentId)).committed).toBe(false);
      }

      // Zero leftover PENDING legs after reaper sweep
      const remPending = await reaperDb.query<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM custody_leg WHERE commit_state = 'PENDING'",
      );
      expect(Number(remPending[0]!.cnt)).toBe(0);
      h.close();
      activeHarness = null;
    }
  });

  it('T-CONC-04 & T-CONC-11: cross-cage parallel appends & same-home-shard parallel cross-cage swaps linearize cleanly', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(1111);
    const { signer } = makeEd25519Signer('k1');
    const now = h.clock.nowMs();
    const waveId = generateUlid({ nowMs: () => now }, prng);

    // Seed two slots both belonging to home shard SPC-B, with spares reserved in SPC-A and SPC-Z!
    const slot1 = 'H1.C2.R10.N01.G01';
    const slot2 = 'H1.C2.R11.N02.G02';
    await insertTopoSlotsBatch(db, [
      makeSlotRow(slot1, 'SPC-B', 'OLD-1', 'SWAP_IN_PROGRESS', now, prng),
      makeSlotRow(slot2, 'SPC-B', 'OLD-2', 'SWAP_IN_PROGRESS', now, prng),
    ]);

    const routingCtx = {
      homeCageOfSlot: (sp: string) => (sp.startsWith('H1.C2.') ? 'SPC-B' : undefined),
    };

    // Genesis 4 units across SPC-A, SPC-B, SPC-Z in parallel (cross-cage zero contention!)
    const mkGenesis = (sn: string, toLoc: string, toState: 'INSTALLED' | 'SPARE_AVAIL') =>
      executeCustodyMove(h.createClient(), {
        intentId: generateUlid({ nowMs: () => now }, prng),
        kind: 'GENESIS',
        channel: 'SEEDER',
        actorAaid: 'sys',
        items: [
          {
            serial: sn,
            expectedVersion: 0,
            fromState: null,
            toState,
            fromLoc: 'external:genesis',
            toLoc,
            eventType: 'GENESIS',
            genesis: {
              gpuUuid: null,
              skuClass: 'H100-SXM5-80G',
              lotId: 'LOT-1',
              vbiosInt: 960010,
              coolingClass: 'AIR',
              compatBits: 1,
              lineageId: generateUlid({ nowMs: () => now }, prng),
              generation: 0,
            },
          },
        ],
        routingContext: routingCtx,
        signer,
        appendOptions: { sleep: ZERO_SLEEP, prng },
      });

    await Promise.all([
      mkGenesis('OLD-1', `slot:${slot1}`, 'INSTALLED'),
      mkGenesis('OLD-2', `slot:${slot2}`, 'INSTALLED'),
      mkGenesis('SPARE-A', 'cage:SPC-A', 'SPARE_AVAIL'),
      mkGenesis('SPARE-Z', 'cage:SPC-Z', 'SPARE_AVAIL'),
    ]);

    // Reserve SPARE-A in SPC-A and SPARE-Z in SPC-Z in parallel (different shards -> zero contention)
    const uA = (await getSerialUnit(db, 'SPARE-A'))!;
    const uZ = (await getSerialUnit(db, 'SPARE-Z'))!;
    await Promise.all([
      executeCustodyMove(h.createClient(), {
        intentId: generateUlid({ nowMs: () => now + 10 }, prng),
        kind: 'RESERVE',
        channel: 'MCP',
        actorAaid: 'sre-1',
        waveId,
        items: [
          {
            serial: 'SPARE-A',
            expectedVersion: Number(uA.version),
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: 'cage:SPC-A',
            toLoc: `resv:SPC-A:${waveId}`,
            eventType: 'RESERVE',
          },
        ],
        routingContext: routingCtx,
        signer,
        appendOptions: { sleep: ZERO_SLEEP, prng },
      }),
      executeCustodyMove(h.createClient(), {
        intentId: generateUlid({ nowMs: () => now + 11 }, prng),
        kind: 'RESERVE',
        channel: 'MCP',
        actorAaid: 'sre-1',
        waveId,
        items: [
          {
            serial: 'SPARE-Z',
            expectedVersion: Number(uZ.version),
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: 'cage:SPC-Z',
            toLoc: `resv:SPC-Z:${waveId}`,
            eventType: 'RESERVE',
          },
        ],
        routingContext: routingCtx,
        signer,
        appendOptions: { sleep: ZERO_SLEEP, prng },
      }),
    ]);

    // T-CONC-11: Two parallel cross-cage SWAP blocks targeting same home shard SPC-B!
    const uOld1 = (await getSerialUnit(db, 'OLD-1'))!;
    const uOld2 = (await getSerialUnit(db, 'OLD-2'))!;
    const uResA = (await getSerialUnit(db, 'SPARE-A'))!;
    const uResZ = (await getSerialUnit(db, 'SPARE-Z'))!;

    const [swap1, swap2] = await Promise.all([
      executeCustodyMove(h.createClient(), {
        intentId: generateUlid({ nowMs: () => now + 20 }, prng),
        kind: 'SWAP',
        channel: 'PORTAL',
        actorAaid: 'tech-1',
        waveId,
        clientRequestId: 'scan-req-1',
        items: [
          {
            serial: 'OLD-1',
            expectedVersion: Number(uOld1.version),
            fromState: 'INSTALLED',
            toState: 'PULLED',
            fromLoc: `slot:${slot1}`,
            toLoc: 'bench:SPC-B',
            eventType: 'SWAP_PULL',
          },
          {
            serial: 'SPARE-A',
            expectedVersion: Number(uResA.version),
            fromState: 'RESERVED',
            toState: 'INSTALLED',
            fromLoc: `resv:SPC-A:${waveId}`,
            toLoc: `slot:${slot1}`,
            eventType: 'SWAP_INSTALL',
          },
        ],
        routingContext: routingCtx,
        signer,
        appendOptions: { sleep: ZERO_SLEEP, prng },
      }),
      executeCustodyMove(h.createClient(), {
        intentId: generateUlid({ nowMs: () => now + 21 }, prng),
        kind: 'SWAP',
        channel: 'PORTAL',
        actorAaid: 'tech-2',
        waveId,
        clientRequestId: 'scan-req-2',
        items: [
          {
            serial: 'OLD-2',
            expectedVersion: Number(uOld2.version),
            fromState: 'INSTALLED',
            toState: 'PULLED',
            fromLoc: `slot:${slot2}`,
            toLoc: 'bench:SPC-B',
            eventType: 'SWAP_PULL',
          },
          {
            serial: 'SPARE-Z',
            expectedVersion: Number(uResZ.version),
            fromState: 'RESERVED',
            toState: 'INSTALLED',
            fromLoc: `resv:SPC-Z:${waveId}`,
            toLoc: `slot:${slot2}`,
            eventType: 'SWAP_INSTALL',
          },
        ],
        routingContext: routingCtx,
        signer,
        appendOptions: { sleep: ZERO_SLEEP, prng },
      }),
    ]);

    expect(swap1.cageId).toBe('SPC-B');
    expect(swap2.cageId).toBe('SPC-B');
    expect(swap1.seq).not.toBe(swap2.seq);

    // Idempotent replay on duplicate client_request_id with identical payload returns stored seq without new block
    const replay = await executeCustodyMove(h.createClient(), {
      intentId: generateUlid({ nowMs: () => now + 30 }, prng),
      kind: 'SWAP',
      channel: 'PORTAL',
      actorAaid: 'tech-1',
      waveId,
      clientRequestId: 'scan-req-1',
      items: [
        {
          serial: 'OLD-1',
          expectedVersion: Number(uOld1.version),
          fromState: 'INSTALLED',
          toState: 'PULLED',
          fromLoc: `slot:${slot1}`,
          toLoc: 'bench:SPC-B',
          eventType: 'SWAP_PULL',
        },
        {
          serial: 'SPARE-A',
          expectedVersion: Number(uResA.version),
          fromState: 'RESERVED',
          toState: 'INSTALLED',
          fromLoc: `resv:SPC-A:${waveId}`,
          toLoc: `slot:${slot1}`,
          eventType: 'SWAP_INSTALL',
        },
      ],
      routingContext: routingCtx,
      signer,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.seq).toBe(swap1.seq);

    // Verify global walk continuity across all 3 shards AND in-block occupant attribution from real SQL!
    const allLegs = [
      ...(await listCanonicalLegsForCage(db, 'SPC-A')).legs,
      ...(await listCanonicalLegsForCage(db, 'SPC-B')).legs,
      ...(await listCanonicalLegsForCage(db, 'SPC-Z')).legs,
    ];
    const locMap = new Map<string, string>();
    for (const sn of ['OLD-1', 'OLD-2', 'SPARE-A', 'SPARE-Z']) {
      locMap.set(sn, String((await getSerialUnit(db, sn))!.location_ref));
    }
    const walk = verifyGlobalWalkContinuity(allLegs, locMap);
    expect(walk.ok).toBe(true);
    expect(walk.violations).toEqual([]);

    const occ1 = await findSlotOccupantAtTime(db, slot1, 'SPC-B', h.clock.nowMs() + 1000);
    expect(occ1.serial).toBe('SPARE-A');
    expect((await listCanonicalLegsForSerial(db, 'SPARE-Z')).length).toBe(6); // GENESIS + RESERVE + SWAP_INSTALL
  });

  it('T-CUS-17 & T-CONC-12: P-PRUNE enforces all 6 guards G1–G6 (incl. A5->M4 STARTED block), compacts prefix, and seam-anchored verify passes', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(1712);
    const { keyId, pubB64Url, signBytes, signer } = makeEd25519Signer('k-prune');

    await insertSigningKey(db, {
      key_id: keyId,
      purpose: 'CUSTODY',
      alg: 'Ed25519',
      public_key_b64: pubB64Url,
      created_at: h.clock.nowMs(),
      retired_at: 0,
    });

    // Append 3 blocks to SPC-C
    for (let i = 1; i <= 3; i++) {
      h.clock.advanceMs(1000);
      await appendCustodyBlock(
        db,
        {
          cageId: 'SPC-C',
          intentId: generateUlid({ nowMs: () => h.clock.nowMs() }, prng),
          channel: 'UI',
          actorAaid: 'op-1',
          issueKey: null,
          waveId: i === 1 ? '01JFX000000000000000000001' : null,
          moves: [
            {
              serial: `SN-${i}`,
              fromLoc: 'external:genesis',
              toLoc: 'cage:SPC-C',
              eventType: 'GENESIS',
              serialVersion: 1,
            },
          ],
        },
        { signer },
      );
    }

    const { legs } = await listCanonicalLegsForCage(db, 'SPC-C');
    const prep = prepareEpochSeal({ cageId: 'SPC-C', fromSeq: 0, toSeq: 2, legs });
    const sealId = generateUlid({ nowMs: () => h.clock.nowMs() }, prng);
    const seal: CustodySealV1 = {
      sealId,
      cageId: 'SPC-C',
      kind: 'EPOCH',
      serial: null,
      fromSeq: 0,
      toSeq: 2,
      legCount: prep.legCount,
      merkleRoot: prep.merkleRoot,
      toHeadHash: prep.toHeadHash,
      toHeadIntentId: prep.toHeadIntentId,
      epochRefs: null,
      sigB64: signBytes(prep.signPayload),
      sigKeyId: keyId,
      sealedAt: h.clock.nowMs(),
      exportedAt: 0,
      exportSha256: null,
    };

    // Guard G6 fails when storage < 70% and !adminExplicit
    const g6 = await pruneCustodyPrefix(db, {
      cageId: 'SPC-C',
      toSeq: 2,
      actorAaid: 'admin',
      auditId: generateUlid({ nowMs: () => h.clock.nowMs() }, prng),
      verifyPort: NODE_VERIFY_PORT,
      estimatedStoragePct: 40,
      adminExplicit: false,
    });
    expect(g6.pruned).toBe(false);
    expect(g6.guardFailed).toBe('G6');

    // Guard G1 fails before seal exists
    const g1 = await pruneCustodyPrefix(db, {
      cageId: 'SPC-C',
      toSeq: 2,
      actorAaid: 'admin',
      auditId: generateUlid({ nowMs: () => h.clock.nowMs() }, prng),
      verifyPort: NODE_VERIFY_PORT,
      adminExplicit: true,
    });
    expect(g1.guardFailed).toBe('G1');

    // Insert seal -> Guard G2 fails because not yet exported!
    await insertCustodySeal(db, seal);
    const g2 = await pruneCustodyPrefix(db, {
      cageId: 'SPC-C',
      toSeq: 2,
      actorAaid: 'admin',
      auditId: generateUlid({ nowMs: () => h.clock.nowMs() }, prng),
      verifyPort: NODE_VERIFY_PORT,
      adminExplicit: true,
    });
    expect(g2.guardFailed).toBe('G2');

    // Mark exported -> Guard G3 fails because < 180 days retention!
    await markSealExported(db, sealId, 'e'.repeat(64));
    const g3 = await pruneCustodyPrefix(db, {
      cageId: 'SPC-C',
      toSeq: 2,
      actorAaid: 'admin',
      auditId: generateUlid({ nowMs: () => h.clock.nowMs() }, prng),
      verifyPort: NODE_VERIFY_PORT,
      adminExplicit: true,
    });
    expect(g3.guardFailed).toBe('G3');

    // Advance 181 days -> fresh DbClient for future prune job; insert in-flight STARTED intent (A5->M4 crash) -> Guard G4 MUST block!
    h.clock.advanceMs(181 * 86_400_000);
    const futureDb = h.createClient();
    await futureDb.execute(
      "INSERT INTO move_intent (intent_id, kind, cage_id, items_json, status, actor_aaid, created_at, updated_at) VALUES (?, 'RESERVE', 'SPC-C', '{}', 'STARTED', 'u1', ?, ?)",
      ['01JFX000000000000000000777', h.clock.nowMs(), h.clock.nowMs()],
    );
    const g4 = await pruneCustodyPrefix(futureDb, {
      cageId: 'SPC-C',
      toSeq: 2,
      actorAaid: 'admin',
      auditId: generateUlid({ nowMs: () => h.clock.nowMs() }, prng),
      verifyPort: NODE_VERIFY_PORT,
      adminExplicit: true,
    });
    expect(g4.guardFailed).toBe('G4');
    await futureDb.execute("UPDATE move_intent SET status = 'DONE' WHERE intent_id = '01JFX000000000000000000777'");

    // Insert open ACTIVE wave referencing wave_id from seq=1 -> Guard G5 MUST block!
    await insertWaveWithCertificate(
      futureDb,
      {
        wave_id: '01JFX000000000000000000001',
        status: 'ACTIVE',
        scope_path: 'H1',
        spare_cap_mode: 'HARD_STALL',
        input_digest: '1'.repeat(64),
        plan_digest: '2'.repeat(64),
        cert_sha256: '3'.repeat(64),
        cert_verified: 1,
        max_violation: 0,
        residual_arcs: 1,
        optimal_obj60: 0,
        greedy_obj60: 0,
        optimal_cash60: 0,
        greedy_cash60: 0,
        fault_count: 1,
        expedite_count: 0,
        blocked_bay_count: 0,
        pinned_count: 0,
        solver_ms: 1,
        jira_issue_key: 'OPS-999',
        jira_project_key: 'OPS',
        expires_at: h.clock.nowMs() + 1000,
        created_by: 'u1',
        created_at: h.clock.nowMs(),
        updated_at: h.clock.nowMs(),
        demo_batch_id: null,
      },
      '{}',
    );
    const g5 = await pruneCustodyPrefix(futureDb, {
      cageId: 'SPC-C',
      toSeq: 2,
      actorAaid: 'admin',
      auditId: generateUlid({ nowMs: () => h.clock.nowMs() }, prng),
      verifyPort: NODE_VERIFY_PORT,
      adminExplicit: true,
    });
    expect(g5.guardFailed).toBe('G5');

    // Close wave -> ALL guards G1-G6 pass -> P-PRUNE compacts seq <= 2!
    await futureDb.execute("UPDATE swap_wave SET status = 'CLOSED' WHERE wave_id = '01JFX000000000000000000001'");
    const pruned = await pruneCustodyPrefix(futureDb, {
      cageId: 'SPC-C',
      toSeq: 2,
      actorAaid: 'admin',
      auditId: generateUlid({ nowMs: () => h.clock.nowMs() }, prng),
      verifyPort: NODE_VERIFY_PORT,
      adminExplicit: true,
    });
    expect(pruned.pruned).toBe(true);
    expect(pruned.rowsDeleted).toBe(4); // 2 blocks × 2 legs

    // Seam-anchored chain verification passes cleanly on remaining seq=3!
    const head = (await getCageLedgerHead(futureDb, 'SPC-C'))!;
    expect(head.pruned_through_seq).toBe(2);
    const remaining = (await listCanonicalLegsForCage(futureDb, 'SPC-C')).legs;
    expect(remaining.length).toBe(2);
    const storedSeal = await getCustodySeal(futureDb, sealId);
    const ver = verifyCageChain({
      head: {
        cageId: 'SPC-C',
        seq: Number(head.seq),
        headHash: String(head.head_hash),
        headIntentId: head.head_intent_id,
        signedRootB64: head.signed_root_b64,
        sigKeyId: head.sig_key_id,
        prunedThroughSeq: Number(head.pruned_through_seq),
        prunedAnchorHash: head.pruned_anchor_hash,
        prunedSealId: head.pruned_seal_id,
      },
      legs: remaining,
      prunedSeal: storedSeal,
      publicKeysById: new Map([[keyId, pubB64Url]]),
      verifyPort: NODE_VERIFY_PORT,
    });
    expect(ver.ok).toBe(true);
    expect(ver.rootSignatureStatus).toBe('VALID');
  });

  it('T-CONC-13: 10 overlapping commit-wave calls claim each faulted slot at most once + write-then-fence vs VERIFIED + reaper TTL/UNSIGNED/STALE_RESERVATION', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(1313);
    const { signer } = makeEd25519Signer('k-backfill');
    const now = h.clock.nowMs();

    const slots = Array.from({ length: 12 }, (_, i) => `H1.C1.R01.N01.G${String(i + 1).padStart(2, '0')}`);
    await insertTopoSlotsBatch(
      db,
      slots.map((sp) => makeSlotRow(sp, 'SPC-A', `SN-${sp}`, 'FAULTED', now, prng)),
    );

    // 10 waves simultaneously attempt to claim overlapping subsets (all 12 slots!)
    const waveIds = Array.from({ length: 10 }, (_, i) => generateUlid({ nowMs: () => now + i }, prng));
    const claimResults = await Promise.all(
      waveIds.map((wid) => claimSlotsForWave(h.createClient(), wid, slots)),
    );

    const allWon = claimResults.flatMap((r) => r.won);
    expect(allWon.length).toBe(12);
    expect(new Set(allWon).size).toBe(12); // EVERY faulted slot claimed AT MOST ONCE!

    // Write-then-fence vs ACTIVE -> VERIFIED linearizability
    const wId = waveIds[0]!;
    await insertWaveWithCertificate(
      db,
      {
        wave_id: wId,
        status: 'ACTIVE',
        scope_path: 'H1',
        spare_cap_mode: 'HARD_STALL',
        input_digest: '1'.repeat(64),
        plan_digest: '2'.repeat(64),
        cert_sha256: '3'.repeat(64),
        cert_verified: 1,
        max_violation: 0,
        residual_arcs: 1,
        optimal_obj60: 0,
        greedy_obj60: 0,
        optimal_cash60: 0,
        greedy_cash60: 0,
        fault_count: 1,
        expedite_count: 0,
        blocked_bay_count: 0,
        pinned_count: 0,
        solver_ms: 1,
        jira_issue_key: 'OPS-700',
        jira_project_key: 'OPS',
        expires_at: now + 1000,
        created_by: 'u1',
        created_at: now,
        updated_at: now,
        demo_batch_id: null,
      },
      '{}',
    );
    expect(await fenceWaveActive(db, wId)).toBe(true);
    const verified = await tryTransitionWaveToVerified(db, wId);
    expect(verified.transitioned).toBe(true);
    // Once VERIFIED, write-then-fence MUST return false (triggers E_WAVE_NOT_ACTIVE compensation!)
    expect(await fenceWaveActive(db, wId)).toBe(false);

    // UNSIGNED degradation (failing signer) + P-REAPER backfill + TTL cleanup + STALE_RESERVATION finding (D14)
    const failingSigner: CustodyRootSignerPort = {
      async signRoot() {
        throw new Error('KVS temporarily unavailable');
      },
    };
    const unsignedAppend = await appendCustodyBlock(
      db,
      {
        cageId: 'SPC-D',
        intentId: generateUlid({ nowMs: () => now }, prng),
        channel: 'UI',
        actorAaid: 'op-1',
        issueKey: null,
        waveId: null,
        moves: [{ serial: 'SN-U', fromLoc: 'external:genesis', toLoc: 'cage:SPC-D', eventType: 'GENESIS', serialVersion: 1 }],
      },
      { signer: failingSigner },
    );
    expect(unsignedAppend.signedRootB64).toBeNull();

    // Seed expired TTL rows & 24h-old ACTIVE RESERVED assignment
    await consumeWebhookNonce(db, 'c'.repeat(64), 'k1', now + 1000);
    await putIdempotencyRecord(db, { idemHash: 'd'.repeat(64), tool: 'x', responseJson: '{}', ttlMs: 1000 });
    await insertUiEvent(db, { eventId: generateUlid({ nowMs: () => now }, prng), type: 'FAULT_RECORDED', refsJson: '{}', createdAtMs: now });

    const staleWaveId = generateUlid({ nowMs: () => now + 50 }, prng);
    await insertWaveWithCertificate(
      db,
      {
        wave_id: staleWaveId,
        status: 'ACTIVE',
        scope_path: 'H1',
        spare_cap_mode: 'HARD_STALL',
        input_digest: '1'.repeat(64),
        plan_digest: '2'.repeat(64),
        cert_sha256: '3'.repeat(64),
        cert_verified: 1,
        max_violation: 0,
        residual_arcs: 1,
        optimal_obj60: 0,
        greedy_obj60: 0,
        optimal_cash60: 0,
        greedy_cash60: 0,
        fault_count: 1,
        expedite_count: 0,
        blocked_bay_count: 0,
        pinned_count: 0,
        solver_ms: 1,
        jira_issue_key: 'OPS-701',
        jira_project_key: 'OPS',
        expires_at: now + 1000,
        created_by: 'u1',
        created_at: now,
        updated_at: now,
        demo_batch_id: null,
      },
      '{}',
    );
    await insertSwapAssignment(db, {
      wave_id: staleWaveId,
      slot_path: slots[0]!,
      attempt: 0,
      assign_kind: 'SPARE',
      pulled_serial_expected: null,
      pulled_serial_scanned: null,
      assigned_serial: 'SN-STALE',
      installed_serial_scanned: null,
      substitution_of: null,
      source_cage_id: 'SPC-A',
      eta_min: 15,
      edge_obj60: 100,
      edge_cash60: 100,
      plan_digest: null,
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

    h.clock.advanceMs(25 * 3_600_000);
    const reaperDb = h.createClient();
    const sweep = await runReaperSweep(reaperDb, {
      reaperId: 'reaper-2',
      signer,
      makeId: () => generateUlid({ nowMs: () => h.clock.nowMs() }, prng),
    });
    expect(sweep.unsignedHeadsSigned).toBe(1);
    expect(sweep.ttlRowsDeleted).toBe(3); // webhook_nonce + idempotency_record + ui_event
    expect(sweep.staleReservationFindings).toBe(1); // D14: finding raised, reservation NOT auto-released!
    const stillReserved = await reaperDb.query<{ scan_state: string }>(
      'SELECT scan_state FROM swap_assignment WHERE wave_id = ?',
      [staleWaveId],
    );
    expect(stillReserved[0]!.scan_state).toBe('RESERVED');
    // Minor 5 regression: STALE_RESERVATION also emits INTEGRITY_FINDING ui_event for NOC hint!
    const uiEvs = await reaperDb.query<{ type: string; refs_json: string }>(
      "SELECT type, refs_json FROM ui_event WHERE type = 'INTEGRITY_FINDING'",
    );
    expect(uiEvs.length).toBe(1);
    expect(uiEvs[0]!.refs_json).toContain(staleWaveId);
  });

  it('T-CONC-05..10 & T-CUS-18: P-CAS retries, on-demand RMA_RECEIVE rollback, A6 repair, wave/claim/WARN reaping, ARCHIVE_SERIAL seal & seam tamper', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(5010);
    const { keyId, pubB64Url, signBytes, signer } = makeEd25519Signer('k-conc');
    const now = h.clock.nowMs();
    const mkId = () => generateUlid({ nowMs: () => h.clock.nowMs() }, prng);

    await insertSigningKey(db, {
      key_id: keyId,
      purpose: 'CUSTODY',
      alg: 'Ed25519',
      public_key_b64: pubB64Url,
      created_at: now,
      retired_at: 0,
    });

    // T-CONC-05: P-CAS succeeds after 2 conflicts, and raises E_CONFLICT_CAS after 3 retries (4 attempts)
    let calls = 0;
    const casOk = await runWithCasRetry(
      'transient',
      async (attempt) => {
        calls++;
        return attempt === 2 ? { ok: true, value: 'ok-on-3rd' } : { ok: false, reason: 'stale' };
      },
      { prng, sleep: ZERO_SLEEP },
    );
    expect(casOk).toBe('ok-on-3rd');
    expect(calls).toBe(3);

    let failCalls = 0;
    await expect(
      runWithCasRetry(
        'always-conflict',
        async () => {
          failCalls++;
          return { ok: false, reason: 'contended' };
        },
        { prng, sleep: ZERO_SLEEP },
      ),
    ).rejects.toMatchObject({ code: 'E_CONFLICT_CAS' });
    expect(failCalls).toBe(4);

    // T-CONC-06: On-demand recoverStaleIntentIfExpired rolls back crashed RMA_RECEIVE (fromLoc = 'vendor:NVIDIA') deleting genesis row!
    const rmaIntent = mkId();
    await expect(
      executeCustodyMove(db, {
        intentId: rmaIntent,
        kind: 'RMA_RECEIVE',
        channel: 'UI',
        actorAaid: 'coord-1',
        items: [
          {
            serial: 'SN-RMA-NEW',
            expectedVersion: 0,
            fromState: null,
            toState: 'BURN_IN',
            fromLoc: `oem:${mkId()}`,
            toLoc: 'burnin:SPC-A',
            eventType: 'RMA_RECEIVE',
            genesis: {
              gpuUuid: null,
              skuClass: 'H100-SXM5-80G',
              lotId: 'LOT-2',
              vbiosInt: 960010,
              coolingClass: 'AIR',
              compatBits: 1,
              lineageId: mkId(),
              generation: 1,
            },
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer,
        crashAfterStep: 'A4',
      }),
    ).rejects.toThrow(/Injected crash after P-APPEND A4/);

    // < 60 s -> NOT_STALE
    expect(await recoverStaleIntentIfExpired(h.createClient(), rmaIntent)).toBe('NOT_STALE');
    // >= 60 s -> ROLLED_BACK and uncommitted RMA_RECEIVE serial_unit row is cleanly deleted!
    h.clock.advanceMs(65_000);
    expect(await recoverStaleIntentIfExpired(h.createClient(), rmaIntent)).toBe('ROLLED_BACK');
    expect(await getSerialUnit(h.createClient(), 'SN-RMA-NEW')).toBeNull();

    // T-CONC-07: Canonical A5-crash PENDING leg is flipped to COMMITTED by P-REAPER, while orphan PENDING leg at seq=2 is purged!
    const goodIntent = mkId();
    await expect(
      appendCustodyBlock(
        h.createClient(),
        {
          cageId: 'SPC-A',
          intentId: goodIntent,
          channel: 'UI',
          actorAaid: 'op-1',
          issueKey: null,
          waveId: null,
          moves: [{ serial: 'SN-OK-1', fromLoc: 'external:genesis', toLoc: 'cage:SPC-A', eventType: 'GENESIS', serialVersion: 1 }],
        },
        { signer, crashAfterStep: 'A5' },
      ),
    ).rejects.toThrow(/Injected crash after P-APPEND A5/);

    // Now inject an A4-crashed orphan PENDING block at seq=2 (above head.seq=1)
    await expect(
      appendCustodyBlock(
        h.createClient(),
        {
          cageId: 'SPC-A',
          intentId: mkId(),
          channel: 'UI',
          actorAaid: 'op-2',
          issueKey: null,
          waveId: null,
          moves: [{ serial: 'SN-ORPHAN', fromLoc: 'external:genesis', toLoc: 'cage:SPC-A', eventType: 'GENESIS', serialVersion: 1 }],
        },
        { signer, crashAfterStep: 'A4' },
      ),
    ).rejects.toThrow(/Injected crash after P-APPEND A4/);

    // T-CONC-08: Seed COMMITTING wave (>10m), PLANNED wave (expired >24h with cert chunk), dangling claim on CLOSED wave, and expired WARN slot
    const db2 = h.createClient();
    const t2 = h.clock.nowMs();
    const wCommit = mkId();
    const wPlan = mkId();
    const wClosed = mkId();

    await insertTopoSlotsBatch(db2, [
      { ...makeSlotRow('H1.C1.R01.N01.G01', 'SPC-A', 'S1', 'FAULTED', t2, prng), claim_wave_id: wCommit },
      { ...makeSlotRow('H1.C1.R01.N01.G02', 'SPC-A', 'S2', 'HEALTHY', t2, prng), claim_wave_id: wClosed },
      { ...makeSlotRow('H1.C1.R01.N01.G03', 'SPC-A', 'S3', 'WARN', t2, prng), warn_until: t2 + 1_000 },
    ]);

    const mkWave = (id: string, status: 'COMMITTING' | 'PLANNED' | 'CLOSED', expiresAt: number) =>
      insertWaveWithCertificate(
        db2,
        {
          wave_id: id,
          status,
          scope_path: 'H1',
          spare_cap_mode: 'HARD_STALL',
          input_digest: '1'.repeat(64),
          plan_digest: '2'.repeat(64),
          cert_sha256: '3'.repeat(64),
          cert_verified: 1,
          max_violation: 0,
          residual_arcs: 1,
          optimal_obj60: 0,
          greedy_obj60: 0,
          optimal_cash60: 0,
          greedy_cash60: 0,
          fault_count: 1,
          expedite_count: 0,
          blocked_bay_count: 0,
          pinned_count: 0,
          solver_ms: 1,
          jira_issue_key: status === 'CLOSED' ? 'OPS-CLOSED' : null,
          jira_project_key: 'OPS',
          expires_at: expiresAt,
          created_by: 'u1',
          created_at: t2,
          updated_at: t2,
          demo_batch_id: null,
        },
        '{"cert":true}',
      );

    await mkWave(wCommit, 'COMMITTING', t2 + 60_000);
    await mkWave(wPlan, 'PLANNED', t2 + 60_000);
    await mkWave(wClosed, 'CLOSED', t2 + 60_000);

    // Advance 25 hours -> single reaper sweep repairs A6, purges 2 orphan PENDING legs, reverts COMMITTING (which then also expires), deletes 2 cert chunks, clears dangling claim & WARN!
    h.clock.advanceMs(25 * 3_600_000);
    const db3 = h.createClient();
    const sweep = await runReaperSweep(db3, { reaperId: 'reaper-all', signer });
    expect(sweep.pendingLegsCommitted).toBe(2);
    expect(sweep.orphanPendingLegsDeleted).toBe(2);
    expect(sweep.committingWavesReverted).toBe(1);
    expect(sweep.plannedWavesExpired).toBe(2);
    expect(sweep.certChunksDeleted).toBe(2);
    expect(sweep.danglingClaimsCleared).toBe(1);
    expect(sweep.warnsCleared).toBe(1);

    // T-CUS-18 & R2 budget-pause resume + seam tamper detection:
    // Append seq=2 on SPC-A, seal (0, 1], export, advance 181d, prune with paused governor -> resumePruneDeletion -> ARCHIVE_SERIAL seal + seam tamper check
    await appendCustodyBlock(
      db3,
      {
        cageId: 'SPC-A',
        intentId: mkId(),
        channel: 'UI',
        actorAaid: 'op-1',
        issueKey: null,
        waveId: null,
        moves: [{ serial: 'SN-OK-2', fromLoc: 'external:genesis', toLoc: 'cage:SPC-A', eventType: 'GENESIS', serialVersion: 1 }],
      },
      { signer },
    );
    const { legs: legsA } = await listCanonicalLegsForCage(db3, 'SPC-A');
    const ep = prepareEpochSeal({ cageId: 'SPC-A', fromSeq: 0, toSeq: 1, legs: legsA });
    const epSealId = mkId();
    await insertCustodySeal(db3, {
      sealId: epSealId,
      cageId: 'SPC-A',
      kind: 'EPOCH',
      serial: null,
      fromSeq: 0,
      toSeq: 1,
      legCount: ep.legCount,
      merkleRoot: ep.merkleRoot,
      toHeadHash: ep.toHeadHash,
      toHeadIntentId: ep.toHeadIntentId,
      epochRefs: null,
      sigB64: signBytes(ep.signPayload),
      sigKeyId: keyId,
      sealedAt: h.clock.nowMs(),
      exportedAt: 0,
      exportSha256: null,
    });
    await markSealExported(db3, epSealId, 'a'.repeat(64));

    h.clock.advanceMs(181 * 86_400_000);
    const db4 = h.createClient();
    const tightGov = new SqlJobGovernor({ clock: h.clock, maxSqlMsPer60s: 1 });
    tightGov.recordSqlMs(10); // Force immediate R2 budget pause after R1 commit!
    const prunePaused = await pruneCustodyPrefix(db4, {
      cageId: 'SPC-A',
      toSeq: 1,
      actorAaid: 'admin',
      auditId: mkId(),
      verifyPort: NODE_VERIFY_PORT,
      adminExplicit: true,
      governor: tightGov,
    });
    expect(prunePaused.pruned).toBe(true);
    expect(prunePaused.pausedForBudget).toBe(true);
    expect(prunePaused.rowsDeleted).toBe(0);

    // Resume R2 deletion cleanly after budget recovers
    const resumed = await resumePruneDeletion(db4, 'SPC-A');
    expect(resumed.prunedThroughSeq).toBe(1);
    expect(resumed.rowsDeleted).toBe(2);
    expect(resumed.pausedForBudget).toBe(false);

    // Persist & round-trip ARCHIVE_SERIAL seal with epoch_refs_json (T-CUS-18)
    const arch = prepareArchiveSerialSeal({
      serial: 'SN-OK-2',
      retainedLegs: (await listCanonicalLegsForCage(db4, 'SPC-A')).legs,
      lineageSummary: { lineageId: 'L-1', generations: 1 },
      epochRefs: [{ cageId: 'SPC-A', prunedThroughSeq: 1, sealId: epSealId }],
    });
    const archSealId = mkId();
    await insertCustodySeal(db4, {
      sealId: archSealId,
      cageId: 'SPC-A',
      kind: 'ARCHIVE_SERIAL',
      serial: 'SN-OK-2',
      fromSeq: 0,
      toSeq: 2,
      legCount: arch.legCount,
      merkleRoot: arch.merkleRoot,
      toHeadHash: null,
      toHeadIntentId: null,
      epochRefs: arch.sortedEpochRefs,
      sigB64: signBytes(arch.signPayload),
      sigKeyId: keyId,
      sealedAt: h.clock.nowMs(),
      exportedAt: 0,
      exportSha256: null,
    });
    const storedArch = (await getCustodySeal(db4, archSealId))!;
    expect(storedArch.kind).toBe('ARCHIVE_SERIAL');
    expect(storedArch.epochRefs).toEqual([{ cageId: 'SPC-A', prunedThroughSeq: 1, sealId: epSealId }]);

    // Seam tamper detection on pruned cage (T-CUS-17): 1-byte tamper on pruned_anchor_hash -> CHAIN_BREAK{seam: true}
    const headA = (await getCageLedgerHead(db4, 'SPC-A'))!;
    const badAnchor = (headA.pruned_anchor_hash![0] === '0' ? '1' : '0') + headA.pruned_anchor_hash!.slice(1);
    const tamperedVerify = verifyCageChain({
      head: {
        cageId: 'SPC-A',
        seq: Number(headA.seq),
        headHash: String(headA.head_hash),
        headIntentId: headA.head_intent_id,
        signedRootB64: headA.signed_root_b64,
        sigKeyId: headA.sig_key_id,
        prunedThroughSeq: Number(headA.pruned_through_seq),
        prunedAnchorHash: badAnchor,
        prunedSealId: headA.pruned_seal_id,
      },
      legs: (await listCanonicalLegsForCage(db4, 'SPC-A')).legs,
      prunedSeal: await getCustodySeal(db4, epSealId),
      publicKeysById: new Map([[keyId, pubB64Url]]),
      verifyPort: NODE_VERIFY_PORT,
    });
    expect(tamperedVerify.ok).toBe(false);
    expect(tamperedVerify.issues.some((i) => i.kind === 'CHAIN_BREAK' && i.seam)).toBe(true);
  });

  it('Blocking 1, 3, 4 & T-CONC-12 regressions: reaper RELEASE blocks on COMMITTING/CANCELLED, 120s async lease survival, H7 LIMIT-16/same-ms attribution, and concurrent P-PRUNE race', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(9991);
    const { keyId, pubB64Url, signBytes, signer } = makeEd25519Signer('k-reg');
    const now = h.clock.nowMs();
    const mkId = () => generateUlid({ nowMs: () => h.clock.nowMs() }, prng);

    await insertSigningKey(db, {
      key_id: keyId,
      purpose: 'CUSTODY',
      alg: 'Ed25519',
      public_key_b64: pubB64Url,
      created_at: now,
      retired_at: 0,
    });

    // --- Blocking 1: COMMITTING > 10m & CANCELLED waves with live RESERVED serials -> RELEASE custody blocks + slot FAULTED ---
    const wCommit = mkId();
    const wCancel = mkId();
    const slotC1 = 'H1.C1.R01.N01.G01';
    const slotC2 = 'H1.C1.R01.N01.G02';
    await insertTopoSlotsBatch(db, [
      { ...makeSlotRow(slotC1, 'SPC-A', 'OLD-C1', 'SWAP_IN_PROGRESS', now, prng), claim_wave_id: wCommit },
      { ...makeSlotRow(slotC2, 'SPC-A', 'OLD-C2', 'SWAP_IN_PROGRESS', now, prng), claim_wave_id: wCancel },
    ]);
    await insertSerialUnitsBatch(db, [
      {
        serial: 'SPARE-C1',
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: `resv:SPC-A:${wCommit}`,
        state: 'RESERVED',
        lineage_id: mkId(),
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
      },
      {
        serial: 'SPARE-C2',
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: `resv:SPC-A:${wCancel}`,
        state: 'RESERVED',
        lineage_id: mkId(),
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
      },
    ]);

    const seedWave = (id: string, status: 'COMMITTING' | 'CANCELLED') =>
      insertWaveWithCertificate(
        db,
        {
          wave_id: id,
          status,
          scope_path: 'H1',
          spare_cap_mode: 'HARD_STALL',
          input_digest: '1'.repeat(64),
          plan_digest: '2'.repeat(64),
          cert_sha256: '3'.repeat(64),
          cert_verified: 1,
          max_violation: 0,
          residual_arcs: 1,
          optimal_obj60: 0,
          greedy_obj60: 0,
          optimal_cash60: 0,
          greedy_cash60: 0,
          fault_count: 1,
          expedite_count: 0,
          blocked_bay_count: 0,
          pinned_count: 0,
          solver_ms: 1,
          jira_issue_key: null,
          jira_project_key: 'OPS',
          expires_at: now + 3_600_000,
          created_by: 'u1',
          created_at: now,
          updated_at: now,
          demo_batch_id: null,
        },
        '{}',
      );
    await seedWave(wCommit, 'COMMITTING');
    await seedWave(wCancel, 'CANCELLED');
    await insertSwapAssignment(db, {
      wave_id: wCommit,
      slot_path: slotC1,
      attempt: 0,
      assign_kind: 'SPARE',
      pulled_serial_expected: 'OLD-C1',
      pulled_serial_scanned: null,
      assigned_serial: 'SPARE-C1',
      installed_serial_scanned: null,
      substitution_of: null,
      source_cage_id: 'SPC-A',
      eta_min: 15,
      edge_obj60: 100,
      edge_cash60: 100,
      plan_digest: null,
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
    await insertSwapAssignment(db, {
      wave_id: wCancel,
      slot_path: slotC2,
      attempt: 0,
      assign_kind: 'SPARE',
      pulled_serial_expected: 'OLD-C2',
      pulled_serial_scanned: null,
      assigned_serial: 'SPARE-C2',
      installed_serial_scanned: null,
      substitution_of: null,
      source_cage_id: 'SPC-A',
      eta_min: 15,
      edge_obj60: 100,
      edge_cash60: 100,
      plan_digest: null,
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

    h.clock.advanceMs(15 * 60_000);
    const dbR1 = h.createClient();
    const sw1 = await runReaperSweep(dbR1, { reaperId: 'reaper-rel', signer });
    expect(sw1.committingWavesReverted).toBe(1);
    expect(sw1.reservationsReleased).toBe(2);

    const sp1 = (await getSerialUnit(dbR1, 'SPARE-C1'))!;
    const sp2 = (await getSerialUnit(dbR1, 'SPARE-C2'))!;
    expect(sp1.state).toBe('SPARE_AVAIL');
    expect(sp1.location_ref).toBe('cage:SPC-A');
    expect(sp2.state).toBe('SPARE_AVAIL');
    expect(sp2.location_ref).toBe('cage:SPC-A');
    expect((await getSlotByPath(dbR1, slotC1))?.slot_state).toBe('FAULTED');
    expect((await getSlotByPath(dbR1, slotC1))?.claim_wave_id).toBeNull();
    expect((await getSlotByPath(dbR1, slotC2))?.slot_state).toBe('FAULTED');
    expect((await getSlotByPath(dbR1, slotC2))?.claim_wave_id).toBeNull();
    const relRows = await dbR1.query<{ wave_id: string; scan_state: string; exception_code: string | null }>(
      'SELECT wave_id, scan_state, exception_code FROM swap_assignment ORDER BY slot_path ASC',
    );
    expect(relRows).toEqual([
      { wave_id: wCommit, scan_state: 'RELEASED', exception_code: 'COMMIT_REVERTED' },
      { wave_id: wCancel, scan_state: 'RELEASED', exception_code: 'WAVE_CANCELLED' },
    ]);

    // --- Blocking 3: Async 120 s lease P-MOVE MUST survive a 65 s reaper sweep without rollback or split-brain! ---
    const asyncWave = mkId();
    const asyncIntent = mkId();
    await insertSerialUnitsBatch(dbR1, [
      {
        serial: 'SPARE-ASYNC',
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: 'cage:SPC-D',
        state: 'SPARE_AVAIL',
        lineage_id: mkId(),
        generation: 0,
        ntf_count: 0,
        card_suspect: 0,
        first_install_at: 0,
        burn_in_started_at: 0,
        pending_intent: null,
        last_custody_ref: null,
        assets_object_id: null,
        version: 0,
        updated_at: h.clock.nowMs(),
        demo_batch_id: null,
      },
    ]);
    let reaperSkippedCount = 0;
    const asyncRes = await executeCustodyMove(h.createClient({ deadlineMs: 600_000 }), {
      intentId: asyncIntent,
      kind: 'RESERVE',
      channel: 'SEEDER',
      actorAaid: 'async-job',
      waveId: asyncWave,
      leaseMs: ASYNC_LEASE_MS,
      items: [
        {
          serial: 'SPARE-ASYNC',
          expectedVersion: 0,
          fromState: 'SPARE_AVAIL',
          toState: 'RESERVED',
          fromLoc: 'cage:SPC-D',
          toLoc: `resv:SPC-D:${asyncWave}`,
          eventType: 'RESERVE',
        },
      ],
      routingContext: { homeCageOfSlot: () => undefined },
      signer,
      appendOptions: {
        onAfterHeadRead: async () => {
          // Advance 65 s (> 60 s STALE_INTENT_AGE_MS, < 120 s ASYNC_LEASE_MS) and run reaper!
          h.clock.advanceMs(65_000);
          const swMid = await runReaperSweep(h.createClient(), { reaperId: 'reaper-mid', signer });
          reaperSkippedCount = swMid.intentsSkippedInFlight;
        },
      },
    });
    expect(reaperSkippedCount).toBe(1);
    expect(asyncRes.seq).toBe(1);
    const uAsync = (await getSerialUnit(h.createClient(), 'SPARE-ASYNC'))!;
    expect(uAsync.state).toBe('RESERVED');
    expect(uAsync.location_ref).toBe(`resv:SPC-D:${asyncWave}`);

    // --- Blocking 4 (H7 Probes 4A & 4B): SWAP SN-A001 < SN-Z999 straddling LIMIT 16 AND 16 same-ms orphan PENDING legs ---
    const slotH7 = 'H1.C2.R12.N03.G04';
    const dbH7 = h.createClient();
    const routeB = { homeCageOfSlot: () => 'SPC-B' };
    // Seq 1: GENESIS SN-Z999 into slotH7
    await executeCustodyMove(dbH7, {
      intentId: mkId(),
      kind: 'GENESIS',
      channel: 'SEEDER',
      actorAaid: 'sys',
      items: [
        {
          serial: 'SN-Z999',
          expectedVersion: 0,
          fromState: null,
          toState: 'INSTALLED',
          fromLoc: 'external:genesis',
          toLoc: `slot:${slotH7}`,
          eventType: 'GENESIS',
          genesis: {
            gpuUuid: null,
            skuClass: 'H100-SXM5-80G',
            lotId: 'LOT-1',
            vbiosInt: 960010,
            coolingClass: 'AIR',
            compatBits: 1,
            lineageId: mkId(),
            generation: 0,
          },
        },
      ],
      routingContext: routeB,
      signer,
    });
    // Seq 2: GENESIS SN-A001 into cage:SPC-B
    await executeCustodyMove(dbH7, {
      intentId: mkId(),
      kind: 'GENESIS',
      channel: 'SEEDER',
      actorAaid: 'sys',
      items: [
        {
          serial: 'SN-A001',
          expectedVersion: 0,
          fromState: null,
          toState: 'SPARE_AVAIL',
          fromLoc: 'external:genesis',
          toLoc: 'cage:SPC-B',
          eventType: 'GENESIS',
          genesis: {
            gpuUuid: null,
            skuClass: 'H100-SXM5-80G',
            lotId: 'LOT-1',
            vbiosInt: 960010,
            coolingClass: 'AIR',
            compatBits: 1,
            lineageId: mkId(),
            generation: 0,
          },
        },
      ],
      routingContext: routeB,
      signer,
    });
    h.clock.advanceMs(5_000);
    const swapT = h.clock.nowMs();
    const uZ = (await getSerialUnit(dbH7, 'SN-Z999'))!;
    const uA = (await getSerialUnit(dbH7, 'SN-A001'))!;
    // Seq 3: SWAP SN-A001 (lexicographically first -> leg 1 = +1) replacing SN-Z999 (leg 2 = -1)!
    await executeCustodyMove(dbH7, {
      intentId: mkId(),
      kind: 'SWAP',
      channel: 'PORTAL',
      actorAaid: 'tech-1',
      items: [
        {
          serial: 'SN-Z999',
          expectedVersion: Number(uZ.version),
          fromState: 'INSTALLED',
          toState: 'PULLED',
          fromLoc: `slot:${slotH7}`,
          toLoc: 'bench:SPC-B',
          eventType: 'SWAP_PULL',
        },
        {
          serial: 'SN-A001',
          expectedVersion: Number(uA.version),
          fromState: 'SPARE_AVAIL',
          toState: 'INSTALLED',
          fromLoc: 'cage:SPC-B',
          toLoc: `slot:${slotH7}`,
          eventType: 'SWAP_INSTALL',
        },
      ],
      routingContext: routeB,
      signer,
    });
    // Inject 15 orphan PENDING rows at exact same created_at=swapT with seq=4 (Probe 4A: splits seq=3 across LIMIT 16!)
    for (let k = 0; k < 15; k++) {
      await dbH7.execute(
        "INSERT INTO custody_leg (cage_id, seq, leg, intent_id, prev_intent_id, serial, loc_ref, delta, event_type, channel, serial_version, actor_aaid, issue_key, wave_id, prev_hash, entry_hash, commit_state, created_at, demo_batch_id) VALUES ('SPC-B', 4, ?, ?, NULL, 'ORPHAN', ?, 1, 'SWAP_INSTALL', 'PORTAL', 1, 'x', NULL, NULL, '0', '1', 'PENDING', ?, NULL)",
        [k, mkId(), `slot:${slotH7}`, swapT],
      );
    }
    const occ4A = await findSlotOccupantAtTime(dbH7, slotH7, 'SPC-B', swapT + 100);
    expect(occ4A.serial).toBe('SN-A001');
    expect(occ4A.matchedSeq).toBe(3);

    // Add 3 more orphan PENDING rows at exact same created_at=swapT (18 total > LIMIT 16 -> Probe 4B!)
    for (let k = 15; k < 18; k++) {
      await dbH7.execute(
        "INSERT INTO custody_leg (cage_id, seq, leg, intent_id, prev_intent_id, serial, loc_ref, delta, event_type, channel, serial_version, actor_aaid, issue_key, wave_id, prev_hash, entry_hash, commit_state, created_at, demo_batch_id) VALUES ('SPC-B', 4, ?, ?, NULL, 'ORPHAN', ?, 1, 'SWAP_INSTALL', 'PORTAL', 1, 'x', NULL, NULL, '0', '1', 'PENDING', ?, NULL)",
        [k, mkId(), `slot:${slotH7}`, swapT],
      );
    }
    const occ4B = await findSlotOccupantAtTime(dbH7, slotH7, 'SPC-B', swapT + 100);
    expect(occ4B.serial).toBe('SN-A001');
    expect(occ4B.matchedSeq).toBe(3);

    // --- T-CONC-12: Genuine concurrent Promise.all racing P-PRUNE against live appends & P-REAPER ---
    const { legs: legsB } = await listCanonicalLegsForCage(dbH7, 'SPC-B');
    const epB = prepareEpochSeal({ cageId: 'SPC-B', fromSeq: 0, toSeq: 2, legs: legsB });
    const epBId = mkId();
    await insertCustodySeal(dbH7, {
      sealId: epBId,
      cageId: 'SPC-B',
      kind: 'EPOCH',
      serial: null,
      fromSeq: 0,
      toSeq: 2,
      legCount: epB.legCount,
      merkleRoot: epB.merkleRoot,
      toHeadHash: epB.toHeadHash,
      toHeadIntentId: epB.toHeadIntentId,
      epochRefs: null,
      sigB64: signBytes(epB.signPayload),
      sigKeyId: keyId,
      sealedAt: h.clock.nowMs(),
      exportedAt: 0,
      exportSha256: null,
    });
    await markSealExported(dbH7, epBId, 'b'.repeat(64));
    h.clock.advanceMs(181 * 86_400_000);

    const liveIntent = mkId();
    const [pruneOutcome, appendOutcome, reaperOutcome] = await Promise.all([
      pruneCustodyPrefix(h.createClient(), {
        cageId: 'SPC-B',
        toSeq: 2,
        actorAaid: 'admin',
        auditId: mkId(),
        verifyPort: NODE_VERIFY_PORT,
        adminExplicit: true,
      }),
      executeCustodyMove(h.createClient(), {
        intentId: liveIntent,
        kind: 'GENESIS',
        channel: 'UI',
        actorAaid: 'op-live',
        items: [
          {
            serial: 'SN-LIVE-CONC',
            expectedVersion: 0,
            fromState: null,
            toState: 'SPARE_AVAIL',
            fromLoc: 'external:genesis',
            toLoc: 'cage:SPC-B',
            eventType: 'GENESIS',
            genesis: {
              gpuUuid: null,
              skuClass: 'H100-SXM5-80G',
              lotId: 'LOT-1',
              vbiosInt: 960010,
              coolingClass: 'AIR',
              compatBits: 1,
              lineageId: mkId(),
              generation: 0,
            },
          },
        ],
        routingContext: routeB,
        signer,
        appendOptions: { sleep: SHORT_RETRY_SLEEP, prng },
      }),
      runReaperSweep(h.createClient(), { reaperId: 'reaper-conc', signer }),
    ]);

    expect(appendOutcome.seq).toBeGreaterThanOrEqual(4);
    expect(reaperOutcome.intentsRolledBack).toBe(0);
    // Prune either succeeded (if before liveIntent inserted M1 or after M6) OR cleanly refused on G4 — NEVER corrupted committed(liveIntent)!
    expect(pruneOutcome.pruned || pruneOutcome.guardFailed === 'G4').toBe(true);
    expect((await isIntentCommitted(h.createClient(), 'SPC-B', liveIntent)).committed).toBe(true);
  });

  it('Round 2 regressions (Probes R2-10, A, B, C & T-PERF-10 Class M1 <= 24 stmts): deferred pending_intent release, cross-wave slot guard, exact M2 losers, and Class M1 SQL statement budget', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(2222);
    const { signer } = makeEd25519Signer('k-r2');
    const now = h.clock.nowMs();
    const mkId = () => generateUlid({ nowMs: () => h.clock.nowMs() }, prng);

    // --- Probe R2-10 & Probe A: locked RESERVED serials in CANCELLED & COMMITTING waves defer cleanly on Sweep 1 and release on Sweep 2 ---
    const wCommit = mkId();
    const wCancel = mkId();
    const wOwner2 = mkId();
    const slotCommit = 'H1.C1.R01.N01.G01';
    const slotCancel = 'H1.C1.R01.N01.G02';
    const slotReowned = 'H1.C1.R01.N01.G03';

    await insertTopoSlotsBatch(db, [
      { ...makeSlotRow(slotCommit, 'SPC-A', 'OLD-1', 'SWAP_IN_PROGRESS', now, prng), claim_wave_id: wCommit },
      { ...makeSlotRow(slotCancel, 'SPC-A', 'OLD-2', 'SWAP_IN_PROGRESS', now, prng), claim_wave_id: wCancel },
      // Probe B: slotReowned is ALREADY claimed by live wave wOwner2, while wCancel holds a stale RESERVED row for it!
      { ...makeSlotRow(slotReowned, 'SPC-A', 'OLD-3', 'SWAP_IN_PROGRESS', now, prng), claim_wave_id: wOwner2 },
    ]);

    const lockIntentCommit = mkId();
    const lockIntentCancel = mkId();
    await insertSerialUnitsBatch(db, [
      {
        serial: 'SN-LOCKED-COMMIT',
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: `resv:SPC-A:${wCommit}`,
        state: 'RESERVED',
        lineage_id: mkId(),
        generation: 0,
        ntf_count: 0,
        card_suspect: 0,
        first_install_at: 0,
        burn_in_started_at: 0,
        pending_intent: lockIntentCommit,
        last_custody_ref: 'SPC-A:1',
        assets_object_id: null,
        version: 1,
        updated_at: now,
        demo_batch_id: null,
      },
      {
        serial: 'SN-LOCKED-CANCEL',
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: `resv:SPC-A:${wCancel}`,
        state: 'RESERVED',
        lineage_id: mkId(),
        generation: 0,
        ntf_count: 0,
        card_suspect: 0,
        first_install_at: 0,
        burn_in_started_at: 0,
        pending_intent: lockIntentCancel,
        last_custody_ref: 'SPC-A:1',
        assets_object_id: null,
        version: 1,
        updated_at: now,
        demo_batch_id: null,
      },
      {
        serial: 'SN-REOWNED-OLD',
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: `resv:SPC-A:${wCancel}`,
        state: 'RESERVED',
        lineage_id: mkId(),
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
      },
    ]);

    const seedW = (id: string, status: 'COMMITTING' | 'CANCELLED' | 'ACTIVE', targetDb = db) =>
      insertWaveWithCertificate(
        targetDb,
        {
          wave_id: id,
          status,
          scope_path: 'H1',
          spare_cap_mode: 'HARD_STALL',
          input_digest: '1'.repeat(64),
          plan_digest: '2'.repeat(64),
          cert_sha256: '3'.repeat(64),
          cert_verified: 1,
          max_violation: 0,
          residual_arcs: 1,
          optimal_obj60: 0,
          greedy_obj60: 0,
          optimal_cash60: 0,
          greedy_cash60: 0,
          fault_count: 1,
          expedite_count: 0,
          blocked_bay_count: 0,
          pinned_count: 0,
          solver_ms: 1,
          jira_issue_key: status === 'ACTIVE' ? `OPS-${id.slice(-6)}` : null,
          jira_project_key: 'OPS',
          expires_at: now + 3_600_000,
          created_by: 'u1',
          created_at: now,
          updated_at: now,
          demo_batch_id: null,
        },
        '{}',
      );
    await seedW(wCommit, 'COMMITTING');
    await seedW(wCancel, 'CANCELLED');
    await seedW(wOwner2, 'ACTIVE');

    const seedAssign = (wid: string, slot: string, sn: string, targetDb = db) =>
      insertSwapAssignment(targetDb, {
        wave_id: wid,
        slot_path: slot,
        attempt: 0,
        assign_kind: 'SPARE',
        pulled_serial_expected: 'OLD',
        pulled_serial_scanned: null,
        assigned_serial: sn,
        installed_serial_scanned: null,
        substitution_of: null,
        source_cage_id: 'SPC-A',
        eta_min: 15,
        edge_obj60: 100,
        edge_cash60: 100,
        plan_digest: null,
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
    await seedAssign(wCommit, slotCommit, 'SN-LOCKED-COMMIT');
    await seedAssign(wCancel, slotCancel, 'SN-LOCKED-CANCEL');
    await seedAssign(wCancel, slotReowned, 'SN-REOWNED-OLD');

    // Sweep 1 (> 10 min): SN-LOCKED-COMMIT & SN-LOCKED-CANCEL are deferred (NOT marked RELEASED, wCommit stays COMMITTING!),
    // while SN-REOWNED-OLD releases WITHOUT clobbering wOwner2's slot_state on slotReowned (Probe B)!
    h.clock.advanceMs(15 * 60_000);
    const sw1 = await runReaperSweep(h.createClient(), { reaperId: 'reaper-r2-1', signer });
    expect(sw1.reservationsDeferred).toBe(2);
    expect(sw1.committingWavesReverted).toBe(0);
    expect((await getWaveById(h.createClient(), wCommit))?.status).toBe('COMMITTING');
    // Probe B assertion: slotReowned MUST remain SWAP_IN_PROGRESS owned by wOwner2!
    const reownedAfter1 = (await getSlotByPath(h.createClient(), slotReowned))!;
    expect(reownedAfter1.slot_state).toBe('SWAP_IN_PROGRESS');
    expect(reownedAfter1.claim_wave_id).toBe(wOwner2);
    expect((await getSerialUnit(h.createClient(), 'SN-REOWNED-OLD'))?.state).toBe('SPARE_AVAIL');

    // Clear pending_intent locks (simulating lock resolution), then Sweep 2 releases BOTH deferred spares and reverts wCommit -> PLANNED!
    await h.createClient().execute(
      "UPDATE serial_unit SET pending_intent = NULL WHERE serial IN ('SN-LOCKED-COMMIT', 'SN-LOCKED-CANCEL')",
    );
    const sw2 = await runReaperSweep(h.createClient(), { reaperId: 'reaper-r2-2', signer });
    expect(sw2.reservationsDeferred).toBe(0);
    expect(sw2.reservationsReleased).toBe(2);
    expect(sw2.committingWavesReverted).toBe(1);
    expect((await getWaveById(h.createClient(), wCommit))?.status).toBe('PLANNED');
    expect((await getSerialUnit(h.createClient(), 'SN-LOCKED-COMMIT'))?.state).toBe('SPARE_AVAIL');
    expect((await getSerialUnit(h.createClient(), 'SN-LOCKED-COMMIT'))?.location_ref).toBe('cage:SPC-A');
    expect((await getSerialUnit(h.createClient(), 'SN-LOCKED-CANCEL'))?.state).toBe('SPARE_AVAIL');
    expect((await getSerialUnit(h.createClient(), 'SN-LOCKED-CANCEL'))?.location_ref).toBe('cage:SPC-A');
    expect((await getSlotByPath(h.createClient(), slotCommit))?.slot_state).toBe('FAULTED');
    expect((await getSlotByPath(h.createClient(), slotCancel))?.slot_state).toBe('FAULTED');

    // --- Probe C: Multi-serial batched M2 shortfall reports ONLY true contended loser (never innocent rolled-back serials!) ---
    const dbC = h.createClient();
    await insertSerialUnitsBatch(dbC, [
      {
        serial: 'S1-INNOCENT',
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: 'cage:SPC-A',
        state: 'SPARE_AVAIL',
        lineage_id: mkId(),
        generation: 0,
        ntf_count: 0,
        card_suspect: 0,
        first_install_at: 0,
        burn_in_started_at: 0,
        pending_intent: null,
        last_custody_ref: 'SPC-A:1',
        assets_object_id: null,
        version: 0,
        updated_at: h.clock.nowMs(),
        demo_batch_id: null,
      },
      {
        serial: 'S2-CONTENDED',
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: 'cage:SPC-A',
        state: 'SPARE_AVAIL',
        lineage_id: mkId(),
        generation: 0,
        ntf_count: 0,
        card_suspect: 0,
        first_install_at: 0,
        burn_in_started_at: 0,
        pending_intent: null,
        last_custody_ref: 'SPC-A:1',
        assets_object_id: null,
        version: 2, // actual version is 2, caller expects 0!
        updated_at: h.clock.nowMs(),
        demo_batch_id: null,
      },
    ]);
    const wShort = mkId();
    await expect(
      executeCustodyMove(dbC, {
        intentId: mkId(),
        kind: 'RESERVE',
        channel: 'MCP',
        actorAaid: 'sre-1',
        waveId: wShort,
        items: [
          {
            serial: 'S1-INNOCENT',
            expectedVersion: 0,
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: 'cage:SPC-A',
            toLoc: `resv:SPC-A:${wShort}`,
            eventType: 'RESERVE',
          },
          {
            serial: 'S2-CONTENDED',
            expectedVersion: 0,
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: 'cage:SPC-A',
            toLoc: `resv:SPC-A:${wShort}`,
            eventType: 'RESERVE',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof HotswapError) || err.code !== 'E_CONFLICT_CAS') return false;
      const losers = err.details?.losers as Array<{ serial: string }> | undefined;
      return Array.isArray(losers) && losers.length === 1 && losers[0]!.serial === 'S2-CONTENDED';
    });
    expect((await getSerialUnit(dbC, 'S1-INNOCENT'))?.pending_intent).toBeNull();

    // --- Probe D / T-PERF-10: Steady-state 2-serial SWAP executeCustodyMove + full M5 stays strictly <= 24 Class M1 budget! ---
    const slotPerf = 'H1.C1.R01.N01.G08';
    const wPerf = mkId();
    await insertTopoSlotsBatch(dbC, [
      { ...makeSlotRow(slotPerf, 'SPC-A', 'OLD-PERF', 'SWAP_IN_PROGRESS', h.clock.nowMs(), prng), claim_wave_id: wPerf },
    ]);
    await insertSerialUnitsBatch(dbC, [
      {
        serial: 'OLD-PERF',
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: `slot:${slotPerf}`,
        state: 'INSTALLED',
        lineage_id: mkId(),
        generation: 0,
        ntf_count: 0,
        card_suspect: 0,
        first_install_at: h.clock.nowMs(),
        burn_in_started_at: 0,
        pending_intent: null,
        last_custody_ref: 'SPC-A:1',
        assets_object_id: null,
        version: 1,
        updated_at: h.clock.nowMs(),
        demo_batch_id: null,
      },
      {
        serial: 'NEW-PERF',
        gpu_uuid: null,
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-1',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: `resv:SPC-A:${wPerf}`,
        state: 'RESERVED',
        lineage_id: mkId(),
        generation: 0,
        ntf_count: 0,
        card_suspect: 0,
        first_install_at: 0,
        burn_in_started_at: 0,
        pending_intent: null,
        last_custody_ref: 'SPC-A:1',
        assets_object_id: null,
        version: 1,
        updated_at: h.clock.nowMs(),
        demo_batch_id: null,
      },
    ]);
    await seedW(wPerf, 'ACTIVE', dbC);
    await seedAssign(wPerf, slotPerf, 'NEW-PERF', dbC);

    // Measure full submitScan Class M1 invocation on fresh DbClient (cage SPC-A already initialized!)
    const m1Client = h.createClient();
    const tScan = await m1Client.nowDbMs();
    const moveRes = await executeCustodyMove(m1Client, {
      intentId: mkId(),
      kind: 'SWAP',
      channel: 'PORTAL',
      actorAaid: 'tech-perf',
      waveId: wPerf,
      nowDbMs: tScan,
      items: [
        {
          serial: 'OLD-PERF',
          expectedVersion: 1,
          fromState: 'INSTALLED',
          toState: 'PULLED',
          fromLoc: `slot:${slotPerf}`,
          toLoc: 'bench:SPC-A',
          eventType: 'SWAP_PULL',
        },
        {
          serial: 'NEW-PERF',
          expectedVersion: 1,
          fromState: 'RESERVED',
          toState: 'INSTALLED',
          fromLoc: `resv:SPC-A:${wPerf}`,
          toLoc: `slot:${slotPerf}`,
          eventType: 'SWAP_INSTALL',
        },
      ],
      routingContext: { homeCageOfSlot: () => 'SPC-A' },
      signer,
      onProjections: async (appendRes, commitTs) => {
        await casUpdateSlotState(m1Client, {
          slotPath: slotPerf,
          expectedVersion: 0,
          nextSlotState: 'HEALTHY',
          installedSn: 'NEW-PERF',
          clearClaim: true,
          nowDbMs: commitTs,
        });
        await m1Client.execute(
          "UPDATE swap_assignment SET scan_state = 'VERIFIED', installed_serial_scanned = 'NEW-PERF', verified_at = ?, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = 0",
          [commitTs, wPerf, slotPerf],
        );
        const deltaId = mkId();
        await insertNetboxDeltaWithSupersession(m1Client, {
          delta_id: deltaId,
          cage_id: 'SPC-A',
          custody_seq: appendRes.seq,
          slot_path: slotPerf,
          origin: 'CUSTODY',
          dedupe_key: `C|SPC-A|${appendRes.seq}|${slotPerf}`,
          order_key: `${String(appendRes.seq).padStart(10, '0')}${deltaId}`,
          wave_id: wPerf,
          jira_issue_key: 'OPS-LIVE-2',
          target_kind: 'MODULE',
          netbox_object_id: 1,
          selector_json: '{}',
          precondition_serial: 'OLD-PERF',
          precondition_alt_serial: null,
          new_serial: 'NEW-PERF',
          patch_json: '{}',
          created_at: commitTs,
          demo_batch_id: null,
        });
        await enqueueJobRow(m1Client, {
          jobId: mkId(),
          jobType: 'PUBLISH_PROPERTIES',
          coalesceKey: 'SPC-A',
          paramsJson: '{"cageId":"SPC-A"}',
          createdBy: 'tech-perf',
          nowDbMs: commitTs,
        });
        const tr = await tryTransitionWaveToVerified(m1Client, wPerf, {
          nowDbMs: commitTs,
          knownVersion: 0,
        });
        expect(tr.transitioned).toBe(true);
      },
    });
    expect(moveRes.seq).toBeGreaterThan(0);
    expect(m1Client.getMetrics().statementCount).toBeLessThanOrEqual(computeBudgetMaxStatements('M1'));
  });
});
