/**
 * Sheet 5/5 — 9-Tool MCP Console, In-App Cage Captain & Capability Banner (`05_UI_UX_REALTIME_DEMO.md` §6.8, T-UX-20..24).
 *
 * CRITICAL CSP INVARIANT (`UI-D8`):
 * `../../../shared/zodJitless` MUST be imported FIRST before any `src/contracts/mcp` schema import
 * so `z.config({ jitless: true })` runs prior to schema compilation (ZERO `new Function()` calls, ZERO Ajv).
 *
 * CRITICAL XSS INVARIANT (`06` §7.1):
 * ZERO `dangerouslySetInnerHTML`, ZERO `.innerHTML`. Captain markdown renders via safe Preact elements.
 */
import '../../../shared/zodJitless';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { z } from 'zod';
import {
  CommitWaveInputSchema,
  LotHealthInputSchema,
  MCP_TOOL_NAMES,
  NetboxChangesetInputSchema,
  ParseNvidiaLogInputSchema,
  PlanWaveInputSchema,
  ReportFaultInputSchema,
  ReserveSpareInputSchema,
  VerifyCertificateInputSchema,
  WhereIsSerialInputSchema,
  type McpToolName,
} from '../../../../src/contracts/mcp';
import type { CaptainAskResponse, TabShellProps } from '../../../shared/apiTypes';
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
};

const CAPTAIN_STARTERS: ReadonlyArray<string> = [
  'Parse NVIDIA XID log: [184221.402] NVRM: Xid (PCI:0000:7b:00): 79, GPU has fallen off the bus.',
  'Plan an optimal swap wave and compare it with greedy',
  'Trace custody and RMA lineage for serial DEMO-H200-90008',
];

const MCP_SETUP_SNIPPET = `# Connect any MCP client (Claude Code, Cursor, Gemini CLI, VS Code) to HOTSWAP-THERMAL
# All 9 tools execute strictly asUser() with Jira Stage-A & Stage-B project permissions.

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
3. Authenticate with your Jira user account; invoke any of the 9 tools (e.g., where-is-serial, plan-wave, netbox-changeset).`;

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

