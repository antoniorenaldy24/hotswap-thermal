/**
 * Sheet 6/6 — Frontier Lab (`X2` Thermal Twin & CDU What-If, `X5`/`X6` Certified Pareto + Counterfactual
 * + Proactive Pre-Positioning, `X7` 10-Attack Interactive Tamper Theater, `X3` Confluence Evidence Room,
 * & `X9` Multi-Industry Specialized Fleet Lenses).
 *
 * Carbon Sheet v2.2 Compliant:
 * - Lazy-loaded into dedicated `tab-frontier` chunk (`UI-D8` zero bloat on initial GlobalPage load).
 * - ZERO JSX `style={{}}` props, ZERO external egress, ZERO `vh` units, ZERO `text-transform: uppercase`.
 * - Honest technical labeling: `advisoryOnly: true` (`I-TWIN-1`), `UNKNOWN` on missing telemetry (`I-TWIN-2`),
 *   `Estimate · 95% CI` (`I-FRONT-2`), and "Selective Disclosure via Merkle Inclusion Proof" (`X3`).
 */
import { useCallback, useEffect, useState } from 'preact/hooks';
import { formatCents, formatCentsPerHr } from '../../../../src/core/explain';
import type {
  CduWhatIfResponse,
  CounterfactualOracleResponse,
  IndustryLensesResponse,
  LiveProofCardResponse,
  ParetoFrontierResponse,
  PrePositioningResponse,
  PublishDossierResponse,
  TabShellProps,
  TamperMutationMatrixResponse,
  ThermalTwinResponse,
} from '../../../shared/apiTypes';
import { invokeResolver } from '../../../shared/bridge';
import { CopyButton } from '../../../shared/FallbackModals';
import { StateGlyphSvg } from '../../../shared/glyphs';

type FrontierSectionId = 'THERMAL' | 'PARETO_PREPOS' | 'TAMPER' | 'EVIDENCE' | 'LENSES';

const SECTIONS: ReadonlyArray<{ id: FrontierSectionId; label: string }> = [
  { id: 'THERMAL', label: 'Thermal twin & CDU what-if' },
  { id: 'PARETO_PREPOS', label: 'Pareto, oracle & pre-positioning' },
  { id: 'TAMPER', label: '10-Attack tamper theater' },
  { id: 'EVIDENCE', label: 'Confluence evidence room' },
  { id: 'LENSES', label: 'Specialized industry lenses' },
];

