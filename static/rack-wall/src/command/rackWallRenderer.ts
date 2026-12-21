/**
 * 60fps Hybrid Static (`OffscreenCanvas`) + Dynamic Canvas 2D Rack Wall Renderer
 * (`05_UI_UX_REALTIME_DEMO.md` §6.3, `UI-D4`, `UI-D6`, `T-PERF-UI`).
 *
 * Performance & Honesty Invariants:
 * - Static grid, rack frames, band labels, and 45° magenta bay-hatch pattern live on an
 *   `OffscreenCanvas` (fallback to HTMLCanvasElement when unavailable) redrawn ONLY on resize/zoom.
 * - Dynamic layer draws all 2,048 cells in <= 4 ms using Float32Array coordinates.
 * - `HEALTHY` cells render in quiet achromatic graphite (`#1B232D` fill + `#263241` stroke).
 * - Path-drawn Canvas glyphs (`×`, `!`, `⊘`, `⇄`, `✓`, drift glyphs) guarantee zero font-glyph tofu.
 * - Zero idle motion: returns `activeAnimation: false` when no pulse/ripple/marching dash is active
 *   so 0 rAF frames execute at idle (`UI-D6`).
 */
import type { DriftVerdict } from '../../../../src/contracts/enums';
import { drawStateGlyphCanvas, type StateGlyphKind } from '../../../shared/glyphs';
import { DRAWING_SET_PALETTE } from '../../../shared/palette';
import { CELL_SIZE, type DecodedHallModel, type RackWallLayout } from './rackWallModel';

export interface ActiveCellPulse {
  slotIndex: number;
  startedAtMs: number;
  kind: 'FAULT' | 'VERIFIED_RIPPLE';
}

export interface RackWallRenderState {
  scale: number;
  tx: number;
  ty: number;
  dpr: number;
  viewportW: number;
  viewportH: number;
  selectedIndex: number;
  multiSelected: ReadonlySet<number>;
  hoveredIndex: number;
  filterMask: Uint8Array;
  driftOverlay: boolean;
  verifiedIndices: ReadonlySet<number>;
  tilted: boolean;
  reducedMotion: boolean;
  pulses: readonly ActiveCellPulse[];
}

export interface StaticLayerCache {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  hatchPattern: CanvasPattern | null;
  key: string;
}

const DRIFT_STYLE: Record<DriftVerdict, { fill: string; glyph: StateGlyphKind } | null> = {
  CONVERGED: null,
  IN_FLIGHT: null,
  NETBOX_STALE: { fill: DRAWING_SET_PALETTE.driftStale, glyph: 'DRIFT_STALE' },
  UNRECORDED_SWAP: { fill: DRAWING_SET_PALETTE.driftUnrecorded, glyph: 'DRIFT_UNRECORDED' },
  WALKDOWN_REQ: { fill: DRAWING_SET_PALETTE.driftWalkdown, glyph: 'DRIFT_WALKDOWN' },
  CONFLICT_3WAY: { fill: DRAWING_SET_PALETTE.driftConflict, glyph: 'DRIFT_CONFLICT' },
  CONVERGED_UNOBSERVED: { fill: DRAWING_SET_PALETTE.driftUnobserved, glyph: 'DRIFT_UNOBSERVED' },
  UNVERIFIED_DIVERGENCE: { fill: DRAWING_SET_PALETTE.driftConflict, glyph: 'DRIFT_CONFLICT' },
};

function createOffscreenOrCanvas(w: number, h: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
  }
  const c = document.createElement('canvas');
  c.width = Math.max(1, w);
  c.height = Math.max(1, h);
  return c;
}

/** Creates a crisp 8×8 45° magenta hatch CanvasPattern for quarantined/inspection bays. */
function buildBayHatchPattern(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
): CanvasPattern | null {
  const tile = createOffscreenOrCanvas(8, 8);
  const tctx = tile.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!tctx) return null;
  tctx.fillStyle = '#251229';
  tctx.fillRect(0, 0, 8, 8);
  tctx.strokeStyle = DRAWING_SET_PALETTE.bay;
  tctx.lineWidth = 1.25;
  tctx.beginPath();
  tctx.moveTo(-2, 6);
  tctx.lineTo(6, -2);
  tctx.moveTo(2, 10);
  tctx.lineTo(10, 2);
  tctx.stroke();
  return ctx.createPattern(tile as CanvasImageSource, 'repeat');
}

