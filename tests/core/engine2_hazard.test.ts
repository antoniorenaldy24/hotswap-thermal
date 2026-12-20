import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { betaQuantile, probToPpm } from '../../src/core/betaQuantile';
import {
  computeLotPosterior,
  countLotObservations,
  evaluateBadBay,
  formatOrdinal,
} from '../../src/core/hazardEngine';
import { transitionBayState, transitionLotStatus } from '../../src/core/stateMachines';

const NOW_MS = 1_766_400_000_000;
const DAY_MS = 86_400_000;

interface BetaGoldenFixture {
  count: number;
  cases: Array<{ a: number; b: number; q: number; expected: number }>;
}

describe('Engine 2 — Bad-Bay Rule (T-BAY-01..08)', () => {
  it('T-BAY-01: 2 distinct serials with XID 79 in 30d -> QUARANTINED with exact SSOT headline', () => {
    const resAir = evaluateBadBay({
      slotPath: 'H1.C2.R12.N03.G04',
      cooling: 'AIR',
      currentBayState: 'OK',
      bayClearedAtMs: 0,
      nowMs: NOW_MS,
      events: [
        { serial: 'DEMO-H100-00001', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: NOW_MS - 19 * DAY_MS },
        { serial: 'DEMO-H100-00002', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: NOW_MS },
      ],
    });
    expect(resAir.verdict).toBe('BAD_BAY');
    expect(resAir.nextBayState).toBe('QUARANTINED');
    expect(resAir.shouldQuarantineBay).toBe(true);
    expect(resAir.headline).toBe(
      "GPU 4 in R12/N03 is down: the 2nd different card in 19 days to hit a slot-class fault (XID 79) in this bay.\n" +
        "It's the slot, not the card. Inspect the PCIe riser, power rail and airflow / fan wall before installing another spare.",
    );

    const resLiquid = evaluateBadBay({
      slotPath: 'H1.C4.R25.N01.G02',
      cooling: 'LIQUID_CDU',
      currentBayState: 'OK',
      bayClearedAtMs: 0,
      nowMs: NOW_MS,
      events: [
        { serial: 'DEMO-B200-00001', axis: 'SLOT_HW', signalCode: 'CDU:LEAK', observedAtMs: NOW_MS - 1000 },
        { serial: 'DEMO-B200-00002', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: NOW_MS },
      ],
    });
    expect(resLiquid.headline).toContain('CDU manifold / cold plate');
    expect(resLiquid.headline).toContain('1 days'); // minimum spanDays = 1
    expect(resLiquid.headline).toContain('(CDU:LEAK, XID 79)');
  });

  it('T-BAY-02: same serial twice (D=1, |E|>=2) -> CARD_SUSPECT, not Bad-Bay', () => {
    const res = evaluateBadBay({
      slotPath: 'H1.C2.R12.N03.G04',
      cooling: 'AIR',
      currentBayState: 'OK',
      bayClearedAtMs: 0,
      nowMs: NOW_MS,
      events: [
        { serial: 'DEMO-H100-00001', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: NOW_MS - 2 * DAY_MS },
        { serial: 'DEMO-H100-00001', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: NOW_MS },
      ],
    });
    expect(res.verdict).toBe('CARD_SUSPECT');
    expect(res.suspectSerial).toBe('DEMO-H100-00001');
    expect(res.nextBayState).toBe('OK');
    expect(res.shouldQuarantineBay).toBe(false);
  });

  it('T-BAY-03: ignores events before or at bay_cleared_at and events older than 30d', () => {
    const clearedAt = NOW_MS - 5 * DAY_MS;
    const res = evaluateBadBay({
      slotPath: 'H1.C2.R12.N03.G04',
      cooling: 'AIR',
      currentBayState: 'OK',
      bayClearedAtMs: clearedAt,
      nowMs: NOW_MS,
      events: [
        { serial: 'SN-A', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: clearedAt - 1000 },
        { serial: 'SN-B', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: clearedAt },
        { serial: 'SN-C', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: NOW_MS - 1000 },
      ],
    });
    expect(res.distinctSerials).toEqual(['SN-C']);
    expect(res.verdict).toBe('NONE');
    expect(res.nextBayState).toBe('OK');
  });

  it('T-BAY-04: excludes unattributed events from D and reports UI notice', () => {
    const res = evaluateBadBay({
      slotPath: 'H1.C2.R12.N03.G04',
      cooling: 'AIR',
      currentBayState: 'OK',
      bayClearedAtMs: 0,
      nowMs: NOW_MS,
      events: [
        { serial: 'SN-A', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: NOW_MS - DAY_MS },
        { serial: null, axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: NOW_MS - 10_000 },
        { serial: null, axis: 'SLOT_HW', signalCode: 'DCGM:THERMAL_VIOLATION', observedAtMs: NOW_MS },
      ],
    });
    expect(res.distinctSerials).toEqual(['SN-A']);
    expect(res.unattributedEventCount).toBe(2);
    expect(res.unattributedNotice).toBe('2 unattributed slot-class events in window');
    expect(res.verdict).toBe('NONE');
  });

  it('T-BAY-05: formats ordinals accurately for 2nd, 3rd, 4th, 11th, 12th, 13th, 21st..23rd', () => {
    expect(formatOrdinal(1)).toBe('1st');
    expect(formatOrdinal(2)).toBe('2nd');
    expect(formatOrdinal(3)).toBe('3rd');
    expect(formatOrdinal(4)).toBe('4th');
    expect(formatOrdinal(11)).toBe('11th');
    expect(formatOrdinal(12)).toBe('12th');
    expect(formatOrdinal(13)).toBe('13th');
    expect(formatOrdinal(21)).toBe('21st');
    expect(formatOrdinal(22)).toBe('22nd');
    expect(formatOrdinal(23)).toBe('23rd');
  });

  it('T-BAY-06..08: safety asymmetry (automation never sets -> OK), axis filtering, and INV-15 explain', () => {
    // Automation never loosens QUARANTINED or INSPECTION back to OK
    const staysQuar = evaluateBadBay({
      slotPath: 'H1.C2.R12.N03.G04',
      cooling: 'AIR',
      currentBayState: 'QUARANTINED',
      bayClearedAtMs: 0,
      nowMs: NOW_MS,
      events: [],
    });
    expect(staysQuar.nextBayState).toBe('QUARANTINED');
    expect(staysQuar.explain.metricId).toBe('bad_bay_rule');
    expect(staysQuar.explain.formula.length).toBeGreaterThan(10);

    expect(() =>
      transitionBayState('QUARANTINED', 'ADMIN_OVERRIDE_CLEAR', {
        actorKind: 'AUTOMATION',
        hasAdminister: true,
        reason: 'automated clear attempt',
      }),
    ).toThrow();
    expect(() =>
      transitionBayState('INSPECTION', 'INSPECTOR_CLEAR', {
        actorKind: 'AUTOMATION',
        hasEditIssues: true,
        checklist: { riserChecked: true, powerChecked: true, coolingChecked: true },
        reason: 'automated clear attempt >= 20 chars',
      }),
    ).toThrow();

    // CARD_HW and APP_IGNORED do NOT trigger Bad-Bay
    const nonSlot = evaluateBadBay({
      slotPath: 'H1.C2.R12.N03.G04',
      cooling: 'AIR',
      currentBayState: 'OK',
      bayClearedAtMs: 0,
      nowMs: NOW_MS,
      events: [
        { serial: 'SN-1', axis: 'CARD_HW', signalCode: 'XID:48', observedAtMs: NOW_MS - DAY_MS },
        { serial: 'SN-2', axis: 'APP_IGNORED', signalCode: 'XID:31', observedAtMs: NOW_MS },
      ],
    });
    expect(nonSlot.verdict).toBe('NONE');
    expect(nonSlot.attributedEventCount).toBe(0);
  });
});

