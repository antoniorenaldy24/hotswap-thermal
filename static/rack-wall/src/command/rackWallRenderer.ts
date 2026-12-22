/**
 * 60fps Hybrid Static (`OffscreenCanvas`) + Dynamic Canvas 2D Rack Wall Renderer
 * (`05_UI_UX_REALTIME_DEMO.md` v2.2 §6.3, `UI-D4`, `UI-D6`, `UI-V2-01`, `UI-V2-05`, `T-PERF-UI`).
 *
 * Carbon Sheet v2.2 Invariants:
 * - ZERO hardcoded hex literals — reads live tokens via `ResolvedCanvasPalette` (`readCanvasPaletteFromCss`).
 * - `HEALTHY` cells render as quiet flat `#1E1F22` with ZERO per-cell stroke; one crisp `--hs-rack-frame` per rack.
 * - Inverted blast-radius hover (§5.1): cells OUTSIDE the hovered job domain dim to `0.30`; cells INSIDE stay `1.0`
 *   so FAULTED & BAY_QUARANTINED cells pop at 100% strength.
 * - Selection, multi-select, and keyboard focus rings use `ink-1` (`#EDEBE7`), NEVER cyan (`UI-D4`).
 * - `SWAP_IN_PROGRESS` dash marches for `1,200 ms` on state entry then settles static (`0` idle rAF frames!).
 */
import type { DriftVerdict } from '../../../../src/contracts/enums';
import { drawStateGlyphCanvas, type StateGlyphKind } from '../../../shared/glyphs';
import { getDefaultCanvasPalette, type ResolvedCanvasPalette } from '../../../shared/palette';
import { CELL_SIZE, type DecodedHallModel, type RackWallLayout } from './rackWallModel';

export const SWAP_DASH_ANIM_MS = 1200;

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
  focusedIndex?: number;
  multiSelected: ReadonlySet<number>;
  hoveredIndex: number;
  hoveredDomainId?: string;
  filterMask: Uint8Array;
  driftOverlay: boolean;
  /** X2 Thermal Twin advisory lens (`I-TWIN-1`: healthy slots stay flat grey; only anomalies render). */
  thermalLensActive?: boolean;
  thermalIntensityBySlot?: Readonly<Record<string, number>> | null;
  /** X1 Hall Cinema frame playback state codes (`Uint8Array(slotCount)` overriding live slotState). */
  cinemaStateOverrides?: Uint8Array | null;
  verifiedIndices: ReadonlySet<number>;
  tilted: boolean;
  reducedMotion: boolean;
  pulses: readonly ActiveCellPulse[];
  /** Epoch/perf timestamp when SWAP_IN_PROGRESS slots entered state (1.2s bounded march, then 0 idle rAF) */
  swapEnteredAtMs?: ReadonlyMap<number, number>;
  palette?: ResolvedCanvasPalette;
}

export interface StaticLayerCache {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  hatchPattern: CanvasPattern | null;
  key: string;
}

function resolveDriftStyle(
  verdict: DriftVerdict,
  pal: ResolvedCanvasPalette,
): { fill: string; glyph: StateGlyphKind } | null {
  switch (verdict) {
    case 'NETBOX_STALE':
      return { fill: pal.driftStale, glyph: 'DRIFT_STALE' };
    case 'UNRECORDED_SWAP':
      return { fill: pal.driftUnrecorded, glyph: 'DRIFT_UNRECORDED' };
    case 'WALKDOWN_REQ':
      return { fill: pal.driftWalkdown, glyph: 'DRIFT_WALKDOWN' };
    case 'CONFLICT_3WAY':
    case 'UNVERIFIED_DIVERGENCE':
      return { fill: pal.driftConflict, glyph: 'DRIFT_CONFLICT' };
    case 'CONVERGED_UNOBSERVED':
      return { fill: pal.driftUnobserved, glyph: 'DRIFT_UNOBSERVED' };
    default:
      return null;
  }
}

function createOffscreenOrCanvas(w: number, h: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
  }
  const c = document.createElement('canvas');
  c.width = Math.max(1, w);
  c.height = Math.max(1, h);
  return c;
}

