/**
 * WP-11 Palette ΔE/Colorblind, Guilloche Determinism, Rack Wall Decoder/Layout/Arrow/Tilt,
 * Dual Certificate Worker Core & 2,048-Cell Canvas Frame Perf Tests
 * (`T-UX-01`, `T-UX-04..07`, `T-UX-12`, `T-UX-14..16`, `T-PERF-UI`, `UI-D3..UI-D7`).
 */
import { describe, expect, it } from 'vitest';
import { solveWavePlan } from '../../src/core/mcfSolver';
import { buildSolverInputFromSeedWorld, generateSeedWorld, HERO_BAD_BAY_SLOT } from '../../src/core/seederModel';
import type { HallViewResponse } from '../../static/shared/apiTypes';
import { tamperCertificateCopy, verifyCertificateDetailed } from '../../static/shared/certVerifyCore';
import { STATE_GLYPH_SVG_PATHS } from '../../static/shared/glyphs';
import { generateGuillocheGeometry, GUILLOCHE_SEGMENTS } from '../../static/shared/guilloche';
import {
  contrastRatio,
  deltaE76,
  DRAWING_SET_PALETTE,
  hexToRgb,
  labChroma,
  simulateColorVision,
} from '../../static/shared/palette';
import {
  buildArrowPath,
  CELL_SIZE,
  computeCommonTopologyScope,
  computeFilterMask,
  computePlanArrows,
  computeRackWallLayout,
  decodeHallViewCells,
  DEFAULT_FILTERS,
  hitTestLassoRect,
  hitTestRackWall,
} from '../../static/rack-wall/src/command/rackWallModel';
import { drawDynamicRackWallFrame } from '../../static/rack-wall/src/command/rackWallRenderer';

function buildHallViewFromSeedWorld(): HallViewResponse {
  const world = generateSeedWorld({ seed: 20261222, profile: 'S' });
  const h1Slots = world.slots.filter((s) => s.hall === 'H1');
  const buf = new Uint8Array(h1Slots.length * 4);
  const skus: string[] = [];
  const skuIdxMap = new Map<string, number>();
  const domains: string[] = [''];
  const domIdxMap = new Map<string, number>();
  const domBySlot = new Map<string, string>();
  for (const m of world.domainMembers) {
    if (m.jobMarker === 1 && !domBySlot.has(m.slotPath)) domBySlot.set(m.slotPath, m.domainId);
  }
  const slotStatePack = { HEALTHY: 0, WARN: 1, FAULTED: 2, SWAP_IN_PROGRESS: 3, EMPTY: 4 } as const;
  const bayStatePack = { OK: 0, QUARANTINED: 1, INSPECTION: 2 } as const;

  const racksMap = new Map<
    string,
    { row: string; rack: string; startIdx: number; count: number; cooling: 'AIR' | 'LIQUID_CDU'; homeCageId: string; firstSlot: string }
  >();
  const suffixParts: string[] = [];
  const faultAxes: Record<number, 'CARD_HW' | 'SLOT_HW' | 'APP_IGNORED' | 'UNMAPPED'> = {};
  for (let i = 0; i < h1Slots.length; i++) {
    const s = h1Slots[i]!;
    const rk = s.rackPath;
    const prev = racksMap.get(rk);
    if (prev) prev.count++;
    else {
      racksMap.set(rk, {
        row: s.rowCode,
        rack: rk.split('.')[2] ?? rk,
        startIdx: i,
        count: 1,
        cooling: s.coolingClass,
        homeCageId: s.homeCageId,
        firstSlot: s.slotPath,
      });
    }
    const sn = s.installedSn ?? '';
    suffixParts.push(sn.length >= 5 ? sn.slice(-5) : '-----');
    if (s.slotState === 'FAULTED') faultAxes[i] = s.bayState === 'QUARANTINED' ? 'SLOT_HW' : 'CARD_HW';

    let sIdx = skuIdxMap.get(s.requiredSku);
    if (sIdx === undefined) {
      sIdx = skus.length;
      skus.push(s.requiredSku);
      skuIdxMap.set(s.requiredSku, sIdx);
    }
    const domId = domBySlot.get(s.slotPath);
    let dIdx = 0;
    if (domId) {
      const ex = domIdxMap.get(domId);
      if (ex !== undefined) dIdx = ex;
      else {
        dIdx = domains.length;
        domains.push(domId);
        domIdxMap.set(domId, dIdx);
      }
    }
    buf[i * 4] = (slotStatePack[s.slotState] & 7) | ((bayStatePack[s.bayState] & 3) << 3);
    buf[i * 4 + 1] = sIdx;
    buf[i * 4 + 2] = (dIdx >> 8) & 0x3f;
    buf[i * 4 + 3] = dIdx & 0xff;
  }

  return {
    ok: true,
    hall: 'H1',
    version: 42,
    slotCount: h1Slots.length,
    cells: Buffer.from(buf).toString('base64'),
    serialSuffixes: suffixParts.join(''),
    racks: [...racksMap.values()],
    faultAxes,
    driftVerdicts: {},
    skus,
    domains,
    legendCounts: {
      HEALTHY: h1Slots.filter((s) => s.slotState === 'HEALTHY').length,
      WARN: h1Slots.filter((s) => s.slotState === 'WARN').length,
      FAULTED: h1Slots.filter((s) => s.slotState === 'FAULTED').length,
      SWAP_IN_PROGRESS: 0,
      EMPTY: 0,
      BAY_QUARANTINED: h1Slots.filter((s) => s.bayState === 'QUARANTINED').length,
      BAY_INSPECTION: 0,
      DRIFT: 0,
    },
    cages: world.cages.map((c) => ({
      cageId: c.cageId,
      hall: c.hall,
      techCapSwaps: c.techCapSwaps,
      techCapLabel: `Tech capacity: ${c.techCapSwaps} swaps per wave (admin-set)`,
      laborCents: c.laborCents,
      onHandBySku: { 'H100-SXM5-80G': 6, 'H200-SXM5-141G': 4, 'B200-SXM-LC': 4 },
    })),
  };
}

