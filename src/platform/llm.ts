/**
 * `@forge/llm` Adapter — Dynamic Model Selection (`5-5 -> 5 -> 4-6`), KVS 1h Cache & 429 Backoff
 * (`04_INTEGRATIONS_MCP_AGENT_LLM_NETBOX.md` §5.7, INV-10, `docs/decisions.md` S0-G10).
 *
 * NOTE: The live `@forge/llm` SDK binding lives in `src/platform/llmForge.ts` because `@forge/llm`
 * calls `__getRuntime()` eagerly at module evaluation time.
 */
import { LLM_BACKOFF_KEY, LLM_MODEL_CACHE_KEY, type KvsPort } from './kvs';

export const MODEL_FAMILY_PREFERENCE = ['sonnet', 'haiku', 'opus'] as const;
export const MODEL_CACHE_TTL_MS = 3_600_000; // 1 hour (`04` §5.7)
export const DEFAULT_LLM_MAX_TOKENS = 1800; // `04` §5.7 + `UI-V2-10` prevent mid-sentence truncation
export const DEFAULT_LLM_429_BACKOFF_MS = 60_000;

export interface LlmModelEntry {
  model: string;
  class?: string;
  status?: string;
}

export interface LlmChatRequest {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  maxCompletionTokens?: number;
  temperature?: number;
}

export interface LlmSdkPort {
  list(): Promise<{ models: LlmModelEntry[] }>;
  chat(req: LlmChatRequest): Promise<{ text: string; finishReason: string | null }>;
}

/**
 * Extracts a comparable numeric generation tuple from a Claude model ID
 * (e.g. `claude-sonnet-5-5` -> [5, 5], `claude-sonnet-4-6` -> [4, 6], `claude-sonnet-5` -> [5, 0]).
 */
export function parseModelVersionTuple(modelId: string): [number, number] {
  const m = modelId.match(/-(\d+)(?:-(\d+))?(?:$|[-@])/);
  if (!m) return [0, 0];
  return [Number.parseInt(m[1] ?? '0', 10), Number.parseInt(m[2] ?? '0', 10)];
}

/**
 * Selects the best active model per `04` §5.7 & `docs/decisions.md` S0-G10:
 * Family preference `['sonnet', 'haiku', 'opus']`, preferring latest generation within each family (`5-5 -> 5 -> 4-6`).
 */
export function selectPreferredLlmModel(models: readonly LlmModelEntry[]): string | null {
  const active = models.filter((m) => !m.status || m.status === 'active');
  if (active.length === 0) return null;

  const sortByVersionDesc = (a: LlmModelEntry, b: LlmModelEntry): number => {
    const [aMaj, aMin] = parseModelVersionTuple(a.model);
    const [bMaj, bMin] = parseModelVersionTuple(b.model);
    if (aMaj !== bMaj) return bMaj - aMaj;
    if (aMin !== bMin) return bMin - aMin;
    return a.model < b.model ? -1 : a.model > b.model ? 1 : 0;
  };

  for (const family of MODEL_FAMILY_PREFERENCE) {
    const matching = active
      .filter((m) => m.class === family || m.model.toLowerCase().includes(family))
      .sort(sortByVersionDesc);
    if (matching.length > 0) return matching[0]!.model;
  }
  return active.slice().sort(sortByVersionDesc)[0]!.model;
}

interface CachedModelChoice {
  model: string | null;
  expiresAt: number;
}

interface LlmBackoffState {
  retryAfterMs: number;
}

export interface LlmAdapterResult {
  ok: boolean;
  model: string | null;
  text: string | null;
  reason?: 'UNAVAILABLE' | 'RATE_LIMITED' | 'ERROR';
}

function isRateLimitError(err: unknown): { rateLimited: boolean; retryAfterMs?: number } {
  if (!err || typeof err !== 'object') return { rateLimited: false };
  const rec = err as Record<string, unknown>;
  const status = Number(rec.status ?? rec.statusCode ?? 0);
  const msg = String(rec.message ?? '').toLowerCase();
  if (status === 429 || msg.includes('429') || msg.includes('rate limit') || msg.includes('quota')) {
    const rawRetry = Number(rec.retryAfterMs ?? 0);
    return {
      rateLimited: true,
      retryAfterMs: Number.isFinite(rawRetry) && rawRetry > 0 ? rawRetry : DEFAULT_LLM_429_BACKOFF_MS,
    };
  }
  return { rateLimited: false };
}

export class LlmAdapter {
  constructor(
    private readonly sdk: LlmSdkPort,
    private readonly kvsPort: KvsPort,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  async resolveModel(): Promise<string | null> {
    const now = this.nowMs();
    try {
      const cached = await this.kvsPort.get<CachedModelChoice>(LLM_MODEL_CACHE_KEY);
      if (cached && typeof cached.expiresAt === 'number' && cached.expiresAt > now) {
        return cached.model;
      }
    } catch {
      // KVS unavailable; proceed to live list()
    }

    try {
      const { models } = await this.sdk.list();
      const chosen = selectPreferredLlmModel(models);
      try {
        await this.kvsPort.set(LLM_MODEL_CACHE_KEY, {
          model: chosen,
          expiresAt: now + MODEL_CACHE_TTL_MS,
        } satisfies CachedModelChoice);
      } catch {
        // non-fatal
      }
      return chosen;
    } catch {
      return null;
    }
  }

  async generateProse(params: {
    systemPrompt: string;
    userPrompt: string;
    maxCompletionTokens?: number;
  }): Promise<LlmAdapterResult> {
    const now = this.nowMs();
    try {
      const backoff = await this.kvsPort.get<LlmBackoffState>(LLM_BACKOFF_KEY);
      if (backoff && typeof backoff.retryAfterMs === 'number' && backoff.retryAfterMs > now) {
        return { ok: false, model: null, text: null, reason: 'RATE_LIMITED' };
      }
    } catch {
      // continue
    }

    const model = await this.resolveModel();
    if (!model) {
      return { ok: false, model: null, text: null, reason: 'UNAVAILABLE' };
    }

    try {
      const res = await this.sdk.chat({
        model,
        systemPrompt: params.systemPrompt,
        userPrompt: params.userPrompt,
        temperature: 0,
        maxCompletionTokens: params.maxCompletionTokens ?? DEFAULT_LLM_MAX_TOKENS,
      });
      if (!res.text || res.text.trim().length === 0) {
        return { ok: false, model, text: null, reason: 'ERROR' };
      }
      return { ok: true, model, text: res.text };
    } catch (err) {
      const rl = isRateLimitError(err);
      if (rl.rateLimited) {
        try {
          await this.kvsPort.set(LLM_BACKOFF_KEY, {
            retryAfterMs: now + (rl.retryAfterMs ?? DEFAULT_LLM_429_BACKOFF_MS),
          } satisfies LlmBackoffState);
        } catch {
          // non-fatal
        }
        return { ok: false, model, text: null, reason: 'RATE_LIMITED' };
      }
      return { ok: false, model, text: null, reason: 'ERROR' };
    }
  }
}
