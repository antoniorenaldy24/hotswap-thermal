/**
 * Solve Plan Push Drawer (`05` v2.2 §6.4, §6.12 Copy Contract, UI-V2-03, UI-V2-07).
 *
 * Carbon Sheet upgrades:
 * - Removes duplicate Greedy/Optimal/Both segmented control (now lives solely in command bar — fixes P1-5).
 * - Honest modeled-cost & cash-equivalent framing (never displays confusing negative "savings"; shows
 *   `Costs $10.29 more in cash` + plain explanation when scarcity shadow price trades cash for stockout safety).
 * - Verbatim `GREEDY_BASELINE_LABEL` always rendered (`05` §6.12).
 * - Certified badge pairs `"Optimal ✓"` directly adjacent to Dual Certificate verification status (`05` §6.12).
 * - Two-line non-clipping assignment table cells that fit cleanly at 320 px drawer width (fixes P1-5).
 * - Zero JSX `style={{}}` props!
 */
import { useState } from 'preact/hooks';
import { cost60ToDisplayCents, formatCents, GREEDY_BASELINE_LABEL } from '../../../../src/core/explain';
import type {
  CounterfactualOracleResponse,
  ParetoFrontierResponse,
  SolvePlanResponse,
} from '../../../shared/apiTypes';
import { createClientRequestId, invokeResolver } from '../../../shared/bridge';
import { StateGlyphSvg } from '../../../shared/glyphs';

export interface SolvePlanDrawerProps {
  plan: SolvePlanResponse;
  activeCascadeSeed: number | null;
  canEdit: boolean;
  onOpenCertificate: () => void;
  onSelectSlot: (slotPath: string) => void;
  onWaveCommitted: (jiraIssueKey: string | null) => void;
  onClose: () => void;
}

