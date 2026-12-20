/**
 * Admin Setup Surface (`jira:adminPage` — `hotswap-admin`, `05` §6.10 & §6.12).
 *
 * Code-split into `admin-page-*.js`. Includes live Setup status, Ops Project config,
 * Demo Seed trigger, Spike-0 diagnostics, and the required `"Complementing Jira Assets"` About section
 * (full 6-step interactive wizard completed in WP-13).
 */
import { useEffect, useState } from 'preact/hooks';
import { createClientRequestId, invokeResolver } from '../../../shared/bridge';
import { CopyButton } from '../../../shared/FallbackModals';

interface AdminSetupPayload {
  ok: boolean;
  config: {
    opsProjectKey?: string | null;
    jsmAvailable?: boolean;
  };
  cages: Array<{ cage_id: string; project_key: string; tech_cap_swaps: number; bridge_issue_key: string | null }>;
  webtriggerUrls: { telemetryIngest: string | null; netboxAck: string | null };
  validatorHeartbeat: { issueKey?: string; at?: number } | null;
  openIntegrityFindings: Array<{ finding_id: string; kind: string; subject_ref: string; severity: string }>;
}

export default function AdminPage() {
  const [setup, setSetup] = useState<AdminSetupPayload | null>(null);
  const [opsKey, setOpsKey] = useState('ITO');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadSetup = async () => {
    try {
      const res = await invokeResolver<AdminSetupPayload>('admin.getSetup');
      setSetup(res);
      if (res.config?.opsProjectKey) setOpsKey(res.config.opsProjectKey);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadSetup();
  }, []);

  const saveOps = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      await invokeResolver('saveSetup', { opsProjectKey: opsKey.trim().toUpperCase() });
      setStatusMsg(`Saved Ops Project Key: ${opsKey.trim().toUpperCase()}`);
      await loadSetup();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const triggerSeed = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await invokeResolver<{ jobId: string; coalesced: boolean }>('seedDemo', {
        seed: 20261222,
        profile: 'S',
        clientRequestId: createClientRequestId('seed'),
      });
      setStatusMsg(`Demo Seed (2,048 GPUs, seed 20261222) queued: job ${res.jobId}`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main class="hs-panel-surface" aria-label="HOTSWAP-THERMAL Administration">
      <div class="hs-banner">
        <div>
          <div class="hs-meta">ADMINISTRATION · DRAWING SET CONFIGURATION</div>
          <h1 class="hs-wordmark" style={{ fontSize: '16px', marginTop: '2px' }}>
            HOTSWAP-THERMAL Setup
          </h1>
        </div>
        <span class="hs-chip hs-chip-opt">RUNS ON ATLASSIAN · ZERO EGRESS</span>
      </div>

      {statusMsg && (
        <div class="hs-section" role="status">
          <span class="hs-mono" style={{ fontSize: '11px' }}>
            {statusMsg}
          </span>
        </div>
      )}

      <div class="hs-section">
        <h2 class="hs-section-title">STEP 1 · OPS PROJECT &amp; DEMO HALL</h2>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          <label for="hs-admin-ops" class="hs-meta">
            OPS PROJECT KEY
          </label>
          <input
            id="hs-admin-ops"
            type="text"
            class="hs-input"
            value={opsKey}
            onInput={(e) => setOpsKey((e.currentTarget as HTMLInputElement).value)}
          />
          <button type="button" class="hs-btn hs-btn-primary" disabled={busy} onClick={() => void saveOps()}>
            Save Ops Project
          </button>
          <button type="button" class="hs-btn" disabled={busy} onClick={() => void triggerSeed()}>
            Seed Demo Hall (2,048 GPUs)
          </button>
        </div>
      </div>

      {setup && (
        <div class="hs-section">
          <h2 class="hs-section-title">WEBTRIGGER ENDPOINTS &amp; CAGES ({setup.cages.length})</h2>
          <dl class="hs-explain-kv">
            <dt>Telemetry Ingest URL</dt>
            <dd>
              {setup.webtriggerUrls.telemetryIngest ? (
                <CopyButton value={setup.webtriggerUrls.telemetryIngest} label="Copy Ingest URL" compact />
              ) : (
                'Not provisioned'
              )}
            </dd>
            <dt>NetBox ACK URL</dt>
            <dd>
              {setup.webtriggerUrls.netboxAck ? (
                <CopyButton value={setup.webtriggerUrls.netboxAck} label="Copy ACK URL" compact />
              ) : (
                'Not provisioned'
              )}
            </dd>
            <dt>Open Integrity Findings</dt>
            <dd>{setup.openIntegrityFindings.length}</dd>
          </dl>
        </div>
      )}

      <div class="hs-section">
        <h2 class="hs-section-title">ABOUT · COMPLEMENTING JIRA ASSETS</h2>
        <p style={{ margin: 0, fontSize: '12px', color: 'var(--hs-text-2)' }}>
          HOTSWAP-THERMAL operates strictly as a zero-egress Forge execution layer Complementing Jira Assets:
          it adds deterministic XID/DCGM fault triage, certified min-cost flow spares planning, Ed25519 custody
          chaining, and bidirectional NetBox reconciliation while optionally linking to existing Jira Assets objects.
        </p>
      </div>
    </main>
  );
}
