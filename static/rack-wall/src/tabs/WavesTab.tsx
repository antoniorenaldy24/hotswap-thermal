/**
 * Sheet 2/5 — Waves & Signed Custody Tab (`05_UI_UX_REALTIME_DEMO.md` §6.5, F-15, F-19, F-20, F-21).
 *
 * Includes:
 * - Wave list with status chips, faults, objective & cash savings (with Greedy baseline definition), Jira key, age, progress bar
 * - Wave detail with live scan states, NOC actions (`confirmPowerOn`, `approveSubstitution`, `reserveSpare`, `cancelWave`)
 * - Printable Cut-Sheet preview with client-side ISO/IEC 18004 QR SVG (`qrcode-generator`, zero egress) + sandbox-safe print fallback
 * - Signed Custody Timeline with distinct hashed `channel` badge (`PORTAL` vs `NOC_SIMULATED`) & "Verify chain for this wave"
 * - In-app Remote-Hands Simulator (`PortalCutSheetView`, `simulatedNoc=true`, auto-shown when `!jsmAvailable`)
 * - RMA Lineage Concentric Rings SVG (`LineageRingsSvg`) with clickable segment evidence + "Generate escalation pack" preview
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ScanState } from '../../../../src/contracts/enums';
import type { ScanOutcomeV1 } from '../../../../src/contracts/resolvers';
import { cost60ToDisplayCents, formatCents } from '../../../../src/core/explain';
import type {
  TabShellProps,
  WaveDetailResponse,
  WaveSummaryRow,
} from '../../../shared/apiTypes';
import { createClientRequestId, getCachedSiteUrl, invokeResolver } from '../../../shared/bridge';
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

const GREEDY_BASELINE_DEFINITION =
  'Greedy baseline = per-slot nearest-compatible spare in fault order (deterministic tie-break).';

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

function buildPortalRequestUrl(jiraIssueKey: string | null, waveId: string): string {
  const hostOrigin =
    getCachedSiteUrl() ??
    (typeof window !== 'undefined' && window.location && window.location.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '');
  const path = jiraIssueKey
    ? `/servicedesk/customer/portal/1/${encodeURIComponent(jiraIssueKey)}`
    : `/hotswap/wave/${encodeURIComponent(waveId)}`;
  return hostOrigin ? `${hostOrigin}${path}` : path;
}

export default function WavesTab({
  hall,
  opsProjectKey,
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
  const [exportModal, setExportModal] = useState<{ title: string; filename: string; jsonText: string } | null>(null);

  // RMA Lineage Concentric Rings state
  const [lineageQuery, setLineageQuery] = useState('L-0007');
  const [lineageData, setLineageData] = useState<LineageResponse | null>(null);
  const [lineageError, setLineageError] = useState<string | null>(null);
  const [selectedSeg, setSelectedSeg] = useState<LineageRingSegment | null>(null);
  const [escalationPack, setEscalationPack] = useState<EscalationPackResponse | null>(null);

  const printDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = printDialogRef.current;
    if (!dlg) return;
    if (printDialogOpen && !dlg.open) {
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    } else if (!printDialogOpen && dlg.open) {
      dlg.close();
    }
  }, [printDialogOpen]);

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
        title: `Sealed Custody Bundle — Cage ${cageId}`,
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
  const portalUrl = activeWave ? buildPortalRequestUrl(activeWave.jira_issue_key, activeWave.wave_id) : '';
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
    <section class="hs-tab-grid" aria-label="Waves and Signed Custody" data-testid="waves-tab">
      {/* LEFT PANE: WAVE LIST */}
      <aside class="hs-section" style={{ display: 'flex', flexDirection: 'column', gap: '8px', alignSelf: 'start' }}>
        <div class="hs-banner">
          <div>
            <div class="hs-meta">SHEET 2/5 · SWAP WAVES</div>
            <div class="hs-mono" style={{ fontSize: '12px', fontWeight: 600 }}>
              HALL {hall} · OPS {opsProjectKey ?? '—'}
            </div>
          </div>
          <button type="button" class="hs-btn" onClick={() => void loadWaves()} disabled={loadingList}>
            Refresh
          </button>
        </div>

        <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
          {['ALL', 'ACTIVE', 'PLANNED', 'VERIFIED', 'CLOSED', 'CANCELLED'].map((st) => (
            <button
              key={st}
              type="button"
              class="hs-filter-chip"
              aria-pressed={statusFilter === st ? 'true' : 'false'}
              onClick={() => setStatusFilter(st)}
            >
              {st}
            </button>
          ))}
        </div>

        <div class="hs-meta" data-testid="waves-greedy-baseline">
          {GREEDY_BASELINE_DEFINITION}
        </div>

        {loadingList ? (
          <div class="hs-meta">Loading swap waves…</div>
        ) : filteredWaves.length === 0 ? (
          <div class="hs-meta">No swap waves match filter {statusFilter}.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {filteredWaves.map((w) => {
              const objSavCents = cost60ToDisplayCents(Math.max(0, Number(w.greedy_obj60) - Number(w.optimal_obj60)));
              const cashSavCents = cost60ToDisplayCents(Number(w.greedy_cash60) - Number(w.optimal_cash60));
              const wVerified = Number(w.verified_count ?? 0);
              const wTotal = Math.max(0, Number(w.total_count ?? w.fault_count ?? 0));
              const isSelected = w.wave_id === selectedWaveId;
              const chipCls =
                w.status === 'VERIFIED' || w.status === 'CLOSED'
                  ? 'hs-chip-ok'
                  : w.status === 'ACTIVE'
                    ? 'hs-chip-opt'
                    : w.status === 'PLANNED'
                      ? 'hs-chip-warn'
                      : '';
              return (
                <button
                  key={w.wave_id}
                  type="button"
                  onClick={() => setSelectedWaveId(w.wave_id)}
                  data-testid={`wave-row-${w.wave_id}`}
                  style={{
                    textAlign: 'start',
                    padding: '8px',
                    background: isSelected ? 'var(--hs-bg-2)' : 'var(--hs-bg-0)',
                    border: `1px solid ${isSelected ? 'var(--hs-optimal)' : 'var(--hs-line)'}`,
                    color: 'var(--hs-text-1)',
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                    <span class="hs-mono" style={{ fontSize: '11px', fontWeight: 600 }}>
                      {w.jira_issue_key ?? w.wave_id.slice(0, 12)}
                    </span>
                    <span class={`hs-chip ${chipCls}`}>{w.status}</span>
                  </div>
                  <div class="hs-meta">
                    FAULTS {w.fault_count} · {wVerified}/{wTotal} VERIFIED · AGE {formatAge(w.created_at)}
                  </div>
                  <progress
                    max={Math.max(1, wTotal)}
                    value={wVerified}
                    aria-label={`Wave ${w.jira_issue_key ?? w.wave_id} verified progress`}
                    style={{ width: '100%', height: '4px' }}
                  />
                  <div class="hs-mono" style={{ fontSize: '11px', color: 'var(--hs-verified)' }}>
                    OBJ SAV {formatCents(objSavCents)} · CASH SAV {cashSavCents < 0 ? `-${formatCents(Math.abs(cashSavCents))}` : formatCents(cashSavCents)}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </aside>

      {/* RIGHT PANE: WAVE DETAIL + PRINTABLE QR CUT-SHEET + CUSTODY TIMELINE + SIMULATOR + LINEAGE RINGS */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', minInlineSize: 0 }}>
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

        {activeWave && (
          <>
            {/* Wave Header & Actions */}
            <div class="hs-section" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div class="hs-banner">
                <div>
                  <div class="hs-meta">
                    WAVE {activeWave.wave_id} · JIRA {activeWave.jira_issue_key ?? 'UNCOMMITTED'}
                  </div>
                  <div class="hs-mono" style={{ fontSize: '14px', fontWeight: 600 }}>
                    {activeWave.status} · {verifiedTotal}/{latestAssignments.length} VERIFIED
                  </div>
                  <div class="hs-meta">
                    Optimal {formatCents(cost60ToDisplayCents(activeWave.optimal_obj60))} vs Greedy{' '}
                    {formatCents(cost60ToDisplayCents(activeWave.greedy_obj60))} ·{' '}
                    {Number(activeWave.cert_verified) === 1
                      ? `Dual cert VERIFIED (${activeWave.max_violation} violations)`
                      : 'Cert pending'}
                  </div>
                </div>
                <GuillocheSeal
                  certSha256={activeWave.cert_sha256 ?? '0'.repeat(64)}
                  status={Number(activeWave.cert_verified) === 1 ? 'VERIFIED' : 'IDLE'}
                  size="mini"
                />
              </div>

              <progress
                max={Math.max(1, latestAssignments.length)}
                value={verifiedTotal}
                aria-label="Wave verification progress"
                style={{ width: '100%', height: '6px' }}
              />

              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }} class="hs-no-print">
                <button
                  type="button"
                  class="hs-btn hs-btn-primary"
                  disabled={busyAction !== null}
                  onClick={() => void onVerifyChain()}
                  data-testid="btn-verify-wave-chain"
                >
                  {busyAction === 'verify' ? 'Verifying…' : 'Verify chain for this wave'}
                </button>
                <button
                  type="button"
                  class="hs-btn"
                  onClick={() => {
                    try {
                      if (typeof window.print === 'function') window.print();
                      else setPrintDialogOpen(true);
                    } catch {
                      setPrintDialogOpen(true);
                    }
                  }}
                >
                  Print Cut-Sheet
                </button>
                <button type="button" class="hs-btn" onClick={() => setPrintDialogOpen(true)}>
                  Cut-Sheet Preview
                </button>
                {distinctCages[0] && (
                  <button
                    type="button"
                    class="hs-btn"
                    disabled={busyAction !== null}
                    onClick={() => void onExportCustody(distinctCages[0]!)}
                  >
                    Export Sealed Bundle ({distinctCages[0]})
                  </button>
                )}
                <button
                  type="button"
                  class={`hs-btn ${showSimulator ? 'hs-btn-active' : ''}`}
                  aria-pressed={showSimulator ? 'true' : 'false'}
                  onClick={() => setShowSimulator((v) => !v)}
                  data-testid="btn-toggle-noc-simulator"
                >
                  {showSimulator ? 'Hide NOC Simulator' : 'Remote-Hands Simulator (NOC)'}
                </button>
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
                          clientRequestId: createClientRequestId('commit-retry'),
                        });
                        setNotice(
                          `Wave committed live (${res.jiraIssueKey ?? 'Jira issue created'} · tier ${res.jsmTier ?? 'J0'}).`,
                        );
                      })
                    }
                  >
                    {busyAction === 'retry-commit' ? 'Committing…' : 'Retry Commit (Jira/JSM)'}
                  </button>
                )}
                {canEdit && (activeWave.status === 'PLANNED' || activeWave.status === 'ACTIVE') && (
                  <button
                    type="button"
                    class="hs-btn hs-btn-danger"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runNocAction('cancel', async () => {
                        await invokeResolver('cancelWave', {
                          waveId: activeWave.wave_id,
                          clientRequestId: createClientRequestId('cancel'),
                        });
                        setNotice(`Wave ${activeWave.wave_id.slice(0, 10)} cancelled.`);
                      })
                    }
                  >
                    Cancel Wave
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
                    Custody Chain Verification (incl. LP(channel)):{' '}
                    {chainVerify.verified ? 'VALID ✓' : 'INTEGRITY ALERT'}
                  </strong>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    {chainVerify.cages.map((c) => (
                      <span key={c.cageId} class="hs-mono" style={{ fontSize: '11px' }}>
                        {c.cageId}: {c.ok ? 'OK' : 'FAIL'} · legs={c.verifiedLegs ?? 0} · head=#{c.headSeq ?? 0} · sig=
                        {c.rootSignatureStatus ?? '—'}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Assignments Table with Live Scan States & NOC Actions */}
            <div class="hs-section">
              <h2 class="hs-section-title">ASSIGNMENTS &amp; LIVE SCAN STATES ({assignments.length})</h2>
              <table class="hs-table">
                <thead>
                  <tr>
                    <th scope="col">Slot</th>
                    <th scope="col">Att</th>
                    <th scope="col">Kind</th>
                    <th scope="col">Cage</th>
                    <th scope="col">Assigned / Scanned</th>
                    <th scope="col">Scan State</th>
                    <th scope="col" class="hs-no-print">
                      NOC Action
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
                    return (
                      <tr key={`${slotPath}:${idx}`}>
                        <td class="hs-mono">
                          <button
                            type="button"
                            class="hs-btn"
                            style={{ padding: '2px 5px', minBlockSize: '22px' }}
                            onClick={() => onNavigateToSlot?.(slotPath)}
                          >
                            {slotPath}
                          </button>
                        </td>
                        <td class="hs-mono">#{Number(a.attempt ?? 0)}</td>
                        <td class="hs-mono">{String(a.assign_kind ?? '')}</td>
                        <td class="hs-mono">{String(a.source_cage_id ?? 'OEM')}</td>
                        <td class="hs-mono">
                          {String(a.assigned_serial ?? 'EXPEDITE')}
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
                          {canEdit && scanState === 'INSTALLED_SCANNED' && (
                            <button
                              type="button"
                              class="hs-btn hs-btn-verified"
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
                              ✓ Confirm Power-On
                            </button>
                          )}
                          {canEdit && excCode === 'SUBSTITUTION_CROSS_CAGE' && (
                            <button
                              type="button"
                              class="hs-btn hs-btn-primary"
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
                              Approve Substitution
                            </button>
                          )}
                          {canEdit &&
                            (scanState === 'FAILED_DOA' || scanState === 'EXPEDITE_PENDING') &&
                            retryPlan && (
                              <button
                                type="button"
                                class="hs-btn hs-btn-primary"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  void runNocAction('retry', async () => {
                                    await invokeResolver('reserveSpare', {
                                      waveId: activeWave.wave_id,
                                      slotPath,
                                      planDigest: String(retryPlan.plan_digest),
                                      clientRequestId: createClientRequestId('resv'),
                                    });
                                    setNotice(`Reserved certified retry spare for ${slotPath}.`);
                                  })
                                }
                              >
                                Reserve Retry Spare
                              </button>
                            )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Printable Cut-Sheet Preview with Client-Side Bundled QR SVG (`05` §6.5) */}
            <div class="hs-section" data-testid="printable-cutsheet-preview">
              <h2 class="hs-section-title">PRINTABLE CUT-SHEET &amp; CLIENT-SIDE QR (ZERO EGRESS)</h2>
              <div style={{ display: 'flex', gap: '14px', alignItems: 'center', flexWrap: 'wrap' }}>
                <div
                  style={{ padding: '6px', background: '#FFFFFF', border: '1px solid var(--hs-line-strong)' }}
                  data-testid="cutsheet-qr-box"
                >
                  <QrSvg value={portalUrl} size={108} label={`Portal Cut-Sheet QR for ${activeWave.jira_issue_key ?? activeWave.wave_id}`} />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', flex: 1, minInlineSize: '200px' }}>
                  <div class="hs-meta">PORTAL CUT-SHEET URL (ENCODED IN QR)</div>
                  <div class="hs-mono" style={{ fontSize: '11px', wordBreak: 'break-all' }}>
                    {portalUrl}
                  </div>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }} class="hs-no-print">
                    <CopyButton value={portalUrl} label="Copy Portal URL" />
                    <span class="hs-meta">ISO/IEC 18004 ECC-M · Generated in-browser</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Signed Custody Timeline with Hashed Channel Badge (`PORTAL` vs `NOC_SIMULATED`, B8) */}
            <div class="hs-section" data-testid="custody-timeline">
              <h2 class="hs-section-title">SIGNED CUSTODY TIMELINE ({custodyLegs.length} LEGS)</h2>
              {custodyLegs.length === 0 ? (
                <div class="hs-meta">No custody legs recorded yet for this wave.</div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table class="hs-table">
                    <thead>
                      <tr>
                        <th scope="col">Cage · Seq</th>
                        <th scope="col">Event</th>
                        <th scope="col">Serial · Loc · Δ</th>
                        <th scope="col">Channel (Hashed)</th>
                        <th scope="col">Signature</th>
                        <th scope="col">Entry Hash</th>
                        <th scope="col">Actor</th>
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
                            <td class="hs-mono" style={{ whiteSpace: 'nowrap' }}>
                              {cid} #{String(leg.seq ?? '')}
                            </td>
                          <td class="hs-mono">{String(leg.event_type ?? '')}</td>
                          <td class="hs-mono">
                            {String(leg.serial ?? '')} · {String(leg.loc_ref ?? '')}{' '}
                            <strong style={{ color: delta >= 0 ? 'var(--hs-verified)' : 'var(--hs-fault)' }}>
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
                              {sig?.signed ? `SIGNED (${sig.keyId})` : 'UNSIGNED'}
                            </span>
                          </td>
                          <td class="hs-mono">{String(leg.entry_hash ?? '').slice(0, 12)}…</td>
                          <td class="hs-mono">{String(leg.actor_aaid ?? '').slice(0, 14)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* In-App Remote-Hands Simulator (`NOC_SIMULATED`, `05` §6.5) */}
            {showSimulator && simulatorSheet && (
              <div class="hs-section hs-no-print" data-testid="noc-simulator-panel">
                <h2 class="hs-section-title">IN-APP REMOTE-HANDS SIMULATOR (NOC PREVIEW)</h2>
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
          </>
        )}

        {/* RMA Lineage Concentric Rings SVG + Lemon x2 Escalation Pack (`05` §6.5) */}
        <div class="hs-section hs-no-print" data-testid="waves-lineage-section">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <h2 class="hs-section-title" style={{ margin: 0 }}>
              RMA LINEAGE CONCENTRIC RINGS &amp; LEMON ESCALATION PACK
            </h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void loadLineage(lineageQuery);
              }}
              style={{ display: 'flex', gap: '6px', alignItems: 'center' }}
            >
              <label for="hs-lineage-input" class="hs-meta">
                LINEAGE ID
              </label>
              <input
                id="hs-lineage-input"
                type="text"
                class="hs-input"
                style={{ width: '120px' }}
                value={lineageQuery}
                onInput={(e) => setLineageQuery((e.currentTarget as HTMLInputElement).value)}
              />
              <button type="submit" class="hs-btn">
                Load
              </button>
              {lineageData && (
                <button
                  type="button"
                  class="hs-btn hs-btn-primary"
                  disabled={busyAction !== null}
                  onClick={() => void onGenerateEscalationPack()}
                  data-testid="btn-generate-escalation-pack"
                >
                  Generate escalation pack
                </button>
              )}
            </form>
          </div>

          {lineageError && (
            <div class="hs-meta" style={{ color: 'var(--hs-fault)' }}>
              {lineageError}
            </div>
          )}

          {lineageData && (
            <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', alignItems: 'flex-start', marginTop: '8px' }}>
              <LineageRingsSvg
                lineageId={lineageData.lineage.lineage_id}
                lemonLevel={Number(lineageData.lineage.lemon_level)}
                units={lineageData.units}
                rmaCases={lineageData.rmaCases}
                selectedSegmentId={selectedSeg?.id ?? null}
                onSelectSegment={(seg) => setSelectedSeg(seg)}
              />
              <div style={{ flex: 1, minInlineSize: '220px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <dl class="hs-explain-kv">
                  <dt>Root Serial</dt>
                  <dd>{lineageData.lineage.root_serial}</dd>
                  <dt>Generations</dt>
                  <dd>{lineageData.lineage.generations}</dd>
                  <dt>RMAs (365d)</dt>
                  <dd>{lineageData.lineage.rma_count_365d}</dd>
                  <dt>Lemon Status</dt>
                  <dd>
                    {Number(lineageData.lineage.lemon_level) >= 2
                      ? `LEMON ×${lineageData.lineage.lemon_level}`
                      : 'STANDARD'}
                  </dd>
                </dl>

                {selectedSeg && (
                  <div class="hs-portal-section" data-testid="lineage-segment-evidence">
                    <div class="hs-meta">
                      SEGMENT EVIDENCE · GEN {selectedSeg.generation} · {selectedSeg.phase}
                    </div>
                    <div class="hs-mono" style={{ fontSize: '11px' }}>
                      {selectedSeg.evidence}
                    </div>
                  </div>
                )}

                {escalationPack && (
                  <div class="hs-portal-section" data-testid="escalation-pack-preview">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                      <strong class="hs-mono" style={{ fontSize: '11px', color: 'var(--hs-optimal)' }}>
                        ESCALATION PACK · LEMON ×{escalationPack.lemonLevel}
                      </strong>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <CopyButton value={escalationPack.sha256} label="Copy SHA" compact />
                        <button
                          type="button"
                          class="hs-btn"
                          onClick={() =>
                            setExportModal({
                              title: `Lemon Escalation Pack — ${escalationPack.lineageId}`,
                              filename: `escalation-${escalationPack.lineageId}.json`,
                              jsonText: escalationPack.bundleJson,
                            })
                          }
                        >
                          Export Pack JSON
                        </button>
                      </div>
                    </div>
                    <div class="hs-mono" style={{ fontSize: '10px', color: 'var(--hs-text-3)', wordBreak: 'break-all' }}>
                      sha256: {escalationPack.sha256}
                    </div>
                    <pre
                      class="hs-mono"
                      style={{
                        margin: 0,
                        maxBlockSize: '160px',
                        overflow: 'auto',
                        whiteSpace: 'pre-wrap',
                        fontSize: '11px',
                        color: 'var(--hs-text-2)',
                      }}
                    >
                      {escalationPack.markdown}
                    </pre>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Sandbox-Safe Print Cut-Sheet Dialog Fallback (`UI-D8`) */}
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
            <div id="hs-print-cutsheet-title" class="hs-meta" style={{ color: 'var(--hs-text-1)' }}>
              PRINTABLE CUT-SHEET — {activeWave.jira_issue_key ?? activeWave.wave_id}
            </div>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                class="hs-btn hs-btn-primary"
                onClick={() => {
                  try {
                    window.print();
                  } catch {
                    // Iframe sandbox fallback: user can print modal or copy cut-sheet
                  }
                }}
              >
                Print
              </button>
              <button type="button" class="hs-btn" onClick={() => setPrintDialogOpen(false)}>
                Close
              </button>
            </div>
          </div>
          <div class="hs-dialog-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
              <div style={{ padding: '6px', background: '#FFFFFF' }}>
                <QrSvg value={portalUrl} size={120} />
              </div>
              <div class="hs-mono" style={{ fontSize: '11px' }}>
                <div>WAVE: {activeWave.wave_id}</div>
                <div>JIRA: {activeWave.jira_issue_key ?? 'UNCOMMITTED'}</div>
                <div>URL: {portalUrl}</div>
              </div>
            </div>
            <table class="hs-table">
              <thead>
                <tr>
                  <th scope="col">Slot</th>
                  <th scope="col">Source Cage</th>
                  <th scope="col">Assigned Spare</th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                {latestAssignments.map((a, i) => (
                  <tr key={i}>
                    <td class="hs-mono">{String(a.slot_path ?? '')}</td>
                    <td class="hs-mono">{String(a.source_cage_id ?? 'OEM')}</td>
                    <td class="hs-mono">{String(a.assigned_serial ?? 'EXPEDITE')}</td>
                    <td class="hs-mono">{String(a.scan_state ?? '')}</td>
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