function buildBayHatchPattern(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  pal: ResolvedCanvasPalette,
): CanvasPattern | null {
  const tile = createOffscreenOrCanvas(8, 8);
  const tctx = tile.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!tctx) return null;
  tctx.fillStyle = pal.bayFill;
  tctx.fillRect(0, 0, 8, 8);
  tctx.strokeStyle = pal.bay;
  tctx.lineWidth = 1.25;
  tctx.beginPath();
  tctx.moveTo(-2, 6);
  tctx.lineTo(6, -2);
  tctx.moveTo(2, 10);
  tctx.lineTo(10, 2);
  tctx.stroke();
  return ctx.createPattern(tile as CanvasImageSource, 'repeat');
}

export function ensureStaticLayerCache(
  prev: StaticLayerCache | null,
  layout: RackWallLayout,
  state: Pick<RackWallRenderState, 'scale' | 'tx' | 'ty' | 'dpr' | 'viewportW' | 'viewportH' | 'palette'>,
): StaticLayerCache {
  const pal = state.palette ?? getDefaultCanvasPalette();
  const key = `${Math.round(state.viewportW)}x${Math.round(state.viewportH)}@${state.dpr.toFixed(2)}:${state.scale.toFixed(3)}:${state.tx.toFixed(1)}:${state.ty.toFixed(1)}:${layout.bands.length}:${pal.ground}`;
  if (prev && prev.key === key) return prev;

  const pw = Math.max(1, Math.round(state.viewportW * state.dpr));
  const ph = Math.max(1, Math.round(state.viewportH * state.dpr));
  const canvas = createOffscreenOrCanvas(pw, ph);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  let hatchPattern: CanvasPattern | null = null;

  if (ctx) {
    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    ctx.fillStyle = pal.ground;
    ctx.fillRect(0, 0, state.viewportW, state.viewportH);

    ctx.save();
    ctx.translate(state.tx, state.ty);
    ctx.scale(state.scale, state.scale);

    ctx.lineWidth = 1 / Math.max(0.5, state.scale);
    ctx.font = '500 10px "IBM Plex Mono", monospace';
    ctx.textBaseline = 'top';

    for (const band of layout.bands) {
      ctx.fillStyle = pal.ink2;
      ctx.fillText(band.rowCode, 8, band.y + 4);

      ctx.strokeStyle = pal.rule;
      ctx.beginPath();
      ctx.moveTo(6, band.y - 12);
      ctx.lineTo(layout.worldWidth - 12, band.y - 12);
      ctx.stroke();

      for (const rk of band.racks) {
        // Single quiet frame per rack (no per-cell healthy borders — UI-D4)
        ctx.strokeStyle = pal.rackFrame;
        ctx.strokeRect(rk.x - 3, rk.y - 3, rk.width + 6, rk.height + 6);

        ctx.fillStyle = rk.cooling === 'LIQUID_CDU' ? pal.ink1 : pal.ink3;
        ctx.font = '500 8.5px "IBM Plex Mono", monospace';
        ctx.fillText(rk.cooling === 'LIQUID_CDU' ? `${rk.rackCode}·LC` : rk.rackCode, rk.x - 2, rk.y - 12);
      }
    }

    ctx.restore();
    hatchPattern = buildBayHatchPattern(ctx, pal);
  }

  return { canvas, hatchPattern, key };
}

