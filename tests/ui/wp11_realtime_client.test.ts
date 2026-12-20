/**
 * WP-11 `@forge/realtime` Fleet Hint Client Tests (`05` §6.11, `INV-14`, `T-RT-01..05`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HintV1 } from '../../src/contracts/hints';
import {
  FleetRealtimeClient,
  parseValidatedHint,
  type CoalescedHintBatch,
  type MeasuredHint,
  type RealtimeMode,
} from '../../static/shared/realtimeClient';

function makeHint(seq: number, overrides: Partial<HintV1> = {}): HintV1 {
  const id = `01JFQ7M9X2A00000000000${String(seq).padStart(4, '0')}`;
  return {
    v: 1,
    eventId: id,
    type: 'FAULT_RECORDED',
    refs: { slotPaths: [`H1.C1.R01.N01.G0${(seq % 8) + 1}`] },
    at: 1_766_800_000_000 + seq * 10,
    ...overrides,
  };
}

describe('WP-11 T-RT-01..05: @forge/realtime Hint Schema, Coalescing, Gap-Fill & Polling Fallback', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('T-RT-01 / B1: validates strict HintV1 schema with ZERO Function/new Function calls (strict Forge CSP)', () => {
    const OrigFunction = globalThis.Function;
    let functionCalls = 0;
    const ProxiedFunction = new Proxy(OrigFunction, {
      apply(target, thisArg, argArray) {
        functionCalls++;
        return Reflect.apply(target, thisArg, argArray);
      },
      construct(target, argArray, newTarget) {
        functionCalls++;
        return Reflect.construct(target, argArray, newTarget);
      },
    });
    (globalThis as unknown as { Function: FunctionConstructor }).Function = ProxiedFunction;
    try {
      const ok = parseValidatedHint(makeHint(1));
      expect(ok).not.toBeNull();
      expect(ok?.type).toBe('FAULT_RECORDED');

      // Rejects forbidden cost/free-text fields (`INV-14`)
      const withCost = { ...makeHint(2), costCents: 240640 };
      expect(parseValidatedHint(withCost)).toBeNull();

      const withFreeText = {
        ...makeHint(3),
        refs: { slotPaths: ['H1.C1.R01.N01.G01'], message: 'GPU on fire' },
      };
      expect(parseValidatedHint(withFreeText)).toBeNull();

      // Rejects > 4 KiB payload
      const oversized = JSON.stringify({ ...makeHint(4), pad: 'x'.repeat(4200) });
      expect(parseValidatedHint(oversized)).toBeNull();

      expect(functionCalls).toBe(0);
    } finally {
      (globalThis as unknown as { Function: FunctionConstructor }).Function = OrigFunction;
    }
  });

  it('T-RT-02 & T-RT-05: coalesces burst hints over 250ms, enforces <= 2 refetches/s, and tracks measured latency', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_766_800_000_500);
    let pushCb: ((payload: unknown, err?: Error) => void) | null = null;
    const batches: CoalescedHintBatch[] = [];
    const received: MeasuredHint[] = [];

    const client = new FleetRealtimeClient({
      nowMs: () => Date.now(),
      transport: {
        subscribe: async (_ch, cb) => {
          pushCb = cb;
          return { unsubscribe: async () => undefined };
        },
      },
      fetchEventsSince: async () => ({ ok: true, events: [] }),
      onHintReceived: (e) => received.push(e),
      onCoalescedBatch: (b) => batches.push(b),
    });

    await client.start();
    expect(client.getMode()).toBe('LIVE');
    expect(pushCb).not.toBeNull();

    // Burst 10 hints within 80ms -> MUST coalesce into 1 refetch batch after 250ms
    for (let i = 1; i <= 10; i++) {
      vi.advanceTimersByTime(8);
      pushCb!(makeHint(i, { at: Date.now() - 410 }));
    }
    expect(received).toHaveLength(10);
    expect(received[0]?.latencyMs).toBe(410);
    expect(batches).toHaveLength(0);

    vi.advanceTimersByTime(250);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.hints).toHaveLength(10);
    expect(batches[0]?.slotPaths.length).toBeGreaterThanOrEqual(8);

    // Immediate next burst 50ms later MUST wait until 500ms min refetch gap (<= 2 refetches/s)
    vi.advanceTimersByTime(50);
    pushCb!(makeHint(11, { type: 'SEED_DONE', refs: { hall: 'H1' }, at: Date.now() - 50 }));
    vi.advanceTimersByTime(260);
    expect(batches).toHaveLength(1); // still throttled (< 500ms since last flush!)

    vi.advanceTimersByTime(200);
    expect(batches).toHaveLength(2);
    expect(batches[1]?.refreshAllHall).toBe(true);

    await client.stop();
  });

  it('T-RT-03: gap-fills missed events via getEventsSince and deduplicates 5s overlap by eventId', async () => {
    vi.useFakeTimers();
    const now = 1_766_800_005_000;
    const h1 = makeHint(1, { at: now - 3000 });
    const h2 = makeHint(2, { at: now - 1000 });
    const received: MeasuredHint[] = [];
    const seenParams: Array<{ eventId?: string; sinceMs?: number }> = [];

    let call = 0;
    const client = new FleetRealtimeClient({
      nowMs: () => now,
      transport: {
        subscribe: async () => ({ unsubscribe: async () => undefined }),
      },
      fetchEventsSince: async (p) => {
        seenParams.push(p);
        call++;
        // Second call replays h1 & h2 inside 5s overlap window plus new h3
        if (call === 1) return { ok: true, events: [h1, h2] };
        return { ok: true, events: [h1, h2, makeHint(3, { at: now })] };
      },
      onHintReceived: (e) => received.push(e),
    });

    await client.start();
    expect(received).toHaveLength(2);
    expect(client.getLastEventId()).toBe(h2.eventId);

    const added = await client.gapFill();
    expect(added).toBe(1);
    expect(received).toHaveLength(3);
    expect(seenParams[1]).toEqual({ eventId: h2.eventId });

    await client.stop();
  });

  it('T-RT-04: falls back to POLLING (10s visible / 60s hidden) if subscribe fails or times out after 5s', async () => {
    vi.useFakeTimers();
    let visible = true;
    const modes: RealtimeMode[] = [];
    let pollCalls = 0;

    const client = new FleetRealtimeClient({
      isDocumentVisible: () => visible,
      transport: {
        // Never resolves -> triggers 5s watchdog fallback
        subscribe: () => new Promise(() => undefined),
      },
      fetchEventsSince: async () => {
        pollCalls++;
        return { ok: true, events: [] };
      },
      onStatusChange: (m) => modes.push(m),
    });

    void client.start();
    expect(client.getMode()).toBe('CONNECTING');

    // Advance 5,000 ms -> enters POLLING mode & performs initial poll
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.getMode()).toBe('POLLING');
    expect(modes).toContain('POLLING');
    expect(pollCalls).toBe(1);

    // Visible polling cadence = 10s
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pollCalls).toBe(2);

    // Hidden polling cadence = 60s
    visible = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pollCalls).toBe(3); // completes previously scheduled visible timer, then switches to 60s

    await vi.advanceTimersByTimeAsync(30_000);
    expect(pollCalls).toBe(3); // no poll yet at 30s while hidden!

    await vi.advanceTimersByTimeAsync(30_000);
    expect(pollCalls).toBe(4); // polls at 60s while hidden

    await client.stop();
  });
});
