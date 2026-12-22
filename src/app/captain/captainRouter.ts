/**
 * In-App Cage Captain Structured Intent Router & Grounded Answer Service
 * (`04` §5.6–§5.7, `05` §6.8, INV-10, T-LLM-01..11, T-SEC-22).
 *
 * Strictly enforces the 5 attached Cage Captain actions:
 *   READ (auto-execute): `parse-nvidia-log`, `plan-wave`, `where-is-serial`, `lot-health`
 *   MUTATE (confirmation card ONLY — never auto-executes): `commit-wave`
 * Unattached MCP tools (`report-fault`, `reserve-spare`, `verify-certificate`, `netbox-changeset`)
 * are NEVER invoked by Captain — instead it directs the user to the exact MCP tool or UI surface.
 */
import { z } from 'zod';
import {
  CAPTAIN_AGENT_ACTIONS,
  CommitWaveInputSchema,
  LotHealthInputSchema,
  ParseNvidiaLogInputSchema,
  PlanWaveInputSchema,
  WhereIsSerialInputSchema,
  type FactSheetV1,
  type McpEnvelope,
  type McpToolName,
} from '../../contracts/index';
import { LOT_ALPHA_0, LOT_BETA_0, LOT_N_MIN, LOT_THETA } from '../../core/hazardEngine';
import type { DbClient } from '../../db/client';
import type { LlmAdapter } from '../../platform/llm';
import { generateGroundedNarration } from '../narration/narrationService';

export type CaptainAttachedAction = (typeof CAPTAIN_AGENT_ACTIONS)[number];

export interface CaptainIntent {
  kind: 'ATTACHED_READ' | 'ATTACHED_MUTATE_CONFIRM' | 'UNATTACHED_GUIDANCE';
  tool: McpToolName;
  input?: Record<string, unknown>;
  guidance?: string;
  routedBy: 'LLM_JSON' | 'KEYWORD_ROUTER';
}

const LlmIntentJsonSchema = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('parse-nvidia-log'), input: ParseNvidiaLogInputSchema }),
  z.object({ tool: z.literal('plan-wave'), input: PlanWaveInputSchema }),
  z.object({ tool: z.literal('commit-wave'), input: CommitWaveInputSchema }),
  z.object({ tool: z.literal('where-is-serial'), input: WhereIsSerialInputSchema }),
  z.object({ tool: z.literal('lot-health'), input: LotHealthInputSchema }),
]);

const RAW_TELEMETRY_LOG_RE =
  /nvrm:\s*xid|<nvidia_smi_log>|<\?xml\b|===\s*nvsmi\s+log\s*===|"dcgm gpu diagnostic"|dcgm_fi_|"test_categories"|"xidcode"|"signalcode"|"pci_bus_id"|"pcibusid"|nvidia-smi\s+-[a-z]|^\s*gpu\s+[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]|kernel:.*\bxid\b/im;
// Excludes Jira keys (OPS-1234) and LOT-/RMA-/SPC- identifiers so serial routing never hijacks lots or tickets (B9)
const SERIAL_CANDIDATE_RE =
  /(?<![A-Za-z0-9-])(?:DEMO-[A-Z0-9-]+|(?:SN|GPU)-[A-Z0-9-]+|\d{13}|(?!LOT-|RMA-|SPC-)[A-Z0-9]{2,8}-[A-Z0-9]{2,8}-[A-Z0-9]{2,16})(?![A-Za-z0-9-])/;
const ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
const SHA256_RE = /\b[0-9a-f]{64}\b/i;
const SLOT_RE = /\bH\d+\.C\d+\.R\d+\.N\d+\.G\d+\b/;
const SCOPE_RE = /\bH\d+(?:\.C\d+(?:\.R\d+(?:\.N\d+)?)?)?\b/;
const LOT_RE = /\bLOT-[A-Z0-9_-]{2,40}\b/i;
// Matches full SKU classes including non-digit SXM suffixes like `B200-SXM-LC`, `H100-SXM5-80G`, `H200-SXM5-141G` (B13)
const FULL_SKU_CLASS_RE = /\b(?:H100|H200|B200|A100|GB200)-(?:SXM\d?|PCIE|NVL|HGX)(?:-[A-Z0-9]+)+\b/i;

/**
 * Deterministic keyword & pattern router (`05` §6.8 fallback when `@forge/llm` is absent or returns invalid JSON).
 */
