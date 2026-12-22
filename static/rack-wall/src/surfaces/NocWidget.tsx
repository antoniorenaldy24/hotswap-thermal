/**
 * X4a · Jira Dashboard NOC Wallboard & Agent ATC Widget (`dashboards:widget` — `hotswap-noc-widget`).
 *
 * Compact multi-surface live wallboard displaying $/hr offline impact, open faults, quarantined bays,
 * active certified swap waves, and recent Agent Air-Traffic Control (ATC) verdicts (`X8`).
 */
import { useCallback, useEffect, useState } from 'preact/hooks';
import { formatCentsPerHr } from '../../../../src/core/explain';
import type {
  AgentAtcReceiptRow,
  BootstrapResponse,
  WaveSummaryRow,
} from '../../../shared/apiTypes';
import { invokeResolver, navigateToForgeModule } from '../../../shared/bridge';

export default function NocWidget() {
  const [boot, setBoot] = useState<BootstrapResponse | null>(null);
  const [waves, setWaves] = useState<WaveSummaryRow[]>([]);
  const [receipts, setReceipts] = useState<AgentAtcReceiptRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [b, w, a] = await Promise.all([
        invokeResolver<BootstrapResponse>('getBootstrap'),
        invokeResolver<{ ok: boolean; waves: WaveSummaryRow[] }>('listWaves').catch(() => ({ ok: true, waves: [] })),
        invokeResolver<{ ok: boolean; receipts: AgentAtcReceiptRow[] }>('getAgentAtcFeed', { limit: 6 }).catch(() => ({
          ok: true,
          receipts: [],
        })),
      ]);
      setBoot(b);
      setWaves(w.waves ?? []);
      setReceipts(a.receipts ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const kpi = boot?.kpi;
  const openFaults = kpi ? Object.values(kpi.openFaultsByAxis).reduce((a, b) => a + b, 0) : 0;
  const activeWaves = waves.filter((w) => w.status === 'ACTIVE' || w.status === 'VERIFIED');

  return (
    <section class="hs-panel-surface hs-col" aria-label="HOTSWAP NOC wallboard widget" data-testid="noc-widget">
      <div class="hs-row-between hs-rule-bottom">
        <div class="hs-col-tight">
          <h2 class="hs-section-title">HOTSWAP NOC wallboard &amp; Agent ATC</h2>
          <span class="hs-note">Runs on Atlassian · zero egress · live Forge SQL</span>
        </div>
        <div class="hs-row">
          <button type="button" class="hs-btn hs-btn-sm" onClick={() => void load()}>
            Refresh
          </button>
          <button
            type="button"
            class="hs-btn hs-btn-sm hs-btn-primary"
            onClick={() => void navigateToForgeModule('rack-wall-page')}
          >
            Open rack wall
          </button>
        </div>
      </div>

      {error && (
        <div class="hs-meta hs-text-fault" role="alert">
          {error}
        </div>
      )}

      <div class="hs-grid-auto">
        <div>
          <span class="hs-note">Offline revenue impact</span>
          <div class="hs-figure" data-testid="noc-widget-impact">
            {kpi ? formatCentsPerHr(kpi.capacityOfflineRateCentsHr) : '—'}
          </div>
        </div>
        <div>
          <span class="hs-note">Open faults · Bad bays</span>
          <div class="hs-figure">
            {openFaults} · {kpi?.baysQuarantined ?? 0}
          </div>
        </div>
        <div>
          <span class="hs-note">Active waves · NetBox pending</span>
          <div class="hs-figure">
            {activeWaves.length} · {kpi?.netboxPending ?? 0}
          </div>
        </div>
      </div>

      <div class="hs-col-tight hs-rule-top">
        <span class="hs-label hs-ink-1">Recent Agent Air-Traffic Control (ATC) receipts</span>
        {receipts.length === 0 ? (
          <span class="hs-note">No recent MCP/Rovo agent invocations.</span>
        ) : (
          <table class="hs-table hs-table-dense">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col">Source</th>
                <th scope="col">Verdict</th>
              </tr>
            </thead>
            <tbody>
              {receipts.slice(0, 5).map((r) => (
                <tr key={r.receipt_id}>
                  <td class="hs-id">{r.tool}</td>
                  <td class="hs-note">{r.source}</td>
                  <td>
                    <span class={`hs-chip ${r.verdict === 'ALLOWED' ? 'hs-chip-ok' : 'hs-chip-warn'}`}>
                      {r.verdict}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
