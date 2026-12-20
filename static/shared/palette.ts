/**
 * "Drawing Set" Color Palette, WCAG Contrast, CIELAB ΔE & Color-Vision Simulation (`UI-D4`).
 *
 * Ensures HEALTHY cells remain quiet achromatic graphite (`#1B232D`) while every active
 * hardware state remains distinguishable under normal vision, deuteranopia, and protanopia
 * (always paired with path-drawn Canvas/SVG glyphs — never color alone).
 */

export const DRAWING_SET_PALETTE = {
  bg0: '#0B0F14',
  bg1: '#111821',
  bg2: '#18212C',
  line: '#243041',
  text1: '#E6EDF3',
  text2: '#9FB0C3',
  text3: '#6B7C8F',

  // Active cell states
  healthy: '#1B232D',
  healthyStroke: '#263241',
  warn: '#E3B341',
  fault: '#F0603C',
  bay: '#D16BD6',
  swap: '#E6EDF3',
  emptyStroke: '#3A4656',
  optimal: '#56D4F5',
  greedy: '#9FB0C3',
  verified: '#57D28A',

  // Drift overlay verdicts
  driftStale: '#F2CC60',
  driftUnrecorded: '#F59E42',
  driftWalkdown: '#E5534B',
  driftConflict: '#FF7AB2',
  driftUnobserved: '#5B6B7F',
} as const;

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
 * Used in `T-UX-PALETTE` to assert active state pairs stay separable under deuteranopia & protanopia.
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
