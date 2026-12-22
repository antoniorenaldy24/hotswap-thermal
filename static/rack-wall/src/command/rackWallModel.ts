/**
 * Pure Rack Wall Binary Decoder, Geometry Engine, Filter Evaluator, Arrow Differ,
 * Viewport Clamper, Domain Hull Builder & Tilt Projector
 * (`05_UI_UX_REALTIME_DEMO.md` v2.2 §6.3, §6.4, `UI-D4`, `UI-D5`, `UI-D6`, `UI-V2-05`).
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
import { formatCents } from '../../../../src/core/explain';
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
export const DOCK_GUTTER_W = 112;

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

export function decodeHallViewCells(view: HallViewResponse): DecodedHallModel {
  const rawBytes = decodeBase64ToBytes(view.cells);
  const count = Math.min(view.slotCount, Math.floor(rawBytes.length / 4));
  const cells = new Array<DecodedCell>(count);
  const slotIndexByPath = new Map<string, number>();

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
  const worldWidth = racksRightEdge + 20;
  const worldHeight =
    STAGE_PAD_TOP +
    Math.max(1, bands.length) * RACK_H +
    Math.max(0, bands.length - 1) * BAND_GAP_Y +
    STAGE_PAD_BOTTOM;

  const dockX = racksRightEdge + 12;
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

/** Computes a single crisp hull bounding box per band for a hovered job domain (`UI-V2-05` §5.1). */
export function computeDomainHullBounds(
  model: DecodedHallModel,
  layout: RackWallLayout,
  domainId: string,
): { rects: Array<{ x: number; y: number; w: number; h: number }>; slotCount: number } {
  if (!domainId) return { rects: [], slotCount: 0 };
  const byBand = new Map<string, { minX: number; minY: number; maxX: number; maxY: number }>();
  let slotCount = 0;
  for (let i = 0; i < model.slotCount; i++) {
    const c = model.cells[i]!;
    if (c.domainId !== domainId) continue;
    slotCount++;
    const x = layout.cellX[i]!;
    const y = layout.cellY[i]!;
    const cur = byBand.get(c.rowCode);
    if (!cur) {
      byBand.set(c.rowCode, { minX: x, minY: y, maxX: x + CELL_SIZE, maxY: y + CELL_SIZE });
    } else {
      if (x < cur.minX) cur.minX = x;
      if (y < cur.minY) cur.minY = y;
      if (x + CELL_SIZE > cur.maxX) cur.maxX = x + CELL_SIZE;
      if (y + CELL_SIZE > cur.maxY) cur.maxY = y + CELL_SIZE;
    }
  }
  const rects = [...byBand.values()].map((b) => ({
    x: b.minX - 4,
    y: b.minY - 4,
    w: b.maxX - b.minX + 8,
    h: b.maxY - b.minY + 8,
  }));
  return { rects, slotCount };
}

/** Computes a transform that focuses the full row band of a selected slot when stage < 560 px wide (`UI-V2-03/05`). */
export function computeBandZoomTransform(
  layout: RackWallLayout,
  rowCode: string,
  viewportW: number,
  viewportH: number,
): { scale: number; tx: number; ty: number } {
  const band = layout.bands.find((b) => b.rowCode === rowCode) ?? layout.bands[0];
  if (!band || band.racks.length === 0) {
    return computeFitWallTransform(layout, viewportW, viewportH);
  }
  const bandW = layout.worldWidth;
  const bandH = band.height + 44;
  const scale = Math.max(0.55, Math.min(2.2, (viewportW - 16) / bandW, (viewportH - 24) / bandH));
  const tx = Math.max(8, (viewportW - bandW * scale) * 0.5);
  const ty = Math.max(12, (viewportH - band.height * scale) * 0.5 - band.y * scale);
  return { scale, tx, ty };
}