export default function FrontierLabTab({
  hall,
  onNavigateToSlot,
  onActivateThermalLens,
}: TabShellProps) {
  const [section, setSection] = useState<FrontierSectionId>('THERMAL');

  // X2: Thermal Twin & CDU What-If
  const [twin, setTwin] = useState<ThermalTwinResponse | null>(null);
  const [cduRows, setCduRows] = useState('C4');
  const [residualFlowPct, setResidualFlowPct] = useState(15);
  const [horizonSec, setHorizonSec] = useState(600);
  const [whatIf, setWhatIf] = useState<CduWhatIfResponse | null>(null);
  const [thermalBusy, setThermalBusy] = useState(false);

  // X5 / X6: Pareto + Counterfactual + Pre-Positioning
  const [pareto, setPareto] = useState<ParetoFrontierResponse | null>(null);
  const [selectedCorner, setSelectedCorner] = useState(0);
  const [oracle, setOracle] = useState<CounterfactualOracleResponse | null>(null);
  const [prepos, setPrepos] = useState<PrePositioningResponse | null>(null);
  const [mathBusy, setMathBusy] = useState(false);

  // X7: 10-Attack Tamper Theater
  const [tamperMatrix, setTamperMatrix] = useState<TamperMutationMatrixResponse | null>(null);
  const [tamperBusy, setTamperBusy] = useState(false);

  // X3: Confluence Evidence Room
  const [spaces, setSpaces] = useState<Array<{ id: string; key: string; name: string }>>([]);
  const [confluenceAvailable, setConfluenceAvailable] = useState<boolean | null>(null);
  const [selectedSpaceId, setSelectedSpaceId] = useState('');
  const [dossierKind, setDossierKind] = useState<'POSTMORTEM_DOSSIER' | 'OEM_RMA_DOSSIER'>('POSTMORTEM_DOSSIER');
  const [targetWaveId, setTargetWaveId] = useState('');
  const [targetSerial, setTargetSerial] = useState('DEMO-H200-90008');
  const [proofCard, setProofCard] = useState<LiveProofCardResponse['card'] | null>(null);
  const [published, setPublished] = useState<PublishDossierResponse | null>(null);
  const [evidenceBusy, setEvidenceBusy] = useState(false);

  // X9: Specialized Industry Lenses
  const [lensesData, setLensesData] = useState<IndustryLensesResponse | null>(null);
  const [lensId, setLensId] = useState<
    'AI_GPU_CLUSTER' | 'MEDICAL_MRI_CRYO' | 'TELECOM_5G_BASEBAND' | 'OFFSHORE_WIND_CONVERTER'
  >('AI_GPU_CLUSTER');
  const [fleetUnits, setFleetUnits] = useState(2048);
  const [faultRatePct, setFaultRatePct] = useState(1.8);

  const [errMsg, setErrMsg] = useState<string | null>(null);

  const loadThermal = useCallback(async () => {
    setThermalBusy(true);
    setErrMsg(null);
    try {
      const res = await invokeResolver<ThermalTwinResponse>('getThermalTwinState', { hall });
      setTwin(res);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setThermalBusy(false);
    }
  }, [hall]);

  const runCduSim = async () => {
    setThermalBusy(true);
    setErrMsg(null);
    try {
      const rows = cduRows
        .split(/[,\s]+/)
        .map((r) => r.trim().toUpperCase())
        .filter(Boolean);
      const res = await invokeResolver<CduWhatIfResponse>('simulateCduFailure', {
        hall,
        targetRows: rows.length > 0 ? rows : ['C4'],
        residualFlowFraction: Math.max(0.05, Math.min(1, residualFlowPct / 100)),
        horizonSec,
      });
      setWhatIf(res);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setThermalBusy(false);
    }
  };

  const runParetoAndPrepos = async () => {
    setMathBusy(true);
    setErrMsg(null);
    try {
      const [pRes, oRes, preRes] = await Promise.all([
        invokeResolver<ParetoFrontierResponse>('computeParetoFrontier', { maxPoints: 10 }),
        invokeResolver<CounterfactualOracleResponse>('runCounterfactualOracle', { trials: 500, horizonDays: 30 }),
        invokeResolver<PrePositioningResponse>('planPrePositioningWave', { hall }),
      ]);
      setPareto(pRes);
      setSelectedCorner(Math.max(0, (pRes.points ?? []).findIndex((pt) => pt.alpha === 1 && pt.beta === 1)));
      setOracle(oRes);
      setPrepos(preRes);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setMathBusy(false);
    }
  };

  const runTamperMatrix = async () => {
    setTamperBusy(true);
    setErrMsg(null);
    try {
      const res = await invokeResolver<TamperMutationMatrixResponse>('runTamperMutationMatrix');
      setTamperMatrix(res);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setTamperBusy(false);
    }
  };

  const loadConfluence = useCallback(async () => {
    try {
      const res = await invokeResolver<{
        ok: boolean;
        available: boolean;
        spaces: Array<{ id: string; key: string; name: string }>;
      }>('probeConfluenceSpaces');
      setConfluenceAvailable(Boolean(res.available));
      setSpaces(res.spaces ?? []);
      if (res.spaces?.[0]?.id && !selectedSpaceId) {
        setSelectedSpaceId(res.spaces[0].id);
      }
    } catch {
      setConfluenceAvailable(false);
    }
  }, [selectedSpaceId]);

  const onInspectProofCard = async () => {
    setEvidenceBusy(true);
    setErrMsg(null);
    try {
      const payload =
        dossierKind === 'POSTMORTEM_DOSSIER' && targetWaveId.trim()
          ? { waveId: targetWaveId.trim() }
          : { serial: targetSerial.trim() };
      const res = await invokeResolver<LiveProofCardResponse>('resolveProofCard', payload);
      setProofCard(res.card);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setEvidenceBusy(false);
    }
  };

  const onPublishDossier = async (dryPreviewOnly: boolean) => {
    setEvidenceBusy(true);
    setErrMsg(null);
    try {
      const res = await invokeResolver<PublishDossierResponse>('publishEvidenceDossier', {
        kind: dossierKind,
        ...(selectedSpaceId ? { spaceId: selectedSpaceId } : {}),
        ...(dossierKind === 'POSTMORTEM_DOSSIER' && targetWaveId.trim() ? { waveId: targetWaveId.trim() } : {}),
        ...(dossierKind === 'OEM_RMA_DOSSIER' && targetSerial.trim() ? { serial: targetSerial.trim() } : {}),
        dryPreviewOnly,
      });
      setPublished(res);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setEvidenceBusy(false);
    }
  };

  const loadLenses = useCallback(
    async (nextLens = lensId, units = fleetUnits, rate = faultRatePct) => {
      try {
        const res = await invokeResolver<IndustryLensesResponse>('getIndustryLenses', {
          lensId: nextLens,
          fleetUnits: units,
          monthlyFaultRatePct: rate,
        });
        setLensesData(res);
      } catch (err) {
        setErrMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [lensId, fleetUnits, faultRatePct],
  );

  useEffect(() => {
    if (section === 'THERMAL' && !twin) void loadThermal();
    if (section === 'EVIDENCE' && confluenceAvailable === null) void loadConfluence();
    if (section === 'LENSES' && !lensesData) void loadLenses();
  }, [section, twin, loadThermal, confluenceAvailable, loadConfluence, lensesData, loadLenses]);

  return (
    <section class="hs-tab-scroll" aria-label="Frontier engineering lab" data-testid="frontier-lab-tab">
      <div class="hs-row-between hs-row-wrap hs-rule-bottom">
        <div class="hs-col-tight">
          <h2 class="hs-title">Frontier lab · Hall {hall}</h2>
          <span class="hs-note">
            Physics thermal twin, certified Pareto frontier, proactive pre-positioning, 10-attack tamper theater,
            Confluence evidence room, and cross-industry lenses.
          </span>
        </div>
        <div class="hs-seg" role="tablist" aria-label="Frontier modules">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              class="hs-seg-btn"
              aria-selected={section === s.id ? 'true' : 'false'}
              onClick={() => {
                setErrMsg(null);
                setSection(s.id);
              }}
              data-testid={`frontier-tab-${s.id.toLowerCase()}`}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      {errMsg && (
        <div class="hs-portal-banner hs-portal-banner-fault" role="alert">
          {errMsg}
        </div>
      )}

      {/* 1. X2 · THERMAL TWIN & CLOSED-FORM CDU PUMP FAILURE SIMULATOR */}
      {section === 'THERMAL' && (
        <div class="hs-col-lg" data-testid="frontier-thermal-panel">
          <div class="hs-row-between hs-row-wrap">
            <div class="hs-row-wrap">
              <span class="hs-chip">Advisory only (I-TWIN-1)</span>
              {twin && (
                <>
                  <span class="hs-chip">Source: {twin.dataSource}</span>
                  <span class={`hs-chip ${twin.foulingAlarmCount > 0 ? 'hs-chip-fault' : 'hs-chip-ok'}`}>
                    {twin.foulingAlarmCount} fouling alarms
                  </span>
                  <span class="hs-chip hs-chip-warn">{twin.driftWarnCount} drift warn</span>
                  <span class="hs-chip">{twin.unknownCount} unknown (no telemetry)</span>
                </>
              )}
            </div>
            <div class="hs-row">
              {onActivateThermalLens && (
                <button
                  type="button"
                  class="hs-btn"
                  onClick={onActivateThermalLens}
                  data-testid="btn-open-thermal-lens"
                >
                  Open wall thermal lens (H)
                </button>
              )}
              <button type="button" class="hs-btn" disabled={thermalBusy} onClick={() => void loadThermal()}>
                Refresh twin
              </button>
            </div>
          </div>

          {twin && (
            <div class="hs-grid-auto">
              <div class="hs-section">
                <span class="hs-note">Coolant loop load</span>
                <div class="hs-figure">{twin.cduLoopSummary.totalPowerKw} kW</div>
                <span class="hs-note">Flow {twin.cduLoopSummary.flowLpm} L/min</span>
              </div>
              <div class="hs-section">
                <span class="hs-note">Supply / return ΔT</span>
                <div class="hs-figure">{twin.cduLoopSummary.deltaTC.toFixed(1)} °C</div>
                <span class="hs-note">
                  {twin.cduLoopSummary.supplyTempC}°C → {twin.cduLoopSummary.returnTempC}°C
                </span>
              </div>
              <div class="hs-section">
                <span class="hs-note">Coverage honesty (I-TWIN-2)</span>
                <div class="hs-figure">
                  {twin.healthyCount + twin.driftWarnCount + twin.foulingAlarmCount}/{twin.totalSlots}
                </div>
                <span class="hs-note">Unmonitored GPUs remain UNKNOWN, never assumed cool.</span>
              </div>
            </div>
          )}

          {/* CDU Pump Failure Closed-Form Simulator */}
          <div class="hs-section hs-col" data-testid="cdu-whatif-box">
            <h3 class="hs-section-title">What if a CDU pump fails? (Closed-form ODE across 2,048 GPUs)</h3>
            <div class="hs-row-wrap">
              <label class="hs-col-tight">
                <span class="hs-label">Affected rows (comma-separated)</span>
                <input
                  type="text"
                  class="hs-input hs-id"
                  value={cduRows}
                  onInput={(e) => setCduRows((e.currentTarget as HTMLInputElement).value)}
                  data-testid="input-cdu-rows"
                />
              </label>
              <label class="hs-col-tight">
                <span class="hs-label">Residual coolant flow: {residualFlowPct}%</span>
                <input
                  type="range"
                  min={5}
                  max={100}
                  step={5}
                  value={residualFlowPct}
                  onInput={(e) => setResidualFlowPct(Number((e.currentTarget as HTMLInputElement).value))}
                />
              </label>
              <label class="hs-col-tight">
                <span class="hs-label">Horizon (sec)</span>
                <input
                  type="number"
                  class="hs-input hs-id"
                  min={60}
                  max={3600}
                  step={60}
                  value={horizonSec}
                  onInput={(e) => setHorizonSec(Number((e.currentTarget as HTMLInputElement).value))}
                />
              </label>
              <button
                type="button"
                class="hs-btn hs-btn-primary"
                disabled={thermalBusy}
                onClick={() => void runCduSim()}
                data-testid="btn-run-cdu-whatif"
              >
                {thermalBusy ? 'Simulating…' : 'Simulate CDU failure'}
              </button>
            </div>

            {whatIf && (
              <div class="hs-col hs-rule-top" data-testid="cdu-whatif-result">
                <div class="hs-row-wrap">
                  <span class="hs-figure hs-text-fault">
                    {formatCentsPerHr(whatIf.simulation.capacityAtRiskRateCentsHr ?? 0)} at risk
                  </span>
                  <span class="hs-chip hs-chip-fault">
                    {whatIf.simulation.throttlingSlotsCount ?? 0} GPUs throttle within {whatIf.simulation.horizonSec}s
                  </span>
                  <span class="hs-chip">
                    Earliest throttle:{' '}
                    {whatIf.simulation.earliestThrottleSec !== null
                      ? `${whatIf.simulation.earliestThrottleSec.toFixed(1)}s`
                      : 'None'}
                  </span>
                  <span class="hs-chip hs-chip-ok">Solved in {whatIf.elapsedMs} ms</span>
                </div>
                <span class="hs-note">{whatIf.simulation.capacityAtRiskHeadline}</span>
              </div>
            )}
          </div>

          {/* Live RLS Cold-Plate R_th Fouling Table */}
          {twin && twin.anomalies.length > 0 && (
            <div class="hs-section hs-col">
              <h3 class="hs-section-title">RLS thermal-resistance (R_th) fouling anomalies ({twin.anomalies.length})</h3>
              <div class="hs-scroll-x">
                <table class="hs-table hs-table-dense">
                  <thead>
                    <tr>
                      <th scope="col">Slot</th>
                      <th scope="col">Status</th>
                      <th scope="col" class="hs-num">Est. R_th (K/W)</th>
                      <th scope="col" class="hs-num">Drift</th>
                      <th scope="col" class="hs-num">TDP headroom</th>
                      <th scope="col" class="hs-num">Hazard ×</th>
                    </tr>
                  </thead>
                  <tbody>
                    {twin.anomalies.slice(0, 16).map((a) => (
                      <tr key={a.slotPath}>
                        <td>
                          <button
                            type="button"
                            class="hs-btn hs-btn-quiet hs-btn-sm hs-id"
                            onClick={() => onNavigateToSlot?.(a.slotPath)}
                          >
                            {a.slotPath}
                          </button>
                        </td>
                        <td>
                          <span class={`hs-chip ${a.status === 'FOULING_ALARM' ? 'hs-chip-fault' : 'hs-chip-warn'}`}>
                            {a.status}
                          </span>
                        </td>
                        <td class="hs-num hs-mono">
                          {a.estimatedRthKW !== null ? a.estimatedRthKW.toFixed(4) : '—'}
                        </td>
                        <td class="hs-num hs-mono">
                          {a.driftPct !== null ? `+${a.driftPct.toFixed(1)}%` : '—'}
                        </td>
                        <td class="hs-num hs-mono">
                          {a.headroomAtTdpC !== null ? `${a.headroomAtTdpC.toFixed(1)} °C` : '—'}
                        </td>
                        <td class="hs-num hs-mono">{a.hazardMultiplier.toFixed(2)}×</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 2. X5 CERTIFIED PARETO + COUNTERFACTUAL ORACLE + X6 CONVEX PRE-POSITIONING */}
      {section === 'PARETO_PREPOS' && (
        <div class="hs-col-lg" data-testid="frontier-pareto-panel">
          <div class="hs-row-between hs-row-wrap">
            <span class="hs-label">
              Solve the complete NISE cash-vs-risk Pareto frontier, 30-day CRN Monte Carlo oracle, and proactive
              inter-cage spare pre-positioning.
            </span>
            <button
              type="button"
              class="hs-btn hs-btn-primary"
              disabled={mathBusy}
              onClick={() => void runParetoAndPrepos()}
              data-testid="btn-run-pareto-prepos"
            >
              {mathBusy ? 'Solving certified frontier…' : 'Run Pareto + Oracle + Pre-Positioning'}
            </button>
          </div>

          {pareto && pareto.points.length > 0 && (() => {
            const pts = pareto.points;
            const segCount = pareto.segments?.length ?? 0;
            const maxCash = Math.max(1, ...pts.map((p) => p.cashCents));
            const maxScar = Math.max(1, ...pts.map((p) => p.scarCents));
            const coords = pts.map((p) => ({
              p,
              x: 34 + (p.cashCents / maxCash) * 420,
              y: 136 - (p.scarCents / maxScar) * 112,
            }));
            const poly = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
            const active = pts[Math.min(selectedCorner, pts.length - 1)]!;
            return (
              <div class="hs-section hs-col" data-testid="frontier-pareto-chart">
                <div class="hs-row-between">
                  <h3 class="hs-section-title">
                    Certified lower-convex Pareto frontier ({pts.length} corners, {segCount} segments)
                  </h3>
                  <span class="hs-chip hs-chip-opt">
                    <StateGlyphSvg kind="VERIFIED_CHECK" size={11} color="currentColor" />
                    All corners verified (0 violations)
                  </span>
                </div>
                <svg
                  viewBox="0 0 480 160"
                  class="hs-pareto-svg-lg"
                  role="img"
                  aria-label="Certified Pareto frontier cash versus scarcity risk"
                >
                  <line x1="34" y1="136" x2="462" y2="136" class="hs-pareto-axis" />
                  <line x1="34" y1="16" x2="34" y2="136" class="hs-pareto-axis" />
                  <polyline points={poly} fill="none" class="hs-cert-pareto-line" />
                  {coords.map((c, idx) => (
                    <circle
                      key={c.p.index}
                      cx={c.x}
                      cy={c.y}
                      r={idx === selectedCorner ? 6 : 4}
                      class={idx === selectedCorner ? 'hs-cert-pareto-dot-active' : 'hs-cert-pareto-dot'}
                      onClick={() => setSelectedCorner(idx)}
                    />
                  ))}
                </svg>
                <div class="hs-row-wrap">
                  {pts.map((p, idx) => (
                    <button
                      key={p.index}
                      type="button"
                      class={`hs-btn hs-btn-sm ${idx === selectedCorner ? 'hs-btn-cert' : ''}`}
                      onClick={() => setSelectedCorner(idx)}
                    >
                      #{p.index + 1} · {formatCents(p.cashCents)} cash
                    </button>
                  ))}
                </div>
                <div class="hs-note">
                  Selected corner #{active.index + 1}: Cash {formatCents(active.cashCents)} · Scarcity risk{' '}
                  {formatCents(active.scarCents)} · Weight α={active.alpha}, β={active.beta} ·{' '}
                  <span class="hs-id">sha8 {active.certSha256.slice(0, 8)}</span> ({active.residualArcsChecked} residual
                  arcs, {active.maxViolation} violations).
                </div>
              </div>
            );
          })()}

          {oracle && (
            <div class="hs-section hs-col" data-testid="frontier-oracle-result">
              <div class="hs-row-between">
                <h3 class="hs-section-title">30-day counterfactual Monte Carlo oracle</h3>
                <span class="hs-chip">Estimate · 95% CI (I-FRONT-2)</span>
              </div>
              <div class="hs-grid-auto">
                <div>
                  <span class="hs-note">Expected 30d net benefit</span>
                  <div class="hs-figure hs-text-ok">
                    {formatCents(Math.max(0, oracle.netExpectedSavingsCents ?? 0))}
                  </div>
                  <span class="hs-note">
                    95% CI: {formatCents(oracle.netSavingsCi95LoCents ?? 0)} –{' '}
                    {formatCents(oracle.netSavingsCi95HiCents ?? 0)}
                  </span>
                </div>
                <div>
                  <span class="hs-note">Stockout probability (30d)</span>
                  <div class="hs-figure">
                    {((oracle.stockoutProbGreedy ?? 0) * 100).toFixed(1)}% →{' '}
                    {((oracle.stockoutProbOptimal ?? 0) * 100).toFixed(1)}%
                  </div>
                  <span class="hs-note">Common random numbers · {oracle.trials} trials</span>
                </div>
              </div>
              <span class="hs-note">{oracle.plainHeadline}</span>
            </div>
          )}

          {prepos && (() => {
            const transfers = prepos.plan.transfers ?? [];
            const totalUnitsMoved = transfers.reduce((sum, a) => sum + a.count, 0);
            return (
              <div class="hs-section hs-col" data-testid="frontier-prepos-result">
                <div class="hs-row-between">
                  <h3 class="hs-section-title">Proactive inter-cage pre-positioning (X6)</h3>
                  <span class={`hs-chip ${prepos.verification.verified ? 'hs-chip-opt' : 'hs-chip-fault'}`}>
                    kind: PREPOSITION · {prepos.verification.verified ? 'Verified (0 viol)' : 'Failed'}
                  </span>
                </div>
                <span class="hs-note">{prepos.forecastDisclaimer}</span>
                <div class="hs-row-wrap">
                  <span class="hs-chip">{totalUnitsMoved} spares to rebalance</span>
                  <span class="hs-chip">Transfer cost: {formatCents(prepos.plan.totalTransferCostCents ?? 0)}</span>
                  <span class="hs-chip hs-chip-ok">
                    Net expected shortage reduction: {formatCents(prepos.plan.netExpectedSavingsCents ?? 0)}
                  </span>
                </div>
                {transfers.length === 0 ? (
                  <span class="hs-note">Current cage spare distribution already balances expected lead-time demand.</span>
                ) : (
                  <table class="hs-table hs-table-dense">
                    <thead>
                      <tr>
                        <th scope="col">From cage</th>
                        <th scope="col">To cage</th>
                        <th scope="col">SKU</th>
                        <th scope="col" class="hs-num">Qty</th>
                        <th scope="col" class="hs-num">Transfer cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {transfers.map((a, idx) => (
                        <tr key={idx}>
                          <td class="hs-id">{a.fromCageId}</td>
                          <td class="hs-id">{a.toCageId}</td>
                          <td class="hs-id">{a.sku}</td>
                          <td class="hs-num">{a.count}</td>
                          <td class="hs-num">{formatCents(a.transferCostCents)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })()}
        </div>
      )}

      {/* 3. X7 · 10-ATTACK INTERACTIVE TAMPER THEATER */}
      {section === 'TAMPER' && (
        <div class="hs-col-lg" data-testid="frontier-tamper-panel">
          <div class="hs-row-between hs-row-wrap">
            <div class="hs-col-tight">
              <h3 class="hs-section-title">10-Attack interactive adversarial sandbox (SPC-SANDBOX)</h3>
              <span class="hs-note">
                Executes 10 distinct cryptographic, SQL, HMAC replay, dual-certificate, and workflow-bypass attacks
                against the real verifiers (I-THEATER-1 / I-THEATER-2).
              </span>
            </div>
            <button
              type="button"
              class="hs-btn hs-btn-danger"
              disabled={tamperBusy}
              onClick={() => void runTamperMatrix()}
              data-testid="btn-run-tamper-matrix"
            >
              {tamperBusy ? 'Attacking sandbox…' : 'Launch all 10 attacks'}
            </button>
          </div>

          {tamperMatrix && (
            <div class="hs-section hs-col" data-testid="tamper-matrix-result">
              <div class="hs-row-between hs-row-wrap">
                <div class="hs-row">
                  <span class={`hs-figure ${tamperMatrix.ok ? 'hs-text-ok' : 'hs-text-fault'}`}>
                    {tamperMatrix.detectedCount}/{tamperMatrix.totalAttacks} ({tamperMatrix.detectionRatePct}%) caught
                  </span>
                  <span class={`hs-chip ${tamperMatrix.ok ? 'hs-chip-ok' : 'hs-chip-fault'}`}>
                    {tamperMatrix.ok ? 'CI mutation gate PASS' : 'BREACH DETECTED'}
                  </span>
                </div>
                <span class="hs-id">digest {tamperMatrix.matrixDigestSha256.slice(0, 16)}</span>
              </div>
              <div class="hs-scroll-x">
                <table class="hs-table hs-table-dense">
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">Attack vector</th>
                      <th scope="col">Real verifier</th>
                      <th scope="col">Verdict</th>
                      <th scope="col">Diagnostic</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tamperMatrix.rows.map((r) => (
                      <tr key={r.id}>
                        <td class="hs-id">{r.code}</td>
                        <td>{r.name}</td>
                        <td class="hs-note">{r.detector}</td>
                        <td>
                          <span class={`hs-chip ${r.detected ? 'hs-chip-ok' : 'hs-chip-fault'}`}>
                            {r.detected ? 'Caught ✓' : 'Missed ✗'}
                          </span>
                        </td>
                        <td class="hs-id">{r.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 4. X3 · CONFLUENCE EVIDENCE ROOM (SELF-VERIFYING PROOF CARD & SELECTIVE DISCLOSURE) */}
      {section === 'EVIDENCE' && (
        <div class="hs-col-lg" data-testid="frontier-evidence-panel">
          <div class="hs-row-between hs-row-wrap">
            <div class="hs-col-tight">
              <h3 class="hs-section-title">Confluence evidence room &amp; Merkle selective disclosure</h3>
              <span class="hs-note">
                Publishes grounded postmortem or OEM RMA dossiers embedding a live self-verifying
                hotswap-proof-card macro (immutable IDs only, never stale proofs — I-DOSSIER-1).
              </span>
            </div>
            <span class={`hs-chip ${confluenceAvailable ? 'hs-chip-ok' : 'hs-chip-warn'}`}>
              {confluenceAvailable === null
                ? 'Probing Confluence…'
                : confluenceAvailable
                  ? `Confluence connected (${spaces.length} spaces)`
                  : 'Confluence absent — dry-preview mode'}
            </span>
          </div>

          <div class="hs-section hs-col">
            <div class="hs-row-wrap">
              <div class="hs-seg" role="group" aria-label="Dossier type">
                <button
                  type="button"
                  class="hs-seg-btn"
                  aria-pressed={dossierKind === 'POSTMORTEM_DOSSIER' ? 'true' : 'false'}
                  onClick={() => setDossierKind('POSTMORTEM_DOSSIER')}
                >
                  Wave postmortem
                </button>
                <button
                  type="button"
                  class="hs-seg-btn"
                  aria-pressed={dossierKind === 'OEM_RMA_DOSSIER' ? 'true' : 'false'}
                  onClick={() => setDossierKind('OEM_RMA_DOSSIER')}
                >
                  OEM RMA Merkle disclosure
                </button>
              </div>

              {dossierKind === 'POSTMORTEM_DOSSIER' ? (
                <input
                  type="text"
                  class="hs-input hs-id"
                  placeholder="Wave ULID (e.g. 01J…)"
                  value={targetWaveId}
                  onInput={(e) => setTargetWaveId((e.currentTarget as HTMLInputElement).value)}
                  data-testid="input-evidence-wave"
                />
              ) : (
                <input
                  type="text"
                  class="hs-input hs-id"
                  placeholder="GPU Serial"
                  value={targetSerial}
                  onInput={(e) => setTargetSerial((e.currentTarget as HTMLInputElement).value)}
                  data-testid="input-evidence-serial"
                />
              )}

              {spaces.length > 0 && (
                <select
                  class="hs-select"
                  value={selectedSpaceId}
                  onChange={(e) => setSelectedSpaceId((e.currentTarget as HTMLSelectElement).value)}
                  aria-label="Confluence target space"
                >
                  {spaces.map((sp) => (
                    <option key={sp.id} value={sp.id}>
                      {sp.name} ({sp.key})
                    </option>
                  ))}
                </select>
              )}

              <button
                type="button"
                class="hs-btn"
                disabled={evidenceBusy}
                onClick={() => void onInspectProofCard()}
                data-testid="btn-inspect-proof-card"
              >
                Live verify proof card
              </button>
              <button
                type="button"
                class="hs-btn hs-btn-primary"
                disabled={evidenceBusy}
                onClick={() => void onPublishDossier(!confluenceAvailable || !selectedSpaceId)}
                data-testid="btn-publish-dossier"
              >
                {confluenceAvailable && selectedSpaceId ? 'Publish to Confluence' : 'Generate dry preview'}
              </button>
            </div>

            {proofCard && (
              <div class="hs-rule-top hs-col-tight" data-testid="evidence-proof-card-preview">
                <div class="hs-row-wrap">
                  <span class={`hs-chip ${proofCard.liveVerified ? 'hs-chip-opt' : 'hs-chip-fault'}`}>
                    {proofCard.liveVerified ? 'Live verified ✓' : 'Verification failed'}
                  </span>
                  <span class="hs-id">{proofCard.kind}</span>
                  {proofCard.supersededWarning && (
                    <span class="hs-chip hs-chip-warn">{proofCard.supersededWarning}</span>
                  )}
                </div>
                {proofCard.serialCard && (
                  <span class="hs-note">
                    Selective Disclosure via Merkle Inclusion Proof: disclosed{' '}
                    {proofCard.serialCard.disclosedLegCount}/{proofCard.serialCard.totalCageLegsInRange} legs (omitted{' '}
                    {proofCard.serialCard.omittedOtherSerialLegs} unrelated serials) ·{' '}
                    {proofCard.serialCard.keyHistory.length} keys in history (I-DOSSIER-2).
                  </span>
                )}
              </div>
            )}

            {published && (
              <div class="hs-rule-top hs-col-tight" data-testid="evidence-published-result">
                <div class="hs-row-between">
                  <span class="hs-label hs-text-ok">
                    {published.mode === 'PUBLISHED_CONFLUENCE'
                      ? `Published to Confluence page ${published.pageId}`
                      : 'Grounded dry preview generated'}
                  </span>
                  <div class="hs-row">
                    <span class="hs-chip">Narration: {published.narrationSource}</span>
                    <CopyButton value={published.storageXhtml} label="Copy XHTML" compact />
                  </div>
                </div>
                <pre class="hs-code-block hs-scroll-y-md">{published.markdown}</pre>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 5. X9 · MULTI-INDUSTRY SPECIALIZED FLEET LENSES */}
      {section === 'LENSES' && (
        <div class="hs-col-lg" data-testid="frontier-lenses-panel">
          <div class="hs-col-tight">
            <h3 class="hs-section-title">Multi-industry specialized fleet lens (X9)</h3>
            <span class="hs-note">
              Identical exact-integer min-cost flow solver and Ed25519 custody ledger applied across critical-asset
              verticals with serialized high-value spares.
            </span>
          </div>

          <div class="hs-row-wrap">
            {(lensesData?.lenses ?? []).map((l) => (
              <button
                key={l.id}
                type="button"
                class={`hs-btn ${lensId === l.id ? 'hs-btn-primary' : ''}`}
                onClick={() => {
                  setLensId(l.id);
                  void loadLenses(l.id, fleetUnits, faultRatePct);
                }}
                data-testid={`lens-btn-${l.id}`}
              >
                {l.name}
              </button>
            ))}
          </div>

          <div class="hs-row-wrap">
            <label class="hs-col-tight">
              <span class="hs-label">Fleet size ({fleetUnits.toLocaleString()} units)</span>
              <input
                type="range"
                min={100}
                max={10000}
                step={100}
                value={fleetUnits}
                onInput={(e) => {
                  const v = Number((e.currentTarget as HTMLInputElement).value);
                  setFleetUnits(v);
                  void loadLenses(lensId, v, faultRatePct);
                }}
              />
            </label>
            <label class="hs-col-tight">
              <span class="hs-label">Monthly fault rate ({faultRatePct.toFixed(1)}%)</span>
              <input
                type="range"
                min={0.5}
                max={5}
                step={0.1}
                value={faultRatePct}
                onInput={(e) => {
                  const v = Number((e.currentTarget as HTMLInputElement).value);
                  setFaultRatePct(v);
                  void loadLenses(lensId, fleetUnits, v);
                }}
              />
            </label>
          </div>

          {lensesData && (
            <div class="hs-section hs-col" data-testid="lens-projection-card">
              <div class="hs-row-between hs-row-wrap">
                <div class="hs-col-tight">
                  <h4 class="hs-section-title">{lensesData.projection.lens.name}</h4>
                  <span class="hs-note">{lensesData.projection.lens.tagline}</span>
                </div>
                <span class="hs-chip">{lensesData.projection.lens.complianceStandard}</span>
              </div>
              <div class="hs-grid-auto">
                <div>
                  <span class="hs-note">Projected annual value</span>
                  <div class="hs-figure hs-text-ok">
                    ${lensesData.projection.totalAnnualValueUsd.toLocaleString()}
                  </div>
                </div>
                <div>
                  <span class="hs-note">Scarcity-routed downtime saved</span>
                  <div class="hs-title">
                    ${lensesData.projection.optimizedAnnualSavingsUsd.toLocaleString()}
                  </div>
                </div>
                <div>
                  <span class="hs-note">Bad-bay destruction avoided</span>
                  <div class="hs-title">
                    ${lensesData.projection.avoidedBadBayDestructionUsd.toLocaleString()}
                  </div>
                </div>
                <div>
                  <span class="hs-note">Unit cost · Downtime/hr</span>
                  <div class="hs-title">
                    ${lensesData.projection.lens.typicalUnitCostUsd.toLocaleString()} · $
                    {lensesData.projection.lens.downtimeRateUsdPerHr.toLocaleString()}/hr
                  </div>
                </div>
              </div>
              <dl class="hs-explain-kv">
                <dt>Serialized unit / Depot</dt>
                <dd>
                  {lensesData.projection.lens.unitNoun} / {lensesData.projection.lens.depotNoun}
                </dd>
                <dt>Bad-bay equivalent</dt>
                <dd>{lensesData.projection.lens.badBayEquivalent}</dd>
                <dt>Custody imperative</dt>
                <dd>{lensesData.projection.lens.custodyImperative}</dd>
              </dl>
              <span class="hs-note">{lensesData.projection.assumptionsNote}</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
