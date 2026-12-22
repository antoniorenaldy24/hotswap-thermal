/**
 * "Drawing Set v2: Carbon Sheet" Color Palette, WCAG 2.2 Contrast, CIELAB ΔE & Color-Vision Simulation
 * (`05_UI_UX_REALTIME_DEMO.md` v2.2 §6.0 UI-D4 & §6.1).
 *
 * - Dark palette (Global page): neutral carbon ground `#0E0F10`, quiet achromatic `#1E1F22` HEALTHY cells
 *   with zero per-cell stroke, cyan `#56D4F5` reserved exclusively for certified artifacts.
 * - Light palette (IssuePanel, Admin, Portal): pure `#FFFFFF` ground matching Jira, WCAG 2.2 AA checked
 *   hues, with solid-vs-outline fill-style distinction between fault and warn under deuteranopia.
 * - `readCanvasPaletteFromCss()` reads live CSS custom properties via `getComputedStyle` so the Canvas 2D
 *   renderer contains zero hardcoded hex literals.
 */

export const DRAWING_SET_PALETTE = {
  // Neutral carbon surfaces & ink (dark)
  ground: '#0E0F10',
  surface: '#18191B',
  raise: '#232427',
  ink1: '#EDEBE7',
  ink2: '#ABA9A4',
  ink3: '#93918C',
  rule: 'rgba(237, 235, 231, 0.09)',
  edge: 'rgba(237, 235, 231, 0.16)',
  rackFrame: 'rgba(237, 235, 231, 0.10)',

  // Legacy property aliases preserved for test compatibility
  bg0: '#0E0F10',
  bg1: '#18191B',
  bg2: '#232427',
  line: 'rgba(237, 235, 231, 0.10)',
  text1: '#EDEBE7',
  text2: '#ABA9A4',
  text3: '#93918C',

  // Active cell states
  healthy: '#1E1F22',
  healthyStroke: '#1E1F22',
  warn: '#E3B341',
  fault: '#F0603C',
  bay: '#D16BD6',
  bayFill: '#251229',
  swap: '#EDEBE7',
  emptyStroke: 'rgba(237, 235, 231, 0.42)',
  optimal: '#56D4F5',
  greedy: '#ABA9A4',
  verified: '#57D28A',

  // Drift overlay verdicts
  driftStale: '#F2CC60',
  driftUnrecorded: '#F59E42',
  driftWalkdown: '#E5534B',
  driftConflict: '#FF7AB2',
  driftUnobserved: '#8A8883',
} as const;

export const CARBON_LIGHT_PALETTE = {
  ground: '#FFFFFF',
  surface: '#F6F6F4',
  raise: '#ECECE9',
  ink1: '#1B1B19',
  ink2: '#4D4B47',
  ink3: '#63615C',
  healthy: '#E4E4E0',
  warn: '#946000',
  fault: '#B03A0A',
  bay: '#A3239E',
  bayFill: '#F4E6F3',
  swap: '#1B1B19',
  optimal: '#0A6A92',
  greedy: '#4D4B47',
  verified: '#126D36',
  driftStale: '#8A6A00',
  driftUnrecorded: '#B45309',
  driftWalkdown: '#B91C1C',
  driftConflict: '#BE185D',
  driftUnobserved: '#63615C',
} as const;

export interface ResolvedCanvasPalette {
  ground: string;
  surface: string;
  raise: string;
  ink1: string;
  ink2: string;
  ink3: string;
  rule: string;
  rackFrame: string;
  healthy: string;
  emptyStroke: string;
  warn: string;
  fault: string;
  bay: string;
  bayFill: string;
  swap: string;
  optimal: string;
  greedy: string;
  verified: string;
  driftStale: string;
  driftUnrecorded: string;
  driftWalkdown: string;
  driftConflict: string;
  driftUnobserved: string;
}

export function getDefaultCanvasPalette(): ResolvedCanvasPalette {
  return {
    ground: DRAWING_SET_PALETTE.ground,
    surface: DRAWING_SET_PALETTE.surface,
    raise: DRAWING_SET_PALETTE.raise,
    ink1: DRAWING_SET_PALETTE.ink1,
    ink2: DRAWING_SET_PALETTE.ink2,
    ink3: DRAWING_SET_PALETTE.ink3,
    rule: DRAWING_SET_PALETTE.rule,
    rackFrame: DRAWING_SET_PALETTE.rackFrame,
    healthy: DRAWING_SET_PALETTE.healthy,
    emptyStroke: DRAWING_SET_PALETTE.emptyStroke,
    warn: DRAWING_SET_PALETTE.warn,
    fault: DRAWING_SET_PALETTE.fault,
    bay: DRAWING_SET_PALETTE.bay,
    bayFill: DRAWING_SET_PALETTE.bayFill,
    swap: DRAWING_SET_PALETTE.swap,
    optimal: DRAWING_SET_PALETTE.optimal,
    greedy: DRAWING_SET_PALETTE.greedy,
    verified: DRAWING_SET_PALETTE.verified,
    driftStale: DRAWING_SET_PALETTE.driftStale,
    driftUnrecorded: DRAWING_SET_PALETTE.driftUnrecorded,
    driftWalkdown: DRAWING_SET_PALETTE.driftWalkdown,
    driftConflict: DRAWING_SET_PALETTE.driftConflict,
    driftUnobserved: DRAWING_SET_PALETTE.driftUnobserved,
  };
}