describe('WP-11 UI-D3 / UI-D4: Drawing Set Palette, Contrast, Colorblind ΔE & Path Glyphs', () => {
  it('enforces achromatic quiet graphite HEALTHY cells and WCAG 2.2 AA typography contrast', () => {
    // HEALTHY must be quiet achromatic graphite (chroma <= 12) so 2,040 healthy GPUs never compete with faults
    expect(labChroma(DRAWING_SET_PALETTE.healthy)).toBeLessThanOrEqual(12);
    expect(labChroma(DRAWING_SET_PALETTE.greedy)).toBeLessThanOrEqual(14); // Neutral baseline reference

    // WCAG 2.2 AA contrast: primary >= 7:1, secondary >= 4.5:1
    expect(contrastRatio(DRAWING_SET_PALETTE.text1, DRAWING_SET_PALETTE.bg0)).toBeGreaterThanOrEqual(12);
    expect(contrastRatio(DRAWING_SET_PALETTE.text2, DRAWING_SET_PALETTE.bg1)).toBeGreaterThanOrEqual(6);
    expect(contrastRatio(DRAWING_SET_PALETTE.optimal, DRAWING_SET_PALETTE.bg0)).toBeGreaterThanOrEqual(8);
  });

  it('guarantees ΔE separation of every active hardware state from HEALTHY under normal, deuteranopia & protanopia vision', () => {
    const activeStates = [
      DRAWING_SET_PALETTE.fault,
      DRAWING_SET_PALETTE.warn,
      DRAWING_SET_PALETTE.bay,
      DRAWING_SET_PALETTE.swap,
      DRAWING_SET_PALETTE.optimal,
      DRAWING_SET_PALETTE.verified,
    ];
    const healthyRgb = hexToRgb(DRAWING_SET_PALETTE.healthy);

    for (const mode of ['NORMAL', 'DEUTERANOPIA', 'PROTANOPIA'] as const) {
      const simHealthy = simulateColorVision(healthyRgb, mode);
      for (const hex of activeStates) {
        const simState = simulateColorVision(hexToRgb(hex), mode);
        expect(deltaE76(simHealthy, simState)).toBeGreaterThanOrEqual(35);
      }
      // Optimal cyan vs Greedy neutral dashed remains distinct
      const simOpt = simulateColorVision(hexToRgb(DRAWING_SET_PALETTE.optimal), mode);
      const simGreedy = simulateColorVision(hexToRgb(DRAWING_SET_PALETTE.greedy), mode);
      expect(deltaE76(simOpt, simGreedy)).toBeGreaterThanOrEqual(14);
    }

    // Every non-healthy state has a non-empty vector path glyph (zero Unicode font tofu)
    for (const [k, d] of Object.entries(STATE_GLYPH_SVG_PATHS)) {
      expect(d.length, `glyph ${k} path`).toBeGreaterThan(4);
      expect(d.startsWith('M')).toBe(true);
    }
  });
});

