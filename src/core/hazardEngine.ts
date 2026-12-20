/**
 * Engine 2 — Dual-Axis Bad-Bay Rule, Card-Suspect, Lemon Lineage Level,
 * and Beta-Binomial Early-Failure Lot Posterior (`03_CORE_ENGINES.md` §4.2, INV-06, INV-15).
 */
import type { BayState, CoolingClass, FaultAxis, LotStatus, RmaState } from '../contracts/enums';
import { betaQuantile, probToPpm } from './betaQuantile';
import { formatPpmPercent, type ExplainSpec } from './explain';
import { compareAscii } from './ports';
import { formatSignalDisplayCode } from './xidTaxonomy';

export const BAD_BAY_WINDOW_MS = 30 * 86_400_000;
export const LEMON_WINDOW_MS = 365 * 86_400_000;
export const LOT_EARLY_WINDOW_MS = 30 * 86_400_000;
export const LOT_ALPHA_0 = 0.5;
export const LOT_BETA_0 = 66.0;
export const LOT_THETA = 0.05;
export const LOT_N_MIN = 5;

export function formatOrdinal(n: number): string {
  const mod100 = Math.abs(n) % 100;
  if (mod100 >= 11 && mod100 <= 13) {
    return `${n}th`;
  }
  switch (Math.abs(n) % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

export interface BadBayEventInput {
  serial: string | null;
  axis: FaultAxis;
  signalCode: string;
  observedAtMs: number;
}

export interface BadBayInput {
  slotPath: string;
  cooling: CoolingClass;
  currentBayState: BayState;
  bayClearedAtMs: number;
  nowMs: number;
  events: readonly BadBayEventInput[];
}

export interface BadBayResult {
  verdict: 'BAD_BAY' | 'CARD_SUSPECT' | 'NONE';
  distinctSerials: string[];
  attributedEventCount: number;
  unattributedEventCount: number;
  unattributedNotice?: string;
  nextBayState: BayState;
  shouldQuarantineBay: boolean;
  suspectSerial?: string;
  headline?: string;
  spanDays?: number;
  codes: string[];
  explain: ExplainSpec;
}

function parseSlotDisplaySegments(slotPath: string): { rack: string; node: string; gpu: string } {
  const parts = slotPath.split('.');
  const rack = parts[2] ?? slotPath;
  const node = parts[3] ?? '';
  const gpuSeg = parts[4] ?? '';
  const gMatch = /^G0*(\d+)$/.exec(gpuSeg);
  const gpu = gMatch ? gMatch[1]! : gpuSeg;
  return { rack, node, gpu };
}

/**
 * Evaluates the Bad-Bay and Card-Suspect rules on a slot (`03_CORE_ENGINES.md` §4.2.1).
 * Safety asymmetry (INV-06): automation may tighten `OK -> QUARANTINED`, NEVER loosen to `OK`.
 */
export function evaluateBadBay(input: BadBayInput): BadBayResult {
  const t0 = Math.max(input.nowMs - BAD_BAY_WINDOW_MS, input.bayClearedAtMs);

  const attributed: BadBayEventInput[] = [];
  let unattributedEventCount = 0;

  for (const ev of input.events) {
    if (ev.axis !== 'SLOT_HW') continue;
    if (ev.observedAtMs <= t0 || ev.observedAtMs > input.nowMs) continue;
    if (ev.serial === null || ev.serial === '') {
      unattributedEventCount++;
    } else {
      attributed.push(ev);
    }
  }

  const serialSet = new Set<string>();
  const codeSet = new Set<string>();
  let minObs = Infinity;
  let maxObs = -Infinity;

  for (const ev of attributed) {
    serialSet.add(ev.serial!);
    codeSet.add(formatSignalDisplayCode(ev.signalCode));
    if (ev.observedAtMs < minObs) minObs = ev.observedAtMs;
    if (ev.observedAtMs > maxObs) maxObs = ev.observedAtMs;
  }

  const distinctSerials = Array.from(serialSet).sort(compareAscii);
  const codes = Array.from(codeSet).sort(compareAscii);
  const D = distinctSerials.length;

  const unattributedNotice =
    unattributedEventCount > 0
      ? `${unattributedEventCount} unattributed slot-class events in window`
      : undefined;

  let verdict: BadBayResult['verdict'] = 'NONE';
  let nextBayState: BayState = input.currentBayState;
  let shouldQuarantineBay = false;
  let suspectSerial: string | undefined;
  let headline: string | undefined;
  let spanDays: number | undefined;

  if (D >= 2) {
    verdict = 'BAD_BAY';
    spanDays = Math.max(1, Math.ceil((maxObs - minObs) / 86_400_000));
    const { rack, node, gpu } = parseSlotDisplaySegments(input.slotPath);
    const coolingPart =
      input.cooling === 'LIQUID_CDU' ? 'CDU manifold / cold plate' : 'airflow / fan wall';

    headline =
      `GPU ${gpu} in ${rack}/${node} is down: the ${formatOrdinal(D)} different card in ${spanDays} days to hit a slot-class fault (${codes.join(', ')}) in this bay.\n` +
      `It's the slot, not the card. Inspect the PCIe riser, power rail and ${coolingPart} before installing another spare.`;

    // Tightening only: OK -> QUARANTINED; never loosens QUARANTINED or INSPECTION to OK
    if (input.currentBayState === 'OK') {
      nextBayState = 'QUARANTINED';
      shouldQuarantineBay = true;
    }
  } else if (D === 1 && attributed.length >= 2) {
    verdict = 'CARD_SUSPECT';
    suspectSerial = distinctSerials[0];
  }

  const explain: ExplainSpec = {
    metricId: 'bad_bay_rule',
    title: `Dual-Axis Bay Evaluation (${input.slotPath})`,
    displayValue:
      verdict === 'BAD_BAY'
        ? `BAD BAY (D=${D} distinct cards)`
        : verdict === 'CARD_SUSPECT'
          ? `CARD SUSPECT (${suspectSerial}, ${attributed.length} events)`
          : `OK (D=${D})`,
    formula:
      't0 = max(now − 30d, bay_cleared_at); E = attributed SLOT_HW events in (t0, now]; D = |distinct serials in E|; D ≥ 2 → QUARANTINED; D = 1 ∧ |E| ≥ 2 → CARD_SUSPECT',
    inputs: [
      { label: 'Slot Path', value: input.slotPath },
      { label: 'Cooling Class', value: input.cooling },
      { label: 'Current Bay State', value: input.currentBayState },
      { label: 'Window Start (t0)', value: t0, unit: 'epoch ms' },
      { label: 'Attributed SLOT_HW Events (|E|)', value: attributed.length },
      { label: 'Unattributed SLOT_HW Events (excluded)', value: unattributedEventCount },
    ],
    intermediates: [
      { label: 'Distinct Serials (D)', value: D },
      { label: 'Signal Codes', value: codes.join(', ') || 'none' },
      ...(spanDays !== undefined ? [{ label: 'Event Span', value: spanDays, unit: 'days' }] : []),
    ],
    assumptions: [
      'Unattributed events never increment D.',
      'Safety asymmetry (INV-06): automation only tightens OK → QUARANTINED; only an authorized human inspector or admin may clear a bay to OK.',
    ],
  };

  return {
    verdict,
    distinctSerials,
    attributedEventCount: attributed.length,
    unattributedEventCount,
    ...(unattributedNotice ? { unattributedNotice } : {}),
    nextBayState,
    shouldQuarantineBay,
    ...(suspectSerial ? { suspectSerial } : {}),
    ...(headline ? { headline } : {}),
    ...(spanDays !== undefined ? { spanDays } : {}),
    codes,
    explain,
  };
}

export interface LemonCaseInput {
  rmaId: string;
  state: RmaState;
  openedAtMs: number;
}

export interface LemonEvaluationResult {
  rmaCount365d: number;
  lemonLevel: 0 | 2 | 3;
  shouldEnqueueEscalationPack: boolean;
  explain: ExplainSpec;
}

/**
 * Evaluates lineage lemon level (`03_CORE_ENGINES.md` §4.2.2).
 * Counts `rma_case` rows in the lineage with `opened_at > now - 365d` and `state !== CLOSED_NTF`.
 */
export function evaluateLemonLevel(params: {
  lineageId: string;
  cases: readonly LemonCaseInput[];
  previousLemonLevel: 0 | 2 | 3;
  nowMs: number;
}): LemonEvaluationResult {
  const cutoff = params.nowMs - LEMON_WINDOW_MS;
  let count = 0;
  for (const c of params.cases) {
    if (c.openedAtMs > cutoff && c.openedAtMs <= params.nowMs && c.state !== 'CLOSED_NTF') {
      count++;
    }
  }
  const lemonLevel: 0 | 2 | 3 = count <= 1 ? 0 : count === 2 ? 2 : 3;
  const shouldEnqueueEscalationPack = lemonLevel > params.previousLemonLevel;

  const explain: ExplainSpec = {
    metricId: 'lemon_level',
    title: `Lineage Lemon Level (${params.lineageId})`,
    displayValue: lemonLevel === 0 ? 'None (0)' : `LEMON ×${lemonLevel}`,
    formula: 'c = |{rma_case in lineage : opened_at > now − 365d ∧ state ≠ CLOSED_NTF}|; level = 0 (c≤1), 2 (c=2), 3 (c≥3)',
    inputs: [
      { label: 'Lineage ID', value: params.lineageId },
      { label: 'Non-NTF RMAs in Trailing 365d (c)', value: count },
      { label: 'Previous Lemon Level', value: params.previousLemonLevel },
    ],
    intermediates: [
      { label: 'Computed Lemon Level', value: lemonLevel },
      { label: 'Enqueue Escalation Pack', value: shouldEnqueueEscalationPack ? 'Yes' : 'No' },
    ],
    assumptions: [
      'CLOSED_NTF cases do not count toward lemon level (NTF units are tracked separately via ntf_count ≥ 2 exclusion, INV-07).',
    ],
  };

  return { rmaCount365d: count, lemonLevel, shouldEnqueueEscalationPack, explain };
}

export interface LotUnitObservation {
  serial: string;
  /** First installation timestamp in epoch ms (0 if never installed). */
  firstInstallAtMs: number;
  /** Earliest CARD_HW quarantine event timestamp on this unit, or null if never CARD_HW quarantined. */
  cardHwQuarantineObservedAtMs: number | null;
}

export interface LotCensoringCounts {
  nEff: number;
  kFail: number;
  rightCensoredExcluded: number;
  neverInstalledExcluded: number;
}

/**
 * Applies right-censoring and unit-level deduplication (`03_CORE_ENGINES.md` §4.2.3, T-LOT-02).
 * - Early failure: unit entered QUARANTINED due to CARD_HW with `0 <= observed_at - first_install_at <= 30d`.
 * - `n_eff`: units with `first_install_at > 0 && (first_install_at <= now - 30d || earlyFailed)`.
 */
export function countLotObservations(
  units: readonly LotUnitObservation[],
  nowMs: number,
): LotCensoringCounts {
  // Deterministically aggregate duplicate serial observations (order-independent per INV-05):
  // earliest positive firstInstallAtMs and earliest non-null cardHwQuarantineObservedAtMs.
  const bySerial = new Map<string, { firstInstallAtMs: number; cardHwQuarantineObservedAtMs: number | null }>();

  for (const u of units) {
    const prev = bySerial.get(u.serial);
    if (!prev) {
      bySerial.set(u.serial, {
        firstInstallAtMs: u.firstInstallAtMs,
        cardHwQuarantineObservedAtMs: u.cardHwQuarantineObservedAtMs,
      });
    } else {
      const firstInstallAtMs =
        prev.firstInstallAtMs > 0 && u.firstInstallAtMs > 0
          ? Math.min(prev.firstInstallAtMs, u.firstInstallAtMs)
          : Math.max(prev.firstInstallAtMs, u.firstInstallAtMs);
      const cardHwQuarantineObservedAtMs =
        prev.cardHwQuarantineObservedAtMs !== null && u.cardHwQuarantineObservedAtMs !== null
          ? Math.min(prev.cardHwQuarantineObservedAtMs, u.cardHwQuarantineObservedAtMs)
          : (prev.cardHwQuarantineObservedAtMs ?? u.cardHwQuarantineObservedAtMs);
      bySerial.set(u.serial, { firstInstallAtMs, cardHwQuarantineObservedAtMs });
    }
  }

  const serials = Array.from(bySerial.keys()).sort(compareAscii);
  const maturityCutoff = nowMs - LOT_EARLY_WINDOW_MS;

  let nEff = 0;
  let kFail = 0;
  let rightCensoredExcluded = 0;
  let neverInstalledExcluded = 0;

  for (const serial of serials) {
    const u = bySerial.get(serial)!;

    if (u.firstInstallAtMs <= 0) {
      neverInstalledExcluded++;
      continue;
    }

    const earlyFailed =
      u.cardHwQuarantineObservedAtMs !== null &&
      u.cardHwQuarantineObservedAtMs >= u.firstInstallAtMs &&
      u.cardHwQuarantineObservedAtMs - u.firstInstallAtMs <= LOT_EARLY_WINDOW_MS &&
      u.cardHwQuarantineObservedAtMs <= nowMs;

    if (earlyFailed) {
      nEff++;
      kFail++;
    } else if (u.firstInstallAtMs <= maturityCutoff) {
      nEff++;
    } else {
      rightCensoredExcluded++;
    }
  }

  return { nEff, kFail, rightCensoredExcluded, neverInstalledExcluded };
}

export interface LotPosteriorResult {
  skuClass: string;
  lotId: string;
  nEff: number;
  kFail: number;
  alphaPost: number;
  betaPost: number;
  pMean: number;
  pLo: number;
  pHi: number;
  pMeanPpm: number;
  pLoPpm: number;
  pHiPpm: number;
  computedStatus: 'INSUFFICIENT_N' | 'OK' | 'WATCH' | 'QUARANTINED';
  /** Effective status honoring sticky QUARANTINED / RELEASED_OVERRIDE (`02` §3.3.8). */
  status: LotStatus;
  badgeText: string;
  explain: ExplainSpec;
}

export function computeLotPosterior(params: {
  skuClass: string;
  lotId: string;
  nEff: number;
  kFail: number;
  previousStatus?: LotStatus;
  alpha0?: number;
  beta0?: number;
  theta?: number;
  nMin?: number;
}): LotPosteriorResult {
  const alpha0 = params.alpha0 ?? LOT_ALPHA_0;
  const beta0 = params.beta0 ?? LOT_BETA_0;
  const theta = params.theta ?? LOT_THETA;
  const nMin = params.nMin ?? LOT_N_MIN;

  if (!Number.isInteger(params.nEff) || params.nEff < 0) {
    throw new RangeError(`nEff must be a non-negative integer, got ${params.nEff}`);
  }
  if (!Number.isInteger(params.kFail) || params.kFail < 0 || params.kFail > params.nEff) {
    throw new RangeError(`kFail (${params.kFail}) must be integer in [0, nEff=${params.nEff}]`);
  }

  const alphaPost = alpha0 + params.kFail;
  const betaPost = beta0 + (params.nEff - params.kFail);

  const pMean = alphaPost / (alphaPost + betaPost);
  const pLo = betaQuantile(0.025, alphaPost, betaPost);
  const pHi = betaQuantile(0.975, alphaPost, betaPost);

  // Strict float threshold evaluation BEFORE ppm rounding (`03` §4.2.3)
  let computedStatus: LotPosteriorResult['computedStatus'];
  if (params.nEff < nMin) {
    computedStatus = 'INSUFFICIENT_N';
  } else if (pLo > theta) {
    computedStatus = 'QUARANTINED';
  } else if (pMean >= theta / 2) {
    computedStatus = 'WATCH';
  } else {
    computedStatus = 'OK';
  }

  // Sticky quarantine & explicit human override (`02` §3.3.8, INV-06)
  let status: LotStatus = computedStatus;
  if (params.previousStatus === 'QUARANTINED') {
    status = 'QUARANTINED';
  } else if (params.previousStatus === 'RELEASED_OVERRIDE') {
    status = 'RELEASED_OVERRIDE';
  }

  const pMeanPpm = probToPpm(pMean);
  const pLoPpm = probToPpm(pLo);
  const pHiPpm = probToPpm(pHi);

  const badgeText =
    status === 'INSUFFICIENT_N'
      ? `${params.lotId} · INSUFFICIENT_N · ${params.kFail}/${params.nEff} early failures`
      : `${params.lotId} · ${status} · ${params.kFail}/${params.nEff} early failures · 95% CrI ${formatPpmPercent(pLoPpm)}–${formatPpmPercent(pHiPpm)}`;

  const explain: ExplainSpec = {
    metricId: 'lot_beta_binomial',
    title: `Lot Early-Failure Posterior (${params.lotId})`,
    displayValue: badgeText,
    formula:
      'Posterior = Beta(α0 + k, β0 + n_eff − k); p_mean = α/(α+β); 95% CrI = [Q(0.025), Q(0.975)]; QUARANTINED iff n_eff ≥ N_MIN ∧ p_lo > θ',
    inputs: [
      { label: 'SKU Class', value: params.skuClass },
      { label: 'Lot ID', value: params.lotId },
      { label: 'Early-Failed Units (k)', value: params.kFail },
      { label: 'Effective Mature + Failed Units (n_eff)', value: params.nEff },
      { label: 'Prior (α0, β0)', value: `(${alpha0}, ${beta0})` },
      { label: 'Thresholds (θ, N_MIN)', value: `(${(theta * 100).toFixed(1)}%, ${nMin})` },
    ],
    intermediates: [
      { label: 'Posterior Parameters (α, β)', value: `(${alphaPost.toFixed(1)}, ${betaPost.toFixed(1)})` },
      { label: 'Posterior Mean (p_mean)', value: `${formatPpmPercent(pMeanPpm, 2)} (${pMeanPpm} ppm)` },
      { label: '95% CrI Lower (p_lo)', value: `${formatPpmPercent(pLoPpm, 2)} (${pLoPpm} ppm)` },
      { label: '95% CrI Upper (p_hi)', value: `${formatPpmPercent(pHiPpm, 2)} (${pHiPpm} ppm)` },
      { label: 'Computed Status', value: computedStatus },
      { label: 'Effective Status (Sticky Guard)', value: status },
    ],
    assumptions: [
      'Prior Beta(0.5, 66.0) reflects ~0.75%/30d (~9%/yr) fleet GPU interruption baseline.',
      'Right-censored units installed < 30 days ago without failure are excluded from n_eff.',
      'Quarantine is sticky: automatic release never occurs even if posterior later falls; only ADMINISTER override transitions to RELEASED_OVERRIDE.',
    ],
  };

  return {
    skuClass: params.skuClass,
    lotId: params.lotId,
    nEff: params.nEff,
    kFail: params.kFail,
    alphaPost,
    betaPost,
    pMean,
    pLo,
    pHi,
    pMeanPpm,
    pLoPpm,
    pHiPpm,
    computedStatus,
    status,
    badgeText,
    explain,
  };
}
