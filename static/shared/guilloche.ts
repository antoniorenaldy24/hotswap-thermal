/**
 * Deterministic Security-Printed Guilloche Rosette Geometry (`05` §6.0 UI-D7).
 *
 * Pure mathematical generator (zero DOM dependencies) seeded exclusively from `certSha256` (64-hex):
 * - Same `certSha256` ALWAYS produces byte-identical SVG paths (snapshot-tested).
 * - Distinct `certSha256` values produce distinct spirograph harmonics and vernier ticks.
 * - Exposes 24 radial arc-verification segments (`k = 0..23`) so Web Worker verification
 *   draws segments progressively as residual arcs are checked, and Tamper Test fractures
 *   the exact violating bucket segment(s) radially outward in vermilion (`#F0603C`).
 */

export const GUILLOCHE_SEGMENTS = 24;

export interface GuillocheSegmentGeom {
  index: number;
  /** SVG arc path on outer verification track (r = 76) */
  outerArcPath: string;
  /** SVG arc path on inner verification track (r = 66) */
  innerArcPath: string;
  /** Unit radial outward vector for red fracture displacement on tamper */
  dx: number;
  dy: number;
  /** Mid-angle in radians */
  midAngle: number;
}

export interface GuillocheGeometry {
  sha256: string;
  sha8: string;
  /** Three concentric interwoven guilloche rosette curves */
  rosetteOuterPath: string;
  rosetteMidPath: string;
  rosetteInnerPath: string;
  /** 24 verification ring segments mapped to residual-arc buckets */
  segments: GuillocheSegmentGeom[];
  /** Precision vernier tick paths around perimeter */
  vernierTicksPath: string;
  /** Harmonic parameters derived from hash (for audit / display) */
  harmonics: {
    petalsA: number;
    petalsB: number;
    petalsC: number;
    phaseRad: number;
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseHexWords(sha256: string): number[] {
  const clean = sha256.toLowerCase().replace(/[^0-9a-f]/g, '').padEnd(64, '0').slice(0, 64);
  const words: number[] = [];
  for (let i = 0; i < 64; i += 8) {
    words.push(parseInt(clean.slice(i, i + 8), 16) >>> 0);
  }
  return words;
}

function buildEpitrochoidPath(params: {
  cx: number;
  cy: number;
  baseR: number;
  amp1: number;
  freq1: number;
  amp2: number;
  freq2: number;
  phase1: number;
  phase2: number;
  steps: number;
}): string {
  const { cx, cy, baseR, amp1, freq1, amp2, freq2, phase1, phase2, steps } = params;
  const parts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    const r = baseR + amp1 * Math.cos(freq1 * t + phase1) + amp2 * Math.sin(freq2 * t + phase2);
    const x = round2(cx + r * Math.cos(t));
    const y = round2(cy + r * Math.sin(t));
    parts.push(`${i === 0 ? 'M' : 'L'}${x} ${y}`);
  }
  parts.push('Z');
  return parts.join(' ');
}

function buildArcPath(cx: number, cy: number, r: number, startAngle: number, endAngle: number): string {
  const x0 = round2(cx + r * Math.cos(startAngle));
  const y0 = round2(cy + r * Math.sin(startAngle));
  const x1 = round2(cx + r * Math.cos(endAngle));
  const y1 = round2(cy + r * Math.sin(endAngle));
  const largeArc = endAngle - startAngle > Math.PI ? 1 : 0;
  return `M${x0} ${y0} A${r} ${r} 0 ${largeArc} 1 ${x1} ${y1}`;
}

/**
 * Deterministically generate the complete Guilloche Security Seal SVG geometry on a `200×200` coordinate plane.
 */
export function generateGuillocheGeometry(certSha256: string): GuillocheGeometry {
  const cleanSha = certSha256.toLowerCase().replace(/[^0-9a-f]/g, '').padEnd(64, '0').slice(0, 64);
  const w = parseHexWords(cleanSha);
  const cx = 100;
  const cy = 100;

  // Deterministic rosette harmonics constrained to crisp engineering-engraving frequencies
  const petalsA = 12 + (w[0]! % 9) * 2; // 12..28 even
  const petalsB = 18 + (w[1]! % 11) * 2; // 18..38 even
  const petalsC = 8 + (w[2]! % 7) * 2; // 8..20 even
  const phaseRad = ((w[3]! % 360) * Math.PI) / 180;
  const phase2 = ((w[4]! % 360) * Math.PI) / 180;

  const rosetteOuterPath = buildEpitrochoidPath({
    cx,
    cy,
    baseR: 54,
    amp1: 4.5 + (w[5]! % 25) / 10,
    freq1: petalsA,
    amp2: 1.8 + (w[6]! % 12) / 10,
    freq2: petalsB,
    phase1: phaseRad,
    phase2,
    steps: 240,
  });

  const rosetteMidPath = buildEpitrochoidPath({
    cx,
    cy,
    baseR: 44,
    amp1: 3.6 + (w[6]! % 20) / 10,
    freq1: petalsB / 2,
    amp2: 2.1,
    freq2: petalsA,
    phase1: phase2,
    phase2: phaseRad + Math.PI / 6,
    steps: 216,
  });

  const rosetteInnerPath = buildEpitrochoidPath({
    cx,
    cy,
    baseR: 34,
    amp1: 2.8 + (w[7]! % 16) / 10,
    freq1: petalsC,
    amp2: 1.4,
    freq2: petalsA / 2,
    phase1: phaseRad * 0.5,
    phase2: phase2,
    steps: 180,
  });

  // 24 verification arc segments (each covers 15 deg with a crisp 2.2 deg gap)
  const segments: GuillocheSegmentGeom[] = [];
  const stepAngle = (Math.PI * 2) / GUILLOCHE_SEGMENTS;
  const gap = (2.2 * Math.PI) / 180;
  for (let k = 0; k < GUILLOCHE_SEGMENTS; k++) {
    const a0 = -Math.PI / 2 + k * stepAngle + gap * 0.5;
    const a1 = -Math.PI / 2 + (k + 1) * stepAngle - gap * 0.5;
    const mid = (a0 + a1) * 0.5;
    segments.push({
      index: k,
      outerArcPath: buildArcPath(cx, cy, 78, a0, a1),
      innerArcPath: buildArcPath(cx, cy, 70, a0, a1),
      dx: round2(Math.cos(mid)),
      dy: round2(Math.sin(mid)),
      midAngle: round2(mid),
    });
  }

  // 72-tick perimeter vernier scale with hash-keyed long witness ticks
  const tickParts: string[] = [];
  for (let t = 0; t < 72; t++) {
    const ang = -Math.PI / 2 + (t / 72) * Math.PI * 2;
    const bitIdx = t % 32;
    const wordIdx = Math.floor(t / 32) % w.length;
    const isMajor = t % 6 === 0;
    const isHashWitness = ((w[wordIdx]! >>> bitIdx) & 1) === 1;
    const r0 = isMajor ? 84 : isHashWitness ? 85.5 : 87;
    const r1 = 91;
    const x0 = round2(cx + r0 * Math.cos(ang));
    const y0 = round2(cy + r0 * Math.sin(ang));
    const x1 = round2(cx + r1 * Math.cos(ang));
    const y1 = round2(cy + r1 * Math.sin(ang));
    tickParts.push(`M${x0} ${y0} L${x1} ${y1}`);
  }

  return {
    sha256: cleanSha,
    sha8: cleanSha.slice(0, 8),
    rosetteOuterPath,
    rosetteMidPath,
    rosetteInnerPath,
    segments,
    vernierTicksPath: tickParts.join(' '),
    harmonics: {
      petalsA,
      petalsB,
      petalsC,
      phaseRad: round2(phaseRad),
    },
  };
}