/** Safe pure Preact renderer for plain markdown text (ZERO innerHTML / dangerouslySetInnerHTML). */
function SafeMarkdownBlock({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', lineHeight: 1.5 }}>
      {lines.map((line, i) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={i} style={{ height: '4px' }} />;
        if (trimmed.startsWith('### ')) {
          return (
            <h4 key={i} class="hs-section-title" style={{ margin: '4px 0 0' }}>
              {trimmed.slice(4)}
            </h4>
          );
        }
        if (trimmed.startsWith('## ')) {
          return (
            <h3 key={i} class="hs-section-title" style={{ margin: '6px 0 0', color: 'var(--hs-optimal)' }}>
              {trimmed.slice(3)}
            </h3>
          );
        }
        if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
          return (
            <div key={i} style={{ paddingInlineStart: '12px' }}>
              • {trimmed.slice(2)}
            </div>
          );
        }
        return (
          <p key={i} style={{ margin: 0, color: 'var(--hs-text-1)' }}>
            {line}
          </p>
        );
      })}
    </div>
  );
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

  // In-App Cage Captain state
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [captainAnswer, setCaptainAnswer] = useState<CaptainAskResponse | null>(null);
  const [captainError, setCaptainError] = useState<string | null>(null);
  const [confirmWaveId, setConfirmWaveId] = useState('');
  const [confirmPlanDigest, setConfirmPlanDigest] = useState('');
  const [confirmResult, setConfirmResult] = useState<McpEnvelopeResult | null>(null);

  const setupDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = setupDialogRef.current;
    if (!dlg) return;
    if (setupOpen && !dlg.open) {
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    } else if (!setupOpen && dlg.open) {
      dlg.close();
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

  return (
    <section class="hs-tab-scroll" aria-label="MCP Console and Cage Captain" data-testid="mcp-captain-tab">
      {/* CAPABILITY BANNER (`05` §6.8, `T-UX-24`) */}
      <div class="hs-section" data-testid="capability-banner">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <div>
            <div class="hs-meta">SHEET 5/5 · ATLASSIAN MCP CONSOLE &amp; CAGE CAPTAIN · HALL {hall}</div>
            <div class="hs-mono" style={{ fontSize: '12px', fontWeight: 600 }}>
              9-Tool asUser() MCP Surface · Identical Handlers · Zero-Egress LLM
            </div>
          </div>
          <button type="button" class="hs-btn" onClick={() => setSetupOpen(true)} data-testid="btn-copy-mcp-setup">
            Copy MCP client setup
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '8px', marginTop: '8px' }}>
          <div class="hs-portal-section">
            <div class="hs-meta">@FORGE/LLM</div>
            <div class="hs-mono" style={{ fontSize: '11px', color: capabilities?.llmAvailable ? 'var(--hs-verified)' : 'var(--hs-text-2)' }}>
              {capabilities?.llmAvailable ? (capabilities.llmModel ?? 'Active') : 'Template fallback'}
            </div>
          </div>
          <div class="hs-portal-section">
            <div class="hs-meta">REALTIME</div>
            <div class="hs-mono" style={{ fontSize: '11px', color: rtMode === 'LIVE' ? 'var(--hs-verified)' : 'var(--hs-warn)' }}>
              {rtMode === 'LIVE' ? 'Live (hotswap.v1.fleet)' : rtMode === 'POLLING' ? 'Realtime: polling' : 'Connecting…'}
            </div>
          </div>
          <div class="hs-portal-section">
            <div class="hs-meta">JSM PORTAL</div>
            <div class="hs-mono" style={{ fontSize: '11px', color: jsmAvailable ? 'var(--hs-verified)' : 'var(--hs-warn)' }}>
              {jsmAvailable ? 'Available' : 'Unavailable (in-app simulator active)'}
            </div>
          </div>
          <div class="hs-portal-section" data-testid="mcp-capability-status">
            <div class="hs-meta">MCP / ROVO</div>
            <div class="hs-mono" style={{ fontSize: '11px', color: mcpActive ? 'var(--hs-verified)' : 'var(--hs-warn)' }}>
              {mcpActive ? 'MCP active' : 'Not detected — use the console below (identical handlers)'}
            </div>
          </div>
        </div>
      </div>

      {/* 9-TOOL MCP CONSOLE (`05` §6.8, `T-UX-20..21`) */}
      <div class="hs-tab-grid" style={{ padding: 0 }}>
        <div class="hs-section" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }} data-testid="mcp-console-panel">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
            <h2 class="hs-section-title" style={{ margin: 0 }}>
              9-TOOL MCP CONSOLE
            </h2>
            <span class={`hs-chip ${validation.valid ? 'hs-chip-ok' : 'hs-chip-fault'}`} data-testid="mcp-schema-status">
              {validation.valid ? 'SCHEMA VALID (JITLESS ZOD)' : 'SCHEMA INVALID'}
            </span>
          </div>

          <label for="hs-mcp-tool-select" class="hs-meta">
            SELECT MCP TOOL (9 TOOLS)
          </label>
          <select
            id="hs-mcp-tool-select"
            class="hs-input"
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

          <label for="hs-mcp-json-editor" class="hs-meta">
            TOOL INPUT JSON (LIVE VALIDATED)
          </label>
          <textarea
            id="hs-mcp-json-editor"
            rows={10}
            class="hs-input"
            style={{ width: '100%', lineHeight: 1.4 }}
            value={jsonInput}
            onInput={(e) => setJsonInput((e.currentTarget as HTMLTextAreaElement).value)}
            data-testid="mcp-json-editor"
          />

          {!validation.valid && (
            <ul
              role="alert"
              data-testid="mcp-validation-errors"
              style={{ margin: 0, paddingInlineStart: '16px', fontSize: '11px', color: 'var(--hs-fault)' }}
            >
              {validation.issues.map((iss, i) => (
                <li key={i}>{iss}</li>
              ))}
            </ul>
          )}

          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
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
              Reset Sample
            </button>
          </div>

          {consoleError && (
            <div class="hs-portal-banner hs-portal-banner-fault" role="alert">
              {consoleError}
            </div>
          )}
        </div>

        {/* TRACE PANE + RAW ENVELOPE PANE */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', minInlineSize: 0 }}>
          <div class="hs-section" data-testid="mcp-trace-pane">
            <h2 class="hs-section-title">EXECUTION TRACE (AUTHZ · SQL · CORE · CERTIFICATE)</h2>
            {!envelope ? (
              <div class="hs-meta">Execute any tool to inspect live asUser() authz checks and timings.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                  <span class={`hs-chip ${envelope.ok ? 'hs-chip-ok' : 'hs-chip-fault'}`}>
                    {envelope.ok ? 'OK' : envelope.error?.code ?? 'ERROR'}
                  </span>
                  <span class="hs-mono" style={{ fontSize: '11px' }}>
                    req: {envelope.requestId ?? '—'}
                  </span>
                  {envelope.replayed && <span class="hs-chip hs-chip-opt">REPLAYED</span>}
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
                  <table class="hs-table">
                    <thead>
                      <tr>
                        <th scope="col">Project</th>
                        <th scope="col">Permission</th>
                        <th scope="col">Result</th>
                        <th scope="col">ms</th>
                      </tr>
                    </thead>
                    <tbody>
                      {envelope.authz.checks.map((c, i) => (
                        <tr key={i}>
                          <td class="hs-mono">{c.project}</td>
                          <td class="hs-mono">{c.permission}</td>
                          <td>
                            <span class={`hs-chip ${c.ok ? 'hs-chip-ok' : 'hs-chip-fault'}`}>
                              {c.ok ? 'ALLOW' : 'DENY'}
                            </span>
                          </td>
                          <td class="hs-mono">{c.ms} ms</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}

                {certSummary && (
                  <div class="hs-portal-section">
                    <div class="hs-meta">CERTIFICATE RESULT</div>
                    <div class="hs-mono" style={{ fontSize: '11px', color: 'var(--hs-optimal)' }}>
                      verified={String(certSummary.verified)} · maxViolation={String(certSummary.maxViolation ?? 0)} ·
                      residualArcs={String(certSummary.residualArcsChecked ?? '—')}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div class="hs-section" data-testid="mcp-raw-envelope">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <h2 class="hs-section-title" style={{ margin: 0 }}>
                RAW ENVELOPE
              </h2>
              {envelope && (
                <div style={{ display: 'flex', gap: '6px' }}>
                  <CopyButton value={JSON.stringify(envelope, null, 2)} label="Copy Envelope" compact />
                  <button type="button" class="hs-btn" onClick={() => setExportOpen(true)}>
                    Expand
                  </button>
                </div>
              )}
            </div>
            <pre
              class="hs-mono"
              style={{
                margin: '6px 0 0',
                padding: '8px',
                background: 'var(--hs-bg-0)',
                border: '1px solid var(--hs-line)',
                fontSize: '11px',
                maxBlockSize: '210px',
                overflow: 'auto',
              }}
            >
              {envelope ? JSON.stringify(envelope, null, 2) : '// Envelope output appears here'}
            </pre>
          </div>
        </div>
      </div>

      {/* IN-APP CAGE CAPTAIN (`05` §6.8, `T-UX-22..23`) */}
      <div class="hs-section" data-testid="cage-captain-panel">
        <h2 class="hs-section-title">CAGE CAPTAIN (IN-APP DETERMINISTIC + @FORGE/LLM ASSISTANT)</h2>

        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
          {CAPTAIN_STARTERS.map((s) => (
            <button key={s} type="button" class="hs-btn" disabled={asking} onClick={() => void onAskCaptain(s)}>
              {s}
            </button>
          ))}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void onAskCaptain();
          }}
          style={{ display: 'flex', gap: '8px', alignItems: 'center' }}
        >
          <label for="hs-captain-q" class="visually-hidden">
            Ask Cage Captain
          </label>
          <input
            id="hs-captain-q"
            type="text"
            class="hs-input"
            style={{ flex: 1 }}
            placeholder="Ask Cage Captain (e.g. Check lot health, trace serial SN-H100-00001, or plan a swap wave)…"
            value={question}
            onInput={(e) => setQuestion((e.currentTarget as HTMLInputElement).value)}
          />
          <button type="submit" class="hs-btn hs-btn-primary" disabled={asking || !question.trim()} data-testid="btn-ask-captain">
            {asking ? 'Thinking…' : 'Ask Captain'}
          </button>
        </form>

        {captainError && (
          <div class="hs-portal-banner hs-portal-banner-fault" role="alert" style={{ marginTop: '8px' }}>
            {captainError}
          </div>
        )}

        {captainAnswer && (
          <div
            class="hs-portal-section"
            style={{ marginTop: '10px', gap: '10px' }}
            data-testid="captain-answer-card"
          >
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
              <span class="hs-chip hs-chip-opt" data-testid="captain-source-chip">
                {captainAnswer.source === 'LLM' ? captainAnswer.model : 'Template'}
              </span>
              <span class="hs-chip">TOOL: {captainAnswer.tool}</span>
              {captainAnswer.factsUsed.map((fact) => (
                <span key={fact} class="hs-chip" data-testid="captain-fact-chip">
                  Fact: {fact}
                </span>
              ))}
            </div>

            <SafeMarkdownBlock text={captainAnswer.markdown} />

            {/* Explicit Confirmation Card for Mutating Tool (`commit-wave`, `05` §6.8) */}
            {captainAnswer.requiresConfirmation && (
              <div class="hs-portal-banner hs-portal-banner-warn" data-testid="captain-confirm-card">
                <strong>Confirmation Required — Mutating Tool (`{captainAnswer.tool}`)</strong>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <input
                    type="text"
                    aria-label="Wave ID to commit"
                    class="hs-input"
                    placeholder="Wave ULID"
                    value={confirmWaveId}
                    onInput={(e) => setConfirmWaveId((e.currentTarget as HTMLInputElement).value)}
                  />
                  <input
                    type="text"
                    aria-label="Plan Digest SHA-256"
                    class="hs-input"
                    style={{ flex: 1, minInlineSize: '200px' }}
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
                    Confirm &amp; Execute commit-wave as me
                  </button>
                </div>
              </div>
            )}

            {confirmResult && (
              <pre
                class="hs-mono"
                style={{ margin: 0, fontSize: '11px', color: 'var(--hs-verified)' }}
                data-testid="captain-confirm-result"
              >
                {JSON.stringify(confirmResult, null, 2)}
              </pre>
            )}
          </div>
        )}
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
            <div id="hs-mcp-setup-title" class="hs-meta" style={{ color: 'var(--hs-text-1)' }}>
              ATLASSIAN MCP CLIENT SETUP (9 TOOLS · asUser())
            </div>
            <div style={{ display: 'flex', gap: '6px' }}>
              <CopyButton value={MCP_SETUP_SNIPPET} label="Copy Setup" />
              <button type="button" class="hs-btn" onClick={() => setSetupOpen(false)}>
                Close
              </button>
            </div>
          </div>
          <div class="hs-dialog-body">
            <pre class="hs-mono" style={{ margin: 0, fontSize: '11px', whiteSpace: 'pre-wrap' }}>
              {MCP_SETUP_SNIPPET}
            </pre>
          </div>
        </dialog>
      )}

      {exportOpen && envelope && (
        <JsonExportDialog
          open
          title={`MCP Envelope — ${selectedTool}`}
          filename={`mcp-${selectedTool}.json`}
          jsonText={JSON.stringify(envelope, null, 2)}
          onClose={() => setExportOpen(false)}
        />
      )}
    </section>
  );
}
