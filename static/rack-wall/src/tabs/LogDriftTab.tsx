/**
 * Sheet 4/5 — Live Log Drop, 3-Way Drift Radar & Signed NetBox Bridge Viewer (`05_UI_UX_REALTIME_DEMO.md` §6.7).
 *
 * Implements:
 * - Live Log Drop: file drop/picker + monospace textarea + 3 authentic samples ("dmesg: XID 79 + XID 13",
 *   "nvidia-smi -q: remap failure", "dcgmi diag -j: burn-in") + dry-run parse table (with node/slot picker for unresolved rows,
 *   struck-through APP_IGNORED rows, predicted Bad-Bay quarantine) + "Commit to fleet" triggering UI-D6 Beat 1 beam!
 * - Drift Radar: SVG Donut chart of 3-way verdicts + "Overlay on Rack Wall" + Findings table with verdict actions
 *   (`NETBOX_STALE` PATCH JSON download / bridge sync, `UNRECORDED_SWAP` confirm dialog previewing custody legs ±1,
 *   `WALKDOWN_REQ` / `CONFLICT_3WAY` task creation & dismiss).
 * - Signed NetBox Bridge Viewer: `hotswap_dcim` header JSON, delta table, JQL string with CopyButton, last ACK timestamp, Sync Now.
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

const VERDICT_COLORS: Record<string, string> = {
  CONVERGED: '#6B7C8F',
  NETBOX_STALE: '#56D4F5',
  UNRECORDED_SWAP: '#E3B341',
  WALKDOWN_REQ: '#D29922',
  CONFLICT_3WAY: '#F85149',
  CONVERGED_UNOBSERVED: '#8B949E',
  UNVERIFIED_DIVERGENCE: '#F062C2',
  IN_FLIGHT: '#4A5564',
};

function predictEffect(sig: ParsedSignal): string {
  if (sig.axis === 'APP_IGNORED') return 'app-class — no hardware action';
  if (sig.policy === 'RECORD_ONLY') return 'Recorded for audit only (no slot state mutation)';
  if (sig.policy === 'WARN') return '→ Slot WARN (24h TTL · monitor occupancy-scoped XID:63)';
  if (sig.axis === 'SLOT_HW') return '→ Bay QUARANTINED if 2nd distinct card (D ≥ 2 / 30d) + Slot FAULTED';
  return '→ Slot FAULTED · Card-Suspect & Beta-Binomial lot posterior updated';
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
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reconcileDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = reconcileDialogRef.current;
    if (!dlg) return;
    if (reconcileFinding && !dlg.open) {
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    } else if (!reconcileFinding && dlg.open) {
      dlg.close();
    }
  }, [reconcileFinding]);

  const loadDriftAndBridge = useCallback(async (issueKey?: string) => {
    setError(null);
    try {
      const [dr, br] = await Promise.all([
        invokeResolver<DriftRunResponse>('getDriftRun', {}),
        invokeResolver<BridgeStateResponse>('getBridgeState', issueKey ? { issueKey } : {}),
      ]);
      setDriftData(dr);
      setBridgeData(br);
      if (!issueKey) {
        const activeKey = br.selectedIssueKey ?? br.cages.find((c) => c.bridgeIssueKey)?.bridgeIssueKey ?? '';
        if (activeKey) setSelectedBridgeIssue(activeKey);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
    if (total === 0) return { total: 0, slices: [] as Array<{ verdict: string; count: number; color: string; dash: string; offset: number }> };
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
        color: VERDICT_COLORS[verdict] ?? '#6B7C8F',
        dash: `${len.toFixed(2)} ${(circ - len).toFixed(2)}`,
        offset,
      };
    });
    return { total, slices };
  }, [verdictCounts]);

  return (
    <section class="hs-tab-scroll" aria-label="Log Drop, Drift Radar and NetBox Bridge" data-testid="log-drift-tab">
      <div class="hs-banner">
        <div>
          <div class="hs-meta">SHEET 4/5 · LIVE LOG DROP · 3-WAY DRIFT RADAR · SIGNED NETBOX BRIDGE</div>
          <div class="hs-mono" style={{ fontSize: '13px', fontWeight: 600 }}>
            HALL {hall} · XID_TAXONOMY_V1 · ZERO-EGRESS BRIDGE
          </div>
        </div>
        <button type="button" class="hs-btn" onClick={() => void loadDriftAndBridge(selectedBridgeIssue || undefined)}>
          Refresh Drift
        </button>
      </div>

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
        <h2 class="hs-section-title">LIVE LOG DROP (`dmesg` · `nvidia-smi -q` · `dcgmi diag -j`)</h2>

        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '8px' }}>
          <span class="hs-meta">SAMPLES:</span>
          <button
            type="button"
            class="hs-btn"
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
            class="hs-btn"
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
            class="hs-btn"
            onClick={() => {
              setLogText(SAMPLE_DCGM_DIAG);
              setNodeContext('H1.C2.R12.N03');
            }}
            data-testid="sample-dcgm-btn"
          >
            dcgmi diag -j: burn-in
          </button>

          <label for="hs-log-file" class="hs-meta" style={{ marginInlineStart: 'auto' }}>
            DROP / LOAD FILE
          </label>
          <input
            id="hs-log-file"
            type="file"
            accept=".log,.txt,.xml,.json"
            onChange={(e) => {
              const file = (e.currentTarget as HTMLInputElement).files?.[0];
              if (file) void file.text().then((t) => setLogText(t));
            }}
          />
        </div>

        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '6px', flexWrap: 'wrap' }}>
          <label for="hs-node-context" class="hs-meta">
            DEFAULT NODE CONTEXT (OPTIONAL)
          </label>
          <input
            id="hs-node-context"
            type="text"
            class="hs-input"
            style={{ width: '180px' }}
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
            {parsing ? 'Parsing…' : 'Parse'}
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

        <textarea
          aria-label="Raw NVIDIA dmesg, nvidia-smi, or dcgmi log text"
          rows={6}
          class="hs-input"
          style={{ width: '100%', lineHeight: 1.4 }}
          value={logText}
          onInput={(e) => setLogText((e.currentTarget as HTMLTextAreaElement).value)}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const file = e.dataTransfer?.files?.[0];
            if (file) void file.text().then((t) => setLogText(t));
          }}
        />

        {parseResult && (
          <div style={{ marginTop: '10px' }} data-testid="parse-result-table">
            <div class="hs-meta" style={{ marginBottom: '6px' }}>
              DRY-RUN PARSE · {parseResult.signals.length} SIGNAL(S) · {parseResult.taxonomyVersion}
              {parseResult.warnings.length > 0 ? ` · WARNINGS: ${parseResult.warnings.join('; ')}` : ''}
            </div>
            <table class="hs-table">
              <thead>
                <tr>
                  <th scope="col">Line</th>
                  <th scope="col">Signal</th>
                  <th scope="col">Axis</th>
                  <th scope="col">Policy</th>
                  <th scope="col">Resolution</th>
                  <th scope="col">Predicted Effect</th>
                </tr>
              </thead>
              <tbody>
                {parseResult.signals.map((sig) => {
                  const isIgnored = sig.axis === 'APP_IGNORED';
                  const unresolved = sig.resolution.status !== 'RESOLVED';
                  return (
                    <tr
                      key={`${sig.lineNo}:${sig.signalCode}`}
                      style={{ opacity: isIgnored ? 0.65 : 1 }}
                      data-axis={sig.axis}
                    >
                      <td class="hs-mono">L{sig.lineNo}</td>
                      <td class="hs-mono">{sig.signalCode}</td>
                      <td>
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
                      <td class="hs-mono">{sig.policy}</td>
                      <td class="hs-mono">
                        {unresolved ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                            <span class="hs-chip hs-chip-warn">{sig.resolution.status}</span>
                            <input
                              type="text"
                              aria-label={`Assign slot path for line ${sig.lineNo}`}
                              class="hs-input"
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
                          sig.resolution.slotPath
                        )}
                      </td>
                      <td style={{ fontSize: '11px' }}>
                        {isIgnored ? <del>{predictEffect(sig)}</del> : predictEffect(sig)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* SECTION B: 3-WAY DRIFT RADAR (DONUT + FINDINGS TABLE) */}
      <div class="hs-section" data-testid="drift-radar-section">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <h2 class="hs-section-title" style={{ margin: 0 }}>
            3-WAY DRIFT RADAR (LEDGER × NETBOX × TELEMETRY)
          </h2>
          <button
            type="button"
            class="hs-btn hs-btn-primary"
            onClick={() => onActivateDriftOverlay?.()}
            data-testid="btn-drift-overlay-wall"
          >
            Overlay on Rack Wall
          </button>
        </div>

        <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', alignItems: 'center', marginTop: '8px' }}>
          <svg
            width="124"
            height="124"
            viewBox="0 0 124 124"
            role="img"
            aria-label={`Drift verdict donut chart (${donutSlices.total} total slots)`}
            data-testid="drift-donut-svg"
          >
            <circle cx="62" cy="62" r="46" fill="none" stroke="var(--hs-line)" stroke-width="14" />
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
              fill="var(--hs-text-1)"
              font-family="IBM Plex Mono, monospace"
              font-size="14"
              font-weight="600"
            >
              {donutSlices.total}
            </text>
            <text
              x="62"
              y="73"
              text-anchor="middle"
              fill="var(--hs-text-3)"
              font-family="IBM Plex Mono, monospace"
              font-size="8"
            >
              SLOTS
            </text>
          </svg>

          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', flex: 1 }}>
            {Object.entries(verdictCounts).map(([v, cnt]) => (
              <span key={v} class="hs-chip">
                {v}: {cnt}
              </span>
            ))}
          </div>
        </div>

        {driftData && driftData.findings.length > 0 ? (
          <table class="hs-table" style={{ marginTop: '10px' }}>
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
              {driftData.findings.map((f) => (
                <tr key={f.finding_id} data-testid={`drift-row-${f.finding_id}`}>
                  <td class="hs-mono">
                    <button
                      type="button"
                      class="hs-btn"
                      style={{ padding: '2px 5px', minBlockSize: '22px' }}
                      onClick={() => onNavigateToSlot?.(f.slot_path)}
                    >
                      {f.slot_path}
                    </button>
                  </td>
                  <td class="hs-mono">{f.ledger_sn ?? '—'}</td>
                  <td class="hs-mono">{f.netbox_sn ?? '—'}</td>
                  <td class="hs-mono">{f.telemetry_sn ?? '—'}</td>
                  <td>
                    <span
                      class={`hs-chip ${
                        f.verdict === 'CONFLICT_3WAY'
                          ? 'hs-chip-fault'
                          : f.verdict === 'NETBOX_STALE'
                            ? 'hs-chip-opt'
                            : 'hs-chip-warn'
                      }`}
                    >
                      {f.verdict as DriftVerdict}
                    </span>
                  </td>
                  <td class="hs-mono">{f.resolution}</td>
                  <td>
                    <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                      {f.verdict === 'NETBOX_STALE' && (
                        <>
                          <button
                            type="button"
                            class="hs-btn"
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
                              class="hs-btn hs-btn-primary"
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
                          class="hs-btn hs-btn-primary"
                          disabled={busy}
                          onClick={() => setReconcileFinding(f)}
                          data-testid={`btn-reconcile-${f.finding_id}`}
                        >
                          Approve RECONCILE
                        </button>
                      )}

                      {(f.verdict === 'WALKDOWN_REQ' || f.verdict === 'CONFLICT_3WAY') && f.resolution === 'OPEN' && (
                        <>
                          <CopyButton
                            value={`Walkdown required for ${f.slot_path}: Ledger=${f.ledger_sn ?? 'EMPTY'}, NetBox=${f.netbox_sn ?? 'EMPTY'}, Telemetry=${f.telemetry_sn ?? 'NONE'}`}
                            label="Create task"
                            copiedLabel="Task Copied"
                          />
                          {canEdit && (
                            <button
                              type="button"
                              class="hs-btn"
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
        ) : (
          <div class="hs-meta" style={{ marginTop: '8px' }}>
            No open drift findings in the latest reconciliation run.
          </div>
        )}
      </div>

      {/* SECTION C: SIGNED NETBOX BRIDGE VIEWER */}
      <div class="hs-section" data-testid="bridge-viewer-section">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <h2 class="hs-section-title" style={{ margin: 0 }}>
            SIGNED NETBOX BRIDGE VIEWER (`hotswap_dcim` ENTITY PROPERTY)
          </h2>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            {bridgeData && bridgeData.cages.length > 0 && (
              <select
                aria-label="Select cage bridge issue"
                class="hs-input"
                value={selectedBridgeIssue}
                onChange={(e) => {
                  const key = (e.currentTarget as HTMLSelectElement).value;
                  setSelectedBridgeIssue(key);
                  void loadDriftAndBridge(key || undefined);
                }}
              >
                <option value="">All Cage Deltas</option>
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
              <button type="button" class="hs-btn hs-btn-primary" disabled={busy} onClick={() => void onSyncBridge()}>
                Sync Mailbox Now
              </button>
            )}
          </div>
        </div>

        {bridgeData && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }}>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <span class="hs-meta">BRIDGE JQL:</span>
              <code class="hs-mono" style={{ fontSize: '11px', color: 'var(--hs-optimal)' }} data-testid="bridge-jql-text">
                {bridgeData.jql}
              </code>
              <CopyButton value={bridgeData.jql} label="Copy JQL" compact />
              <span
                class={`hs-chip ${bridgeData.signatureState?.signed ? 'hs-chip-ok' : 'hs-chip-warn'}`}
                data-testid="bridge-signature-chip"
              >
                {bridgeData.signatureState?.signed
                  ? `SIGNED (${bridgeData.signatureState.keyId})`
                  : 'UNSIGNED / NO PARTS'}
              </span>
              <span class="hs-meta" style={{ marginInlineStart: 'auto' }}>
                LAST RUNNER ACK: {bridgeData.lastAckAt ? new Date(bridgeData.lastAckAt).toISOString() : 'Never'}
              </span>
            </div>

            {bridgeData.parts && bridgeData.parts.length > 0 && (
              <table class="hs-table" data-testid="bridge-parts-table">
                <thead>
                  <tr>
                    <th scope="col">Part Property</th>
                    <th scope="col">Bytes / 30,000 B</th>
                    <th scope="col">Deltas</th>
                    <th scope="col">Ed25519 Signature</th>
                  </tr>
                </thead>
                <tbody>
                  {bridgeData.parts.map((pt) => (
                    <tr key={pt.partKey}>
                      <td class="hs-mono">{pt.partKey}</td>
                      <td class="hs-mono">{pt.bytes.toLocaleString('en-US')} B</td>
                      <td class="hs-mono">{pt.deltaCount}</td>
                      <td>
                        <span class={`hs-chip ${pt.signed ? 'hs-chip-ok' : 'hs-chip-warn'}`}>
                          {pt.signed ? `SIGNED (${pt.keyId})` : 'UNSIGNED'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {bridgeData.headerProperty && (
              <pre
                class="hs-mono"
                style={{
                  margin: 0,
                  padding: '8px',
                  background: 'var(--hs-bg-0)',
                  border: '1px solid var(--hs-line)',
                  fontSize: '11px',
                  maxBlockSize: '140px',
                  overflow: 'auto',
                }}
              >
                {JSON.stringify(bridgeData.headerProperty, null, 2)}
              </pre>
            )}

            <table class="hs-table">
              <thead>
                <tr>
                  <th scope="col">Delta ID</th>
                  <th scope="col">Cage · Seq</th>
                  <th scope="col">Slot</th>
                  <th scope="col">Origin</th>
                  <th scope="col">ACK State</th>
                  <th scope="col">Runner</th>
                </tr>
              </thead>
              <tbody>
                {bridgeData.deltas.slice(0, 25).map((d, idx) => (
                  <tr key={idx}>
                    <td class="hs-mono">{String(d.delta_id ?? '').slice(0, 12)}</td>
                    <td class="hs-mono">
                      {String(d.cage_id ?? '')} #{String(d.custody_seq ?? '')}
                    </td>
                    <td class="hs-mono">{String(d.slot_path ?? '')}</td>
                    <td class="hs-mono">{String(d.origin ?? '')}</td>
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
                    <td class="hs-mono">{String(d.runner_id ?? '—')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* UNRECORDED_SWAP Reconcile Confirmation Dialog (`05` §6.7: shows exact custody legs ±1 to be written) */}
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
            <div id="hs-reconcile-title" class="hs-meta" style={{ color: 'var(--hs-warn)' }}>
              CONFIRM RECONCILE CUSTODY BLOCK — {reconcileFinding.slot_path}
            </div>
            <button type="button" class="hs-btn" onClick={() => setReconcileFinding(null)}>
              Cancel
            </button>
          </div>
          <div class="hs-dialog-body" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <p style={{ margin: 0, fontSize: '12px', color: 'var(--hs-text-2)' }}>
              Approving RECONCILE appends a signed Ed25519 custody block writing the following balanced inventory legs:
            </p>
            <table class="hs-table" data-testid="reconcile-legs-preview">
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
                      <td class="hs-mono">{reconcileFinding.ledger_sn}</td>
                      <td class="hs-mono">slot:{reconcileFinding.slot_path}</td>
                      <td class="hs-mono" style={{ color: 'var(--hs-fault)' }}>
                        -1 (UNRECORDED PULL)
                      </td>
                    </tr>
                    <tr>
                      <td class="hs-mono">{reconcileFinding.ledger_sn}</td>
                      <td class="hs-mono">unknown:{reconcileFinding.cage_id ?? 'HOME_CAGE'}</td>
                      <td class="hs-mono" style={{ color: 'var(--hs-verified)' }}>
                        +1 (HOLD FOR WALKDOWN)
                      </td>
                    </tr>
                  </>
                )}
                {(reconcileFinding.telemetry_sn ?? reconcileFinding.netbox_sn) && (
                  <>
                    <tr>
                      <td class="hs-mono">{reconcileFinding.telemetry_sn ?? reconcileFinding.netbox_sn}</td>
                      <td class="hs-mono">
                        cage/unknown:{reconcileFinding.cage_id ?? 'HOME_CAGE'}
                      </td>
                      <td class="hs-mono" style={{ color: 'var(--hs-fault)' }}>
                        -1 (PRIOR LOCATION)
                      </td>
                    </tr>
                    <tr>
                      <td class="hs-mono">{reconcileFinding.telemetry_sn ?? reconcileFinding.netbox_sn}</td>
                      <td class="hs-mono">slot:{reconcileFinding.slot_path}</td>
                      <td class="hs-mono" style={{ color: 'var(--hs-verified)' }}>
                        +1 (RECONCILED INSTALL)
                      </td>
                    </tr>
                  </>
                )}
              </tbody>
            </table>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button
                type="button"
                class="hs-btn hs-btn-primary"
                disabled={busy}
                onClick={() => void onApproveReconcile()}
                data-testid="btn-confirm-reconcile"
              >
                {busy ? 'Signing Block…' : 'Approve & Write Custody Legs'}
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
