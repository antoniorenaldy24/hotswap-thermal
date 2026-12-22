/**
 * Slot Inspector Push Drawer (`05` v2.2 §6.3, UI-V2-07).
 *
 * Carbon Sheet upgrades:
 * - Title = slot path (mono `.hs-id`, ink-1, never cyan), subtitle `Slot`.
 * - Full-bleed isometric `ChassisCutaway` hero with zero enclosing card border.
 * - Bay-aware diagnosis fallback (fixes `SlotDrawer.tsx:171` contradiction when `bay_state === 'QUARANTINED'`).
 * - Sentence case throughout, zero JSX `style={{}}` props, accessible `aria-label="Dismiss"` close control.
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

export function deriveSlotDiagnosisText(detail: SlotDetailResponse): string {
  if (detail.bayEvaluation.headline) return detail.bayEvaluation.headline;
  if (detail.slot.bay_state === 'QUARANTINED') {
    return detail.slot.bay_reason
      ? `Bay quarantined. ${detail.slot.bay_reason}`
      : 'Bay quarantined. Two or more distinct cards failed in this bay within 30 days.';
  }
  if (detail.slot.bay_state === 'INSPECTION') {
    return detail.slot.bay_reason
      ? `Bay under inspection. ${detail.slot.bay_reason}`
      : 'Bay under inspection pending technician checklist clearance.';
  }
  return 'No card or bay pattern found yet.';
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
      setBayMsg('Reason must be at least 20 characters for the custody audit trail.');
      return;
    }
    setSubmittingBay(true);
    setBayMsg(null);
    try {
      await invokeResolver('bayTransition', {
        slotPath: slot.slot_path,
        to: targetBay,
        reason: reason.trim(),
        ...(targetBay === 'OK' ? { checklist: { riserChecked, powerChecked, coolingChecked } } : {}),
        clientRequestId: createClientRequestId('bay'),
      });
      setTargetBay('');
      setReason('');
      setBayMsg(`Bay transitioned to ${targetBay.toLowerCase()}.`);
      onRefreshSlot();
    } catch (err) {
      setBayMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingBay(false);
    }
  };

  const domains = detail
    ? detail.impact.affectedDomainIds ?? [
        ...(detail.impact.touchedSyncDomainIds ?? []),
        ...(detail.impact.touchedElasticDomainIds ?? []),
      ]
    : [];

  return (
    <aside class="hs-drawer" aria-label={`Slot ${slotPath}`} data-testid="slot-drawer">
      <div class="hs-drawer-head">
        <div class="hs-col-tight">
          <div class="hs-id">{slotPath}</div>
          <div class="hs-note">Slot</div>
        </div>
        <button type="button" class="hs-btn hs-btn-quiet hs-btn-icon" aria-label="Dismiss" onClick={onClose}>
          ×
        </button>
      </div>

      <div class="hs-drawer-body">
        {loading && <div class="hs-label">Loading slot telemetry…</div>}
        {error && (
          <div class="hs-label hs-text-fault" role="alert">
            {error}
          </div>
        )}

        {slot && detail && (
          <>
            {/* Full-bleed Isometric Schematic Cutaway Hero (§5.2) */}
            <ChassisCutaway
              chassisType={slot.chassis_type}
              coolingClass={slot.cooling_class}
              activeGpuNumber={parseGpuNumberFromSlotPath(slot.slot_path)}
              slotState={slot.slot_state}
              bayState={slot.bay_state}
              nodePath={slot.node_path}
              traySlid={true}
            />

            {/* Diagnosis & Identity */}
            <div class="hs-drawer-section">
              <div class="hs-row-between">
                <h3 class="hs-section-title">Diagnosis</h3>
                <ExplainPopover spec={detail.bayExplain} buttonLabel="How Bad-Bay diagnosis is computed" />
              </div>
              <div class="hs-row-wrap">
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
                  {slot.bay_state !== 'OK' && <StateGlyphSvg kind="BAY_SLASH" size={11} color="currentColor" />}
                  {slot.slot_state === 'FAULTED' && slot.bay_state === 'OK' && (
                    <StateGlyphSvg kind="FAULT_X" size={11} color="currentColor" />
                  )}
                  {slot.slot_state === 'FAULTED' ? 'Faulted' : slot.slot_state.toLowerCase().replace(/_/g, ' ')}
                  {slot.bay_state !== 'OK' ? `, bay ${slot.bay_state.toLowerCase()}` : ''}
                </span>
                <span class="hs-id hs-ink-2">{slot.required_sku}</span>
                <span class="hs-id hs-ink-2">{slot.home_cage_id}</span>
              </div>
              <div class="hs-ink-1" data-testid="slot-diagnosis-text">
                {deriveSlotDiagnosisText(detail)}
              </div>
              <dl class="hs-explain-kv">
                <dt>Installed serial</dt>
                <dd>{slot.installed_sn ?? 'Empty'}</dd>
                <dt>Lot ID</dt>
                <dd>{unit?.lot_id ?? '—'}</dd>
                <dt>Lineage</dt>
                <dd>{unit ? `${unit.lineage_id} (Gen ${unit.generation}, NTF ${unit.ntf_count})` : '—'}</dd>
              </dl>
            </div>

            {/* Capacity Impact */}
            <div class="hs-drawer-section">
              <div class="hs-row-between">
                <h3 class="hs-section-title">Capacity impact</h3>
                <ExplainPopover spec={detail.impactExplain} buttonLabel="How slot impact is computed">
                  <span class="hs-figure hs-explain-dotted">{formatCentsPerHr(detail.impact.rateCentsHr)}</span>
                </ExplainPopover>
              </div>
              <div class="hs-note">
                {domains.length > 0 ? `Domains: ${domains.join(', ')}` : 'Unallocated'}
              </div>
            </div>

            {/* Plan Action */}
            <div class="hs-drawer-section">
              <div class="hs-row-wrap">
                <button
                  type="button"
                  class="hs-btn hs-btn-primary"
                  disabled={solving}
                  data-testid="btn-solve-scoped"
                  onClick={() => onSolve(multiCount > 1 ? commonMultiScope : slot.slot_path)}
                >
                  {solving
                    ? 'Planning…'
                    : multiCount > 1
                      ? `Plan swaps for ${multiCount} selected (${commonMultiScope ?? 'Hall'})`
                      : 'Plan swap for this slot'}
                </button>
                <button type="button" class="hs-btn" disabled={solving} onClick={() => onSolve(undefined)}>
                  Plan entire hall
                </button>
              </div>
            </div>

            {/* Allowed Bay Lifecycle Controls */}
            {canEdit && (
              <div class="hs-drawer-section">
                <h3 class="hs-section-title">Bay lifecycle</h3>
                <div class="hs-row-wrap">
                  {allowedBayTransitions(slot.bay_state, isAdmin).map((st) => (
                    <button
                      key={st}
                      type="button"
                      class={`hs-btn ${targetBay === st ? 'hs-btn-active' : ''}`}
                      onClick={() => setTargetBay(st)}
                    >
                      Set {st.toLowerCase()}
                    </button>
                  ))}
                </div>

                {targetBay && (
                  <div class="hs-col hs-mt-1">
                    {targetBay === 'OK' && (
                      <div class="hs-col-tight">
                        <label class="hs-row">
                          <input
                            type="checkbox"
                            checked={riserChecked}
                            onChange={(e) => setRiserChecked((e.currentTarget as HTMLInputElement).checked)}
                          />
                          <span>PCIe / SXM riser and pins inspected</span>
                        </label>
                        <label class="hs-row">
                          <input
                            type="checkbox"
                            checked={powerChecked}
                            onChange={(e) => setPowerChecked((e.currentTarget as HTMLInputElement).checked)}
                          />
                          <span>48V / busbar power rail verified</span>
                        </label>
                        <label class="hs-row">
                          <input
                            type="checkbox"
                            checked={coolingChecked}
                            onChange={(e) => setCoolingChecked((e.currentTarget as HTMLInputElement).checked)}
                          />
                          <span>
                            {slot.cooling_class === 'LIQUID_CDU'
                              ? 'CDU manifold and coldplate reseated'
                              : 'Air cooling shroud and thermal interface verified'}
                          </span>
                        </label>
                      </div>
                    )}
                    <label class="hs-label" for="hs-bay-reason">
                      Audit reason (min 20 characters)
                    </label>
                    <input
                      id="hs-bay-reason"
                      type="text"
                      class="hs-input"
                      value={reason}
                      placeholder="e.g. Replaced SXM baseboard riser and passed DCGM L3"
                      onInput={(e) => setReason((e.currentTarget as HTMLInputElement).value)}
                    />
                    <div class="hs-row">
                      <button
                        type="button"
                        class="hs-btn hs-btn-primary"
                        disabled={submittingBay}
                        onClick={() => void submitBayTransition()}
                      >
                        {submittingBay ? 'Saving…' : `Confirm ${targetBay.toLowerCase()}`}
                      </button>
                      <button type="button" class="hs-btn hs-btn-quiet" onClick={() => setTargetBay('')}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                {bayMsg && <div class="hs-label">{bayMsg}</div>}
              </div>
            )}

            {/* 30-Day Fault History */}
            <div class="hs-drawer-section">
              <h3 class="hs-section-title">Fault events (30 days · {detail.faults30d.length})</h3>
              {detail.faults30d.length === 0 ? (
                <div class="hs-note">No fault signals recorded in the last 30 days.</div>
              ) : (
                detail.faults30d.map((ev) => {
                  const isIgnored = ev.fault_axis === 'APP_IGNORED';
                  return (
                    <div key={ev.event_id} class="hs-fault-item" data-ignored={isIgnored ? 'true' : 'false'}>
                      <div class="hs-row-between">
                        <span class={`hs-id ${isIgnored ? 'hs-strike' : ''}`}>{ev.signal_code}</span>
                        <span
                          class={`hs-chip ${
                            ev.fault_axis === 'SLOT_HW'
                              ? 'hs-chip-bay'
                              : ev.fault_axis === 'CARD_HW'
                                ? 'hs-chip-fault'
                                : ''
                          }`}
                        >
                          {ev.fault_axis}
                        </span>
                      </div>
                      {isIgnored ? (
                        <div class="hs-note">App-class error. No hardware action.</div>
                      ) : (
                        <div class="hs-note">
                          Policy {ev.policy} · Serial <span class="hs-id">{ev.serial ?? 'unattributed'}</span> · {ev.ingest_channel}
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
