/**
 * Interactive 60fps 2,048-GPU Rack Wall Component
 * (`05_UI_UX_REALTIME_DEMO.md` v2.2 §6.3–§6.4, `UI-D2`, `UI-D4..D6`, `UI-V2-03/05/06/12`).
 *
 * Carbon Sheet v2.2 Signature Features:
 * - Hybrid OffscreenCanvas static layer + Dynamic Canvas 2D + Clipped SVG overlay (`0` idle rAF!).
 * - Transform-only 280ms FLIP when Push Drawer opens/closes (zero `grid-template-columns` layout animation).
 * - Inverted blast-radius hover (§5.1): cells outside the hovered job domain dim to 30%, faults inside stay 100%,
 *   outlined by a single 1.5px ink-1 hull + 1px leader to top-margin annotation (never floats over GPUs!).
 * - Clipped Certified (`2px` solid cyan 100%) vs Greedy (`1px` ink-2 50% dash `4 4`) arcs with dimension-line
 *   `±Δ` callouts on EVERY differing assignment + stage savings stamp (`§5.3`, fixes P0-4).
 * - Interactive 28px Legend-as-Filter bar under the wall + 112px/76px borderless Text Cage Rail.
 * - `.hs-sr-only` parallel ARIA grid with guaranteed initial keyboard tab stop + canvas 2px ink-1 focus ring
 *   + `aria-live="polite"` slot announcer (`UI-V2-12`).
 * - Zero JSX `style={{}}` props across the entire file!
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { PlannedAssignment } from '../../../../src/contracts/solver';
import { formatCents, formatCentsPerHr, GREEDY_BASELINE_LABEL } from '../../../../src/core/explain';
import type { ExplainSpec } from '../../../../src/core/explain';
import { setCssVars } from '../../../shared/domStyle';
import { ExplainPopover } from '../../../shared/ExplainPopover';
import { StateGlyphSvg } from '../../../shared/glyphs';
import { readCanvasPaletteFromCss } from '../../../shared/palette';
import {
  buildArrowPath,
  CELL_SIZE,
  computeBandZoomTransform,
  computeDomainHullBounds,
  computeFilterMask,
  computeFitWallTransform,
  computePlanArrows,
  computeRackWallLayout,
  hitTestLassoRect,
  hitTestRackWall,
  isAnyFilterActive,
  type DecodedCell,
  type DecodedHallModel,
  type RackWallFilters,
} from './rackWallModel';
import {
  drawDynamicRackWallFrame,
  ensureStaticLayerCache,
  type ActiveCellPulse,
  type StaticLayerCache,
} from './rackWallRenderer';

export type ArrowMode = 'OPTIMAL' | 'GREEDY' | 'BOTH' | 'NONE';

export interface RackWallProps {
  model: DecodedHallModel;
  filters: RackWallFilters;
  onFiltersChange: (updater: (prev: RackWallFilters) => RackWallFilters) => void;
  selectedIndex: number;
  multiSelected: ReadonlySet<number>;
  verifiedIndices: ReadonlySet<number>;
  optimalAssignments: readonly PlannedAssignment[];
  greedyAssignments: readonly PlannedAssignment[];
  /** Total modeled savings in cents (shown as stage margin stamp once plan resolves) */
  planSavingsCents?: number | null;
  arrowMode: ArrowMode;
  tilted: boolean;
  drawerOpen: boolean;
  /** True only when the Slot inspector drawer is active so band auto-zoom never overrides SolvePlan Fit (M2). */
  slotDrawerOpen?: boolean;
  pulses: readonly ActiveCellPulse[];
  flyToTarget: { index: number; seq: number } | null;
  /** Increment to trigger clean 1× Fit reset (Fit button, Solve complete, drawer close) */
  fitSeq: number;
  /** X2 Thermal Twin advisory lens (`I-TWIN-1`: healthy cells stay flat grey, only fouling highlights) */
  thermalLensActive?: boolean;
  thermalIntensityBySlot?: Readonly<Record<string, number>> | null;
  /** X1 Hall Cinema frame playback overrides (`Uint8Array` of slot state codes) */
  cinemaStateOverrides?: Uint8Array | null;
  onSelectCell: (index: number, multiToggle: boolean) => void;
  onLassoSelect: (indices: number[]) => void;
  onStageWidthChange?: (widthPx: number) => void;
  onRegisterViewportRect?: (getter: (slotIndex: number) => { x: number; y: number } | null) => void;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function RackWall({
  model,
  filters,
  onFiltersChange,
  selectedIndex,
  multiSelected,
  verifiedIndices,
  optimalAssignments,
  greedyAssignments,
  planSavingsCents,
  arrowMode,
  tilted,
  drawerOpen,
  slotDrawerOpen = false,
  pulses,
  flyToTarget,
  fitSeq,
  thermalLensActive = false,
  thermalIntensityBySlot = null,
  cinemaStateOverrides = null,
  onSelectCell,
  onLassoSelect,
  onStageWidthChange,
  onRegisterViewportRect,
}: RackWallProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const flipLayerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const staticCacheRef = useRef<StaticLayerCache | null>(null);
  const rafRef = useRef<number | null>(null);
  const prevViewportRectRef = useRef<{ width: number; height: number } | null>(null);
  const swapEnteredRef = useRef<Map<number, number>>(new Map());

  const [viewportSize, setViewportSize] = useState({ w: 1080, h: 540 });
  const [transform, setTransform] = useState({ scale: 1, tx: 10, ty: 10 });
  const [hoveredIndex, setHoveredIndex] = useState(-1);
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const [dwellCell, setDwellCell] = useState<{ cell: DecodedCell; wx: number; wy: number } | null>(null);
  const [panning, setPanning] = useState(false);
  const [lassoBox, setLassoBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  const dwellTimerRef = useRef<number | null>(null);
  const dragRef = useRef<{
    mode: 'NONE' | 'PAN' | 'LASSO';
    startClientX: number;
    startClientY: number;
    startTx: number;
    startTy: number;
    moved: boolean;
  }>({ mode: 'NONE', startClientX: 0, startClientY: 0, startTx: 0, startTy: 0, moved: false });
  const spaceHeldRef = useRef(false);
  const flyingUntilRef = useRef(0);
  const transformRef = useRef(transform);
  transformRef.current = transform;

  const layout = useMemo(() => computeRackWallLayout(model), [model]);
  const filterMask = useMemo(() => computeFilterMask(model, filters), [model, filters]);
  const reducedMotion = prefersReducedMotion();
  const palette = useMemo(() => readCanvasPaletteFromCss(viewportRef.current), [viewportSize.w]);

  // Track when slots newly enter SWAP_IN_PROGRESS so dash marches 1.2s then settles static (0 idle rAF!)
  useEffect(() => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const map = swapEnteredRef.current;
    const activeSwapIndices = new Set<number>();
    for (let i = 0; i < model.slotCount; i++) {
      if (model.cells[i]?.slotState === 'SWAP_IN_PROGRESS') {
        activeSwapIndices.add(i);
        if (!map.has(i)) map.set(i, now);
      }
    }
    for (const key of [...map.keys()]) {
      if (!activeSwapIndices.has(key)) map.delete(key);
    }
  }, [model]);

  const fitWall = useCallback(
    (w: number, h: number) => {
      setTransform(computeFitWallTransform(layout, w, h));
    },
    [layout],
  );

  // Transform-only FLIP when Push Drawer opens or closes (`UI-V2-06`: <= 2 layouts, zero grid animation!)
  useLayoutEffect(() => {
    const vp = viewportRef.current;
    const layer = flipLayerRef.current;
    if (!vp || !layer) return;
    const rect = vp.getBoundingClientRect();
    const prev = prevViewportRectRef.current;
    if (prev && rect.width > 0 && prev.width > 0 && Math.abs(prev.width - rect.width) > 4 && !reducedMotion) {
      const invSx = prev.width / rect.width;
      const invSy = rect.height > 0 && prev.height > 0 ? prev.height / rect.height : 1;
      layer.style.transition = 'none';
      layer.style.transform = `scale(${invSx.toFixed(4)}, ${invSy.toFixed(4)})`;
      void layer.getBoundingClientRect();
      layer.style.transition = 'transform var(--hs-dur-drawer) var(--hs-ease-enter)';
      layer.style.transform = 'scale(1, 1)';
      const onEnd = () => {
        layer.style.transition = '';
        layer.style.transform = '';
      };
      window.setTimeout(onEnd, 300);
    }
    if (rect.width > 0) {
      prevViewportRectRef.current = { width: rect.width, height: rect.height };
    }
  }, [drawerOpen, reducedMotion]);

  // ResizeObserver for crisp DPR sizing & narrow auto-zoom / fit reflow
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const measure = () => {
      const rect = vp.getBoundingClientRect();
      const w = Math.max(240, Math.round(rect.width || 1080));
      const h = Math.max(220, Math.round(rect.height || 540));
      setViewportSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      onStageWidthChange?.(w);
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now >= flyingUntilRef.current) {
        if (w < 560 && selectedIndex >= 0 && selectedIndex < model.slotCount && slotDrawerOpen) {
          const band = model.cells[selectedIndex]!.rowCode;
          setTransform(computeBandZoomTransform(layout, band, w, h));
        } else {
          fitWall(w, h);
        }
      }
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => measure());
      ro.observe(vp);
      return () => ro.disconnect();
    }
    return undefined;
  }, [fitWall, slotDrawerOpen, layout, model, selectedIndex, onStageWidthChange]);

  // Explicit 1× Fit reset on `fitSeq` bump (`Fit` button, Solve complete, drawer close — P0-4)
  useEffect(() => {
    if (fitSeq <= 0) return;
    flyingUntilRef.current = 0;
    fitWall(viewportSize.w, viewportSize.h);
  }, [fitSeq, fitWall, viewportSize.w, viewportSize.h]);

  // Auto-zoom to selected band when stage < 560 px wide AND Slot inspector drawer is open (`UI-V2-03/05`, M2)
  useEffect(() => {
    if (viewportSize.w >= 560 || !slotDrawerOpen || selectedIndex < 0 || selectedIndex >= model.slotCount) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now < flyingUntilRef.current) return;
    const band = model.cells[selectedIndex]!.rowCode;
    setTransform(computeBandZoomTransform(layout, band, viewportSize.w, viewportSize.h));
  }, [viewportSize.w, viewportSize.h, slotDrawerOpen, selectedIndex, model, layout]);

  // Register coordinate lookup so KPI causality leader (`UI-D6` Beat 5) points to exact cell screen coords
  useEffect(() => {
    if (!onRegisterViewportRect) return;
    onRegisterViewportRect((slotIndex: number) => {
      const vp = viewportRef.current;
      if (!vp || slotIndex < 0 || slotIndex >= layout.cellX.length) return null;
      const rect = vp.getBoundingClientRect();
      const sx = rect.left + (layout.cellX[slotIndex]! + CELL_SIZE * 0.5) * transform.scale + transform.tx;
      const sy = rect.top + (layout.cellY[slotIndex]! + CELL_SIZE * 0.5) * transform.scale + transform.ty;
      return { x: sx, y: sy };
    });
  }, [layout, onRegisterViewportRect, transform]);

  // 400 ms fly-to zoom animation on `/` search hit
  useEffect(() => {
    if (!flyToTarget || flyToTarget.index < 0 || flyToTarget.index >= layout.cellX.length) return;
    const targetIdx = flyToTarget.index;
    const start = { ...transformRef.current };
    const targetScale = Math.max(2.6, Math.min(4.0, start.scale < 2.4 ? 3.0 : start.scale));
    const cx = layout.cellX[targetIdx]! + CELL_SIZE * 0.5;
    const cy = layout.cellY[targetIdx]! + CELL_SIZE * 0.5;
    const targetTx = viewportSize.w * 0.5 - cx * targetScale;
    const targetTy = viewportSize.h * 0.5 - cy * targetScale;
    const nowStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
    flyingUntilRef.current = nowStart + 700;

    if (reducedMotion || typeof requestAnimationFrame === 'undefined') {
      setTransform({ scale: targetScale, tx: targetTx, ty: targetTy });
      return;
    }

    let frameId = 0;
    const step = (now: number) => {
      const u = Math.min(1, (now - nowStart) / 400);
      const eased = 1 - Math.pow(1 - u, 3);
      setTransform({
        scale: start.scale + (targetScale - start.scale) * eased,
        tx: start.tx + (targetTx - start.tx) * eased,
        ty: start.ty + (targetTy - start.ty) * eased,
      });
      if (u < 1) frameId = requestAnimationFrame(step);
    };
    frameId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frameId);
  }, [flyToTarget, layout.cellX, layout.cellY, reducedMotion, viewportSize.w, viewportSize.h]);

  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
        spaceHeldRef.current = true;
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') spaceHeldRef.current = false;
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
    };
  }, []);

  const hoveredDomainId = useMemo(() => {
    const idx = hoveredIndex >= 0 ? hoveredIndex : focusedIndex;
    if (idx < 0 || idx >= model.slotCount) return '';
    return model.cells[idx]?.domainId ?? '';
  }, [hoveredIndex, focusedIndex, model]);

  const domainHull = useMemo(
    () => computeDomainHullBounds(model, layout, hoveredDomainId),
    [model, layout, hoveredDomainId],
  );

  // Render on demand — ZERO idle rAF frames (`UI-D6`)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    const pw = Math.round(viewportSize.w * dpr);
    const ph = Math.round(viewportSize.h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    staticCacheRef.current = ensureStaticLayerCache(staticCacheRef.current, layout, {
      scale: transform.scale,
      tx: transform.tx,
      ty: transform.ty,
      dpr,
      viewportW: viewportSize.w,
      viewportH: viewportSize.h,
      palette,
    });

    let cancelled = false;
    const render = (now: number) => {
      if (cancelled) return;
      const res = drawDynamicRackWallFrame(
        ctx,
        staticCacheRef.current,
        model,
        layout,
        {
          scale: transform.scale,
          tx: transform.tx,
          ty: transform.ty,
          dpr,
          viewportW: viewportSize.w,
          viewportH: viewportSize.h,
          selectedIndex,
          focusedIndex,
          multiSelected,
          hoveredIndex,
          hoveredDomainId,
          filterMask,
          driftOverlay: filters.driftOverlay,
          thermalLensActive,
          thermalIntensityBySlot,
          cinemaStateOverrides,
          verifiedIndices,
          tilted: tilted && !reducedMotion,
          reducedMotion,
          pulses,
          swapEnteredAtMs: swapEnteredRef.current,
          palette,
        },
        now,
      );
      if (res.activeAnimation && typeof requestAnimationFrame !== 'undefined') {
        rafRef.current = requestAnimationFrame(render);
      } else {
        rafRef.current = null;
      }
    };

    render(typeof performance !== 'undefined' ? performance.now() : Date.now());
    return () => {
      cancelled = true;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [
    model,
    layout,
    viewportSize,
    transform,
    selectedIndex,
    focusedIndex,
    multiSelected,
    hoveredIndex,
    hoveredDomainId,
    filterMask,
    filters.driftOverlay,
    thermalLensActive,
    thermalIntensityBySlot,
    cinemaStateOverrides,
    verifiedIndices,
    tilted,
    reducedMotion,
    pulses,
    palette,
  ]);

  const clientToWorld = useCallback(
    (clientX: number, clientY: number) => {
      const vp = viewportRef.current;
      if (!vp) return { wx: 0, wy: 0, lx: 0, ly: 0 };
      const rect = vp.getBoundingClientRect();
      const lx = clientX - rect.left;
      const ly = clientY - rect.top;
      return {
        wx: (lx - transform.tx) / transform.scale,
        wy: (ly - transform.ty) / transform.scale,
        lx,
        ly,
      };
    },
    [transform],
  );

  const onWheel = (ev: WheelEvent) => {
    if (tilted) return;
    ev.preventDefault();
    const { lx, ly } = clientToWorld(ev.clientX, ev.clientY);
    const factor = ev.deltaY < 0 ? 1.16 : 0.86;
    setTransform((prev) => {
      const nextScale = Math.max(0.4, Math.min(6, prev.scale * factor));
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        tx: lx - (lx - prev.tx) * ratio,
        ty: ly - (ly - prev.ty) * ratio,
      };
    });
  };

  const onPointerDown = (ev: PointerEvent) => {
    if (tilted || ev.button !== 0) return;
    const mode = ev.shiftKey ? 'LASSO' : 'PAN';
    dragRef.current = {
      mode,
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      startTx: transform.tx,
      startTy: transform.ty,
      moved: false,
    };
    if (mode === 'PAN' && spaceHeldRef.current) setPanning(true);
    if (mode === 'LASSO') {
      const { lx, ly } = clientToWorld(ev.clientX, ev.clientY);
      setLassoBox({ x0: lx, y0: ly, x1: lx, y1: ly });
    }
  };

  const onPointerMove = (ev: PointerEvent) => {
    if (tilted) return;
    const d = dragRef.current;
    const { wx, wy, lx, ly } = clientToWorld(ev.clientX, ev.clientY);

    if (d.mode !== 'NONE') {
      const dx = ev.clientX - d.startClientX;
      const dy = ev.clientY - d.startClientY;
      if (Math.hypot(dx, dy) > 4) {
        d.moved = true;
        if (d.mode === 'PAN') {
          setPanning(true);
          setTransform((prev) => ({ ...prev, tx: d.startTx + dx, ty: d.startTy + dy }));
        } else if (d.mode === 'LASSO') {
          setLassoBox((prev) => (prev ? { ...prev, x1: lx, y1: ly } : null));
        }
        return;
      }
    }

    const hit = hitTestRackWall(layout, wx, wy);
    if (hit !== hoveredIndex) {
      setHoveredIndex(hit);
      setDwellCell(null);
      if (dwellTimerRef.current !== null) {
        window.clearTimeout(dwellTimerRef.current);
        dwellTimerRef.current = null;
      }
      if (hit >= 0) {
        const cell = model.cells[hit]!;
        const cx = layout.cellX[hit]! + CELL_SIZE * 0.5;
        const cy = layout.cellY[hit]! + CELL_SIZE * 0.5;
        dwellTimerRef.current = window.setTimeout(() => {
          setDwellCell({ cell, wx: cx, wy: cy });
        }, 120);
      }
    }
  };

  const onPointerUp = (ev: PointerEvent) => {
    if (tilted) return;
    const d = dragRef.current;
    if (d.mode === 'LASSO' && lassoBox && d.moved) {
      const w0x = (lassoBox.x0 - transform.tx) / transform.scale;
      const w0y = (lassoBox.y0 - transform.ty) / transform.scale;
      const w1x = (lassoBox.x1 - transform.tx) / transform.scale;
      const w1y = (lassoBox.y1 - transform.ty) / transform.scale;
      const hits = hitTestLassoRect(layout, w0x, w0y, w1x, w1y);
      onLassoSelect(hits);
    } else if (!d.moved) {
      const { wx, wy } = clientToWorld(ev.clientX, ev.clientY);
      const hit = hitTestRackWall(layout, wx, wy);
      if (hit >= 0) onSelectCell(hit, ev.shiftKey);
    }
    dragRef.current.mode = 'NONE';
    setPanning(false);
    setLassoBox(null);
  };

  const onPointerLeave = () => {
    setHoveredIndex(-1);
    setDwellCell(null);
    if (dwellTimerRef.current !== null) {
      window.clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
  };

  const visibleArrows = useMemo(() => {
    if (arrowMode === 'NONE') return [];
    const all = computePlanArrows(model, layout, optimalAssignments, greedyAssignments);
    return all.filter((a) => (arrowMode === 'BOTH' ? true : a.planKind === arrowMode));
  }, [model, layout, optimalAssignments, greedyAssignments, arrowMode]);

  // Guaranteed initial tab stop for keyboard users (`UI-V2-12` §7): selected -> first faulted -> index 0
  const initialTabStopIndex = useMemo(() => {
    if (selectedIndex >= 0 && selectedIndex < model.slotCount) return selectedIndex;
    const firstFault = model.cells.findIndex((c) => c.slotState === 'FAULTED');
    return firstFault >= 0 ? firstFault : 0;
  }, [model, selectedIndex]);

  const ariaNodes = useMemo(() => {
    const totalNodes = Math.ceil(model.slotCount / 8);
    const activeNode = Math.floor(initialTabStopIndex / 8);
    const startNode = Math.max(0, activeNode - 4);
    const endNode = Math.min(totalNodes, startNode + 10);
    const rows: Array<{ nodeIndex: number; nodePath: string; cells: DecodedCell[] }> = [];
    for (let n = startNode; n < endNode; n++) {
      const slice = model.cells.slice(n * 8, n * 8 + 8);
      if (slice.length > 0) rows.push({ nodeIndex: n, nodePath: slice[0]!.nodePath, cells: slice });
    }
    return { totalNodes, rows };
  }, [model, initialTabStopIndex]);

  const legendCounts = useMemo(() => {
    let faulted = 0;
    let warn = 0;
    let swap = 0;
    let bay = 0;
    let liquid = 0;
    let drift = 0;
    let matchedCount = 0;
    for (let i = 0; i < model.slotCount; i++) {
      const c = model.cells[i]!;
      if (filterMask[i] !== 0) matchedCount++;
      if (c.slotState === 'FAULTED') faulted++;
      if (c.slotState === 'WARN') warn++;
      if (c.slotState === 'SWAP_IN_PROGRESS') swap++;
      if (c.bayState !== 'OK') bay++;
      if (c.cooling === 'LIQUID_CDU') liquid++;
      if (c.hasDrift) drift++;
    }
    return { faulted, warn, swap, bay, liquid, drift, matchedCount };
  }, [model, filterMask]);

  const effectiveTilted = tilted && !reducedMotion;
  const activeCalloutCell = dwellCell?.cell ?? (focusedIndex >= 0 ? model.cells[focusedIndex] ?? null : null);
  const calloutScreenX = dwellCell
    ? dwellCell.wx * transform.scale + transform.tx
    : focusedIndex >= 0
      ? (layout.cellX[focusedIndex]! + CELL_SIZE * 0.5) * transform.scale + transform.tx
      : 0;
  const calloutScreenY = dwellCell
    ? dwellCell.wy * transform.scale + transform.ty
    : focusedIndex >= 0
      ? (layout.cellY[focusedIndex]! + CELL_SIZE * 0.5) * transform.scale + transform.ty
      : 0;

  const liveAnnouncement = useMemo(() => {
    const idx = focusedIndex >= 0 ? focusedIndex : selectedIndex;
    if (idx < 0 || idx >= model.slotCount) return '';
    const c = model.cells[idx]!;
    return `${c.slotPath}, ${c.slotState.toLowerCase().replace(/_/g, ' ')}${c.bayState !== 'OK' ? `, bay ${c.bayState.toLowerCase()}` : ''}, ${c.sku}`;
  }, [focusedIndex, selectedIndex, model]);

  const narrowRail = viewportSize.w < 560;
  const noMatches = isAnyFilterActive(filters) && legendCounts.matchedCount === 0;

  return (
    <div class="hs-wall-stage-row" data-drawer-open={drawerOpen ? 'true' : 'false'}>
      <div class="hs-wall-main-col">
        <div
          ref={viewportRef}
          class="hs-wall-viewport"
          data-panning={panning ? 'true' : 'false'}
          data-tilted={effectiveTilted ? 'true' : 'false'}
          data-testid="rack-wall-viewport"
          onWheel={onWheel}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={onPointerLeave}
        >
          <div ref={flipLayerRef} class="hs-wall-flip-layer">
            <div class="hs-wall-tilt-layer" data-tilted={effectiveTilted ? 'true' : 'false'}>
              <canvas ref={canvasRef} class="hs-wall-canvas" aria-hidden="true" />

              {/* Planar SVG: Single ink-1 1.5px domain hull outline (never cyan fill!) + lasso box */}
              <svg class="hs-wall-svg" aria-hidden="true">
                {domainHull.rects.length > 0 && (
                  <g transform={`translate(${transform.tx}, ${transform.ty}) scale(${transform.scale})`}>
                    {domainHull.rects.map((b, idx) => (
                      <rect
                        key={idx}
                        x={b.x}
                        y={b.y}
                        width={b.w}
                        height={b.h}
                        fill="none"
                        stroke="var(--hs-ink-1)"
                        stroke-width={1.5 / Math.max(0.5, transform.scale)}
                      />
                    ))}
                  </g>
                )}
                {lassoBox && (
                  <rect
                    x={Math.min(lassoBox.x0, lassoBox.x1)}
                    y={Math.min(lassoBox.y0, lassoBox.y1)}
                    width={Math.abs(lassoBox.x1 - lassoBox.x0)}
                    height={Math.abs(lassoBox.y1 - lassoBox.y0)}
                    fill="var(--hs-ink-1)"
                    fill-opacity="0.08"
                    stroke="var(--hs-ink-1)"
                    stroke-width="1.2"
                    stroke-dasharray="4 3"
                  />
                )}
              </svg>
            </div>
          </div>

          {/* Hover / Keyboard Focus Margin Annotation + 1px Bent Leader (`§5.1`, never covers GPU cells!) */}
          {activeCalloutCell && !effectiveTilted && (
            <>
              <svg class="hs-wall-svg" aria-hidden="true">
                <polyline
                  points={`${calloutScreenX.toFixed(1)},${calloutScreenY.toFixed(1)} ${calloutScreenX.toFixed(1)},36 220,36`}
                  fill="none"
                  stroke="var(--hs-ink-2)"
                  stroke-width="1"
                />
                <circle
                  cx={calloutScreenX.toFixed(1)}
                  cy={calloutScreenY.toFixed(1)}
                  r="4"
                  fill="none"
                  stroke="var(--hs-ink-1)"
                  stroke-width="1.5"
                />
              </svg>
              <div class="hs-margin-callout" role="status" data-testid="wall-margin-callout">
                <div class="hs-col-tight">
                  <div class="hs-row">
                    <span class="hs-id">{activeCalloutCell.slotPath}</span>
                    <span class="hs-note">
                      {activeCalloutCell.bayState !== 'OK'
                        ? `${activeCalloutCell.slotState.toLowerCase()} · bay ${activeCalloutCell.bayState.toLowerCase()}`
                        : activeCalloutCell.slotState.toLowerCase()}
                    </span>
                    <span class="hs-id hs-ink-2">{activeCalloutCell.sku}</span>
                  </div>
                  <div class="hs-note">
                    {activeCalloutCell.domainId
                      ? `${activeCalloutCell.domainId} · ${domainHull.slotCount.toLocaleString()} GPUs wait on this slot`
                      : 'Unallocated slot'}
                    {activeCalloutCell.serialSuffix ? ` · SN…${activeCalloutCell.serialSuffix}` : ''}
                  </div>
                </div>
                <div class="hs-margin-callout-rate">
                  {activeCalloutCell.domainRateCentsHr > 0
                    ? formatCentsPerHr(activeCalloutCell.domainRateCentsHr)
                    : '$18.80/hr'}
                </div>
              </div>
            </>
          )}

          {/* Clipped Screen-Space / 3D-Projected Certified vs Greedy Arcs (`§5.3`, P0-4 fixed) */}
          {visibleArrows.length > 0 && (
            <svg class="hs-wall-svg" data-testid="plan-arrows-svg" aria-hidden="true">
              {visibleArrows.map((arr) => {
                const geom = buildArrowPath(arr, viewportSize.w, viewportSize.h, transform, effectiveTilted);
                const isOptimal = arr.planKind === 'OPTIMAL';
                const isExpedite = arr.assignKind === 'EXPEDITE_RMA';
                const strokeColor = isOptimal ? 'var(--hs-optimal)' : 'var(--hs-greedy)';
                const dashArray = isExpedite ? '2 4' : isOptimal ? undefined : '4 4';
                const showDelta = isOptimal && arr.differs && arr.deltaLabel.length > 0;
                const animClass =
                  arr.differs && !reducedMotion
                    ? dashArray
                      ? 'hs-arrow-diff-dashed'
                      : 'hs-arrow-diff'
                    : undefined;

                return (
                  <g key={arr.id} data-arrow-kind={arr.planKind} data-arrow-diff={arr.differs ? 'true' : 'false'}>
                    <path
                      d={geom.d}
                      fill="none"
                      stroke={strokeColor}
                      stroke-width={isOptimal ? '2' : '1'}
                      stroke-opacity={isOptimal ? '1' : '0.5'}
                      stroke-dasharray={dashArray}
                      class={animClass}
                      ref={(el) => {
                        if (el && arr.differs && !reducedMotion && arr.staggerIndex >= 0) {
                          setCssVars(el, { '--hs-arrow-delay': `${arr.staggerIndex * 40}ms` });
                        }
                      }}
                    />
                    <circle
                      cx={geom.midX.toFixed(1)}
                      cy={geom.midY.toFixed(1)}
                      r={isOptimal ? 2.5 : 1.5}
                      fill={strokeColor}
                      fill-opacity={isOptimal ? '1' : '0.5'}
                    />
                    {showDelta && (
                      <g
                        transform={`translate(${geom.midX.toFixed(1)}, ${(geom.midY - 12).toFixed(1)})`}
                        data-testid="arrow-delta-label"
                      >
                        {/* Dimension-line ticks (no filled box, §5.3) */}
                        <line x1="-26" y1="6" x2="26" y2="6" stroke="var(--hs-optimal)" stroke-width="0.75" />
                        <line x1="-26" y1="3" x2="-26" y2="9" stroke="var(--hs-optimal)" stroke-width="0.75" />
                        <line x1="26" y1="3" x2="26" y2="9" stroke="var(--hs-optimal)" stroke-width="0.75" />
                        <text
                          x="0"
                          y="2"
                          text-anchor="middle"
                          fill="var(--hs-optimal)"
                          font-family="IBM Plex Mono, monospace"
                          font-size={arr.isLargestDelta ? '16' : '12'}
                          font-weight="500"
                        >
                          {arr.deltaLabel}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </svg>
          )}

          {/* Stage Margin Plan Savings Stamp (resolves after arcs, includes baseline definition — §5.3, §6.12, M3) */}
          {visibleArrows.length > 0 && planSavingsCents !== null && planSavingsCents !== undefined && planSavingsCents > 0 && (
            <div class="hs-stage-savings-stamp" data-testid="stage-savings-stamp">
              <div class="hs-note">Modeled savings vs greedy</div>
              <div class="hs-cert-stage-figure">Saves {formatCents(planSavingsCents)}</div>
              <div class="hs-note">{GREEDY_BASELINE_LABEL}</div>
            </div>
          )}

          {/* Empty filter notice */}
          {noMatches && (
            <div class="hs-margin-callout" role="status">
              <span class="hs-label">No slots match these filters.</span>
              <button
                type="button"
                class="hs-btn hs-btn-sm"
                onClick={() =>
                  onFiltersChange((f) => ({
                    slotState: 'ALL',
                    bayOnly: false,
                    axis: 'ALL',
                    sku: 'ALL',
                    cooling: 'ALL',
                    lotStatus: 'ALL',
                    domainId: 'ALL',
                    driftVerdict: 'ALL',
                    driftOverlay: f.driftOverlay,
                  }))
                }
              >
                Clear filters
              </button>
            </div>
          )}

          {/* Screen-reader live region for focused/selected slot announcements (`UI-V2-12`) */}
          <div class="hs-sr-only" aria-live="polite" aria-atomic="true">
            {liveAnnouncement}
          </div>

          {/* Parallel Virtualized ARIA Grid (`hs-sr-only`: never reveals on focus; guaranteed initial tab stop — UI-V2-12) */}
          <div
            class="hs-sr-only"
            role="grid"
            aria-label={`GPU Rack Wall Hall ${model.hall} (${model.slotCount} slots)`}
            aria-rowcount={ariaNodes.totalNodes}
            aria-colcount={8}
          >
            {ariaNodes.rows.map((row) => (
              <div key={row.nodePath} role="row" aria-rowindex={row.nodeIndex + 1}>
                {row.cells.map((cell) => {
                  const isTabStop = cell.index === initialTabStopIndex;
                  const isSelected = cell.index === selectedIndex;
                  return (
                    <button
                      key={cell.slotPath}
                      type="button"
                      role="gridcell"
                      aria-colindex={cell.gpuNum}
                      aria-selected={isSelected ? 'true' : 'false'}
                      tabIndex={isTabStop ? 0 : -1}
                      onFocus={() => setFocusedIndex(cell.index)}
                      onBlur={() => setFocusedIndex(-1)}
                      onClick={() => onSelectCell(cell.index, false)}
                    >
                      {`${cell.slotPath} ${cell.slotState}${cell.bayState !== 'OK' ? ` bay ${cell.bayState}` : ''} ${cell.sku}`}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>

        {/* 28px Interactive Legend Bar under the Wall (Legend = State Filter, `UI-D2`) */}
        <div
          class="hs-wall-legend"
          data-tilted={effectiveTilted ? 'true' : 'false'}
          role="toolbar"
          aria-label="Wall state legend and filters"
          data-testid="rack-wall-legend"
        >
          <button
            type="button"
            class="hs-legend-btn"
            aria-pressed={filters.slotState === 'FAULTED' ? 'true' : 'false'}
            onClick={() =>
              onFiltersChange((f) => ({ ...f, slotState: f.slotState === 'FAULTED' ? 'ALL' : 'FAULTED' }))
            }
          >
            <StateGlyphSvg kind="FAULT_X" size={10} color="var(--hs-fault)" />
            <span>Faulted</span>
            <span class="hs-legend-count">{legendCounts.faulted}</span>
          </button>
          <button
            type="button"
            class="hs-legend-btn"
            aria-pressed={filters.slotState === 'WARN' ? 'true' : 'false'}
            onClick={() => onFiltersChange((f) => ({ ...f, slotState: f.slotState === 'WARN' ? 'ALL' : 'WARN' }))}
          >
            <StateGlyphSvg kind="WARN_BANG" size={10} color="var(--hs-warn)" />
            <span>Warning</span>
            <span class="hs-legend-count">{legendCounts.warn}</span>
          </button>
          <button
            type="button"
            class="hs-legend-btn"
            aria-pressed={filters.slotState === 'SWAP_IN_PROGRESS' ? 'true' : 'false'}
            onClick={() =>
              onFiltersChange((f) => ({
                ...f,
                slotState: f.slotState === 'SWAP_IN_PROGRESS' ? 'ALL' : 'SWAP_IN_PROGRESS',
              }))
            }
          >
            <StateGlyphSvg kind="SWAP_ARROWS" size={10} color="var(--hs-ink-1)" />
            <span>Swapping</span>
            <span class="hs-legend-count">{legendCounts.swap}</span>
          </button>
          <button
            type="button"
            class="hs-legend-btn"
            aria-pressed={filters.bayOnly ? 'true' : 'false'}
            onClick={() => onFiltersChange((f) => ({ ...f, bayOnly: !f.bayOnly }))}
          >
            <StateGlyphSvg kind="BAY_SLASH" size={10} color="var(--hs-bay)" />
            <span>Bay quarantined</span>
            <span class="hs-legend-count">{legendCounts.bay}</span>
          </button>
          <button
            type="button"
            class="hs-legend-btn"
            aria-pressed={filters.cooling === 'LIQUID_CDU' ? 'true' : 'false'}
            onClick={() =>
              onFiltersChange((f) => ({ ...f, cooling: f.cooling === 'LIQUID_CDU' ? 'ALL' : 'LIQUID_CDU' }))
            }
          >
            <span>Liquid-cooled</span>
            <span class="hs-legend-count">{legendCounts.liquid}</span>
          </button>
          <button
            type="button"
            class="hs-legend-btn"
            aria-pressed={filters.driftOverlay ? 'true' : 'false'}
            onClick={() => onFiltersChange((f) => ({ ...f, driftOverlay: !f.driftOverlay }))}
          >
            <span>Drift overlay</span>
            {legendCounts.drift > 0 && <span class="hs-legend-count">{legendCounts.drift}</span>}
          </button>
        </div>
      </div>

      {/* Borderless Text Cage Rail (112px -> 76px narrow, arc anchor, cage name triggers INV-15 popover) */}
      <aside
        class="hs-cage-rail"
        data-tilted={effectiveTilted ? 'true' : 'false'}
        data-narrow={narrowRail ? 'true' : 'false'}
        aria-label="Spare cages"
      >
        {model.cages.map((cage) => {
          const totalOnHand = Object.values(cage.onHandBySku).reduce((s, v) => s + v, 0);
          const dockExplain: ExplainSpec = {
            metricId: `cage_dock_${cage.cageId}`,
            title: `Spare cage ${cage.cageId}`,
            displayValue: cage.techCapLabel,
            formula: 'cap(cage -> SNK) = tech_cap_swaps; labor = labor_cents per swap',
            inputs: [
              { label: 'Technician capacity', value: cage.techCapLabel },
              { label: 'Available spares', value: totalOnHand, unit: 'units' },
              { label: 'Swap labor rate', value: formatCents(cage.laborCents) },
              ...Object.entries(cage.onHandBySku).map(([sku, cnt]) => ({
                label: sku,
                value: cnt,
                unit: 'avail',
              })),
            ],
            intermediates: [],
            assumptions: [
              'tech_cap_swaps is admin-configured per cage and enforced as an exact MCF sink arc capacity.',
            ],
          };
          return (
            <div key={cage.cageId} class="hs-cage-item" data-cage-dock={cage.cageId}>
              <ExplainPopover spec={dockExplain} buttonLabel={`Cage ${cage.cageId} capacity details`}>
                <span class="hs-cage-name hs-explain-dotted">{cage.cageId}</span>
              </ExplainPopover>
              {narrowRail ? (
                <span class="hs-note">{totalOnHand}</span>
              ) : (
                <>
                  <span class="hs-note">{totalOnHand} spares</span>
                  <span class="hs-note">{cage.techCapSwaps} swaps per wave</span>
                </>
              )}
            </div>
          );
        })}
      </aside>
    </div>
  );
}
