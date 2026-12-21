/**
 * Slot Inspector Push Drawer (`05_UI_UX_REALTIME_DEMO.md` §6.3, `UI-D2`, `UI-D5`).
 *
 * Renders:
 * - Shared Isometric Schematic 8-GPU Node Chassis Cutaway (`LIQUID_CDU` vs `AIR` swap)
 * - Engine 2 Bad-Bay / Card-Suspect headline
 * - 30-day fault list with axis chips (APP_IGNORED struck-through: "app-class — no hardware action")
 * - Allowed Bay lifecycle transitions with checklist + 20-char audit reason (`bayTransition`)
 * - INV-15 Impact explain + Lineage mini-summary
 * - Scoped `SOLVE` (single slot or `"Solve N selected"` for Shift-lasso multi-select)
 */
import { useState } from 'preact/hooks';
import type { BayState } from '../../../../src/contracts/enums';
import { formatCentsPerHr } from '../../../../src/core/explain';
import type { SlotDetailResponse } from '../../../shared/apiTypes';
import { createClientRequestId, invokeResolver } from '../../../shared/bridge';
import { ChassisCutaway, parseGpuNumberFromSlotPath } from '../../../shared/ChassisCutaway';
import { ExplainPopover } from '../../../shared/ExplainPopover';
import { StateGlyphSvg } from '../../../shared/glyphs';
import { computeCommonTopologyScope } from './rackWallModel';

export interface SlotDrawerProps {
  slotPath: string;
  detail: SlotDetailResponse | null;
  loading: boolean;
  error: string | null;
  multiSelectedPaths: string[];
  canEdit: boolean;
  isAdmin: boolean;
  solving: boolean;
  onClose: () => void;
  onSolve: (scopePath?: string) => void;
  onRefreshSlot: () => void;
}

function allowedBayTransitions(current: BayState, isAdmin: boolean): BayState[] {
  if (current === 'OK') return ['INSPECTION', 'QUARANTINED'];
  if (current === 'QUARANTINED') return isAdmin ? ['INSPECTION', 'OK'] : ['INSPECTION'];
  return ['OK', 'QUARANTINED'];
}

