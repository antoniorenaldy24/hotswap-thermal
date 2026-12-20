/**
 * Solve Plan Push Drawer (`05_UI_UX_REALTIME_DEMO.md` §6.4, §6.12 Copy Contract, `UI-D4`, `UI-D6`).
 *
 * Displays:
 * - Objective & Cash-Equivalent comparison cards with honest savings in `$`
 * - REQUIRED Greedy baseline definition (`copy-lint` enforced!)
 * - Greedy | Optimal | Both arrow toggle + Hall Tilt 3D lens toggle
 * - Assignment table (with delta vs greedy) + Blocked bays list
 * - Certified Dual Certificate badge opening the Dual Certificate Drawer (`c`)
 * - Commit Wave button (`commitWave` with idempotency key)
 */
import { useState } from 'preact/hooks';
import { cost60ToDisplayCents, formatCents, GREEDY_BASELINE_LABEL } from '../../../../src/core/explain';
import type { SolvePlanResponse } from '../../../shared/apiTypes';
import { createClientRequestId, invokeResolver } from '../../../shared/bridge';
import { StateGlyphSvg } from '../../../shared/glyphs';
import type { ArrowMode } from './RackWall';

export interface SolvePlanDrawerProps {
  plan: SolvePlanResponse;
  arrowMode: ArrowMode;
  tilted: boolean;
  activeCascadeSeed: number | null;
  canEdit: boolean;
  onArrowModeChange: (mode: ArrowMode) => void;
  onToggleTilt: () => void;
  onOpenCertificate: () => void;
  onSelectSlot: (slotPath: string) => void;
  onWaveCommitted: (jiraIssueKey: string | null) => void;
  onClose: () => void;
}