/**
 * Rebuilds the static grid/rack/label OffscreenCanvas only when viewport/zoom/layout changes.
 */
export function ensureStaticLayerCache(
  prev: StaticLayerCache | null,
  layout: RackWallLayout,
  state: Pick<RackWallRenderState, 'scale' | 'tx' | 'ty' | 'dpr' | 'viewportW' | 'viewportH'>,
): StaticLayerCache {
  const key = `${Math.round(state.viewportW)}x${Math.round(state.viewportH)}@${state.dpr.toFixed(2)}:${state.scale.toFixed(3)}:${state.tx.toFixed(1)}:${state.ty.toFixed(1)}:${layout.bands.length}`;
  if (prev && prev.key === key) return prev;

  const pw = Math.max(1, Math.round(state.viewportW * state.dpr));
  const ph = Math.max(1, Math.round(state.viewportH * state.dpr));
  const canvas = createOffscreenOrCanvas(pw, ph);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  let hatchPattern: CanvasPattern | null = null;

  if (ctx) {
    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    ctx.fillStyle = DRAWING_SET_PALETTE.bg0;
    ctx.fillRect(0, 0, state.viewportW, state.viewportH);

    ctx.save();
    ctx.translate(state.tx, state.ty);
    ctx.scale(state.scale, state.scale);

    // Subtle engineering-sheet band baseline rules & rack borders
    ctx.lineWidth = 1 / Math.max(0.5, state.scale);
    ctx.font = '600 10px "IBM Plex Mono", monospace';
    ctx.textBaseline = 'top';

    for (const band of layout.bands) {
      // Left row-band drafting label (`C1`..`C4`)
      ctx.fillStyle = DRAWING_SET_PALETTE.text2;
      ctx.fillText(band.rowCode, 8, band.y + 4);

      // Horizontal datum rule along top of band
      ctx.strokeStyle = '#18222E';
      ctx.beginPath();
      ctx.moveTo(6, band.y - 12);
      ctx.lineTo(layout.worldWidth - 12, band.y - 12);
      ctx.stroke();

      for (const rk of band.racks) {
        ctx.strokeStyle = DRAWING_SET_PALETTE.line;
        ctx.strokeRect(rk.x - 3, rk.y - 3, rk.width + 6, rk.height + 6);

        ctx.fillStyle = rk.cooling === 'LIQUID_CDU' ? DRAWING_SET_PALETTE.optimal : DRAWING_SET_PALETTE.text2;
        ctx.font = '600 8.5px "IBM Plex Mono", monospace';
        ctx.fillText(rk.cooling === 'LIQUID_CDU' ? `${rk.rackCode}·LC` : rk.rackCode, rk.x - 2, rk.y - 12);
      }
    }

    ctx.restore();
    hatchPattern = buildBayHatchPattern(ctx);
  }

  return { canvas, hatchPattern, key };
}

/**
 * Renders one dynamic frame over the cached static layer.
 * Returns `{ activeAnimation, drawMs }` so caller schedules rAF ONLY while `activeAnimation === true`.
 */