export function drawDynamicRackWallFrame(
  ctx: CanvasRenderingContext2D,
  staticCache: StaticLayerCache | null,
  model: DecodedHallModel,
  layout: RackWallLayout,
  state: RackWallRenderState,
  nowMs: number,
): { activeAnimation: boolean; drawMs: number } {
  const t0 = typeof performance !== 'undefined' ? performance.now() : nowMs;
  const pal = state.palette ?? getDefaultCanvasPalette();
  let activeAnimation = false;

  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  if (staticCache) {
    ctx.drawImage(staticCache.canvas as CanvasImageSource, 0, 0, state.viewportW, state.viewportH);
  } else {
    ctx.fillStyle = pal.ground;
    ctx.fillRect(0, 0, state.viewportW, state.viewportH);
  }

  ctx.save();
  ctx.translate(state.tx, state.ty);
  ctx.scale(state.scale, state.scale);

  const showGpuIdx = !state.tilted && state.scale >= 2.5;
  const showSerialSuffix = !state.tilted && state.scale >= 4.0;
  const invScale = 1 / Math.max(0.5, state.scale);
  const hatch = staticCache?.hatchPattern ?? null;
  const activeDomain = state.hoveredDomainId || '';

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
    // Inverted blast-radius hover (§5.1): cells outside the hovered domain dim to 30%, inside stay 100%!
    const outsideHoveredDomain = activeDomain !== '' && c.domainId !== activeDomain;
    ctx.globalAlpha = !matched ? 0.2 : outsideHoveredDomain ? 0.3 : 1;

    const isBayBlocked = c.bayState === 'QUARANTINED' || c.bayState === 'INSPECTION';
    const isVerified = state.verifiedIndices.has(i);
    const cinemaCode = state.cinemaStateOverrides && i < state.cinemaStateOverrides.length
      ? state.cinemaStateOverrides[i]!
      : null;
    const effectiveSlotState =
      cinemaCode === 0
        ? 'HEALTHY'
        : cinemaCode === 1
          ? 'WARN'
          : cinemaCode === 2
            ? 'FAULTED'
            : cinemaCode === 3
              ? 'SWAP_IN_PROGRESS'
              : cinemaCode === 4
                ? 'EMPTY'
                : c.slotState;
    const thermalIntensity =
      state.thermalLensActive && state.thermalIntensityBySlot
        ? (state.thermalIntensityBySlot[c.slotPath] ?? 0)
        : 0;

    let fill: string | CanvasPattern = pal.healthy;
    let stroke: string | null = null;
    let glyph: StateGlyphKind | null = null;
    let glyphColor: string = pal.ground;
    let isDashedSwap = false;

    const driftStyle = state.driftOverlay && c.driftVerdict ? resolveDriftStyle(c.driftVerdict, pal) : null;
    if (state.thermalLensActive) {
      // X2 I-TWIN-1: Healthy slots remain flat quiet grey; ONLY thermal fouling anomalies highlight!
      if (thermalIntensity >= 0.65) {
        fill = pal.fault;
        stroke = pal.ink1;
        glyph = 'FAULT_X';
        glyphColor = pal.ground;
      } else if (thermalIntensity > 0) {
        fill = pal.warn;
        stroke = pal.warn;
        glyph = 'WARN_BANG';
        glyphColor = pal.ground;
      }
    } else if (driftStyle) {
      fill = driftStyle.fill;
      glyph = driftStyle.glyph;
      glyphColor = pal.ground;
    } else if (isBayBlocked) {
      fill = hatch ?? pal.bayFill;
      stroke = pal.bay;
      glyph = 'BAY_SLASH';
      glyphColor = pal.bay;
    } else if (isVerified) {
      fill = pal.verified;
      glyph = 'VERIFIED_CHECK';
      glyphColor = pal.ground;
    } else if (effectiveSlotState === 'FAULTED') {
      fill = pal.fault;
      glyph = 'FAULT_X';
      glyphColor = pal.ground;
    } else if (effectiveSlotState === 'WARN') {
      fill = pal.warn;
      glyph = 'WARN_BANG';
      glyphColor = pal.ground;
    } else if (effectiveSlotState === 'SWAP_IN_PROGRESS') {
      fill = pal.raise;
      stroke = pal.swap;
      glyph = 'SWAP_ARROWS';
      glyphColor = pal.swap;
      isDashedSwap = true;
    } else if (effectiveSlotState === 'EMPTY') {
      fill = pal.ground;
      stroke = pal.emptyStroke;
    }

    ctx.fillStyle = fill;
    ctx.fillRect(x, y, CELL_SIZE, CELL_SIZE);

    if (isDashedSwap && stroke) {
      ctx.lineWidth = Math.max(0.9, invScale);
      ctx.strokeStyle = stroke;
      ctx.setLineDash([3, 2]);
      const enteredAt = state.swapEnteredAtMs?.get(i);
      const elapsed = enteredAt !== undefined ? nowMs - enteredAt : SWAP_DASH_ANIM_MS;
      const isVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
      if (!state.reducedMotion && isVisible && elapsed >= 0 && elapsed < SWAP_DASH_ANIM_MS) {
        ctx.lineDashOffset = -((elapsed * 0.015) % 5);
        activeAnimation = true;
      }
      ctx.strokeRect(x + 0.5, y + 0.5, CELL_SIZE - 1, CELL_SIZE - 1);
      ctx.setLineDash([]);
      ctx.lineDashOffset = 0;
    } else if (stroke) {
      ctx.lineWidth = Math.max(0.85, invScale);
      ctx.strokeStyle = stroke;
      ctx.strokeRect(x + 0.4, y + 0.4, CELL_SIZE - 0.8, CELL_SIZE - 0.8);
    }

    if (!state.driftOverlay && c.hasDrift) {
      ctx.fillStyle = pal.driftStale;
      ctx.fillRect(x + CELL_SIZE - 3, y, 3, 3);
    }

    if (glyph && !showSerialSuffix) {
      drawStateGlyphCanvas(ctx, glyph, x + CELL_SIZE * 0.5, y + CELL_SIZE * 0.5, CELL_SIZE * 0.82, glyphColor);
    }

    if (showSerialSuffix && c.serialSuffix) {
      ctx.fillStyle =
        c.slotState === 'HEALTHY' || c.slotState === 'SWAP_IN_PROGRESS' ? pal.ink1 : pal.ground;
      ctx.font = '500 3.1px "IBM Plex Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(c.serialSuffix, x + CELL_SIZE * 0.5, y + CELL_SIZE * 0.5);
    } else if (showGpuIdx) {
      ctx.fillStyle = c.slotState === 'HEALTHY' ? pal.ink2 : pal.ground;
      ctx.font = '500 4.5px "IBM Plex Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`G${c.gpuNum}`, x + CELL_SIZE * 0.5, y + CELL_SIZE * 0.5);
    }
  }

  ctx.globalAlpha = 1;

  // Hover 1.5px ink-1 outline
  if (state.hoveredIndex >= 0 && state.hoveredIndex < n) {
    const hx = layout.cellX[state.hoveredIndex]!;
    const hy = layout.cellY[state.hoveredIndex]!;
    ctx.strokeStyle = pal.ink1;
    ctx.lineWidth = Math.max(1.4, 1.8 * invScale);
    ctx.strokeRect(hx - 1, hy - 1, CELL_SIZE + 2, CELL_SIZE + 2);
  }

  // Multi-select rings (achromatic ink-1, NEVER cyan — UI-D4)
  if (state.multiSelected.size > 0) {
    ctx.strokeStyle = pal.ink1;
    ctx.lineWidth = Math.max(1.4, 1.6 * invScale);
    for (const idx of state.multiSelected) {
      if (idx < 0 || idx >= n) continue;
      ctx.strokeRect(layout.cellX[idx]! - 1.5, layout.cellY[idx]! - 1.5, CELL_SIZE + 3, CELL_SIZE + 3);
    }
  }

  // Keyboard-focused cell ring (`UI-V2-12`: 2px ink-1 ring while ARIA grid stays sr-only)
  if (state.focusedIndex !== undefined && state.focusedIndex >= 0 && state.focusedIndex < n) {
    const fx = layout.cellX[state.focusedIndex]!;
    const fy = layout.cellY[state.focusedIndex]!;
    ctx.strokeStyle = pal.ink1;
    ctx.lineWidth = Math.max(1.8, 2 * invScale);
    ctx.strokeRect(fx - 2.5, fy - 2.5, CELL_SIZE + 5, CELL_SIZE + 5);
  }

  // Primary selected thick ink-1 ring (NEVER cyan — UI-D4)
  if (state.selectedIndex >= 0 && state.selectedIndex < n) {
    const sx = layout.cellX[state.selectedIndex]!;
    const sy = layout.cellY[state.selectedIndex]!;
    ctx.strokeStyle = pal.ink1;
    ctx.lineWidth = Math.max(2, 2.4 * invScale);
    ctx.strokeRect(sx - 2, sy - 2, CELL_SIZE + 4, CELL_SIZE + 4);
  }

  // Bounded event pulses: Fault 3×400ms (1200ms) or Portal→Wall ripple (600ms)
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
      ctx.strokeStyle = p.kind === 'FAULT' ? pal.fault : pal.verified;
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