export function SolvePlanDrawer({
  plan,
  activeCascadeSeed,
  canEdit,
  onOpenCertificate,
  onSelectSlot,
  onWaveCommitted,
  onClose,
}: SolvePlanDrawerProps) {
  const [committing, setCommitting] = useState(false);
  const [commitMsg, setCommitMsg] = useState<string | null>(null);
  const [pareto, setPareto] = useState<ParetoFrontierResponse | null>(null);
  const [oracle, setOracle] = useState<CounterfactualOracleResponse | null>(null);
  const [selectedCornerIdx, setSelectedCornerIdx] = useState<number>(0);
  const [frontierBusy, setFrontierBusy] = useState(false);
  const [frontierErr, setFrontierErr] = useState<string | null>(null);

  const onComputeFrontierAndOracle = async () => {
    setFrontierBusy(true);
    setFrontierErr(null);
    try {
      const [pRes, oRes] = await Promise.all([
        invokeResolver<ParetoFrontierResponse>('computeParetoFrontier', {
          spareCapMode: plan.mode ?? 'HARD_STALL',
          maxPoints: 10,
        }),
        invokeResolver<CounterfactualOracleResponse>('runCounterfactualOracle', {
          ...(plan.waveId ? { waveId: plan.waveId } : {}),
          spareCapMode: plan.mode ?? 'HARD_STALL',
          trials: 500,
          horizonDays: 30,
        }),
      ]);
      setPareto(pRes);
      setOracle(oRes);
      const defIdx = Math.max(0, (pRes.points ?? []).findIndex((pt) => pt.alpha === 1 && pt.beta === 1));
      setSelectedCornerIdx(defIdx);
    } catch (err) {
      setFrontierErr(err instanceof Error ? err.message : String(err));
    } finally {
      setFrontierBusy(false);
    }
  };

  const assignments = plan.assignments ?? [];
  const greedyAssignments = plan.greedyAssignments ?? [];
  const blockedBays = plan.blockedBays ?? [];
  const cert = plan.certificate;

  const optObjCents = plan.optimal ? cost60ToDisplayCents(plan.optimal.obj60) : 0;
  const greedyObjCents = plan.greedy ? cost60ToDisplayCents(plan.greedy.obj60) : 0;
  const optCashCents = plan.optimal ? cost60ToDisplayCents(plan.optimal.cash60) : 0;
  const greedyCashCents = plan.greedy ? cost60ToDisplayCents(plan.greedy.cash60) : 0;

  const objSavingsCents = plan.savings?.objectiveCents ?? Math.max(0, greedyObjCents - optObjCents);
  const cashSavingsCents = plan.savings?.cashCents ?? greedyCashCents - optCashCents;
  const objSavingsPct = greedyObjCents > 0 ? ((objSavingsCents / greedyObjCents) * 100).toFixed(1) : '0.0';

  const greedyBySlot = new Map(greedyAssignments.map((g) => [g.slotPath, g]));

  const onCommit = async () => {
    if (!plan.waveId || !plan.planDigest) return;
    setCommitting(true);
    setCommitMsg(null);
    try {
      const res = await invokeResolver<{ ok: boolean; jiraIssueKey?: string | null; status?: string }>('commitWave', {
        waveId: plan.waveId,
        planDigest: plan.planDigest,
        idempotencyKey: createClientRequestId('commit'),
      });
      setCommitMsg(
        res.jiraIssueKey
          ? `Wave ${res.jiraIssueKey} committed. Remote hands can start scanning.`
          : `Wave committed (${res.status ?? 'ACTIVE'}).`,
      );
      onWaveCommitted(res.jiraIssueKey ?? null);
    } catch (err) {
      setCommitMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  };

  return (
    <aside class="hs-drawer" aria-label="Swap plan" data-testid="solve-plan-drawer">
      <div class="hs-drawer-head">
        <div class="hs-col-tight">
          <div class="hs-section-title">Swap plan</div>
          <div class="hs-id hs-ink-2">
            Wave {plan.waveId?.slice(0, 12) ?? '—'} · {plan.solverMs ?? 0} ms
            {activeCascadeSeed !== null ? ` · seed ${activeCascadeSeed}` : ''}
          </div>
        </div>
        <button type="button" class="hs-btn hs-btn-quiet hs-btn-icon" aria-label="Dismiss" onClick={onClose}>
          ×
        </button>
      </div>

      <div class="hs-drawer-body">
        {/* Certified Optimal status row (`05` §6.12: "Optimal" directly adjacent to certificate status) */}
        {cert && (
          <div class="hs-drawer-section">
            <div class="hs-row-between">
              <span class={`hs-chip ${cert.verified ? 'hs-chip-opt' : 'hs-chip-fault'}`}>
                <StateGlyphSvg
                  kind={cert.verified ? 'VERIFIED_CHECK' : 'FAULT_X'}
                  size={11}
                  color="currentColor"
                />
                Optimal · dual certificate {cert.verified ? 'verified' : 'unverified'}
              </span>
              <button
                type="button"
                class="hs-btn hs-btn-cert hs-btn-sm"
                onClick={onOpenCertificate}
                data-testid="open-cert-badge"
              >
                Certificate <kbd>C</kbd>
              </button>
            </div>
            <div class="hs-note">
              {cert.maxViolation} violations in {cert.residualArcsChecked.toLocaleString()} residual arcs ·{' '}
              <span class="hs-id">sha8 {cert.certSha256.slice(0, 8)}</span>
            </div>
          </div>
        )}

        {/* Honest Modeled vs Cash Savings */}
        <div class="hs-drawer-section">
          <div class="hs-col-tight">
            <div class="hs-figure hs-cert-accent">Saves {formatCents(objSavingsCents)}</div>
            <div class="hs-label">in modeled cost</div>
            <div class="hs-note">
              {objSavingsPct}% below the greedy baseline ({formatCents(optObjCents)} vs {formatCents(greedyObjCents)}).
              Modeled cost includes spare scarcity shadow price (π_j).
            </div>
          </div>

          <div class="hs-col-tight hs-rule-top">
            <div class={`hs-section-title ${cashSavingsCents >= 0 ? 'hs-text-ok' : 'hs-text-warn'}`}>
              {cashSavingsCents >= 0
                ? `Saves ${formatCents(cashSavingsCents)} in cash`
                : `Costs ${formatCents(Math.abs(cashSavingsCents))} more in cash`}
            </div>
            <div class="hs-note">
              {formatCents(optCashCents)} vs {formatCents(greedyCashCents)}.{' '}
              {plan.savings?.framingNote ??
                (cashSavingsCents < 0
                  ? 'Preserves scarce local spares for higher-impact faults instead of draining the nearest cage.'
                  : 'Direct labor and downtime savings before scarcity shadow pricing.')}
            </div>
          </div>

          {/* Required Copy Contract: Verbatim Greedy Baseline (`05` §6.12) */}
          <div class="hs-note hs-rule-top" data-testid="greedy-baseline-note">
            {GREEDY_BASELINE_LABEL}
          </div>
        </div>

        {/* X5 · Certified Pareto Frontier & 30-Day Counterfactual Oracle */}
        <div class="hs-drawer-section" data-testid="drawer-pareto-section">
          <div class="hs-row-between">
            <h3 class="hs-section-title">Pareto frontier &amp; 30d oracle</h3>
            <button
              type="button"
              class="hs-btn hs-btn-sm"
              disabled={frontierBusy}
              onClick={() => void onComputeFrontierAndOracle()}
              data-testid="btn-compute-pareto-drawer"
            >
              {frontierBusy ? 'Computing…' : pareto ? 'Recompute' : 'Analyze trade-off'}
            </button>
          </div>
          {frontierErr && <div class="hs-note hs-text-fault">{frontierErr}</div>}
          {oracle && (
            <div class="hs-col-tight hs-mt-1" data-testid="drawer-counterfactual-readout">
              <div class="hs-row-between">
                <span class="hs-label hs-text-ok">
                  Expected 30d benefit: {formatCents(Math.max(0, oracle.netExpectedSavingsCents ?? 0))}
                </span>
                <span class="hs-chip">Estimate · 95% CI</span>
              </div>
              <span class="hs-note">
                Stockout risk: {((oracle.stockoutProbGreedy ?? 0) * 100).toFixed(1)}% (greedy) →{' '}
                {((oracle.stockoutProbOptimal ?? 0) * 100).toFixed(1)}% (certified) · {oracle.trials} CRN trials.
              </span>
            </div>
          )}
          {pareto && pareto.points.length > 0 && (() => {
            const pts = pareto.points;
            const maxCash = Math.max(1, ...pts.map((p) => p.cashCents));
            const maxScar = Math.max(1, ...pts.map((p) => p.scarCents));
            const coords = pts.map((p) => ({
              p,
              x: 22 + (p.cashCents / maxCash) * 236,
              y: 88 - (p.scarCents / maxScar) * 72,
            }));
            const poly = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
            const activePt = pts[Math.min(selectedCornerIdx, pts.length - 1)]!;
            return (
              <div class="hs-col-tight hs-mt-2" data-testid="drawer-pareto-chart">
                <svg
                  viewBox="0 0 280 106"
                  class="hs-pareto-svg"
                  role="img"
                  aria-label="Certified cash versus scarcity risk Pareto frontier"
                >
                  <line x1="22" y1="88" x2="262" y2="88" class="hs-pareto-axis" />
                  <line x1="22" y1="12" x2="22" y2="88" class="hs-pareto-axis" />
                  <polyline points={poly} fill="none" class="hs-cert-pareto-line" />
                  {coords.map((c, idx) => (
                    <circle
                      key={c.p.index}
                      cx={c.x}
                      cy={c.y}
                      r={idx === selectedCornerIdx ? 4.5 : 3}
                      class={idx === selectedCornerIdx ? 'hs-cert-pareto-dot-active' : 'hs-cert-pareto-dot'}
                      onClick={() => setSelectedCornerIdx(idx)}
                    />
                  ))}
                </svg>
                <div class="hs-note">
                  Corner #{activePt.index + 1}/{pts.length}: Cash {formatCents(activePt.cashCents)} · Risk{' '}
                  {formatCents(activePt.scarCents)} ·{' '}
                  <span class="hs-cert-accent">
                    {activePt.verified ? `certified (${activePt.maxViolation} viol)` : 'unverified'}
                  </span>
                </div>
              </div>
            );
          })()}
        </div>

        {/* Two-line non-clipping Assignment Table (fits cleanly in 320px drawer — P1-5) */}
        <div class="hs-drawer-section">
          <h3 class="hs-section-title">Assignments ({assignments.length})</h3>
          {assignments.length === 0 ? (
            <div class="hs-note">No eligible faulted slots require swaps in this scope.</div>
          ) : (
            <table class="hs-table hs-table-dense">
              <thead>
                <tr>
                  <th scope="col">Slot &amp; spare</th>
                  <th scope="col" class="hs-num">
                    Δ vs greedy
                  </th>
                </tr>
              </thead>
              <tbody>
                {assignments.map((a) => {
                  const g = greedyBySlot.get(a.slotPath);
                  const delta = g ? g.edgeCostCents - a.edgeCostCents : 0;
                  const differs = g ? g.sourceCage !== a.sourceCage || g.kind !== a.kind : false;
                  return (
                    <tr key={a.slotPath}>
                      <td>
                        <div class="hs-col-tight">
                          <button
                            type="button"
                            class="hs-btn hs-btn-quiet hs-btn-sm hs-id"
                            onClick={() => onSelectSlot(a.slotPath)}
                          >
                            {a.slotPath}
                          </button>
                          <span class="hs-note">
                            <span class="hs-id">{a.kind === 'EXPEDITE_RMA' ? 'OEM expedite' : a.sourceCage ?? '—'}</span>
                            {' · '}
                            <span class="hs-id">{a.serial ? `…${a.serial.slice(-6)}` : 'RMA'}</span>
                          </span>
                        </div>
                      </td>
                      <td
                        class={`hs-num hs-nowrap ${
                          differs ? (delta > 0 ? 'hs-text-ok' : 'hs-text-warn') : 'hs-ink-3'
                        }`}
                      >
                        {differs
                          ? delta === 0
                            ? 'Rerouted'
                            : `${delta > 0 ? '−' : '+'}${formatCents(Math.abs(delta))}`
                          : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Blocked Bays Withheld */}
        {blockedBays.length > 0 && (
          <div class="hs-drawer-section">
            <h3 class="hs-section-title hs-text-bay">Blocked bays withheld ({blockedBays.length})</h3>
            {blockedBays.map((b) => (
              <div key={b.slotPath} class="hs-col-tight">
                <button
                  type="button"
                  class="hs-btn hs-btn-quiet hs-btn-sm hs-id hs-text-bay"
                  onClick={() => onSelectSlot(b.slotPath)}
                >
                  {b.slotPath}
                </button>
                <span class="hs-note">{b.headline}</span>
              </div>
            ))}
          </div>
        )}

        {/* Commit Action (sole primary filled button inside drawer) */}
        {canEdit && plan.waveId && plan.planDigest && assignments.length > 0 && (
          <div class="hs-drawer-section">
            <button
              type="button"
              class="hs-btn hs-btn-primary"
              disabled={committing}
              onClick={() => void onCommit()}
              data-testid="btn-commit-wave"
            >
              {committing ? 'Reserving spares and creating ticket…' : 'Commit swap wave'}
            </button>
            {commitMsg && (
              <div class="hs-label" role="status">
                {commitMsg}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