/** Computes clean 1× fit-to-viewport transform (`Fit` button, drawer close, and post-Solve reset — `P0-4`). */
export function computeFitWallTransform(
  layout: RackWallLayout,
  viewportW: number,
  viewportH: number,
): { scale: number; tx: number; ty: number } {
  const availW = Math.max(200, viewportW - 16);
  const availH = Math.max(160, viewportH - 16);
  const scale = Math.max(0.38, Math.min(1.6, availW / layout.worldWidth, availH / layout.worldHeight));
  const tx = Math.max(8, (viewportW - layout.worldWidth * scale) * 0.5);
  const ty = Math.max(8, (viewportH - layout.worldHeight * scale) * 0.5);
  return { scale, tx, ty };
}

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
  differs: boolean;
  deltaSavingsCents: number;
  /** Guaranteed non-empty delta text for every differing assignment (`UI-V2-05` P0-4) */
  deltaLabel: string;
  /** True on the single largest |Δ| differing assignment (rendered larger per §5.3) */
  isLargestDelta: boolean;
  staggerIndex: number;
}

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
      x: layout.worldWidth - 12,
      y: layout.worldHeight * 0.5,
    };
    const other = planKind === 'OPTIMAL' ? greedyBySlot.get(a.slotPath) : optBySlot.get(a.slotPath);
    const otherSrc = other ? (other.kind === 'EXPEDITE_RMA' ? 'OEM' : (other.sourceCage ?? 'SPC-Z')) : null;
    const differs = other ? otherSrc !== srcKey || other.kind !== a.kind : true;
    const optEdge = optBySlot.get(a.slotPath)?.edgeCostCents ?? a.edgeCostCents;
    const greedyEdge = greedyBySlot.get(a.slotPath)?.edgeCostCents ?? a.edgeCostCents;
    const deltaSavingsCents = greedyEdge - optEdge;
    const deltaLabel = differs
      ? deltaSavingsCents === 0
        ? `${srcKey} vs ${otherSrc ?? 'greedy'}`
        : `${deltaSavingsCents > 0 ? '−' : '+'}${formatCents(Math.abs(deltaSavingsCents))}`
      : '';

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
      deltaLabel,
      isLargestDelta: false,
      staggerIndex: -1,
    });
  };

  for (const a of greedyAssignments) pushArrow(a, 'GREEDY');
  for (const a of optimalAssignments) pushArrow(a, 'OPTIMAL');

  const diffSlots = [...new Set(arrows.filter((a) => a.differs).map((a) => a.slotPath))];
  diffSlots.sort((sA, sB) => {
    const dA = Math.abs((greedyBySlot.get(sA)?.edgeCostCents ?? 0) - (optBySlot.get(sA)?.edgeCostCents ?? 0));
    const dB = Math.abs((greedyBySlot.get(sB)?.edgeCostCents ?? 0) - (optBySlot.get(sB)?.edgeCostCents ?? 0));
    return dB - dA || sA.localeCompare(sB);
  });
  const slotStagger = new Map(diffSlots.map((sp, i) => [sp, i]));
  const largestSlot = diffSlots[0] ?? null;

  for (const arr of arrows) {
    if (arr.differs) {
      arr.staggerIndex = slotStagger.get(arr.slotPath) ?? 0;
      arr.isLargestDelta = arr.planKind === 'OPTIMAL' && arr.slotPath === largestSlot;
    }
  }
  return arrows;
}

