/**
 * `@forge/realtime` Fleet Hint Client with Coalescing, Rate Limiting, Gap-Fill & Polling Fallback
 * (`05_UI_UX_REALTIME_DEMO.md` §6.11, `INV-14`, `T-RT-01..05`).
 *
 * Contract:
 * - Subscribes to `hotswap.v1.fleet` and validates every hint with jitless `HintV1Schema` (<= 4 KiB, IDs only).
 * - Coalesces incoming hints for 250 ms before emitting a refetch batch; hard-caps refetches at <= 2/sec (500 ms gap).
 * - Calls `getEventsSince(lastEventId)` on subscribe, reconnect, and tab focus (5 s server overlap, deduplicated by `eventId`).
 * - Falls back to polling `getEventsSince` (10 s visible / 60 s hidden) if subscribe fails or does not confirm within 5 s,
 *   reporting status `'POLLING'` (`"Realtime: polling"` capability chip).
 */
import './zodJitless';
import { HintV1Schema, REALTIME_CHANNEL_FLEET, type HintV1 } from '../../src/contracts/hints';
import type { EventsSinceResponse } from './apiTypes';
import { invokeResolver } from './bridge';

export type RealtimeMode = 'CONNECTING' | 'LIVE' | 'POLLING';

export interface MeasuredHint {
  hint: HintV1;
  /** Measured end-to-end delivery latency in ms (`receivedAt - hint.at`), or null if backfilled via poll */
  latencyMs: number | null;
  source: 'REALTIME' | 'GAP_FILL' | 'POLL';
}

export interface CoalescedHintBatch {
  hints: MeasuredHint[];
  slotPaths: string[];
  waveIds: string[];
  jobIds: string[];
  refreshAllHall: boolean;
}

export interface RealtimeTransportPort {
  subscribe: (
    channel: string,
    cb: (payload: unknown, err?: Error) => void,
  ) => Promise<{ unsubscribe: () => Promise<void> }>;
}

export interface FleetRealtimeClientOptions {
  transport?: RealtimeTransportPort;
  fetchEventsSince?: (params: { eventId?: string; sinceMs?: number }) => Promise<EventsSinceResponse>;
  nowMs?: () => number;
  isDocumentVisible?: () => boolean;
  onStatusChange?: (mode: RealtimeMode) => void;
  onHintReceived?: (entry: MeasuredHint) => void;
  onCoalescedBatch?: (batch: CoalescedHintBatch) => void;
  coalesceMs?: number;
  minRefetchGapMs?: number;
  subscribeTimeoutMs?: number;
  pollVisibleMs?: number;
  pollHiddenMs?: number;
}

const DEFAULT_COALESCE_MS = 250;
const DEFAULT_MIN_REFETCH_GAP_MS = 500; // <= 2 refetches/s
const DEFAULT_SUBSCRIBE_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_VISIBLE_MS = 10_000;
const DEFAULT_POLL_HIDDEN_MS = 60_000;
const MAX_HINT_BYTES = 4096;
const MAX_SEEN_IDS = 1000;

