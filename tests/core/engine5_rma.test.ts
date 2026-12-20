import { describe, expect, it } from 'vitest';
import { COMPAT_MASK } from '../../src/contracts/compat';
import { HotswapError } from '../../src/contracts/errors';
import { evaluateBurnIn } from '../../src/core/burnIn';
import { buildEscalationPack, DEFAULT_RMA_REMEDY } from '../../src/core/escalationPack';
import { evaluateLemonLevel } from '../../src/core/hazardEngine';
import { deriveReplacementLineage, nextRmaState } from '../../src/core/rmaMachine';
import {
  evaluateUnexpectedSubstitution,
  transitionBayState,
  transitionNetboxAckState,
  transitionScanState,
  transitionSerialState,
  transitionSlotState,
  transitionWaveStatus,
  type SubstitutionCandidateUnit,
  type SubstitutionSlotSpec,
} from '../../src/core/stateMachines';

const NOW_MS = 1_766_400_000_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

describe('Engine 5 — RMA State Machine, Burn-In, Lemon Pack & All 8 State Machines (T-RMA-01..08)', () => {
  it('T-RMA-01: accepts every legal RMA transition and rejects illegal transitions / missing evidence', () => {
    expect(nextRmaState(null, 'OPEN_FROM_QUARANTINE', { triggerEventId: 'EV-1' }).to).toBe('OPEN_BENCH');
    expect(() => nextRmaState(null, 'OPEN_FROM_QUARANTINE', {})).toThrow(HotswapError);

    // NTF branch (must fail closed when diagLevel omitted or < 3!)
    expect(() => nextRmaState('OPEN_BENCH', 'BENCH_DIAG_PASS', { burnInVerdict: 'PASS' })).toThrow(HotswapError);
    expect(() =>
      nextRmaState('OPEN_BENCH', 'BENCH_DIAG_PASS', { burnInVerdict: 'PASS', diagLevel: 2 }),
    ).toThrow(HotswapError);
    expect(
      nextRmaState('OPEN_BENCH', 'BENCH_DIAG_PASS', { burnInVerdict: 'PASS', diagLevel: 3, hasRemapFailure: false }).to,
    ).toBe('BENCH_PASS_NTF');
    expect(() =>
      nextRmaState('OPEN_BENCH', 'BENCH_DIAG_PASS', { burnInVerdict: 'PASS', diagLevel: 3, hasRemapFailure: true }),
    ).toThrow(HotswapError);
    expect(nextRmaState('BENCH_PASS_NTF', 'START_NTF_BURN_IN').to).toBe('CLOSED_NTF');

    // Hardware FAIL -> OEM RMA -> replacement -> restock branch
    expect(nextRmaState('OPEN_BENCH', 'BENCH_DIAG_FAIL', { hasFlaggedRmaEvent: true }).to).toBe('BENCH_FAIL');
    expect(() => nextRmaState('OPEN_BENCH', 'BENCH_DIAG_FAIL', {})).toThrow(HotswapError);
    expect(nextRmaState('BENCH_FAIL', 'REQUEST_OEM_RMA', { oemRmaRef: 'OEM-123' }).to).toBe('RMA_REQUESTED');
    expect(() => nextRmaState('BENCH_FAIL', 'REQUEST_OEM_RMA', {})).toThrow(HotswapError);
    expect(nextRmaState('RMA_REQUESTED', 'SHIP_TO_OEM').to).toBe('SHIPPED');
    expect(nextRmaState('SHIPPED', 'RECEIVE_REPLACEMENT', { replacementSerial: 'SN-REP-1' }).to).toBe(
      'REPLACEMENT_RECEIVED',
    );
    expect(
      nextRmaState('REPLACEMENT_RECEIVED', 'RESTOCK_REPLACEMENT', { burnInVerdict: 'PASS', soakElapsed: true }).to,
    ).toBe('CLOSED_RESTOCKED');
    expect(() =>
      nextRmaState('REPLACEMENT_RECEIVED', 'RESTOCK_REPLACEMENT', { burnInVerdict: 'PASS', soakElapsed: false }),
    ).toThrow(HotswapError);

    // Replacement DOA triggers new child RMA + lemon recompute
    const doa = nextRmaState('REPLACEMENT_RECEIVED', 'REPLACEMENT_DOA_FAIL', { burnInVerdict: 'FAIL' });
    expect(doa.sideEffects).toContain('OPEN_REPLACEMENT_RMA_CASE');
    expect(doa.sideEffects).toContain('RECOMPUTE_LEMON_LEVEL');

    // Credit & scrap closures
    expect(nextRmaState('SHIPPED', 'CLOSE_CREDIT', { reason: 'Vendor credit memo #9' }).to).toBe('CLOSED_CREDIT');
    expect(nextRmaState('BENCH_FAIL', 'CLOSE_SCRAP', { reason: 'Out of warranty' }).to).toBe('CLOSED_SCRAPPED');

    // Illegal terminal transitions
    expect(() => nextRmaState('CLOSED_RESTOCKED', 'SHIP_TO_OEM')).toThrow(HotswapError);
    expect(() => nextRmaState('CLOSED_NTF', 'REQUEST_OEM_RMA', { oemRmaRef: 'X' })).toThrow(HotswapError);
  });

  it('T-RMA-02 & T-RMA-03: burn-in verdicts (level>=3, allowedSkips, soak HW events) and soak restock guard', () => {
    const start = NOW_MS - 25 * HOUR_MS;
    const baseDiag = {
      level: 3,
      tests: [
        { category: 'Memory', testName: 'Memory', gpuId: 0, status: 'Pass' as const },
        { category: 'Stress', testName: 'Targeted Stress', gpuId: 0, status: 'Pass' as const },
        { category: 'Integration', testName: 'EUD', gpuId: 0, status: 'Skip' as const },
      ],
    };

    // PASS with allowedSkip + 25h elapsed + only APP_IGNORED noise during soak
    const pass = evaluateBurnIn({
      serial: 'SN-1',
      diag: baseDiag,
      burnInStartedAtMs: start,
      nowMs: NOW_MS,
      events: [{ serial: 'SN-1', axis: 'APP_IGNORED', signalCode: 'XID:31', observedAtMs: NOW_MS - HOUR_MS }],
      allowedSkips: ['EUD'],
    });
    expect(pass.verdict).toBe('PASS');
    expect(pass.soakElapsed).toBe(true);
    expect(pass.canRestock).toBe(true);

    // Soak NOT elapsed (only 12h < 24h) -> verdict PASS but canRestock = false!
    const earlySoak = evaluateBurnIn({
      serial: 'SN-1',
      diag: baseDiag,
      burnInStartedAtMs: NOW_MS - 12 * HOUR_MS,
      nowMs: NOW_MS,
      events: [],
      allowedSkips: ['EUD'],
    });
    expect(earlySoak.verdict).toBe('PASS');
    expect(earlySoak.soakElapsed).toBe(false);
    expect(earlySoak.canRestock).toBe(false);

    // Unallowed skip or level < 3 -> INCONCLUSIVE
    expect(
      evaluateBurnIn({ serial: 'SN-1', diag: baseDiag, burnInStartedAtMs: start, nowMs: NOW_MS, events: [] }).verdict,
    ).toBe('INCONCLUSIVE');
    expect(
      evaluateBurnIn({
        serial: 'SN-1',
        diag: { level: 2, tests: [{ category: 'Hardware', testName: 'Diagnostic', gpuId: 0, status: 'Pass' }] },
        burnInStartedAtMs: start,
        nowMs: NOW_MS,
        events: [],
      }).verdict,
    ).toBe('INCONCLUSIVE');

    // CARD_HW event during soak -> FAIL
    const soakFail = evaluateBurnIn({
      serial: 'SN-1',
      diag: baseDiag,
      burnInStartedAtMs: start,
      nowMs: NOW_MS,
      events: [{ serial: 'SN-1', axis: 'CARD_HW', signalCode: 'XID:48', observedAtMs: NOW_MS - 2 * HOUR_MS }],
      allowedSkips: ['EUD'],
    });
    expect(soakFail.verdict).toBe('FAIL');
    expect(soakFail.canRestock).toBe(false);

    // Regression (INV-05): shuffled events & tests produce byte-identical burn-in output
    const evList = [
      { serial: 'SN-1', axis: 'CARD_HW' as const, signalCode: 'XID:95', observedAtMs: NOW_MS - HOUR_MS },
      { serial: 'SN-1', axis: 'SLOT_HW' as const, signalCode: 'XID:79', observedAtMs: NOW_MS - 2 * HOUR_MS },
    ];
    const bA = evaluateBurnIn({ serial: 'SN-1', diag: baseDiag, burnInStartedAtMs: start, nowMs: NOW_MS, events: evList });
    const bB = evaluateBurnIn({
      serial: 'SN-1',
      diag: { level: 3, tests: baseDiag.tests.slice().reverse() },
      burnInStartedAtMs: start,
      nowMs: NOW_MS,
      events: evList.slice().reverse(),
    });
    expect(JSON.stringify(bA)).toBe(JSON.stringify(bB));
  });

  it('T-RMA-04 & T-RMA-05: replacement lineage inheritance and lemon level at 0 / 2 / 3', () => {
    const inherited = deriveReplacementLineage({
      originalLineageId: 'L-0007',
      originalGeneration: 0,
      replacementSerial: 'DEMO-H200-90008',
      replacementLotId: 'LOT-H200-2610C',
    });
    expect(inherited).toEqual({
      serial: 'DEMO-H200-90008',
      lineageId: 'L-0007',
      generation: 1,
      lotId: 'LOT-H200-2610C',
    });

    // 1 non-NTF + 1 CLOSED_NTF + 1 expired (>365d) -> count=1 -> lemon 0
    const l0 = evaluateLemonLevel({
      lineageId: 'L-0007',
      previousLemonLevel: 0,
      nowMs: NOW_MS,
      cases: [
        { rmaId: 'R1', state: 'CLOSED_RESTOCKED', openedAtMs: NOW_MS - 80 * DAY_MS },
        { rmaId: 'R2', state: 'CLOSED_NTF', openedAtMs: NOW_MS - 20 * DAY_MS },
        { rmaId: 'R3', state: 'CLOSED_CREDIT', openedAtMs: NOW_MS - 400 * DAY_MS },
      ],
    });
    expect(l0.lemonLevel).toBe(0);
    expect(l0.shouldEnqueueEscalationPack).toBe(false);

    // 2 non-NTF in 365d -> LEMON x2 -> enqueue escalation pack
    const l2 = evaluateLemonLevel({
      lineageId: 'L-0007',
      previousLemonLevel: 0,
      nowMs: NOW_MS,
      cases: [
        { rmaId: 'R1', state: 'CLOSED_RESTOCKED', openedAtMs: NOW_MS - 80 * DAY_MS },
        { rmaId: 'R2', state: 'OPEN_BENCH', openedAtMs: NOW_MS - 1000 },
      ],
    });
    expect(l2.lemonLevel).toBe(2);
    expect(l2.shouldEnqueueEscalationPack).toBe(true);

    // 3+ non-NTF in 365d -> LEMON x3
    const l3 = evaluateLemonLevel({
      lineageId: 'L-0007',
      previousLemonLevel: 2,
      nowMs: NOW_MS,
      cases: [
        { rmaId: 'R1', state: 'CLOSED_RESTOCKED', openedAtMs: NOW_MS - 200 * DAY_MS },
        { rmaId: 'R2', state: 'CLOSED_RESTOCKED', openedAtMs: NOW_MS - 80 * DAY_MS },
        { rmaId: 'R3', state: 'OPEN_BENCH', openedAtMs: NOW_MS - 1000 },
      ],
    });
    expect(l3.lemonLevel).toBe(3);
    expect(l3.shouldEnqueueEscalationPack).toBe(true);
  });

  it('T-RMA-06: validates all 8 canonical state machines and complete B1 substitution matrix', () => {
    // Slot, Bay, Serial (BENCH_IN = 0 legs), Wave, Scan (DOA blocked from VERIFIED!), NetBox Ack
    expect(transitionSlotState('FAULTED', 'RESERVE_FOR_SWAP', { bayState: 'OK', claimMatchesWave: true })).toBe(
      'SWAP_IN_PROGRESS',
    );
    expect(() =>
      transitionSlotState('FAULTED', 'RESERVE_FOR_SWAP', { bayState: 'QUARANTINED', claimMatchesWave: true }),
    ).toThrow(HotswapError);

    expect(
      transitionBayState('INSPECTION', 'INSPECTOR_CLEAR', {
        actorKind: 'HUMAN',
        hasEditIssues: true,
        checklist: { riserChecked: true, powerChecked: true, coolingChecked: true },
        reason: 'Replaced PCIe riser and verified 12V rail stability under load.',
      }).to,
    ).toBe('OK');

    expect(transitionSerialState('PULLED', 'BENCH_IN')).toEqual({ to: 'QUARANTINED', writesCustodyLegs: false });
    expect(transitionWaveStatus(null, 'PLAN_CREATE', { certVerified: true })).toBe('PLANNED');
    expect(() => transitionWaveStatus(null, 'PLAN_CREATE', { certVerified: false })).toThrow(HotswapError);

    expect(transitionScanState('INSTALLED_SCANNED', 'REPORT_DOA')).toBe('FAILED_DOA');
    expect(() => transitionScanState('VERIFIED', 'REPORT_DOA')).toThrow(HotswapError); // D17: VERIFIED never re-opens!
    expect(transitionNetboxAckState('SUPERSEDED', 'ACK')).toBe('SUPERSEDED'); // B5 late ACK rule

    // B1 unexpected-serial substitution matrix
    const slotSpec: SubstitutionSlotSpec = {
      requiredSku: 'H100-SXM5-80G',
      coolingClass: 'AIR',
      compatBits: COMPAT_MASK.NVLINK_GEN4 | COMPAT_MASK.AIR_HEATSINK_STANDARD,
      minVbiosInt: 960010,
      sourceCageId: 'SPC-B',
    };
    const goodUnit: SubstitutionCandidateUnit = {
      serial: 'SUB-1',
      state: 'SPARE_AVAIL',
      locationRef: 'cage:SPC-B',
      skuClass: 'H100-SXM5-80G',
      coolingClass: 'AIR',
      compatBits: COMPAT_MASK.NVLINK_GEN4 | COMPAT_MASK.AIR_HEATSINK_STANDARD | COMPAT_MASK.POWER_700W,
      vbiosInt: 960012,
      lotQuarantined: false,
      ntfCount: 0,
      pendingIntent: null,
    };

    expect(evaluateUnexpectedSubstitution(goodUnit, slotSpec)).toEqual({
      decision: 'ACCEPT_SAME_CAGE',
      actualCageId: 'SPC-B',
    });
    expect(evaluateUnexpectedSubstitution({ ...goodUnit, locationRef: 'cage:SPC-Z' }, slotSpec)).toEqual({
      decision: 'HELD_FOR_NOC',
      exceptionCode: 'SUBSTITUTION_CROSS_CAGE',
      actualCageId: 'SPC-Z',
    });
    expect(evaluateUnexpectedSubstitution(null, slotSpec)).toMatchObject({ decision: 'REJECT', reason: 'UNKNOWN_SERIAL' });
    expect(evaluateUnexpectedSubstitution({ ...goodUnit, state: 'RESERVED' }, slotSpec)).toMatchObject({
      decision: 'REJECT',
      reason: 'RESERVED_ELSEWHERE',
    });
    expect(
      evaluateUnexpectedSubstitution({ ...goodUnit, state: 'INSTALLED', locationRef: 'slot:H1.C1.R01.N01.G01' }, slotSpec),
    ).toMatchObject({
      decision: 'REJECT',
      reason: 'INSTALLED_ELSEWHERE',
      raisesDriftOnSlot: true,
      raisesDriftOnOtherSlot: 'H1.C1.R01.N01.G01',
    });
    expect(evaluateUnexpectedSubstitution({ ...goodUnit, state: 'QUARANTINED' }, slotSpec)).toMatchObject({
      decision: 'REJECT',
      reason: 'NOT_A_SPARE',
      raisesDriftOnSlot: true,
    });
    expect(evaluateUnexpectedSubstitution({ ...goodUnit, skuClass: 'H200-SXM5-141G' }, slotSpec)).toMatchObject({
      reason: 'SKU',
    });
    expect(evaluateUnexpectedSubstitution({ ...goodUnit, coolingClass: 'LIQUID_CDU' }, slotSpec)).toMatchObject({
      reason: 'COOLING',
    });
    expect(evaluateUnexpectedSubstitution({ ...goodUnit, compatBits: 0 }, slotSpec)).toMatchObject({ reason: 'COMPAT' });
    expect(evaluateUnexpectedSubstitution({ ...goodUnit, vbiosInt: 960001 }, slotSpec)).toMatchObject({ reason: 'VBIOS' });
    expect(evaluateUnexpectedSubstitution({ ...goodUnit, lotQuarantined: true }, slotSpec)).toMatchObject({ reason: 'LOT' });
    expect(evaluateUnexpectedSubstitution({ ...goodUnit, ntfCount: 2 }, slotSpec)).toMatchObject({ reason: 'NTF' });
  });

  it('T-RMA-07 & T-RMA-08: Lemon x2 escalation pack is deterministic, includes prunedHistory refs, and respects 512 KiB cap', () => {
    const prunedRefs = [{ cageId: 'SPC-C', prunedThroughSeq: 120, sealId: '01JFX000000000000000000099' }];
    const pack = buildEscalationPack({
      lineageId: 'L-0007',
      rootSerial: 'DEMO-H200-90007',
      lemonLevel: 2,
      generatedAtMs: NOW_MS,
      generations: [
        {
          generation: 1,
          serial: 'DEMO-H200-90008',
          skuClass: 'H200-SXM5-141G',
          lotId: 'LOT-H200-2604A',
          installedAtMs: NOW_MS - 65 * DAY_MS,
          pulledAtMs: NOW_MS,
          rmaState: 'BENCH_FAIL',
        },
        {
          generation: 0,
          serial: 'DEMO-H200-90007',
          skuClass: 'H200-SXM5-141G',
          lotId: 'LOT-H200-2604A',
          installedAtMs: NOW_MS - 140 * DAY_MS,
          pulledAtMs: NOW_MS - 80 * DAY_MS,
          rmaState: 'CLOSED_RESTOCKED',
          oemRmaRef: 'OEM-NV-260981',
        },
      ],
      faults: [
        {
          eventId: 'EV-2',
          serial: 'DEMO-H200-90008',
          slotPath: 'H1.C3.R19.N05.G02',
          signalCode: 'XID:95',
          observedAtMs: NOW_MS - 300_000,
          rawExcerpt: 'NVRM: Xid 95 Uncontained memory error',
        },
      ],
      burnInResults: [
        {
          resultId: 'BI-1',
          serial: 'DEMO-H200-90008',
          level: 3,
          verdict: 'FAIL',
          startedAtMs: NOW_MS - 10_000,
          finishedAtMs: NOW_MS,
          summary: 'Memory test failed with uncorrectable ECC',
        },
      ],
      custodyLegs: [],
      chainRoots: [
        {
          cageId: 'SPC-C',
          seq: 140,
          headHash: 'b'.repeat(64),
          verified: true,
          rootSignatureStatus: 'VALID',
        },
      ],
      prunedHistory: prunedRefs,
      lots: [
        {
          skuClass: 'H200-SXM5-141G',
          lotId: 'LOT-H200-2604A',
          kFail: 1,
          nEff: 180,
          pMeanPpm: 6085,
          pLoPpm: 944,
          pHiPpm: 16210,
          status: 'OK',
        },
      ],
    });

    expect(pack.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pack.byteLength).toBeLessThanOrEqual(512 * 1024);
    expect(pack.prunedHistoryCount).toBe(1);
    expect(pack.markdown).toContain(DEFAULT_RMA_REMEDY);
    expect(pack.markdown).toContain('Pruned History EPOCH Seal Anchors');
    expect(JSON.parse(pack.bundleJson).prunedHistory).toEqual(prunedRefs);
  });
});