export function routeCaptainIntentDeterministic(question: string): CaptainIntent {
  const q = question.trim();
  const low = q.toLowerCase();

  // 1. Detect genuine raw NVIDIA / DCGM / telemetry logs first so raw logs NEVER cross TB-5 to `@forge/llm` (INV-10, B10)
  if (
    (RAW_TELEMETRY_LOG_RE.test(q) && q.length > 20) ||
    /\bparse[- ]nvidia[- ]log\b/.test(low)
  ) {
    return {
      kind: 'ATTACHED_READ',
      tool: 'parse-nvidia-log',
      input: { rawLog: q },
      routedBy: 'KEYWORD_ROUTER',
    };
  }

  // 2. Detect explicit requests for the 4 unattached MCP tools (`04` §5.6)
  if (/\breport[- ]fault\b|\brecord\s+fault\b|\bingest\s+fault\b/.test(low)) {
    return {
      kind: 'UNATTACHED_GUIDANCE',
      tool: 'report-fault',
      guidance:
        'Tool `report-fault` is not attached to Cage Captain. Use the `report-fault` tool in the MCP Console (or external MCP client), or commit parsed signals from the Log Drop & Drift tab.',
      routedBy: 'KEYWORD_ROUTER',
    };
  }
  if (/\breserve[- ]spare\b|\bretry\s+spare\b|\bupgrade\s+expedite\b/.test(low)) {
    return {
      kind: 'UNATTACHED_GUIDANCE',
      tool: 'reserve-spare',
      guidance:
        'Tool `reserve-spare` is not attached to Cage Captain. Use the `reserve-spare` tool in the MCP Console (or external MCP client), or click Reserve Retry Spare in the Waves & Custody tab.',
      routedBy: 'KEYWORD_ROUTER',
    };
  }
  if (/\bverify[- ]certificate\b|\bre-?verify\s+(?:the\s+)?cert/.test(low)) {
    return {
      kind: 'UNATTACHED_GUIDANCE',
      tool: 'verify-certificate',
      guidance:
        'Tool `verify-certificate` is not attached to Cage Captain. Use the `verify-certificate` MCP tool or click "Re-verify in my browser" inside the Dual Certificate drawer.',
      routedBy: 'KEYWORD_ROUTER',
    };
  }
  if (/\bnetbox[- ]changeset\b|\bexport\s+netbox\b|\bnetbox\s+patch/.test(low)) {
    return {
      kind: 'UNATTACHED_GUIDANCE',
      tool: 'netbox-changeset',
      guidance:
        'Tool `netbox-changeset` is not attached to Cage Captain. Use the `netbox-changeset` MCP tool or inspect pending patches in the Log Drop & Drift Bridge viewer.',
      routedBy: 'KEYWORD_ROUTER',
    };
  }

  // 3. `commit-wave` (ALWAYS confirmation card — never auto-executes!)
  if (/\bcommit\b|\bcreate\s+wave\s+ticket\b|\bexecute\s+wave\b/.test(low)) {
    const waveId = ULID_RE.exec(q)?.[0];
    const planDigest = SHA256_RE.exec(q)?.[0]?.toLowerCase();
    return {
      kind: 'ATTACHED_MUTATE_CONFIRM',
      tool: 'commit-wave',
      input: {
        ...(waveId ? { waveId } : {}),
        ...(planDigest ? { planDigest } : {}),
      },
      routedBy: 'KEYWORD_ROUTER',
    };
  }

  // 4. `lot-health` (checked before `where-is-serial` so LOT-* never misroutes; strip LOT-* before scanning skuClass, B9/B13)
  const lotMatch = LOT_RE.exec(q)?.[0];
  if (
    lotMatch ||
    /\blots?\b|\bposterior\b|\bquarantin(?:e|ed)\s+lots?\b|\bbeta[- ]?binomial\b|\bcredible\s+interval\b/.test(low)
  ) {
    const withoutLot = lotMatch ? q.replace(new RegExp(LOT_RE.source, 'gi'), ' ') : q;
    // Only filter by exact full SKU class (never bare family like `H200`, which would match 0 exact sku_class rows, B13)
    const skuMatch = FULL_SKU_CLASS_RE.exec(withoutLot)?.[0];
    return {
      kind: 'ATTACHED_READ',
      tool: 'lot-health',
      input: {
        ...(lotMatch ? { lotId: lotMatch.toUpperCase() } : {}),
        ...(skuMatch ? { skuClass: skuMatch.toUpperCase() } : {}),
      },
      routedBy: 'KEYWORD_ROUTER',
    };
  }

  // 5. `where-is-serial`
  const serialMatch = SERIAL_CANDIDATE_RE.exec(q)?.[0];
  if (serialMatch) {
    return {
      kind: 'ATTACHED_READ',
      tool: 'where-is-serial',
      input: { serial: serialMatch },
      routedBy: 'KEYWORD_ROUTER',
    };
  }

  // 6. Default: `plan-wave`
  const waveId = ULID_RE.exec(q)?.[0];
  const slotPath = SLOT_RE.exec(q)?.[0];
  const scopePath = !slotPath ? SCOPE_RE.exec(q)?.[0] : undefined;
  const spareCapMode = /checkpoint/i.test(q) ? 'CHECKPOINT_RESTART' : 'HARD_STALL';
  return {
    kind: 'ATTACHED_READ',
    tool: 'plan-wave',
    input:
      waveId && slotPath
        ? { waveId, slotPath }
        : {
            ...(scopePath ? { scopePath } : {}),
            spareCapMode,
          },
    routedBy: 'KEYWORD_ROUTER',
  };
}

