/**
 * Live `@forge/llm` SDK runtime binding (isolated because `@forge/llm` initializes Forge runtime eagerly on import).
 */
import { chat, list as listModels } from '@forge/llm';
import type { KvsPort } from './kvs';
import { DEFAULT_LLM_MAX_TOKENS, LlmAdapter, type LlmSdkPort } from './llm';

export function createForgeLlmSdkPort(): LlmSdkPort {
  return {
    async list() {
      const res = await listModels();
      return {
        models: (res.models ?? []).map((m) => ({
          model: String(m.model),
          class: typeof m.class === 'string' ? m.class : undefined,
          status: typeof m.status === 'string' ? m.status : undefined,
        })),
      };
    },
    async chat(req) {
      const resp = await chat({
        model: req.model,
        temperature: req.temperature ?? 0,
        max_completion_tokens: req.maxCompletionTokens ?? DEFAULT_LLM_MAX_TOKENS,
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content: req.userPrompt },
        ],
      });
      const first = resp.choices?.[0];
      const raw = first?.message?.content;
      const text =
        typeof raw === 'string'
          ? raw
          : Array.isArray(raw)
            ? raw.map((part) => (typeof part.text === 'string' ? part.text : '')).join('')
            : '';
      return {
        text,
        finishReason: first?.finish_reason ?? null,
      };
    },
  };
}

export function createForgeLlmAdapter(kvsPort: KvsPort, nowMs?: () => number): LlmAdapter {
  return new LlmAdapter(createForgeLlmSdkPort(), kvsPort, nowMs);
}
