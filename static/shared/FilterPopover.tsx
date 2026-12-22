/**
 * 7-Facet Rack Wall Filter Popover (`05` v2.2 §6.3, UI-V2-03).
 *
 * Replaces 6 toolbar chips + 7 native `<select>` dropdowns with a single clean `Filter (n)` popover
 * containing live option counts, keyboard Escape / click-outside dismiss, viewport clamping, and
 * `Clear filters`. Zero native `<select>`, zero JSX `style={{}}` props.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import type { CoolingClass, DriftVerdict, FaultAxis, LotStatus, SlotState } from '../../src/contracts/enums';
import {
  DEFAULT_FILTERS,
  type DecodedHallModel,
  type RackWallFilters,
} from '../rack-wall/src/command/rackWallModel';
import { useCssVars } from './domStyle';
import { computePopoverPosition } from './ExplainPopover';

export interface FilterPopoverProps {
  model: DecodedHallModel;
  filters: RackWallFilters;
  onChange: (next: RackWallFilters) => void;
}

export function countActiveFilters(f: RackWallFilters): number {
  let n = 0;
  if (f.slotState !== 'ALL') n++;
  if (f.bayOnly) n++;
  if (f.axis !== 'ALL') n++;
  if (f.sku !== 'ALL') n++;
  if (f.cooling !== 'ALL') n++;
  if (f.lotStatus !== 'ALL') n++;
  if (f.domainId !== 'ALL') n++;
  if (f.driftVerdict !== 'ALL') n++;
  return n;
}

export function FilterPopover({ model, filters, onChange }: FilterPopoverProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState({ top: 52, left: 16 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  const maxPopH = typeof window !== 'undefined' ? Math.min(440, Math.max(200, (window.innerHeight || 720) - 24)) : 440;
  useCssVars(
    panelRef,
    {
      '--hs-pop-top': `${coords.top}px`,
      '--hs-pop-left': `${coords.left}px`,
      '--hs-pop-max-h': `${maxPopH}px`,
    },
    open,
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    const onPointer = (ev: PointerEvent) => {
      const t = ev.target as Node | null;
      if (!t || btnRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);

  const counts = useMemo(() => {
    const byState = new Map<SlotState, number>();
    const byAxis = new Map<FaultAxis, number>();
    const bySku = new Map<string, number>();
    const byCooling = new Map<CoolingClass, number>();
    const byLot = new Map<LotStatus, number>();
    const byDomain = new Map<string, number>();
    const byDrift = new Map<DriftVerdict, number>();
    let bayQuar = 0;

    for (const c of model.cells) {
      byState.set(c.slotState, (byState.get(c.slotState) ?? 0) + 1);
      if (c.bayState !== 'OK') bayQuar++;
      if (c.faultAxis) byAxis.set(c.faultAxis, (byAxis.get(c.faultAxis) ?? 0) + 1);
      bySku.set(c.sku, (bySku.get(c.sku) ?? 0) + 1);
      byCooling.set(c.cooling, (byCooling.get(c.cooling) ?? 0) + 1);
      byLot.set(c.lotStatus, (byLot.get(c.lotStatus) ?? 0) + 1);
      if (c.domainId) byDomain.set(c.domainId, (byDomain.get(c.domainId) ?? 0) + 1);
      if (c.driftVerdict) byDrift.set(c.driftVerdict, (byDrift.get(c.driftVerdict) ?? 0) + 1);
    }
    return { byState, byAxis, bySku, byCooling, byLot, byDomain, byDrift, bayQuar };
  }, [model]);

  const activeCount = countActiveFilters(filters);

  const toggle = () => {
    if (!open && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect();
      const vw = window.innerWidth || 1200;
      const vh = window.innerHeight || 720;
      const pos = computePopoverPosition(rect, 340, 420, vw, vh);
      setCoords({ top: pos.top, left: pos.left });
    }
    setOpen((p) => !p);
  };

  const renderToggleOption = (label: string, count: number, checked: boolean, onToggle: () => void) => (
    <label key={label} class="hs-filter-opt">
      <span class="hs-row">
        <input type="checkbox" checked={checked} onChange={onToggle} />
        <span>{label}</span>
      </span>
      <span class="hs-id hs-ink-3">{count}</span>
    </label>
  );

  return (
    <span class="hs-explain-wrap">
      <button
        ref={btnRef}
        type="button"
        class={`hs-btn ${activeCount > 0 ? 'hs-btn-active' : ''}`}
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={popId}
        onClick={toggle}
        data-testid="btn-filter-popover"
      >
        {activeCount > 0 ? `Filter (${activeCount})` : 'Filter'}
      </button>

      {open && (
        <div
          ref={panelRef}
          id={popId}
          role="region"
          aria-label="Rack wall filters"
          class="hs-popover-surface"
          data-testid="filter-popover-panel"
        >
          <div class="hs-row-between hs-rule-bottom">
            <strong class="hs-label hs-ink-1">Filters</strong>
            <div class="hs-row">
              {activeCount > 0 && (
                <button
                  type="button"
                  class="hs-btn hs-btn-quiet hs-btn-sm"
                  onClick={() => onChange({ ...DEFAULT_FILTERS, driftOverlay: filters.driftOverlay })}
                  data-testid="btn-clear-filters"
                >
                  Clear filters
                </button>
              )}
              <button
                type="button"
                class="hs-btn hs-btn-quiet hs-btn-icon"
                aria-label="Dismiss"
                onClick={() => {
                  setOpen(false);
                  btnRef.current?.focus();
                }}
              >
                ×
              </button>
            </div>
          </div>

          {/* 1. Slot state */}
          <div class="hs-filter-facet">
            <span class="hs-note">Slot state</span>
            {(
              [
                ['FAULTED', 'Faulted'],
                ['WARN', 'Warning'],
                ['SWAP_IN_PROGRESS', 'Swapping'],
                ['HEALTHY', 'Healthy'],
                ['EMPTY', 'Empty'],
              ] as const
            ).map(([val, lbl]) =>
              renderToggleOption(lbl, counts.byState.get(val) ?? 0, filters.slotState === val, () =>
                onChange({ ...filters, slotState: filters.slotState === val ? 'ALL' : val }),
              ),
            )}
            {renderToggleOption('Bay quarantined / inspection', counts.bayQuar, filters.bayOnly, () =>
              onChange({ ...filters, bayOnly: !filters.bayOnly }),
            )}
          </div>

          {/* 2. Fault axis */}
          <div class="hs-filter-facet">
            <span class="hs-note">Fault axis</span>
            {(
              [
                ['CARD_HW', 'Card hardware'],
                ['SLOT_HW', 'Slot / bay hardware'],
                ['APP_IGNORED', 'App-class (ignored)'],
                ['UNMAPPED', 'Unmapped'],
              ] as const
            ).map(([val, lbl]) =>
              renderToggleOption(lbl, counts.byAxis.get(val) ?? 0, filters.axis === val, () =>
                onChange({ ...filters, axis: filters.axis === val ? 'ALL' : val }),
              ),
            )}
          </div>

          {/* 3. SKU */}
          <div class="hs-filter-facet">
            <span class="hs-note">SKU</span>
            {model.skus.map((sku) =>
              renderToggleOption(sku, counts.bySku.get(sku) ?? 0, filters.sku === sku, () =>
                onChange({ ...filters, sku: filters.sku === sku ? 'ALL' : sku }),
              ),
            )}
          </div>

          {/* 4. Cooling */}
          <div class="hs-filter-facet">
            <span class="hs-note">Cooling</span>
            {(
              [
                ['LIQUID_CDU', 'Liquid-cooled (CDU)'],
                ['AIR', 'Air-cooled'],
              ] as const
            ).map(([val, lbl]) =>
              renderToggleOption(lbl, counts.byCooling.get(val) ?? 0, filters.cooling === val, () =>
                onChange({ ...filters, cooling: filters.cooling === val ? 'ALL' : val }),
              ),
            )}
          </div>

          {/* 5. Lot status */}
          <div class="hs-filter-facet">
            <span class="hs-note">Lot status</span>
            {(
              [
                ['QUARANTINED', 'Quarantined'],
                ['WATCH', 'Watch'],
                ['OK', 'OK'],
              ] as const
            ).map(([val, lbl]) =>
              renderToggleOption(lbl, counts.byLot.get(val) ?? 0, filters.lotStatus === val, () =>
                onChange({ ...filters, lotStatus: filters.lotStatus === val ? 'ALL' : val }),
              ),
            )}
          </div>

          {/* 6. Job domain */}
          {model.domains.filter(Boolean).length > 0 && (
            <div class="hs-filter-facet">
              <span class="hs-note">Job</span>
              {model.domains.filter(Boolean).map((dom) =>
                renderToggleOption(dom, counts.byDomain.get(dom) ?? 0, filters.domainId === dom, () =>
                  onChange({ ...filters, domainId: filters.domainId === dom ? 'ALL' : dom }),
                ),
              )}
            </div>
          )}

          {/* 7. Drift verdict */}
          <div class="hs-filter-facet">
            <span class="hs-note">Drift result</span>
            {(
              [
                ['NETBOX_STALE', 'NetBox stale'],
                ['UNRECORDED_SWAP', 'Unrecorded swap'],
                ['WALKDOWN_REQ', 'Walkdown required'],
                ['CONFLICT_3WAY', 'Three-way conflict'],
                ['CONVERGED_UNOBSERVED', 'Unobserved'],
              ] as const
            ).map(([val, lbl]) =>
              renderToggleOption(lbl, counts.byDrift.get(val) ?? 0, filters.driftVerdict === val, () =>
                onChange({ ...filters, driftVerdict: filters.driftVerdict === val ? 'ALL' : val }),
              ),
            )}
          </div>
        </div>
      )}
    </span>
  );
}