/**
 * Attempts structured JSON intent routing via `@forge/llm`, falling back cleanly to the deterministic keyword router.
 */
export async function routeCaptainIntent(
  question: string,
  llm: LlmAdapter | null,
): Promise<CaptainIntent> {
  const det = routeCaptainIntentDeterministic(question);
  if (det.kind === 'UNATTACHED_GUIDANCE' || !llm) {
    return det;
  }

  // Keep raw log classification strictly deterministic (never send raw logs to TB-5 LLM! INV-10)
  if (det.tool === 'parse-nvidia-log') {
    return det;
  }

  try {
    const res = await llm.generateProse({
      systemPrompt:
        'Classify the user question into ONE JSON object matching { "tool": "plan-wave"|"commit-wave"|"where-is-serial"|"lot-health", "input": {...} }. Output JSON only.',
      userPrompt: `QUESTION:\n${question.slice(0, 600)}`,
      maxCompletionTokens: 200,
    });
    if (res.ok && res.text) {
      const jsonMatch = /\{[\s\S]*\}/.exec(res.text);
      if (jsonMatch) {
        const parsed = LlmIntentJsonSchema.safeParse(JSON.parse(jsonMatch[0]));
        if (parsed.success) {
          return {
            kind: parsed.data.tool === 'commit-wave' ? 'ATTACHED_MUTATE_CONFIRM' : 'ATTACHED_READ',
            tool: parsed.data.tool,
            input: parsed.data.input as Record<string, unknown>,
            routedBy: 'LLM_JSON',
          };
        }
      }
    }
  } catch {
    // Fallback cleanly to deterministic router
  }

  return det;
}

/**
 * Extracts a strict facts-only `FactSheetV1` from a deterministic MCP envelope (ZERO raw logs, ZERO emails, ZERO secrets).
 */
