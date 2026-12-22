/**
 * `@forge/realtime` Hint Publisher Adapter with Strict Schema, Rate Cap & Batch Coalescing
 * (`05_UI_UX_REALTIME_DEMO.md` §6.11, INV-14, T-RT-01..05, X8 Agent ATC `hotswap.v1.agents`).
 */
import { publish } from '@forge/realtime';
import {
  AgentAtcHintV1Schema,
  HintV1Schema,
  REALTIME_CHANNEL_AGENTS,
  REALTIME_CHANNEL_FLEET,
  type AgentAtcHintV1,
  type HintV1,
} from '../contracts/hints';
import { HotswapError } from '../contracts/errors';

export const MAX_HINT_BYTES = 4096; // <= 4 KiB (`05` §6.11)
export const MAX_PUBLISHES_PER_SEC_INTERACTIVE = 5; // soft cap per invocation (`05` §6.11, `I-MCP-3`)
export const BATCH_PUBLISH_MIN_INTERVAL_MS = 1000; // <= 1/sec per batch job (`05` §6.11)
export const MAX_HINT_SLOT_PATHS = 64;

export interface RealtimeTransport {
  publish(channel: string, payload: HintV1): Promise<{ ok: boolean; error?: string }>;
  publishAgent?(channel: string, payload: AgentAtcHintV1): Promise<{ ok: boolean; error?: string }>;
}

export function createForgeRealtimeTransport(): RealtimeTransport {
  return {
    async publish(channel, payload) {
      const res = await publish(channel, payload);
      if (res.errors) {
        return { ok: false, error: JSON.stringify(res.errors) };
      }
      return { ok: true };
    },
    async publishAgent(channel, payload) {
      const res = await publish(channel, payload);
      if (res.errors) {
        return { ok: false, error: JSON.stringify(res.errors) };
      }
      return { ok: true };
    },
  };
}

export interface RealtimePublisherPort {
  publishHint(hint: HintV1, opts?: { batchKey?: string }): Promise<{ published: boolean; degraded: boolean; throttled: boolean }>;
  publishAgentHint?(hint: AgentAtcHintV1): Promise<{ published: boolean; degraded: boolean; throttled: boolean }>;
}

/**
 * Validates every hint strictly against `HintV1Schema` / `AgentAtcHintV1Schema`
 * (zero costs, zero plaintext accountIds, zero raw inputs, <= 4 KiB), enforces the shared
 * 5/s interactive rate cap (`I-MCP-3`), and degrades gracefully on transport error (INV-14).
 */
export class RealtimePublisher implements RealtimePublisherPort {
  private readonly interactiveTimestamps: number[] = [];
  private readonly batchLastPublishedMs = new Map<string, number>();

  constructor(
    private readonly transport: RealtimeTransport,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  private tryConsumeInteractiveSlot(): boolean {
    const now = this.nowMs();
    while (this.interactiveTimestamps.length > 0 && now - this.interactiveTimestamps[0]! >= 1000) {
      this.interactiveTimestamps.shift();
    }
    if (this.interactiveTimestamps.length >= MAX_PUBLISHES_PER_SEC_INTERACTIVE) {
      return false;
    }
    this.interactiveTimestamps.push(now);
    return true;
  }

  async publishHint(
    hint: HintV1,
    opts?: { batchKey?: string },
  ): Promise<{ published: boolean; degraded: boolean; throttled: boolean }> {
    // Collapse > 64 slotPaths into hall-level refresh hint (`05` §6.11)
    let normalized = hint;
    if (hint.refs.slotPaths && hint.refs.slotPaths.length > MAX_HINT_SLOT_PATHS) {
      const firstHall = hint.refs.hall ?? hint.refs.slotPaths[0]?.split('.')[0] ?? 'H1';
      const restRefs = { ...hint.refs };
      delete restRefs.slotPaths;
      normalized = {
        ...hint,
        refs: { ...restRefs, hall: firstHall },
      };
    }

    const parsed = HintV1Schema.safeParse(normalized);
    if (!parsed.success) {
      throw new HotswapError('E_VALIDATION', 'HintV1 payload violates INV-14 schema', {
        issues: parsed.error.issues,
      });
    }

    const bytes = Buffer.byteLength(JSON.stringify(parsed.data), 'utf8');
    if (bytes > MAX_HINT_BYTES) {
      throw new HotswapError('E_INPUT_TOO_LARGE', `HintV1 exceeds ${MAX_HINT_BYTES} bytes (${bytes})`);
    }

    const now = this.nowMs();
    if (opts?.batchKey) {
      const last = this.batchLastPublishedMs.get(opts.batchKey);
      if (last !== undefined && now - last < BATCH_PUBLISH_MIN_INTERVAL_MS) {
        return { published: false, degraded: false, throttled: true };
      }
      this.batchLastPublishedMs.set(opts.batchKey, now);
    } else if (!this.tryConsumeInteractiveSlot()) {
      return { published: false, degraded: false, throttled: true };
    }

    try {
      const res = await this.transport.publish(REALTIME_CHANNEL_FLEET, parsed.data);
      return { published: res.ok, degraded: !res.ok, throttled: false };
    } catch {
      return { published: false, degraded: true, throttled: false };
    }
  }

  async publishAgentHint(
    hint: AgentAtcHintV1,
  ): Promise<{ published: boolean; degraded: boolean; throttled: boolean }> {
    const parsed = AgentAtcHintV1Schema.safeParse(hint);
    if (!parsed.success) {
      throw new HotswapError('E_VALIDATION', 'AgentAtcHintV1 payload violates INV-14 / X8 schema', {
        issues: parsed.error.issues,
      });
    }
    const bytes = Buffer.byteLength(JSON.stringify(parsed.data), 'utf8');
    if (bytes > MAX_HINT_BYTES) {
      throw new HotswapError('E_INPUT_TOO_LARGE', `AgentAtcHintV1 exceeds ${MAX_HINT_BYTES} bytes (${bytes})`);
    }
    if (!this.tryConsumeInteractiveSlot()) {
      return { published: false, degraded: false, throttled: true };
    }
    try {
      if (!this.transport.publishAgent) {
        return { published: false, degraded: false, throttled: false };
      }
      const res = await this.transport.publishAgent(REALTIME_CHANNEL_AGENTS, parsed.data);
      return { published: res.ok, degraded: !res.ok, throttled: false };
    } catch {
      return { published: false, degraded: true, throttled: false };
    }
  }
}

export function createForgeRealtimePublisher(nowMs?: () => number): RealtimePublisher {
  return new RealtimePublisher(createForgeRealtimeTransport(), nowMs);
}
