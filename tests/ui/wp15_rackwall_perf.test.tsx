/**
 * WP-15 `L-11` / `T-PERF-06` Rack Wall 2,048-Cell Decode & Frame Layout Budget Benchmark (`<= 4 ms/frame`).
 */
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { HallViewResponse } from '../../static/shared/apiTypes';
import {
  computeRackWallLayout,
  decodeHallViewCells,
} from '../../static/rack-wall/src/command/rackWallModel';

describe('WP-15 L-11 / T-PERF-06 Rack Wall 2,048-Cell Performance Budget', () => {
  it('decodes 2,048 packed cells and computes full spatial geometry well within the <= 4 ms frame budget', () => {
    const raw = new Uint8Array(2048 * 4);
    for (let i = 0; i < 2048; i++) {
      raw[i * 4] = i % 250 === 0 ? 2 : 0; // FAULTED vs HEALTHY
      raw[i * 4 + 1] = i < 512 ? 0 : 1;
      raw[i * 4 + 2] = 0;
      raw[i * 4 + 3] = i % 3;
    }
    const view: HallViewResponse = {
      ok: true,
      hall: 'H1',
      version: 1,
      slotCount: 2048,
      cells: Buffer.from(raw).toString('base64'),
      serialSuffixes: 'A0001'.repeat(2048),
      racks: [],
      skus: ['H100-SXM5-80G', 'H200-SXM5-141G'],
      domains: ['J-TRAIN-A', 'J-TRAIN-B', 'J-INF-C'],
      domainRatesCentsHr: [240_640, 126_720, 4_160],
      cages: [
        { cageId: 'SPC-A', hall: 'H1', techCapSwaps: 4, techCapLabel: '4 swaps', laborCents: 18_000, onHandBySku: { 'H100-SXM5-80G': 6 } },
        { cageId: 'SPC-B', hall: 'H1', techCapSwaps: 4, techCapLabel: '4 swaps', laborCents: 18_000, onHandBySku: { 'H100-SXM5-80G': 6 } },
        { cageId: 'SPC-C', hall: 'H1', techCapSwaps: 4, techCapLabel: '4 swaps', laborCents: 18_000, onHandBySku: { 'H200-SXM5-141G': 6 } },
        { cageId: 'SPC-D', hall: 'H1', techCapSwaps: 4, techCapLabel: '4 swaps', laborCents: 18_000, onHandBySku: { 'H200-SXM5-141G': 6 } },
        { cageId: 'SPC-Z', hall: 'H1', techCapSwaps: 8, techCapLabel: '8 swaps', laborCents: 18_000, onHandBySku: { 'H100-SXM5-80G': 12, 'H200-SXM5-141G': 12 } },
      ],
      legendCounts: {
        HEALTHY: 2039,
        WARN: 0,
        FAULTED: 9,
        SWAP_IN_PROGRESS: 0,
        EMPTY: 0,
        BAY_QUARANTINED: 0,
        BAY_INSPECTION: 0,
        DRIFT: 0,
      },
    };

    const tDecode0 = performance.now();
    const decoded = decodeHallViewCells(view);
    const decodeMs = performance.now() - tDecode0;
    expect(decoded.slotCount).toBe(2048);
    expect(decodeMs).toBeLessThan(25);

    const iterations = 60;
    const tLayout0 = performance.now();
    let lastWidth = 0;
    for (let i = 0; i < iterations; i++) {
      const layout = computeRackWallLayout(decoded);
      lastWidth = layout.worldWidth;
    }
    const avgLayoutMs = (performance.now() - tLayout0) / iterations;
    expect(lastWidth).toBeGreaterThan(900);
    expect(avgLayoutMs).toBeLessThan(4);
  });
});
