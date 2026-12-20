/**
 * Pure Rack Wall Binary Decoder, Geometry Engine, Filter Evaluator, Arrow Differ & Tilt Projector
 * (`05_UI_UX_REALTIME_DEMO.md` §6.3, §6.4, `UI-D4`, `UI-D5`, `UI-D6`).
 *
 * Zero DOM dependencies — 100% deterministically testable in Vitest.
 */
import {
  DRIFT_VERDICTS,
  FAULT_AXES,
  type BayState,
  type CoolingClass,
  type DriftVerdict,
  type FaultAxis,
  type LotStatus,
  type SlotState,
} from '../../../../src/contracts/enums';
import type { PlannedAssignment } from '../../../../src/contracts/solver';
import type { HallCageDock, HallViewResponse } from '../../../shared/apiTypes';

export const CELL_SIZE = 12;
export const CELL_GAP = 2;
export const NODE_STRIP_W = 8 * CELL_SIZE + 7 * CELL_GAP; // 110 px
export const RACK_H = 8 * CELL_SIZE + 7 * CELL_GAP; // 110 px
export const RACK_GAP_X = 16;
export const BAND_GAP_Y = 28;
export const BAND_LABEL_GUTTER_X = 42;
export const STAGE_PAD_TOP = 26;
export const STAGE_PAD_BOTTOM = 24;
export const DOCK_GUTTER_W = 148;

export const UNPACK_SLOT_STATES: readonly SlotState[] = [
  'HEALTHY',
  'WARN',
  'FAULTED',
  'SWAP_IN_PROGRESS',
  'EMPTY',
] as const;

export const UNPACK_BAY_STATES: readonly BayState[] = ['OK', 'QUARANTINED', 'INSPECTION'] as const;

export const UNPACK_LOT_STATUSES: readonly LotStatus[] = [
  'OK',
  'INSUFFICIENT_N',
  'WATCH',
  'QUARANTINED',
] as const;

export interface DecodedCell {
  index: number;
  slotPath: string;
  nodePath: string;
  rowCode: string;
  rackCode: string;
  nodeNum: number; // 1..8
  gpuNum: number; // 1..8
  slotState: SlotState;
  bayState: BayState;
  hasDrift: boolean;
  driftVerdict: DriftVerdict | null;
  faultAxis: FaultAxis | null;
  cardSuspect: boolean;
  inWave: boolean;
  skuIdx: number;
  sku: string;
  lotStatus: LotStatus;
  domainIdx: number;
  domainId: string;
  domainRateCentsHr: number;
  cooling: CoolingClass;
  homeCageId: string;
  serialSuffix: string;
}

export interface DecodedHallModel {
  hall: string;
  version: number;
  slotCount: number;
  rawBytes: Uint8Array;
  cells: DecodedCell[];
  slotIndexByPath: Map<string, number>;
  skus: string[];
  domains: string[];
  cages: HallCageDock[];
  legendCounts: HallViewResponse['legendCounts'];
}

export interface BandRect {
  rowCode: string;
  bandIndex: number;
  y: number;
  height: number;
  racks: Array<{
    rackCode: string;
    rackCol: number;
    x: number;
    y: number;
    width: number;
    height: number;
    cooling: CoolingClass;
  }>;
}

export interface DockAnchor {
  cageId: string;
  x: number;
  y: number;
  isOem?: boolean;
}

export interface RackWallLayout {
  worldWidth: number;
  worldHeight: number;
  bands: BandRect[];
  /** Parallel Float32Arrays for cache-friendly <= 4 ms 2,048-cell canvas draw */
  cellX: Float32Array;
  cellY: Float32Array;
  dockAnchors: Map<string, DockAnchor>;
}

export interface RackWallFilters {
  slotState: SlotState | 'ALL';
  bayOnly: boolean;
  axis: FaultAxis | 'ALL';
  sku: string | 'ALL';
  cooling: CoolingClass | 'ALL';
  lotStatus: LotStatus | 'ALL';
  domainId: string | 'ALL';
  driftVerdict: DriftVerdict | 'ALL';
  driftOverlay: boolean;
}

export const DEFAULT_FILTERS: RackWallFilters = {
  slotState: 'ALL',
  bayOnly: false,
  axis: 'ALL',
  sku: 'ALL',
  cooling: 'ALL',
  lotStatus: 'ALL',
  domainId: 'ALL',
  driftVerdict: 'ALL',
  driftOverlay: false,
};