export function SolvePlanDrawer({
  plan,
  arrowMode,
  tilted,
  activeCascadeSeed,
  canEdit,
  onArrowModeChange,
  onToggleTilt,
  onOpenCertificate,
  onSelectSlot,
  onWaveCommitted,
  onClose,
}: SolvePlanDrawerProps) {
  const [committing, setCommitting] = useState(false);
  const [commitMsg, setCommitMsg] = useState<string | null>(null);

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
          ? `Wave committed → Jira ${res.jiraIssueKey} (${res.status ?? 'ACTIVE'})`
          : `Wave committed (${res.status ?? 'ACTIVE'})`,
      );
      onWaveCommitted(res.jiraIssueKey ?? null);
    } catch (err) {
      setCommitMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  };

  return (
    <aside class="hs-drawer" aria-label="Swap wave plan" data-testid="solve-plan-drawer">
      <div class="hs-drawer-head">
        <div>
          <div class="hs-meta">
            CERTIFIED SWAP PLAN{activeCascadeSeed !== null ? ` · SEED ${activeCascadeSeed}` : ''}
          </div>
          <div class="hs-mono" style={{ fontSize: '12px', fontWeight: 600 }}>
            WAVE {plan.waveId?.slice(0, 12) ?? '—'} · {plan.solverMs ?? 0}ms
          </div>
        </div>
        <button type="button" class="hs-btn hs-btn-icon" aria-label="Close plan drawer" onClick={onClose}>
          ×
        </button>
      </div>

      <div class="hs-drawer-body">
        {/* Certified Optimal Badge (always paired with certificate status — `05` §6.12 copy contract) */}
        {cert && (
          <button
            type="button"
            class="hs-section"
            style={{
              borderColor: cert.verified ? 'var(--hs-optimal)' : 'var(--hs-fault)',
              textAlign: 'start',
              cursor: 'pointer',
            }}
            onClick={onOpenCertificate}
            data-testid="open-cert-badge"
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span class="hs-mono" style={{ fontSize: '11px', fontWeight: 600, color: 'var(--hs-optimal)' }}>
                <StateGlyphSvg kind="VERIFIED_CHECK" size={11} color="var(--hs-optimal)" />{' '}
                Optimal · dual certificate {cert.verified ? 'verified' : 'UNVERIFIED'} · {cert.maxViolation} violations
              </span>
              <span class="hs-meta">OPEN (C) →</span>
            </div>
            <div class="hs-meta">
              {cert.residualArcsChecked.toLocaleString()} residual arcs checked · sha8:{cert.certSha256.slice(0, 8)}
            </div>
          </button>
        )}

        {/* Objective & Cash Comparison Cards */}
        <div class="hs-section">
          <h3 class="hs-section-title">OBJECTIVE &amp; CASH-EQUIVALENT SAVINGS</h3>
          <div class="hs-metric-pair">
            <div class="hs-metric-box">
              <div class="hs-meta">OBJECTIVE SAVINGS (INCL. π_j)</div>
              <div class="hs-num-hero" style={{ color: 'var(--hs-optimal)' }}>
                {formatCents(objSavingsCents)}
              </div>
              <div class="hs-meta">
                {objSavingsPct}% vs greedy ({formatCents(optObjCents)} vs {formatCents(greedyObjCents)})
              </div>
            </div>
            <div class="hs-metric-box">
              <div class="hs-meta">CASH-EQUIVALENT SAVINGS</div>
              <div
                class="hs-num-hero"
                style={{ color: cashSavingsCents >= 0 ? 'var(--hs-verified)' : 'var(--hs-warn)' }}
              >
                {formatCents(cashSavingsCents)}
              </div>
              <div class="hs-meta">
                {formatCents(optCashCents)} vs {formatCents(greedyCashCents)}
              </div>
            </div>
          </div>

          {/* Required Copy Contract: Greedy Baseline Definition (`05` §6.12) */}
          <div class="hs-meta" data-testid="greedy-baseline-note">
            {plan.greedy?.baselineLabel || GREEDY_BASELINE_LABEL}
          </div>
          {plan.savings?.framingNote && (
            <div style={{ fontSize: '11px', color: 'var(--hs-warn)' }}>{plan.savings.framingNote}</div>
          )}

          {/* Arrow Comparison & Hall Tilt Controls */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <div class="hs-seg" role="group" aria-label="Plan arrows overlay">
              {(['GREEDY', 'OPTIMAL', 'BOTH'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  class="hs-seg-btn"
                  aria-pressed={arrowMode === m ? 'true' : 'false'}
                  onClick={() => onArrowModeChange(m)}
                >
                  {m}
                </button>
              ))}
            </div>
            <button
              type="button"
              class={`hs-btn ${tilted ? 'hs-btn-active' : ''}`}
              aria-pressed={tilted ? 'true' : 'false'}
              onClick={onToggleTilt}
            >
              {tilted ? 'Exit Tilt (T)' : 'Hall Tilt (T)'}
            </button>
          </div>
        </div>

        {/* Assignment Table */}
        <div class="hs-section">
          <h3 class="hs-section-title">ASSIGNMENTS ({assignments.length})</h3>
          {assignments.length === 0 ? (
            <div class="hs-meta">No eligible faulted slots require swaps in this scope.</div>
          ) : (
            <table class="hs-table">
              <thead>
                <tr>
                  <th scope="col">Slot</th>
                  <th scope="col">Source</th>
                  <th scope="col">Spare</th>
                  <th scope="col" class="hs-num">
                    Δ vs Greedy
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
                        <button
                          type="button"
                          class="hs-btn hs-btn-icon"
                          style={{ border: 0, background: 'transparent', padding: 0, color: 'var(--hs-optimal)' }}
                          onClick={() => onSelectSlot(a.slotPath)}
                        >
                          {a.slotPath}
                        </button>
                      </td>
                      <td class="hs-mono">
                        {a.kind === 'EXPEDITE_RMA' ? 'OEM EXPEDITE' : a.sourceCage ?? '—'}
                      </td>
                      <td class="hs-mono">{a.serial ? `…${a.serial.slice(-6)}` : 'RMA'}</td>
                      <td
                        class="hs-num"
                        style={{
                          color: differs
                            ? delta > 0
                              ? 'var(--hs-verified)'
                              : 'var(--hs-warn)'
                            : 'var(--hs-text-3)',
                        }}
                      >
                        {differs ? `${delta > 0 ? '-' : '+'}${formatCents(Math.abs(delta))}` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Blocked Bays Withheld from Swaps */}
        {blockedBays.length > 0 && (
          <div class="hs-section" style={{ borderColor: 'var(--hs-bay)' }}>
            <h3 class="hs-section-title" style={{ color: 'var(--hs-bay)' }}>
              BLOCKED BAYS WITHHELD ({blockedBays.length})
            </h3>
            {blockedBays.map((b) => (
              <div key={b.slotPath} style={{ fontSize: '11px' }}>
                <button
                  type="button"
                  class="hs-mono"
                  style={{
                    border: 0,
                    background: 'transparent',
                    padding: 0,
                    color: 'var(--hs-bay)',
                    cursor: 'pointer',
                    fontWeight: 600,
                  }}
                  onClick={() => onSelectSlot(b.slotPath)}
                >
                  {b.slotPath}
                </button>{' '}
                — <span style={{ color: 'var(--hs-text-2)' }}>{b.headline}</span>
              </div>
            ))}
          </div>
        )}

        {/* Commit Action */}
        {canEdit && plan.waveId && plan.planDigest && assignments.length > 0 && (
          <div class="hs-section">
            <button
              type="button"
              class="hs-btn hs-btn-primary"
              disabled={committing}
              onClick={() => void onCommit()}
            >
              {committing ? 'Reserving Spares & Creating JSM Request…' : 'Commit Wave (Reserve Spares + JSM)'}
            </button>
            {commitMsg && <div class="hs-meta">{commitMsg}</div>}
          </div>
        )}
      </div>
    </aside>
  );
}