export function buildCaptainFactSheet(
  tool: CaptainAttachedAction,
  envelope: McpEnvelope<unknown>,
): FactSheetV1 {
  if (!envelope.ok) {
    return {
      v: 1,
      kind: 'CAPTAIN_PROSE',
      title: `Tool ${tool} error (${envelope.error.code})`,
      displayStrings: [],
      numbers: [],
      counts: {},
      ids: [envelope.requestId],
      facts: {
        tool,
        requestId: envelope.requestId,
        errorCode: envelope.error.code,
        errorMessage: envelope.error.message.slice(0, 350),
      },
    };
  }

  const data = (envelope.data ?? {}) as Record<string, unknown>;
  const ids = new Set<string>([envelope.requestId]);
  const numbers: number[] = [];
  const displayStrings: string[] = [];
  const counts: FactSheetV1['counts'] = {};
  const facts: FactSheetV1['facts'] = {
    tool,
    requestId: envelope.requestId,
  };

  if (tool === 'plan-wave') {
    if (typeof data.waveId === 'string') {
      ids.add(data.waveId);
      facts.waveId = data.waveId;
    }
    const retryObj = data.retry && typeof data.retry === 'object' ? (data.retry as Record<string, unknown>) : null;
    if (retryObj) {
      if (typeof retryObj.slotPath === 'string') {
        ids.add(retryObj.slotPath);
        facts.retrySlotPath = retryObj.slotPath;
      }
      if (typeof retryObj.serial === 'string') {
        ids.add(retryObj.serial);
        facts.retrySerial = retryObj.serial;
      }
      if (typeof retryObj.sourceCage === 'string') {
        ids.add(retryObj.sourceCage);
        facts.retrySourceCage = retryObj.sourceCage;
      }
      if (typeof retryObj.etaMin === 'number') numbers.push(retryObj.etaMin);
      if (typeof retryObj.assignKind === 'string') facts.retryAssignKind = retryObj.assignKind;
    }
    const assigns = Array.isArray(data.assignments) ? (data.assignments as Array<Record<string, unknown>>) : [];
    const blocked = Array.isArray(data.blockedBays) ? (data.blockedBays as Array<Record<string, unknown>>) : [];
    counts.assignments = assigns.length;
    counts.blockedBays = blocked.length;
    for (const a of assigns.slice(0, 20)) {
      if (typeof a.slotPath === 'string') ids.add(a.slotPath);
      if (typeof a.serial === 'string') ids.add(a.serial);
      if (typeof a.sourceCage === 'string') ids.add(a.sourceCage);
    }
    const cert = (data.certificate ?? {}) as Record<string, unknown>;
    if (typeof cert.maxViolation === 'number') numbers.push(cert.maxViolation);
    if (typeof cert.residualArcsChecked === 'number') numbers.push(cert.residualArcsChecked);
    facts.certificateVerified = Boolean(cert.verified);
    facts.maxViolation = typeof cert.maxViolation === 'number' ? cert.maxViolation : 0;
    const opt = (data.optimal ?? {}) as Record<string, unknown>;
    const greedy = (data.greedy ?? {}) as Record<string, unknown>;
    const savings = (data.savings ?? {}) as Record<string, unknown>;
    if (typeof opt.display === 'string') displayStrings.push(opt.display);
    if (typeof savings.objectiveCents === 'number') {
      const objDollars = (savings.objectiveCents / 100).toFixed(2);
      numbers.push(Number(objDollars));
      displayStrings.push(`$${Number(objDollars).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
      facts.objectiveSavingsUsd = Number(objDollars);
    }
    if (typeof savings.cashCents === 'number') {
      const cashDollars = (savings.cashCents / 100).toFixed(2);
      numbers.push(Number(cashDollars));
      displayStrings.push(`$${Number(cashDollars).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
      facts.cashSavingsUsd = Number(cashDollars);
    }
    if (typeof greedy.baselineLabel === 'string') {
      facts.greedyBaseline = greedy.baselineLabel.slice(0, 200);
    }
    const imp = (data.impact ?? {}) as Record<string, unknown>;
    if (typeof imp.displayHeadline === 'string') {
      const headline = imp.displayHeadline.slice(0, 200);
      displayStrings.push(headline);
      facts.impactHeadline = headline;
    }
  } else if (tool === 'where-is-serial') {
    if (typeof data.serial === 'string') {
      ids.add(data.serial);
      facts.serial = data.serial;
    }
    if (typeof data.state === 'string') facts.state = data.state;
    if (typeof data.location === 'string') facts.location = data.location;
    const lot = (data.lot ?? {}) as Record<string, unknown>;
    if (typeof lot.id === 'string') ids.add(lot.id);
    if (typeof lot.kOverN === 'string') displayStrings.push(lot.kOverN);
    if (typeof lot.ci95 === 'string') displayStrings.push(lot.ci95);
    const lineage = (data.lineage ?? {}) as Record<string, unknown>;
    if (typeof lineage.id === 'string') {
      ids.add(lineage.id);
      facts.lineageId = lineage.id;
    }
    if (typeof lineage.lemonLevel === 'number') {
      numbers.push(lineage.lemonLevel);
      facts.lemonLevel = lineage.lemonLevel;
    }
    if (typeof lineage.rmaCount365d === 'number') {
      numbers.push(lineage.rmaCount365d);
      facts.rmaCount365d = lineage.rmaCount365d;
    }
    const bay = (data.bay ?? {}) as Record<string, unknown>;
    if (typeof bay.state === 'string') facts.bayState = bay.state;
    if (typeof bay.distinctFailedCards === 'number') {
      numbers.push(bay.distinctFailedCards);
      facts.bayDistinctFailedCards = bay.distinctFailedCards;
    }
    const chain = (data.chain ?? {}) as Record<string, unknown>;
    if (typeof chain.verifiedLegs === 'number') numbers.push(chain.verifiedLegs);
    if (typeof chain.headSeq === 'number') numbers.push(chain.headSeq);
    if (typeof chain.signature === 'string') facts.chainSignature = chain.signature;
  } else if (tool === 'lot-health') {
    const rawLots = Array.isArray(data.lots) ? (data.lots as Array<Record<string, unknown>>) : [];
    const statusPriority = (st: unknown): number =>
      st === 'QUARANTINED' ? 0 : st === 'WATCH' ? 1 : st === 'RELEASED_OVERRIDE' ? 2 : 3;
    const lots = rawLots.slice().sort((a, b) => {
      const pa = statusPriority(a.status);
      const pb = statusPriority(b.status);
      if (pa !== pb) return pa - pb;
      return Number(b.pMeanPpm ?? 0) - Number(a.pMeanPpm ?? 0);
    });
    const rule = (data.rule && typeof data.rule === 'object' ? data.rule : {}) as Record<string, unknown>;
    const theta = typeof rule.theta === 'number' && Number.isFinite(rule.theta) ? rule.theta : LOT_THETA;
    const nMin = typeof rule.nMin === 'number' && Number.isFinite(rule.nMin) ? rule.nMin : LOT_N_MIN;
    const alpha0 = typeof rule.alpha0 === 'number' && Number.isFinite(rule.alpha0) ? rule.alpha0 : LOT_ALPHA_0;
    const beta0 = typeof rule.beta0 === 'number' && Number.isFinite(rule.beta0) ? rule.beta0 : LOT_BETA_0;
    const thetaPct = Number((theta * 100).toFixed(1));
    const thetaStr = `${thetaPct.toFixed(1)}%`;

    counts.slots = lots.length;
    facts.lotCount = lots.length;
    facts.quarantineThresholdPct = thetaPct;
    facts.minSampleSize = nMin;
    facts.quarantineRule = `n_eff >= ${nMin} and lower 95% CrI > ${thetaStr} (Beta-Binomial prior alpha0=${alpha0}, beta0=${beta0})`;
    numbers.push(lots.length, thetaPct, nMin, 95, alpha0, beta0);
    displayStrings.push(thetaStr, '95%');

    const quarantinedIds: string[] = [];
    const watchIds: string[] = [];

    for (const l of lots.slice(0, 15)) {
      const lotId = typeof l.lotId === 'string' ? l.lotId : '';
      const sku = typeof l.sku === 'string' ? l.sku : '';
      const status = typeof l.status === 'string' ? l.status : 'OK';
      if (lotId) ids.add(lotId);
      if (sku) ids.add(sku);
      if (status === 'QUARANTINED' && lotId) quarantinedIds.push(lotId);
      if (status === 'WATCH' && lotId) watchIds.push(lotId);

      const k = typeof l.k === 'number' ? l.k : 0;
      const nEff = typeof l.nEff === 'number' ? l.nEff : 0;
      numbers.push(k, nEff);
      displayStrings.push(`${k}/${nEff}`);

      const hasPpm = typeof l.pMeanPpm === 'number' && typeof l.pLoPpm === 'number' && typeof l.pHiPpm === 'number';
      if (hasPpm) {
        const meanPct = Number((Number(l.pMeanPpm) / 10_000).toFixed(1));
        const loPct = Number((Number(l.pLoPpm) / 10_000).toFixed(1));
        const hiPct = Number((Number(l.pHiPpm) / 10_000).toFixed(1));
        numbers.push(meanPct, loPct, hiPct);
        displayStrings.push(`${meanPct.toFixed(1)}%`, `${loPct.toFixed(1)}%`, `${hiPct.toFixed(1)}%`);
        if (lotId) {
          facts[`lot_${lotId}`] =
            `${status}${sku ? ` (${sku})` : ''}: ${k}/${nEff} failed, mean ${meanPct.toFixed(1)}%, 95% CrI ${loPct.toFixed(1)}%-${hiPct.toFixed(1)}%`.slice(
              0,
              400,
            );
        }
      } else if (typeof l.display === 'string') {
        displayStrings.push(l.display.slice(0, 64));
        if (lotId) {
          facts[`lot_${lotId}`] = `${status}${sku ? ` (${sku})` : ''}: ${l.display}`.slice(0, 400);
        }
      }
    }

    numbers.push(quarantinedIds.length, watchIds.length);
    facts.quarantinedCount = quarantinedIds.length;
    facts.quarantinedLots = quarantinedIds.length > 0 ? quarantinedIds.join(', ') : 'none';
    facts.watchLots = watchIds.length > 0 ? watchIds.join(', ') : 'none';
  } else if (tool === 'parse-nvidia-log') {
    const sigs = Array.isArray(data.signals) ? (data.signals as Array<Record<string, unknown>>) : [];
    counts.faults = sigs.length;
    facts.parsedSignals = sigs.length;
    for (const s of sigs.slice(0, 20)) {
      if (typeof s.signalCode === 'string') ids.add(s.signalCode);
      if (typeof s.axis === 'string' && !facts.primaryAxis) facts.primaryAxis = s.axis;
      if (typeof s.policy === 'string' && !facts.primaryPolicy) facts.primaryPolicy = s.policy;
      const res = (s.resolution ?? {}) as Record<string, unknown>;
      if (typeof res.slotPath === 'string') ids.add(res.slotPath);
      if (typeof res.attributedSerial === 'string') ids.add(res.attributedSerial);
    }
  }

  return {
    v: 1,
    kind: 'CAPTAIN_PROSE',
    title: `Cage Captain — ${tool} (${envelope.requestId})`,
    displayStrings: [...new Set(displayStrings)],
    numbers: [...new Set(numbers)],
    counts,
    ids: [...ids],
    facts,
  };
}

export interface CaptainAskResult {
  intent: CaptainIntent;
  requiresConfirmation: boolean;
  tool: McpToolName;
  requestId?: string;
  markdown: string;
  source: 'LLM' | 'TEMPLATE_FALLBACK' | 'GUIDANCE';
  model: string;
  factsUsed: string[];
  confirmPayload?: Record<string, unknown>;
  envelope?: McpEnvelope<unknown>;
}

/**
 * Executes an in-app Cage Captain question (`05` §6.8, INV-10).
 */
export async function executeCaptainAsk(params: {
  db: DbClient;
  llm: LlmAdapter | null;
  question: string;
  executeMcpTool: (tool: McpToolName, input: Record<string, unknown>) => Promise<McpEnvelope<unknown>>;
}): Promise<CaptainAskResult> {
  const intent = await routeCaptainIntent(params.question, params.llm);

  if (intent.kind === 'UNATTACHED_GUIDANCE') {
    return {
      intent,
      requiresConfirmation: false,
      tool: intent.tool,
      markdown: intent.guidance ?? `Use MCP tool \`${intent.tool}\` directly.`,
      source: 'GUIDANCE',
      model: 'DETERMINISTIC_ROUTER',
      factsUsed: [intent.tool],
    };
  }

  if (intent.kind === 'ATTACHED_MUTATE_CONFIRM') {
    return {
      intent,
      requiresConfirmation: true,
      tool: 'commit-wave',
      markdown:
        '### Confirmation Required\n\n`commit-wave` claims faulted slots, reserves planned spares via per-cage custody blocks, and creates a JSM wave request. Confirm the wave ID and plan digest below to execute `commit-wave` as your Atlassian user.',
      source: 'GUIDANCE',
      model: 'DETERMINISTIC_ROUTER',
      factsUsed: ['commit-wave'],
      confirmPayload: intent.input ?? {},
    };
  }

  // Auto-execute READ tool via exact shared MCP handler
  const tool = intent.tool as CaptainAttachedAction;
  const envelope = await params.executeMcpTool(tool, intent.input ?? {});
  const factSheet = buildCaptainFactSheet(tool, envelope);
  const narrated = await generateGroundedNarration(params.db, params.llm, factSheet);

  return {
    intent,
    requiresConfirmation: false,
    tool,
    requestId: envelope.requestId,
    markdown: narrated.markdown,
    source: narrated.source,
    model: narrated.model,
    factsUsed: [...new Set([tool, ...factSheet.ids.slice(0, 9)])],
    envelope,
  };
}