function clampCoord(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export interface BuiltArrowPath {
  d: string;
  midX: number;
  midY: number;
  bbox: { minX: number; minY: number; maxX: number; maxY: number };
}

/**
 * Shared Planar / 3D Hall-Tilt arrow path builder (`UI-D5`, `UI-V2-05` P0-4).
 * Clamps ALL endpoints and control points strictly inside `[pad, viewportW - pad] × [pad, viewportH - pad]`
 * so arcs NEVER escape the viewport into the command bar or legend!
 */
export function buildArrowPath(
  arrow: PlanArrowGeom,
  viewportW: number,
  viewportH: number,
  transform: { scale: number; tx: number; ty: number },
  tilted: boolean,
): BuiltArrowPath {
  const pad = 10;
  const maxW = Math.max(pad * 2 + 1, viewportW - pad);
  const maxH = Math.max(pad * 2 + 1, viewportH - pad);

  const sx0 = clampCoord(arrow.x0 * transform.scale + transform.tx, pad, maxW);
  const sy0 = clampCoord(arrow.y0 * transform.scale + transform.ty, pad, maxH);
  const sx1 = clampCoord(arrow.x1 * transform.scale + transform.tx, pad, maxW);
  const sy1 = clampCoord(arrow.y1 * transform.scale + transform.ty, pad, maxH);

  const dx = sx1 - sx0;
  const dy = sy1 - sy0;
  const dist = Math.hypot(dx, dy);

  if (!tilted) {
    const lift = Math.min(72, Math.max(18, dist * 0.14));
    const dir = arrow.planKind === 'OPTIMAL' ? -1 : 1;
    const cx1 = clampCoord(sx0 + dx * 0.35, pad, maxW);
    const cy1 = clampCoord(sy0 + dy * 0.35 + dir * lift * 0.65, pad, maxH);
    const cx2 = clampCoord(sx0 + dx * 0.72, pad, maxW);
    const cy2 = clampCoord(sy0 + dy * 0.72 + dir * lift, pad, maxH);
    const midX = clampCoord(0.125 * sx0 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * sx1, pad + 34, Math.max(pad + 34, maxW - 34));
    const midY = clampCoord(0.125 * sy0 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * sy1, pad + 14, Math.max(pad + 14, maxH - 14));
    return {
      d: `M${sx0.toFixed(1)} ${sy0.toFixed(1)} C${cx1.toFixed(1)} ${cy1.toFixed(1)}, ${cx2.toFixed(1)} ${cy2.toFixed(1)}, ${sx1.toFixed(1)} ${sy1.toFixed(1)}`,
      midX,
      midY,
      bbox: {
        minX: Math.min(sx0, cx1, cx2, sx1),
        minY: Math.min(sy0, cy1, cy2, sy1),
        maxX: Math.max(sx0, cx1, cx2, sx1),
        maxY: Math.max(sy0, cy1, cy2, sy1),
      },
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

  const apexZ = Math.min(140, Math.max(45, dist * 0.24)) * (arrow.planKind === 'OPTIMAL' ? 1.12 : 0.72);
  const rawP0 = project3D(sx0, sy0, 0);
  const rawMid = project3D((sx0 + sx1) * 0.5, (sy0 + sy1) * 0.5, apexZ);
  const rawP1 = project3D(sx1, sy1, 0);

  const p0x = clampCoord(rawP0.px, pad, maxW);
  const p0y = clampCoord(rawP0.py, pad, maxH);
  const p1x = clampCoord(rawP1.px, pad, maxW);
  const p1y = clampCoord(rawP1.py, pad, maxH);
  const qx = clampCoord(2 * rawMid.px - 0.5 * (rawP0.px + rawP1.px), pad, maxW);
  const qy = clampCoord(2 * rawMid.py - 0.5 * (rawP0.py + rawP1.py), pad, maxH);
  const midX = clampCoord(0.25 * p0x + 0.5 * qx + 0.25 * p1x, pad + 34, Math.max(pad + 34, maxW - 34));
  const midY = clampCoord(0.25 * p0y + 0.5 * qy + 0.25 * p1y, pad + 14, Math.max(pad + 14, maxH - 14));

  return {
    d: `M${p0x.toFixed(1)} ${p0y.toFixed(1)} Q${qx.toFixed(1)} ${qy.toFixed(1)}, ${p1x.toFixed(1)} ${p1y.toFixed(1)}`,
    midX,
    midY,
    bbox: {
      minX: Math.min(p0x, qx, p1x),
      minY: Math.min(p0y, qy, p1y),
      maxX: Math.max(p0x, qx, p1x),
      maxY: Math.max(p0y, qy, p1y),
    },
  };
}
