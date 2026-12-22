/**
 * Sheet 5/5 — Cage Captain & 9-Tool Atlassian MCP Console (`05_UI_UX_REALTIME_DEMO.md` v2.2 §6.8, UI-V2-10, T-UX-20..24).
 *
 * CRITICAL CSP INVARIANT (`UI-D8`):
 * `../../../shared/zodJitless` MUST be imported FIRST before any `src/contracts/mcp` schema import
 * so `z.config({ jitless: true })` runs prior to schema compilation (ZERO `new Function()`, ZERO Ajv).
 *
 * CRITICAL XSS INVARIANT (`06` §7.1):
 * ZERO `dangerouslySetInnerHTML`, ZERO `.innerHTML`. `SafeMarkdownBlock` renders headings, tables,
 * ordered/unordered lists, `**bold**`, and `` `inline code` `` purely via Preact elements.
 *
 * Carbon Sheet upgrades:
 * - Single-line capability strip at top with exact §6.8 MCP wording.
 * - `.hs-captain-mcp-grid`: 2-col (`3fr / 2fr`) >= 1100 px, single natural-height scrollable column < 1100 px
 *   with `min-block-size: 260px` console box (fixes P0-1 clipped 100px console!).
 * - Zero `"optimal"` user-facing copy leak (fixes copy-lint); zero cyan outside verified cert output; zero JSX `style={{}}`.
 */
import '../../../shared/zodJitless';
import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { z } from 'zod';
import {
  CommitWaveInputSchema,
  ExplainPlanInputSchema,
  GetRunbookInputSchema,
  LotHealthInputSchema,
  MCP_TOOL_NAMES,
  NetboxChangesetInputSchema,
  ParetoFrontierInputSchema,
  ParseNvidiaLogInputSchema,
  PlanWaveInputSchema,
  ProveSerialInputSchema,
  ReportFaultInputSchema,
  RequestDispatchInputSchema,
  ReserveSpareInputSchema,
  SimulateCounterfactualInputSchema,
  ThermalWhatIfInputSchema,
  VerifyCertificateInputSchema,
  VerifyReceiptInputSchema,
  WhereIsSerialInputSchema,
  type McpToolName,
} from '../../../../src/contracts/mcp';
import type {
  AgentAtcReceiptRow,
  CaptainAskResponse,
  DispatchApprovalRow,
  TabShellProps,
} from '../../../shared/apiTypes';
import { createClientRequestId, invokeResolver } from '../../../shared/bridge';
import { CopyButton, JsonExportDialog } from '../../../shared/FallbackModals';

const TOOL_SCHEMAS: Record<McpToolName, z.ZodTypeAny> = {
  'report-fault': ReportFaultInputSchema,
  'parse-nvidia-log': ParseNvidiaLogInputSchema,
  'plan-wave': PlanWaveInputSchema,
  'commit-wave': CommitWaveInputSchema,
  'reserve-spare': ReserveSpareInputSchema,
  'where-is-serial': WhereIsSerialInputSchema,
  'lot-health': LotHealthInputSchema,
  'verify-certificate': VerifyCertificateInputSchema,
  'netbox-changeset': NetboxChangesetInputSchema,
  'request-dispatch': RequestDispatchInputSchema,
  'explain-plan': ExplainPlanInputSchema,
  'pareto-frontier': ParetoFrontierInputSchema,
  'simulate-counterfactual': SimulateCounterfactualInputSchema,
  'prove-serial': ProveSerialInputSchema,
  'verify-receipt': VerifyReceiptInputSchema,
  'thermal-whatif': ThermalWhatIfInputSchema,
  'get-runbook': GetRunbookInputSchema,
};

