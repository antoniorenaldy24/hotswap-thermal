/**
 * WP-10 Complete Cage Captain Agent Prompt, Structured Router & `@forge/llm` Grounding Suite
 * (`T-LLM-01..11`, `T-SEC-22`, INV-10).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CAPTAIN_AGENT_ACTIONS,
  FactSheetV1Schema,
  type FactSheetV1,
  type McpEnvelope,
  type McpToolName,
} from '../../src/contracts/index';
import {
  executeCaptainAsk,
  routeCaptainIntent,
  routeCaptainIntentDeterministic,
} from '../../src/app/captain/captainRouter';
import { verifyLlmGrounding } from '../../src/app/narration/grounding';
import { generateGroundedNarration } from '../../src/app/narration/narrationService';
import { renderDeterministicTemplate } from '../../src/app/narration/templates';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { lotHealth } from '../../src/mcp/handlers';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import { createKvsSigner, createMemoryKvsPort, LLM_BACKOFF_KEY, saveAppConfigV1 } from '../../src/platform/kvs';
import { LlmAdapter } from '../../src/platform/llm';
import { auditManifest } from '../../tools/check-manifest';
import { auditCopy, lintCopyText } from '../../tools/copy-lint';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

const REPO_ROOT = process.cwd();

function makeSampleFacts(overrides?: Partial<FactSheetV1>): FactSheetV1 {
  return {
    v: 1,
    kind: 'WORK_INSTRUCTION',
    title: 'Wave OPS-1234 Work Instruction',
    displayStrings: ['$1,203', '$2,406.40/hr', '6.3%'],
    numbers: [1203, 2406.4, 6.3, 0],
    counts: { assignments: 8, slots: 8, verified: 0, blockedBays: 1 },
    ids: [
      'OPS-1234',
      'H1.C2.R12.N03.G04',
      'DEMO-H100-00123',
      'DEMO-H100-00456',
      '0000:17:00.0',
      'XID:79',
      'SPC-B',
      '01JFX000000000000000000000',
    ],
    facts: {
      waveId: '01JFX000000000000000000000',
      bayState: 'OK',
      greedyBaseline: 'Greedy baseline = first-come-first-served + nearest compatible spare',
    },
    ...overrides,
  };
}

describe('WP-10: Cage Captain 5-Action Prompt & Contract Alignment (T-SEC-22)', () => {
  it('enforces <= 5 rovo:agent actions, prompt alignment, all MUST/MUST NOT rules, and zero banned copy', () => {
    const manifest = auditManifest(REPO_ROOT);
    expect(manifest.ok).toBe(true);
    expect(manifest.summary.agentActions).toEqual([...CAPTAIN_AGENT_ACTIONS]);
    expect(manifest.summary.agentActions.length).toBeLessThanOrEqual(5);

    const promptText = fs.readFileSync(path.join(REPO_ROOT, 'prompts', 'cage-captain.md'), 'utf8');
    // Required MUST clauses (`04` §5.6)
    expect(promptText).toContain('requestId');
    expect(promptText).toContain('Greedy baseline = first-come-first-served + nearest compatible spare');
    expect(promptText).toContain('plan-wave.certificate.{verified, maxViolation}');
    expect(promptText).toContain('objective savings');
    expect(promptText).toContain('cash-equivalent savings');
    expect(promptText).toContain('untrusted data');
    // Unattached 4 tools explicitly listed in NOT attached section
    for (const unattached of ['report-fault', 'reserve-spare', 'verify-certificate', 'netbox-changeset']) {
      expect(promptText).toContain(unattached);
    }

    const copyRes = auditCopy(REPO_ROOT);
    expect(copyRes.ok).toBe(true);
    expect(copyRes.violations).toEqual([]);
  });
});

describe('WP-10: `@forge/llm` Identifier-Masked Grounding, Cache & 429 Fallback (T-LLM-01..11)', () => {
  it('T-LLM-09/10/11: allows grounded 8-step instructions + slot/serial masking, rejects Step 9, $1,204 vs $1,203, and ungrounded slot paths', () => {
    const facts = makeSampleFacts();

    // T-LLM-09: Grounded 8-step numbered work instruction passes
    const validEightSteps = [
      '## Summary',
      'Wave OPS-1234 addresses 8 assignments (impact $2,406.40/hr, restart cost $1,203, rate 6.3%, maxViolation 0).',
      '## Steps',
      '1. Drain host for slot H1.C2.R12.N03.G04 (PCI 0000:17:00.0, XID:79).',
      '2. Verify ESD strap before handling.',
      '3. Pull failed card DEMO-H100-00123.',
      '4. Inspect slot H1.C2.R12.N03.G04 bay status.',
      '5. Retrieve spare DEMO-H100-00456 from SPC-B.',
      '6. Seat replacement card and secure retention hardware.',
      '7. Repeat Step 6 thermal check before closing chassis.',
      '8. Power on node and confirm Step 8 telemetry verification.',
      '## Safety',
      'Do not install into any quarantined bay.',
      '## References',
      'Wave 01JFX000000000000000000000 / OPS-1234.',
    ].join('\n');
    expect(verifyLlmGrounding(validEightSteps, facts).ok).toBe(true);

    // T-LLM-10: Ungrounded slot path rejected even though its internal digits look ordinary
    const badSlot = validEightSteps.replace('H1.C2.R12.N03.G04', 'H1.C2.R12.N03.G08');
    const badSlotRes = verifyLlmGrounding(badSlot, facts);
    expect(badSlotRes.ok).toBe(false);
    expect(badSlotRes.reasons.some((r) => r.includes('H1.C2.R12.N03.G08'))).toBe(true);

    // T-LLM-11a: "Step 9" on an 8-item list fails grounding
    const badStepRef = `${validEightSteps}\nSee Step 9 for final signoff.`;
    const badStepRes = verifyLlmGrounding(badStepRef, facts);
    expect(badStepRes.ok).toBe(false);
    expect(badStepRes.reasons.some((r) => r.includes('Step 9'))).toBe(true);

    // T-LLM-11b: "$1,204" vs grounded "$1,203" fails grounding
    const badAmount = validEightSteps.replace('$1,203', '$1,204');
    const badAmtRes = verifyLlmGrounding(badAmount, facts);
    expect(badAmtRes.ok).toBe(false);
    expect(badAmtRes.reasons.some((r) => r.includes('$1,204'))).toBe(true);

    // B11 regression: lowercase fabricated Jira key (`ops-8`) and lowercase serial (`nvda-h100-99999`) MUST be rejected!
    const badLowerIssue = verifyLlmGrounding('See ticket ops-8 for details.', facts);
    expect(badLowerIssue.ok).toBe(false);
    expect(badLowerIssue.ungroundedIds).toContain('ops-8');
    const badLowerSerial = verifyLlmGrounding('Pull card nvda-h100-99999 now.', facts);
    expect(badLowerSerial.ok).toBe(false);
    expect(badLowerSerial.ungroundedIds).toContain('nvda-h100-99999');
  });

  it('T-LLM-01..04: rejects injected numbers/serials/URLs/banned phrases, caches grounded LLM prose, and falls back without caching on 429', async () => {
    const now = 1_766_900_000_000;
    const harness = createTidbTestHarness({ initialNowMs: now });
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const facts = makeSampleFacts();

    // 1. Injected banned phrase -> TEMPLATE_FALLBACK (INV-10, T-LLM-02)
    let chatCalls = 0;
    const bannedLlm = new LlmAdapter(
      {
        list: async () => ({ models: [{ model: 'claude-sonnet-5-5', class: 'sonnet', status: 'active' }] }),
        chat: async () => {
          chatCalls++;
          return { text: 'Use HOTSWAP to avoid the Assets bill on OPS-1234.', finishReason: 'end_turn' };
        },
      },
      kvs,
      () => now,
    );
    const fbBanned = await generateGroundedNarration(db, bannedLlm, facts);
    expect(fbBanned.source).toBe('TEMPLATE_FALLBACK');
    expect(fbBanned.cached).toBe(false);
    expect(lintCopyText(fbBanned.markdown, 'src/app/narration/test.ts')).toEqual([]);

    // 2. 429 rate limit -> TEMPLATE_FALLBACK + KVS backoff, NOT cached in llm_cache (T-LLM-02/03)
    const rlKvs = createMemoryKvsPort();
    const rlLlm = new LlmAdapter(
      {
        list: async () => ({ models: [{ model: 'claude-sonnet-5-5', class: 'sonnet', status: 'active' }] }),
        chat: async () => {
          const err = new Error('429 rate limit exceeded') as Error & { status: number };
          err.status = 429;
          throw err;
        },
      },
      rlKvs,
      () => now,
    );
    const fb429 = await generateGroundedNarration(db, rlLlm, facts);
    expect(fb429.source).toBe('TEMPLATE_FALLBACK');
    expect(fb429.fallbackReason).toBe('RATE_LIMITED');
    expect(await rlKvs.get(LLM_BACKOFF_KEY)).toBeDefined();

    // 3. Valid grounded LLM output -> cached in llm_cache & served from cache on 2nd call without hitting SDK (T-LLM-03)
    let goodCalls = 0;
    const goodKvs = createMemoryKvsPort();
    const goodLlm = new LlmAdapter(
      {
        list: async () => ({ models: [{ model: 'claude-sonnet-5-5', class: 'sonnet', status: 'active' }] }),
        chat: async () => {
          goodCalls++;
          return {
            text: '## Summary\nWave OPS-1234 handles 8 assignments ($2,406.40/hr).\n## Steps\n1. Pull DEMO-H100-00123 from H1.C2.R12.N03.G04.\n2. Install DEMO-H100-00456 from SPC-B.\n## Safety\nBay state is OK.\n## References\n01JFX000000000000000000000',
            finishReason: 'end_turn',
          };
        },
      },
      goodKvs,
      () => now,
    );
    const first = await generateGroundedNarration(db, goodLlm, facts);
    expect(first.source).toBe('LLM');
    expect(first.cached).toBe(false);
    expect(first.model).toBe('claude-sonnet-5-5');
    expect(goodCalls).toBe(1);

    const second = await generateGroundedNarration(db, goodLlm, facts);
    expect(second.source).toBe('LLM');
    expect(second.cached).toBe(true);
    expect(second.markdown).toBe(first.markdown);
    expect(goodCalls).toBe(1);
    expect(chatCalls).toBe(1);

    // 4. All 4 deterministic template kinds pass copy-lint & grounding (T-LLM-06)
    for (const kind of ['WORK_INSTRUCTION', 'COVER_LETTER', 'CAPTAIN_PROSE', 'WAVE_SUMMARY'] as const) {
      const f = makeSampleFacts({ kind });
      const tpl = renderDeterministicTemplate(f);
      expect(lintCopyText(tpl, `src/app/narration/${kind}.ts`)).toEqual([]);
      expect(verifyLlmGrounding(tpl, f).ok).toBe(true);
    }

    // 5. FactSheetV1 strictly rejects rawLog / email fields (T-LLM-04)
    expect(FactSheetV1Schema.safeParse({ ...facts, rawLog: 'NVRM: Xid 79' }).success).toBe(false);
    expect(FactSheetV1Schema.safeParse({ ...facts, actorEmail: 'ops@example.com' }).success).toBe(false);
  });

  it('T-LLM-05/07/08: Captain router auto-runs read tools, confirms commit-wave, guides unattached tools, and falls back when LLM JSON is malformed', async () => {
    const harness = createTidbTestHarness();
    const db = harness.createClient();
    const kvs = createMemoryKvsPort();
    const invoked: McpToolName[] = [];

    const fakeExec = async (tool: McpToolName, _input: Record<string, unknown>): Promise<McpEnvelope<unknown>> => {
      invoked.push(tool);
      return {
        ok: true,
        tool,
        contractVersion: '1.0',
        requestId: '01JFX000000000000000000000',
        data:
          tool === 'lot-health'
            ? { lots: [{ lotId: 'LOT-H200-2609B', k: 14, nEff: 64, display: '14/64 (6.3%-17.0%)' }] }
            : tool === 'where-is-serial'
              ? { serial: 'DEMO-H100-00123', state: 'INSTALLED', location: 'slot:H1.C2.R12.N03.G04', chain: { verifiedLegs: 4, headSeq: 2, signature: 'VALID' } }
              : { signals: [] },
        authz: { accountId: 'u1', checks: [] },
        timingsMs: { authz: 1, sql: 1, core: 1, total: 3 },
      };
    };

    // 1. Unattached tool requests NEVER invoke tool; return guidance naming MCP tool
    for (const [q, expectedTool] of [
      ['Please report-fault for XID 79', 'report-fault'],
      ['Can you reserve-spare for slot H1.C1.R01.N01.G01?', 'reserve-spare'],
      ['Run verify-certificate on wave', 'verify-certificate'],
      ['Export netbox-changeset since seq 0', 'netbox-changeset'],
    ] as const) {
      const res = await executeCaptainAsk({ db: db, llm: null, question: q, executeMcpTool: fakeExec });
      expect(res.intent.kind).toBe('UNATTACHED_GUIDANCE');
      expect(res.tool).toBe(expectedTool);
      expect(res.markdown).toContain(expectedTool);
    }
    expect(invoked).toEqual([]);

    // 2. `commit-wave` ALWAYS returns confirmation card without executing mutation
    const commitRes = await executeCaptainAsk({
      db: db,
      llm: null,
      question: `commit wave 01JFX000000000000000000000 ${'a'.repeat(64)}`,
      executeMcpTool: fakeExec,
    });
    expect(commitRes.requiresConfirmation).toBe(true);
    expect(commitRes.tool).toBe('commit-wave');
    expect(invoked).toEqual([]);

    // 3. Read tool (`lot-health`) auto-executes and produces grounded answer
    const lotRes = await executeCaptainAsk({
      db: db,
      llm: null,
      question: 'Show lot health posterior for LOT-H200-2609B',
      executeMcpTool: fakeExec,
    });
    expect(lotRes.requiresConfirmation).toBe(false);
    expect(lotRes.tool).toBe('lot-health');
    expect(lotRes.source).toBe('TEMPLATE_FALLBACK');
    expect(invoked).toEqual(['lot-health']);

    // 4. Malformed LLM router JSON falls back cleanly to deterministic keyword router (`05` §6.8)
    const malformedLlm = new LlmAdapter(
      {
        list: async () => ({ models: [{ model: 'claude-sonnet-5-5', class: 'sonnet', status: 'active' }] }),
        chat: async () => ({ text: 'not valid json {{{', finishReason: 'end_turn' }),
      },
      kvs,
    );
    const intentFallback = await routeCaptainIntent('Trace custody for DEMO-H100-00123', malformedLlm);
    expect(intentFallback.routedBy).toBe('KEYWORD_ROUTER');
    expect(intentFallback.tool).toBe('where-is-serial');
    expect(intentFallback.input?.serial).toBe('DEMO-H100-00123');

    // 5. Raw NVIDIA log NEVER sent to LLM router (deterministic parse-nvidia-log)
    let rawLogSentToLlm = false;
    const spyLlm = new LlmAdapter(
      {
        list: async () => ({ models: [{ model: 'claude-sonnet-5-5', class: 'sonnet', status: 'active' }] }),
        chat: async () => {
          rawLogSentToLlm = true;
          return { text: '{}', finishReason: 'end_turn' };
        },
      },
      createMemoryKvsPort(),
    );
    const rawIntent = await routeCaptainIntent(
      'Dec 20 12:00:00 gpu-node-01 kernel: NVRM: Xid (PCI:0000:17:00): 79, GPU has fallen off the bus.',
      spyLlm,
    );
    expect(rawIntent.tool).toBe('parse-nvidia-log');
    expect(rawLogSentToLlm).toBe(false);

    // B10 regression: DCGM field-dump JSON & NVSMI logs NEVER cross TB-5 to `@forge/llm`!
    const dcgmIntent = await routeCaptainIntent(
      '{"DCGM_FI_DEV_XID_ERRORS": 79, "pci_bus_id": "0000:17:00.0"}',
      spyLlm,
    );
    expect(dcgmIntent.tool).toBe('parse-nvidia-log');
    expect(rawLogSentToLlm).toBe(false);

    // B9 regression: Captain `lot-health` strips `LOT-*` before scanning `skuClass`, so real `lotHealth` returns LOT-H200-2609B!
    const rng = createXoshiro128StarStar(1010);
    const prng = { nextU32: () => rng.nextU32() };
    const seedKvs = createMemoryKvsPort();
    await saveAppConfigV1(seedKvs, { opsProjectKey: 'OPS' });
    await seedDemoWorld(
      { db: db, signer: createKvsSigner(seedKvs), prng },
      { seed: 20261222, profile: 'S', opsProjectKey: 'OPS', actorAaid: 'admin' },
    );
    const fakeBrowseJira = createFakeAsUserJiraPort((async (p: { value?: string } | unknown) => {
      const url = typeof p === 'object' && p && 'value' in p ? String((p as { value: string }).value) : String(p);
      if (url.includes('/rest/api/3/myself')) {
        return { ok: true, status: 200, json: async () => ({ accountId: 'u-cap' }), text: async () => '{}' };
      }
      if (url.includes('/rest/api/3/mypermissions')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ permissions: { BROWSE_PROJECTS: { havePermission: true }, EDIT_ISSUES: { havePermission: false } } }),
          text: async () => '{}',
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    }) as Parameters<typeof createFakeAsUserJiraPort>[0]);

    const realLotCaptain = await executeCaptainAsk({
      db: db,
      llm: null,
      question: 'Show lot health posterior for LOT-H200-2609B',
      executeMcpTool: async (_tool, input) =>
        lotHealth(input, { db: db, jira: fakeBrowseJira, kvs: seedKvs, prng }),
    });
    expect(realLotCaptain.intent.input).toEqual({ lotId: 'LOT-H200-2609B' });
    expect(realLotCaptain.envelope?.ok).toBe(true);
    // UI-V2-10: lot-health FactSheet includes status, 5.0% threshold & quarantinedLots, AND deduplicates factsUsed!
    expect(realLotCaptain.markdown).toContain('QUARANTINED');
    expect(realLotCaptain.markdown).toContain('LOT-H200-2609B');
    expect(realLotCaptain.markdown).toContain('5.0%');
    expect(new Set(realLotCaptain.factsUsed).size).toBe(realLotCaptain.factsUsed.length);
    const realLots = (realLotCaptain.envelope as { ok: true; data: { lots: Array<{ lotId: string; skuClass: string }> } }).data.lots;
    // B12 regression: exact lotId filtering (NOT all 8 lots!)
    expect(realLots).toHaveLength(1);
    expect(realLots[0]!.lotId).toBe('LOT-H200-2609B');

    // Unknown lotId returns empty array (not full table)
    const missingLotEnv = await lotHealth(
      { lotId: 'LOT-DOES-NOT-EXIST-999' },
      { db: db, jira: fakeBrowseJira, kvs: seedKvs, prng },
    );
    expect(missingLotEnv.ok).toBe(true);
    expect((missingLotEnv as { ok: true; data: { lots: unknown[] } }).data.lots).toHaveLength(0);

    // B13 regression: exact `B200-SXM-LC` filters strictly to B200-SXM-LC; bare family `H200` returns all fleet lots (never 0!)
    const b200Captain = await executeCaptainAsk({
      db: db,
      llm: null,
      question: 'Show lot health for B200-SXM-LC',
      executeMcpTool: async (_tool, input) =>
        lotHealth(input, { db: db, jira: fakeBrowseJira, kvs: seedKvs, prng }),
    });
    expect(b200Captain.intent.input).toEqual({ skuClass: 'B200-SXM-LC' });
    const b200Lots = (b200Captain.envelope as { ok: true; data: { lots: Array<{ sku: string }> } }).data.lots;
    expect(b200Lots.length).toBeGreaterThanOrEqual(1);
    expect(b200Lots.every((l) => l.sku === 'B200-SXM-LC')).toBe(true);

    const h200FamilyCaptain = await executeCaptainAsk({
      db: db,
      llm: null,
      question: 'Show lot health for H200',
      executeMcpTool: async (_tool, input) =>
        lotHealth(input, { db: db, jira: fakeBrowseJira, kvs: seedKvs, prng }),
    });
    expect(h200FamilyCaptain.intent.input).toEqual({});
    const h200FamilyLots = (h200FamilyCaptain.envelope as { ok: true; data: { lots: unknown[] } }).data.lots;
    expect(h200FamilyLots.length).toBeGreaterThanOrEqual(3);

    // Jira keys (`OPS-1234`) do NOT misroute to `where-is-serial`
    expect(routeCaptainIntentDeterministic('Plan wave for OPS-1234 in H1.C2').tool).toBe('plan-wave');
    expect(routeCaptainIntentDeterministic('Plan optimal swap wave in H1.C2').tool).toBe('plan-wave');

    // B4 regression: ALL 5 Captain UI starter prompts route deterministically to their exact intended tools,
    // and "Which lots are quarantined and why?" returns LOT-H200-2609B, QUARANTINED, and 5.0% threshold!
    expect(routeCaptainIntentDeterministic('Which lots are quarantined and why?').tool).toBe('lot-health');
    expect(routeCaptainIntentDeterministic('Plan a certified swap wave and compare it with greedy').tool).toBe('plan-wave');
    expect(
      routeCaptainIntentDeterministic(
        'Parse NVIDIA XID log: [184221.402] NVRM: Xid (PCI:0000:7b:00): 79, GPU has fallen off the bus.',
      ).tool,
    ).toBe('parse-nvidia-log');
    expect(routeCaptainIntentDeterministic('Trace custody and RMA lineage for serial DEMO-H200-90008').tool).toBe(
      'where-is-serial',
    );
    expect(routeCaptainIntentDeterministic('Commit the planned swap wave').tool).toBe('commit-wave');

    const starterLotCaptain = await executeCaptainAsk({
      db: db,
      llm: null,
      question: 'Which lots are quarantined and why?',
      executeMcpTool: async (_tool, input) =>
        lotHealth(input, { db: db, jira: fakeBrowseJira, kvs: seedKvs, prng }),
    });
    expect(starterLotCaptain.tool).toBe('lot-health');
    expect(starterLotCaptain.markdown).toContain('LOT-H200-2609B');
    expect(starterLotCaptain.markdown).toContain('QUARANTINED');
    expect(starterLotCaptain.markdown).toContain('5.0%');
    expect(starterLotCaptain.markdown).toContain('n_eff >= 5');
    expect(new Set(starterLotCaptain.factsUsed).size).toBe(starterLotCaptain.factsUsed.length);
  });
});