export function parseValidatedHint(raw: unknown): HintV1 | null {
  try {
    const str = typeof raw === 'string' ? raw : JSON.stringify(raw);
    if (!str || str.length > MAX_HINT_BYTES) return null;
    const obj: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const parsed = HintV1Schema.safeParse(obj);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export class FleetRealtimeClient {
  private readonly transport: RealtimeTransportPort;
  private readonly fetchEventsSince: (params: { eventId?: string; sinceMs?: number }) => Promise<EventsSinceResponse>;
  private readonly nowMs: () => number;
  private readonly isDocumentVisible: () => boolean;
  private readonly coalesceMs: number;
  private readonly minRefetchGapMs: number;
  private readonly subscribeTimeoutMs: number;
  private readonly pollVisibleMs: number;
  private readonly pollHiddenMs: number;

  private mode: RealtimeMode = 'CONNECTING';
  private lastEventId: string | undefined;
  private lastEventAtMs = 0;
  private seenIds: string[] = [];
  private seenSet = new Set<string>();

  private pendingBatch: MeasuredHint[] = [];
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAtMs = -1_000_000;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private subTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeFn: (() => Promise<void>) | null = null;
  private disposed = false;
  private visibilityListener: (() => void) | null = null;

  constructor(private readonly opts: FleetRealtimeClientOptions = {}) {
    this.transport = opts.transport ?? {
      subscribe: async (ch, cb) => {
        const { realtime } = await import('@forge/bridge');
        return realtime.subscribe(ch, cb);
      },
    };
    this.fetchEventsSince =
      opts.fetchEventsSince ?? ((params) => invokeResolver<EventsSinceResponse>('getEventsSince', params));
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.isDocumentVisible =
      opts.isDocumentVisible ??
      (() => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'));
    this.coalesceMs = opts.coalesceMs ?? DEFAULT_COALESCE_MS;
    this.minRefetchGapMs = opts.minRefetchGapMs ?? DEFAULT_MIN_REFETCH_GAP_MS;
    this.subscribeTimeoutMs = opts.subscribeTimeoutMs ?? DEFAULT_SUBSCRIBE_TIMEOUT_MS;
    this.pollVisibleMs = opts.pollVisibleMs ?? DEFAULT_POLL_VISIBLE_MS;
    this.pollHiddenMs = opts.pollHiddenMs ?? DEFAULT_POLL_HIDDEN_MS;
  }

  getMode(): RealtimeMode {
    return this.mode;
  }

  getLastEventId(): string | undefined {
    return this.lastEventId;
  }

  private setMode(next: RealtimeMode): void {
    if (this.mode === next) return;
    this.mode = next;
    this.opts.onStatusChange?.(next);
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    this.setMode('CONNECTING');

    // Attach visibility listener for gap-fill on focus + poll interval adjustment
    if (typeof document !== 'undefined' && !this.visibilityListener) {
      this.visibilityListener = () => {
        if (this.disposed) return;
        if (this.isDocumentVisible()) {
          void this.gapFill();
        }
        if (this.mode === 'POLLING') {
          this.scheduleNextPoll();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }

    // 5-second subscription confirmation watchdog (`05` §6.11)
    let settled = false;
    this.subTimeoutTimer = setTimeout(() => {
      if (!settled && !this.disposed) {
        settled = true;
        this.enterPollingFallback();
      }
    }, this.subscribeTimeoutMs);

    try {
      const sub = await this.transport.subscribe(REALTIME_CHANNEL_FLEET, (payload, err) => {
        if (this.disposed) return;
        if (err) {
          this.enterPollingFallback();
          return;
        }
        const hint = parseValidatedHint(payload);
        if (!hint) return;
        const latencyMs = Math.max(0, this.nowMs() - hint.at);
        this.ingestHint({ hint, latencyMs, source: 'REALTIME' });
      });

      if (this.disposed) {
        await sub.unsubscribe().catch(() => undefined);
        return;
      }

      this.unsubscribeFn = sub.unsubscribe;
      if (!settled) {
        settled = true;
        if (this.subTimeoutTimer) {
          clearTimeout(this.subTimeoutTimer);
          this.subTimeoutTimer = null;
        }
        this.setMode('LIVE');
      }
      await this.gapFill();
    } catch {
      if (!settled) {
        settled = true;
        if (this.subTimeoutTimer) {
          clearTimeout(this.subTimeoutTimer);
          this.subTimeoutTimer = null;
        }
      }
      this.enterPollingFallback();
    }
  }

  private enterPollingFallback(): void {
    if (this.disposed) return;
    this.setMode('POLLING');
    void this.pollOnce();
  }

  private scheduleNextPoll(): void {
    if (this.disposed || this.mode !== 'POLLING') return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    const delay = this.isDocumentVisible() ? this.pollVisibleMs : this.pollHiddenMs;
    this.pollTimer = setTimeout(() => {
      void this.pollOnce();
    }, delay);
  }

  private async pollOnce(): Promise<void> {
    if (this.disposed) return;
    await this.gapFill('POLL');
    this.scheduleNextPoll();
  }

  /** Gap-fill missed hints since `lastEventId` (server applies 5s overlap; deduplicated here by `eventId`). */
  async gapFill(source: 'GAP_FILL' | 'POLL' = 'GAP_FILL'): Promise<number> {
    if (this.disposed) return 0;
    try {
      const params = this.lastEventId
        ? { eventId: this.lastEventId }
        : { sinceMs: Math.max(0, this.nowMs() - 60_000) };
      const res = await this.fetchEventsSince(params);
      if (!res?.ok || !Array.isArray(res.events)) return 0;
      let added = 0;
      for (const rawEv of res.events) {
        const valid = parseValidatedHint(rawEv);
        if (!valid) continue;
        if (this.ingestHint({ hint: valid, latencyMs: null, source })) {
          added++;
        }
      }
      return added;
    } catch {
      return 0;
    }
  }

  /**
   * Ingest a single validated hint, deduplicating by `eventId` and enqueueing into the
   * 250 ms coalescing + <= 2 refetches/s window.
   */
  ingestHint(entry: MeasuredHint): boolean {
    if (this.disposed) return false;
    const { eventId, at } = entry.hint;
    if (this.seenSet.has(eventId)) return false;

    this.seenSet.add(eventId);
    this.seenIds.push(eventId);
    if (this.seenIds.length > MAX_SEEN_IDS) {
      const evicted = this.seenIds.shift();
      if (evicted) this.seenSet.delete(evicted);
    }

    if (at >= this.lastEventAtMs) {
      this.lastEventAtMs = at;
      this.lastEventId = eventId;
    }

    this.opts.onHintReceived?.(entry);
    this.pendingBatch.push(entry);
    this.scheduleFlush();
    return true;
  }

  private scheduleFlush(): void {
    if (this.coalesceTimer !== null) return;
    const elapsedSinceLastFlush = this.nowMs() - this.lastFlushAtMs;
    const rateDelay = Math.max(0, this.minRefetchGapMs - elapsedSinceLastFlush);
    const delay = Math.max(this.coalesceMs, rateDelay);
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = null;
      this.flushBatch();
    }, delay);
  }

  private flushBatch(): void {
    if (this.disposed || this.pendingBatch.length === 0) return;
    const hints = this.pendingBatch.splice(0, this.pendingBatch.length);
    this.lastFlushAtMs = this.nowMs();

    const slotSet = new Set<string>();
    const waveSet = new Set<string>();
    const jobSet = new Set<string>();
    let refreshAllHall = false;

    for (const item of hints) {
      const refs = item.hint.refs;
      if (refs.hall || item.hint.type === 'SEED_DONE' || item.hint.type === 'CLEANUP_DONE') {
        refreshAllHall = true;
      }
      if (refs.slotPaths) {
        for (const sp of refs.slotPaths) slotSet.add(sp);
      }
      if (refs.waveId) waveSet.add(refs.waveId);
      if (refs.jobId) jobSet.add(refs.jobId);
    }

    this.opts.onCoalescedBatch?.({
      hints,
      slotPaths: [...slotSet],
      waveIds: [...waveSet],
      jobIds: [...jobSet],
      refreshAllHall,
    });
  }

  async stop(): Promise<void> {
    this.disposed = true;
    if (this.coalesceTimer) clearTimeout(this.coalesceTimer);
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.subTimeoutTimer) clearTimeout(this.subTimeoutTimer);
    this.coalesceTimer = null;
    this.pollTimer = null;
    this.subTimeoutTimer = null;
    if (this.visibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
    if (this.unsubscribeFn) {
      await this.unsubscribeFn().catch(() => undefined);
      this.unsubscribeFn = null;
    }
  }
}