export function drawDynamicRackWallFrame(
  ctx: CanvasRenderingContext2D,
  staticCache: StaticLayerCache | null,
  model: DecodedHallModel,
  layout: RackWallLayout,
  state: RackWallRenderState,
  nowMs: number,
): { activeAnimation: boolean; drawMs: number } {
  const t0 = typeof performance !== 'undefined' ? performance.now() : nowMs;
  let activeAnimation = false;

  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  if (staticCache) {
    ctx.drawImage(
      staticCache.canvas as CanvasImageSource,
      0,
      0,
      state.viewportW,
      state.viewportH,
    );
  } else {
    ctx.fillStyle = DRAWING_SET_PALETTE.bg0;
    ctx.fillRect(0, 0, state.viewportW, state.viewportH);
  }

  ctx.save();
  ctx.translate(state.tx, state.ty);
  ctx.scale(state.scale, state.scale);

  const showGpuIdx = !state.tilted && state.scale >= 2.5;
  const showSerialSuffix = !state.tilted && state.scale >= 4.0;
  const invScale = 1 / Math.max(0.5, state.scale);
  const hatch = staticCache?.hatchPattern ?? null;

  // Viewport culling bounds in world space
  const visMinX = -state.tx / state.scale - CELL_SIZE;
  const visMaxX = (state.viewportW - state.tx) / state.scale + CELL_SIZE;
  const visMinY = -state.ty / state.scale - CELL_SIZE;
  const visMaxY = (state.viewportH - state.ty) / state.scale + CELL_SIZE;

  const n = model.slotCount;
  for (let i = 0; i < n; i++) {
    const x = layout.cellX[i]!;
    const y = layout.cellY[i]!;
    if (x < visMinX || x > visMaxX || y < visMinY || y > visMaxY) continue;

    const c = model.cells[i]!;
    const matched = state.filterMask[i] !== 0;
    ctx.globalAlpha = matched ? 1 : 0.2;

    const isBayBlocked = c.bayState === 'QUARANTINED' || c.bayState === 'INSPECTION';
    const isVerified = state.verifiedIndices.has(i);

    let fill: string | CanvasPattern = DRAWING_SET_PALETTE.healthy;
    let stroke: string = DRAWING_SET_PALETTE.healthyStroke;
    let glyph: StateGlyphKind | null = null;
    let glyphColor: string = DRAWING_SET_PALETTE.bg0;
    let isDashedSwap = false;

    const driftStyle = state.driftOverlay && c.driftVerdict ? DRIFT_STYLE[c.driftVerdict] : null;
    if (driftStyle) {
      fill = driftStyle.fill;
      stroke = driftStyle.fill;
      glyph = driftStyle.glyph;
      glyphColor = DRAWING_SET_PALETTE.bg0;
    } else if (isBayBlocked) {
      fill = hatch ?? '#2B1630';
      stroke = DRAWING_SET_PALETTE.bay;
      glyph = 'BAY_SLASH';
      glyphColor = DRAWING_SET_PALETTE.bay;
    } else if (isVerified) {
      fill = DRAWING_SET_PALETTE.verified;
      stroke = DRAWING_SET_PALETTE.verified;
      glyph = 'VERIFIED_CHECK';
      glyphColor = DRAWING_SET_PALETTE.bg0;
    } else if (c.slotState === 'FAULTED') {
      fill = DRAWING_SET_PALETTE.fault;
      stroke = DRAWING_SET_PALETTE.fault;
      glyph = 'FAULT_X';
      glyphColor = DRAWING_SET_PALETTE.bg0;
    } else if (c.slotState === 'WARN') {
      fill = DRAWING_SET_PALETTE.warn;
      stroke = DRAWING_SET_PALETTE.warn;
      glyph = 'WARN_BANG';
      glyphColor = DRAWING_SET_PALETTE.bg0;
    } else if (c.slotState === 'SWAP_IN_PROGRESS') {
      fill = DRAWING_SET_PALETTE.bg2;
      stroke = DRAWING_SET_PALETTE.swap;
      glyph = 'SWAP_ARROWS';
      glyphColor = DRAWING_SET_PALETTE.swap;
      isDashedSwap = true;
    } else if (c.slotState === 'EMPTY') {
      fill = DRAWING_SET_PALETTE.bg0;
      stroke = DRAWING_SET_PALETTE.emptyStroke;
    }

    ctx.fillStyle = fill;
    ctx.fillRect(x, y, CELL_SIZE, CELL_SIZE);

    ctx.lineWidth = Math.max(0.85, invScale);
    ctx.strokeStyle = stroke;
    if (isDashedSwap) {
      ctx.setLineDash([3, 2]);
      const isVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
      if (!state.reducedMotion && isVisible) {
        ctx.lineDashOffset = -((nowMs * 0.015) % 5);
        activeAnimation = true;
      }
      ctx.strokeRect(x + 0.5, y + 0.5, CELL_SIZE - 1, CELL_SIZE - 1);
      ctx.setLineDash([]);
      ctx.lineDashOffset = 0;
    } else {
      ctx.strokeRect(x + 0.4, y + 0.4, CELL_SIZE - 0.8, CELL_SIZE - 0.8);
    }

    // Subtle drift corner tick when not in full drift overlay
    if (!state.driftOverlay && c.hasDrift) {
      ctx.fillStyle = DRAWING_SET_PALETTE.driftStale;
      ctx.fillRect(x + CELL_SIZE - 3, y, 3, 3);
    }

    // Path-drawn state glyph (never Unicode font glyphs)
    if (glyph && !showSerialSuffix) {
      drawStateGlyphCanvas(ctx, glyph, x + CELL_SIZE * 0.5, y + CELL_SIZE * 0.5, CELL_SIZE * 0.82, glyphColor);
    }

    // Semantic Zoom labels (`>= 2.5x` GPU index; `>= 4.0x` 5-char serial suffix; hidden during Hall Tilt)
    if (showSerialSuffix && c.serialSuffix) {
      ctx.fillStyle =
        c.slotState === 'HEALTHY' || c.slotState === 'SWAP_IN_PROGRESS'
          ? DRAWING_SET_PALETTE.text1
          : DRAWING_SET_PALETTE.bg0;
      ctx.font = '600 3.1px "IBM Plex Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(c.serialSuffix, x + CELL_SIZE * 0.5, y + CELL_SIZE * 0.5);
    } else if (showGpuIdx) {
      ctx.fillStyle = c.slotState === 'HEALTHY' ? DRAWING_SET_PALETTE.text2 : DRAWING_SET_PALETTE.bg0;
      ctx.font = '500 4.5px "IBM Plex Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`G${c.gpuNum}`, x + CELL_SIZE * 0.5, y + CELL_SIZE * 0.5);
    }
  }

  ctx.globalAlpha = 1;

  // Hover 2px outline
  if (state.hoveredIndex >= 0 && state.hoveredIndex < n) {
    const hx = layout.cellX[state.hoveredIndex]!;
    const hy = layout.cellY[state.hoveredIndex]!;
    ctx.strokeStyle = DRAWING_SET_PALETTE.text1;
    ctx.lineWidth = Math.max(1.5, 2 * invScale);
    ctx.strokeRect(hx - 1, hy - 1, CELL_SIZE + 2, CELL_SIZE + 2);
  }

  // Multi-select rings
  if (state.multiSelected.size > 0) {
    ctx.strokeStyle = DRAWING_SET_PALETTE.optimal;
    ctx.lineWidth = Math.max(1.4, 1.8 * invScale);
    for (const idx of state.multiSelected) {
      if (idx < 0 || idx >= n) continue;
      ctx.strokeRect(layout.cellX[idx]! - 1.5, layout.cellY[idx]! - 1.5, CELL_SIZE + 3, CELL_SIZE + 3);
    }
  }

  // Primary selected thick ring
  if (state.selectedIndex >= 0 && state.selectedIndex < n) {
    const sx = layout.cellX[state.selectedIndex]!;
    const sy = layout.cellY[state.selectedIndex]!;
    ctx.strokeStyle = DRAWING_SET_PALETTE.optimal;
    ctx.lineWidth = Math.max(2, 2.5 * invScale);
    ctx.strokeRect(sx - 2, sy - 2, CELL_SIZE + 4, CELL_SIZE + 4);
  }

  // Bounded event pulses: Fault arrival 3×400ms (1200ms) or Portal→Wall single seat ripple (600ms)
  if (!state.reducedMotion && state.pulses.length > 0) {
    for (const p of state.pulses) {
      if (p.slotIndex < 0 || p.slotIndex >= n) continue;
      const age = nowMs - p.startedAtMs;
      const maxDur = p.kind === 'FAULT' ? 1200 : 600;
      if (age < 0 || age >= maxDur) continue;
      activeAnimation = true;
      const cx = layout.cellX[p.slotIndex]! + CELL_SIZE * 0.5;
      const cy = layout.cellY[p.slotIndex]! + CELL_SIZE * 0.5;
      const phase = p.kind === 'FAULT' ? (age % 400) / 400 : age / 600;
      const radius = CELL_SIZE * (0.65 + phase * 1.6);
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - phase);
      ctx.strokeStyle = p.kind === 'FAULT' ? DRAWING_SET_PALETTE.fault : DRAWING_SET_PALETTE.verified;
      ctx.lineWidth = Math.max(1.5, 2 * invScale);
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  ctx.restore();
  const t1 = typeof performance !== 'undefined' ? performance.now() : nowMs;
  return { activeAnimation, drawMs: t1 - t0 };
}
