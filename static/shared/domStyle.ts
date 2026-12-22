/**
 * CSP-safe CSSOM custom-property setter (`UI-V2-02` / `UI-D8`).
 *
 * Replaces dynamic JSX `style={{ ... }}` attributes with CSS custom properties applied via
 * `element.style.setProperty('--hs-*', val)` inside layout effects so zero `style={}` JSX props
 * exist across `static/**` while remaining 100% Forge CSP compliant.
 */
import { useLayoutEffect } from 'preact/hooks';

export function setCssVars(
  el: HTMLElement | SVGElement | null | undefined,
  vars: Record<string, string | number | null | undefined>,
): void {
  if (!el || !el.style) return;
  for (const [k, v] of Object.entries(vars)) {
    if (v === null || v === undefined) {
      el.style.removeProperty(k);
    } else {
      el.style.setProperty(k, String(v));
    }
  }
}

export function useCssVars<T extends HTMLElement | SVGElement>(
  ref: { current: T | null },
  vars: Record<string, string | number | null | undefined>,
  active = true,
): void {
  const serialized = JSON.stringify(vars);
  useLayoutEffect(() => {
    if (!active) return;
    setCssVars(ref.current, vars);
  }, [serialized, active]);
}
