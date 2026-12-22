/**
 * Engine 5 — Burn-In Verification & Restock Soak Guard (`03_CORE_ENGINES.md` §4.5, T-RMA-02/03).
 */
import type { BurnInVerdict, FaultAxis } from '../contracts/enums';
import type { DcgmDiagReport } from './dcgmParser';
import type { ExplainSpec } from './explain';
import { compareAscii } from './ports';

export const DEFAULT_BURN_IN_SOAK_HOURS = 24;
export const MIN_BURN_IN_DIAG_LEVEL = 3;

export interface BurnInHardwareEvent {
  serial: string;
  axis: FaultAxis;
  signalCode: string;
  observedAtMs: number;
}

export interface BurnInEvaluationInput {
  serial: string;
  /** Optional target GPU index for multi-GPU diagnostic JSONs that omit per-test `serial` (ARM-8 H-05). */
  targetGpuId?: number;
  diag: Pick<DcgmDiagReport, 'level' | 'tests'>;
  burnInStartedAtMs: number;
  nowMs: number;
  /** Hardware events recorded on this serial (filtered internally to CARD_HW/SLOT_HW during soak window). */
  events: readonly BurnInHardwareEvent[];
  soakHours?: number;
  allowedSkips?: readonly string[];
}

export interface BurnInEvaluationResult {
  verdict: BurnInVerdict;
  diagLevel: number;
  failedTests: string[];
  unallowedSkips: string[];
  soakHardwareEvents: string[];
  soakElapsed: boolean;
  canRestock: boolean;
  remainingSoakMs: number;
  explain: ExplainSpec;
}

export function evaluateBurnIn(input: BurnInEvaluationInput): BurnInEvaluationResult {
  const soakHours = input.soakHours ?? DEFAULT_BURN_IN_SOAK_HOURS;
  const soakMs = soakHours * 3_600_000;
  const allowedSet = new Set((input.allowedSkips ?? []).map((s) => s.toLowerCase()));

  // ARM-8 (H-05): Filter multi-GPU diagnostic tests by target serial (or targetGpuId)
  // so another GPU's failure in the same 8-GPU HGX node never misattributes blame.
  const normalizedTargetSerial = input.serial.trim().toUpperCase();
  const hasAnySerialTags = input.diag.tests.some((t) => typeof t.serial === 'string' && t.serial.trim().length > 0);
  const relevantTests = hasAnySerialTags
    ? input.diag.tests.filter(
        (t) => typeof t.serial === 'string' && t.serial.trim().toUpperCase() === normalizedTargetSerial,
      )
    : input.targetGpuId !== undefined
      ? input.diag.tests.filter((t) => t.gpuId === input.targetGpuId)
      : input.diag.tests;

  const failedTests: string[] = [];
  const unallowedSkips: string[] = [];
  let hasWarn = false;

  for (const t of relevantTests) {
    if (t.status === 'Fail') {
      failedTests.push(t.testName);
    } else if (t.status === 'Skip') {
      if (!allowedSet.has(t.testName.toLowerCase())) {
        unallowedSkips.push(t.testName);
      }
    } else if (t.status === 'Warn') {
      hasWarn = true;
    }
  }

  const soakHardwareEvents: string[] = [];
  for (const ev of input.events) {
    if (ev.serial !== input.serial) continue;
    if (ev.axis !== 'CARD_HW' && ev.axis !== 'SLOT_HW') continue;
    if (ev.observedAtMs >= input.burnInStartedAtMs && ev.observedAtMs <= input.nowMs) {
      soakHardwareEvents.push(ev.signalCode);
    }
  }

  // Canonical ordering guarantees shuffled-input determinism (INV-05)
  failedTests.sort(compareAscii);
  unallowedSkips.sort(compareAscii);
  soakHardwareEvents.sort(compareAscii);

  let verdict: BurnInVerdict;
  if (failedTests.length > 0 || soakHardwareEvents.length > 0) {
    verdict = 'FAIL';
  } else if (
    input.diag.level >= MIN_BURN_IN_DIAG_LEVEL &&
    relevantTests.length > 0 &&
    unallowedSkips.length === 0 &&
    !hasWarn
  ) {
    verdict = 'PASS';
  } else {
    verdict = 'INCONCLUSIVE';
  }

  const elapsedMs = Math.max(0, input.nowMs - input.burnInStartedAtMs);
  const soakElapsed = elapsedMs >= soakMs;
  const remainingSoakMs = Math.max(0, soakMs - elapsedMs);
  const canRestock = verdict === 'PASS' && soakElapsed;

  const explain: ExplainSpec = {
    metricId: 'burn_in_verdict',
    title: `Burn-In Verification (${input.serial})`,
    displayValue: `${verdict}${canRestock ? ' · Ready to Restock' : ''}`,
    formula:
      'PASS ⇔ (diag.level ≥ 3) ∧ (∀test ∈ {Pass} ∪ allowedSkips) ∧ (0 CARD_HW/SLOT_HW events during soak); RESTOCK ⇔ PASS ∧ (now ≥ burn_in_started_at + soakHours)',
    inputs: [
      { label: 'Serial', value: input.serial },
      { label: 'DCGM Diag Level', value: input.diag.level },
      { label: 'Tests Evaluated', value: relevantTests.length },
      { label: 'Required Soak Window', value: soakHours, unit: 'hours' },
      { label: 'Elapsed Soak Time', value: (elapsedMs / 3_600_000).toFixed(1), unit: 'hours' },
    ],
    intermediates: [
      { label: 'Failed Tests', value: failedTests.join(', ') || 'none' },
      { label: 'Unallowed Skips', value: unallowedSkips.join(', ') || 'none' },
      { label: 'Soak HW Events', value: soakHardwareEvents.join(', ') || 'none' },
      { label: 'Soak Elapsed', value: soakElapsed ? 'Yes' : 'No' },
    ],
    assumptions: [
      'APP_IGNORED signals do not fail burn-in; any CARD_HW or SLOT_HW event during soak triggers FAIL.',
    ],
  };

  return {
    verdict,
    diagLevel: input.diag.level,
    failedTests,
    unallowedSkips,
    soakHardwareEvents,
    soakElapsed,
    canRestock,
    remainingSoakMs,
    explain,
  };
}
