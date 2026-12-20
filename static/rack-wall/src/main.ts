import { invoke, realtime } from '@forge/bridge';

interface SpikeGateStatus {
  gate: string;
  ok: boolean;
  ms: number;
  details: Record<string, unknown>;
  error?: string;
}

interface ProbeSpike0Response {
  ok: boolean;
  probeId: string;
  gates: SpikeGateStatus[];
}

interface BootstrapResponse {
  ok: boolean;
  stage: string;
  configured: boolean;
  opsProjectKey: string | null;
}

const REALTIME_CHANNEL = 'hotswap.v1.fleet';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing DOM element #${id}`);
  return node as T;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderRows(gates: SpikeGateStatus[], rtStatus: { received: boolean; rttMs: number | null; note: string }) {
  const tbody = el<HTMLTableSectionElement>('gate-rows');
  const allRows: Array<{ gate: string; ok: boolean; ms: string; summary: string }> = gates.map((g) => ({
    gate: g.gate,
    ok: g.ok,
    ms: `${g.ms} ms`,
    summary: g.ok ? JSON.stringify(g.details) : `ERROR: ${g.error ?? 'unknown'}`,
  }));
  allRows.push({
    gate: 'S0-G08:realtime-browser-rx',
    ok: rtStatus.received,
    ms: rtStatus.rttMs !== null ? `${rtStatus.rttMs} ms` : '—',
    summary: rtStatus.note,
  });

  tbody.innerHTML = allRows
    .map(
      (r) => `<tr>
        <td class="mono">${escapeHtml(r.gate)}</td>
        <td><span class="badge ${r.ok ? 'pass' : 'fail'}">${r.ok ? 'PASS' : 'FAIL'}</span></td>
        <td class="mono">${escapeHtml(r.ms)}</td>
        <td class="mono small">${escapeHtml(r.summary)}</td>
      </tr>`,
    )
    .join('');
}

async function loadBootstrap() {
  const statusEl = el<HTMLSpanElement>('cfg-status');
  const inputEl = el<HTMLInputElement>('ops-key-input');
  try {
    const boot = await invoke<BootstrapResponse>('getBootstrap');
    if (boot.opsProjectKey) {
      statusEl.textContent = `Configured: ${boot.opsProjectKey}`;
      statusEl.className = 'badge pass';
      inputEl.value = boot.opsProjectKey;
    } else {
      statusEl.textContent = 'Not configured (default: ITO)';
      statusEl.className = 'badge warn';
    }
  } catch (err) {
    statusEl.textContent = `Bootstrap error: ${err instanceof Error ? err.message : String(err)}`;
    statusEl.className = 'badge fail';
  }
}

async function runAllProbes() {
  const btn = el<HTMLButtonElement>('btn-run-probes');
  const out = el<HTMLPreElement>('raw-out');
  btn.disabled = true;
  btn.textContent = 'Running Spike-0 probes...';
  out.textContent = 'Subscribing to @forge/realtime channel hotswap.v1.fleet and invoking probeSpike0...';

  const probeId = `p${Date.now().toString(36)}`;
  let rtReceived = false;
  let rtRttMs: number | null = null;
  let rtNote = 'Waiting for event...';
  let unsub: (() => Promise<void>) | null = null;
  const tStart = performance.now();

  try {
    const sub = await realtime.subscribe<Record<string, unknown>>(REALTIME_CHANNEL, (payload, err) => {
      if (err) {
        rtNote = `Subscribe error: ${err.message}`;
        return;
      }
      const obj = typeof payload === 'string' ? (JSON.parse(payload) as Record<string, unknown>) : payload;
      if (obj && obj.probeId === probeId) {
        rtReceived = true;
        rtRttMs = Math.round(performance.now() - tStart);
        rtNote = `Received matching probeId=${probeId} in browser`;
      }
    });
    unsub = sub.unsubscribe;
  } catch (err) {
    rtNote = `Subscribe unavailable: ${err instanceof Error ? err.message : String(err)}`;
  }

  try {
    const resp = await invoke<ProbeSpike0Response>('probeSpike0', { probeId });
    // Give realtime push up to 2.5s to arrive if not yet delivered
    const deadline = performance.now() + 2500;
    while (!rtReceived && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!rtReceived && rtNote === 'Waiting for event...') {
      rtNote = 'No event received within 2.5s (polling fallback ready per INV-14)';
    }

    renderRows(resp.gates, { received: rtReceived, rttMs: rtRttMs, note: rtNote });
    out.textContent = JSON.stringify(
      {
        allBackendGatesOk: resp.ok,
        realtimeBrowserRx: { received: rtReceived, rttMs: rtRttMs, note: rtNote },
        probeId: resp.probeId,
        gates: resp.gates,
      },
      null,
      2,
    );
  } catch (err) {
    out.textContent = `probeSpike0 FAILED: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    if (unsub) {
      try {
        await unsub();
      } catch {
        // ignore unsubscribe errors
      }
    }
    btn.disabled = false;
    btn.textContent = '▶ Run All Spike-0 Probes (S0-G02 / G06 / G08 / G10 / G12 / G13)';
  }
}

async function saveOpsAndTestMcp() {
  const btn = el<HTMLButtonElement>('btn-test-mcp');
  const out = el<HTMLPreElement>('raw-out');
  const key = el<HTMLInputElement>('ops-key-input').value.trim().toUpperCase() || 'ITO';
  btn.disabled = true;
  btn.textContent = `Saving ${key} & testing MCP Stage-A...`;
  try {
    const saved = await invoke<{ ok: boolean; opsProjectKey: string }>('saveQuickOpsConfig', {
      opsProjectKey: key,
    });
    await loadBootstrap();
    const mcpRes = await invoke<Record<string, unknown>>('mcpConsoleExecute', {
      tool: 'lot-health',
      input: {},
    });
    out.textContent = JSON.stringify({ saved, s0G03McpStageA: mcpRes }, null, 2);
  } catch (err) {
    out.textContent = `Save/MCP test FAILED: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '⚙ Save Ops Space & Test MCP Stage-A (S0-G03)';
  }
}

async function copyReport() {
  const text = el<HTMLPreElement>('raw-out').textContent ?? '';
  try {
    await navigator.clipboard.writeText(text);
    const btn = el<HTMLButtonElement>('btn-copy');
    btn.textContent = '✓ Copied JSON';
    setTimeout(() => {
      btn.textContent = 'Copy JSON Report';
    }, 1500);
  } catch {
    // clipboard restricted in some iframes; select text instead
  }
}

window.addEventListener('DOMContentLoaded', () => {
  el<HTMLButtonElement>('btn-run-probes').addEventListener('click', () => void runAllProbes());
  el<HTMLButtonElement>('btn-test-mcp').addEventListener('click', () => void saveOpsAndTestMcp());
  el<HTMLButtonElement>('btn-copy').addEventListener('click', () => void copyReport());
  void loadBootstrap();
});
