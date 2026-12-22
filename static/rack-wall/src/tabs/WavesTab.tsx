/**
 * Sheet 2/5 — Swap Waves & Signed Custody (`05_UI_UX_REALTIME_DEMO.md` v2.2 §6.5, UI-V2-11, F-15, F-19, F-20, F-21).
 *
 * Carbon Sheet upgrades:
 * - Unboxed split-pane (`.hs-tab-grid` + `.hs-tab-grid-pane`), narrow `< 900 px` wave picker.
 * - Custom `.hs-progress-track` / `.hs-progress-fill` (`useCssVars` `--hs-pct`) so `0 of 8` renders 0% fill on a visible track (fixes P1-4).
 * - Verbatim `GREEDY_BASELINE_LABEL` from `src/core/explain` (`05` §6.12).
 * - Contextual primary CTA (`Simulate remote hands` when `!jsmAvailable`, else `Verify custody chain`), destructive `Cancel wave` separated with confirm dialog.
 * - Per-row `Simulate scan` button (`P2-2`) that opens and scrolls to the NOC simulator.
 * - 96 px `GuillocheSeal size="medium"`, zero cyan outside certificate status, zero JSX `style={{}}` props.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ScanState } from '../../../../src/contracts/enums';
import type { ScanOutcomeV1 } from '../../../../src/contracts/resolvers';
import {
  cost60ToDisplayCents,
  formatCents,
  GREEDY_BASELINE_LABEL,
} from '../../../../src/core/explain';
import type {
  TabShellProps,
  WaveDetailResponse,
  WaveSummaryRow,
} from '../../../shared/apiTypes';
import { createClientRequestId, getCachedSiteUrl, invokeResolver } from '../../../shared/bridge';
import { useCssVars } from '../../../shared/domStyle';
import { CopyButton, JsonExportDialog } from '../../../shared/FallbackModals';
import { StateGlyphSvg } from '../../../shared/glyphs';
import { GuillocheSeal } from '../../../shared/GuillocheSeal';
import {
  LineageRingsSvg,
  type LineageRmaSummary,
  type LineageRingSegment,
  type LineageUnitSummary,
} from '../../../shared/LineageRingsSvg';
import {
  PortalCutSheetView,
  type PortalCutSheetAssignment,
  type PortalCutSheetData,
} from '../../../shared/PortalCutSheetView';
import { QrSvg } from '../../../shared/qrSvg';

export type { TabShellProps };

interface ChainVerifyResult {
  ok: boolean;
  waveId: string;
  verified: boolean;
  cages: Array<{
    cageId: string;
    ok: boolean;
    verifiedLegs?: number;
    headSeq?: number;
    rootSignatureStatus?: string;
    reason?: string;
  }>;
}

interface LineageResponse {
  ok: boolean;
  lineage: {
    lineage_id: string;
    root_serial: string;
    generations: number;
    rma_count_365d: number;
    lemon_level: number;
    escalation_pack_id: string | null;
  };
  units: LineageUnitSummary[];
  rmaCases: LineageRmaSummary[];
}

interface EscalationPackResponse {
  ok: boolean;
  packId: string;
  lineageId: string;
  lemonLevel: number;
  sha256: string;
  markdown: string;
  bundleJson: string;
  coverLetter?: string | null;
  coverSource?: string;
}

const WAVE_FILTER_LABELS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'ALL', label: 'All' },
  { key: 'ACTIVE', label: 'Active' },
  { key: 'PLANNED', label: 'Planned' },
  { key: 'VERIFIED', label: 'Verified' },
  { key: 'CLOSED', label: 'Closed' },
  { key: 'CANCELLED', label: 'Cancelled' },
];

function formatAge(createdAtMs: number): string {
  if (!createdAtMs) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - createdAtMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function formatWaveStatus(status: string): string {
  switch (status) {
    case 'ACTIVE':
      return 'Active';
    case 'PLANNED':
      return 'Planned';
    case 'COMMITTING':
      return 'Committing';
    case 'VERIFIED':
      return 'Verified';
    case 'CLOSED':
      return 'Closed';
    case 'CANCELLED':
      return 'Cancelled';
    default:
      return status;
  }
}

function buildPortalRequestUrl(
  jiraIssueKey: string | null,
  waveId: string,
  serviceDeskId?: string | null,
): string {
  const hostOrigin =
    getCachedSiteUrl() ??
    (typeof window !== 'undefined' && window.location && window.location.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '');
  const deskId = serviceDeskId?.trim();
  const path = jiraIssueKey
    ? deskId
      ? `/servicedesk/customer/portal/${encodeURIComponent(deskId)}/${encodeURIComponent(jiraIssueKey)}`
      : `/browse/${encodeURIComponent(jiraIssueKey)}`
    : `/hotswap/wave/${encodeURIComponent(waveId)}`;
  return hostOrigin ? `${hostOrigin}${path}` : path;
}

function ProgressBar({
  value,
  max,
  label,
  testId,
}: {
  value: number;
  max: number;
  label: string;
  testId?: string;
}) {
  const fillRef = useRef<HTMLDivElement>(null);
  const safeMax = Math.max(1, max);
  const clamped = Math.max(0, Math.min(safeMax, value));
  const pct = max > 0 ? Math.round((clamped / safeMax) * 1000) / 10 : 0;
  useCssVars(fillRef, { '--hs-pct': `${pct}%` });
  return (
    <div
      class="hs-progress-track"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={safeMax}
      aria-valuenow={clamped}
      data-testid={testId}
    >
      <div ref={fillRef} class="hs-progress-fill" data-pct={pct} />
    </div>
  );
}

export default function WavesTab({
  hall,
  opsProjectKey,
  serviceDeskId = null,
  jsmAvailable = true,
  canEdit = true,
  onNavigateToSlot,
  onRefreshFleet,
}: TabShellProps) {
  const [waves, setWaves] = useState<WaveSummaryRow[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [selectedWaveId, setSelectedWaveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<WaveDetailResponse | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [chainVerify, setChainVerify] = useState<ChainVerifyResult | null>(null);
  const [showSimulator, setShowSimulator] = useState(!jsmAvailable);
  const [printDialogOpen, setPrintDialogOpen] = useState(false);
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const [exportModal, setExportModal] = useState<{ title: string; filename: string; jsonText: string } | null>(null);

  // RMA Lineage Concentric Rings state
  const [lineageQuery, setLineageQuery] = useState('L-0007');
  const [lineageData, setLineageData] = useState<LineageResponse | null>(null);
  const [lineageError, setLineageError] = useState<string | null>(null);
  const [selectedSeg, setSelectedSeg] = useState<LineageRingSegment | null>(null);
  const [escalationPack, setEscalationPack] = useState<EscalationPackResponse | null>(null);

  const printDialogRef = useRef<HTMLDialogElement>(null);
  const cancelDialogRef = useRef<HTMLDialogElement>(null);
  const simulatorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const syncDialog = (dlg: HTMLDialogElement | null, open: boolean) => {
      if (!dlg) return;
      if (open && !dlg.open) {
        if (typeof dlg.showModal === 'function') dlg.showModal();
        else dlg.setAttribute('open', '');
      } else if (!open && dlg.open) {
        if (typeof dlg.close === 'function') dlg.close();
        else dlg.removeAttribute('open');
      }
    };
    syncDialog(printDialogRef.current, printDialogOpen);
    syncDialog(cancelDialogRef.current, cancelConfirmOpen);
  }, [printDialogOpen, cancelConfirmOpen]);

  const loadWaves = useCallback(async () => {
    setLoadingList(true);
    setError(null);
    try {
      const res = await invokeResolver<{ ok: boolean; waves: WaveSummaryRow[] }>('listWaves');
      const list = res.waves ?? [];
      setWaves(list);
      setSelectedWaveId((cur) => cur ?? (list[0]?.wave_id ?? null));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingList(false);
    }
  }, []);

  const loadWaveDetail = useCallback(async (waveId: string) => {
    setLoadingDetail(true);
    setError(null);
    setChainVerify(null);
    try {
      const res = await invokeResolver<WaveDetailResponse>('getPlan', { waveId });
      setDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  const loadLineage = useCallback(async (lineageId: string) => {
    const trimmed = lineageId.trim();
    if (!trimmed) return;
    setLineageError(null);
    setSelectedSeg(null);
    setEscalationPack(null);
    try {
      const res = await invokeResolver<LineageResponse>('getLineage', { lineageId: trimmed });
      setLineageData(res);
    } catch (err) {
      setLineageData(null);
      setLineageError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void loadWaves();
    void loadLineage('L-0007');
  }, [loadWaves, loadLineage]);

  useEffect(() => {
    if (selectedWaveId) {
      void loadWaveDetail(selectedWaveId);
    }
  }, [selectedWaveId, loadWaveDetail]);

  const filteredWaves = useMemo(
    () => (statusFilter === 'ALL' ? waves : waves.filter((w) => w.status === statusFilter)),
    [waves, statusFilter],
  );

  const runNocAction = async (label: string, fn: () => Promise<void>) => {
    setBusyAction(label);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (selectedWaveId) await loadWaveDetail(selectedWaveId);
      await loadWaves();
      onRefreshFleet?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const onVerifyChain = async () => {
    if (!selectedWaveId) return;
    setBusyAction('verify');
    setError(null);
    try {
      const res = await invokeResolver<ChainVerifyResult>('verifyWaveChain', { waveId: selectedWaveId });
      setChainVerify(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const onExportCustody = async (cageId: string) => {
    setBusyAction('export');
    try {
      const res = await invokeResolver<Record<string, unknown>>('exportCustodyBundle', { cageId });
      setExportModal({
        title: `Sealed custody bundle — ${cageId}`,
        filename: `custody-${cageId}.json`,
        jsonText: JSON.stringify(res, null, 2),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const onGenerateEscalationPack = async () => {
    if (!lineageData) return;
    setBusyAction('pack');
    setLineageError(null);
    try {
      const res = await invokeResolver<EscalationPackResponse>('getEscalationPack', {
        lineageId: lineageData.lineage.lineage_id,
      });
      setEscalationPack(res);
    } catch (err) {
      setLineageError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const openAndScrollSimulator = () => {
    setShowSimulator(true);
    setTimeout(() => {
      simulatorRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }, 40);
  };

  const latestAssignments = useMemo(() => {
    const bySlot = new Map<string, Record<string, unknown>>();
    for (const a of detail?.assignments ?? []) {
      bySlot.set(String(a.slot_path ?? ''), a);
    }
    return [...bySlot.values()];
  }, [detail]);

  const simulatorSheet = useMemo<PortalCutSheetData | null>(() => {
    if (!detail) return null;
    const mapped: PortalCutSheetAssignment[] = latestAssignments.map((a) => {
      const pulledExp = a.pulled_serial_expected ? String(a.pulled_serial_expected) : null;
      const assigned = a.assigned_serial ? String(a.assigned_serial) : null;
      return {
        slotPath: String(a.slot_path ?? ''),
        attempt: Number(a.attempt ?? 0),
        assignKind: String(a.assign_kind ?? 'SPARE'),
        scanState: String(a.scan_state ?? 'RESERVED') as ScanState,
        chassisType: String(a.chassis_type ?? 'HGX-H100-8GPU'),
        coolingClass: String(a.cooling_class ?? 'AIR'),
        homeCageId: String(a.home_cage_id ?? a.source_cage_id ?? 'SPC-A'),
        sourceCageId: a.source_cage_id ? String(a.source_cage_id) : null,
        etaMin: Number(a.eta_min ?? 15),
        pulledExpectedSuffix: pulledExp ? pulledExp.slice(-5) : null,
        assignedSuffix: assigned ? assigned.slice(-5) : null,
        installedScanned: a.installed_serial_scanned ? String(a.installed_serial_scanned) : null,
        exceptionCode: a.exception_code ? String(a.exception_code) : null,
      };
    });
    const verifiedCount = mapped.filter((m) => m.scanState === 'VERIFIED').length;
    return {
      waveId: detail.wave.wave_id,
      jiraIssueKey: detail.wave.jira_issue_key,
      status: detail.wave.status,
      certSha256: detail.wave.cert_sha256 ?? '0'.repeat(64),
      verifiedCount,
      totalCount: mapped.length,
      assignments: mapped,
    };
  }, [detail, latestAssignments]);

  const activeWave = detail?.wave ?? null;
  const assignments = detail?.assignments ?? [];
  const custodyLegs = detail?.custodyLegs ?? [];
  const retryPlans = detail?.retryPlans ?? [];
  const cageSignatures = detail?.cageSignatures ?? {};
  const verifiedTotal = latestAssignments.filter((a) => String(a.scan_state) === 'VERIFIED').length;
  const portalUrl = activeWave
    ? buildPortalRequestUrl(activeWave.jira_issue_key, activeWave.wave_id, serviceDeskId)
    : '';
  const distinctCages = useMemo(() => {
    const set = new Set<string>();
    for (const leg of custodyLegs) {
      if (leg.cage_id) set.add(String(leg.cage_id));
    }
    for (const a of assignments) {
      if (a.source_cage_id) set.add(String(a.source_cage_id));
    }
    return [...set];
  }, [custodyLegs, assignments]);

  return (
    <section class="hs-tab-grid" aria-label="Swap waves and signed custody" data-testid="waves-tab">
      {/* LEFT PANE: WAVE LIST */}
      <aside class="hs-tab-grid-pane hs-wave-rail-desktop hs-col">
        <div class="hs-row-between">
          <div class="hs-col-tight">
            <h2 class="hs-section-title">Swap waves</h2>
            <span class="hs-note">
              Hall {hall} · {opsProjectKey ?? 'Unconfigured'}
            </span>
          </div>
          <button type="button" class="hs-btn hs-btn-compact" onClick={() => void loadWaves()} disabled={loadingList}>
            Refresh
          </button>
        </div>

        <div class="hs-row-wrap" role="group" aria-label="Filter waves by status">
          {WAVE_FILTER_LABELS.map((st) => (
            <button
              key={st.key}
              type="button"
              class="hs-filter-chip"
              aria-pressed={statusFilter === st.key ? 'true' : 'false'}
              onClick={() => setStatusFilter(st.key)}
            >
              {st.label}
            </button>
          ))}
        </div>

        <p class="hs-note hs-m-0" data-testid="waves-greedy-baseline">
          {GREEDY_BASELINE_LABEL}
        </p>

        {loadingList ? (
          <div class="hs-meta">Loading swap waves…</div>
        ) : filteredWaves.length === 0 ? (
          <div class="hs-meta">No swap waves match filter {statusFilter}.</div>
        ) : (
          <div class="hs-col-tight">
            {filteredWaves.map((w) => {
              const objSavCents = cost60ToDisplayCents(Math.max(0, Number(w.greedy_obj60) - Number(w.optimal_obj60)));
              const cashSavCents = cost60ToDisplayCents(Number(w.greedy_cash60) - Number(w.optimal_cash60));
              const wVerified = Number(w.verified_count ?? 0);
              const wTotal = Math.max(0, Number(w.total_count ?? w.fault_count ?? 0));
              const isSelected = w.wave_id === selectedWaveId;
              const chipCls =
                w.status === 'VERIFIED' || w.status === 'CLOSED'
                  ? 'hs-chip-ok'
                  : w.status === 'PLANNED' || w.status === 'COMMITTING'
                    ? 'hs-chip-warn'
                    : '';
              return (
                <button
                  key={w.wave_id}
                  type="button"
                  class="hs-wave-item"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => setSelectedWaveId(w.wave_id)}
                  data-testid={`wave-row-${w.wave_id}`}
                >
                  <div class="hs-row-between">
                    <span class="hs-id">{w.jira_issue_key ?? w.wave_id.slice(0, 12)}</span>
                    <span class={`hs-chip ${chipCls}`}>{formatWaveStatus(w.status)}</span>
                  </div>
                  <span class="hs-note">
                    {w.fault_count} faults · {wVerified} of {wTotal} verified · {formatAge(w.created_at)}
                  </span>
                  <ProgressBar
                    value={wVerified}
                    max={wTotal}
                    label={`Wave ${w.jira_issue_key ?? w.wave_id} verified progress`}
                  />
                  <span class="hs-note hs-mono">
                    Modeled {formatCents(objSavCents)} ·{' '}
                    {cashSavCents < 0
                      ? `Cash +${formatCents(Math.abs(cashSavCents))}`
                      : `Cash ${formatCents(cashSavCents)}`}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </aside>

      {/* RIGHT PANE: WAVE DETAIL + PRINTABLE QR CUT-SHEET + CUSTODY TIMELINE + SIMULATOR + LINEAGE RINGS */}
      <div class="hs-tab-grid-pane hs-col-lg">
        {/* Narrow viewport wave picker (< 900px) */}
        <div class="hs-wave-picker-narrow hs-row-between">
          <label for="hs-wave-picker-select" class="hs-label">
            Wave
          </label>
          <select
            id="hs-wave-picker-select"
            class="hs-select hs-flex-1"
            value={selectedWaveId ?? ''}
            onChange={(e) => setSelectedWaveId((e.currentTarget as HTMLSelectElement).value || null)}
          >
            {filteredWaves.map((w) => (
              <option key={w.wave_id} value={w.wave_id}>
                {w.jira_issue_key ?? w.wave_id.slice(0, 12)} · {formatWaveStatus(w.status)} ({w.verified_count ?? 0}/
                {w.total_count ?? w.fault_count})
              </option>
            ))}
          </select>
        </div>

        {error && (
          <div class="hs-portal-banner hs-portal-banner-fault" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div class="hs-portal-banner hs-portal-banner-ok" role="status">
            {notice}
          </div>
        )}

        {loadingDetail && <div class="hs-meta">Loading wave details…</div>}

        {!loadingDetail && !activeWave && (
          <div class="hs-section">
            <h2 class="hs-section-title">No swap wave selected</h2>
            <p class="hs-lead">Plan and commit a swap wave from the Rack wall to track custody and remote hands here.</p>
          </div>
        )}

        {activeWave && (
          <>
            {/* Wave Hero & Actions */}
            <div class="hs-section">
              <div class="hs-row-between hs-row-start">
                <div class="hs-col-tight hs-flex-1">
                  <div class="hs-row-wrap">
                    <h2 class="hs-title">
                      {activeWave.jira_issue_key ? `Swap wave ${activeWave.jira_issue_key}` : 'Swap wave'}
                    </h2>
                    <span class="hs-chip">{formatWaveStatus(activeWave.status)}</span>
                  </div>
                  <div class="hs-figure">
                    {verifiedTotal} of {latestAssignments.length} swaps verified
                  </div>
                  <div class="hs-note">
                    <span class="hs-id">{activeWave.wave_id}</span> ·{' '}
                    {Number(activeWave.cert_verified) === 1
                      ? `Optimal ✓ ${formatCents(cost60ToDisplayCents(activeWave.optimal_obj60))} vs Greedy ${formatCents(cost60ToDisplayCents(activeWave.greedy_obj60))} · Dual certificate verified (${activeWave.max_violation} violations)`
                      : `Planned ${formatCents(cost60ToDisplayCents(activeWave.optimal_obj60))} vs Greedy ${formatCents(cost60ToDisplayCents(activeWave.greedy_obj60))} · Certificate pending`}
                  </div>
                </div>
                <GuillocheSeal
                  certSha256={activeWave.cert_sha256 ?? '0'.repeat(64)}
                  status={Number(activeWave.cert_verified) === 1 ? 'VERIFIED' : 'IDLE'}
                  size="medium"
                />
              </div>

              <ProgressBar
                value={verifiedTotal}
                max={latestAssignments.length}
                label="Wave verification progress"
                testId="wave-progress-bar"
              />

              <div class="hs-row-wrap hs-no-print">
                {!jsmAvailable ? (
                  <>
                    <button
                      type="button"
                      class="hs-btn hs-btn-primary"
                      aria-pressed={showSimulator ? 'true' : 'false'}
                      onClick={() => {
                        if (showSimulator) setShowSimulator(false);
                        else openAndScrollSimulator();
                      }}
                      data-testid="btn-toggle-noc-simulator"
                    >
                      {showSimulator ? 'Hide simulator' : 'Simulate remote hands'}
                    </button>
                    <button
                      type="button"
                      class="hs-btn"
                      disabled={busyAction !== null}
                      onClick={() => void onVerifyChain()}
                      data-testid="btn-verify-wave-chain"
                    >
                      {busyAction === 'verify' ? 'Verifying…' : 'Verify custody chain'}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      class="hs-btn hs-btn-primary"
                      disabled={busyAction !== null}
                      onClick={() => void onVerifyChain()}
                      data-testid="btn-verify-wave-chain"
                    >
                      {busyAction === 'verify' ? 'Verifying…' : 'Verify custody chain'}
                    </button>
                    <button
                      type="button"
                      class={`hs-btn ${showSimulator ? 'hs-btn-active' : ''}`}
                      aria-pressed={showSimulator ? 'true' : 'false'}
                      onClick={() => {
                        if (showSimulator) setShowSimulator(false);
                        else openAndScrollSimulator();
                      }}
                      data-testid="btn-toggle-noc-simulator"
                    >
                      {showSimulator ? 'Hide simulator' : 'Simulate remote hands'}
                    </button>
                  </>
                )}

                <button
                  type="button"
                  class="hs-btn"
                  onClick={() => setPrintDialogOpen(true)}
                >
                  Print cut-sheet
                </button>
                {distinctCages[0] && (
                  <button
                    type="button"
                    class="hs-btn"
                    disabled={busyAction !== null}
                    onClick={() => void onExportCustody(distinctCages[0]!)}
                  >
                    Export bundle ({distinctCages[0]})
                  </button>
                )}
                {canEdit && activeWave.status === 'COMMITTING' && (
                  <button
                    type="button"
                    class="hs-btn hs-btn-primary"
                    disabled={busyAction !== null}
                    data-testid="btn-retry-commit-wave"
                    onClick={() =>
                      void runNocAction('retry-commit', async () => {
                        const res = await invokeResolver<{ jiraIssueKey?: string; jsmTier?: string }>('commitWave', {
                          waveId: activeWave.wave_id,
                          planDigest: activeWave.plan_digest ?? '',
                          idempotencyKey: createClientRequestId('commit-retry'),
                        });
                        setNotice(
                          `Wave committed (${res.jiraIssueKey ?? 'Jira issue created'} · tier ${res.jsmTier ?? 'J0'}).`,
                        );
                      })
                    }
                  >
                    {busyAction === 'retry-commit' ? 'Committing…' : 'Retry commit'}
                  </button>
                )}
                {canEdit && (activeWave.status === 'PLANNED' || activeWave.status === 'ACTIVE') && (
                  <button
                    type="button"
                    class="hs-btn hs-btn-danger hs-btn-end"
                    disabled={busyAction !== null}
                    onClick={() => setCancelConfirmOpen(true)}
                    data-testid="btn-cancel-wave"
                  >
                    Cancel wave
                  </button>
                )}
              </div>

              {chainVerify && (
                <div
                  class={`hs-portal-banner ${chainVerify.verified ? 'hs-portal-banner-ok' : 'hs-portal-banner-fault'}`}
                  role="status"
                  data-testid="chain-verify-result"
                >
                  <strong>
                    Custody chain verification (incl. LP(channel)):{' '}
                    {chainVerify.verified ? 'Verified ✓' : 'Integrity alert'}
                  </strong>
                  <div class="hs-row-wrap">
                    {chainVerify.cages.map((c) => (
                      <span key={c.cageId} class="hs-id">
                        {c.cageId}: {c.ok ? 'OK' : 'Failed'} · {c.verifiedLegs ?? 0} legs · head #{c.headSeq ?? 0} ·{' '}
                        {c.rootSignatureStatus ?? '—'}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Assignments Table with Live Scan States & NOC Actions */}
            <div class="hs-section">
              <h3 class="hs-section-title">Assignments ({assignments.length})</h3>
              <div class="hs-scroll-x">
                <table class="hs-table hs-table-dense">
                  <thead>
                    <tr>
                      <th scope="col">Slot</th>
                      <th scope="col">Attempt</th>
                      <th scope="col">Cage</th>
                      <th scope="col">Assigned / scanned</th>
                      <th scope="col">State</th>
                      <th scope="col" class="hs-no-print">
                        Action
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {assignments.map((a, idx) => {
                      const slotPath = String(a.slot_path ?? '');
                      const scanState = String(a.scan_state ?? '');
                      const excCode = a.exception_code ? String(a.exception_code) : null;
                      const attemptNum = Number(a.attempt ?? 0);
                      const retryPlan = retryPlans.find(
                        (r) => String(r.slot_path) === slotPath && Number(r.for_attempt) === attemptNum + 1,
                      );
                      const canSimRow =
                        scanState === 'RESERVED' ||
                        scanState === 'PULLED_SCANNED' ||
                        scanState === 'INSTALLED_SCANNED';
                      return (
                        <tr key={`${slotPath}:${idx}`}>
                          <td class="hs-nowrap">
                            <button
                              type="button"
                              class="hs-btn hs-btn-compact hs-mono"
                              onClick={() => onNavigateToSlot?.(slotPath)}
                            >
                              {slotPath}
                            </button>
                          </td>
                          <td class="hs-id hs-nowrap">
                            #{attemptNum} · {String(a.assign_kind ?? '')}
                          </td>
                          <td class="hs-id hs-nowrap">{String(a.source_cage_id ?? 'OEM')}</td>
                          <td class="hs-id">
                            {String(a.assigned_serial ?? 'Expedite')}
                            {a.installed_serial_scanned ? ` → ${String(a.installed_serial_scanned)}` : ''}
                          </td>
                          <td>
                            <span
                              class={`hs-chip ${
                                scanState === 'VERIFIED'
                                  ? 'hs-chip-ok'
                                  : scanState === 'INSTALLED_SCANNED' || excCode === 'SUBSTITUTION_CROSS_CAGE'
                                    ? 'hs-chip-warn'
                                    : scanState === 'FAILED_DOA' || scanState === 'EXCEPTION'
                                      ? 'hs-chip-fault'
                                      : ''
                              }`}
                            >
                              {scanState}
                            </span>
                          </td>
                          <td class="hs-no-print">
                            <div class="hs-row-wrap">
                              {canEdit && scanState === 'INSTALLED_SCANNED' && (
                                <button
                                  type="button"
                                  class="hs-btn hs-btn-compact hs-btn-verified"
                                  disabled={busyAction !== null}
                                  onClick={() =>
                                    void runNocAction('poweron', async () => {
                                      await invokeResolver('confirmPowerOn', {
                                        waveId: activeWave.wave_id,
                                        slotPath,
                                        clientRequestId: createClientRequestId('nocpwr'),
                                      });
                                      setNotice(`Confirmed power-on for ${slotPath}.`);
                                    })
                                  }
                                >
                                  Confirm power-on
                                </button>
                              )}
                              {canEdit && excCode === 'SUBSTITUTION_CROSS_CAGE' && (
                                <button
                                  type="button"
                                  class="hs-btn hs-btn-compact hs-btn-primary"
                                  disabled={busyAction !== null}
                                  onClick={() =>
                                    void runNocAction('sub', async () => {
                                      await invokeResolver('approveSubstitution', {
                                        waveId: activeWave.wave_id,
                                        slotPath,
                                        clientRequestId: createClientRequestId('sub'),
                                      });
                                      setNotice(`Approved cross-cage substitution for ${slotPath}.`);
                                    })
                                  }
                                >
                                  Approve substitution
                                </button>
                              )}
                              {canEdit &&
                                (scanState === 'FAILED_DOA' || scanState === 'EXPEDITE_PENDING') &&
                                retryPlan && (
                                  <button
                                    type="button"
                                    class="hs-btn hs-btn-compact hs-btn-primary"
                                    disabled={busyAction !== null}
                                    onClick={() =>
                                      void runNocAction('retry', async () => {
                                        await invokeResolver('reserveSpare', {
                                          waveId: activeWave.wave_id,
                                          slotPath,
                                          planDigest: String(retryPlan.plan_digest),
                                          clientRequestId: createClientRequestId('resv'),
                                        });
                                        setNotice(`Reserved retry spare for ${slotPath}.`);
                                      })
                                    }
                                  >
                                    Reserve retry spare
                                  </button>
                                )}
                              {canSimRow && (
                                <button
                                  type="button"
                                  class="hs-btn hs-btn-compact"
                                  onClick={openAndScrollSimulator}
                                  data-testid={`btn-sim-scan-${slotPath}`}
                                >
                                  Simulate scan
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* In-App Remote-Hands Simulator (`NOC_SIMULATED`, `05` §6.5) */}
            {showSimulator && simulatorSheet && (
              <div ref={simulatorRef} class="hs-section hs-no-print" data-testid="noc-simulator-panel">
                <h3 class="hs-section-title">Remote-hands simulator (NOC)</h3>
                <PortalCutSheetView
                  sheet={simulatorSheet}
                  simulatedNoc
                  actions={{
                    submitScan: async (sub) =>
                      invokeResolver<ScanOutcomeV1 & { ok?: boolean }>('simulatePortalScan', {
                        waveId: activeWave.wave_id,
                        submission: sub,
                      }),
                    confirmPowerOn: async ({ slotPath, clientRequestId }) =>
                      invokeResolver<{ verified: boolean; waveVerified: boolean }>('confirmPowerOn', {
                        waveId: activeWave.wave_id,
                        slotPath,
                        clientRequestId,
                      }),
                    onRefresh: async () => {
                      await loadWaveDetail(activeWave.wave_id);
                      await loadWaves();
                      onRefreshFleet?.();
                    },
                  }}
                />
              </div>
            )}

            {/* Printable Cut-Sheet Preview with Client-Side Bundled QR SVG */}
            <div class="hs-section" data-testid="printable-cutsheet-preview">
              <h3 class="hs-section-title">Printable cut-sheet and QR</h3>
              <div class="hs-row-start">
                <div class="hs-qr-plate" data-testid="cutsheet-qr-box">
                  <QrSvg
                    value={portalUrl}
                    size={104}
                    label={`Portal cut-sheet QR for ${activeWave.jira_issue_key ?? activeWave.wave_id}`}
                  />
                </div>
                <div class="hs-col-tight hs-flex-1">
                  <span class="hs-label">Portal cut-sheet URL</span>
                  <span class="hs-id hs-break-all">{portalUrl}</span>
                  <div class="hs-row-wrap hs-no-print hs-mt-1">
                    <CopyButton value={portalUrl} label="Copy portal URL" compact />
                    <span class="hs-note">ISO/IEC 18004 ECC-M · Generated in browser</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Signed Custody Timeline */}
            <div class="hs-section" data-testid="custody-timeline">
              <h3 class="hs-section-title">Signed custody timeline ({custodyLegs.length} legs)</h3>
              {custodyLegs.length === 0 ? (
                <div class="hs-meta">No custody legs recorded yet for this wave.</div>
              ) : (
                <div class="hs-scroll-x">
                  <table class="hs-table hs-table-dense">
                    <thead>
                      <tr>
                        <th scope="col">Cage · seq</th>
                        <th scope="col">Event</th>
                        <th scope="col">Serial · location · Δ</th>
                        <th scope="col">Channel</th>
                        <th scope="col">Signature</th>
                        <th scope="col">Entry hash</th>
                      </tr>
                    </thead>
                    <tbody>
                      {custodyLegs.map((leg, i) => {
                        const cid = String(leg.cage_id ?? '');
                        const ch = String(leg.channel ?? 'UI');
                        const delta = Number(leg.delta ?? 0);
                        const isSim = ch === 'NOC_SIMULATED';
                        const isPortal = ch === 'PORTAL';
                        const sig = cageSignatures[cid];
                        return (
                          <tr key={`${cid}:${String(leg.seq)}:${i}`}>
                            <td class="hs-id hs-nowrap">
                              {cid} #{String(leg.seq ?? '')}
                            </td>
                            <td class="hs-id">{String(leg.event_type ?? '')}</td>
                            <td class="hs-id">
                              {String(leg.serial ?? '')} · {String(leg.loc_ref ?? '')}{' '}
                              <strong class={delta >= 0 ? 'hs-text-ok' : 'hs-text-fault'}>
                                {delta >= 0 ? `+${delta}` : `${delta}`}
                              </strong>
                            </td>
                            <td>
                              <span
                                class={`hs-chip ${isSim ? 'hs-chip-warn' : isPortal ? 'hs-chip-ok' : ''}`}
                                data-channel={ch}
                                data-testid={`custody-channel-${ch}`}
                              >
                                {isSim && <StateGlyphSvg kind="WARN_BANG" size={10} color="var(--hs-warn)" />}
                                {isPortal && <StateGlyphSvg kind="VERIFIED_CHECK" size={10} color="var(--hs-verified)" />}
                                {ch}
                              </span>
                            </td>
                            <td>
                              <span
                                class={`hs-chip ${sig?.signed ? 'hs-chip-ok' : 'hs-chip-warn'}`}
                                data-testid={`custody-sig-${cid}`}
                              >
                                {sig?.signed ? `Signed (${sig.keyId})` : 'Unsigned'}
                              </span>
                            </td>
                            <td class="hs-id">{String(leg.entry_hash ?? '').slice(0, 12)}…</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}

        {/* RMA Lineage Concentric Rings & Lemon Escalation Pack */}
        <div class="hs-section hs-no-print" data-testid="waves-lineage-section">
          <div class="hs-row-between hs-row-wrap">
            <h3 class="hs-section-title">RMA lineage and repeat-failure escalation</h3>
            <form
              class="hs-row-wrap"
              onSubmit={(e) => {
                e.preventDefault();
                void loadLineage(lineageQuery);
              }}
            >
              <label for="hs-lineage-input" class="hs-label">
                Lineage ID
              </label>
              <input
                id="hs-lineage-input"
                type="text"
                class="hs-input hs-input-sm"
                value={lineageQuery}
                onInput={(e) => setLineageQuery((e.currentTarget as HTMLInputElement).value)}
              />
              <button type="submit" class="hs-btn hs-btn-compact">
                Load
              </button>
              {lineageData && (
                <button
                  type="button"
                  class="hs-btn hs-btn-compact hs-btn-primary"
                  disabled={busyAction !== null}
                  onClick={() => void onGenerateEscalationPack()}
                  data-testid="btn-generate-escalation-pack"
                >
                  Generate escalation pack
                </button>
              )}
            </form>
          </div>

          {lineageError && <div class="hs-meta hs-text-fault">{lineageError}</div>}

          {lineageData && (
            <div class="hs-row-start hs-row-wrap">
              <LineageRingsSvg
                lineageId={lineageData.lineage.lineage_id}
                lemonLevel={Number(lineageData.lineage.lemon_level)}
                units={lineageData.units}
                rmaCases={lineageData.rmaCases}
                selectedSegmentId={selectedSeg?.id ?? null}
                onSelectSegment={(seg) => setSelectedSeg(seg)}
              />
              <div class="hs-col hs-flex-1">
                <dl class="hs-explain-kv">
                  <dt>Root serial</dt>
                  <dd>{lineageData.lineage.root_serial}</dd>
                  <dt>Generations</dt>
                  <dd>{lineageData.lineage.generations}</dd>
                  <dt>RMAs (365d)</dt>
                  <dd>{lineageData.lineage.rma_count_365d}</dd>
                  <dt>Repeat-failure status</dt>
                  <dd>
                    {Number(lineageData.lineage.lemon_level) >= 2
                      ? `Lemon ×${lineageData.lineage.lemon_level}`
                      : 'Standard'}
                  </dd>
                </dl>

                {selectedSeg && (
                  <div class="hs-portal-section" data-testid="lineage-segment-evidence">
                    <div class="hs-label">
                      Segment evidence · Gen {selectedSeg.generation} · {selectedSeg.phase}
                    </div>
                    <div class="hs-id">{selectedSeg.evidence}</div>
                  </div>
                )}

                {escalationPack && (
                  <div class="hs-portal-section" data-testid="escalation-pack-preview">
                    <div class="hs-row-between hs-row-wrap">
                      <strong class="hs-label hs-ink-1">
                        Escalation pack · Lemon ×{escalationPack.lemonLevel}
                      </strong>
                      <div class="hs-row">
                        <CopyButton value={escalationPack.sha256} label="Copy SHA" compact />
                        <button
                          type="button"
                          class="hs-btn hs-btn-compact"
                          onClick={() =>
                            setExportModal({
                              title: `Lemon escalation pack — ${escalationPack.lineageId}`,
                              filename: `escalation-${escalationPack.lineageId}.json`,
                              jsonText: escalationPack.bundleJson,
                            })
                          }
                        >
                          Export JSON
                        </button>
                      </div>
                    </div>
                    <div class="hs-note hs-mono hs-break-all">sha256 {escalationPack.sha256}</div>
                    <pre class="hs-code-block hs-scroll-y-md">{escalationPack.markdown}</pre>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Cancel Wave Confirmation Dialog */}
      {cancelConfirmOpen && activeWave && (
        <dialog
          ref={cancelDialogRef}
          class="hs-dialog"
          aria-labelledby="hs-cancel-wave-title"
          onCancel={(e) => {
            e.preventDefault();
            setCancelConfirmOpen(false);
          }}
        >
          <div class="hs-dialog-head">
            <h2 id="hs-cancel-wave-title" class="hs-section-title">
              Cancel swap wave {activeWave.jira_issue_key ?? activeWave.wave_id.slice(0, 12)}?
            </h2>
            <button type="button" class="hs-btn hs-btn-compact" onClick={() => setCancelConfirmOpen(false)}>
              Keep wave
            </button>
          </div>
          <div class="hs-dialog-body hs-col">
            <p class="hs-lead">
              Cancelling releases reserved spares back to their cages and unclaims open faulted slots so they can be
              re-planned. Verified swaps remain recorded in custody.
            </p>
            <div class="hs-row hs-btn-end">
              <button type="button" class="hs-btn" onClick={() => setCancelConfirmOpen(false)}>
                Keep wave
              </button>
              <button
                type="button"
                class="hs-btn hs-btn-danger"
                disabled={busyAction !== null}
                data-testid="btn-confirm-cancel-wave"
                onClick={() => {
                  setCancelConfirmOpen(false);
                  void runNocAction('cancel', async () => {
                    await invokeResolver('cancelWave', {
                      waveId: activeWave.wave_id,
                      clientRequestId: createClientRequestId('cancel'),
                    });
                    setNotice(`Wave ${activeWave.wave_id.slice(0, 10)} cancelled.`);
                  });
                }}
              >
                Cancel wave
              </button>
            </div>
          </div>
        </dialog>
      )}

      {/* Sandbox-Safe Print Cut-Sheet Dialog Fallback */}
      {printDialogOpen && activeWave && (
        <dialog
          ref={printDialogRef}
          class="hs-dialog"
          aria-labelledby="hs-print-cutsheet-title"
          onCancel={(e) => {
            e.preventDefault();
            setPrintDialogOpen(false);
          }}
        >
          <div class="hs-dialog-head">
            <h2 id="hs-print-cutsheet-title" class="hs-section-title">
              Printable cut-sheet — {activeWave.jira_issue_key ?? activeWave.wave_id}
            </h2>
            <div class="hs-row">
              <button
                type="button"
                class="hs-btn hs-btn-primary hs-btn-compact"
                onClick={() => {
                  try {
                    window.print();
                  } catch {
                    // Iframe sandbox fallback: user can copy cut-sheet or print dialog directly
                  }
                }}
              >
                Print
              </button>
              <button type="button" class="hs-btn hs-btn-compact" onClick={() => setPrintDialogOpen(false)}>
                Close
              </button>
            </div>
          </div>
          <div class="hs-dialog-body hs-col">
            <div class="hs-row-start">
              <div class="hs-qr-plate">
                <QrSvg value={portalUrl} size={116} />
              </div>
              <div class="hs-col-tight hs-id hs-break-all">
                <div>Wave: {activeWave.wave_id}</div>
                <div>Jira: {activeWave.jira_issue_key ?? 'Uncommitted'}</div>
                <div>URL: {portalUrl}</div>
              </div>
            </div>
            <table class="hs-table hs-table-dense">
              <thead>
                <tr>
                  <th scope="col">Slot</th>
                  <th scope="col">Cage</th>
                  <th scope="col">Assigned spare</th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                {latestAssignments.map((a, i) => (
                  <tr key={i}>
                    <td class="hs-id hs-nowrap">{String(a.slot_path ?? '')}</td>
                    <td class="hs-id hs-nowrap">{String(a.source_cage_id ?? 'OEM')}</td>
                    <td class="hs-id">{String(a.assigned_serial ?? 'Expedite')}</td>
                    <td class="hs-id">{String(a.scan_state ?? '')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </dialog>
      )}

      {exportModal && (
        <JsonExportDialog
          open
          title={exportModal.title}
          filename={exportModal.filename}
          jsonText={exportModal.jsonText}
          onClose={() => setExportModal(null)}
        />
      )}
    </section>
  );
}
