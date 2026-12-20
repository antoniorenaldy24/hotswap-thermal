/**
 * INV-15 Explainability Toggletip / Popover (`00` INV-15, `05` §6.2, Modern Web Guidance toggletip).
 *
 * Explicit keyboard-accessible button (`aria-expanded`), Escape + outside-click light dismiss,
 * viewport-clamped placement, displaying deterministic formula, inputs, intermediates, and assumptions.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { ExplainSpec } from '../../src/core/explain';

export interface ExplainPopoverProps {
  spec: ExplainSpec;
  buttonLabel?: string;
}

export function ExplainPopover({ spec, buttonLabel }: ExplainPopoverProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 64, left: 16 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const id = useId();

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
      const panelW = Math.min(400, vw - 24);
      const left = Math.max(12, Math.min(rect.left, vw - panelW - 12));
      const top = rect.bottom + 360 > vh ? Math.max(12, rect.top - 320) : rect.bottom + 6;
      setCoords({ top, left });
    }
    setOpen((prev) => !prev);
  };

  return (
    <span class="hs-explain-wrap">
      <button
        ref={btnRef}
        type="button"
        class="hs-explain-trigger"
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={id}
        aria-label={buttonLabel ?? `How ${spec.title} is computed`}
        onClick={toggle}
      >
        i
      </button>
      {open && (
        <div
          ref={panelRef}
          id={id}
          role="region"
          aria-label={`${spec.title} formula and inputs`}
          class="hs-explain-panel"
          style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
            <strong class="hs-meta" style={{ color: 'var(--hs-text-1)' }}>
              HOW COMPUTED · {spec.title}
            </strong>
            <button
              type="button"
              class="hs-btn hs-btn-icon"
              aria-label="Close formula popover"
              onClick={() => setOpen(false)}
            >
              ×
            </button>
          </div>

          <div class="hs-mono" style={{ marginTop: '4px', fontSize: '13px', fontWeight: 600 }}>
            {spec.displayValue}
          </div>

          <pre class="hs-explain-formula">{spec.formula}</pre>

          <div class="hs-meta">Inputs</div>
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
              <div class="hs-meta" style={{ marginTop: '8px' }}>
                Intermediates
              </div>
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
            <div style={{ marginTop: '8px', borderTop: '1px solid var(--hs-line)', paddingTop: '6px' }}>
              <div class="hs-meta">Assumptions</div>
              {spec.assumptions.map((a, idx) => (
                <p key={idx} style={{ margin: '4px 0 0', fontSize: '11px', color: 'var(--hs-text-2)' }}>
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
