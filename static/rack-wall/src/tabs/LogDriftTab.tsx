/**
 * Sheet 4/5 — Logs, 3-Way Drift Radar & Signed NetBox Bridge (`05_UI_UX_REALTIME_DEMO.md` v2.2 §6.7, UI-V2-09).
 *
 * Carbon Sheet upgrades:
 * - Log Drop: sentence-case `Paste a GPU log` (no raw backticks), custom `.hs-file-label` file button (fixes P2-3),
 *   human-readable relative boot timestamp warning (fixes P2-3), clear "What this log will change" table with
 *   struck-through `APP_IGNORED`.
 * - Drift Radar: working `Run drift check` button calling existing `startDriftRun` + job poll (fixes P0-2);
 *   distinguishes never-run (`Drift check hasn't run yet.`), running, zero-drift, and findings cleanly;
 *   uses CSS variable tokens for donut & path swatches with `--hs-ink-1` verdict text (AA-safe on every row, ZERO cyan).
 * - Signed Bridge Viewer: clean sentence-case status, JQL copy, parts & deltas tables, zero JSX `style={{}}` props.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { DriftVerdict } from '../../../../src/contracts/enums';
import type { ParseResult, ParsedSignal, SignalV1 } from '../../../../src/contracts/signals';
import type { BridgeStateResponse, DriftRunResponse, TabShellProps } from '../../../shared/apiTypes';
import { createClientRequestId, invokeResolver } from '../../../shared/bridge';
import { CopyButton, JsonExportDialog } from '../../../shared/FallbackModals';

const SAMPLE_DMESG_XID = `[184221.402110] NVRM: Xid (PCI:0000:7b:00): 79, pid='<unknown>', name=<unknown>, GPU has fallen off the bus.
[184222.018944] NVRM: Xid (PCI:0000:7b:00): 13, pid=41982, name=pt_main_thread, Graphics Exception: ESR 0x404490=0x80000002`;

const SAMPLE_SMI_REMAP = `==============NVSMI LOG==============
Timestamp                                 : Tue Dec 22 04:12:08 2026
GPU 00000000:7B:00.0
    Product Name                          : NVIDIA H100 80GB HBM3
    Serial Number                         : 1652224001099
    Remapped Rows
        Correctable Error                 : 2
        Uncorrectable Error               : 8
        Pending                           : Yes
        Remapping Failure Occurred        : Yes`;

const SAMPLE_DCGM_DIAG = JSON.stringify(
  {
    'DCGM GPU Diagnostic': {
      version: '3.3.5',
      level: 3,
      test_categories: [
        {
          category: 'Stress',
          tests: [
            {
              name: 'Memory',
              results: [
                {
                  gpu_id: 3,
                  status: 'Fail',
                  info: 'Uncorrectable HBM3 SRAM ECC error during level 3 burn-in soak',
                },
              ],
            },
          ],
        },
      ],
    },
  },
  null,
  2,
);

const VERDICT_CSS_VAR: Record<string, string> = {
  CONVERGED: 'var(--hs-ink-3)',
  NETBOX_STALE: 'var(--hs-drift-stale)',
  UNRECORDED_SWAP: 'var(--hs-drift-unrecorded)',
  WALKDOWN_REQ: 'var(--hs-drift-walkdown)',
  CONFLICT_3WAY: 'var(--hs-drift-conflict)',
  CONVERGED_UNOBSERVED: 'var(--hs-drift-unobserved)',
  UNVERIFIED_DIVERGENCE: 'var(--hs-drift-conflict)',
  IN_FLIGHT: 'var(--hs-ink-3)',
};

const VERDICT_SWATCH_CLASS: Record<string, string> = {
  NETBOX_STALE: 'hs-drift-stale',
  UNRECORDED_SWAP: 'hs-drift-unrecorded',
  WALKDOWN_REQ: 'hs-drift-walkdown',
  CONFLICT_3WAY: 'hs-drift-conflict',
  CONVERGED_UNOBSERVED: 'hs-drift-unobserved',
  UNVERIFIED_DIVERGENCE: 'hs-drift-conflict',
};

function formatParserWarning(raw: string): string {
  if (/RELATIVE_BOOT_TS/i.test(raw) || /relative.*boot.*timestamp/i.test(raw)) {
    return 'Timestamps are relative to boot and no boot time was given, so ingest time was used.';
  }
  return raw;
}

function predictEffect(sig: ParsedSignal): string {
  if (sig.axis === 'APP_IGNORED') return 'App-class error. No hardware action.';
  if (sig.policy === 'RECORD_ONLY') return 'Recorded for audit only (no slot state change).';
  if (sig.policy === 'WARN') return 'Sets slot to Warn (24h TTL · monitors occupancy-scoped XID 63).';
  if (sig.axis === 'SLOT_HW') return 'Sets slot to Faulted; quarantines bay if 2nd distinct card in 30d.';
  return 'Sets slot to Faulted; updates card-suspect and Beta-Binomial lot posterior.';
}

function formatRunClock(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return 'just now';
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return new Date(ms).toISOString().slice(11, 16);
  }
}

export default function LogDriftTab({
  hall,
  canEdit = true,
  onNavigateToSlot,
  onActivateDriftOverlay,
  onLogCommitted,
  onRefreshFleet,
}: TabShellProps) {
  // Log Drop state
  const [logText, setLogText] = useState(SAMPLE_DMESG_XID);
  const [nodeContext, setNodeContext] = useState('H1.C2.R12.N03');
  const [parseResult, setParseResult] = useState<ParseResult | null>(null);
  const [slotOverrides, setSlotOverrides] = useState<Record<string, string>>({});
  const [parsing, setParsing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitSummary, setCommitSummary] = useState<string | null>(null);

  // Drift Radar & Bridge Viewer state
  const [driftData, setDriftData] = useState<DriftRunResponse | null>(null);
  const [bridgeData, setBridgeData] = useState<BridgeStateResponse | null>(null);
  const [selectedBridgeIssue, setSelectedBridgeIssue] = useState<string>('');
  const [reconcileFinding, setReconcileFinding] = useState<DriftRunResponse['findings'][number] | null>(null);
  const [patchDialog, setPatchDialog] = useState<{ title: string; filename: string; jsonText: string } | null>(null);
  const [runningDrift, setRunningDrift] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reconcileDialogRef = useRef<HTMLDialogElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const dlg = reconcileDialogRef.current;
    if (!dlg) return;
    if (reconcileFinding && !dlg.open) {
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    } else if (!reconcileFinding && dlg.open) {
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
    }
  }, [reconcileFinding]);

  const loadDriftAndBridge = useCallback(async (issueKey?: string) => {
    setError(null);
    try {
      const [dr, br] = await Promise.all([
        invokeResolver<DriftRunResponse>('getDriftRun', {}),
        invokeResolver<BridgeStateResponse>('getBridgeState', issueKey ? { issueKey } : {}),
      ]);
      if (!mountedRef.current) return;
      setDriftData(dr);
      setBridgeData(br);
      if (!issueKey) {
        const activeKey = br.selectedIssueKey ?? br.cages.find((c) => c.bridgeIssueKey)?.bridgeIssueKey ?? '';
        if (activeKey) setSelectedBridgeIssue(activeKey);
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void loadDriftAndBridge();
  }, [loadDriftAndBridge]);

  const onParse = async () => {
    if (!logText.trim()) return;
    setParsing(true);
    setError(null);
    setCommitSummary(null);
    try {
      const res = await invokeResolver<ParseResult & { ok: boolean }>('parseLog', {
        text: logText,
        ...(nodeContext.trim() ? { nodeContext: nodeContext.trim() } : {}),
      });
      setParseResult(res);
      setSlotOverrides({});
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setParsing(false);
    }
  };

  const onCommit = async () => {
    if (!parseResult || parseResult.signals.length === 0) return;
    setCommitting(true);
    setError(null);
    try {
      const signals: SignalV1[] = [];
      let ignoredCount = 0;
      for (const s of parseResult.signals) {
        if (s.axis === 'APP_IGNORED') ignoredCount++;
        const overrideKey = `${s.lineNo}:${s.signalCode}`;
        const chosenSlot = (slotOverrides[overrideKey] ?? s.resolution.slotPath ?? '').trim();
        signals.push({
          ...(chosenSlot ? { slotPath: chosenSlot } : {}),
          ...(s.host ? { host: s.host } : {}),
          ...(nodeContext.trim() ? { nodePath: nodeContext.trim() } : {}),
          ...(s.pciBusId ? { pciBusId: s.pciBusId } : {}),
          ...(s.xidCode !== undefined ? { xidCode: s.xidCode } : {}),
          signalCode: s.signalCode,
          ...(s.gpuUuid ? { gpuUuid: s.gpuUuid } : {}),
          ...(s.serial ? { serial: s.serial } : {}),
          observedAt: s.observedAtMs,
          rawExcerpt: s.rawExcerpt,
        });
      }

      const res = await invokeResolver<{
        persisted: Array<{ eventId: string; dedupe: string }>;
        transitions: Array<{ slotPath: string; slot: [string, string]; bay: [string, string] }>;
        headlines: string[];
      }>('commitSignals', {
        signals,
        clientRequestId: createClientRequestId('logdrop'),
      });

      const affectedSlots = [
        ...new Set([
          ...res.transitions.map((t) => t.slotPath),
          ...signals.map((s) => s.slotPath).filter((p): p is string => Boolean(p)),
        ]),
      ];
      setCommitSummary(
        `Committed ${res.persisted.length} signal(s) · ${res.transitions.length} transition(s)${res.headlines.length ? ` · ${res.headlines.join(' | ')}` : ''}`,
      );
      onRefreshFleet?.();
      onLogCommitted?.(affectedSlots, ignoredCount);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  };

  const onRunDriftCheck = async () => {
    setRunningDrift(true);
    setError(null);
    setNotice(null);
    try {
      const startRes = await invokeResolver<{ ok: boolean; jobId: string; runId: string }>('startDriftRun', {});
      setNotice('Started 3-way drift check across Ledger, NetBox, and Telemetry…');

      for (let i = 0; i < 25; i++) {
        if (!mountedRef.current) return;
        const jobRes = await invokeResolver<{ ok: boolean; job?: { status?: string; last_error?: string } }>(
          'getJob',
          { jobId: startRes.jobId },
        ).catch(() => null);
        const st = jobRes?.job?.status;
        if (st === 'DONE') break;
        if (st === 'FAILED') {
          throw new Error(jobRes?.job?.last_error || 'Drift reconciliation job failed.');
        }
        await new Promise((r) => setTimeout(r, 1200));
      }

      if (!mountedRef.current) return;
      await loadDriftAndBridge(selectedBridgeIssue || undefined);
      onRefreshFleet?.();
      setNotice('Drift check completed.');
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setRunningDrift(false);
    }
  };

  const onApproveReconcile = async () => {
    if (!reconcileFinding) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await invokeResolver('approveReconcile', {
        findingId: reconcileFinding.finding_id,
        clientRequestId: createClientRequestId('recon'),
      });
      setNotice(`Approved RECONCILE custody legs for ${reconcileFinding.slot_path}.`);
      setReconcileFinding(null);
      await loadDriftAndBridge(selectedBridgeIssue || undefined);
      onRefreshFleet?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onDismissFinding = async (findingId: string, slotPath: string) => {
    setBusy(true);
    setError(null);
    try {
      await invokeResolver('dismissFinding', {
        findingId,
        reason: `Dismissed by NOC operator on ${slotPath}`,
        clientRequestId: createClientRequestId('dismiss'),
      });
      setNotice(`Dismissed drift finding on ${slotPath}.`);
      await loadDriftAndBridge(selectedBridgeIssue || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onQueueToBridge = async (issueKey?: string | null) => {
    const targetKey = issueKey || selectedBridgeIssue;
    if (!targetKey) {
      setError('No bound cage bridge issue found for this finding.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await invokeResolver<{ jobId: string; coalesced: boolean }>('queueBridgePublish', {
        issueKey: targetKey,
      });
      setNotice(
        `Queued outbound NetBox bridge publish for ${targetKey} (job ${res.jobId.slice(0, 10)}${res.coalesced ? ', coalesced' : ''}).`,
      );
      await loadDriftAndBridge(targetKey);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onSyncBridge = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await invokeResolver('syncMailboxNow', selectedBridgeIssue ? { issueKey: selectedBridgeIssue } : {});
      setNotice('Bridge property mailbox ACK sync completed.');
      await loadDriftAndBridge(selectedBridgeIssue || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Compute SVG Donut slices from `driftData.run.counts_json` or findings
  const verdictCounts = useMemo(() => {
    const map: Record<string, number> = {};
    if (driftData?.run?.counts_json) {
      try {
        const parsed = JSON.parse(driftData.run.counts_json) as Record<string, number>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number' && v > 0) map[k] = v;
        }
      } catch {
        // fallback below
      }
    }
    if (Object.keys(map).length === 0 && driftData?.findings) {
      for (const f of driftData.findings) {
        map[f.verdict] = (map[f.verdict] ?? 0) + 1;
      }
    }
    return map;
  }, [driftData]);

  const donutSlices = useMemo(() => {
    const entries = Object.entries(verdictCounts).filter(([, c]) => c > 0);
    const total = entries.reduce((acc, [, c]) => acc + c, 0);
    if (total === 0) {
      return {
        total: 0,
        slices: [] as Array<{ verdict: string; count: number; color: string; dash: string; offset: number }>,
      };
    }
    const r = 46;
    const circ = 2 * Math.PI * r;
    let accLen = 0;
    const slices = entries.map(([verdict, count]) => {
      const len = (count / total) * circ;
      const offset = -accLen;
      accLen += len;
      return {
        verdict,
        count,
        color: VERDICT_CSS_VAR[verdict] ?? 'var(--hs-ink-3)',
        dash: `${len.toFixed(2)} ${(circ - len).toFixed(2)}`,
        offset,
      };
    });
    return { total, slices };
  }, [verdictCounts]);

  const driftRun = driftData?.run ?? null;
  const driftFindings = driftData?.findings ?? [];
  const hasDriftRun = driftRun !== null;
  const isDriftRunning = runningDrift || driftRun?.status === 'RUNNING';

  return (
    <section class="hs-tab-scroll" aria-label="Logs, drift radar and NetBox bridge" data-testid="log-drift-tab">
      {error && (
        <div class="hs-portal-banner hs-portal-banner-fault" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div class="hs-portal-banner hs-portal-banner-ok" role="status">
          {notice}
        </div>
      )}
      {commitSummary && (
        <div class="hs-portal-banner hs-portal-banner-ok" role="status" data-testid="log-commit-summary">
          {commitSummary}
        </div>
      )}

      {/* SECTION A: LIVE LOG DROP */}
      <div class="hs-section" data-testid="log-drop-section">
        <div class="hs-row-between hs-row-wrap">
          <div class="hs-col-tight">
            <h2 class="hs-title">Paste a GPU log</h2>
            <span class="hs-note">
              Hall {hall} · Parses dmesg XID, nvidia-smi -q, and dcgmi diag -j deterministically via XID taxonomy v1.
            </span>
          </div>
          <label class="hs-file-label">
            Load log file…
            <input
              id="hs-log-file"
              type="file"
              accept=".log,.txt,.xml,.json"
              class="hs-sr-only"
              onChange={(e) => {
                const file = (e.currentTarget as HTMLInputElement).files?.[0];
                if (file) void file.text().then((t) => setLogText(t));
              }}
            />
          </label>
        </div>

        <div class="hs-row-wrap">
          <span class="hs-label">Samples</span>
          <button
            type="button"
            class="hs-btn hs-btn-compact"
            onClick={() => {
              setLogText(SAMPLE_DMESG_XID);
              setNodeContext('H1.C2.R12.N03');
            }}
            data-testid="sample-dmesg-btn"
          >
            dmesg: XID 79 + XID 13
          </button>
          <button
            type="button"
            class="hs-btn hs-btn-compact"
            onClick={() => {
              setLogText(SAMPLE_SMI_REMAP);
              setNodeContext('H1.C2.R12.N03');
            }}
            data-testid="sample-smi-btn"
          >
            nvidia-smi -q: remap failure
          </button>
          <button
            type="button"
            class="hs-btn hs-btn-compact"
            onClick={() => {
              setLogText(SAMPLE_DCGM_DIAG);
              setNodeContext('H1.C2.R12.N03');
            }}
            data-testid="sample-dcgm-btn"
          >
            dcgmi diag -j: burn-in
          </button>
        </div>

        <textarea
          aria-label="Raw NVIDIA dmesg, nvidia-smi, or dcgmi log text"
          rows={6}
          class="hs-textarea"
          value={logText}
          onInput={(e) => setLogText((e.currentTarget as HTMLTextAreaElement).value)}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const file = e.dataTransfer?.files?.[0];
            if (file) void file.text().then((t) => setLogText(t));
          }}
        />

        <div class="hs-row-wrap">
          <label for="hs-node-context" class="hs-label">
            Node context (optional)
          </label>
          <input
            id="hs-node-context"
            type="text"
            class="hs-input hs-input-md"
            placeholder="H1.C2.R12.N03"
            value={nodeContext}
            onInput={(e) => setNodeContext((e.currentTarget as HTMLInputElement).value)}
          />
          <button
            type="button"
            class="hs-btn hs-btn-primary"
            disabled={parsing || !logText.trim()}
            onClick={() => void onParse()}
            data-testid="btn-parse-log"
          >
            {parsing ? 'Parsing…' : 'Parse log'}
          </button>
          {parseResult && parseResult.signals.length > 0 && (
            <button
              type="button"
              class="hs-btn hs-btn-verified"
              disabled={!canEdit || committing}
              onClick={() => void onCommit()}
              data-testid="btn-commit-signals"
            >
              {committing ? 'Committing…' : 'Commit to fleet'}
            </button>
          )}
        </div>

        {parseResult && (
          <div class="hs-col hs-mt-2" data-testid="parse-result-table">
            <div class="hs-row-between hs-row-wrap">
              <h3 class="hs-section-title">
                What this log will change ({parseResult.signals.length} signal{parseResult.signals.length === 1 ? '' : 's'})
              </h3>
              <span class="hs-note">{parseResult.taxonomyVersion}</span>
            </div>
            {parseResult.warnings.length > 0 && (
              <div class="hs-portal-banner hs-portal-banner-warn" role="status">
                {parseResult.warnings.map((w, i) => (
                  <span key={i}>{formatParserWarning(w)}</span>
                ))}
              </div>
            )}
            <div class="hs-scroll-x">
              <table class="hs-table hs-table-dense">
                <thead>
                  <tr>
                    <th scope="col">Line</th>
                    <th scope="col">Signal</th>
                    <th scope="col">Axis</th>
                    <th scope="col">Policy</th>
                    <th scope="col">Slot</th>
                    <th scope="col">Predicted effect</th>
                  </tr>
                </thead>
                <tbody>
                  {parseResult.signals.map((sig) => {
                    const isIgnored = sig.axis === 'APP_IGNORED';
                    const unresolved = sig.resolution.status !== 'RESOLVED';
                    return (
                      <tr key={`${sig.lineNo}:${sig.signalCode}`} data-axis={sig.axis}>
                        <td class="hs-id hs-nowrap">L{sig.lineNo}</td>
                        <td class="hs-id hs-nowrap">{sig.signalCode}</td>
                        <td class="hs-nowrap">
                          <span
                            class={`hs-chip ${
                              sig.axis === 'SLOT_HW'
                                ? 'hs-chip-bay'
                                : sig.axis === 'CARD_HW'
                                  ? 'hs-chip-fault'
                                  : ''
                            }`}
                          >
                            {sig.axis}
                          </span>
                        </td>
                        <td class="hs-id hs-nowrap">{sig.policy}</td>
                        <td class="hs-id">
                          {unresolved ? (
                            <div class="hs-col-tight">
                              <span class="hs-chip hs-chip-warn">{sig.resolution.status}</span>
                              <input
                                type="text"
                                aria-label={`Assign slot path for line ${sig.lineNo}`}
                                class="hs-input hs-input-md"
                                placeholder="H1.C2.R12.N03.G04"
                                value={slotOverrides[`${sig.lineNo}:${sig.signalCode}`] ?? ''}
                                onInput={(e) =>
                                  setSlotOverrides((prev) => ({
                                    ...prev,
                                    [`${sig.lineNo}:${sig.signalCode}`]: (
                                      e.currentTarget as HTMLInputElement
                                    ).value.toUpperCase(),
                                  }))
                                }
                              />
                            </div>
                          ) : (
                            <span class="hs-nowrap">{sig.resolution.slotPath}</span>
                          )}
                        </td>
                        <td class={isIgnored ? 'hs-strike' : 'hs-ink-1'}>
                          {isIgnored ? <del>{predictEffect(sig)}</del> : predictEffect(sig)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* SECTION B: 3-WAY DRIFT RADAR (4 CLEAR STATES: NEVER RUN / RUNNING / ZERO DRIFT / FINDINGS) */}
      <div class="hs-section" data-testid="drift-radar-section">
        <div class="hs-row-between hs-row-wrap">
          <div class="hs-col-tight">
            <h2 class="hs-section-title">3-way drift radar</h2>
            <span class="hs-note">Compares signed custody Ledger, NetBox snapshot, and host Telemetry per slot.</span>
          </div>
          <div class="hs-row-wrap">
            {canEdit && (
              <button
                type="button"
                class={`hs-btn ${!hasDriftRun ? 'hs-btn-primary' : ''}`}
                disabled={isDriftRunning || busy}
                onClick={() => void onRunDriftCheck()}
                data-testid="btn-run-drift-check"
              >
                {isDriftRunning ? 'Running drift check…' : 'Run drift check'}
              </button>
            )}
            <button
              type="button"
              class="hs-btn"
              onClick={() => void loadDriftAndBridge(selectedBridgeIssue || undefined)}
              disabled={isDriftRunning}
            >
              Refresh
            </button>
            {hasDriftRun && (
              <button
                type="button"
                class="hs-btn"
                onClick={() => onActivateDriftOverlay?.()}
                data-testid="btn-drift-overlay-wall"
              >
                Overlay on Rack wall
              </button>
            )}
          </div>
        </div>

        {!hasDriftRun && !isDriftRunning && (
          <div class="hs-col-tight" data-testid="drift-never-run">
            <p class="hs-lead">Drift check hasn&apos;t run yet.</p>
            <span class="hs-note">
              Run a 3-way reconciliation against the latest NetBox and Telemetry snapshots to find stale DCIM records or
              unrecorded swaps.
            </span>
          </div>
        )}

        {isDriftRunning && (
          <div class="hs-portal-banner" role="status" data-testid="drift-running-banner">
            Running 3-way drift check across hall slots…
          </div>
        )}

        {hasDriftRun && !isDriftRunning && (
          <>
            <div class="hs-row-start hs-row-wrap">
              <svg
                width="124"
                height="124"
                viewBox="0 0 124 124"
                role="img"
                aria-label={`Drift verdict donut chart (${donutSlices.total} checked slots)`}
                data-testid="drift-donut-svg"
              >
                <circle cx="62" cy="62" r="46" fill="none" stroke="var(--hs-rule)" stroke-width="14" />
                {donutSlices.slices.map((s) => (
                  <circle
                    key={s.verdict}
                    cx="62"
                    cy="62"
                    r="46"
                    fill="none"
                    stroke={s.color}
                    stroke-width="14"
                    stroke-dasharray={s.dash}
                    stroke-dashoffset={s.offset}
                    transform="rotate(-90 62 62)"
                  >
                    <title>
                      {s.verdict}: {s.count}
                    </title>
                  </circle>
                ))}
                <text
                  x="62"
                  y="60"
                  text-anchor="middle"
                  fill="var(--hs-ink-1)"
                  font-family="Instrument Sans, sans-serif"
                  font-size="16"
                  font-weight="600"
                >
                  {donutSlices.total}
                </text>
                <text
                  x="62"
                  y="76"
                  text-anchor="middle"
                  fill="var(--hs-ink-3)"
                  font-family="Instrument Sans, sans-serif"
                  font-size="12"
                >
                  slots
                </text>
              </svg>

              <div class="hs-col hs-flex-1">
                <span class="hs-note">
                  Last run {formatRunClock(driftRun.finished_at || driftRun.started_at)} · {driftFindings.length} open
                  finding{driftFindings.length === 1 ? '' : 's'}
                </span>
                <div class="hs-row-wrap">
                  {Object.entries(verdictCounts).map(([v, cnt]) => (
                    <span key={v} class="hs-chip">
                      <span class={`hs-drift-swatch ${VERDICT_SWATCH_CLASS[v] ?? 'hs-drift-neutral'}`} aria-hidden="true" />
                      {v}: {cnt}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {driftFindings.length === 0 ? (
              <p class="hs-lead" data-testid="drift-zero-findings">
                No drift found in the run at {formatRunClock(driftRun.finished_at || driftRun.started_at)}.
              </p>
            ) : (
              <div class="hs-scroll-x">
                <table class="hs-table hs-table-dense">
                  <thead>
                    <tr>
                      <th scope="col">Slot</th>
                      <th scope="col">Ledger</th>
                      <th scope="col">NetBox</th>
                      <th scope="col">Telemetry</th>
                      <th scope="col">Verdict</th>
                      <th scope="col">Status</th>
                      <th scope="col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {driftFindings.map((f) => (
                      <tr key={f.finding_id} data-testid={`drift-row-${f.finding_id}`}>
                        <td class="hs-nowrap">
                          <button
                            type="button"
                            class="hs-btn hs-btn-compact hs-mono"
                            onClick={() => onNavigateToSlot?.(f.slot_path)}
                          >
                            {f.slot_path}
                          </button>
                        </td>
                        <td class="hs-id hs-nowrap">{f.ledger_sn ?? '—'}</td>
                        <td class="hs-id hs-nowrap">{f.netbox_sn ?? '—'}</td>
                        <td class="hs-id hs-nowrap">{f.telemetry_sn ?? '—'}</td>
                        <td>
                          <span class="hs-verdict-cell">
                            <span
                              class={`hs-drift-swatch ${VERDICT_SWATCH_CLASS[f.verdict] ?? 'hs-drift-neutral'}`}
                              aria-hidden="true"
                            />
                            {f.verdict as DriftVerdict}
                          </span>
                        </td>
                        <td class="hs-id hs-nowrap">{f.resolution}</td>
                        <td>
                          <div class="hs-row-wrap">
                            {f.verdict === 'NETBOX_STALE' && (
                              <>
                                <button
                                  type="button"
                                  class="hs-btn hs-btn-compact"
                                  onClick={() => {
                                    let formattedPatch = f.patch_json ?? '';
                                    if (formattedPatch) {
                                      try {
                                        formattedPatch = JSON.stringify(JSON.parse(formattedPatch), null, 2);
                                      } catch {
                                        // keep raw patch_json
                                      }
                                    } else {
                                      formattedPatch = JSON.stringify(
                                        {
                                          findingId: f.finding_id,
                                          slotPath: f.slot_path,
                                          expectedCurrentSerial: f.netbox_sn,
                                          desiredLedgerSerial: f.ledger_sn,
                                          deltaId: f.delta_id,
                                        },
                                        null,
                                        2,
                                      );
                                    }
                                    setPatchDialog({
                                      title: `NetBox PATCH — ${f.slot_path}`,
                                      filename: `netbox-patch-${f.slot_path}.json`,
                                      jsonText: formattedPatch,
                                    });
                                  }}
                                >
                                  Download PATCH JSON
                                </button>
                                {canEdit && (
                                  <button
                                    type="button"
                                    class="hs-btn hs-btn-compact hs-btn-primary"
                                    disabled={busy}
                                    onClick={() => void onQueueToBridge(f.delta_jira_issue_key)}
                                    data-testid={`btn-queue-bridge-${f.finding_id}`}
                                  >
                                    Queue to bridge
                                  </button>
                                )}
                              </>
                            )}

                            {f.verdict === 'UNRECORDED_SWAP' && f.resolution === 'OPEN' && canEdit && (
                              <button
                                type="button"
                                class="hs-btn hs-btn-compact hs-btn-primary"
                                disabled={busy}
                                onClick={() => setReconcileFinding(f)}
                                data-testid={`btn-reconcile-${f.finding_id}`}
                              >
                                Approve RECONCILE
                              </button>
                            )}

                            {(f.verdict === 'WALKDOWN_REQ' || f.verdict === 'CONFLICT_3WAY') &&
                              f.resolution === 'OPEN' && (
                                <>
                                  <CopyButton
                                    value={`Walkdown required for ${f.slot_path}: Ledger=${f.ledger_sn ?? 'EMPTY'}, NetBox=${f.netbox_sn ?? 'EMPTY'}, Telemetry=${f.telemetry_sn ?? 'NONE'}`}
                                    label="Copy task text"
                                    copiedLabel="Task copied"
                                    compact
                                  />
                                  {canEdit && (
                                    <button
                                      type="button"
                                      class="hs-btn hs-btn-compact"
                                      disabled={busy}
                                      onClick={() => void onDismissFinding(f.finding_id, f.slot_path)}
                                    >
                                      Dismiss
                                    </button>
                                  )}
                                </>
                              )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>

      {/* SECTION C: SIGNED NETBOX BRIDGE VIEWER */}
      <div class="hs-section" data-testid="bridge-viewer-section">
        <div class="hs-row-between hs-row-wrap">
          <div class="hs-col-tight">
            <h2 class="hs-section-title">Signed NetBox bridge</h2>
            <span class="hs-note">Zero-egress Jira entity property mailbox (hotswap_dcim) signed with Ed25519.</span>
          </div>
          <div class="hs-row-wrap">
            {bridgeData && bridgeData.cages.length > 0 && (
              <select
                aria-label="Select cage bridge issue"
                class="hs-select"
                value={selectedBridgeIssue}
                onChange={(e) => {
                  const key = (e.currentTarget as HTMLSelectElement).value;
                  setSelectedBridgeIssue(key);
                  void loadDriftAndBridge(key || undefined);
                }}
              >
                <option value="">All cage deltas</option>
                {bridgeData.cages
                  .filter((c) => c.bridgeIssueKey)
                  .map((c) => (
                    <option key={c.cageId} value={c.bridgeIssueKey!}>
                      {c.cageId} · {c.bridgeIssueKey}
                    </option>
                  ))}
              </select>
            )}
            {canEdit && (
              <button
                type="button"
                class="hs-btn hs-btn-compact"
                disabled={busy}
                onClick={() => void onSyncBridge()}
              >
                Sync bridge now
              </button>
            )}
          </div>
        </div>

        {bridgeData && (
          <div class="hs-col">
            <div class="hs-row-wrap">
              <span class="hs-label">Bridge JQL</span>
              <code class="hs-id" data-testid="bridge-jql-text">
                {bridgeData.jql}
              </code>
              <CopyButton value={bridgeData.jql} label="Copy JQL" compact />
              <span
                class={`hs-chip ${bridgeData.signatureState?.signed ? 'hs-chip-ok' : ''}`}
                data-testid="bridge-signature-chip"
              >
                {bridgeData.signatureState?.signed
                  ? `Signed (${bridgeData.signatureState.keyId})`
                  : 'No signed changes yet'}
              </span>
              <span class="hs-note hs-btn-end">
                {bridgeData.lastAckAt
                  ? `Last runner ACK ${new Date(bridgeData.lastAckAt).toISOString()}`
                  : "Runner hasn't acknowledged yet."}
              </span>
            </div>

            {bridgeData.parts && bridgeData.parts.length > 0 && (
              <div class="hs-scroll-x">
                <table class="hs-table hs-table-dense" data-testid="bridge-parts-table">
                  <thead>
                    <tr>
                      <th scope="col">Part property</th>
                      <th scope="col">Bytes / 30,000 B</th>
                      <th scope="col">Deltas</th>
                      <th scope="col">Ed25519 signature</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bridgeData.parts.map((pt) => (
                      <tr key={pt.partKey}>
                        <td class="hs-id">{pt.partKey}</td>
                        <td class="hs-id hs-num">{pt.bytes.toLocaleString('en-US')} B</td>
                        <td class="hs-id hs-num">{pt.deltaCount}</td>
                        <td>
                          <span class={`hs-chip ${pt.signed ? 'hs-chip-ok' : 'hs-chip-warn'}`}>
                            {pt.signed ? `Signed (${pt.keyId})` : 'Unsigned'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {bridgeData.headerProperty && (
              <pre class="hs-code-block hs-scroll-y-md">{JSON.stringify(bridgeData.headerProperty, null, 2)}</pre>
            )}

            {bridgeData.deltas.length === 0 ? (
              <p class="hs-note hs-m-0">No signed changes queued for this cage.</p>
            ) : (
              <div class="hs-scroll-x">
                <table class="hs-table hs-table-dense">
                  <thead>
                    <tr>
                      <th scope="col">Delta ID</th>
                      <th scope="col">Cage · seq</th>
                      <th scope="col">Slot</th>
                      <th scope="col">Origin</th>
                      <th scope="col">ACK state</th>
                      <th scope="col">Runner</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bridgeData.deltas.slice(0, 25).map((d, idx) => (
                      <tr key={idx}>
                        <td class="hs-id hs-nowrap">{String(d.delta_id ?? '').slice(0, 12)}</td>
                        <td class="hs-id hs-nowrap">
                          {String(d.cage_id ?? '')} #{String(d.custody_seq ?? '')}
                        </td>
                        <td class="hs-id hs-nowrap">{String(d.slot_path ?? '')}</td>
                        <td class="hs-id hs-nowrap">{String(d.origin ?? '')}</td>
                        <td>
                          <span
                            class={`hs-chip ${
                              String(d.ack_state) === 'ACKED'
                                ? 'hs-chip-ok'
                                : String(d.ack_state) === 'REJECTED'
                                  ? 'hs-chip-fault'
                                  : 'hs-chip-warn'
                            }`}
                          >
                            {String(d.ack_state ?? '')}
                          </span>
                        </td>
                        <td class="hs-id">{String(d.runner_id ?? '—')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {/* UNRECORDED_SWAP Reconcile Confirmation Dialog */}
      {reconcileFinding && (
        <dialog
          ref={reconcileDialogRef}
          class="hs-dialog"
          aria-labelledby="hs-reconcile-title"
          onCancel={(e) => {
            e.preventDefault();
            setReconcileFinding(null);
          }}
        >
          <div class="hs-dialog-head">
            <h2 id="hs-reconcile-title" class="hs-section-title hs-text-warn">
              Confirm RECONCILE custody block — {reconcileFinding.slot_path}
            </h2>
            <button type="button" class="hs-btn hs-btn-compact" onClick={() => setReconcileFinding(null)}>
              Cancel
            </button>
          </div>
          <div class="hs-dialog-body hs-col">
            <p class="hs-lead">
              Approving RECONCILE appends a signed Ed25519 custody block writing the following balanced inventory legs:
            </p>
            <table class="hs-table hs-table-dense" data-testid="reconcile-legs-preview">
              <thead>
                <tr>
                  <th scope="col">Serial</th>
                  <th scope="col">Location</th>
                  <th scope="col">Delta</th>
                </tr>
              </thead>
              <tbody>
                {reconcileFinding.ledger_sn && (
                  <>
                    <tr>
                      <td class="hs-id">{reconcileFinding.ledger_sn}</td>
                      <td class="hs-id">slot:{reconcileFinding.slot_path}</td>
                      <td class="hs-id hs-text-fault">-1 (unrecorded pull)</td>
                    </tr>
                    <tr>
                      <td class="hs-id">{reconcileFinding.ledger_sn}</td>
                      <td class="hs-id">unknown:{reconcileFinding.cage_id ?? 'HOME_CAGE'}</td>
                      <td class="hs-id hs-text-ok">+1 (hold for walkdown)</td>
                    </tr>
                  </>
                )}
                {(reconcileFinding.telemetry_sn ?? reconcileFinding.netbox_sn) && (
                  <>
                    <tr>
                      <td class="hs-id">{reconcileFinding.telemetry_sn ?? reconcileFinding.netbox_sn}</td>
                      <td class="hs-id">cage/unknown:{reconcileFinding.cage_id ?? 'HOME_CAGE'}</td>
                      <td class="hs-id hs-text-fault">-1 (prior location)</td>
                    </tr>
                    <tr>
                      <td class="hs-id">{reconcileFinding.telemetry_sn ?? reconcileFinding.netbox_sn}</td>
                      <td class="hs-id">slot:{reconcileFinding.slot_path}</td>
                      <td class="hs-id hs-text-ok">+1 (reconciled install)</td>
                    </tr>
                  </>
                )}
              </tbody>
            </table>
            <div class="hs-row hs-btn-end">
              <button
                type="button"
                class="hs-btn hs-btn-primary"
                disabled={busy}
                onClick={() => void onApproveReconcile()}
                data-testid="btn-confirm-reconcile"
              >
                {busy ? 'Signing block…' : 'Approve & write custody legs'}
              </button>
            </div>
          </div>
        </dialog>
      )}

      {patchDialog && (
        <JsonExportDialog
          open
          title={patchDialog.title}
          filename={patchDialog.filename}
          jsonText={patchDialog.jsonText}
          onClose={() => setPatchDialog(null)}
        />
      )}
    </section>
  );
}
