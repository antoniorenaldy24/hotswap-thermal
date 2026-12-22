/**
 * Shared Mobile-First Remote-Hands Cut-Sheet Component (`05` v2.2 §6.9, UI-D4 light CVD rule, `T-UX-30..36`).
 *
 * Used identically by:
 * 1. Free JSM Portal (`portal-ui` -> `portal-resolver`, channel = `PORTAL`)
 * 2. In-App Remote-Hands Simulator inside `WavesTab` (`main-resolver.simulatePortalScan`, channel = `NOC_SIMULATED`)
 *
 * Light CVD rule (`05` §6.9 item 6):
 * - Fault/mismatch/DOA cards use solid `--hs-fault` fill + white ink + `×` glyph + explicit title.
 * - Awaiting power-on / Held-for-NOC cards use outlined `--hs-warn` surface + `!` glyph + distinct title.
 * Zero JSX `style={{}}` props, zero `vh` units, >= 44 px touch targets.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CoolingClass, ScanState } from '../../src/contracts/enums';
import type { ScanOutcomeV1 } from '../../src/contracts/resolvers';
import { createClientRequestId } from './bridge';
import { ChassisCutaway, parseGpuNumberFromSlotPath } from './ChassisCutaway';
import { StateGlyphSvg } from './glyphs';
import { GuillocheSeal } from './GuillocheSeal';

const PORTAL_SERIAL_RE = /^[A-Z0-9][A-Z0-9_-]{2,63}$/;

export function normalizePortalSerial(raw: string): string | undefined {
  let s = raw.trim().toUpperCase();
  for (let pass = 0; pass < 2; pass++) {
    if (s.startsWith('S/N:')) s = s.slice(4).trim();
    else if (s.startsWith('(21)')) s = s.slice(4).trim();
    else break;
  }
  return PORTAL_SERIAL_RE.test(s) ? s : undefined;
}

export interface PortalCutSheetAssignment {
  slotPath: string;
  attempt: number;
  assignKind: string;
  scanState: ScanState;
  chassisType: string;
  coolingClass: string;
  homeCageId: string;
  sourceCageId: string | null;
  etaMin: number;
  pulledExpectedSuffix: string | null;
  assignedSuffix: string | null;
  installedScanned: string | null;
  exceptionCode: string | null;
}

export interface PortalCutSheetData {
  waveId: string;
  jiraIssueKey: string | null;
  status: string;
  certSha256: string;
  verifiedCount: number;
  totalCount: number;
  isLicensedAgentPreview?: boolean;
  assignments: PortalCutSheetAssignment[];
}

export interface PortalCutSheetActions {
  submitScan: (payload: {
    slotPath: string;
    pulledSerial?: string;
    installedSerial?: string;
    powerOn: 'OK' | 'PENDING';
    clientRequestId: string;
  }) => Promise<ScanOutcomeV1 & { ok?: boolean }>;
  confirmPowerOn: (payload: {
    slotPath: string;
    clientRequestId: string;
  }) => Promise<{ verified: boolean; waveVerified: boolean }>;
  reportDoa?: (payload: {
    slotPath: string;
    doaSerialScanned: string;
    clientRequestId: string;
  }) => Promise<{
    rmaId?: string;
    bayQuarantined?: boolean;
    retryPlan?: { serial?: string | null; sourceCageId?: string | null; kind?: string } | null;
  }>;
  reportException?: (payload: {
    slotPath: string;
    code: 'WRONG_CARD_IN_SLOT' | 'LABEL_UNREADABLE' | 'OTHER';
    note: string;
    clientRequestId: string;
  }) => Promise<unknown>;
  onRefresh: () => void | Promise<void>;
}

export interface PortalCutSheetViewProps {
  sheet: PortalCutSheetData;
  actions: PortalCutSheetActions;
  simulatedNoc?: boolean;
  retryBaseDelayMs?: number;
}

interface CardOutcomeState {
  kind:
    | 'VERIFIED'
    | 'PENDING_POWER_ON'
    | 'PULLED'
    | 'HELD_FOR_NOC'
    | 'MISMATCH'
    | 'DOA_LOGGED'
    | 'EXCEPTION';
  message: string;
  custodySeq?: number;
  expectedSuffix?: string | null;
  scannedValue?: string;
}

function deriveOutcomeFromAssignment(assignment: PortalCutSheetAssignment): CardOutcomeState | null {
  if (assignment.scanState === 'VERIFIED') {
    return { kind: 'VERIFIED', message: 'Swap verified and recorded in signed custody chain.' };
  }
  if (assignment.scanState === 'INSTALLED_SCANNED') {
    return { kind: 'PENDING_POWER_ON', message: 'Awaiting power-on confirmation (GPU visible on PCIe).' };
  }
  if (assignment.exceptionCode === 'SUBSTITUTION_CROSS_CAGE') {
    return { kind: 'HELD_FOR_NOC', message: 'Held for NOC approval — cross-cage spare' };
  }
  if (assignment.scanState === 'FAILED_DOA') {
    return { kind: 'DOA_LOGGED', message: 'DOA recorded on this attempt — awaiting certified retry spare.' };
  }
  if (assignment.scanState === 'EXCEPTION') {
    return {
      kind: 'EXCEPTION',
      message: `Exception active: ${assignment.exceptionCode ?? 'EXCEPTION'}`,
    };
  }
  return null;
}

export function formatSlotBreadcrumb(slotPath: string): string {
  const parts = slotPath.split('.');
  if (parts.length !== 5) return slotPath;
  const gpuNum = parts[4]!.replace(/^G0?/i, '');
  return `Hall ${parts[0]} › Row ${parts[1]} › Rack ${parts[2]} › Node ${parts[3]} › GPU ${gpuNum}`;
}

function isRetryableNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /network|timeout|fetch|502|503|504|E_TIMEOUT|temporarily/i.test(msg);
}

async function runWithSessionRetry<T>(
  fn: () => Promise<T>,
  onRetryAttempt: (attempt: number) => void,
  baseDelayMs: number,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === 5 || !isRetryableNetworkError(err)) {
        throw err;
      }
      onRetryAttempt(attempt);
      const delay = baseDelayMs * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

interface AssignmentCardProps {
  assignment: PortalCutSheetAssignment;
  actions: PortalCutSheetActions;
  retryBaseDelayMs: number;
}

function PortalAssignmentCard({ assignment, actions, retryBaseDelayMs }: AssignmentCardProps) {
  const isLiquid = assignment.coolingClass === 'LIQUID_CDU';
  const [drained, setDrained] = useState(false);
  const [esd, setEsd] = useState(false);
  const [cduClosed, setCduClosed] = useState(!isLiquid);

  const [oldSerial, setOldSerial] = useState('');
  const [newSerial, setNewSerial] = useState('');
  const [doaMode, setDoaMode] = useState(false);
  const [doaSerial, setDoaSerial] = useState('');
  const [exceptionMode, setExceptionMode] = useState(false);
  const [exceptionCode, setExceptionCode] = useState<'WRONG_CARD_IN_SLOT' | 'LABEL_UNREADABLE' | 'OTHER'>('WRONG_CARD_IN_SLOT');
  const [exceptionNote, setExceptionNote] = useState('');

  const [busy, setBusy] = useState(false);
  const [retryingAttempt, setRetryingAttempt] = useState<number | null>(null);
  const [outcome, setOutcome] = useState<CardOutcomeState | null>(() => deriveOutcomeFromAssignment(assignment));

  useEffect(() => {
    setOutcome((prev) => {
      if (assignment.scanState === 'VERIFIED') {
        if (prev?.kind === 'VERIFIED') return prev;
        return deriveOutcomeFromAssignment(assignment);
      }
      if (assignment.scanState === 'INSTALLED_SCANNED') {
        if (prev?.kind === 'PENDING_POWER_ON' || prev?.kind === 'DOA_LOGGED') return prev;
        return deriveOutcomeFromAssignment(assignment);
      }
      if (assignment.exceptionCode === 'SUBSTITUTION_CROSS_CAGE') {
        return deriveOutcomeFromAssignment(assignment);
      }
      if (assignment.scanState === 'FAILED_DOA') {
        if (prev?.kind === 'DOA_LOGGED') return prev;
        return deriveOutcomeFromAssignment(assignment);
      }
      if (assignment.scanState === 'EXCEPTION') {
        if (prev?.kind === 'MISMATCH' || prev?.kind === 'EXCEPTION') return prev;
        return deriveOutcomeFromAssignment(assignment);
      }
      if (prev?.kind === 'HELD_FOR_NOC' || prev?.kind === 'PENDING_POWER_ON' || prev?.kind === 'VERIFIED') {
        return null;
      }
      return prev;
    });
  }, [assignment.scanState, assignment.exceptionCode]);

  const oldInputRef = useRef<HTMLInputElement>(null);
  const newInputRef = useRef<HTMLInputElement>(null);
  const doaInputRef = useRef<HTMLInputElement>(null);

  const checklistComplete = drained && esd && (!isLiquid || cduClosed);
  const pulledNorm = oldSerial.trim() ? normalizePortalSerial(oldSerial) : undefined;
  const installedNorm = newSerial.trim() ? normalizePortalSerial(newSerial) : undefined;

  const executeScan = async (powerOn: 'OK' | 'PENDING', pullOnly = false) => {
    if (!checklistComplete) return;
    if (!pulledNorm && !installedNorm) return;
    setBusy(true);
    setRetryingAttempt(null);
    const reqId = createClientRequestId('scan');
    try {
      const res = await runWithSessionRetry(
        () =>
          actions.submitScan({
            slotPath: assignment.slotPath,
            ...(pulledNorm ? { pulledSerial: pulledNorm } : {}),
            ...(!pullOnly && installedNorm ? { installedSerial: installedNorm } : {}),
            powerOn,
            clientRequestId: reqId,
          }),
        (attempt) => setRetryingAttempt(attempt),
        retryBaseDelayMs,
      );
      setRetryingAttempt(null);
      if (res.outcome === 'VERIFIED') {
        setOutcome({
          kind: 'VERIFIED',
          message: `Verified — custody seq #${res.custody.seq} (${res.custody.cageId})`,
          custodySeq: res.custody.seq,
        });
      } else if (res.outcome === 'INSTALLED_PENDING_POWER_ON') {
        setOutcome({
          kind: 'PENDING_POWER_ON',
          message: `Awaiting power-on — custody seq #${res.custody.seq}`,
          custodySeq: res.custody.seq,
        });
      } else if (res.outcome === 'PULLED') {
        setOutcome({
          kind: 'PULLED',
          message: `Old card pull recorded — custody seq #${res.custody.seq}. Scan replacement when ready.`,
          custodySeq: res.custody.seq,
        });
      } else if (res.outcome === 'HELD_FOR_NOC') {
        setOutcome({
          kind: 'HELD_FOR_NOC',
          message: 'Held for NOC approval — cross-cage spare',
        });
      }
      await actions.onRefresh();
    } catch (err) {
      setRetryingAttempt(null);
      const errMsg = err instanceof Error ? err.message : String(err);
      const isPulledMismatch = /pulled|PULLED_MISMATCH/i.test(errMsg);
      setOutcome({
        kind: 'MISMATCH',
        message: errMsg,
        expectedSuffix: isPulledMismatch
          ? assignment.pulledExpectedSuffix
          : (assignment.assignedSuffix ?? assignment.pulledExpectedSuffix),
        scannedValue: isPulledMismatch ? pulledNorm : (installedNorm ?? pulledNorm),
      });
    } finally {
      setBusy(false);
    }
  };

  const executeConfirmPowerOn = async () => {
    setBusy(true);
    setRetryingAttempt(null);
    const reqId = createClientRequestId('pwr');
    try {
      const res = await runWithSessionRetry(
        () => actions.confirmPowerOn({ slotPath: assignment.slotPath, clientRequestId: reqId }),
        (attempt) => setRetryingAttempt(attempt),
        retryBaseDelayMs,
      );
      setRetryingAttempt(null);
      if (res.verified) {
        setOutcome({
          kind: 'VERIFIED',
          message: res.waveVerified ? 'Verified — entire swap wave is now verified.' : 'Power-on confirmed — verified.',
        });
      }
      await actions.onRefresh();
    } catch (err) {
      setRetryingAttempt(null);
      setOutcome({ kind: 'MISMATCH', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const executeReportDoa = async () => {
    if (!actions.reportDoa) return;
    const doaNorm = normalizePortalSerial(doaSerial);
    if (!doaNorm) return;
    setBusy(true);
    setRetryingAttempt(null);
    const reqId = createClientRequestId('doa');
    try {
      const reportDoaFn = actions.reportDoa;
      const res = await runWithSessionRetry(
        () =>
          reportDoaFn({
            slotPath: assignment.slotPath,
            doaSerialScanned: doaNorm,
            clientRequestId: reqId,
          }),
        (attempt) => setRetryingAttempt(attempt),
        retryBaseDelayMs,
      );
      setRetryingAttempt(null);
      setDoaMode(false);
      setOutcome({
        kind: 'DOA_LOGGED',
        message: res.bayQuarantined
          ? `DOA recorded (${res.rmaId?.slice(0, 10) ?? 'RMA'}) — bay quarantined after repeat DOA.`
          : `DOA pull recorded (${res.rmaId?.slice(0, 10) ?? 'RMA'}). Certified retry plan ready${res.retryPlan?.serial ? ` (spare …${res.retryPlan.serial.slice(-5)})` : ''}.`,
      });
      await actions.onRefresh();
    } catch (err) {
      setRetryingAttempt(null);
      setOutcome({ kind: 'MISMATCH', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const executeReportException = async () => {
    if (!actions.reportException) return;
    const reportExcFn = actions.reportException;
    setBusy(true);
    setRetryingAttempt(null);
    const reqId = createClientRequestId('exc');
    try {
      await runWithSessionRetry(
        () =>
          reportExcFn({
            slotPath: assignment.slotPath,
            code: exceptionCode,
            note: exceptionNote.trim(),
            clientRequestId: reqId,
          }),
        (attempt) => setRetryingAttempt(attempt),
        retryBaseDelayMs,
      );
      setRetryingAttempt(null);
      setExceptionMode(false);
      setOutcome({
        kind: 'EXCEPTION',
        message: `Exception ${exceptionCode} reported to NOC.`,
      });
      await actions.onRefresh();
    } catch (err) {
      setRetryingAttempt(null);
      setOutcome({ kind: 'MISMATCH', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const isVerified = outcome?.kind === 'VERIFIED' || assignment.scanState === 'VERIFIED';
  const isPendingPowerOn =
    !isVerified &&
    outcome?.kind !== 'DOA_LOGGED' &&
    assignment.scanState !== 'FAILED_DOA' &&
    (outcome?.kind === 'PENDING_POWER_ON' || assignment.scanState === 'INSTALLED_SCANNED');
  const isHeldForNoc =
    !isVerified &&
    !isPendingPowerOn &&
    (outcome?.kind === 'HELD_FOR_NOC' || assignment.exceptionCode === 'SUBSTITUTION_CROSS_CAGE');
  const isTerminalDoa = !isVerified && (outcome?.kind === 'DOA_LOGGED' || assignment.scanState === 'FAILED_DOA');
  const isExceptionBlocked =
    !isVerified && !isHeldForNoc && (outcome?.kind === 'EXCEPTION' || assignment.scanState === 'EXCEPTION');

  return (
    <article
      class="hs-portal-card"
      data-testid={`portal-card-${assignment.slotPath}`}
      data-scan-state={isVerified ? 'VERIFIED' : isPendingPowerOn ? 'INSTALLED_SCANNED' : assignment.scanState}
    >
      <div class="hs-portal-card-head">
        <div class="hs-col-tight">
          <div class="hs-label">{formatSlotBreadcrumb(assignment.slotPath)}</div>
          <div class="hs-id">
            {assignment.slotPath} · Attempt #{assignment.attempt}
          </div>
        </div>
        <span
          class={`hs-chip ${
            isVerified
              ? 'hs-chip-ok'
              : isTerminalDoa || isExceptionBlocked
                ? 'hs-chip-fault'
                : isPendingPowerOn || isHeldForNoc
                  ? 'hs-chip-warn'
                  : ''
          }`}
        >
          {isVerified && <StateGlyphSvg kind="VERIFIED_CHECK" size={11} color="currentColor" />}
          {(isPendingPowerOn || isHeldForNoc) && <StateGlyphSvg kind="WARN_BANG" size={11} color="currentColor" />}
          {(isTerminalDoa || isExceptionBlocked) && <StateGlyphSvg kind="FAULT_X" size={11} color="currentColor" />}
          {isVerified ? 'Verified' : isHeldForNoc ? 'Held for NOC' : assignment.scanState}
        </span>
      </div>

      <ChassisCutaway
        chassisType={assignment.chassisType || 'HGX-H100-8GPU'}
        coolingClass={(isLiquid ? 'LIQUID_CDU' : 'AIR') as CoolingClass}
        activeGpuNumber={parseGpuNumberFromSlotPath(assignment.slotPath)}
        slotState={isVerified ? 'HEALTHY' : 'SWAP_IN_PROGRESS'}
        nodePath={assignment.slotPath.split('.').slice(0, 4).join('.')}
        traySlid={!isVerified}
      />

      {retryingAttempt !== null && (
        <div class="hs-chip hs-chip-warn" role="status" data-testid="portal-retrying-chip">
          <StateGlyphSvg kind="WARN_BANG" size={11} color="currentColor" />
          Retrying… (attempt {retryingAttempt}/5)
        </div>
      )}

      {isVerified && (
        <div class="hs-portal-banner hs-portal-banner-ok" role="status" data-testid="portal-verified-card">
          <div class="hs-row">
            <StateGlyphSvg kind="VERIFIED_CHECK" size={14} color="currentColor" />
            <strong>Swap verified</strong>
          </div>
          <span>{outcome?.message ?? 'Verified'}</span>
        </div>
      )}

      {isHeldForNoc && !isVerified && (
        <div class="hs-portal-banner hs-portal-banner-warn" role="status" data-testid="portal-held-banner">
          <div class="hs-row">
            <StateGlyphSvg kind="WARN_BANG" size={14} color="currentColor" />
            <strong>Held for NOC approval — cross-cage spare</strong>
          </div>
        </div>
      )}

      {isTerminalDoa && (
        <div class="hs-portal-banner hs-portal-banner-fault" role="status" data-testid="portal-doa-logged">
          <div class="hs-row">
            <StateGlyphSvg kind="FAULT_X" size={14} color="currentColor" />
            <strong>Failed power-on (DOA)</strong>
          </div>
          <span>{outcome?.message ?? 'DOA recorded — awaiting certified retry spare.'}</span>
        </div>
      )}

      {isExceptionBlocked && outcome?.kind !== 'MISMATCH' && (
        <div class="hs-portal-banner hs-portal-banner-fault" role="status" data-testid="portal-exception-banner">
          <div class="hs-row">
            <StateGlyphSvg kind="FAULT_X" size={14} color="currentColor" />
            <strong>Swap exception</strong>
          </div>
          <span>{outcome?.message ?? `Exception active: ${assignment.exceptionCode ?? 'EXCEPTION'}`}</span>
          {actions.reportException &&
            (assignment.exceptionCode === 'PULLED_MISMATCH' ||
              assignment.exceptionCode === 'SUBSTITUTION_REJECTED') && (
              <button type="button" class="hs-portal-btn hs-portal-btn-warn" onClick={() => setExceptionMode(true)}>
                Report exception
              </button>
            )}
        </div>
      )}

      {outcome?.kind === 'MISMATCH' && (
        <div class="hs-portal-banner hs-portal-banner-fault" role="alert" data-testid="portal-mismatch-panel">
          <div class="hs-row">
            <StateGlyphSvg kind="FAULT_X" size={14} color="currentColor" />
            <strong>Scan mismatch</strong>
          </div>
          <div>
            {outcome.message}
            {outcome.expectedSuffix && (
              <div class="hs-mono hs-mt-1">
                Expected suffix …{outcome.expectedSuffix} · Scanned {outcome.scannedValue ?? '—'}
              </div>
            )}
          </div>
          <div class="hs-portal-btn-row">
            <button
              type="button"
              class="hs-portal-btn"
              onClick={() => {
                setOutcome(null);
                setOldSerial('');
                setNewSerial('');
                oldInputRef.current?.focus();
              }}
            >
              Rescan
            </button>
            {actions.reportException && (
              <button
                type="button"
                class="hs-portal-btn hs-portal-btn-warn"
                onClick={() => setExceptionMode(true)}
              >
                Report exception
              </button>
            )}
          </div>
        </div>
      )}

      {isPendingPowerOn && !isVerified && (
        <div class="hs-portal-banner hs-portal-banner-warn" data-testid="portal-awaiting-poweron">
          <div class="hs-row">
            <StateGlyphSvg kind="WARN_BANG" size={14} color="currentColor" />
            <strong>Awaiting power-on — confirm GPU visible after node boot</strong>
          </div>
          <div class="hs-portal-btn-row">
            <button
              type="button"
              class="hs-portal-btn hs-portal-btn-ok"
              disabled={busy}
              onClick={() => void executeConfirmPowerOn()}
              data-testid="btn-confirm-poweron"
            >
              ✓ Confirm power-on
            </button>
            {actions.reportDoa && (
              <button
                type="button"
                class="hs-portal-btn hs-portal-btn-fault"
                disabled={busy}
                onClick={() => {
                  setDoaMode(true);
                  window.setTimeout(() => doaInputRef.current?.focus(), 0);
                }}
                data-testid="btn-open-doa"
              >
                ✗ Failed power-on — pull &amp; scan the failed card
              </button>
            )}
          </div>
          {doaMode && (
            <div class="hs-portal-field">
              <label for={`doa-${assignment.slotPath}`} class="hs-label">
                Scan failed (DOA) GPU serial
              </label>
              <input
                ref={doaInputRef}
                id={`doa-${assignment.slotPath}`}
                type="text"
                class="hs-portal-input"
                value={doaSerial}
                autocorrect="off"
                autocapitalize="none"
                spellcheck={false}
                enterkeyhint="done"
                placeholder={assignment.installedScanned ?? 'Scan DOA serial'}
                onInput={(e) => setDoaSerial((e.currentTarget as HTMLInputElement).value)}
              />
              <button
                type="button"
                class="hs-portal-btn hs-portal-btn-fault"
                disabled={busy || !doaSerial.trim()}
                onClick={() => void executeReportDoa()}
                data-testid="btn-submit-doa"
              >
                Submit DOA pull and request certified retry
              </button>
            </div>
          )}
        </div>
      )}

      {exceptionMode && actions.reportException && (
        <div class="hs-portal-section">
          <label for={`exc-code-${assignment.slotPath}`} class="hs-label">
            Exception reason
          </label>
          <select
            id={`exc-code-${assignment.slotPath}`}
            class="hs-portal-input"
            value={exceptionCode}
            onChange={(e) =>
              setExceptionCode(
                (e.currentTarget as HTMLSelectElement).value as 'WRONG_CARD_IN_SLOT' | 'LABEL_UNREADABLE' | 'OTHER',
              )
            }
          >
            <option value="WRONG_CARD_IN_SLOT">Wrong card in slot</option>
            <option value="LABEL_UNREADABLE">Label unreadable</option>
            <option value="OTHER">Other</option>
          </select>
          <label for={`exc-note-${assignment.slotPath}`} class="hs-label">
            Technician note
          </label>
          <input
            id={`exc-note-${assignment.slotPath}`}
            type="text"
            class="hs-portal-input"
            value={exceptionNote}
            onInput={(e) => setExceptionNote((e.currentTarget as HTMLInputElement).value)}
          />
          <div class="hs-portal-btn-row">
            <button
              type="button"
              class="hs-portal-btn hs-portal-btn-warn"
              disabled={busy}
              onClick={() => void executeReportException()}
            >
              Submit exception
            </button>
            <button type="button" class="hs-portal-btn" onClick={() => setExceptionMode(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {!isVerified && !isPendingPowerOn && !isHeldForNoc && !isTerminalDoa && !isExceptionBlocked && (
        <>
          <fieldset class="hs-portal-fieldset">
            <legend class="hs-label">Safety checklist</legend>
            <label class="hs-portal-check">
              <input
                type="checkbox"
                checked={drained}
                onChange={(e) => setDrained((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>Node drained &amp; powered safe</span>
            </label>
            <label class="hs-portal-check">
              <input
                type="checkbox"
                checked={esd}
                onChange={(e) => setEsd((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>ESD wrist strap grounded</span>
            </label>
            {isLiquid && (
              <label class="hs-portal-check">
                <input
                  type="checkbox"
                  checked={cduClosed}
                  onChange={(e) => setCduClosed((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>CDU quick-disconnects closed</span>
              </label>
            )}
          </fieldset>

          <button
            type="button"
            class="hs-portal-btn"
            disabled={!checklistComplete}
            onClick={() => (assignment.pulledExpectedSuffix ? oldInputRef.current?.focus() : newInputRef.current?.focus())}
            data-testid="btn-tap-to-scan"
          >
            Tap to scan serial (keyboard-wedge or manual)
          </button>

          <div class="hs-portal-field">
            <label for={`old-${assignment.slotPath}`} class="hs-label">
              Scan old GPU serial{' '}
              {assignment.pulledExpectedSuffix ? `(expected …${assignment.pulledExpectedSuffix})` : '(slot empty / optional)'}
            </label>
            <input
              ref={oldInputRef}
              id={`old-${assignment.slotPath}`}
              type="text"
              class="hs-portal-input"
              disabled={!checklistComplete || busy}
              value={oldSerial}
              autocorrect="off"
              autocapitalize="none"
              spellcheck={false}
              enterkeyhint="next"
              placeholder={assignment.pulledExpectedSuffix ? `Expected …${assignment.pulledExpectedSuffix}` : 'Optional'}
              onInput={(e) => setOldSerial((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.isComposing) {
                  e.preventDefault();
                  newInputRef.current?.focus();
                }
              }}
            />
          </div>

          <div class="hs-portal-field">
            <label for={`new-${assignment.slotPath}`} class="hs-label">
              Scan replacement serial (cage {assignment.sourceCageId ?? 'OEM'} · assigned{' '}
              {assignment.assignedSuffix ? `…${assignment.assignedSuffix}` : 'expedite'})
            </label>
            <input
              ref={newInputRef}
              id={`new-${assignment.slotPath}`}
              type="text"
              class="hs-portal-input"
              disabled={!checklistComplete || busy}
              value={newSerial}
              autocorrect="off"
              autocapitalize="none"
              spellcheck={false}
              enterkeyhint="done"
              placeholder={assignment.assignedSuffix ? `Assigned …${assignment.assignedSuffix}` : 'Replacement serial'}
              onInput={(e) => setNewSerial((e.currentTarget as HTMLInputElement).value)}
            />
          </div>

          <div class="hs-portal-btn-row">
            <button
              type="button"
              class="hs-portal-btn hs-portal-btn-ok"
              disabled={!checklistComplete || busy || !installedNorm}
              onClick={() => void executeScan('OK')}
              data-testid="btn-submit-poweron-ok"
            >
              ✓ Powered on — GPU visible
            </button>
            <button
              type="button"
              class="hs-portal-btn hs-portal-btn-warn"
              disabled={!checklistComplete || busy || !installedNorm}
              onClick={() => void executeScan('PENDING')}
              data-testid="btn-submit-poweron-pending"
            >
              Power-on pending
            </button>
            {pulledNorm && !installedNorm && (
              <button
                type="button"
                class="hs-portal-btn"
                disabled={!checklistComplete || busy}
                onClick={() => void executeScan('PENDING', true)}
                data-testid="btn-submit-pull-only"
              >
                Record pull only
              </button>
            )}
            {actions.reportException && (
              <button
                type="button"
                class="hs-portal-btn"
                disabled={busy}
                onClick={() => setExceptionMode(true)}
                data-testid="btn-open-exception"
              >
                Report exception
              </button>
            )}
          </div>
        </>
      )}
    </article>
  );
}

export function PortalCutSheetView({
  sheet,
  actions,
  simulatedNoc = false,
  retryBaseDelayMs = 400,
}: PortalCutSheetViewProps) {
  const cages = [...new Set(sheet.assignments.map((a) => a.sourceCageId ?? a.homeCageId))].join(', ');
  const maxEta = sheet.assignments.reduce((m, a) => Math.max(m, a.etaMin), 0);

  return (
    <div class="hs-portal-wrap" data-testid="portal-cutsheet-view">
      {simulatedNoc && (
        <div class="hs-portal-banner hs-portal-banner-warn" role="status" data-testid="simulated-noc-banner">
          <div class="hs-row">
            <StateGlyphSvg kind="WARN_BANG" size={14} color="currentColor" />
            <strong>Simulated (NOC)</strong>
          </div>
          <span>
            Scans executed here are cryptographically tagged <code class="hs-id">channel=NOC_SIMULATED</code> in the custody chain.
          </span>
        </div>
      )}

      <header class="hs-portal-header">
        <div class="hs-col-tight">
          <div class="hs-label">
            Remote hands cut-sheet · Cage {cages || '—'} · ETA {maxEta} min
          </div>
          <div class="hs-id">
            {sheet.jiraIssueKey ?? sheet.waveId.slice(0, 12)} · {sheet.verifiedCount} of {sheet.totalCount} verified
          </div>
        </div>
        <GuillocheSeal
          certSha256={sheet.certSha256 || '0'.repeat(64)}
          status={sheet.status === 'VERIFIED' || sheet.status === 'CLOSED' ? 'VERIFIED' : 'IDLE'}
          size="mini"
        />
      </header>

      {sheet.assignments.map((a) => (
        <PortalAssignmentCard
          key={`${a.slotPath}:${a.attempt}`}
          assignment={a}
          actions={actions}
          retryBaseDelayMs={retryBaseDelayMs}
        />
      ))}
    </div>
  );
}