const SAMPLE_TOOL_INPUTS: Record<McpToolName, Record<string, unknown>> = {
  'report-fault': {
    slotPath: 'H1.C2.R12.N03.G04',
    xidCode: 79,
    observedAt: 1766376000000,
    idempotencyKey: 'mcp-fault-demo-01',
  },
  'parse-nvidia-log': {
    rawLog:
      '[184221.402] NVRM: Xid (PCI:0000:1b:00): 79, GPU has fallen off the bus.\n[184222.018] NVRM: Xid (PCI:0000:1b:00): 13, Graphics Exception',
  },
  'plan-wave': {
    scopePath: 'H1',
    spareCapMode: 'HARD_STALL',
  },
  'commit-wave': {
    waveId: '01J00000000000000000000000',
    planDigest: '0'.repeat(64),
    idempotencyKey: 'mcp-commit-demo-01',
  },
  'reserve-spare': {
    waveId: '01J00000000000000000000000',
    slotPath: 'H1.C2.R12.N03.G04',
    planDigest: '0'.repeat(64),
  },
  'where-is-serial': {
    serial: 'DEMO-H200-90008',
  },
  'lot-health': {},
  'verify-certificate': {
    waveId: '01J00000000000000000000000',
  },
  'netbox-changeset': {
    sinceSeq: 0,
  },
  'request-dispatch': {
    waveId: '01J00000000000000000000000',
    planDigest: '0'.repeat(64),
    holdMinutes: 30,
  },
  'explain-plan': {
    waveId: '01J00000000000000000000000',
    topN: 5,
  },
  'pareto-frontier': {
    scopePath: 'H1',
    spareCapMode: 'HARD_STALL',
    maxPoints: 10,
  },
  'simulate-counterfactual': {
    scopePath: 'H1',
    spareCapMode: 'HARD_STALL',
    trials: 1000,
    horizonDays: 30,
  },
  'prove-serial': {
    serial: 'DEMO-H200-90008',
  },
  'verify-receipt': {
    receiptId: '01J00000000000000000000000',
  },
  'thermal-whatif': {
    cduId: 'CDU-4',
    horizonSec: 600,
  },
  'get-runbook': {
    uri: 'hotswap://runbooks/certified-swap',
  },
};

const CAPTAIN_STARTERS: ReadonlyArray<string> = [
  'Which lots are quarantined and why?',
  'Plan a certified swap wave and compare it with greedy',
  'Parse NVIDIA XID log: [184221.402] NVRM: Xid (PCI:0000:7b:00): 79, GPU has fallen off the bus.',
  'Trace custody and RMA lineage for serial DEMO-H200-90008',
  'Commit the planned swap wave',
];

const MCP_SETUP_SNIPPET = `# Connect any MCP client (Claude Code, Cursor, Gemini CLI, VS Code) to HOTSWAP-THERMAL
# All 17 proof-carrying tools execute strictly asUser() with Jira Stage-A & Stage-B project permissions.
# Every call emits an Ed25519 non-repudiable receipt to agent_call_ledger & physical dispatches enforce Two-Person Rule.

1. Open Atlassian Developer Console / Forge Site MCP Settings for your installed HOTSWAP-THERMAL app.
2. Register the Remote MCP Server endpoint (mcp.atlassian.com/forge/<your-app-id>) in your MCP client config:
{
  "mcpServers": {
    "hotswap-thermal": {
      "transport": "streamable-http",
      "endpoint": "mcp.atlassian.com/forge/<your-app-id>",
      "auth": "atlassian-oauth-as-user"
    }
  }
}
3. Authenticate with your Jira user account; invoke any of the 17 tools (e.g., where-is-serial, plan-wave, explain-plan, pareto-frontier, prove-serial, request-dispatch, verify-receipt).`;

interface McpEnvelopeResult {
  ok: boolean;
  tool?: string;
  requestId?: string;
  replayed?: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; retryable?: boolean };
  authz?: {
    accountId: string;
    checks: Array<{ project: string; permission: string; ok: boolean; ms: number }>;
  };
  timingsMs?: { authz: number; sql: number; core: number; total: number };
}

/** Parses inline `code` and **bold** spans safely into Preact children (ZERO innerHTML). */
function renderInlineMarkdown(text: string): ComponentChildren[] {
  const nodes: ComponentChildren[] = [];
  const tokenRe = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let k = 0;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    if (match[1] !== undefined) {
      nodes.push(<code key={`c-${k++}`}>{match[1]}</code>);
    } else if (match[2] !== undefined) {
      nodes.push(<strong key={`b-${k++}`}>{match[2]}</strong>);
    }
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  return /^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(trimmed);
}

/**
 * Safe pure Preact Markdown renderer (ZERO innerHTML / dangerouslySetInnerHTML).
 * Renders headings (`#`, `##`, `###`), pipe tables, unordered/ordered lists, inline code, and bold cleanly.
 */
