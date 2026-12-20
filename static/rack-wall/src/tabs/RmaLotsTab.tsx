/**
 * Sheet 3/5 — RMA Evidence Board & Beta-Binomial Bad-Lot Forest Plot (`05_UI_UX_REALTIME_DEMO.md` §6.6, F-08, F-18, F-19).
 *
 * Strictly adheres to SSOT:
 * - RMA board columns by `rma_case.state`. ZERO drag-and-drop — every transition is an explicit button with an evidence form
 *   (OEM RMA reference, `dcgmi diag -r 3 -j` burn-in JSON upload/paste, replacement serial + lot, or close reason).
 * - Beta-Binomial Manufacturing Lot Forest Plot (SVG): posterior mean point, 95% CrI horizontal whisker bar,
 *   vertical dashed threshold line `θ = 5%`, `k/n` label, INV-15 `ExplainPopover`, and Admin-only "Release (override)" requiring `reason >= 20 chars`.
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
    { event: 'BENCH_DIAG_PASS', label: 'Bench Pass (NTF)', needsBurnInPass: true },
    { event: 'BENCH_DIAG_FAIL', label: 'Bench Fail → OEM', needsBurnInFail: true },
  ],
  BENCH_PASS_NTF: [{ event: 'START_NTF_BURN_IN', label: 'Start NTF Burn-In' }],
  BENCH_FAIL: [
    { event: 'REQUEST_OEM_RMA', label: 'Request OEM RMA', needsOemRef: true },
    { event: 'CLOSE_CREDIT', label: 'Close Credit', needsReason: true },
    { event: 'CLOSE_SCRAP', label: 'Close Scrap', needsReason: true },
  ],
  RMA_REQUESTED: [{ event: 'SHIP_TO_OEM', label: 'Ship to OEM' }],
  SHIPPED: [
    { event: 'RECEIVE_REPLACEMENT', label: 'Receive Replacement', needsReplacement: true },
    { event: 'CLOSE_CREDIT', label: 'Close Credit', needsReason: true },
    { event: 'CLOSE_SCRAP', label: 'Close Scrap', needsReason: true },
  ],
  REPLACEMENT_RECEIVED: [
    { event: 'RESTOCK_REPLACEMENT', label: 'Restock Replacement', needsBurnInPass: true },
    { event: 'REPLACEMENT_DOA_FAIL', label: 'Replacement DOA Fail', needsBurnInFail: true },
  ],
};

const BOARD_COLUMNS: ReadonlyArray<{ id: string; title: string; states: string[] }> = [
  { id: 'OPEN_BENCH', title: 'OPEN BENCH', states: ['OPEN_BENCH'] },
  { id: 'BENCH_DECISION', title: 'BENCH DECISION', states: ['BENCH_PASS_NTF', 'BENCH_FAIL'] },
  { id: 'OEM_IN_FLIGHT', title: 'OEM RMA / SHIPPED', states: ['RMA_REQUESTED', 'SHIPPED'] },
  { id: 'REPLACEMENT_RECEIVED', title: 'REPLACEMENT BURN-IN', states: ['REPLACEMENT_RECEIVED'] },
  {
    id: 'CLOSED',
    title: 'CLOSED',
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
        dlg.close();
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
      // Burn-in verdict, level >= 3, remap failure, and soak elapsed are authoritatively verified from SQL (B3).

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
      setNotice(`RMA ${rma.rma_id.slice(0, 10)} transitioned ${res.from} → ${res.to} (Lemon level ${res.lemonLevel}).`);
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
  const visibleLots = useMemo(
    () => (skuFilter === 'ALL' ? lots : lots.filter((l) => l.skuClass === skuFilter)),
    [lots, skuFilter],
  );

  // Forest Plot Geometry
  const maxPct = useMemo(() => {
    let hi = 12;
    for (const l of visibleLots) {
      hi = Math.max(hi, (l.pHiPpm / 10_000) * 1.12);
    }
    return Math.min(100, Math.ceil(hi));
  }, [visibleLots]);

  const plotW = 720;
  const labelLeft = 175;
  const labelRight = 215;
  const axisW = plotW - labelLeft - labelRight;
  const rowH = 30;
  const plotTop = 26;
  const plotH = Math.max(80, plotTop + visibleLots.length * rowH + 24);
  const xForPct = (pct: number) => labelLeft + (Math.min(maxPct, Math.max(0, pct)) / maxPct) * axisW;
  const xTheta = xForPct(LOT_THRESHOLD_PCT);

  return (
    <section class="hs-tab-scroll" aria-label="RMA Evidence Board and Bad-Lot Forest Plot" data-testid="rma-lots-tab">
      <div class="hs-banner">
        <div>
          <div class="hs-meta">SHEET 3/5 · RMA EVIDENCE BOARD &amp; BETA-BINOMIAL LOT HEALTH</div>
          <div class="hs-mono" style={{ fontSize: '13px', fontWeight: 600 }}>
            HALL {hall} · {cases.length} RMA CASES · {lots.length} TRACKED LOTS
          </div>
        </div>
        <button type="button" class="hs-btn" onClick={() => void loadData()} disabled={loading}>
          Refresh
        </button>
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

      {/* SECTION A: EVIDENCE-GATED RMA BOARD (NO DRAG-AND-DROP) */}
      <div class="hs-section" data-testid="rma-evidence-board">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <h2 class="hs-section-title" style={{ margin: 0 }}>
            RMA EVIDENCE BOARD
          </h2>
          <span class="hs-meta">
            Drag-and-drop disabled — every transition requires explicit hardware/burn-in/OEM evidence
          </span>
        </div>

        <div class="hs-kanban" style={{ marginTop: '8px' }}>
          {BOARD_COLUMNS.map((col) => {
            const colCases = cases.filter((c) => col.states.includes(c.state));
            return (
              <div key={col.id} class="hs-kanban-col" data-testid={`rma-col-${col.id}`}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span class="hs-meta" style={{ color: 'var(--hs-text-1)' }}>
                    {col.title}
                  </span>
                  <span class="hs-chip">{colCases.length}</span>
                </div>

                {colCases.length === 0 ? (
                  <div class="hs-meta" style={{ padding: '6px 0' }}>
                    None
                  </div>
                ) : (
                  colCases.map((c) => {
                    const transitions = ALLOWED_TRANSITIONS[c.state] ?? [];
                    return (
                      <article
                        key={c.rma_id}
                        data-testid={`rma-card-${c.rma_id}`}
                        style={{
                          padding: '8px',
                          background: 'var(--hs-bg-0)',
                          border: '1px solid var(--hs-line-strong)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '6px',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '4px' }}>
                          <span class="hs-mono" style={{ fontSize: '11px', fontWeight: 600, color: 'var(--hs-optimal)' }}>
                            {c.serial}
                          </span>
                          <span class="hs-meta">{formatAgeDays(c.opened_at)}</span>
                        </div>
                        <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                          <span class="hs-chip">{c.state}</span>
                          <span class="hs-chip">
                            {c.lineage_id} · G{c.generations ?? 1}
                          </span>
                          {Number(c.lemon_level ?? 0) >= 2 && (
                            <span class="hs-chip hs-chip-fault">LEMON ×{c.lemon_level}</span>
                          )}
                          {c.oem_rma_ref && <span class="hs-chip hs-chip-opt">OEM {c.oem_rma_ref}</span>}
                          {c.replacement_serial && <span class="hs-chip">→ {c.replacement_serial}</span>}
                        </div>

                        {canEdit && (transitions.length > 0 || c.state === 'OPEN_BENCH' || c.state === 'REPLACEMENT_RECEIVED') && (
                          <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', marginTop: '2px' }}>
                            {(c.state === 'OPEN_BENCH' || c.state === 'REPLACEMENT_RECEIVED') && (
                              <button
                                type="button"
                                class="hs-btn"
                                disabled={busy}
                                onClick={() => {
                                  setBurnInTarget(c);
                                  setBurnInJsonText(SAMPLE_DCGMI_PASS_JSON);
                                }}
                                data-testid={`btn-burnin-${c.rma_id}`}
                              >
                                Upload Burn-In
                              </button>
                            )}
                            {transitions.map((tr) => (
                              <button
                                key={tr.event}
                                type="button"
                                class="hs-btn hs-btn-primary"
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
      </div>

      {/* SECTION B: BETA-BINOMIAL LOT FOREST PLOT (SVG) + OVERRIDE TABLE */}
      <div class="hs-section" data-testid="lot-forest-section">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <h2 class="hs-section-title" style={{ margin: 0 }}>
            BETA-BINOMIAL MANUFACTURING LOT FOREST PLOT (95% CrI vs θ = 5.0%)
          </h2>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <label for="hs-lot-sku-filter" class="hs-meta">
              SKU
            </label>
            <select
              id="hs-lot-sku-filter"
              class="hs-input"
              value={skuFilter}
              onChange={(e) => setSkuFilter((e.currentTarget as HTMLSelectElement).value)}
            >
              <option value="ALL">All SKUs</option>
              {skus.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
        </div>

        {visibleLots.length === 0 ? (
          <div class="hs-meta" style={{ marginTop: '8px' }}>
            No manufacturing lots loaded.
          </div>
        ) : (
          <>
            <div style={{ overflowX: 'auto', marginTop: '8px' }}>
              <svg
                width="100%"
                viewBox={`0 0 ${plotW} ${plotH}`}
                role="img"
                aria-label="Beta-Binomial manufacturing lot failure rate forest plot"
                data-testid="lot-forest-svg"
                style={{ maxInlineSize: `${plotW}px`, display: 'block', background: 'var(--hs-bg-0)', border: '1px solid var(--hs-line)' }}
              >
                <title>Beta-Binomial Posterior Failure Rate Forest Plot (θ = 5%)</title>

                {/* Grid ticks */}
                {[0, 5, 10, maxPct].map((tick) => {
                  const tx = xForPct(tick);
                  return (
                    <g key={tick}>
                      <line x1={tx} y1={plotTop - 6} x2={tx} y2={plotH - 18} stroke="var(--hs-line)" stroke-width="1" />
                      <text
                        x={tx}
                        y={plotH - 5}
                        text-anchor="middle"
                        fill="var(--hs-text-3)"
                        font-family="IBM Plex Mono, monospace"
                        font-size="9"
                      >
                        {tick}%
                      </text>
                    </g>
                  );
                })}

                {/* Threshold vertical dashed line θ = 5% */}
                <line
                  x1={xTheta}
                  y1={plotTop - 10}
                  x2={xTheta}
                  y2={plotH - 18}
                  stroke="var(--hs-fault)"
                  stroke-width="1.2"
                  stroke-dasharray="4 3"
                  data-testid="forest-theta-line"
                />
                <text
                  x={xTheta + 4}
                  y={14}
                  fill="var(--hs-fault)"
                  font-family="IBM Plex Mono, monospace"
                  font-size="9"
                  font-weight="600"
                >
                  θ = 5.0%
                </text>

                {/* Lot rows */}
                {visibleLots.map((lot, idx) => {
                  const y = plotTop + idx * rowH + 14;
                  const loPct = lot.pLoPpm / 10_000;
                  const meanPct = lot.pMeanPpm / 10_000;
                  const hiPct = lot.pHiPpm / 10_000;
                  const xLo = xForPct(loPct);
                  const xMean = xForPct(meanPct);
                  const xHi = xForPct(hiPct);
                  const color =
                    lot.status === 'QUARANTINED'
                      ? 'var(--hs-fault)'
                      : lot.status === 'WATCH'
                        ? 'var(--hs-warn)'
                        : lot.status === 'RELEASED_OVERRIDE'
                          ? 'var(--hs-optimal)'
                          : 'var(--hs-text-2)';
                  return (
                    <g key={`${lot.skuClass}:${lot.lotId}`} data-testid={`forest-row-${lot.lotId}`}>
                      <text
                        x={8}
                        y={y + 3}
                        fill="var(--hs-text-1)"
                        font-family="IBM Plex Mono, monospace"
                        font-size="10"
                      >
                        {lot.lotId} ({lot.skuClass.split('-')[0]})
                      </text>
                      {/* 95% CrI whisker bar */}
                      <line x1={xLo} y1={y} x2={xHi} y2={y} stroke={color} stroke-width="2" />
                      <line x1={xLo} y1={y - 4} x2={xLo} y2={y + 4} stroke={color} stroke-width="1.2" />
                      <line x1={xHi} y1={y - 4} x2={xHi} y2={y + 4} stroke={color} stroke-width="1.2" />
                      {/* Posterior mean dot */}
                      <circle cx={xMean} cy={y} r="4" fill={color} />
                      <text
                        x={labelLeft + axisW + 10}
                        y={y + 3}
                        fill="var(--hs-text-2)"
                        font-family="IBM Plex Mono, monospace"
                        font-size="9.5"
                      >
                        {lot.kFail}/{lot.nEff} · {meanPct.toFixed(1)}% [{lot.status}]
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>

            <table class="hs-table" style={{ marginTop: '8px' }}>
              <thead>
                <tr>
                  <th scope="col">SKU</th>
                  <th scope="col">Lot ID</th>
                  <th scope="col">Posterior (k/n, Mean, 95% CrI)</th>
                  <th scope="col">Status</th>
                  <th scope="col">Explain</th>
                  <th scope="col">Governance</th>
                </tr>
              </thead>
              <tbody>
                {visibleLots.map((lot) => (
                  <tr key={`${lot.skuClass}:${lot.lotId}`}>
                    <td class="hs-mono">{lot.skuClass}</td>
                    <td class="hs-mono">{lot.lotId}</td>
                    <td class="hs-mono">{lot.display}</td>
                    <td>
                      <span
                        class={`hs-chip ${
                          lot.status === 'QUARANTINED'
                            ? 'hs-chip-fault'
                            : lot.status === 'WATCH'
                              ? 'hs-chip-warn'
                              : lot.status === 'RELEASED_OVERRIDE'
                                ? 'hs-chip-opt'
                                : 'hs-chip-ok'
                        }`}
                      >
                        {lot.status}
                      </span>
                    </td>
                    <td>
                      <ExplainPopover spec={lot.explain} buttonLabel={`How lot ${lot.lotId} posterior is computed`} />
                    </td>
                    <td>
                      {isAdmin && lot.status === 'QUARANTINED' && (
                        <button
                          type="button"
                          class="hs-btn hs-btn-danger"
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
          </>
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
              <div id="hs-rma-trans-title" class="hs-meta" style={{ color: 'var(--hs-text-1)' }}>
                {activeTransition.spec.label} — {activeTransition.rma.serial}
              </div>
              <button type="button" class="hs-btn" onClick={() => setActiveTransition(null)}>
                Cancel
              </button>
            </div>
            <div class="hs-dialog-body" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {activeTransition.spec.needsOemRef && (
                <div>
                  <label for="hs-oem-ref" class="hs-meta">
                    OEM RMA REFERENCE (REQUIRED)
                  </label>
                  <input
                    id="hs-oem-ref"
                    type="text"
                    required
                    class="hs-input"
                    style={{ width: '100%' }}
                    placeholder="e.g. NV-RMA-2026-88412"
                    value={oemRmaRef}
                    onInput={(e) => setOemRmaRef((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
              )}

              {activeTransition.spec.needsReplacement && (
                <>
                  <div>
                    <label for="hs-rep-sn" class="hs-meta">
                      REPLACEMENT SERIAL (INHERITS LINEAGE {activeTransition.rma.lineage_id})
                    </label>
                    <input
                      id="hs-rep-sn"
                      type="text"
                      required
                      class="hs-input"
                      style={{ width: '100%' }}
                      placeholder="SN-H100-R9901"
                      value={replacementSerial}
                      onInput={(e) => setReplacementSerial((e.currentTarget as HTMLInputElement).value)}
                    />
                  </div>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <div style={{ flex: 1 }}>
                      <label for="hs-rep-lot" class="hs-meta">
                        REPLACEMENT LOT ID
                      </label>
                      <input
                        id="hs-rep-lot"
                        type="text"
                        required
                        class="hs-input"
                        style={{ width: '100%' }}
                        value={replacementLotId}
                        onInput={(e) => setReplacementLotId((e.currentTarget as HTMLInputElement).value)}
                      />
                    </div>
                    <div style={{ flex: 1 }}>
                      <label for="hs-rep-cage" class="hs-meta">
                        RECEIVING CAGE ID
                      </label>
                      <input
                        id="hs-rep-cage"
                        type="text"
                        required
                        class="hs-input"
                        style={{ width: '100%' }}
                        value={targetCageId}
                        onInput={(e) => setTargetCageId((e.currentTarget as HTMLInputElement).value)}
                      />
                    </div>
                  </div>
                </>
              )}

              {activeTransition.spec.needsReason && (
                <div>
                  <label for="hs-rma-reason" class="hs-meta">
                    AUDIT REASON (REQUIRED)
                  </label>
                  <textarea
                    id="hs-rma-reason"
                    required
                    rows={3}
                    class="hs-input"
                    style={{ width: '100%' }}
                    value={reason}
                    onInput={(e) => setReason((e.currentTarget as HTMLTextAreaElement).value)}
                  />
                </div>
              )}

              {(activeTransition.spec.needsBurnInPass || activeTransition.spec.needsBurnInFail) && (
                <div class="hs-portal-section">
                  <span class="hs-meta">AUTHORITATIVE SERVER GUARD</span>
                  <span style={{ fontSize: '11px', color: 'var(--hs-text-2)' }}>
                    The server verifies the recorded <code>dcgmi diag -r 3 -j</code> burn-in verdict, remap flags, and
                    soak window directly from SQL. Use &ldquo;Upload Burn-In&rdquo; first if not yet recorded.
                  </span>
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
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
              <div id="hs-burnin-title" class="hs-meta" style={{ color: 'var(--hs-text-1)' }}>
                UPLOAD BURN-IN (`dcgmi diag -r 3 -j`) — {burnInTarget.replacement_serial || burnInTarget.serial}
              </div>
              <button type="button" class="hs-btn" onClick={() => setBurnInTarget(null)}>
                Cancel
              </button>
            </div>
            <div class="hs-dialog-body" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <label for="hs-burnin-file" class="hs-meta">
                  LOAD JSON FILE
                </label>
                <input
                  id="hs-burnin-file"
                  type="file"
                  accept=".json,.txt"
                  onChange={(e) => {
                    const file = (e.currentTarget as HTMLInputElement).files?.[0];
                    if (file) {
                      void file.text().then((t) => setBurnInJsonText(t));
                    }
                  }}
                />
                <label for="hs-burnin-hrs" class="hs-meta">
                  SOAK HOURS
                </label>
                <input
                  id="hs-burnin-hrs"
                  type="number"
                  min={0}
                  max={168}
                  class="hs-input"
                  style={{ width: '70px' }}
                  value={burnInHoursAgo}
                  onInput={(e) => setBurnInHoursAgo((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
              <textarea
                aria-label="dcgmi diag JSON payload"
                rows={12}
                class="hs-input"
                style={{ width: '100%' }}
                value={burnInJsonText}
                onInput={(e) => setBurnInJsonText((e.currentTarget as HTMLTextAreaElement).value)}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button type="submit" class="hs-btn hs-btn-primary" disabled={busy} data-testid="btn-submit-burnin">
                  {busy ? 'Evaluating…' : 'Record Burn-In Result'}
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
              <div id="hs-lot-override-title" class="hs-meta" style={{ color: 'var(--hs-fault)' }}>
                ADMIN LOT QUARANTINE OVERRIDE — {overrideTarget.lotId} ({overrideTarget.skuClass})
              </div>
              <button type="button" class="hs-btn" onClick={() => setOverrideTarget(null)}>
                Cancel
              </button>
            </div>
            <div class="hs-dialog-body" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <p class="hs-meta" style={{ margin: 0 }}>
                Releasing a quarantined manufacturing lot re-enables its spares for MCF assignment and writes an
                immutable audit entry. Minimum 20 characters required.
              </p>
              <label for="hs-lot-override-reason" class="hs-meta">
                OVERRIDE JUSTIFICATION ({overrideReason.trim().length}/20 MIN)
              </label>
              <textarea
                id="hs-lot-override-reason"
                rows={4}
                required
                minLength={20}
                class="hs-input"
                style={{ width: '100%' }}
                value={overrideReason}
                onInput={(e) => setOverrideReason((e.currentTarget as HTMLTextAreaElement).value)}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button
                  type="submit"
                  class="hs-btn hs-btn-danger"
                  disabled={busy || overrideReason.trim().length < 20}
                  data-testid="btn-confirm-lot-override"
                >
                  {busy ? 'Releasing…' : 'Release Lot (Override)'}
                </button>
              </div>
            </div>
          </form>
        </dialog>
      )}
    </section>
  );
}