/** Reads live Carbon Sheet CSS variables from the DOM (`UI-V2-01`: 0 hex literals in renderer). */
export function readCanvasPaletteFromCss(el?: Element | null): ResolvedCanvasPalette {
  const fallback = getDefaultCanvasPalette();
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') {
    return fallback;
  }
  const target = el ?? document.documentElement;
  const cs = getComputedStyle(target);
  const pick = (name: string, fb: string) => {
    const val = cs.getPropertyValue(name).trim();
    return val || fb;
  };
  return {
    ground: pick('--hs-ground', fallback.ground),
    surface: pick('--hs-surface', fallback.surface),
    raise: pick('--hs-raise', fallback.raise),
    ink1: pick('--hs-ink-1', fallback.ink1),
    ink2: pick('--hs-ink-2', fallback.ink2),
    ink3: pick('--hs-ink-3', fallback.ink3),
    rule: pick('--hs-rule', fallback.rule),
    rackFrame: pick('--hs-rack-frame', fallback.rackFrame),
    healthy: pick('--hs-cell', fallback.healthy),
    emptyStroke: pick('--hs-cell-empty', fallback.emptyStroke),
    warn: pick('--hs-warn', fallback.warn),
    fault: pick('--hs-fault', fallback.fault),
    bay: pick('--hs-bay', fallback.bay),
    bayFill: pick('--hs-bay-fill', fallback.bayFill),
    swap: pick('--hs-swap', fallback.swap),
    optimal: pick('--hs-optimal', fallback.optimal),
    greedy: pick('--hs-greedy', fallback.greedy),
    verified: pick('--hs-verified', fallback.verified),
    driftStale: pick('--hs-drift-stale', fallback.driftStale),
    driftUnrecorded: pick('--hs-drift-unrecorded', fallback.driftUnrecorded),
    driftWalkdown: pick('--hs-drift-walkdown', fallback.driftWalkdown),
    driftConflict: pick('--hs-drift-conflict', fallback.driftConflict),
    driftUnobserved: pick('--hs-drift-unobserved', fallback.driftUnobserved),
  };
}

export interface Rgb {
  r: number; // 0..255
  g: number; // 0..255
  b: number; // 0..255
}

export function hexToRgb(hex: string): Rgb {
  const clean = hex.replace(/^#/, '');
  const n = parseInt(clean, 16);
  return {
    r: (n >> 16) & 0xff,
    g: (n >> 8) & 0xff,
    b: n & 0xff,
  };
}

function srgbToLinear(c8: number): number {
  const c = c8 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(lin: number): number {
  const clamped = Math.max(0, Math.min(1, lin));
  const v = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.round(v * 255);
}

export function relativeLuminance(rgb: Rgb): number {
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.2 contrast ratio (1..21). */
export function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexToRgb(hexA));
  const lb = relativeLuminance(hexToRgb(hexB));
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** sRGB -> CIELAB (D65) */
export function rgbToLab(rgb: Rgb): { L: number; a: number; b: number } {
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);

  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const y = (r * 0.2126729 + g * 0.7151522 + b * 0.0721750) / 1.0;
  const z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883;

  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);

  return {
    L: 116 * fy - 16,
    a: 500 * (fx - fy),
    b: 200 * (fy - fz),
  };
}

/** CIELAB Euclidean ΔE76 between two RGB colors. */
export function deltaE76(a: Rgb, b: Rgb): number {
  const la = rgbToLab(a);
  const lb = rgbToLab(b);
  const dL = la.L - lb.L;
  const da = la.a - lb.a;
  const db = la.b - lb.b;
  return Math.sqrt(dL * dL + da * da + db * db);
}

/**
 * Viénot / Machado linear-RGB dichromacy simulation matrices (severity = 1.0).
 * Used in `T-UX-PALETTE` to assert active state pairs stay separable under deuteranopia & protanopia
 * on BOTH dark and light palettes (`UI-D4`).
 */
export function simulateColorVision(rgb: Rgb, mode: 'NORMAL' | 'DEUTERANOPIA' | 'PROTANOPIA'): Rgb {
  if (mode === 'NORMAL') return rgb;
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);

  if (mode === 'DEUTERANOPIA') {
    return {
      r: linearToSrgb(0.367322 * r + 0.860646 * g - 0.227968 * b),
      g: linearToSrgb(0.280085 * r + 0.672501 * g + 0.047413 * b),
      b: linearToSrgb(-0.011820 * r + 0.042940 * g + 0.968881 * b),
    };
  }
  // PROTANOPIA
  return {
    r: linearToSrgb(0.152286 * r + 1.052583 * g - 0.204868 * b),
    g: linearToSrgb(0.114503 * r + 0.786281 * g + 0.099216 * b),
    b: linearToSrgb(-0.003882 * r - 0.048116 * g + 1.051998 * b),
  };
}

/** Check chroma (achromaticity) of a hex color: HEALTHY graphite must stay <= 12 CIELAB chroma. */
export function labChroma(hex: string): number {
  const lab = rgbToLab(hexToRgb(hex));
  return Math.sqrt(lab.a * lab.a + lab.b * lab.b);
}
