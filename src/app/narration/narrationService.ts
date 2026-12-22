/**
 * Narration Service (`04` §5.7, INV-10, T-LLM-01..11):
 * Validates `FactSheetV1`, checks `llm_cache` by `(sha256(JCS(facts)), kind)`, invokes `@forge/llm` via
 * `LlmAdapter`, enforces identifier-masked numeric grounding, and falls back deterministically to templates.
 */
import { FactSheetV1Schema, type FactSheetV1 } from '../../contracts/factsheet';
import { canonicalizeJson } from '../../core/jcs';
import { sha256Hex } from '../../core/ports';
import type { DbClient } from '../../db/client';
import { getLlmCache, putLlmCache } from '../../db/securityRepo';
import type { KvsPort } from '../../platform/kvs';
import type { LlmAdapter } from '../../platform/llm';
import { verifyLlmGrounding } from './grounding';
import { renderDeterministicTemplate } from './templates';

export const LLM_DRAFT_FACTS_KVS_PREFIX = 'llm:draft:facts:';

export const NARRATION_SYSTEM_PROMPT =
  'You are a technical writer. Use ONLY facts present in FACTS (INV-10). Never compute, interpolate, or invent any number, dollar amount, percentage, identifier, URL, email, or raw log line. Output Markdown sections: Summary, Steps, Safety, References. Number only the Steps list.';

export interface NarrationOutput {
  factDigest: string;
  kind: FactSheetV1['kind'];
  markdown: string;
  source: 'LLM' | 'TEMPLATE_FALLBACK';
  model: string;
  cached: boolean;
  fallbackReason?: string;
}

export function computeFactSheetDigest(facts: FactSheetV1): string {
  const valid = FactSheetV1Schema.parse(facts);
  return sha256Hex(canonicalizeJson(valid));
}

/**
 * Persists a validated facts-only `FactSheetV1` in KVS keyed by its digest so `LLM_DRAFT` queue payloads
 * stay strictly ID-only `{ factDigest, kind }` (`04` §5.5 item 7).
 */
export async function stageLlmDraftFacts(
  kvs: KvsPort,
  rawFacts: FactSheetV1,
): Promise<{ factDigest: string; kind: FactSheetV1['kind'] }> {
  const facts = FactSheetV1Schema.parse(rawFacts);
  const factDigest = sha256Hex(canonicalizeJson(facts));
  await kvs.set(`${LLM_DRAFT_FACTS_KVS_PREFIX}${factDigest}`, facts);
  return { factDigest, kind: facts.kind };
}

export async function generateGroundedNarration(
  db: DbClient,
  llm: LlmAdapter | null,
  rawFacts: FactSheetV1,
): Promise<NarrationOutput> {
  const facts = FactSheetV1Schema.parse(rawFacts);
  const factDigest = sha256Hex(canonicalizeJson(facts));

  // 1. Cache lookup (`llm_cache` keyed by `(fact_digest, kind)`)
  const cached = await getLlmCache(db, factDigest, facts.kind);
  if (cached) {
    return {
      factDigest,
      kind: facts.kind,
      markdown: cached.output,
      source: cached.model === 'TEMPLATE_FALLBACK' ? 'TEMPLATE_FALLBACK' : 'LLM',
      model: cached.model,
      cached: true,
    };
  }

  // 2. Attempt @forge/llm prose generation
  if (llm) {
    const userPrompt = `FACTS:\n${canonicalizeJson(facts)}`;
    const res = await llm.generateProse({
      systemPrompt: NARRATION_SYSTEM_PROMPT,
      userPrompt,
    });

    if (res.ok && res.text && res.model) {
      const check = verifyLlmGrounding(res.text, facts);
      if (check.ok) {
        await putLlmCache(db, {
          factDigest,
          kind: facts.kind,
          model: res.model,
          output: res.text,
        });
        return {
          factDigest,
          kind: facts.kind,
          markdown: res.text,
          source: 'LLM',
          model: res.model,
          cached: false,
        };
      }

      // Grounding rejected -> deterministic template fallback (INV-10)
      const fallback = renderDeterministicTemplate(facts);
      return {
        factDigest,
        kind: facts.kind,
        markdown: fallback,
        source: 'TEMPLATE_FALLBACK',
        model: 'TEMPLATE_FALLBACK',
        cached: false,
        fallbackReason: check.reasons.join('; '),
      };
    }

    // LLM unavailable or rate limited -> deterministic template fallback (do NOT cache transient 429)
    return {
      factDigest,
      kind: facts.kind,
      markdown: renderDeterministicTemplate(facts),
      source: 'TEMPLATE_FALLBACK',
      model: 'TEMPLATE_FALLBACK',
      cached: false,
      fallbackReason: res.reason ?? 'UNAVAILABLE',
    };
  }

  return {
    factDigest,
    kind: facts.kind,
    markdown: renderDeterministicTemplate(facts),
    source: 'TEMPLATE_FALLBACK',
    model: 'TEMPLATE_FALLBACK',
    cached: false,
    fallbackReason: 'LLM_NOT_CONFIGURED',
  };
}