describe('Engine 2 — Beta-Binomial Lot Posterior (T-LOT-01..07)', () => {
  it('T-LOT-01: matches ALL 400 SciPy beta.ppf golden quantiles within < 1e-9 absolute tolerance', () => {
    const fixturePath = path.join(process.cwd(), 'tests', 'core', 'fixtures', 'beta_golden.json');
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as BetaGoldenFixture;
    expect(fixture.count).toBe(400);
    expect(fixture.cases.length).toBe(400);

    let maxErr = 0;
    for (const c of fixture.cases) {
      const actual = betaQuantile(c.q, c.a, c.b);
      const err = Math.abs(actual - c.expected);
      if (err > maxErr) maxErr = err;
      expect(err, `Beta(${c.a}, ${c.b}) q=${c.q}: got ${actual}, expected ${c.expected}`).toBeLessThan(1e-9);
    }
    expect(maxErr).toBeLessThan(1e-9);
  });

  it('T-LOT-02: enforces right-censoring and unit-level deduplication for n_eff and k', () => {
    const counts = countLotObservations(
      [
        // Never installed -> excluded
        { serial: 'U1', firstInstallAtMs: 0, cardHwQuarantineObservedAtMs: null },
        // Installed 10d ago, healthy -> right-censored, excluded from n_eff
        { serial: 'U2', firstInstallAtMs: NOW_MS - 10 * DAY_MS, cardHwQuarantineObservedAtMs: null },
        // Installed 10d ago, failed day 5 (early failure) -> included in n_eff and k!
        { serial: 'U3', firstInstallAtMs: NOW_MS - 10 * DAY_MS, cardHwQuarantineObservedAtMs: NOW_MS - 5 * DAY_MS },
        // Duplicate serial U3 -> deduplicated (unit count, not event count)
        { serial: 'U3', firstInstallAtMs: NOW_MS - 10 * DAY_MS, cardHwQuarantineObservedAtMs: NOW_MS - 4 * DAY_MS },
        // Installed 45d ago, healthy -> mature, included in n_eff (not k)
        { serial: 'U4', firstInstallAtMs: NOW_MS - 45 * DAY_MS, cardHwQuarantineObservedAtMs: null },
        // Installed 60d ago, failed at day 45 (> 30d -> NOT early failure, still mature in n_eff)
        { serial: 'U5', firstInstallAtMs: NOW_MS - 60 * DAY_MS, cardHwQuarantineObservedAtMs: NOW_MS - 15 * DAY_MS },
      ],
      NOW_MS,
    );
    expect(counts).toEqual({
      nEff: 3,
      kFail: 1,
      rightCensoredExcluded: 1,
      neverInstalledExcluded: 1,
    });

    // Regression (INV-05): duplicate serial entries in reversed order yield identical aggregated counts
    const dupA = countLotObservations(
      [
        { serial: 'DUP', firstInstallAtMs: NOW_MS - 10 * DAY_MS, cardHwQuarantineObservedAtMs: null },
        { serial: 'DUP', firstInstallAtMs: NOW_MS - 10 * DAY_MS, cardHwQuarantineObservedAtMs: NOW_MS - 5 * DAY_MS },
      ],
      NOW_MS,
    );
    const dupB = countLotObservations(
      [
        { serial: 'DUP', firstInstallAtMs: NOW_MS - 10 * DAY_MS, cardHwQuarantineObservedAtMs: NOW_MS - 5 * DAY_MS },
        { serial: 'DUP', firstInstallAtMs: NOW_MS - 10 * DAY_MS, cardHwQuarantineObservedAtMs: null },
      ],
      NOW_MS,
    );
    expect(dupA).toEqual(dupB);
    expect(dupA.nEff).toBe(1);
    expect(dupA.kFail).toBe(1);
  });

  it('T-LOT-03: pins exact golden ppm values for seed lot LOT-H200-2609B (n_eff=64, k=14 -> QUARANTINED)', () => {
    const res = computeLotPosterior({
      skuClass: 'H200-SXM5-141G',
      lotId: 'LOT-H200-2609B',
      nEff: 64,
      kFail: 14,
    });
    expect(res.status).toBe('QUARANTINED');
    expect(res.pLo).toBeGreaterThan(0.05);
    expect(res.pMeanPpm).toBe(111_111); // 14.5 / 130.5 = 0.1111111...
    expect(res.pLoPpm).toBe(63_328); // SciPy 0.0633282264 -> 63328 ppm
    expect(res.pHiPpm).toBe(170_149); // SciPy 0.1701487758 -> 170149 ppm
    expect(res.badgeText).toBe('LOT-H200-2609B · QUARANTINED · 14/64 early failures · 95% CrI 6.3%–17.0%');
    expect(probToPpm(0.05)).toBe(50_000);
  });

  it('T-LOT-04: verifies N_MIN=5 and strict float threshold rules (OK / WATCH / QUARANTINED / INSUFFICIENT_N)', () => {
    const insuff = computeLotPosterior({ skuClass: 'H100', lotId: 'L1', nEff: 4, kFail: 4 });
    expect(insuff.status).toBe('INSUFFICIENT_N');

    const ok = computeLotPosterior({ skuClass: 'H100', lotId: 'L2', nEff: 100, kFail: 0 });
    expect(ok.status).toBe('OK');

    // p_mean >= 0.025 (theta/2) while p_lo <= 0.05 -> WATCH
    const watch = computeLotPosterior({ skuClass: 'H100', lotId: 'L3', nEff: 20, kFail: 2 });
    expect(watch.pMean).toBeGreaterThanOrEqual(0.025);
    expect(watch.pLo).toBeLessThanOrEqual(0.05);
    expect(watch.status).toBe('WATCH');
  });

  it('T-LOT-05..07: quarantine is sticky, override is human-only ADMINISTER, and INV-15 explain is populated', () => {
    // Even if posterior later falls (nEff=500, k=1), sticky QUARANTINED NEVER auto-releases
    const sticky = computeLotPosterior({
      skuClass: 'H200-SXM5-141G',
      lotId: 'LOT-H200-2609B',
      nEff: 500,
      kFail: 1,
      previousStatus: 'QUARANTINED',
    });
    expect(sticky.computedStatus).toBe('OK');
    expect(sticky.status).toBe('QUARANTINED');
    expect(sticky.explain.metricId).toBe('lot_beta_binomial');
    expect(sticky.explain.inputs.length).toBeGreaterThanOrEqual(5);

    expect(() => transitionLotStatus('QUARANTINED', 'OK', { actorKind: 'AUTOMATION' })).toThrow();
    expect(() =>
      transitionLotStatus('QUARANTINED', 'RELEASED_OVERRIDE', {
        actorKind: 'HUMAN',
        hasAdminister: false,
        reason: 'no admin',
      }),
    ).toThrow();
    expect(
      transitionLotStatus('QUARANTINED', 'RELEASED_OVERRIDE', {
        actorKind: 'HUMAN',
        hasAdminister: true,
        reason: 'OEM root cause isolated to sub-batch A',
      }),
    ).toBe('RELEASED_OVERRIDE');
  });
});