export function SlotDrawer({
  slotPath,
  detail,
  loading,
  error,
  multiSelectedPaths,
  canEdit,
  isAdmin,
  solving,
  onClose,
  onSolve,
  onRefreshSlot,
}: SlotDrawerProps) {
  const [targetBay, setTargetBay] = useState<BayState | ''>('');
  const [reason, setReason] = useState('');
  const [riserChecked, setRiserChecked] = useState(false);
  const [powerChecked, setPowerChecked] = useState(false);
  const [coolingChecked, setCoolingChecked] = useState(false);
  const [submittingBay, setSubmittingBay] = useState(false);
  const [bayMsg, setBayMsg] = useState<string | null>(null);

  const slot = detail?.slot;
  const unit = detail?.unit;
  const multiCount = multiSelectedPaths.length;
  const commonMultiScope = multiCount > 1 ? computeCommonTopologyScope(multiSelectedPaths) : undefined;

  const submitBayTransition = async () => {
    if (!slot || !targetBay) return;
    if (reason.trim().length < 20) {
      setBayMsg('Reason must be at least 20 characters for custody audit trail.');
      return;
    }
    setSubmittingBay(true);
    setBayMsg(null);
    try {
      await invokeResolver('bayTransition', {
        slotPath: slot.slot_path,
        to: targetBay,
        reason: reason.trim(),
        ...(targetBay === 'OK'
          ? { checklist: { riserChecked, powerChecked, coolingChecked } }
          : {}),
        clientRequestId: createClientRequestId('bay'),
      });
      setTargetBay('');
      setReason('');
      setBayMsg(`Bay transitioned to ${targetBay}.`);
      onRefreshSlot();
    } catch (err) {
      setBayMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingBay(false);
    }
  };

  return (
    <aside class="hs-drawer" aria-label={`Slot inspector ${slotPath}`} data-testid="slot-drawer">
      <div class="hs-drawer-head">
        <div>
          <div class="hs-meta">SLOT INSPECTOR</div>
          <div class="hs-mono" style={{ fontSize: '13px', fontWeight: 600, color: 'var(--hs-optimal)' }}>
            {slotPath}
          </div>
        </div>
        <button type="button" class="hs-btn hs-btn-icon" aria-label="Close slot inspector" onClick={onClose}>
          ×
        </button>
      </div>

      <div class="hs-drawer-body">
        {loading && <div class="hs-meta">Loading slot telemetry &amp; impact…</div>}
        {error && (
          <div class="hs-section" style={{ borderColor: 'var(--hs-fault)' }}>
            <span class="hs-meta" style={{ color: 'var(--hs-fault)' }}>
              {error}
            </span>
          </div>
        )}

        {slot && detail && (
          <>
            {/* Shared Isometric Schematic 8-GPU Node Chassis Cutaway (UI-D5) */}
            <ChassisCutaway
              chassisType={slot.chassis_type}
              coolingClass={slot.cooling_class}
              activeGpuNumber={parseGpuNumberFromSlotPath(slot.slot_path)}
              slotState={slot.slot_state}
              bayState={slot.bay_state}
              nodePath={slot.node_path}
              traySlid={true}
            />

            {/* Engine 2 Headline (Bad-Bay or Card-Suspect) */}
            <div
              class="hs-section"
              style={{
                borderColor:
                  slot.bay_state === 'QUARANTINED'
                    ? 'var(--hs-bay)'
                    : slot.slot_state === 'FAULTED'
                      ? 'var(--hs-fault)'
                      : 'var(--hs-line)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                <span class="hs-section-title">HARDWARE DIAGNOSIS (ENGINE 2)</span>
                <ExplainPopover spec={detail.bayExplain} buttonLabel="How Bad-Bay diagnosis is computed" />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <span
                  class={`hs-chip ${
                    slot.bay_state === 'QUARANTINED'
                      ? 'hs-chip-bay'
                      : slot.slot_state === 'FAULTED'
                        ? 'hs-chip-fault'
                        : slot.slot_state === 'WARN'
                          ? 'hs-chip-warn'
                          : ''
                  }`}
                >
                  {slot.bay_state !== 'OK' && <StateGlyphSvg kind="BAY_SLASH" size={11} />}
                  {slot.slot_state === 'FAULTED' && slot.bay_state === 'OK' && <StateGlyphSvg kind="FAULT_X" size={11} />}
                  {slot.slot_state}
                  {slot.bay_state !== 'OK' ? ` · BAY ${slot.bay_state}` : ''}
                </span>
                <span class="hs-chip">{slot.required_sku}</span>
                <span class="hs-chip">{slot.home_cage_id}</span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--hs-text-1)', fontWeight: 500 }}>
                {detail.bayEvaluation.headline ?? slot.bay_reason ?? 'No active Bad-Bay or Card-Suspect escalation.'}
              </div>
              <dl class="hs-explain-kv" style={{ marginTop: '4px' }}>
                <dt>Installed Serial</dt>
                <dd>{slot.installed_sn ?? 'EMPTY'}</dd>
                <dt>Lot ID</dt>
                <dd>{unit?.lot_id ?? '—'}</dd>
                <dt>Lineage</dt>
                <dd>
                  {unit ? `${unit.lineage_id} (Gen ${unit.generation}, NTF ${unit.ntf_count})` : '—'}
                </dd>
              </dl>
            </div>

            {/* Impact Explain (Engine 3, INV-15) */}
            <div class="hs-section">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span class="hs-section-title">CAPACITY IMPACT (ENGINE 3)</span>
                <ExplainPopover spec={detail.impactExplain} buttonLabel="How slot impact is computed" />
              </div>
              <div class="hs-num-hero">{formatCentsPerHr(detail.impact.rateCentsHr)}</div>
              <div class="hs-meta">
                {(() => {
                  const domains = detail.impact.affectedDomainIds ?? [
                    ...(detail.impact.touchedSyncDomainIds ?? []),
                    ...(detail.impact.touchedElasticDomainIds ?? []),
                  ];
                  return `DOMAINS: ${domains.length > 0 ? domains.join(', ') : 'UNALLOCATED'}`;
                })()}
              </div>
            </div>

            {/* Solve Action (supports Shift+Lasso multi-select scope) */}
            <div class="hs-section">
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  class="hs-btn hs-btn-primary"
                  disabled={solving}
                  data-testid="btn-solve-scoped"
                  onClick={() => onSolve(multiCount > 1 ? commonMultiScope : slot.slot_path)}
                >
                  {solving
                    ? 'Solving…'
                    : multiCount > 1
                      ? `Solve ${multiCount} Selected (${commonMultiScope ?? 'Hall'})`
                      : 'Solve This Slot'}
                </button>
                <button type="button" class="hs-btn" disabled={solving} onClick={() => onSolve(undefined)}>
                  Solve Entire Hall
                </button>
              </div>
            </div>

            {/* Allowed Bay Lifecycle Controls (`02` §3.3.2, `05` §6.3) */}
            {canEdit && (
              <div class="hs-section">
                <h3 class="hs-section-title">BAY LIFECYCLE CONTROLS</h3>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {allowedBayTransitions(slot.bay_state, isAdmin).map((st) => (
                    <button
                      key={st}
                      type="button"
                      class={`hs-btn ${targetBay === st ? 'hs-btn-active' : ''}`}
                      onClick={() => setTargetBay(st)}
                    >
                      Set → {st}
                    </button>
                  ))}
                </div>

                {targetBay && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' }}>
                    {targetBay === 'OK' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                        <label>
                          <input
                            type="checkbox"
                            checked={riserChecked}
                            onChange={(e) => setRiserChecked((e.currentTarget as HTMLInputElement).checked)}
                          />{' '}
                          PCIe / SXM riser &amp; pins inspected
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            checked={powerChecked}
                            onChange={(e) => setPowerChecked((e.currentTarget as HTMLInputElement).checked)}
                          />{' '}
                          48V / busbar power rail verified
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            checked={coolingChecked}
                            onChange={(e) => setCoolingChecked((e.currentTarget as HTMLInputElement).checked)}
                          />{' '}
                          {slot.cooling_class === 'LIQUID_CDU'
                            ? 'CDU manifold & coldplate reseated'
                            : 'Air cooling shroud & thermal interface verified'}
                        </label>
                      </div>
                    )}
                    <label class="hs-meta" for="hs-bay-reason">
                      Audit Reason (min 20 chars)
                    </label>
                    <input
                      id="hs-bay-reason"
                      type="text"
                      class="hs-input"
                      value={reason}
                      placeholder="e.g. Replaced SXM baseboard riser and passed DCGM L3"
                      onInput={(e) => setReason((e.currentTarget as HTMLInputElement).value)}
                    />
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button
                        type="button"
                        class="hs-btn hs-btn-primary"
                        disabled={submittingBay}
                        onClick={() => void submitBayTransition()}
                      >
                        {submittingBay ? 'Saving…' : `Confirm → ${targetBay}`}
                      </button>
                      <button type="button" class="hs-btn" onClick={() => setTargetBay('')}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                {bayMsg && <div class="hs-meta">{bayMsg}</div>}
              </div>
            )}

            {/* 30-Day Fault History (APP_IGNORED struck-through per `05` §6.3) */}
            <div class="hs-section">
              <h3 class="hs-section-title">FAULT EVENTS (30D · {detail.faults30d.length})</h3>
              {detail.faults30d.length === 0 ? (
                <div class="hs-meta">No fault signals recorded in last 30 days.</div>
              ) : (
                detail.faults30d.map((ev) => {
                  const isIgnored = ev.fault_axis === 'APP_IGNORED';
                  return (
                    <div key={ev.event_id} class="hs-fault-item" data-ignored={isIgnored ? 'true' : 'false'}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                        <span class={`hs-mono ${isIgnored ? 'hs-strike' : ''}`} style={{ fontSize: '11px', fontWeight: 600 }}>
                          {ev.signal_code}
                        </span>
                        <span class={`hs-chip ${ev.fault_axis === 'SLOT_HW' ? 'hs-chip-bay' : ev.fault_axis === 'CARD_HW' ? 'hs-chip-fault' : ''}`}>
                          {ev.fault_axis}
                        </span>
                      </div>
                      {isIgnored ? (
                        <div class="hs-meta">app-class — no hardware action</div>
                      ) : (
                        <div class="hs-meta">
                          POLICY {ev.policy} · SN {ev.serial ?? 'UNATTRIBUTED'} · {ev.ingest_channel}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
