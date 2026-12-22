/**
 * INV-15 Explainability Toggletip / Popover (`00` INV-15, `05` v2.2 §6.2, UI-V2-03, UI-V2-06).
 *
 * - Supports rendering the metric value itself as the trigger (`children`) with a subtle dotted underline,
 *   eliminating redundant framed `i` buttons while preserving `"How computed"` in the accessible name.
 * - Viewport-clamped placement (`computePopoverPosition`): flips above when space below < 260 px (fixes P0-6).
 * - Zero JSX `style={{}}` props: applies `--hs-pop-top` / `--hs-pop-left` via `useCssVars`.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { ExplainSpec } from '../../src/core/explain';
import { useCssVars } from './domStyle';

export interface PopoverRectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Pure viewport-clamped popover placement (`UI-V2-06` P0-6).
 * Guarantees the popover stays strictly within `[margin, vw - panelW - margin]` and `[margin, vh - panelH - margin]`,
 * flipping above the trigger whenever vertical room below is insufficient (< 260 px or < panelH).
 */
export function computePopoverPosition(
  triggerRect: PopoverRectLike,
  panelW: number,
  panelH: number,
  viewportW: number,
  viewportH: number,
  margin = 12,
): { top: number; left: number; flipped: boolean } {
  const vw = Math.max(320, viewportW || 1200);
  const vh = Math.max(320, viewportH || 720);
  const clampedW = Math.min(panelW, vw - margin * 2);
  const clampedH = Math.min(panelH, vh - margin * 2);
  const left = Math.max(margin, Math.min(triggerRect.left, vw - clampedW - margin));

  const spaceBelow = vh - triggerRect.bottom - margin;
  const shouldFlip = spaceBelow < Math.max(260, clampedH);
  const rawTop = shouldFlip ? triggerRect.top - clampedH - 6 : triggerRect.bottom + 6;
  const top = Math.max(margin, Math.min(rawTop, vh - clampedH - margin));
  return { top: Math.round(top), left: Math.round(left), flipped: shouldFlip };
}

export interface ExplainPopoverProps {
  spec: ExplainSpec;
  buttonLabel?: string;
  /** Optional inline metric node so the value itself acts as the INV-15 trigger (no separate `i` box). */
  children?: ComponentChildren;
  triggerClass?: string;
  triggerTestId?: string;
}

export function ExplainPopover({
  spec,
  buttonLabel,
  children,
  triggerClass,
  triggerTestId,
}: ExplainPopoverProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 64, left: 16 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const id = useId();

  const maxPopH = typeof window !== 'undefined' ? Math.min(380, Math.max(200, (window.innerHeight || 720) - 24)) : 380;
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
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (btnRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  const toggle = () => {
    if (!open && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect();
      const vw = window.innerWidth || 1200;
      const vh = window.innerHeight || 720;
      const pos = computePopoverPosition(rect, Math.min(400, vw - 24), 340, vw, vh);
      setCoords({ top: pos.top, left: pos.left });
    }
    setOpen((prev) => !prev);
  };

  const accessibleName = buttonLabel
    ? buttonLabel.toLowerCase().includes('how computed')
      ? buttonLabel
      : `${buttonLabel} — How computed`
    : `How computed: ${spec.title}`;

  return (
    <span class="hs-explain-wrap">
      <button
        ref={btnRef}
        type="button"
        class={children ? `hs-explain-metric-trigger ${triggerClass ?? ''}` : `hs-explain-trigger ${triggerClass ?? ''}`}
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={id}
        aria-label={accessibleName}
        data-testid={triggerTestId}
        onClick={toggle}
      >
        {children ?? 'How'}
      </button>
      {open && (
        <div
          ref={panelRef}
          id={id}
          role="region"
          aria-label={`${spec.title} formula and inputs`}
          class="hs-explain-panel"
        >
          <div class="hs-row-between">
            <strong class="hs-label hs-ink-1">How computed · {spec.title}</strong>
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

          <div class="hs-id hs-mt-1">{spec.displayValue}</div>

          <pre class="hs-explain-formula">{spec.formula}</pre>

          <div class="hs-label">Inputs</div>
          <dl class="hs-explain-kv">
            {spec.inputs.map((inp) => (
              <>
                <dt key={`dt-${inp.label}`}>{inp.label}</dt>
                <dd key={`dd-${inp.label}`}>
                  {inp.value}
                  {inp.unit ? ` ${inp.unit}` : ''}
                </dd>
              </>
            ))}
          </dl>

          {spec.intermediates.length > 0 && (
            <>
              <div class="hs-label hs-mt-2">Intermediates</div>
              <dl class="hs-explain-kv">
                {spec.intermediates.map((mid) => (
                  <>
                    <dt key={`mid-dt-${mid.label}`}>{mid.label}</dt>
                    <dd key={`mid-dd-${mid.label}`}>
                      {mid.value}
                      {mid.unit ? ` ${mid.unit}` : ''}
                    </dd>
                  </>
                ))}
              </dl>
            </>
          )}

          {spec.assumptions.length > 0 && (
            <div class="hs-mt-2 hs-rule-top">
              <div class="hs-label">Assumptions</div>
              {spec.assumptions.map((a, idx) => (
                <p key={idx} class="hs-note hs-mt-1 hs-m-0">
                  {a}
                </p>
              ))}
            </div>
          )}
        </div>
      )}
    </span>
  );
}
