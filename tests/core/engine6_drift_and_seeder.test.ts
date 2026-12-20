import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { NetboxDeltaV1Schema } from '../../src/contracts/netbox';
import {
  buildUnrecordedSwapProposal,
  classifyDriftVerdict,
  reconcileDriftPaged,
  reconcileDriftStream,
  type LedgerDriftRow,
  type SnapshotDriftRow,
} from '../../src/core/driftReconciler';
import { evaluateBadBay } from '../../src/core/hazardEngine';
import { solveWavePlan } from '../../src/core/mcfSolver';
import {
  applyDeltaAck,
  applyDeltaInsertAndSupersession,
  compileNetboxPatch,
  makeNetboxDedupeKey,
  makeNetboxOrderKey,
  type TrackedNetboxDelta,
} from '../../src/core/netboxPatch';
import { createXoshiro128StarStar, DEFAULT_DEMO_SEED } from '../../src/core/prng';
import {
  buildLedgerDriftRowsFromSeedWorld,
  buildSolverInputFromSeedWorld,
  generateSeedWorld,
  HERO_BAD_BAY_SLOT,
  HERO_BAD_LOT_ID,
} from '../../src/core/seederModel';
import { generateUlid } from '../../src/core/ulid';

describe('Engine 6 — 3-Way Drift Reconciler & NetBox Patch Compiler (T-DRIFT-01..10)', () => {
  it('T-DRIFT-01: verifies all 8 drift verdicts including empty-slot (null === null) equality', () => {
    expect(classifyDriftVerdict({ ledgerSn: 'A', netboxSn: 'B', telemetrySn: 'C', tCovered: true, slotState: 'SWAP_IN_PROGRESS' })).toBe('IN_FLIGHT');
    expect(classifyDriftVerdict({ ledgerSn: 'A', netboxSn: 'A', telemetrySn: 'A', tCovered: true, slotState: 'HEALTHY' })).toBe('CONVERGED');
    expect(classifyDriftVerdict({ ledgerSn: null, netboxSn: null, telemetrySn: null, tCovered: true, slotState: 'EMPTY' })).toBe('CONVERGED');
    expect(classifyDriftVerdict({ ledgerSn: 'A', netboxSn: 'OLD', telemetrySn: 'A', tCovered: true, slotState: 'HEALTHY' })).toBe('NETBOX_STALE');
    expect(classifyDriftVerdict({ ledgerSn: 'OLD', netboxSn: 'NEW', telemetrySn: 'NEW', tCovered: true, slotState: 'HEALTHY' })).toBe('UNRECORDED_SWAP');
    expect(classifyDriftVerdict({ ledgerSn: 'A', netboxSn: 'A', telemetrySn: 'ROGUE', tCovered: true, slotState: 'HEALTHY' })).toBe('WALKDOWN_REQ');
    expect(classifyDriftVerdict({ ledgerSn: 'A', netboxSn: 'B', telemetrySn: 'C', tCovered: true, slotState: 'HEALTHY' })).toBe('CONFLICT_3WAY');
    expect(classifyDriftVerdict({ ledgerSn: 'A', netboxSn: 'A', telemetrySn: null, tCovered: false, slotState: 'HEALTHY' })).toBe('CONVERGED_UNOBSERVED');
    expect(classifyDriftVerdict({ ledgerSn: 'A', netboxSn: 'B', telemetrySn: null, tCovered: false, slotState: 'HEALTHY' })).toBe('UNVERIFIED_DIVERGENCE');
  });

  it('T-DRIFT-02: O(n) streaming merge handles 3 x 16,384 Profile-L rows quickly with constant working state', () => {
    const N = 16_384;
    const ledger: LedgerDriftRow[] = [];
    const netbox: SnapshotDriftRow[] = [];
    const telemetry: SnapshotDriftRow[] = [];
    const covered = new Set<string>();

    for (let i = 0; i < N; i++) {
      const h = `H${Math.floor(i / 2048) + 1}`;
      const rem = i % 2048;
      const c = `C${Math.floor(rem / 512) + 1}`;
      const r = `R${String(Math.floor(rem / 64) + 1).padStart(2, '0')}`;
      const n = `N${String(Math.floor((rem % 64) / 8) + 1).padStart(2, '0')}`;
      const g = `G${String((rem % 8) + 1).padStart(2, '0')}`;
      const sp = `${h}.${c}.${r}.${n}.${g}`;
      const sn = `SN-${String(i).padStart(5, '0')}`;
      ledger.push({ slotPath: sp, installedSn: sn, slotState: 'HEALTHY' });
      netbox.push({ slotPath: sp, serial: i % 1000 === 0 ? 'STALE' : sn });
      telemetry.push({ slotPath: sp, serial: sn });
      covered.add(`${h}.${c}.${r}.${n}`);
    }

    const t0 = performance.now();
    let total = 0;
    let stale = 0;
    for (const f of reconcileDriftStream({ ledger, netbox, telemetry, telemetryCoveredHosts: covered })) {
      total++;
      if (f.verdict === 'NETBOX_STALE') stale++;
    }
    const elapsedMs = performance.now() - t0;

    expect(total).toBe(N);
    expect(stale).toBe(Math.ceil(N / 1000));
    expect(elapsedMs).toBeLessThan(250);
  });

  it('T-DRIFT-03: keyset pagination across arbitrary page sizes equals single-pass streaming identically', () => {
    const ledger: LedgerDriftRow[] = Array.from({ length: 53 }, (_, i) => ({
      slotPath: `H1.C1.R01.N01.G${String(i + 1).padStart(2, '0')}`,
      installedSn: `SN-${i}`,
      slotState: i === 10 ? 'SWAP_IN_PROGRESS' : 'HEALTHY',
    }));
    const netbox: SnapshotDriftRow[] = ledger.map((r, i) => ({
      slotPath: r.slotPath,
      serial: i % 7 === 0 ? `OLD-${i}` : r.installedSn,
    }));
    const telemetry: SnapshotDriftRow[] = ledger
      .filter((_, i) => i % 5 !== 0)
      .map((r) => ({ slotPath: r.slotPath, serial: r.installedSn }));
    const covered = new Set(['H1.C1.R01.N01']);

    const singlePass = Array.from(
      reconcileDriftStream({ ledger, netbox, telemetry, telemetryCoveredHosts: covered }),
    );

    const provider = {
      nextLedgerPage: (after: string | null, lim: number) =>
        ledger.filter((r) => after === null || r.slotPath > after).slice(0, lim),
      nextNetboxPage: (after: string | null, lim: number) =>
        netbox.filter((r) => after === null || r.slotPath > after).slice(0, lim),
      nextTelemetryPage: (after: string | null, lim: number) =>
        telemetry.filter((r) => after === null || r.slotPath > after).slice(0, lim),
    };

    for (const pageSize of [1, 7, 13, 2000]) {
      const paged = reconcileDriftPaged({ provider, pageSize, telemetryCoveredHosts: covered });
      expect(paged.findings).toEqual(singlePass);
    }
  });

  it('T-DRIFT-04 & T-DRIFT-05: compiles schema-valid NetBox PATCHes (MODULE/INVENTORY_ITEM/empty) and human-gated RECONCILE proposal', () => {
    const deltaId = '01JFX000000000000000000100';
    const compiled = compileNetboxPatch({
      deltaId,
      cageId: 'SPC-B',
      custodySeq: 412,
      slotPath: 'H1.C2.R12.N03.G04',
      origin: 'DRIFT',
      driftRunId: '01JFX000000000000000000050',
      targetKind: 'MODULE',
      netboxObjectId: 8812,
      selector: { device: 'h1-r12-n03', module_bay: 'GPU4' },
      preconditionSerial: 'DEMO-H100-00412',
      preconditionAltSerial: null,
      newSerial: 'DEMO-H100-09931',
      hotswapRef: 'OPS-1234',
    });

    expect(NetboxDeltaV1Schema.safeParse(compiled.patch).success).toBe(true);
    expect(compiled.patch.request.path).toBe('/api/dcim/modules/8812/');
    expect(compiled.dedupeKey).toBe('D|01JFX000000000000000000050|H1.C2.R12.N03.G04');
    expect(compiled.orderKey).toBe(`0000000412${deltaId}`);

    // INVENTORY_ITEM with null ext_id (selector resolution) and empty serial -> ""
    const emptyInv = compileNetboxPatch({
      deltaId,
      cageId: 'SPC-B',
      custodySeq: 413,
      slotPath: 'H1.C2.R12.N03.G04',
      origin: 'CUSTODY',
      targetKind: 'INVENTORY_ITEM',
      netboxObjectId: null,
      selector: { device: 'h1-r12-n03', inventory_item: 'GPU4' },
      preconditionSerial: 'DEMO-H100-09931',
      newSerial: null,
      hotswapRef: 'OPS-1234',
    });
    expect(emptyInv.patch.request.path).toBe('/api/dcim/inventory-items/{id}/');
    expect(emptyInv.patch.request.body.serial).toBe('');
    expect(emptyInv.dedupeKey).toBe('C|SPC-B|413|H1.C2.R12.N03.G04');

    // UNRECORDED_SWAP -> human-approved RECONCILE proposal (never automatic)
    const proposal = buildUnrecordedSwapProposal({
      finding: {
        slotPath: 'H1.C2.R12.N03.G04',
        ledgerSn: 'OLD-1',
        netboxSn: 'NEW-2',
        telemetrySn: 'NEW-2',
        tCovered: true,
        slotState: 'HEALTHY',
        verdict: 'UNRECORDED_SWAP',
        netboxExtId: 8812,
        netboxExtSelector: null,
      },
      homeCageId: 'SPC-B',
      observedSerialCurrentLoc: null,
    });
    expect(proposal).not.toBeNull();
    expect(proposal!.requiresHumanApproval).toBe(true);
    expect(proposal!.requiredPermission).toBe('EDIT_ISSUES');
    expect(proposal!.moves).toEqual([
      { serial: 'OLD-1', fromLoc: 'slot:H1.C2.R12.N03.G04', toLoc: 'unknown:SPC-B' },
      { serial: 'NEW-2', fromLoc: 'external:genesis', toLoc: 'slot:H1.C2.R12.N03.G04' },
    ]);
  });

  it('T-DRIFT-09 & T-DRIFT-10: dedupe keys avoid collisions and 1,000 concurrent order permutations converge to 1 live delta + precondition_alt_serial', () => {
    const slotPath = 'H1.C2.R12.N03.G04';
    // T-DRIFT-09: two drift runs at same custody_seq have distinct dedupe_keys; custody replay shares identical dedupe_key
    const kDrift1 = makeNetboxDedupeKey({ origin: 'DRIFT', cageId: 'SPC-B', custodySeq: 10, slotPath, driftRunId: 'RUN-1' });
    const kDrift2 = makeNetboxDedupeKey({ origin: 'DRIFT', cageId: 'SPC-B', custodySeq: 10, slotPath, driftRunId: 'RUN-2' });
    expect(kDrift1).not.toBe(kDrift2);
    const kCust1 = makeNetboxDedupeKey({ origin: 'CUSTODY', cageId: 'SPC-B', custodySeq: 10, slotPath });
    const kCust2 = makeNetboxDedupeKey({ origin: 'CUSTODY', cageId: 'SPC-B', custodySeq: 10, slotPath });
    expect(kCust1).toBe(kCust2);

    // T-DRIFT-10: 1,000 concurrent permutations converge to single highest-order_key live delta
    const prng = createXoshiro128StarStar(1010);
    const mkDelta = (seq: number, newSn: string, ackState: 'PENDING' | 'PUBLISHED'): TrackedNetboxDelta => {
      const id = generateUlid({ nowMs: () => 1_766_400_000_000 + seq * 1000 }, prng);
      const c = compileNetboxPatch({
        deltaId: id,
        cageId: 'SPC-B',
        custodySeq: seq,
        slotPath,
        origin: 'CUSTODY',
        targetKind: 'MODULE',
        netboxObjectId: 8812,
        selector: { device: 'h1-r12-n03', module_bay: 'GPU4' },
        preconditionSerial: `PREV-${seq}`,
        newSerial: newSn,
        hotswapRef: 'OPS-1',
      });
      return {
        deltaId: id,
        slotPath,
        dedupeKey: c.dedupeKey,
        orderKey: makeNetboxOrderKey(seq, id),
        ackState,
        newSerial: newSn,
        patch: c.patch,
        ackedAt: 0,
      };
    };

    const baseSet = [
      mkDelta(10, 'SN-10', 'PUBLISHED'),
      mkDelta(11, 'SN-11', 'PENDING'),
      mkDelta(12, 'SN-12', 'PUBLISHED'),
      mkDelta(15, 'SN-15', 'PENDING'),
      mkDelta(20, 'SN-20', 'PENDING'),
    ];
    const maxOrderKey = baseSet.reduce((best, d) => (d.orderKey > best ? d.orderKey : best), '');

    for (let trial = 0; trial < 1000; trial++) {
      const perm = prng.shuffle(baseSet);
      let state: TrackedNetboxDelta[] = [];
      for (const d of perm) {
        state = applyDeltaInsertAndSupersession(state, d).deltas;
      }
      // Replay duplicates -> must be no-ops
      const beforeLen = state.length;
      state = applyDeltaInsertAndSupersession(state, perm[0]!).deltas;
      expect(state.length).toBe(beforeLen);

      const live = state.filter((d) => d.ackState === 'PENDING' || d.ackState === 'PUBLISHED');
      expect(live.length).toBe(1);
      expect(live[0]!.orderKey).toBe(maxOrderKey);
    }

    // Explicitly verify precondition.altSerial carries forward across 3-step PUBLISHED -> PENDING -> PENDING supersession + late ACK keeps SUPERSEDED
    const pubOld = mkDelta(100, 'SN-100', 'PUBLISHED');
    const midPending = mkDelta(101, 'SN-101', 'PENDING');
    const newestPending = mkDelta(102, 'SN-102', 'PENDING');
    const step1 = applyDeltaInsertAndSupersession([], pubOld).deltas;
    const step2 = applyDeltaInsertAndSupersession(step1, midPending).deltas;
    const step3 = applyDeltaInsertAndSupersession(step2, newestPending).deltas;
    const liveMid = step2.find((d) => d.deltaId === midPending.deltaId)!;
    const liveNewest = step3.find((d) => d.deltaId === newestPending.deltaId)!;
    const oldSup = step3.find((d) => d.deltaId === pubOld.deltaId)!;
    expect(oldSup.ackState).toBe('SUPERSEDED');
    expect(liveMid.patch.precondition.altSerial).toBe('SN-100');
    expect(liveNewest.patch.precondition.altSerial).toBe('SN-100');

    const lateAcked = applyDeltaAck(oldSup, 'ACKED', 1_766_400_999_000);
    expect(lateAcked.ackState).toBe('SUPERSEDED');
    expect(lateAcked.ackedAt).toBe(1_766_400_999_000);
  });
});

