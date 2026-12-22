/**
 * Sheet 3/5 — Manufacturing Lots & RMA Evidence Board (`05_UI_UX_REALTIME_DEMO.md` v2.2 §6.6, UI-V2-08, F-08, F-18, F-19).
 *
 * Carbon Sheet upgrades:
 * - Forest plot leads FIRST above the fold (fixes P1-3 so `LOT-H200-2609B` is immediately visible without scrolling!).
 * - Lots sorted descending by posterior mean (`QUARANTINED` first -> Row 1).
 * - Plain-English data-driven headline summarizing quarantined lots directly above the forest plot.
 * - Neutral dashed `--hs-ink-2` vertical threshold line `Quarantine threshold θ = 5.0%` (not vermilion).
 * - Quarantined row highlighted with 3 px vermilion 95% CrI bar + 11 px dot; healthy lots quiet 1.5 px `--hs-ink-3`.
 * - Full lot governance table wrapped in `<details class="hs-disclosure">` (`Show lot table`) with `hs-nowrap` IDs (fixes P2-5).
 * - Empty RMA board collapses into one quiet line `No open RMA cases.` (fixes P1-3).
 * - Zero drag-and-drop, zero cyan on non-certified badges, zero JSX `style={{}}` props!
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { LotHealthRow, RmaCaseRow, TabShellProps } from '../../../shared/apiTypes';
import { createClientRequestId, invokeResolver } from '../../../shared/bridge';
import { ExplainPopover } from '../../../shared/ExplainPopover';

type TransitionEvent =
  | 'BENCH_DIAG_PASS'
  | 'BENCH_DIAG_FAIL'
  | 'START_NTF_BURN_IN'
  | 'REQUEST_OEM_RMA'
  | 'SHIP_TO_OEM'
  | 'RECEIVE_REPLACEMENT'
  | 'RESTOCK_REPLACEMENT'
  | 'REPLACEMENT_DOA_FAIL'
  | 'CLOSE_CREDIT'
  | 'CLOSE_SCRAP';

interface TransitionSpec {
  event: TransitionEvent;
  label: string;
  needsOemRef?: boolean;
  needsReplacement?: boolean;
  needsReason?: boolean;
  needsBurnInPass?: boolean;
  needsBurnInFail?: boolean;
}

const ALLOWED_TRANSITIONS: Record<string, TransitionSpec[]> = {
  OPEN_BENCH: [
    { event: 'BENCH_DIAG_PASS', label: 'Bench pass (NTF)', needsBurnInPass: true },
    { event: 'BENCH_DIAG_FAIL', label: 'Bench fail → OEM', needsBurnInFail: true },
  ],
  BENCH_PASS_NTF: [{ event: 'START_NTF_BURN_IN', label: 'Start NTF burn-in' }],
  BENCH_FAIL: [
    { event: 'REQUEST_OEM_RMA', label: 'Request OEM RMA', needsOemRef: true },
    { event: 'CLOSE_CREDIT', label: 'Close credit', needsReason: true },
    { event: 'CLOSE_SCRAP', label: 'Close scrap', needsReason: true },
  ],
  RMA_REQUESTED: [{ event: 'SHIP_TO_OEM', label: 'Ship to OEM' }],
  SHIPPED: [
    { event: 'RECEIVE_REPLACEMENT', label: 'Receive replacement', needsReplacement: true },
    { event: 'CLOSE_CREDIT', label: 'Close credit', needsReason: true },
    { event: 'CLOSE_SCRAP', label: 'Close scrap', needsReason: true },
  ],
  REPLACEMENT_RECEIVED: [
    { event: 'RESTOCK_REPLACEMENT', label: 'Restock replacement', needsBurnInPass: true },
    { event: 'REPLACEMENT_DOA_FAIL', label: 'Replacement DOA fail', needsBurnInFail: true },
  ],
};

const BOARD_COLUMNS: ReadonlyArray<{ id: string; title: string; states: string[] }> = [
  { id: 'OPEN_BENCH', title: 'Open bench', states: ['OPEN_BENCH'] },
  { id: 'BENCH_DECISION', title: 'Bench decision', states: ['BENCH_PASS_NTF', 'BENCH_FAIL'] },
  { id: 'OEM_IN_FLIGHT', title: 'OEM RMA / shipped', states: ['RMA_REQUESTED', 'SHIPPED'] },
  { id: 'REPLACEMENT_RECEIVED', title: 'Replacement burn-in', states: ['REPLACEMENT_RECEIVED'] },
  {
    id: 'CLOSED',
    title: 'Closed',
    states: ['CLOSED_NTF', 'CLOSED_RESTOCKED', 'CLOSED_CREDIT', 'CLOSED_SCRAPPED'],
  },
];

const SAMPLE_DCGMI_PASS_JSON = JSON.stringify(
  {
    'DCGM GPU Diagnostic': {
      version: '3.3.5',
      runtime_version: '12.4',
      level: 3,
      test_categories: [
        {
          category: 'Hardware',
          tests: [
            { name: 'Diagnostic', results: [{ gpu_id: 0, status: 'Pass' }] },
            { name: 'Memory', results: [{ gpu_id: 0, status: 'Pass' }] },
            { name: 'PCIe', results: [{ gpu_id: 0, status: 'Pass' }] },
          ],
        },
        {
          category: 'Stress',
          tests: [
            { name: 'SM Stress', results: [{ gpu_id: 0, status: 'Pass' }] },
            { name: 'Targeted Stress', results: [{ gpu_id: 0, status: 'Pass' }] },
          ],
        },
      ],
    },
  },
  null,
  2,
);

const LOT_THRESHOLD_PCT = 5.0; // θ = 0.05 (50,000 ppm)

function formatAgeDays(ms: number): string {
  if (!ms) return '—';
  const hrs = Math.max(0, Math.floor((Date.now() - ms) / 3_600_000));
  return hrs < 48 ? `${hrs}h` : `${Math.floor(hrs / 24)}d`;
}

function formatLotStatusLabel(status: LotHealthRow['status']): string {
  switch (status) {
    case 'QUARANTINED':
      return 'Quarantined';
    case 'WATCH':
      return 'Watch';
    case 'RELEASED_OVERRIDE':
      return 'Released (override)';
    case 'INSUFFICIENT_N':
      return 'Low sample';
    default:
      return 'OK';
  }
}

function buildLotHeadline(lots: readonly LotHealthRow[]): string {
  if (lots.length === 0) return 'No manufacturing lots tracked yet.';
  const quarantined = lots.filter((l) => l.status === 'QUARANTINED');
  if (quarantined.length === 0) {
    const watch = lots.filter((l) => l.status === 'WATCH');
    if (watch.length > 0) {
      const top = watch[0]!;
      const mean = (top.pMeanPpm / 10_000).toFixed(1);
      return `No lots quarantined. ${watch.length} lot on watch: ${top.lotId} (${top.kFail} of ${top.nEff} failed, posterior mean ${mean}%).`;
    }
    return `All ${lots.length} tracked lots are below the 5.0% quarantine threshold.`;
  }
  const top = quarantined[0]!;
  const mean = (top.pMeanPpm / 10_000).toFixed(1);
  const lead =
    quarantined.length === 1
      ? '1 lot quarantined.'
      : `${quarantined.length} lots quarantined.`;
  return `${lead} ${top.lotId}: ${top.kFail} of ${top.nEff} failed, posterior mean ${mean}%. Even the low end of its 95% interval is above the 5.0% threshold.`;
}

export default function RmaLotsTab({ hall, canEdit = true, isAdmin = false, onRefreshFleet }: TabShellProps) {
  const [cases, setCases] = useState<RmaCaseRow[]>([]);
  const [lots, setLots] = useState<LotHealthRow[]>([]);
  const [skuFilter, setSkuFilter] = useState('ALL');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Evidence Transition Modal state
  const [activeTransition, setActiveTransition] = useState<{
    rma: RmaCaseRow;
    spec: TransitionSpec;
  } | null>(null);
  const [oemRmaRef, setOemRmaRef] = useState('');
  const [replacementSerial, setReplacementSerial] = useState('');
  const [replacementLotId, setReplacementLotId] = useState('LOT-2026-W12');
  const [targetCageId, setTargetCageId] = useState('SPC-A');
  const [reason, setReason] = useState('');

  // Burn-In Upload Modal state
  const [burnInTarget, setBurnInTarget] = useState<RmaCaseRow | null>(null);
  const [burnInJsonText, setBurnInJsonText] = useState(SAMPLE_DCGMI_PASS_JSON);
  const [burnInHoursAgo, setBurnInHoursAgo] = useState('25');

  // Lot Override Modal state (Admin only, >= 20 chars)
  const [overrideTarget, setOverrideTarget] = useState<LotHealthRow | null>(null);
  const [overrideReason, setOverrideReason] = useState('');

  const transDialogRef = useRef<HTMLDialogElement>(null);
  const burnInDialogRef = useRef<HTMLDialogElement>(null);
  const overrideDialogRef = useRef<HTMLDialogElement>(null);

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
    syncDialog(transDialogRef.current, activeTransition !== null);
    syncDialog(burnInDialogRef.current, burnInTarget !== null);
    syncDialog(overrideDialogRef.current, overrideTarget !== null);
  }, [activeTransition, burnInTarget, overrideTarget]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [rmaRes, lotRes] = await Promise.all([
        invokeResolver<{ ok: boolean; cases: RmaCaseRow[] }>('listRmaCases'),
        invokeResolver<{ ok: boolean; lots: LotHealthRow[] }>('getLots', {}),
      ]);
      setCases(rmaRes.cases ?? []);
      setLots(lotRes.lots ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const submitTransition = async (e: Event) => {
    e.preventDefault();
    if (!activeTransition) return;
    const { rma, spec } = activeTransition;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const evidence: Record<string, unknown> = {};
      if (spec.needsOemRef) evidence.oemRmaRef = oemRmaRef.trim();
      if (spec.needsReplacement) evidence.replacementSerial = replacementSerial.trim().toUpperCase();
      if (spec.needsReason) evidence.reason = reason.trim();

      const payload: Record<string, unknown> = {
        rmaId: rma.rma_id,
        event: spec.event,
        evidence,
        clientRequestId: createClientRequestId('rma'),
      };
      if (spec.needsReplacement) {
        payload.replacementMeta = {
          lotId: replacementLotId.trim(),
          targetCageId: targetCageId.trim(),
        };
      }
      const res = await invokeResolver<{ from: string; to: string; lemonLevel: number }>('rmaTransition', payload);
      setNotice(`RMA ${rma.rma_id.slice(0, 10)} moved ${res.from} → ${res.to} (Lemon level ${res.lemonLevel}).`);
      setActiveTransition(null);
      setOemRmaRef('');
      setReplacementSerial('');
      setReason('');
      await loadData();
      onRefreshFleet?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitBurnIn = async (e: Event) => {
    e.preventDefault();
    if (!burnInTarget) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const diagJson = JSON.parse(burnInJsonText) as Record<string, unknown>;
      const hrs = Math.max(0, Number(burnInHoursAgo) || 24);
      const nowMs = Date.now();
      const startedAtMs = Math.max(0, nowMs - Math.round(hrs * 3_600_000));
      const targetSn = burnInTarget.replacement_serial || burnInTarget.serial;
      const res = await invokeResolver<{ verdict: string; level: number; reasons: string[] }>('recordBurnIn', {
        serial: targetSn,
        rmaId: burnInTarget.rma_id,
        diagJson,
        startedAtMs,
        finishedAtMs: nowMs,
        clientRequestId: createClientRequestId('burnin'),
      });
      setNotice(
        `Burn-in recorded for ${targetSn}: ${res.verdict} (level ${res.level})${res.reasons.length ? ` — ${res.reasons.join('; ')}` : ''}`,
      );
      setBurnInTarget(null);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitLotOverride = async (e: Event) => {
    e.preventDefault();
    if (!overrideTarget || overrideReason.trim().length < 20) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await invokeResolver('overrideLot', {
        skuClass: overrideTarget.skuClass,
        lotId: overrideTarget.lotId,
        reason: overrideReason.trim(),
      });
      setNotice(`Released lot ${overrideTarget.lotId} (${overrideTarget.skuClass}) via audited admin override.`);
      setOverrideTarget(null);
      setOverrideReason('');
      await loadData();
      onRefreshFleet?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const skus = useMemo(() => [...new Set(lots.map((l) => l.skuClass))].sort(), [lots]);
  const visibleLots = useMemo(() => {
    const filtered = skuFilter === 'ALL' ? lots : lots.filter((l) => l.skuClass === skuFilter);
    return filtered.slice().sort((a, b) => {
      if (a.status === 'QUARANTINED' && b.status !== 'QUARANTINED') return -1;
      if (b.status === 'QUARANTINED' && a.status !== 'QUARANTINED') return 1;
      if (b.pMeanPpm !== a.pMeanPpm) return b.pMeanPpm - a.pMeanPpm;
      return a.lotId.localeCompare(b.lotId);
    });
  }, [lots, skuFilter]);

  const lotHeadline = useMemo(() => buildLotHeadline(visibleLots), [visibleLots]);
  const topLot = visibleLots[0] ?? null;

  // Forest Plot Geometry
  const maxPct = useMemo(() => {
    let hi = 20;
    for (const l of visibleLots) {
      hi = Math.max(hi, (l.pHiPpm / 10_000) * 1.15);
    }
    return Math.min(100, Math.ceil(hi / 5) * 5);
  }, [visibleLots]);

  const plotW = 760;
  const labelLeft = 176;
  const labelRight = 232;
  const axisW = plotW - labelLeft - labelRight;
  const rowH = 34;
  const plotTop = 32;
  const plotH = Math.max(96, plotTop + visibleLots.length * rowH + 28);
  const xForPct = (pct: number) => labelLeft + (Math.min(maxPct, Math.max(0, pct)) / maxPct) * axisW;
  const xTheta = xForPct(LOT_THRESHOLD_PCT);

  return (
    <section class="hs-tab-scroll" aria-label="Manufacturing lots and RMA evidence board" data-testid="rma-lots-tab">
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

      {/* SECTION 1 (HERO ABOVE THE FOLD): BETA-BINOMIAL LOT FOREST PLOT */}
      <div class="hs-section" data-testid="lot-forest-section">
        <div class="hs-row-between hs-row-wrap">
          <div class="hs-col-tight">
            <h2 class="hs-title">Manufacturing lots</h2>
            <span class="hs-note">
              Hall {hall} · Beta-Binomial 95% credible intervals against θ = 5.0% quarantine threshold
            </span>
          </div>
          <div class="hs-row-wrap">
            {skus.length > 0 && (
              <div class="hs-row" role="group" aria-label="Filter lots by GPU SKU">
                <button
                  type="button"
                  class="hs-filter-chip"
                  aria-pressed={skuFilter === 'ALL' ? 'true' : 'false'}
                  onClick={() => setSkuFilter('ALL')}
                >
                  All SKUs
                </button>
                {skus.map((s) => (
                  <button
                    key={s}
                    type="button"
                    class="hs-filter-chip"
                    aria-pressed={skuFilter === s ? 'true' : 'false'}
                    onClick={() => setSkuFilter(s)}
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
            <button type="button" class="hs-btn hs-btn-compact" onClick={() => void loadData()} disabled={loading}>
              Refresh
            </button>
          </div>
        </div>

        <div class="hs-row-between hs-row-wrap">
          <p class="hs-forest-headline" data-testid="lot-forest-headline">
            {lotHeadline}
          </p>
          {topLot && (
            <ExplainPopover spec={topLot.explain} buttonLabel={`How ${topLot.lotId} posterior is computed`}>
              <span class="hs-label hs-explain-dotted">How computed</span>
            </ExplainPopover>
          )}
        </div>

        {visibleLots.length === 0 ? (
          <div class="hs-meta">No manufacturing lots loaded.</div>
        ) : (
          <>
            <div class="hs-scroll-x">
              <svg
                class="hs-forest-svg"
                viewBox={`0 0 ${plotW} ${plotH}`}
                role="img"
                aria-label="Beta-Binomial manufacturing lot failure rate forest plot"
                data-testid="lot-forest-svg"
              >
                <title>Manufacturing lot posterior failure rate forest plot (θ = 5.0%)</title>

                {/* Grid ticks */}
                {[0, 5, 10, 15, maxPct]
                  .filter((v, idx, arr) => v <= maxPct && arr.indexOf(v) === idx)
                  .map((tick) => {
                    const tx = xForPct(tick);
                    return (
                      <g key={tick}>
                        <line
                          x1={tx}
                          y1={plotTop - 6}
                          x2={tx}
                          y2={plotH - 22}
                          stroke="var(--hs-rule)"
                          stroke-width="1"
                        />
                        <text
                          x={tx}
                          y={plotH - 6}
                          text-anchor="middle"
                          fill="var(--hs-ink-3)"
                          font-family="IBM Plex Mono, monospace"
                          font-size="12"
                        >
                          {tick}%
                        </text>
                      </g>
                    );
                  })}

                {/* Neutral vertical dashed threshold θ = 5.0% */}
                <line
                  x1={xTheta}
                  y1={plotTop - 10}
                  x2={xTheta}
                  y2={plotH - 22}
                  stroke="var(--hs-ink-2)"
                  stroke-width="1.25"
                  stroke-dasharray="4 3"
                  data-testid="forest-theta-line"
                />
                <text
                  x={xTheta + 6}
                  y={16}
                  fill="var(--hs-ink-2)"
                  font-family="Instrument Sans, sans-serif"
                  font-size="12"
                  font-weight="500"
                >
                  Quarantine threshold θ = 5.0%
                </text>

                {/* Lot rows (sorted desc by posterior mean, quarantined on row 1) */}
                {visibleLots.map((lot, idx) => {
                  const y = plotTop + idx * rowH + 16;
                  const loPct = lot.pLoPpm / 10_000;
                  const meanPct = lot.pMeanPpm / 10_000;
                  const hiPct = lot.pHiPpm / 10_000;
                  const xLo = xForPct(loPct);
                  const xMean = xForPct(meanPct);
                  const xHi = xForPct(hiPct);
                  const isQuar = lot.status === 'QUARANTINED';
                  const isWatch = lot.status === 'WATCH';
                  const color = isQuar
                    ? 'var(--hs-fault)'
                    : isWatch
                      ? 'var(--hs-warn)'
                      : 'var(--hs-ink-3)';
                  const barStrokeW = isQuar ? 3 : isWatch ? 2 : 1.5;
                  const dotR = isQuar ? 5.5 : 3.5;
                  return (
                    <g key={`${lot.skuClass}:${lot.lotId}`} data-testid={`forest-row-${lot.lotId}`}>
                      <text
                        x={4}
                        y={y + 4}
                        fill={isQuar ? 'var(--hs-ink-1)' : 'var(--hs-ink-2)'}
                        font-family="IBM Plex Mono, monospace"
                        font-size="12"
                        font-weight={isQuar ? '600' : '400'}
                      >
                        {lot.lotId}
                      </text>
                      {/* 95% CrI whisker bar */}
                      <line x1={xLo} y1={y} x2={xHi} y2={y} stroke={color} stroke-width={barStrokeW} />
                      <line x1={xLo} y1={y - 4} x2={xLo} y2={y + 4} stroke={color} stroke-width="1.25" />
                      <line x1={xHi} y1={y - 4} x2={xHi} y2={y + 4} stroke={color} stroke-width="1.25" />
                      {/* Posterior mean dot */}
                      <circle cx={xMean} cy={y} r={dotR} fill={color} />
                      <text
                        x={labelLeft + axisW + 12}
                        y={y + 4}
                        fill={isQuar ? 'var(--hs-fault)' : 'var(--hs-ink-2)'}
                        font-family="IBM Plex Mono, monospace"
                        font-size="12"
                        font-weight={isQuar ? '600' : '400'}
                      >
                        {lot.kFail}/{lot.nEff} · {meanPct.toFixed(1)}% · {formatLotStatusLabel(lot.status)}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>

            <details class="hs-disclosure" data-testid="lot-table-disclosure">
              <summary>Show lot table ({visibleLots.length} lots)</summary>
              <div class="hs-scroll-x hs-mt-2">
                <table class="hs-table hs-table-dense">
                  <thead>
                    <tr>
                      <th scope="col">SKU</th>
                      <th scope="col">Lot ID</th>
                      <th scope="col">Posterior (k/n, mean, 95% CrI)</th>
                      <th scope="col">Status</th>
                      <th scope="col">Formula</th>
                      <th scope="col">Governance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleLots.map((lot) => (
                      <tr key={`${lot.skuClass}:${lot.lotId}`}>
                        <td class="hs-id hs-nowrap">{lot.skuClass}</td>
                        <td class="hs-id hs-nowrap">{lot.lotId}</td>
                        <td class="hs-id">{lot.display}</td>
                        <td class="hs-nowrap">
                          <span
                            class={`hs-chip ${
                              lot.status === 'QUARANTINED'
                                ? 'hs-chip-fault'
                                : lot.status === 'WATCH'
                                  ? 'hs-chip-warn'
                                  : lot.status === 'RELEASED_OVERRIDE'
                                    ? 'hs-chip-ok'
                                    : ''
                            }`}
                          >
                            {formatLotStatusLabel(lot.status)}
                          </span>
                        </td>
                        <td>
                          <ExplainPopover spec={lot.explain} buttonLabel={`How lot ${lot.lotId} posterior is computed`}>
                            <span class="hs-label hs-explain-dotted">How computed</span>
                          </ExplainPopover>
                        </td>
                        <td>
                          {isAdmin && lot.status === 'QUARANTINED' && (
                            <button
                              type="button"
                              class="hs-btn hs-btn-compact hs-btn-danger"
                              disabled={busy}
                              onClick={() => {
                                setOverrideTarget(lot);
                                setOverrideReason('');
                              }}
                              data-testid={`btn-override-lot-${lot.lotId}`}
                            >
                              Release (override)
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </>
        )}
      </div>

      {/* SECTION 2: EVIDENCE-GATED RMA BOARD (COLLAPSED WHEN EMPTY, ZERO DRAG-AND-DROP) */}
      <div class="hs-section" data-testid="rma-evidence-board">
        <div class="hs-row-between hs-row-wrap">
          <h2 class="hs-section-title">RMA evidence board ({cases.length})</h2>
          <span class="hs-note">
            Every state transition requires explicit bench, burn-in, or OEM evidence. Drag-and-drop is disabled.
          </span>
        </div>

        {cases.length === 0 ? (
          <p class="hs-lead" data-testid="rma-empty-state">
            No open RMA cases.
          </p>
        ) : (
          <div class="hs-kanban">
            {BOARD_COLUMNS.map((col) => {
              const colCases = cases.filter((c) => col.states.includes(c.state));
              return (
                <div key={col.id} class="hs-kanban-col" data-testid={`rma-col-${col.id}`}>
                  <div class="hs-row-between">
                    <span class="hs-label hs-ink-1">{col.title}</span>
                    <span class="hs-chip">{colCases.length}</span>
                  </div>

                  {colCases.length === 0 ? (
                    <span class="hs-note">None</span>
                  ) : (
                    colCases.map((c) => {
                      const transitions = ALLOWED_TRANSITIONS[c.state] ?? [];
                      return (
                        <article key={c.rma_id} class="hs-rma-card" data-testid={`rma-card-${c.rma_id}`}>
                          <div class="hs-row-between">
                            <span class="hs-id">{c.serial}</span>
                            <span class="hs-note">{formatAgeDays(c.opened_at)}</span>
                          </div>
                          <div class="hs-row-wrap">
                            <span class="hs-chip">{c.state}</span>
                            <span class="hs-chip">
                              {c.lineage_id} · G{c.generations ?? 1}
                            </span>
                            {Number(c.lemon_level ?? 0) >= 2 && (
                              <span class="hs-chip hs-chip-fault">Lemon ×{c.lemon_level}</span>
                            )}
                            {c.oem_rma_ref && <span class="hs-chip">OEM {c.oem_rma_ref}</span>}
                            {c.replacement_serial && <span class="hs-chip">→ {c.replacement_serial}</span>}
                          </div>

                          {canEdit &&
                            (transitions.length > 0 || c.state === 'OPEN_BENCH' || c.state === 'REPLACEMENT_RECEIVED') && (
                              <div class="hs-row-wrap">
                                {(c.state === 'OPEN_BENCH' || c.state === 'REPLACEMENT_RECEIVED') && (
                                  <button
                                    type="button"
                                    class="hs-btn hs-btn-compact"
                                    disabled={busy}
                                    onClick={() => {
                                      setBurnInTarget(c);
                                      setBurnInJsonText(SAMPLE_DCGMI_PASS_JSON);
                                    }}
                                    data-testid={`btn-burnin-${c.rma_id}`}
                                  >
                                    Upload burn-in
                                  </button>
                                )}
                                {transitions.map((tr) => (
                                  <button
                                    key={tr.event}
                                    type="button"
                                    class="hs-btn hs-btn-compact hs-btn-primary"
                                    disabled={busy}
                                    onClick={() => setActiveTransition({ rma: c, spec: tr })}
                                    data-testid={`btn-rma-${c.rma_id}-${tr.event}`}
                                  >
                                    {tr.label}
                                  </button>
                                ))}
                              </div>
                            )}
                        </article>
                      );
                    })
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* RMA Evidence Transition Dialog */}
      {activeTransition && (
        <dialog
          ref={transDialogRef}
          class="hs-dialog"
          aria-labelledby="hs-rma-trans-title"
          onCancel={(e) => {
            e.preventDefault();
            setActiveTransition(null);
          }}
        >
          <form onSubmit={(e) => void submitTransition(e)}>
            <div class="hs-dialog-head">
              <h2 id="hs-rma-trans-title" class="hs-section-title">
                {activeTransition.spec.label} — {activeTransition.rma.serial}
              </h2>
              <button type="button" class="hs-btn hs-btn-compact" onClick={() => setActiveTransition(null)}>
                Cancel
              </button>
            </div>
            <div class="hs-dialog-body hs-col">
              {activeTransition.spec.needsOemRef && (
                <div class="hs-col-tight">
                  <label for="hs-oem-ref" class="hs-label">
                    OEM RMA reference (required)
                  </label>
                  <input
                    id="hs-oem-ref"
                    type="text"
                    required
                    class="hs-input hs-w-full"
                    placeholder="NV-RMA-2026-88412"
                    value={oemRmaRef}
                    onInput={(e) => setOemRmaRef((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
              )}

              {activeTransition.spec.needsReplacement && (
                <>
                  <div class="hs-col-tight">
                    <label for="hs-rep-sn" class="hs-label">
                      Replacement serial (inherits lineage {activeTransition.rma.lineage_id})
                    </label>
                    <input
                      id="hs-rep-sn"
                      type="text"
                      required
                      class="hs-input hs-w-full"
                      placeholder="SN-H100-R9901"
                      value={replacementSerial}
                      onInput={(e) => setReplacementSerial((e.currentTarget as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="hs-grid-2">
                    <div class="hs-col-tight">
                      <label for="hs-rep-lot" class="hs-label">
                        Replacement lot ID
                      </label>
                      <input
                        id="hs-rep-lot"
                        type="text"
                        required
                        class="hs-input hs-w-full"
                        value={replacementLotId}
                        onInput={(e) => setReplacementLotId((e.currentTarget as HTMLInputElement).value)}
                      />
                    </div>
                    <div class="hs-col-tight">
                      <label for="hs-rep-cage" class="hs-label">
                        Receiving cage ID
                      </label>
                      <input
                        id="hs-rep-cage"
                        type="text"
                        required
                        class="hs-input hs-w-full"
                        value={targetCageId}
                        onInput={(e) => setTargetCageId((e.currentTarget as HTMLInputElement).value)}
                      />
                    </div>
                  </div>
                </>
              )}

              {activeTransition.spec.needsReason && (
                <div class="hs-col-tight">
                  <label for="hs-rma-reason" class="hs-label">
                    Audit reason (required)
                  </label>
                  <textarea
                    id="hs-rma-reason"
                    required
                    rows={3}
                    class="hs-textarea"
                    value={reason}
                    onInput={(e) => setReason((e.currentTarget as HTMLTextAreaElement).value)}
                  />
                </div>
              )}

              {(activeTransition.spec.needsBurnInPass || activeTransition.spec.needsBurnInFail) && (
                <div class="hs-portal-section">
                  <span class="hs-label hs-ink-1">Server burn-in guard</span>
                  <span class="hs-note">
                    The server verifies the recorded dcgmi diag level 3 verdict, row-remap flags, and soak window
                    directly from SQL. Upload a burn-in JSON first if not yet recorded.
                  </span>
                </div>
              )}

              <div class="hs-row hs-btn-end">
                <button type="submit" class="hs-btn hs-btn-primary" disabled={busy} data-testid="btn-confirm-rma-transition">
                  {busy ? 'Submitting…' : `Confirm ${activeTransition.spec.label}`}
                </button>
              </div>
            </div>
          </form>
        </dialog>
      )}

      {/* Burn-In `dcgmi diag -r 3 -j` Upload Dialog */}
      {burnInTarget && (
        <dialog
          ref={burnInDialogRef}
          class="hs-dialog"
          aria-labelledby="hs-burnin-title"
          onCancel={(e) => {
            e.preventDefault();
            setBurnInTarget(null);
          }}
        >
          <form onSubmit={(e) => void submitBurnIn(e)}>
            <div class="hs-dialog-head">
              <h2 id="hs-burnin-title" class="hs-section-title">
                Upload burn-in (dcgmi diag -r 3 -j) — {burnInTarget.replacement_serial || burnInTarget.serial}
              </h2>
              <button type="button" class="hs-btn hs-btn-compact" onClick={() => setBurnInTarget(null)}>
                Cancel
              </button>
            </div>
            <div class="hs-dialog-body hs-col">
              <div class="hs-row-wrap">
                <label class="hs-file-label">
                  Load JSON file…
                  <input
                    id="hs-burnin-file"
                    type="file"
                    accept=".json,.txt"
                    class="hs-sr-only"
                    onChange={(e) => {
                      const file = (e.currentTarget as HTMLInputElement).files?.[0];
                      if (file) void file.text().then((t) => setBurnInJsonText(t));
                    }}
                  />
                </label>
                <label for="hs-burnin-hrs" class="hs-label">
                  Soak hours
                </label>
                <input
                  id="hs-burnin-hrs"
                  type="number"
                  min={0}
                  max={168}
                  class="hs-input hs-input-num"
                  value={burnInHoursAgo}
                  onInput={(e) => setBurnInHoursAgo((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
              <textarea
                aria-label="dcgmi diag JSON payload"
                rows={10}
                class="hs-textarea"
                value={burnInJsonText}
                onInput={(e) => setBurnInJsonText((e.currentTarget as HTMLTextAreaElement).value)}
              />
              <div class="hs-row hs-btn-end">
                <button type="submit" class="hs-btn hs-btn-primary" disabled={busy} data-testid="btn-submit-burnin">
                  {busy ? 'Evaluating…' : 'Record burn-in result'}
                </button>
              </div>
            </div>
          </form>
        </dialog>
      )}

      {/* Admin Lot Release Override Dialog (`reason >= 20 chars`) */}
      {overrideTarget && (
        <dialog
          ref={overrideDialogRef}
          class="hs-dialog"
          aria-labelledby="hs-lot-override-title"
          onCancel={(e) => {
            e.preventDefault();
            setOverrideTarget(null);
          }}
        >
          <form onSubmit={(e) => void submitLotOverride(e)}>
            <div class="hs-dialog-head">
              <h2 id="hs-lot-override-title" class="hs-section-title hs-text-fault">
                Release quarantined lot — {overrideTarget.lotId} ({overrideTarget.skuClass})
              </h2>
              <button type="button" class="hs-btn hs-btn-compact" onClick={() => setOverrideTarget(null)}>
                Cancel
              </button>
            </div>
            <div class="hs-dialog-body hs-col">
              <p class="hs-lead">
                Releasing a quarantined manufacturing lot re-enables its spares for planning and writes an immutable audit
                entry. Minimum 20 characters required.
              </p>
              <label for="hs-lot-override-reason" class="hs-label">
                Override justification ({overrideReason.trim().length} of 20 minimum)
              </label>
              <textarea
                id="hs-lot-override-reason"
                rows={4}
                required
                minLength={20}
                class="hs-textarea"
                value={overrideReason}
                onInput={(e) => setOverrideReason((e.currentTarget as HTMLTextAreaElement).value)}
              />
              <div class="hs-row hs-btn-end">
                <button
                  type="submit"
                  class="hs-btn hs-btn-danger"
                  disabled={busy || overrideReason.trim().length < 20}
                  data-testid="btn-confirm-lot-override"
                >
                  {busy ? 'Releasing…' : 'Release lot (override)'}
                </button>
              </div>
            </div>
          </form>
        </dialog>
      )}
    </section>
  );
}
