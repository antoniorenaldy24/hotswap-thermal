/**
 * Interactive 60fps 2,048-GPU Rack Wall Component (`05_UI_UX_REALTIME_DEMO.md` §6.3–§6.4, `UI-D4..D6`).
 *
 * Features:
 * - Hybrid OffscreenCanvas static layer + Dynamic Canvas 2D + SVG overlay (zero idle rAF!).
 * - Wheel/pinch zoom `1×–6×` around pointer, drag / space+drag pan, `400 ms` fly-to search zoom.
 * - Hover 120 ms dwell dimension-line callout + job-domain 30% halo.
 * - Shift+click & drag-lasso multi-select.
 * - Hall Tilt (`t`) read-only CSS-3D lens with `DOMMatrix` elevated parabolic Optimal/Greedy arcs.
 * - Delta-only staggered Greedy → Optimal arrow morph (`600 ms`, `40 ms` stagger sorted by `|Δ|`) + `±Δ` midpoint callouts.
 * - Right-edge Cage Docks with INV-15 `"Tech capacity: N swaps per wave (admin-set)"` popovers.
 * - Parallel virtualized ARIA grid (`role="grid"`, 1 row per node) synchronized with canvas selection.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { PlannedAssignment } from '../../../../src/contracts/solver';
import { formatCents, formatCentsPerHr } from '../../../../src/core/explain';
import type { ExplainSpec } from '../../../../src/core/explain';
import { ExplainPopover } from '../../../shared/ExplainPopover';
import {
  buildArrowPath,
  CELL_SIZE,
  computeFilterMask,
  computePlanArrows,
  computeRackWallLayout,
  hitTestLassoRect,
  hitTestRackWall,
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
  selectedIndex: number;
  multiSelected: ReadonlySet<number>;
  verifiedIndices: ReadonlySet<number>;
  optimalAssignments: readonly PlannedAssignment[];
  greedyAssignments: readonly PlannedAssignment[];
  arrowMode: ArrowMode;
  tilted: boolean;
  drawerOpen: boolean;
  pulses: readonly ActiveCellPulse[];
  flyToTarget: { index: number; seq: number } | null;
  onSelectCell: (index: number, multiToggle: boolean) => void;
  onLassoSelect: (indices: number[]) => void;
  onRegisterViewportRect?: (getter: (slotIndex: number) => { x: number; y: number } | null) => void;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function RackWall({
  model,
  filters,
  selectedIndex,
  multiSelected,
  verifiedIndices,
  optimalAssignments,
  greedyAssignments,
  arrowMode,
  tilted,
  drawerOpen,
  pulses,
  flyToTarget,
  onSelectCell,
  onLassoSelect,
  onRegisterViewportRect,
}: RackWallProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const staticCacheRef = useRef<StaticLayerCache | null>(null);
  const rafRef = useRef<number | null>(null);

  const [viewportSize, setViewportSize] = useState({ w: 1080, h: 540 });
  const [transform, setTransform] = useState({ scale: 1, tx: 10, ty: 10 });
  const [hoveredIndex, setHoveredIndex] = useState(-1);
  const [dwellCell, setDwellCell] = useState<{ cell: DecodedCell; x: number; y: number } | null>(null);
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

  // Compute fit-to-viewport transform whenever viewport resizes or drawer pushes wall (`UI-D2` FLIP fit)
  const fitWall = useCallback(
    (w: number, h: number) => {
      const availW = Math.max(240, w - 16);
      const availH = Math.max(200, h - 16);
      const fitScale = Math.max(0.45, Math.min(1.6, availW / layout.worldWidth, availH / layout.worldHeight));
      const tx = Math.max(8, (w - layout.worldWidth * fitScale) * 0.5);
      const ty = Math.max(8, (h - layout.worldHeight * fitScale) * 0.5);
      setTransform({ scale: fitScale, tx, ty });
    },
    [layout.worldWidth, layout.worldHeight],
  );

  // ResizeObserver for crisp DPR sizing and non-occluding Push Drawer reflow (respects active search fly-to, `M2`)
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const measure = () => {
      const rect = vp.getBoundingClientRect();
      const w = Math.max(300, Math.round(rect.width || 1080));
      const h = Math.max(240, Math.round(rect.height || 540));
      setViewportSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now >= flyingUntilRef.current) {
        fitWall(w, h);
      }
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => measure());
      ro.observe(vp);
      return () => ro.disconnect();
    }
    return undefined;
  }, [fitWall, drawerOpen]);

  // Register coordinate lookup so KPI hairline causality leader (`UI-D6` Beat 5) points to exact cell screen coords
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

  // 400 ms fly-to zoom animation on `/` search hit (`05` §6.3, `M2`: seq re-triggers even on same slot & shields against ResizeObserver clobber)
  useEffect(() => {
    if (!flyToTarget || flyToTarget.index < 0 || flyToTarget.index >= layout.cellX.length) return;
    const targetIdx = flyToTarget.index;
    const start = { ...transformRef.current };
    const targetScale = Math.max(2.8, Math.min(4.2, start.scale < 2.5 ? 3.2 : start.scale));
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
      if (u < 1) {
        frameId = requestAnimationFrame(step);
      }
    };
    frameId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frameId);
  }, [flyToTarget, layout.cellX, layout.cellY, reducedMotion, viewportSize.w, viewportSize.h]);

  // Track Spacebar for Space+drag panning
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
          multiSelected,
          hoveredIndex,
          filterMask,
          driftOverlay: filters.driftOverlay,
          verifiedIndices,
          tilted: tilted && !reducedMotion,
          reducedMotion,
          pulses,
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
    multiSelected,
    hoveredIndex,
    filterMask,
    filters.driftOverlay,
    verifiedIndices,
    tilted,
    reducedMotion,
    pulses,
  ]);

  // Convert client pointer -> world coordinate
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

  // Wheel zoom 1x–6x around pointer (`05` §6.3)
  const onWheel = (ev: WheelEvent) => {
    if (tilted) return; // Hall Tilt is read-only (`UI-D5`)
    ev.preventDefault();
    const { lx, ly } = clientToWorld(ev.clientX, ev.clientY);
    const factor = ev.deltaY < 0 ? 1.16 : 0.86;
    setTransform((prev) => {
      const nextScale = Math.max(0.5, Math.min(6, prev.scale * factor));
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        tx: lx - (lx - prev.tx) * ratio,
        ty: ly - (ly - prev.ty) * ratio,
      };
    });
  };

  const onPointerDown = (ev: PointerEvent) => {
    if (tilted) return; // Read-only lens (`UI-D5`)
    if (ev.button !== 0) return;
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
        dwellTimerRef.current = window.setTimeout(() => {
          setDwellCell({ cell, x: lx, y: ly });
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
      if (hit >= 0) {
        onSelectCell(hit, ev.shiftKey);
      }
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

  // Job-domain 30% halo rects when hovering a cell belonging to a job domain (`05` §6.3)
  const hoveredDomainRects = useMemo(() => {
    if (hoveredIndex < 0 || hoveredIndex >= model.slotCount) return [];
    const domId = model.cells[hoveredIndex]?.domainId;
    if (!domId) return [];
    // Group contiguous cells on the same node strip into clean horizontal halo bars (keeps SVG light!)
    const bars: Array<{ x: number; y: number; w: number; h: number }> = [];
    let curY = -1;
    let runStart = -1;
    let runEnd = -1;
    for (let i = 0; i < model.slotCount; i++) {
      if (model.cells[i]?.domainId !== domId) continue;
      const x = layout.cellX[i]!;
      const y = layout.cellY[i]!;
      if (y === curY && Math.abs(x - (runEnd + CELL_SIZE + 2)) < 2) {
        runEnd = x;
      } else {
        if (runStart >= 0) bars.push({ x: runStart, y: curY, w: runEnd - runStart + CELL_SIZE, h: CELL_SIZE });
        curY = y;
        runStart = x;
        runEnd = x;
      }
    }
    if (runStart >= 0) bars.push({ x: runStart, y: curY, w: runEnd - runStart + CELL_SIZE, h: CELL_SIZE });
    return bars;
  }, [hoveredIndex, model, layout]);

  // Greedy vs Optimal arrows (`UI-D4`, `UI-D5`, `UI-D6`)
  const visibleArrows = useMemo(() => {
    if (arrowMode === 'NONE') return [];
    const all = computePlanArrows(model, layout, optimalAssignments, greedyAssignments);
    return all.filter((a) => {
      if (arrowMode === 'BOTH') return true;
      return a.planKind === arrowMode;
    });
  }, [model, layout, optimalAssignments, greedyAssignments, arrowMode]);

  // Parallel virtualized ARIA grid rows (1 row per active node window around selection, `role="grid"`)
  const ariaNodes = useMemo(() => {
    const totalNodes = Math.ceil(model.slotCount / 8);
    const activeNode = selectedIndex >= 0 ? Math.floor(selectedIndex / 8) : 0;
    const startNode = Math.max(0, activeNode - 4);
    const endNode = Math.min(totalNodes, startNode + 10);
    const rows: Array<{ nodeIndex: number; nodePath: string; cells: DecodedCell[] }> = [];
    for (let n = startNode; n < endNode; n++) {
      const slice = model.cells.slice(n * 8, n * 8 + 8);
      if (slice.length > 0) {
        rows.push({ nodeIndex: n, nodePath: slice[0]!.nodePath, cells: slice });
      }
    }
    return { totalNodes, rows };
  }, [model, selectedIndex]);

  const effectiveTilted = tilted && !reducedMotion;

  return (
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
      {/* Wall Layer Stack (Canvas + Planar SVG Halo) */}
      <div class="hs-wall-tilt-layer" data-tilted={effectiveTilted ? 'true' : 'false'}>
        <canvas ref={canvasRef} class="hs-wall-canvas" aria-hidden="true" />

        {/* Planar SVG layer: job-domain 30% halo + lasso box */}
        <svg class="hs-wall-svg" aria-hidden="true">
          {hoveredDomainRects.length > 0 && (
            <g transform={`translate(${transform.tx}, ${transform.ty}) scale(${transform.scale})`}>
              {hoveredDomainRects.map((b, idx) => (
                <rect
                  key={idx}
                  x={b.x - 1}
                  y={b.y - 1}
                  width={b.w + 2}
                  height={b.h + 2}
                  fill="#56D4F5"
                  fill-opacity="0.30"
                  stroke="#56D4F5"
                  stroke-width={1 / Math.max(0.5, transform.scale)}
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
              fill="#56D4F5"
              fill-opacity="0.12"
              stroke="#56D4F5"
              stroke-width="1.2"
              stroke-dasharray="4 3"
            />
          )}
        </svg>
      </div>

      {/* Screen-Space / 3D-Projected Arrows SVG Overlay (rises off tilted plane via shared DOMMatrix — UI-D5!) */}
      {visibleArrows.length > 0 && (
        <svg class="hs-wall-svg" data-testid="plan-arrows-svg" aria-hidden="true">
          {visibleArrows.map((arr) => {
            const geom = buildArrowPath(arr, viewportSize.w, viewportSize.h, transform, effectiveTilted);
            const isOptimal = arr.planKind === 'OPTIMAL';
            const isExpedite = arr.assignKind === 'EXPEDITE_RMA';
            const strokeColor = isOptimal ? 'var(--hs-optimal)' : 'var(--hs-greedy)';
            const dashArray = isExpedite ? '2 4' : isOptimal ? undefined : '6 4';
            const showDelta = isOptimal && arr.differs && arr.deltaSavingsCents !== 0;
            // B6: Preserve `6 4` Greedy dashes and `2 4` Expedite dots by using opacity fade instead of dasharray override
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
                  stroke-width={isOptimal ? '2' : '1.4'}
                  stroke-dasharray={dashArray}
                  class={animClass}
                  style={
                    arr.differs && !reducedMotion && arr.staggerIndex >= 0
                      ? { animationDelay: `${arr.staggerIndex * 40}ms` }
                      : undefined
                  }
                />
                <circle cx={geom.midX} cy={geom.midY} r={isOptimal ? 2.5 : 1.8} fill={strokeColor} />
                {showDelta && (
                  <g transform={`translate(${geom.midX.toFixed(1)}, ${(geom.midY - 10).toFixed(1)})`}>
                    <rect
                      x="-32"
                      y="-9"
                      width="64"
                      height="15"
                      fill="var(--hs-bg-1)"
                      stroke="var(--hs-optimal)"
                      stroke-width="1"
                    />
                    <text
                      x="0"
                      y="2"
                      text-anchor="middle"
                      fill="var(--hs-optimal)"
                      font-family="IBM Plex Mono, monospace"
                      font-size="9"
                      font-weight="600"
                    >
                      {`${arr.deltaSavingsCents > 0 ? '-' : '+'}${formatCents(Math.abs(arr.deltaSavingsCents))}`}
                    </text>
                  </g>
                )}
              </g>
            );
          })}
        </svg>
      )}

      {/* Right-Edge Cage Docks (`SPC-A..D` aligned to bands C1..C4, `SPC-Z` at bottom — `M3` & INV-15 M8-P4) */}
      <aside class="hs-cage-docks-bar" aria-label="Spare cages">
        {model.cages.map((cage, idx) => {
          const totalOnHand = Object.values(cage.onHandBySku).reduce((s, v) => s + v, 0);
          const anchor = layout.dockAnchors.get(cage.cageId);
          const rawTop = anchor ? anchor.y * transform.scale + transform.ty : 40 + idx * 54;
          const clampedTop = Math.max(28, Math.min(viewportSize.h - 28, Math.round(rawTop)));
          const dockExplain: ExplainSpec = {
            metricId: `cage_dock_${cage.cageId}`,
            title: `Spare Cage ${cage.cageId}`,
            displayValue: cage.techCapLabel,
            formula: 'cap(cage -> SNK) = tech_cap_swaps; labor = labor_cents per swap',
            inputs: [
              { label: 'Technician Capacity', value: cage.techCapLabel },
              { label: 'Available Spares', value: totalOnHand, unit: 'units' },
              { label: 'Swap Labor Rate', value: formatCents(cage.laborCents) },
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
            <div
              key={cage.cageId}
              class="hs-cage-dock-card"
              data-cage-dock={cage.cageId}
              style={{ top: `${clampedTop}px` }}
            >
              <div class="hs-cage-dock-head">
                <span class="hs-mono" style={{ fontSize: '11px', fontWeight: 600 }}>
                  {cage.cageId}
                </span>
                <ExplainPopover spec={dockExplain} buttonLabel={`Cage ${cage.cageId} capacity details`} />
              </div>
              <div class="hs-meta" style={{ fontSize: '9px' }}>
                {totalOnHand} SPARES · CAP {cage.techCapSwaps}/WAVE
              </div>
            </div>
          );
        })}
      </aside>

      {/* Hover Dimension-Line Callout (120 ms dwell, Drawing Set style, incl. impact rate `M6`) */}
      {dwellCell && !effectiveTilted && (
        <div
          class="hs-callout"
          role="tooltip"
          style={{
            left: `${Math.min(viewportSize.w - 280, Math.max(8, dwellCell.x + 14))}px`,
            top: `${Math.min(viewportSize.h - 156, Math.max(8, dwellCell.y + 14))}px`,
          }}
        >
          <div class="hs-mono" style={{ fontSize: '11px', fontWeight: 600, color: 'var(--hs-optimal)' }}>
            {dwellCell.cell.slotPath}
          </div>
          <div class="hs-callout-grid">
            <span class="hs-meta">STATE</span>
            <span class="hs-mono">
              {dwellCell.cell.bayState !== 'OK'
                ? `${dwellCell.cell.slotState} · BAY ${dwellCell.cell.bayState}`
                : dwellCell.cell.slotState}
            </span>
            <span class="hs-meta">SKU</span>
            <span class="hs-mono">{dwellCell.cell.sku}</span>
            <span class="hs-meta">SERIAL</span>
            <span class="hs-mono">{dwellCell.cell.serialSuffix ? `…${dwellCell.cell.serialSuffix}` : 'EMPTY'}</span>
            <span class="hs-meta">LOT</span>
            <span class="hs-mono">{dwellCell.cell.lotStatus}</span>
            <span class="hs-meta">JOB</span>
            <span class="hs-mono">{dwellCell.cell.domainId || 'UNALLOCATED'}</span>
            <span class="hs-meta">IMPACT</span>
            <span class="hs-mono">
              {dwellCell.cell.domainRateCentsHr > 0 ? formatCentsPerHr(dwellCell.cell.domainRateCentsHr) : '$18.80/hr (idle)'}
            </span>
          </div>
        </div>
      )}

      {/* Parallel Virtualized ARIA Grid (`role="grid"`, 1 row per node) for Screen Reader Parity (`T-UX-03`) */}
      <div
        class="visually-hidden"
        role="grid"
        aria-label={`GPU Rack Wall Hall ${model.hall} (${model.slotCount} slots)`}
        aria-rowcount={ariaNodes.totalNodes}
        aria-colcount={8}
      >
        {ariaNodes.rows.map((row) => (
          <div key={row.nodePath} role="row" aria-rowindex={row.nodeIndex + 1}>
            {row.cells.map((cell) => {
              const isSelected = cell.index === selectedIndex;
              return (
                <button
                  key={cell.slotPath}
                  type="button"
                  role="gridcell"
                  aria-colindex={cell.gpuNum}
                  aria-selected={isSelected ? 'true' : 'false'}
                  tabIndex={isSelected ? 0 : -1}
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
  );
}
