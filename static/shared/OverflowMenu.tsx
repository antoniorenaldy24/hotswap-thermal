/**
 * Reusable Viewport-Clamped Popover Trigger (`UI-V2-03`, `UI-V2-06`).
 *
 * Used for:
 * - Command bar `More` menu (Random cascade, Shortcuts, overflowed controls)
 * - Compact Sheet Switcher `< 900px` (`Rack wall ▾`)
 * - Masthead `● Live` capability & drawing revision status popover (`Rev`, `Plan sha8`, `SQL / RT / LLM / JSM / MCP`)
 *
 * Zero JSX `style={{}}` props; Escape returns focus to trigger; viewport-clamped via `computePopoverPosition`.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { useCssVars } from './domStyle';
import { computePopoverPosition } from './ExplainPopover';

export interface OverflowMenuProps {
  label: ComponentChildren;
  ariaLabel: string;
  triggerClass?: string;
  triggerTestId?: string;
  panelTestId?: string;
  panelWidth?: number;
  panelHeight?: number;
  children: (close: () => void) => ComponentChildren;
}

export function OverflowMenu({
  label,
  ariaLabel,
  triggerClass = 'hs-btn',
  triggerTestId,
  panelTestId,
  panelWidth = 300,
  panelHeight = 320,
  children,
}: OverflowMenuProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState({ top: 52, left: 16 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const id = useId();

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

  const toggle = () => {
    if (!open && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect();
      const vw = window.innerWidth || 1200;
      const vh = window.innerHeight || 720;
      const pos = computePopoverPosition(rect, panelWidth, panelHeight, vw, vh);
      setCoords({ top: pos.top, left: pos.left });
    }
    setOpen((p) => !p);
  };

  const close = () => {
    setOpen(false);
    btnRef.current?.focus();
  };

  return (
    <span class="hs-explain-wrap">
      <button
        ref={btnRef}
        type="button"
        class={triggerClass}
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={id}
        aria-label={ariaLabel}
        data-testid={triggerTestId}
        onClick={toggle}
      >
        {label}
      </button>
      {open && (
        <div
          ref={panelRef}
          id={id}
          role="region"
          aria-label={ariaLabel}
          class="hs-popover-surface"
          data-testid={panelTestId}
        >
          {children(close)}
        </div>
      )}
    </span>
  );
}