function decodeBase64ToBytes(b64: string): Uint8Array {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * Decodes `getHallView` 4-byte packed cells (`05` §6.3) into a fast indexed model.
 */
export function decodeHallViewCells(view: HallViewResponse): DecodedHallModel {
  const rawBytes = decodeBase64ToBytes(view.cells);
  const count = Math.min(view.slotCount, Math.floor(rawBytes.length / 4));
  const cells = new Array<DecodedCell>(count);
  const slotIndexByPath = new Map<string, number>();

  // Build rack lookup from compact `view.racks` when present; otherwise use canonical Profile S 4×8×8×8 layout
  const rackMetaByIdx = new Array<{
    row: string;
    rack: string;
    cooling: CoolingClass;
    homeCageId: string;
    offsetInRack: number;
  }>(count);

  if (view.racks && view.racks.length > 0) {
    for (const r of view.racks) {
      for (let off = 0; off < r.count; off++) {
        const idx = r.startIdx + off;
        if (idx >= 0 && idx < count) {
          rackMetaByIdx[idx] = {
            row: r.row,
            rack: r.rack,
            cooling: r.cooling,
            homeCageId: r.homeCageId,
            offsetInRack: off,
          };
        }
      }
    }
  } else {
    const rows = ['C1', 'C2', 'C3', 'C4'] as const;
    const cages = ['SPC-A', 'SPC-B', 'SPC-C', 'SPC-D'] as const;
    for (let i = 0; i < count; i++) {
      const bandIdx = Math.floor(i / 512) % 4;
      const inBand = i % 512;
      const rackInBand = Math.floor(inBand / 64);
      const rackNum = bandIdx * 8 + rackInBand + 1;
      rackMetaByIdx[i] = {
        row: rows[bandIdx]!,
        rack: `R${pad2(rackNum)}`,
        cooling: bandIdx === 3 ? 'LIQUID_CDU' : 'AIR',
        homeCageId: view.hall === 'H1' ? cages[bandIdx]! : `${view.hall}-${cages[bandIdx]!}`,
        offsetInRack: inBand % 64,
      };
    }
  }

  const suffixes = view.serialSuffixes ?? '';
  const axesMap = view.faultAxes ?? {};
  const driftMap = view.driftVerdicts ?? {};
  const axisCodes = view.faultAxisCodes ?? '';
  const driftCodes = view.driftCodes ?? '';
  const domainRates = view.domainRatesCentsHr ?? [];

  for (let i = 0; i < count; i++) {
    const base = i * 4;
    const b0 = rawBytes[base] ?? 0;
    const b1 = rawBytes[base + 1] ?? 0;
    const b2 = rawBytes[base + 2] ?? 0;
    const b3 = rawBytes[base + 3] ?? 0;

    const slotState = UNPACK_SLOT_STATES[b0 & 0x07] ?? 'HEALTHY';
    const bayState = UNPACK_BAY_STATES[(b0 >> 3) & 0x03] ?? 'OK';
    const hasDrift = ((b0 >> 5) & 0x01) === 1;
    const cardSuspect = ((b0 >> 6) & 0x01) === 1;
    const inWave = ((b0 >> 7) & 0x01) === 1;
    const skuIdx = b1;
    const lotStatus = UNPACK_LOT_STATUSES[(b2 >> 6) & 0x03] ?? 'OK';
    const domainIdx = ((b2 & 0x3f) << 8) | b3;

    const rm = rackMetaByIdx[i]!;
    const nodeNum = Math.floor(rm.offsetInRack / 8) + 1;
    const gpuNum = (rm.offsetInRack % 8) + 1;
    const nodePath = `${view.hall}.${rm.row}.${rm.rack}.N${pad2(nodeNum)}`;
    const slotPath = `${nodePath}.G${pad2(gpuNum)}`;

    const rawSuffix = suffixes.length >= (i + 1) * 5 ? suffixes.slice(i * 5, i * 5 + 5) : '';
    const serialSuffix = rawSuffix && rawSuffix !== '-----' ? rawSuffix : '';

    let driftVerdict: DriftVerdict | null = driftMap[i] ?? null;
    if (!driftVerdict && driftCodes.length > i && driftCodes[i] !== '.') {
      const codeIdx = Number.parseInt(driftCodes[i]!, 10);
      if (Number.isInteger(codeIdx) && codeIdx >= 0 && codeIdx < DRIFT_VERDICTS.length) {
        driftVerdict = DRIFT_VERDICTS[codeIdx] ?? null;
      }
    }

    let faultAxis: FaultAxis | null = axesMap[i] ?? null;
    if (!faultAxis && axisCodes.length > i && axisCodes[i] !== '.') {
      const codeIdx = Number.parseInt(axisCodes[i]!, 10);
      if (Number.isInteger(codeIdx) && codeIdx >= 0 && codeIdx < FAULT_AXES.length) {
        faultAxis = FAULT_AXES[codeIdx] ?? null;
      }
    }

    const cell: DecodedCell = {
      index: i,
      slotPath,
      nodePath,
      rowCode: rm.row,
      rackCode: rm.rack,
      nodeNum,
      gpuNum,
      slotState,
      bayState,
      hasDrift,
      driftVerdict,
      faultAxis,
      cardSuspect,
      inWave,
      skuIdx,
      sku: view.skus[skuIdx] ?? 'UNKNOWN',
      lotStatus,
      domainIdx,
      domainId: view.domains[domainIdx] ?? '',
      domainRateCentsHr: domainRates[domainIdx] ?? 0,
      cooling: rm.cooling,
      homeCageId: rm.homeCageId,
      serialSuffix,
    };
    cells[i] = cell;
    slotIndexByPath.set(slotPath, i);
  }

  return {
    hall: view.hall,
    version: view.version,
    slotCount: count,
    rawBytes,
    cells,
    slotIndexByPath,
    skus: view.skus,
    domains: view.domains,
    cages: view.cages,
    legendCounts: view.legendCounts,
  };
}

/**
 * Computes exact SSOT §6.3 spatial coordinates for all 2,048 GPUs + right-edge Cage Docks.
 */
export function computeRackWallLayout(model: DecodedHallModel): RackWallLayout {
  const bandOrder: string[] = [];
  const bandRacks = new Map<string, string[]>();
  const rackCooling = new Map<string, CoolingClass>();

  for (const c of model.cells) {
    if (!bandRacks.has(c.rowCode)) {
      bandOrder.push(c.rowCode);
      bandRacks.set(c.rowCode, []);
    }
    const list = bandRacks.get(c.rowCode)!;
    if (!list.includes(c.rackCode)) {
      list.push(c.rackCode);
      rackCooling.set(`${c.rowCode}|${c.rackCode}`, c.cooling);
    }
  }

  const rackOrigin = new Map<string, { x: number; y: number }>();
  const bands: BandRect[] = [];
  let maxRacksInBand = 1;

  for (let bIdx = 0; bIdx < bandOrder.length; bIdx++) {
    const rowCode = bandOrder[bIdx]!;
    const racks = bandRacks.get(rowCode) ?? [];
    if (racks.length > maxRacksInBand) maxRacksInBand = racks.length;
    const bandY = STAGE_PAD_TOP + bIdx * (RACK_H + BAND_GAP_Y);
    const bandRackRects: BandRect['racks'] = [];

    for (let rCol = 0; rCol < racks.length; rCol++) {
      const rackCode = racks[rCol]!;
      const x = BAND_LABEL_GUTTER_X + rCol * (NODE_STRIP_W + RACK_GAP_X);
      rackOrigin.set(`${rowCode}|${rackCode}`, { x, y: bandY });
      bandRackRects.push({
        rackCode,
        rackCol: rCol,
        x,
        y: bandY,
        width: NODE_STRIP_W,
        height: RACK_H,
        cooling: rackCooling.get(`${rowCode}|${rackCode}`) ?? 'AIR',
      });
    }

    bands.push({
      rowCode,
      bandIndex: bIdx,
      y: bandY,
      height: RACK_H,
      racks: bandRackRects,
    });
  }

  const cellX = new Float32Array(model.slotCount);
  const cellY = new Float32Array(model.slotCount);
  const step = CELL_SIZE + CELL_GAP;

  for (let i = 0; i < model.slotCount; i++) {
    const c = model.cells[i]!;
    const origin = rackOrigin.get(`${c.rowCode}|${c.rackCode}`) ?? { x: BAND_LABEL_GUTTER_X, y: STAGE_PAD_TOP };
    cellX[i] = origin.x + (c.gpuNum - 1) * step;
    cellY[i] = origin.y + (c.nodeNum - 1) * step;
  }

  const racksRightEdge =
    BAND_LABEL_GUTTER_X + maxRacksInBand * NODE_STRIP_W + Math.max(0, maxRacksInBand - 1) * RACK_GAP_X;
  const worldWidth = racksRightEdge + 24 + DOCK_GUTTER_W;
  const worldHeight =
    STAGE_PAD_TOP +
    Math.max(1, bands.length) * RACK_H +
    Math.max(0, bands.length - 1) * BAND_GAP_Y +
    STAGE_PAD_BOTTOM;

  // Dock anchors on right edge: SPC-A..D aligned to bands 0..3, SPC-Z & OEM at lower right
  const dockX = racksRightEdge + 36;
  const dockAnchors = new Map<string, DockAnchor>();
  const rowSuffixMap: Record<string, number> = {
    'SPC-A': 0,
    'SPC-B': 1,
    'SPC-C': 2,
    'SPC-D': 3,
  };

  for (const cage of model.cages) {
    const suffix = cage.cageId.split('-').slice(-2).join('-');
    const bIdx = rowSuffixMap[suffix];
    if (bIdx !== undefined && bands[bIdx]) {
      dockAnchors.set(cage.cageId, {
        cageId: cage.cageId,
        x: dockX,
        y: bands[bIdx]!.y + RACK_H * 0.5,
      });
    } else {
      dockAnchors.set(cage.cageId, {
        cageId: cage.cageId,
        x: dockX,
        y: worldHeight - 46,
      });
    }
  }
  dockAnchors.set('OEM', {
    cageId: 'OEM',
    x: dockX,
    y: worldHeight - 16,
    isOem: true,
  });

  return {
    worldWidth,
    worldHeight,
    bands,
    cellX,
    cellY,
    dockAnchors,
  };
}

/** O(N) fast hit-test in world coordinates (2,048 float comparisons < 0.03 ms). */
export function hitTestRackWall(layout: RackWallLayout, wx: number, wy: number): number {
  const n = layout.cellX.length;
  for (let i = 0; i < n; i++) {
    const x = layout.cellX[i]!;
    const y = layout.cellY[i]!;
    if (wx >= x && wx <= x + CELL_SIZE && wy >= y && wy <= y + CELL_SIZE) {
      return i;
    }
  }
  return -1;
}

/** Select all cell indices whose centers fall inside a world-space lasso box. */
export function hitTestLassoRect(
  layout: RackWallLayout,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number[] {
  const minX = Math.min(x0, x1);
  const maxX = Math.max(x0, x1);
  const minY = Math.min(y0, y1);
  const maxY = Math.max(y0, y1);
  const hits: number[] = [];
  const half = CELL_SIZE * 0.5;
  for (let i = 0; i < layout.cellX.length; i++) {
    const cx = layout.cellX[i]! + half;
    const cy = layout.cellY[i]! + half;
    if (cx >= minX && cx <= maxX && cy >= minY && cy <= maxY) {
      hits.push(i);
    }
  }
  return hits;
}

/**
 * Computes the exact Lowest Common Topology Prefix covering ALL selected slot paths (`B4`).
 * Example:
 * - `['H1.C1.R01.N01.G01', 'H1.C1.R01.N01.G04']` -> `'H1.C1.R01.N01'`
 * - `['H1.C1.R01.N01.G01', 'H1.C1.R02.N03.G02']` -> `'H1.C1'`
 * - `['H1.C1.R01.N01.G01', 'H1.C2.R09.N01.G01']` -> `'H1'`
 */
export function computeCommonTopologyScope(slotPaths: readonly string[]): string | undefined {
  if (slotPaths.length === 0) return undefined;
  let shared = slotPaths[0]!.split('.');
  for (let i = 1; i < slotPaths.length; i++) {
    const parts = slotPaths[i]!.split('.');
    let k = 0;
    while (k < shared.length && k < parts.length && shared[k] === parts[k]) k++;
    shared = shared.slice(0, k);
    if (shared.length === 0) return undefined;
  }
  return shared.join('.');
}

export function isAnyFilterActive(f: RackWallFilters): boolean {
  return (
    f.slotState !== 'ALL' ||
    f.bayOnly ||
    f.axis !== 'ALL' ||
    f.sku !== 'ALL' ||
    f.cooling !== 'ALL' ||
    f.lotStatus !== 'ALL' ||
    f.domainId !== 'ALL' ||
    f.driftVerdict !== 'ALL'
  );
}

/** Returns `1` for matching cells and `0` for dimmed (20% opacity) cells. */
export function computeFilterMask(model: DecodedHallModel, f: RackWallFilters): Uint8Array {
  const mask = new Uint8Array(model.slotCount);
  if (!isAnyFilterActive(f)) {
    mask.fill(1);
    return mask;
  }
  for (let i = 0; i < model.slotCount; i++) {
    const c = model.cells[i]!;
    let ok = true;
    if (f.slotState !== 'ALL' && c.slotState !== f.slotState) ok = false;
    if (ok && f.bayOnly && c.bayState === 'OK') ok = false;
    if (ok && f.axis !== 'ALL' && c.faultAxis !== f.axis) ok = false;
    if (ok && f.sku !== 'ALL' && c.sku !== f.sku) ok = false;
    if (ok && f.cooling !== 'ALL' && c.cooling !== f.cooling) ok = false;
    if (ok && f.lotStatus !== 'ALL' && c.lotStatus !== f.lotStatus) ok = false;
    if (ok && f.domainId !== 'ALL' && c.domainId !== f.domainId) ok = false;
    if (ok && f.driftVerdict !== 'ALL' && c.driftVerdict !== f.driftVerdict) ok = false;
    mask[i] = ok ? 1 : 0;
  }
  return mask;
}

export interface PlanArrowGeom {
  id: string;
  slotPath: string;
  planKind: 'OPTIMAL' | 'GREEDY';
  assignKind: 'SPARE' | 'EXPEDITE_RMA';
  sourceCage: string;
  assignedSerial: string | null;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** True when Greedy and Optimal picked a different source cage/kind for this fault */
  differs: boolean;
  /** `greedyEdgeCents - optimalEdgeCents` (positive = Optimal saved money on this slot) */
  deltaSavingsCents: number;
  /** Stagger animation index (0, 1, 2... sorted by |Δ| descending; -1 for unchanged arrows!) */
  staggerIndex: number;
}

/**
 * Computes Greedy vs Optimal arrow geometries with delta-only stagger ordering (`UI-D6` Beat 2).
 * Unchanged arrows receive `differs: false, staggerIndex: -1` so ONLY differing assignments move!
 */
export function computePlanArrows(
  model: DecodedHallModel,
  layout: RackWallLayout,
  optimalAssignments: readonly PlannedAssignment[],
  greedyAssignments: readonly PlannedAssignment[],
): PlanArrowGeom[] {
  const greedyBySlot = new Map(greedyAssignments.map((a) => [a.slotPath, a]));
  const optBySlot = new Map(optimalAssignments.map((a) => [a.slotPath, a]));

  const arrows: PlanArrowGeom[] = [];
  const half = CELL_SIZE * 0.5;

  const pushArrow = (a: PlannedAssignment, planKind: 'OPTIMAL' | 'GREEDY') => {
    const idx = model.slotIndexByPath.get(a.slotPath);
    if (idx === undefined) return;
    const srcKey = a.kind === 'EXPEDITE_RMA' ? 'OEM' : (a.sourceCage ?? 'SPC-Z');
    const anchor = layout.dockAnchors.get(srcKey) ?? layout.dockAnchors.get('OEM') ?? {
      cageId: srcKey,
      x: layout.worldWidth - DOCK_GUTTER_W + 24,
      y: layout.worldHeight * 0.5,
    };
    const other = planKind === 'OPTIMAL' ? greedyBySlot.get(a.slotPath) : optBySlot.get(a.slotPath);
    const otherSrc = other ? (other.kind === 'EXPEDITE_RMA' ? 'OEM' : (other.sourceCage ?? 'SPC-Z')) : null;
    const differs = other ? otherSrc !== srcKey || other.kind !== a.kind : true;
    const optEdge = optBySlot.get(a.slotPath)?.edgeCostCents ?? a.edgeCostCents;
    const greedyEdge = greedyBySlot.get(a.slotPath)?.edgeCostCents ?? a.edgeCostCents;
    const deltaSavingsCents = greedyEdge - optEdge;

    arrows.push({
      id: `${planKind}:${a.slotPath}`,
      slotPath: a.slotPath,
      planKind,
      assignKind: a.kind,
      sourceCage: srcKey,
      assignedSerial: a.serial ?? null,
      x0: anchor.x,
      y0: anchor.y,
      x1: layout.cellX[idx]! + half,
      y1: layout.cellY[idx]! + half,
      differs,
      deltaSavingsCents,
      staggerIndex: -1,
    });
  };

  for (const a of greedyAssignments) pushArrow(a, 'GREEDY');
  for (const a of optimalAssignments) pushArrow(a, 'OPTIMAL');

  // Sort differing slots by |deltaSavingsCents| descending so biggest wins animate first (`40 ms` stagger)
  const diffSlots = [...new Set(arrows.filter((a) => a.differs).map((a) => a.slotPath))];
  diffSlots.sort((sA, sB) => {
    const dA = Math.abs((greedyBySlot.get(sA)?.edgeCostCents ?? 0) - (optBySlot.get(sA)?.edgeCostCents ?? 0));
    const dB = Math.abs((greedyBySlot.get(sB)?.edgeCostCents ?? 0) - (optBySlot.get(sB)?.edgeCostCents ?? 0));
    return dB - dA || sA.localeCompare(sB);
  });
  const slotStagger = new Map(diffSlots.map((sp, i) => [sp, i]));

  for (const arr of arrows) {
    if (arr.differs) {
      arr.staggerIndex = slotStagger.get(arr.slotPath) ?? 0;
    }
  }
  return arrows;
}

/**
 * Shared 3D Hall-Tilt projection (`UI-D5`) using `DOMMatrix` when available (with identical
 * pure matrix math fallback) to elevate Optimal/Greedy parabolic arcs off the tilted wall plane.
 */
export function buildArrowPath(
  arrow: PlanArrowGeom,
  viewportW: number,
  viewportH: number,
  transform: { scale: number; tx: number; ty: number },
  tilted: boolean,
): { d: string; midX: number; midY: number } {
  const sx0 = arrow.x0 * transform.scale + transform.tx;
  const sy0 = arrow.y0 * transform.scale + transform.ty;
  const sx1 = arrow.x1 * transform.scale + transform.tx;
  const sy1 = arrow.y1 * transform.scale + transform.ty;

  const dx = sx1 - sx0;
  const dy = sy1 - sy0;
  const dist = Math.hypot(dx, dy);

  if (!tilted) {
    const lift = Math.min(90, Math.max(22, dist * 0.16));
    const dir = arrow.planKind === 'OPTIMAL' ? -1 : 1;
    const cx1 = sx0 + dx * 0.35;
    const cy1 = sy0 + dy * 0.35 + dir * lift * 0.65;
    const cx2 = sx0 + dx * 0.72;
    const cy2 = sy0 + dy * 0.72 + dir * lift;
    const midX = 0.125 * sx0 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * sx1;
    const midY = 0.125 * sy0 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * sy1;
    return {
      d: `M${sx0.toFixed(1)} ${sy0.toFixed(1)} C${cx1.toFixed(1)} ${cy1.toFixed(1)}, ${cx2.toFixed(1)} ${cy2.toFixed(1)}, ${sx1.toFixed(1)} ${sy1.toFixed(1)}`,
      midX,
      midY,
    };
  }

  // Tilted 3D parabolic projection through shared DOMMatrix (`perspective(1280px) rotateX(44deg) scale(0.92)`)
  const ox = viewportW * 0.5;
  const oy = viewportH * 0.56;
  const project3D = (x: number, y: number, z: number): { px: number; py: number } => {
    const rx = (x - ox) * 0.92;
    const ry = (y - oy) * 0.92;
    if (typeof DOMMatrix !== 'undefined') {
      const m = new DOMMatrix().rotateAxisAngle(1, 0, 0, 44);
      const pt = m.transformPoint(new DOMPoint(rx, ry, z));
      const persp = 1280 / Math.max(200, 1280 - pt.z);
      return { px: ox + pt.x * persp, py: oy + pt.y * persp };
    }
    const rad = (44 * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const py3 = ry * c - z * s;
    const pz3 = ry * s + z * c;
    const persp = 1280 / Math.max(200, 1280 - pz3);
    return { px: ox + rx * persp, py: oy + py3 * persp };
  };

  const apexZ = Math.min(180, Math.max(55, dist * 0.28)) * (arrow.planKind === 'OPTIMAL' ? 1.15 : 0.72);
  const p0 = project3D(sx0, sy0, 0);
  const pMid = project3D((sx0 + sx1) * 0.5, (sy0 + sy1) * 0.5, apexZ);
  const p1 = project3D(sx1, sy1, 0);
  // Quadratic control point passing through pMid at t=0.5: Q = 2*pMid - 0.5*(p0 + p1)
  const qx = 2 * pMid.px - 0.5 * (p0.px + p1.px);
  const qy = 2 * pMid.py - 0.5 * (p0.py + p1.py);

  return {
    d: `M${p0.px.toFixed(1)} ${p0.py.toFixed(1)} Q${qx.toFixed(1)} ${qy.toFixed(1)}, ${p1.px.toFixed(1)} ${p1.py.toFixed(1)}`,
    midX: pMid.px,
    midY: pMid.py,
  };
}