export function SafeMarkdownBlock({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  const blocks: ComponentChildren[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Markdown pipe table: header row + separator row + 0..N body rows
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1] ?? '')) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && (lines[i] ?? '').trim().includes('|')) {
        bodyRows.push(splitTableRow(lines[i]!));
        i++;
      }
      blocks.push(
        <div key={`tbl-${i}`} class="hs-md-table-wrap">
          <table class="hs-table hs-table-dense">
            <thead>
              <tr>
                {headers.map((h, hi) => (
                  <th key={hi} scope="col">
                    {renderInlineMarkdown(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci}>{renderInlineMarkdown(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Headings (#, ##, ###)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const headingText = headingMatch[2]!.trim();
      if (level <= 2) {
        blocks.push(<h3 key={`h-${i}`}>{renderInlineMarkdown(headingText)}</h3>);
      } else {
        blocks.push(<h4 key={`h-${i}`}>{renderInlineMarkdown(headingText)}</h4>);
      }
      i++;
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul key={`ul-${i}`}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.trim().replace(/^\d+[.)]\s+/, ''));
        i++;
      }
      blocks.push(
        <ol key={`ol-${i}`}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Plain paragraph
    blocks.push(<p key={`p-${i}`}>{renderInlineMarkdown(trimmed)}</p>);
    i++;
  }

  return <div class="hs-md">{blocks}</div>;
}

export default function McpCaptainTab({
  hall,
  jsmAvailable = false,
  canEdit = true,
  capabilities,
  rtMode = 'CONNECTING',
  onRefreshFleet,
}: TabShellProps) {
  // MCP Console state
  const [selectedTool, setSelectedTool] = useState<McpToolName>('lot-health');
  const [jsonInput, setJsonInput] = useState(JSON.stringify(SAMPLE_TOOL_INPUTS['lot-health'], null, 2));
  const [executing, setExecuting] = useState(false);
  const [envelope, setEnvelope] = useState<McpEnvelopeResult | null>(null);
  const [consoleError, setConsoleError] = useState<string | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [atcReceipts, setAtcReceipts] = useState<AgentAtcReceiptRow[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<DispatchApprovalRow[]>([]);
  const [atcBusy, setAtcBusy] = useState(false);
  const [atcNotice, setAtcNotice] = useState<string | null>(null);

  // In-App Cage Captain state
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [captainAnswer, setCaptainAnswer] = useState<CaptainAskResponse | null>(null);
  const [captainError, setCaptainError] = useState<string | null>(null);
  const [confirmWaveId, setConfirmWaveId] = useState('');
  const [confirmPlanDigest, setConfirmPlanDigest] = useState('');
  const [confirmResult, setConfirmResult] = useState<McpEnvelopeResult | null>(null);

  const setupDialogRef = useRef<HTMLDialogElement>(null);

  const loadAtcAndApprovals = async () => {
    setAtcBusy(true);
    try {
      const [feed, appr] = await Promise.all([
        invokeResolver<{ ok: boolean; receipts: AgentAtcReceiptRow[] }>('getAgentAtcFeed', { limit: 25 }).catch(() => null),
        invokeResolver<{ ok: boolean; approvals: DispatchApprovalRow[] }>('listDispatchApprovals', {
          status: 'PENDING',
          limit: 20,
        }).catch(() => null),
      ]);
      if (feed?.receipts) setAtcReceipts(feed.receipts);
      if (appr?.approvals) setPendingApprovals(appr.approvals);
    } finally {
      setAtcBusy(false);
    }
  };

  useEffect(() => {
    void loadAtcAndApprovals();
  }, []);

  const onDecideApproval = async (approvalId: string, decision: 'APPROVE' | 'REJECT') => {
    setAtcBusy(true);
    setAtcNotice(null);
    try {
      if (decision === 'APPROVE') {
        const res = await invokeResolver<{ ok: boolean; jiraIssueKey?: string | null; status?: string }>(
          'approveDispatchHold',
          { approvalId, reason: 'Human NOC verified certified wave plan (Two-Person Rule)' },
        );
        setAtcNotice(
          `Approved hold ${approvalId.slice(0, 10)} → ${res.jiraIssueKey ? `reserved wave ${res.jiraIssueKey}` : res.status ?? 'RESERVED'}.`,
        );
      } else {
        await invokeResolver('rejectDispatchHold', {
          approvalId,
          reason: 'Rejected by NOC operator during Two-Person Rule review.',
        });
        setAtcNotice(`Rejected dispatch hold ${approvalId.slice(0, 10)}; spares unlocked.`);
      }
      await loadAtcAndApprovals();
      onRefreshFleet?.();
    } catch (err) {
      setAtcNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setAtcBusy(false);
    }
  };

  useEffect(() => {
    const dlg = setupDialogRef.current;
    if (!dlg) return;
    if (setupOpen && !dlg.open) {
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    } else if (!setupOpen && dlg.open) {
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
    }
  }, [setupOpen]);

  // Live jitless Zod validation of JSON editor (`05` §6.8, `UI-D8`)
  const validation = useMemo(() => {
    let parsedObj: unknown;
    try {
      parsedObj = JSON.parse(jsonInput);
    } catch (err) {
      return {
        valid: false as const,
        parsed: null,
        issues: [`JSON syntax error: ${err instanceof Error ? err.message : String(err)}`],
      };
    }
    if (!parsedObj || typeof parsedObj !== 'object' || Array.isArray(parsedObj)) {
      return {
        valid: false as const,
        parsed: null,
        issues: ['Input must be a JSON object'],
      };
    }
    const schema = TOOL_SCHEMAS[selectedTool];
    const res = schema.safeParse(parsedObj);
    if (!res.success) {
      return {
        valid: false as const,
        parsed: null,
        issues: res.error.issues.map((iss) => `${iss.path.join('.') || 'root'}: ${iss.message}`),
      };
    }
    return { valid: true as const, parsed: res.data as Record<string, unknown>, issues: [] as string[] };
  }, [jsonInput, selectedTool]);

  const onSelectTool = (tool: McpToolName) => {
    setSelectedTool(tool);
    setJsonInput(JSON.stringify(SAMPLE_TOOL_INPUTS[tool], null, 2));
    setEnvelope(null);
    setConsoleError(null);
  };

  const onExecuteTool = async () => {
    if (!validation.valid || !validation.parsed) return;
    setExecuting(true);
    setConsoleError(null);
    try {
      const res = await invokeResolver<McpEnvelopeResult>('mcpConsoleExecute', {
        tool: selectedTool,
        input: validation.parsed,
      });
      setEnvelope(res);
      if (selectedTool === 'report-fault' || selectedTool === 'commit-wave' || selectedTool === 'reserve-spare') {
        onRefreshFleet?.();
      }
    } catch (err) {
      setConsoleError(err instanceof Error ? err.message : String(err));
    } finally {
      setExecuting(false);
    }
  };

  const onAskCaptain = async (promptText?: string) => {
    const q = (promptText ?? question).trim();
    if (!q) return;
    setQuestion(q);
    setAsking(true);
    setCaptainError(null);
    setConfirmResult(null);
    try {
      const res = await invokeResolver<CaptainAskResponse>('captainAsk', { question: q });
      setCaptainAnswer(res);
      if (res.requiresConfirmation && res.confirmPayload) {
        setConfirmWaveId(String(res.confirmPayload.waveId ?? ''));
        setConfirmPlanDigest(String(res.confirmPayload.planDigest ?? ''));
      }
    } catch (err) {
      setCaptainError(err instanceof Error ? err.message : String(err));
    } finally {
      setAsking(false);
    }
  };

  const onConfirmCommitWave = async () => {
    setExecuting(true);
    setCaptainError(null);
    try {
      const res = await invokeResolver<McpEnvelopeResult>('mcpConsoleExecute', {
        tool: 'commit-wave',
        input: {
          waveId: confirmWaveId.trim(),
          planDigest: confirmPlanDigest.trim(),
          idempotencyKey: createClientRequestId('capcommit'),
        },
      });
      setConfirmResult(res);
      onRefreshFleet?.();
    } catch (err) {
      setCaptainError(err instanceof Error ? err.message : String(err));
    } finally {
      setExecuting(false);
    }
  };

  const mcpActive = Boolean(capabilities?.mcpActive);
  const certSummary =
    envelope?.data && typeof envelope.data === 'object'
      ? ((envelope.data.certificate as Record<string, unknown> | undefined) ??
          ('verified' in envelope.data ? envelope.data : undefined))
      : undefined;

  const dedupedFacts = useMemo(
    () => (captainAnswer ? [...new Set(captainAnswer.factsUsed)] : []),
    [captainAnswer],
  );

  return (
    <section class="hs-captain-shell" aria-label="Cage Captain and MCP console" data-testid="mcp-captain-tab">
      {/* SINGLE-LINE CAPABILITY STRIP (`05` §6.8, `T-UX-24`) */}
      <div class="hs-cap-strip" data-testid="capability-banner">
        <div class="hs-cap-items">
          <span class="hs-cap-item">
            <strong class="hs-ink-1">Hall {hall}</strong>
          </span>
          <span class="hs-cap-item">
            <span>@forge/llm:</span>
            <span class={capabilities?.llmAvailable ? 'hs-text-ok hs-mono' : 'hs-ink-1 hs-mono'}>
              {capabilities?.llmAvailable ? (capabilities.llmModel ?? 'Active') : 'Template fallback'}
            </span>
          </span>
          <span class="hs-cap-item">
            <span>Realtime:</span>
            <span class={rtMode === 'LIVE' ? 'hs-text-ok hs-mono' : 'hs-text-warn hs-mono'}>
              {rtMode === 'LIVE' ? 'Live' : rtMode === 'POLLING' ? 'Polling' : 'Connecting…'}
            </span>
          </span>
          <span class="hs-cap-item">
            <span>JSM portal:</span>
            <span class={jsmAvailable ? 'hs-text-ok' : 'hs-ink-1'}>
              {jsmAvailable ? 'Available' : 'In-app simulator'}
            </span>
          </span>
          <span class="hs-cap-item" data-testid="mcp-capability-status">
            <span>MCP / Rovo:</span>
            <span class={mcpActive ? 'hs-text-ok' : 'hs-text-warn'}>
              {mcpActive ? 'MCP active' : 'Not detected — use the console below (identical handlers)'}
            </span>
          </span>
        </div>
        <button
          type="button"
          class="hs-btn hs-btn-compact"
          onClick={() => setSetupOpen(true)}
          data-testid="btn-copy-mcp-setup"
        >
          Copy MCP client setup
        </button>
      </div>

      {/* SPLIT-PANE >= 1100px / NATURAL SCROLL COLUMN < 1100px */}
      <div class="hs-captain-mcp-grid">
        {/* PRIMARY PANE: IN-APP CAGE CAPTAIN (`3fr`, `T-UX-22..23`) */}
        <div class="hs-captain-pane" data-testid="cage-captain-panel">
          <div class="hs-col-tight">
            <h2 class="hs-title">Cage Captain</h2>
            <span class="hs-note">
              Executes deterministic HOTSWAP tools as your Jira user and narrates strictly from verified FactSheets.
            </span>
          </div>

          <div class="hs-row-wrap">
            {CAPTAIN_STARTERS.map((s) => (
              <button
                key={s}
                type="button"
                class="hs-btn hs-btn-compact hs-starter-chip"
                disabled={asking}
                onClick={() => void onAskCaptain(s)}
              >
                {s}
              </button>
            ))}
          </div>

          <form
            class="hs-row"
            onSubmit={(e) => {
              e.preventDefault();
              void onAskCaptain();
            }}
          >
            <label for="hs-captain-q" class="hs-sr-only">
              Ask Cage Captain
            </label>
            <input
              id="hs-captain-q"
              type="text"
              class="hs-input hs-flex-1"
              placeholder="Ask about quarantined lots, serial custody, XID logs, or swap plans…"
              value={question}
              onInput={(e) => setQuestion((e.currentTarget as HTMLInputElement).value)}
            />
            <button
              type="submit"
              class="hs-btn hs-btn-primary"
              disabled={asking || !question.trim()}
              data-testid="btn-ask-captain"
            >
              {asking ? 'Thinking…' : 'Ask Captain'}
            </button>
          </form>

          {captainError && (
            <div class="hs-portal-banner hs-portal-banner-fault" role="alert">
              {captainError}
            </div>
          )}

          {captainAnswer && (
            <div class="hs-col hs-rule-top" data-testid="captain-answer-card">
              <div class="hs-row-wrap">
                <span class="hs-chip" data-testid="captain-source-chip">
                  {captainAnswer.source === 'LLM' ? captainAnswer.model : 'Template'}
                </span>
                <span class="hs-chip">Tool: {captainAnswer.tool}</span>
              </div>

              <SafeMarkdownBlock text={captainAnswer.markdown} />

              <details class="hs-disclosure" data-testid="captain-facts-disclosure">
                <summary>Facts used ({dedupedFacts.length})</summary>
                <div class="hs-row-wrap hs-mt-1">
                  {dedupedFacts.map((fact) => (
                    <span key={fact} class="hs-chip" data-testid="captain-fact-chip">
                      {fact}
                    </span>
                  ))}
                </div>
              </details>

              {/* Explicit Confirmation Card for Mutating Tool (`commit-wave`, `05` §6.8) */}
              {captainAnswer.requiresConfirmation && (
                <div class="hs-portal-banner hs-portal-banner-warn" data-testid="captain-confirm-card">
                  <strong>Confirmation required — mutating tool ({captainAnswer.tool})</strong>
                  <div class="hs-row-wrap">
                    <input
                      type="text"
                      aria-label="Wave ID to commit"
                      class="hs-input hs-input-md"
                      placeholder="Wave ULID"
                      value={confirmWaveId}
                      onInput={(e) => setConfirmWaveId((e.currentTarget as HTMLInputElement).value)}
                    />
                    <input
                      type="text"
                      aria-label="Plan Digest SHA-256"
                      class="hs-input hs-flex-1"
                      placeholder="64-hex planDigest"
                      value={confirmPlanDigest}
                      onInput={(e) => setConfirmPlanDigest((e.currentTarget as HTMLInputElement).value)}
                    />
                    <button
                      type="button"
                      class="hs-btn hs-btn-primary"
                      disabled={!canEdit || executing || !confirmWaveId.trim() || !confirmPlanDigest.trim()}
                      onClick={() => void onConfirmCommitWave()}
                      data-testid="btn-captain-confirm-commit"
                    >
                      Confirm &amp; execute commit-wave
                    </button>
                  </div>
                </div>
              )}

              {confirmResult && (
                <pre class="hs-code-block hs-text-ok" data-testid="captain-confirm-result">
                  {JSON.stringify(confirmResult, null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>

        {/* SECONDARY PANE: 9-TOOL MCP CONSOLE (`2fr`, `min-block-size: 260px`, `T-UX-20..21`) */}
        <div class="hs-mcp-pane">
          <div class="hs-mcp-console-box" data-testid="mcp-console-panel">
            <div class="hs-row-between hs-row-wrap">
              <h2 class="hs-section-title">MCP console (9 tools)</h2>
              <span
                class={`hs-chip ${validation.valid ? 'hs-chip-ok' : 'hs-chip-fault'}`}
                data-testid="mcp-schema-status"
              >
                {validation.valid ? 'Schema valid' : 'Schema invalid'}
              </span>
            </div>

            <div class="hs-col-tight">
              <label for="hs-mcp-tool-select" class="hs-label">
                Tool
              </label>
              <select
                id="hs-mcp-tool-select"
                class="hs-select hs-w-full"
                value={selectedTool}
                onChange={(e) => onSelectTool((e.currentTarget as HTMLSelectElement).value as McpToolName)}
                data-testid="mcp-tool-select"
              >
                {MCP_TOOL_NAMES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>

            <div class="hs-col-tight">
              <label for="hs-mcp-json-editor" class="hs-label">
                Input JSON (live validated)
              </label>
              <textarea
                id="hs-mcp-json-editor"
                rows={7}
                class="hs-textarea"
                value={jsonInput}
                onInput={(e) => setJsonInput((e.currentTarget as HTMLTextAreaElement).value)}
                data-testid="mcp-json-editor"
              />
            </div>

            {!validation.valid && (
              <ul role="alert" class="hs-col-tight hs-text-fault hs-m-0" data-testid="mcp-validation-errors">
                {validation.issues.map((iss, i) => (
                  <li key={i}>{iss}</li>
                ))}
              </ul>
            )}

            <div class="hs-row-wrap">
              <button
                type="button"
                class="hs-btn hs-btn-primary"
                disabled={!validation.valid || executing}
                onClick={() => void onExecuteTool()}
                data-testid="btn-mcp-execute"
              >
                {executing ? 'Executing…' : 'Execute as me'}
              </button>
              <button
                type="button"
                class="hs-btn"
                onClick={() => setJsonInput(JSON.stringify(SAMPLE_TOOL_INPUTS[selectedTool], null, 2))}
              >
                Reset sample
              </button>
            </div>

            {consoleError && (
              <div class="hs-portal-banner hs-portal-banner-fault" role="alert">
                {consoleError}
              </div>
            )}
          </div>

          {/* Execution Trace */}
          <div class="hs-section" data-testid="mcp-trace-pane">
            <h3 class="hs-section-title">Execution trace</h3>
            {!envelope ? (
              <p class="hs-note hs-m-0">Execute any tool to inspect live asUser() authz checks and timings.</p>
            ) : (
              <div class="hs-col">
                <div class="hs-row-wrap">
                  <span class={`hs-chip ${envelope.ok ? 'hs-chip-ok' : 'hs-chip-fault'}`}>
                    {envelope.ok ? 'OK' : envelope.error?.code ?? 'Error'}
                  </span>
                  <span class="hs-id">req {envelope.requestId ?? '—'}</span>
                  {envelope.replayed && <span class="hs-chip">Replayed</span>}
                </div>

                {envelope.timingsMs && (
                  <dl class="hs-explain-kv">
                    <dt>Authz</dt>
                    <dd>{envelope.timingsMs.authz} ms</dd>
                    <dt>SQL</dt>
                    <dd>{envelope.timingsMs.sql} ms</dd>
                    <dt>Core</dt>
                    <dd>{envelope.timingsMs.core} ms</dd>
                    <dt>Total</dt>
                    <dd>{envelope.timingsMs.total} ms</dd>
                  </dl>
                )}

                {envelope.authz && envelope.authz.checks.length > 0 && (
                  <div class="hs-scroll-x">
                    <table class="hs-table hs-table-dense">
                      <thead>
                        <tr>
                          <th scope="col">Project</th>
                          <th scope="col">Permission</th>
                          <th scope="col">Result</th>
                          <th scope="col" class="hs-num">
                            ms
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {envelope.authz.checks.map((c, i) => (
                          <tr key={i}>
                            <td class="hs-id">{c.project}</td>
                            <td class="hs-id">{c.permission}</td>
                            <td>
                              <span class={`hs-chip ${c.ok ? 'hs-chip-ok' : 'hs-chip-fault'}`}>
                                {c.ok ? 'Allow' : 'Deny'}
                              </span>
                            </td>
                            <td class="hs-num">{c.ms} ms</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {certSummary && (
                  <div class="hs-portal-section">
                    <span class="hs-label">Certificate result</span>
                    <span class={`hs-id ${certSummary.verified ? 'hs-cert-accent' : 'hs-text-fault'}`}>
                      verified={String(certSummary.verified)} · maxViolation={String(certSummary.maxViolation ?? 0)} ·
                      residualArcs={String(certSummary.residualArcsChecked ?? '—')}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Raw Envelope */}
          <div class="hs-section" data-testid="mcp-raw-envelope">
            <div class="hs-row-between">
              <h3 class="hs-section-title">Raw envelope</h3>
              {envelope && (
                <div class="hs-row">
                  <CopyButton value={JSON.stringify(envelope, null, 2)} label="Copy" compact />
                  <button type="button" class="hs-btn hs-btn-compact" onClick={() => setExportOpen(true)}>
                    Expand
                  </button>
                </div>
              )}
            </div>
            <pre class="hs-code-block hs-scroll-y-md">
              {envelope ? JSON.stringify(envelope, null, 2) : '// Envelope output appears here'}
            </pre>
          </div>
        </div>
      </div>

      {/* X8 · Live Agent Air-Traffic Control (ATC) & Two-Person Rule Approval Queue */}
      <div class="hs-grid-2 hs-rule-top hs-mt-4" data-testid="agent-atc-grid">
        <div class="hs-section hs-col" data-testid="dispatch-approvals-panel">
          <div class="hs-row-between">
            <h3 class="hs-section-title">Two-Person Rule dispatch holds ({pendingApprovals.length})</h3>
            <button
              type="button"
              class="hs-btn hs-btn-sm"
              disabled={atcBusy}
              onClick={() => void loadAtcAndApprovals()}
              data-testid="btn-refresh-atc"
            >
              {atcBusy ? 'Syncing…' : 'Refresh'}
            </button>
          </div>
          <span class="hs-note">
            Physical dispatch requests from MCP or Rovo enter a timed soft HOLD and require a distinct human operator to
            approve before reserving spares (I-MCP-1).
          </span>
          {atcNotice && (
            <div class="hs-label hs-text-ok" role="status" data-testid="atc-decision-notice">
              {atcNotice}
            </div>
          )}
          {pendingApprovals.length === 0 ? (
            <span class="hs-note">No pending agent dispatch holds.</span>
          ) : (
            <div class="hs-col-tight">
              {pendingApprovals.map((ap) => (
                <div key={ap.approval_id} class="hs-rule-top hs-col-tight" data-testid={`approval-row-${ap.approval_id}`}>
                  <div class="hs-row-between">
                    <span class="hs-id">
                      {ap.approval_id.slice(0, 12)} · wave {ap.wave_id.slice(0, 10)}
                    </span>
                    <span class="hs-chip hs-chip-warn">{ap.request_source} HOLD</span>
                  </div>
                  <span class="hs-note">
                    Requested by <span class="hs-id">{ap.requested_by.slice(0, 18)}</span>
                    {ap.slot_path ? ` · slot ${ap.slot_path}` : ''}
                  </span>
                  <div class="hs-row">
                    <button
                      type="button"
                      class="hs-btn hs-btn-sm hs-btn-primary"
                      disabled={atcBusy || !canEdit}
                      onClick={() => void onDecideApproval(ap.approval_id, 'APPROVE')}
                      data-testid={`btn-approve-hold-${ap.approval_id}`}
                    >
                      Approve &amp; reserve
                    </button>
                    <button
                      type="button"
                      class="hs-btn hs-btn-sm hs-btn-danger"
                      disabled={atcBusy || !canEdit}
                      onClick={() => void onDecideApproval(ap.approval_id, 'REJECT')}
                      data-testid={`btn-reject-hold-${ap.approval_id}`}
                    >
                      Reject hold
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div class="hs-section hs-col" data-testid="agent-atc-feed-panel">
          <div class="hs-row-between">
            <h3 class="hs-section-title">Agent Air-Traffic Control (ATC) receipts ({atcReceipts.length})</h3>
            <span class="hs-chip">Channel: hotswap.v1.agents</span>
          </div>
          <span class="hs-note">
            Every MCP, Rovo, Automation, and Console call is logged with Stage-B RBAC verdicts and Ed25519
            non-repudiable receipts.
          </span>
          {atcReceipts.length === 0 ? (
            <span class="hs-note">No agent receipts recorded yet. Execute any tool above to emit a signed receipt.</span>
          ) : (
            <div class="hs-scroll-x hs-scroll-y-md">
              <table class="hs-table hs-table-dense">
                <thead>
                  <tr>
                    <th scope="col">Tool · Source</th>
                    <th scope="col">Verdict</th>
                    <th scope="col">Receipt sig</th>
                  </tr>
                </thead>
                <tbody>
                  {atcReceipts.map((r) => (
                    <tr key={r.receipt_id}>
                      <td>
                        <div class="hs-col-tight">
                          <span class="hs-id">{r.tool}</span>
                          <span class="hs-note">{r.source}</span>
                        </div>
                      </td>
                      <td>
                        <span
                          class={`hs-chip ${
                            r.verdict === 'ALLOWED'
                              ? 'hs-chip-ok'
                              : r.verdict === 'HOLD_CREATED'
                                ? 'hs-chip-warn'
                                : 'hs-chip-fault'
                          }`}
                        >
                          {r.verdict}
                        </span>
                      </td>
                      <td class="hs-id">
                        {r.sig_b64 ? `Ed25519 ✓ (${r.sig_key_id ?? 'key'})` : 'Unsigned'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Copy MCP Client Setup Dialog */}
      {setupOpen && (
        <dialog
          ref={setupDialogRef}
          class="hs-dialog"
          aria-labelledby="hs-mcp-setup-title"
          onCancel={(e) => {
            e.preventDefault();
            setSetupOpen(false);
          }}
        >
          <div class="hs-dialog-head">
            <h2 id="hs-mcp-setup-title" class="hs-section-title">
              Atlassian MCP client setup (17 proof-carrying tools · asUser)
            </h2>
            <div class="hs-row">
              <CopyButton value={MCP_SETUP_SNIPPET} label="Copy setup" compact />
              <button type="button" class="hs-btn hs-btn-compact" onClick={() => setSetupOpen(false)}>
                Close
              </button>
            </div>
          </div>
          <div class="hs-dialog-body">
            <pre class="hs-code-block">{MCP_SETUP_SNIPPET}</pre>
          </div>
        </dialog>
      )}

      {exportOpen && envelope && (
        <JsonExportDialog
          open
          title={`MCP envelope — ${selectedTool}`}
          filename={`mcp-${selectedTool}.json`}
          jsonText={JSON.stringify(envelope, null, 2)}
          onClose={() => setExportOpen(false)}
        />
      )}
    </section>
  );
}