describe('Deterministic Seeder Model — Profile S & L (T-DEMO-01, T-DEMO-04)', () => {
  it('T-DEMO-01: same seed produces identical world digest; exact Profile S (2,048) & L (16,384) counts and drift fixtures', () => {
    const s1 = generateSeedWorld({ seed: DEFAULT_DEMO_SEED, profile: 'S' });
    const s2 = generateSeedWorld({ seed: DEFAULT_DEMO_SEED, profile: 'S' });
    const sDiff = generateSeedWorld({ seed: 20261223, profile: 'S' });

    expect(s1.worldDigest).toBe(s2.worldDigest);
    expect(s1.worldDigest).not.toBe(sDiff.worldDigest);

    // Exact Profile S topology & spare counts (`02` §3.6)
    expect(s1.slots.length).toBe(2_048);
    expect(s1.cages.map((c) => [c.cageId, c.techCapSwaps])).toEqual([
      ['SPC-A', 2],
      ['SPC-B', 2],
      ['SPC-C', 1],
      ['SPC-D', 2],
      ['SPC-Z', 4],
    ]);
    const availSpares = s1.serialUnits.filter((u) => u.state === 'SPARE_AVAIL');
    expect(availSpares.length).toBe(140);
    // All seeded lots are derived dynamically from actual serialUnits (no hardcoded counts!)
    const distinctSeededLots = new Set(s1.serialUnits.map((u) => `${u.skuClass}|${u.lotId}`));
    expect(s1.lotHealths.length).toBe(distinctSeededLots.size);
    const badLot = s1.lotHealths.find((l) => l.lotId === HERO_BAD_LOT_ID)!;
    expect(badLot.nEff).toBe(64);
    expect(badLot.kFail).toBe(14);
    expect(badLot.status).toBe('QUARANTINED');
    // Every seeded serial obeys 5-digit suffix (`DEMO-<sku-short>-<5 digits>`)
    expect(s1.serialUnits.every((u) => /^DEMO-[A-Z0-9]+-\d{5}$/.test(u.serial))).toBe(true);

    // Drift snapshot exact counts: 6 NETBOX_STALE, 2 UNRECORDED_SWAP, 1 WALKDOWN_REQ, 1 CONFLICT_3WAY, 512 CONVERGED_UNOBSERVED (C4)
    const ledgerRows = buildLedgerDriftRowsFromSeedWorld(s1);
    const verdictCounts = new Map<string, number>();
    for (const f of reconcileDriftStream({
      ledger: ledgerRows,
      netbox: s1.netboxSnapshot,
      telemetry: s1.telemetrySnapshot,
      telemetryCoveredHosts: new Set(s1.telemetryCoveredNodes),
    })) {
      verdictCounts.set(f.verdict, (verdictCounts.get(f.verdict) ?? 0) + 1);
    }
    expect(verdictCounts.get('NETBOX_STALE')).toBe(6);
    expect(verdictCounts.get('UNRECORDED_SWAP')).toBe(2);
    expect(verdictCounts.get('WALKDOWN_REQ')).toBe(1);
    expect(verdictCounts.get('CONFLICT_3WAY')).toBe(1);
    expect(verdictCounts.get('CONVERGED_UNOBSERVED')).toBe(512);

    // Profile L: 8 halls × 2,048 = 16,384 GPUs
    const large = generateSeedWorld({ seed: DEFAULT_DEMO_SEED, profile: 'L' });
    expect(large.slots.length).toBe(16_384);
    expect(large.cages.length).toBe(40); // 8 halls × 5 cages
  });

  it('T-DEMO-04: Profile S seed 20261222 hero cascade achieves optimal <= 0.90 x greedy with verified cert, and hero bad-bay log drop quarantines bay', () => {
    const world = generateSeedWorld({ seed: DEFAULT_DEMO_SEED, profile: 'S' });
    const solverInput = buildSolverInputFromSeedWorld(world, 'HARD_STALL');
    expect(solverInput.faults.length).toBe(9);

    const plan = solveWavePlan(solverInput);
    expect(plan.blockedBays.length).toBe(1);
    expect(plan.assignments.length).toBe(8);
    expect(plan.verification.verified).toBe(true);
    expect(plan.verification.maxViolation).toBe(0);

    // Mandatory SSOT assertion: optimal objective <= 0.90 * greedy objective!
    expect(plan.optimalObj60).toBeLessThanOrEqual(Math.floor(plan.greedy.greedyObj60 * 0.9));

    // Hero bad bay H1.C2.R12.N03.G04 starts OK; dropping XID:79 on current occupant hits D=2 -> QUARANTINED!
    const heroBaySlot = world.slots.find((s) => s.slotPath === HERO_BAD_BAY_SLOT)!;
    expect(heroBaySlot.bayState).toBe('OK');
    const histEvents = world.faultEvents.filter((f) => f.slotPath === HERO_BAD_BAY_SLOT);
    const bb = evaluateBadBay({
      slotPath: HERO_BAD_BAY_SLOT,
      cooling: heroBaySlot.coolingClass,
      currentBayState: heroBaySlot.bayState,
      bayClearedAtMs: heroBaySlot.bayClearedAt,
      nowMs: world.nowMs,
      events: [
        ...histEvents.map((e) => ({
          serial: e.serial,
          axis: e.axis,
          signalCode: e.signalCode,
          observedAtMs: e.observedAtMs,
        })),
        {
          serial: heroBaySlot.installedSn,
          axis: 'SLOT_HW',
          signalCode: 'XID:79',
          observedAtMs: world.nowMs,
        },
      ],
    });
    expect(bb.verdict).toBe('BAD_BAY');
    expect(bb.nextBayState).toBe('QUARANTINED');
    expect(bb.headline).toContain('GPU 4 in R12/N03');
    expect(bb.headline).toContain("It's the slot, not the card.");
  });
});