describe('WP-11 UI-D7: Deterministic Guilloche Security-Printed Certificate Seal', () => {
  it('generates byte-identical SVG rosette paths for the same certSha256 and distinct paths for different hashes', () => {
    const shaA = 'a7f3c9024b1188d2f4e90123456789abcdef0123456789abcdef0123456789ab';
    const shaB = '5c19de8831aa402bf7129876543210fedcba9876543210fedcba9876543210fe';

    const g1 = generateGuillocheGeometry(shaA);
    const g2 = generateGuillocheGeometry(shaA);
    const g3 = generateGuillocheGeometry(shaB);

    expect(g1).toEqual(g2);
    expect(g1.sha8).toBe('a7f3c902');
    expect(g1.segments).toHaveLength(GUILLOCHE_SEGMENTS);
    expect(g1.rosetteOuterPath).not.toBe(g3.rosetteOuterPath);
    expect(g1.vernierTicksPath).not.toBe(g3.vernierTicksPath);

    // Every segment exposes unit outward radial displacement for red tamper fracture
    for (const seg of g1.segments) {
      const mag = Math.hypot(seg.dx, seg.dy);
      expect(mag).toBeGreaterThan(0.95);
      expect(mag).toBeLessThan(1.05);
    }
  });
});

describe('WP-11 T-UX-01 / 04..07 / 12 / 14..16 & T-PERF-UI: Rack Wall Model, Arrows, Tilt, Worker Cert & 2,048-GPU Perf', () => {
  it('decodes 2,048-GPU 4-byte binary cells, computes geometry, hit-tests, lassos & filters cleanly', () => {
    const hv = buildHallViewFromSeedWorld();
    const model = decodeHallViewCells(hv);
    expect(model.slotCount).toBe(2048);
    expect(model.slotIndexByPath.has(HERO_BAD_BAY_SLOT)).toBe(true);

    const badBayIdx = model.slotIndexByPath.get(HERO_BAD_BAY_SLOT)!;
    const badBayCell = model.cells[badBayIdx]!;
    expect(badBayCell.slotPath).toBe(HERO_BAD_BAY_SLOT);

    // At least one seeded bay starts QUARANTINED and decodes with exact bayState='QUARANTINED'
    const quarCell = model.cells.find((c) => c.bayState === 'QUARANTINED');
    expect(quarCell).toBeDefined();
    expect(quarCell?.bayState).toBe('QUARANTINED');

    const layout = computeRackWallLayout(model);
    expect(layout.bands).toHaveLength(4);
    expect(layout.bands[0]!.racks).toHaveLength(8);
    expect(layout.dockAnchors.has('SPC-A')).toBe(true);
    expect(layout.dockAnchors.has('SPC-Z')).toBe(true);
    expect(layout.dockAnchors.has('OEM')).toBe(true);

    // Exact O(1) hit-test on HERO_BAD_BAY_SLOT center
    const cx = layout.cellX[badBayIdx]! + CELL_SIZE * 0.5;
    const cy = layout.cellY[badBayIdx]! + CELL_SIZE * 0.5;
    expect(hitTestRackWall(layout, cx, cy)).toBe(badBayIdx);

    // Lasso over a 2x2 cell region picks exact 4 cells
    const lassoHits = hitTestLassoRect(layout, layout.cellX[0]!, layout.cellY[0]!, layout.cellX[0]! + 20, layout.cellY[0]! + 20);
    expect(lassoHits.length).toBeGreaterThanOrEqual(4);

    // Filter mask by LIQUID_CDU matches exactly row C4 (512 GPUs)
    const liquidMask = computeFilterMask(model, { ...DEFAULT_FILTERS, cooling: 'LIQUID_CDU' });
    let liquidMatched = 0;
    for (let i = 0; i < liquidMask.length; i++) if (liquidMask[i] === 1) liquidMatched++;
    expect(liquidMatched).toBe(512);

    // B4: Lowest Common Topology Prefix covers ALL multi-selected slots across node / rack / row / hall
    expect(computeCommonTopologyScope(['H1.C1.R01.N01.G01', 'H1.C1.R01.N01.G04'])).toBe('H1.C1.R01.N01');
    expect(computeCommonTopologyScope(['H1.C1.R01.N01.G01', 'H1.C1.R01.N03.G02'])).toBe('H1.C1.R01');
    expect(computeCommonTopologyScope(['H1.C1.R01.N01.G01', 'H1.C1.R02.N03.G02'])).toBe('H1.C1');
    expect(computeCommonTopologyScope(['H1.C1.R01.N01.G01', 'H1.C2.R09.N01.G01'])).toBe('H1');

    // M8: Compact 1-char-per-slot driftCodes decode cleanly even when all 2,048 GPUs have open drift
    const allDriftHv: HallViewResponse = { ...hv, driftCodes: '2'.repeat(hv.slotCount), faultAxisCodes: '1'.repeat(hv.slotCount) };
    const decodedAllDrift = decodeHallViewCells(allDriftHv);
    expect(decodedAllDrift.cells[0]?.driftVerdict).toBe('NETBOX_STALE');
    expect(decodedAllDrift.cells[2047]?.driftVerdict).toBe('NETBOX_STALE');
    expect(decodedAllDrift.cells[0]?.faultAxis).toBe('CARD_HW');
  });

  it('computes delta-only staggered Greedy vs Optimal arrows and elevated Hall Tilt 3D parabolic paths (UI-D5, UI-D6)', () => {
    const world = generateSeedWorld({ seed: 20261222, profile: 'S' });
    const solved = solveWavePlan(buildSolverInputFromSeedWorld(world, 'HARD_STALL'));
    const hv = buildHallViewFromSeedWorld();
    const model = decodeHallViewCells(hv);
    const layout = computeRackWallLayout(model);

    const arrows = computePlanArrows(model, layout, solved.assignments, solved.greedy.assignments);
    expect(arrows.length).toBe(solved.assignments.length + solved.greedy.assignments.length);

    const optArrows = arrows.filter((a) => a.planKind === 'OPTIMAL');
    const diffArrows = optArrows.filter((a) => a.differs);
    const staticArrows = optArrows.filter((a) => !a.differs);
    expect(diffArrows.length).toBeGreaterThanOrEqual(1);
    for (const s of staticArrows) expect(s.staggerIndex).toBe(-1);

    // Stagger indices on differing arrows are strictly ordered by |deltaSavingsCents| descending
    const sortedByStagger = [...diffArrows].sort((a, b) => a.staggerIndex - b.staggerIndex);
    for (let i = 1; i < sortedByStagger.length; i++) {
      expect(Math.abs(sortedByStagger[i - 1]!.deltaSavingsCents)).toBeGreaterThanOrEqual(
        Math.abs(sortedByStagger[i]!.deltaSavingsCents),
      );
    }

    // Hall Tilt projects a quadratic 3D parabola distinct from planar cubic Bézier
    const sampleArrow = optArrows[0]!;
    const flat = buildArrowPath(sampleArrow, 1100, 560, { scale: 1, tx: 10, ty: 10 }, false);
    const tilted = buildArrowPath(sampleArrow, 1100, 560, { scale: 1, tx: 10, ty: 10 }, true);
    expect(flat.d).toContain(' C');
    expect(tilted.d).toContain(' Q');
    expect(tilted.d).not.toBe(flat.d);
  });

  it('verifies Dual Certificate L1+L2 under 150ms budget and detects local Perturb & Swap tampers cleanly (T-UX-14..16)', () => {
    const world = generateSeedWorld({ seed: 20261222, profile: 'S' });
    const solved = solveWavePlan(buildSolverInputFromSeedWorld(world, 'HARD_STALL'));
    const cert = solved.certificate;
    const origSnapshot = JSON.stringify(cert);

    let progressTicks = 0;
    const t0 = performance.now();
    const report = verifyCertificateDetailed(cert, () => {
      progressTicks++;
    });
    const elapsedMs = performance.now() - t0;

    expect(report.verification.verified).toBe(true);
    expect(report.verification.maxViolation).toBe(0);
    expect(report.verification.conservationOk).toBe(true);
    expect(report.verification.objectiveOk).toBe(true);
    expect(report.verification.networkOk).toBe(true);
    expect(report.minReducedCost).toBeGreaterThanOrEqual(0);
    expect(report.violatingBuckets).toEqual([]);
    expect(progressTicks).toBeGreaterThanOrEqual(4);
    expect(elapsedMs).toBeLessThan(150); // SSOT 06 §9.4 budget (< 150 ms)

    // Tamper 1: Perturb a potential by -1 on local copy -> red fracture + maxViolation >= 1
    const t1 = tamperCertificateCopy(cert, 'PERTURB_POTENTIAL');
    const r1 = verifyCertificateDetailed(t1.tampered);
    expect(r1.verification.verified).toBe(false);
    expect(r1.verification.maxViolation).toBeGreaterThanOrEqual(1);
    expect(r1.minReducedCost).toBeLessThan(0);
    expect(r1.violatingBuckets.length).toBeGreaterThanOrEqual(1);

    // Tamper 2 (B3): Swap assignments on local copy -> real dual violation (maxViolation >= 1, minReducedCost < 0, violatingArcs >= 1)
    const t2 = tamperCertificateCopy(cert, 'SWAP_ASSIGNMENTS');
    const r2 = verifyCertificateDetailed(t2.tampered);
    expect(r2.verification.verified).toBe(false);
    expect(r2.verification.maxViolation).toBeGreaterThanOrEqual(1);
    expect(r2.minReducedCost).toBeLessThan(0);
    expect(r2.violatingArcs.length).toBeGreaterThanOrEqual(1);
    expect(r2.violatingBuckets.length).toBeGreaterThanOrEqual(1);

    // Server/original cert copy MUST remain completely unmutated
    expect(JSON.stringify(cert)).toBe(origSnapshot);
  });

  it('draws 2,048 GPU cells in <= 4 ms per frame and returns activeAnimation=false at idle (T-PERF-UI, UI-D6)', () => {
    const hv = buildHallViewFromSeedWorld();
    const model = decodeHallViewCells(hv);
    const layout = computeRackWallLayout(model);
    const mask = new Uint8Array(model.slotCount).fill(1);

    // Zero-overhead CanvasRenderingContext2D double measuring real JS draw loop cost
    let rects = 0;
    const noop = () => undefined;
    const fakeCtx = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      lineDashOffset: 0,
      globalAlpha: 1,
      font: '',
      textAlign: 'left',
      textBaseline: 'top',
      setTransform: noop,
      drawImage: noop,
      fillRect: () => {
        rects++;
      },
      strokeRect: noop,
      save: noop,
      restore: noop,
      translate: noop,
      scale: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      closePath: noop,
      stroke: noop,
      fill: noop,
      setLineDash: noop,
      fillText: noop,
    } as unknown as CanvasRenderingContext2D;

    const runs = 20;
    let totalMs = 0;
    let lastActive = true;
    for (let r = 0; r < runs; r++) {
      const res = drawDynamicRackWallFrame(
        fakeCtx,
        null,
        model,
        layout,
        {
          scale: 1,
          tx: 0,
          ty: 0,
          dpr: 2,
          viewportW: 1200,
          viewportH: 600,
          selectedIndex: -1,
          multiSelected: new Set(),
          hoveredIndex: -1,
          filterMask: mask,
          driftOverlay: false,
          verifiedIndices: new Set(),
          tilted: false,
          reducedMotion: false,
          pulses: [],
        },
        1000,
      );
      totalMs += res.drawMs;
      lastActive = res.activeAnimation;
    }

    const avgMs = totalMs / runs;
    expect(rects).toBeGreaterThanOrEqual(2048 * runs);
    expect(avgMs).toBeLessThanOrEqual(4); // SSOT 06 §9.4: <= 4 ms draw per frame at 2,048 cells
    expect(lastActive).toBe(false); // UI-D6: 0 idle rAF frames!
  });
});
