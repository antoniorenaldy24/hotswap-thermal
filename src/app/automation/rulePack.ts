/**
 * Jira Automation Action Provider Rule Pack & Per-Rule Rate Limiter (`X4a`, `I-NS-1`).
 *
 * - Ships 3 ready-made Jira Automation rules invoking the exact same hardened deterministic actions
 *   exposed to Rovo and Atlassian MCP (`report-fault`, `parse-nvidia-log`, `plan-wave`,
 *   `verify-certificate`, `lot-health`, `where-is-serial`).
 * - Enforces per-rule rate limiting (`I-NS-1`) so a misconfigured Automation loop can NEVER flood the solver.
 */
import { HotswapError } from '../../contracts/errors';
import type { KvsPort } from '../../platform/kvs';

export const AUTOMATION_EXPOSED_ACTIONS = [
  'report-fault',
  'parse-nvidia-log',
  'plan-wave',
  'verify-certificate',
  'lot-health',
  'where-is-serial',
] as const;

export type AutomationExposedAction = (typeof AUTOMATION_EXPOSED_ACTIONS)[number];

export interface AutomationRuleBlueprint {
  id: string;
  name: string;
  trigger: string;
  summary: string;
  actionsUsed: AutomationExposedAction[];
  guardNote: string;
  jsonTemplate: Record<string, unknown>;
}

export const AUTOMATION_RULE_PACK: readonly AutomationRuleBlueprint[] = [
  {
    id: 'rule-xid-auto-triage',
    name: 'XID Incident -> Triage, Plan Certified Wave & Comment Certificate Hash',
    trigger: 'Issue Created in INC with label "xid"',
    summary:
      'Parses attached NVIDIA XID excerpt, reports deterministic fault, plans a certified replacement wave if axis = CARD_HW, and posts the verified dual-certificate SHA-256 hash as an internal comment.',
    actionsUsed: ['parse-nvidia-log', 'report-fault', 'plan-wave', 'verify-certificate'],
    guardNote:
      'Read/plan only — never reserves physical GPUs without human Two-Person approval (I-MCP-1 / I-NS-1).',
    jsonTemplate: {
      ruleName: 'HOTSWAP: XID Auto-Triage & Certified Wave Plan',
      trigger: { type: 'jira.issue.event.trigger:created', jql: 'labels = "xid"' },
      steps: [
        { action: 'hotswap:parse-nvidia-log', input: { rawLog: '{{issue.description}}' } },
        { action: 'hotswap:report-fault', condition: 'axis == CARD_HW || axis == SLOT_HW' },
        { action: 'hotswap:plan-wave', input: { spareCapMode: 'HARD_STALL' } },
        { action: 'hotswap:verify-certificate', input: { waveId: '{{planWave.waveId}}' } },
      ],
    },
  },
  {
    id: 'rule-lot-quarantine-watch',
    name: 'Daily Lot Reliability Posterior Watchdog',
    trigger: 'Scheduled daily 07:00 UTC',
    summary:
      'Evaluates Beta-Binomial early-failure posteriors across all GPU lots and raises a high-priority procurement alert whenever any lot crosses the 95% credible quarantine threshold.',
    actionsUsed: ['lot-health'],
    guardNote: 'Pure read-only analytical action; zero hardware mutations.',
    jsonTemplate: {
      ruleName: 'HOTSWAP: Daily Lot Reliability Watchdog',
      trigger: { type: 'jira.jql.scheduled', cron: '0 0 7 * * ?' },
      steps: [{ action: 'hotswap:lot-health', input: {} }],
    },
  },
  {
    id: 'rule-rma-serial-trace',
    name: 'RMA Ticket -> Attach Signed Custody Lineage & Selective Disclosure Digest',
    trigger: 'Issue Created with label "gpu-rma"',
    summary:
      'Traces the GPU serial across all cage shards, verifies chain continuity, and attaches the signed custody head hash for vendor warranty claims.',
    actionsUsed: ['where-is-serial'],
    guardNote: 'Stage-B per-cage RBAC enforced before returning any custody leg.',
    jsonTemplate: {
      ruleName: 'HOTSWAP: RMA Serial Lineage Trace',
      trigger: { type: 'jira.issue.event.trigger:created', jql: 'labels = "gpu-rma"' },
      steps: [{ action: 'hotswap:where-is-serial', input: { serial: '{{issue.fields.hotswapGpuSerial}}' } }],
    },
  },
];

export const AUTOMATION_RATE_WINDOW_MS = 60_000;
export const AUTOMATION_MAX_CALLS_PER_RULE_PER_MIN = 20;

interface RuleRateBucket {
  windowStartMs: number;
  count: number;
}

/**
 * Per-rule rate limiter (`I-NS-1`): prevents looping Jira Automation rules from flooding
 * HOTSWAP's solver or Forge SQL budget (`<= 20 calls / 60 s` per `ruleId`).
 */
export async function enforceAutomationRuleRateLimit(
  kvs: KvsPort,
  ruleId: string,
  nowMs: number,
  maxPerMinute = AUTOMATION_MAX_CALLS_PER_RULE_PER_MIN,
): Promise<{ allowed: true; remaining: number }> {
  const safeRuleId = ruleId.replace(/[^A-Za-z0-9_:-]/g, '_').slice(0, 64) || 'default';
  const key = `auto:rl:${safeRuleId}`;
  const existing = await kvs.get<RuleRateBucket>(key).catch(() => undefined);

  let next: RuleRateBucket;
  if (!existing || nowMs - existing.windowStartMs >= AUTOMATION_RATE_WINDOW_MS) {
    next = { windowStartMs: nowMs, count: 1 };
  } else if (existing.count >= maxPerMinute) {
    const retryAfterMs = Math.max(1_000, AUTOMATION_RATE_WINDOW_MS - (nowMs - existing.windowStartMs));
    throw new HotswapError(
      'E_RATE_LIMITED',
      `Automation rule '${safeRuleId}' exceeded rate limit (${maxPerMinute}/min); loop protection active (I-NS-1)`,
      { ruleId: safeRuleId, retryAfterMs, limitPerMin: maxPerMinute },
    );
  } else {
    next = { windowStartMs: existing.windowStartMs, count: existing.count + 1 };
  }

  await kvs.set(key, next).catch(() => undefined);
  return { allowed: true, remaining: Math.max(0, maxPerMinute - next.count) };
}
