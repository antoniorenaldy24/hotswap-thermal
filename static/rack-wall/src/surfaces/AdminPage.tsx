/**
 * Complete 6-Step Admin Setup Wizard (`jira:adminPage` — `hotswap-admin`, `05` §6.10 & §6.12, `T-UX-37..42`).
 *
 * Code-split into `admin-page-*.js`:
 * - Step 1: Ops project key, JSM service desk & wave request type, runtime policy parameters (`saveSetup`)
 * - Step 2: Cage ↔ project map, `tech_cap_swaps` per cage (M8-P4), remote-hands AAIDs, Bridge Issue Create/Bind (`createBridgeIssue`,
 *           `bindBridgeIssue`), and mandatory validation requiring every cage to have `bridge_issue_key` OR explicit
 *           `"DRIFT deltas via MCP/CLI only"` confirmation (`T-UX-41..42`)
 * - Step 3: Cryptographic keys — HMAC dual-key rotation (`secretOnce` shown ONCE), Ed25519 Custody & Bridge key rotation
 * - Step 4: Live Webtrigger URLs (`telemetry-ingest-wt`, `netbox-ack-wt`), `netbox-sync-agent` runner config snippet & MCP client setup
 * - Step 5: Workflow validator (`verified-swap-gate`, zero `manage:jira-configuration` scope) — (a) Passive heartbeat +
 *           (b) "Verify validator live" (`probeValidatorLive` -> `ATTACHED` / `NOT_ATTACHED` + cleanup report)
 * - Step 6: Capability probe, "Seed demo hall (2,048 GPUs)" with live progress bar (`getJob`), "Cleanup demo" report,
 *           Integrity Findings / Detective / Epoch Seal / Spike-0 controls, and required "Complementing Jira Assets" About section.
 */
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { createClientRequestId, invokeResolver, openHostPath } from '../../../shared/bridge';
import { CopyButton } from '../../../shared/FallbackModals';

interface AdminCageRow {
  cage_id: string;
  site_code: string;
  hall: string;
  project_key: string;
  tech_cap_swaps: number;
  labor_cents: number;
  remote_hands_aaids: string;
  bridge_issue_key: string | null;
}

interface EditableCage {
  cageId: string;
  siteCode: string;
  hall: string;
  projectKey: string;
  techCapSwaps: number;
  laborCents: number;
  remoteHandsCsv: string;
  bridgeIssueKey: string | null;
}

interface SigningKeyRow {
  key_id: string;
  purpose: string;
  alg: string;
  public_key_b64: string;
  created_at: number;
  retired_at: number;
}

interface AdminSetupPayload {
  ok: boolean;
  config: {
    opsProjectKey?: string | null;
    serviceDeskId?: string | null;
    waveRequestTypeId?: string | null;
    jsmAvailable?: boolean;
    netboxTargetKind?: 'MODULE' | 'INVENTORY_ITEM';
    swapPowerOnWindowMin?: number;
    idleRateCentsGpuHr?: number;
    burnInSoakHours?: number;
    driftDeltasViaMcpOnlyConfirmed?: boolean;
  };
  cages: AdminCageRow[];
  publicKeys?: {
    custody: SigningKeyRow[];
    bridge: SigningKeyRow[];
  };
  webtriggerUrls: { telemetryIngest: string | null; netboxAck: string | null };
  validatorHeartbeat: { issueKey?: string; at?: number } | null;
  openIntegrityFindings: Array<{
    finding_id: string;
    kind: string;
    subject_ref: string;
    severity: string;
    detected_at?: number;
  }>;
}

interface ValidatorProbeResult {
  ok: boolean;
  status: 'ATTACHED' | 'NOT_ATTACHED' | 'INCONCLUSIVE';
  probeIssueKey: string | null;
  transitionHttpStatus: number | null;
  detail: string;
  cleanupOk: boolean;
  cleanupError?: string;
}

interface CapabilityProbeResult {
  ok: boolean;
  capabilities: {
    probedAt: number;
    jsmAvailable: boolean;
    assetsAvailable: boolean;
    llmAvailable: boolean;
    llmModel: string | null;
  };
}

interface JobProgress {
  job_id: string;
  job_type: string;
  status: string;
  progress_ppm: number;
  last_error?: string | null;
}

const STEPS: ReadonlyArray<{ num: 1 | 2 | 3 | 4 | 5 | 6; title: string }> = [
  { num: 1, title: '1. Ops & JSM' },
  { num: 2, title: '2. Cages & Bridge' },
  { num: 3, title: '3. Signing Keys' },
  { num: 4, title: '4. Webtriggers & CLI' },
  { num: 5, title: '5. Validator Gate' },
  { num: 6, title: '6. Seed & Health' },
];

function parseAaidsToCsv(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed.map(String).join(', ');
  } catch {
    // fallback raw
  }
  return raw || '';
}

function formatMinutesAgo(tsMs: number): string {
  const mins = Math.max(0, Math.round((Date.now() - tsMs) / 60_000));
  return mins === 0 ? 'just now' : `${mins} min ago`;
}

export default function AdminPage() {
  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5 | 6>(1);
  const [setup, setSetup] = useState<AdminSetupPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Step 1 state
  const [opsKey, setOpsKey] = useState('ITO');
  const [serviceDeskId, setServiceDeskId] = useState('');
  const [waveRequestTypeId, setWaveRequestTypeId] = useState('');
  const [jsmAvailable, setJsmAvailable] = useState(true);
  const [netboxTargetKind, setNetboxTargetKind] = useState<'MODULE' | 'INVENTORY_ITEM'>('MODULE');
  const [powerOnMin, setPowerOnMin] = useState('30');
  const [burnInHours, setBurnInHours] = useState('24');

  // Step 2 state
  const [cages, setCages] = useState<EditableCage[]>([]);
  const [bindInputs, setBindInputs] = useState<Record<string, string>>({});
  const [driftMcpOnlyConfirmed, setDriftMcpOnlyConfirmed] = useState(false);

  // Step 3 state (HMAC secret displayed ONCE in memory only)
  const [hmacSecretOnce, setHmacSecretOnce] = useState<{
    keyId: string;
    secretOnce: string;
    previousKeyId: string | null;
  } | null>(null);

  // Step 5 state
  const [validatorProbe, setValidatorProbe] = useState<ValidatorProbeResult | null>(null);

  // Step 6 state
  const [capProbe, setCapProbe] = useState<CapabilityProbeResult['capabilities'] | null>(null);
  const [seedVal, setSeedVal] = useState('20261222');
  const [seedProfile, setSeedProfile] = useState<'S' | 'L'>('S');
  const [activeJob, setActiveJob] = useState<JobProgress | null>(null);
  const [cleanupReport, setCleanupReport] = useState<string | null>(null);

  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const pollTimerRef = useRef<number | null>(null);

  const loadSetup = useCallback(async () => {
    try {
      const res = await invokeResolver<AdminSetupPayload>('admin.getSetup');
      setSetup(res);
      if (res.config?.opsProjectKey) setOpsKey(res.config.opsProjectKey);
      if (res.config?.serviceDeskId) setServiceDeskId(res.config.serviceDeskId);
      if (res.config?.waveRequestTypeId) setWaveRequestTypeId(res.config.waveRequestTypeId);
      if (typeof res.config?.jsmAvailable === 'boolean') setJsmAvailable(res.config.jsmAvailable);
      if (res.config?.netboxTargetKind) setNetboxTargetKind(res.config.netboxTargetKind);
      if (res.config?.swapPowerOnWindowMin) setPowerOnMin(String(res.config.swapPowerOnWindowMin));
      if (res.config?.burnInSoakHours) setBurnInHours(String(res.config.burnInSoakHours));
      setDriftMcpOnlyConfirmed(Boolean(res.config?.driftDeltasViaMcpOnlyConfirmed));
      setCages(
        (res.cages ?? []).map((c) => ({
          cageId: c.cage_id,
          siteCode: c.site_code || 'SJC1',
          hall: c.hall || 'H1',
          projectKey: c.project_key,
          techCapSwaps: Number(c.tech_cap_swaps ?? 6),
          laborCents: Number(c.labor_cents ?? 12_000),
          remoteHandsCsv: parseAaidsToCsv(c.remote_hands_aaids),
          bridgeIssueKey: c.bridge_issue_key,
        })),
      );
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void loadSetup();
    return () => {
      if (pollTimerRef.current !== null) window.clearInterval(pollTimerRef.current);
    };
  }, [loadSetup]);

  const goToStep = (next: 1 | 2 | 3 | 4 | 5 | 6) => {
    setStep(next);
    window.setTimeout(() => stepHeadingRef.current?.focus(), 0);
  };

  const startJobPolling = (jobId: string) => {
    if (pollTimerRef.current !== null) window.clearInterval(pollTimerRef.current);
    const poll = async () => {
      try {
        const res = await invokeResolver<{ ok: boolean; job: JobProgress }>('getJob', { jobId });
        setActiveJob(res.job);
        if (res.job.status === 'DONE' || res.job.status === 'FAILED') {
          if (pollTimerRef.current !== null) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
          if (res.job.status === 'DONE' && res.job.job_type === 'SEED_DEMO') {
            setStatusMsg(`Demo Seed completed (100% · job ${res.job.job_id.slice(0, 10)}).`);
          } else if (res.job.status === 'FAILED' && res.job.last_error) {
            setErrorMsg(`${res.job.job_type} failed: ${res.job.last_error}`);
          }
          await loadSetup();
        }
      } catch {
        // stop quietly on transient test mock absence
      }
    };
    void poll();
    pollTimerRef.current = window.setInterval(() => void poll(), 2000);
  };

  // Step 1 save
  const onSaveStep1 = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await invokeResolver('saveSetup', {
        opsProjectKey: opsKey.trim().toUpperCase(),
        ...(serviceDeskId.trim() ? { serviceDeskId: serviceDeskId.trim() } : {}),
        ...(waveRequestTypeId.trim() ? { waveRequestTypeId: waveRequestTypeId.trim() } : {}),
        jsmAvailable,
        netboxTargetKind,
        swapPowerOnWindowMin: Math.max(1, Number.parseInt(powerOnMin, 10) || 30),
        burnInSoakHours: Math.max(1, Number.parseInt(burnInHours, 10) || 24),
      });
      setStatusMsg(`Saved Step 1 setup (Ops Project ${opsKey.trim().toUpperCase()}).`);
      await loadSetup();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Step 2 save cages & bridge binding
  const missingBridgeCages = cages.filter((c) => !c.bridgeIssueKey);
  const step2Valid = cages.length === 0 || missingBridgeCages.length === 0 || driftMcpOnlyConfirmed;

  const buildCagePayload = (list: EditableCage[]) =>
    list.map((c) => ({
      cageId: c.cageId.trim(),
      siteCode: c.siteCode.trim() || 'SJC1',
      hall: c.hall.trim() || 'H1',
      projectKey: c.projectKey.trim().toUpperCase(),
      techCapSwaps: Math.max(1, Number(c.techCapSwaps) || 6),
      laborCents: Math.max(0, Number(c.laborCents) || 0),
      remoteHandsAaids: c.remoteHandsCsv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      bridgeIssueKey: c.bridgeIssueKey,
    }));

  const onRemoveCage = async (idx: number, cageId: string) => {
    const trimmed = cageId.trim();
    const persisted = (setup?.cages ?? []).some((c) => c.cage_id === trimmed);
    if (!persisted) {
      setCages((prev) => prev.filter((_, i) => i !== idx));
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await invokeResolver('deleteCage', { cageId: trimmed });
      setStatusMsg(`Removed empty cage ${trimmed}.`);
      await loadSetup();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onSaveCages = async () => {
    if (cages.length === 0) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await invokeResolver('saveCages', { cages: buildCagePayload(cages) });
      await invokeResolver('saveSetup', { driftDeltasViaMcpOnlyConfirmed: driftMcpOnlyConfirmed });
      setStatusMsg(`Saved ${cages.length} cage configuration(s).`);
      await loadSetup();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const ensureCagePersisted = async (cageId: string) => {
    const target = cages.find((c) => c.cageId === cageId);
    if (!target) return;
    const existing = setup?.cages.find((c) => c.cage_id === cageId);
    if (!existing || existing.project_key !== target.projectKey.trim().toUpperCase()) {
      await invokeResolver('saveCages', { cages: buildCagePayload([target]) });
    }
  };

  const onCreateBridgeIssue = async (cageId: string) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await ensureCagePersisted(cageId);
      const res = await invokeResolver<{ cageId: string; issueKey: string }>('createBridgeIssue', {
        cageId,
        clientRequestId: createClientRequestId('brgcreate'),
      });
      setCages((prev) => prev.map((c) => (c.cageId === res.cageId ? { ...c, bridgeIssueKey: res.issueKey } : c)));
      setStatusMsg(`Created & bound NetBox bridge issue ${res.issueKey} for cage ${res.cageId}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onBindBridgeIssue = async (cageId: string) => {
    const issueKey = (bindInputs[cageId] ?? '').trim().toUpperCase();
    if (!issueKey) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await ensureCagePersisted(cageId);
      const res = await invokeResolver<{ cageId: string; issueKey: string }>('bindBridgeIssue', {
        cageId,
        issueKey,
        clientRequestId: createClientRequestId('brgbind'),
      });
      setCages((prev) => prev.map((c) => (c.cageId === res.cageId ? { ...c, bridgeIssueKey: res.issueKey } : c)));
      setStatusMsg(`Validated & bound existing bridge issue ${res.issueKey} to cage ${res.cageId}.`);
      setBindInputs((prev) => ({ ...prev, [cageId]: '' }));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Step 3 key rotations
  const onRotateHmac = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await invokeResolver<{
        keyId: string;
        secretOnce: string;
        previousKeyId: string | null;
      }>('rotateHmac');
      setHmacSecretOnce(res);
      setStatusMsg(`Rotated HMAC secret (${res.keyId}). Copy now — never displayed again.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onRotateSigningKey = async (purpose: 'CUSTODY' | 'BRIDGE') => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await invokeResolver<{ keyId: string; purpose: string }>('rotateSigningKey', { purpose });
      setStatusMsg(`Generated new Ed25519 ${res.purpose} signing key ${res.keyId}.`);
      await loadSetup();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Step 5 validator live probe & heartbeat
  const onVerifyValidatorLive = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await invokeResolver<ValidatorProbeResult>('probeValidatorLive');
      setValidatorProbe(res);
      await loadSetup();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Step 6 capabilities, seed, cleanup, integrity
  const onProbeCapabilities = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await invokeResolver<CapabilityProbeResult>('probeCapabilities');
      setCapProbe(res.capabilities);
      setStatusMsg('Capability probe completed.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onSeedDemo = async () => {
    setBusy(true);
    setErrorMsg(null);
    setCleanupReport(null);
    try {
      const seedNum = Number.parseInt(seedVal, 10) || 20261222;
      const res = await invokeResolver<{ jobId: string; coalesced: boolean }>('seedDemo', {
        seed: seedNum,
        profile: seedProfile,
        clientRequestId: createClientRequestId('seed'),
      });
      setStatusMsg(`Demo Seed (${seedProfile === 'L' ? '16,384' : '2,048'} GPUs, seed ${seedNum}) queued: ${res.jobId}`);
      startJobPolling(res.jobId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onCleanupDemo = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await invokeResolver<{ jobId: string; batchId: string }>('cleanupDemo', {});
      setCleanupReport(`Cleanup queued for batch ${res.batchId} (job ${res.jobId}).`);
      startJobPolling(res.jobId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const runnerConfigSnippet = `# netbox-sync-agent runner config (zero-egress pull from Jira entity properties)
jira_jql: 'issue.property[hotswap_dcim].ackState = "PENDING"'
ack_webtrigger_url: '${setup?.webtriggerUrls.netboxAck ?? '<provisioned-after-deploy>'}'
telemetry_ingest_url: '${setup?.webtriggerUrls.telemetryIngest ?? '<provisioned-after-deploy>'}'
bridge_public_key_b64: '${setup?.publicKeys?.bridge?.[0]?.public_key_b64 ?? '<rotate-in-step-3>'}'
# Run: netbox-sync-agent apply --dry-run   (or --execute && netbox-sync-agent ack)`;

  const heartbeat = setup?.validatorHeartbeat;

  return (
    <main class="hs-panel-surface" aria-label="HOTSWAP-THERMAL Administration" data-testid="admin-wizard">
      <div class="hs-banner">
        <div>
          <div class="hs-meta">ADMINISTRATION · 6-STEP DRAWING SET WIZARD</div>
          <h1 class="hs-wordmark" style={{ fontSize: '16px', marginTop: '2px' }}>
            HOTSWAP-THERMAL Setup
          </h1>
        </div>
        <span class="hs-chip hs-chip-opt">RUNS ON ATLASSIAN · ZERO EGRESS</span>
      </div>

      {/* 6-Step Progress Navigation (`aria-current="step"`) */}
      <nav aria-label="Setup wizard steps">
        <ol class="hs-wizard-steps">
          {STEPS.map((s) => (
            <li key={s.num}>
              <button
                type="button"
                class="hs-wizard-step-btn"
                aria-current={step === s.num ? 'step' : undefined}
                onClick={() => goToStep(s.num)}
                data-testid={`wizard-step-${s.num}`}
              >
                {s.title}
              </button>
            </li>
          ))}
        </ol>
      </nav>

      {errorMsg && (
        <div class="hs-portal-banner hs-portal-banner-fault" role="alert">
          {errorMsg}
        </div>
      )}
      {statusMsg && (
        <div class="hs-portal-banner hs-portal-banner-ok" role="status">
          {statusMsg}
        </div>
      )}

      {/* STEP 1: OPS PROJECT & JSM */}
      {step === 1 && (
        <form class="hs-section" onSubmit={(e) => void onSaveStep1(e)} data-testid="admin-step-1">
          <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title">
            STEP 1 · OPS PROJECT &amp; JSM REQUEST TYPE
          </h2>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' }}>
            <div>
              <label for="hs-admin-ops" class="hs-meta">
                OPS PROJECT KEY (REQUIRED)
              </label>
              <input
                id="hs-admin-ops"
                type="text"
                required
                class="hs-input"
                style={{ width: '100%' }}
                value={opsKey}
                onInput={(e) => setOpsKey((e.currentTarget as HTMLInputElement).value)}
              />
            </div>
            <div>
              <label for="hs-admin-desk" class="hs-meta">
                JSM SERVICE DESK ID
              </label>
              <input
                id="hs-admin-desk"
                type="text"
                class="hs-input"
                style={{ width: '100%' }}
                placeholder="e.g. 1"
                value={serviceDeskId}
                onInput={(e) => setServiceDeskId((e.currentTarget as HTMLInputElement).value)}
              />
            </div>
            <div>
              <label for="hs-admin-reqtype" class="hs-meta">
                WAVE REQUEST TYPE ID
              </label>
              <input
                id="hs-admin-reqtype"
                type="text"
                class="hs-input"
                style={{ width: '100%' }}
                placeholder="e.g. 12"
                value={waveRequestTypeId}
                onInput={(e) => setWaveRequestTypeId((e.currentTarget as HTMLInputElement).value)}
              />
            </div>
            <div>
              <label for="hs-admin-nb-kind" class="hs-meta">
                NETBOX TARGET KIND
              </label>
              <select
                id="hs-admin-nb-kind"
                class="hs-input"
                style={{ width: '100%' }}
                value={netboxTargetKind}
                onChange={(e) =>
                  setNetboxTargetKind((e.currentTarget as HTMLSelectElement).value as 'MODULE' | 'INVENTORY_ITEM')
                }
              >
                <option value="MODULE">MODULE (NetBox 4.x)</option>
                <option value="INVENTORY_ITEM">INVENTORY_ITEM</option>
              </select>
            </div>
            <div>
              <label for="hs-admin-pwron" class="hs-meta">
                POWER-ON WINDOW (MINUTES)
              </label>
              <input
                id="hs-admin-pwron"
                type="number"
                min={1}
                max={1440}
                class="hs-input"
                style={{ width: '100%' }}
                value={powerOnMin}
                onInput={(e) => setPowerOnMin((e.currentTarget as HTMLInputElement).value)}
              />
            </div>
            <div>
              <label for="hs-admin-soak" class="hs-meta">
                BURN-IN SOAK HOURS
              </label>
              <input
                id="hs-admin-soak"
                type="number"
                min={1}
                max={168}
                class="hs-input"
                style={{ width: '100%' }}
                value={burnInHours}
                onInput={(e) => setBurnInHours((e.currentTarget as HTMLInputElement).value)}
              />
            </div>
          </div>

          <label class="hs-portal-check" style={{ marginTop: '8px' }}>
            <input
              type="checkbox"
              checked={jsmAvailable}
              onChange={(e) => setJsmAvailable((e.currentTarget as HTMLInputElement).checked)}
            />
            <span>JSM Customer Portal available for zero-seat-tax Remote-Hands cut-sheets</span>
          </label>

          <div style={{ display: 'flex', gap: '8px', marginTop: '10px' }}>
            <button type="submit" class="hs-btn hs-btn-primary" disabled={busy} data-testid="btn-save-step1">
              {busy ? 'Saving…' : 'Save Step 1'}
            </button>
            <button type="button" class="hs-btn" onClick={() => goToStep(2)}>
              Next: Cages &amp; Bridge →
            </button>
          </div>
        </form>
      )}

      {/* STEP 2: CAGE <-> PROJECT MAP, TECH CAP & BRIDGE ISSUE BINDING (`T-UX-41..42`) */}
      {step === 2 && (
        <div class="hs-section" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }} data-testid="admin-step-2">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title" style={{ margin: 0 }}>
              STEP 2 · CAGES, TECH CAP (tech_cap_swaps) &amp; NETBOX BRIDGE BINDING
            </h2>
            <button
              type="button"
              class="hs-btn"
              onClick={() =>
                setCages((prev) => [
                  ...prev,
                  {
                    cageId: `SPC-${String.fromCharCode(65 + prev.length)}`,
                    siteCode: 'SJC1',
                    hall: 'H1',
                    projectKey: opsKey || 'ITO',
                    techCapSwaps: 6,
                    laborCents: 12_000,
                    remoteHandsCsv: '',
                    bridgeIssueKey: null,
                  },
                ])
              }
            >
              + Add Cage
            </button>
          </div>

          <table class="hs-table">
            <thead>
              <tr>
                <th scope="col">Cage ID</th>
                <th scope="col">Project</th>
                <th scope="col">Tech Cap (Swaps)</th>
                <th scope="col">Remote-Hands AAIDs</th>
                <th scope="col">NetBox Bridge Issue</th>
              </tr>
            </thead>
            <tbody>
              {cages.map((c, idx) => (
                <tr key={`${c.cageId}:${idx}`}>
                  <td>
                    <input
                      type="text"
                      aria-label={`Cage ID row ${idx + 1}`}
                      class="hs-input"
                      style={{ width: '88px' }}
                      value={c.cageId}
                      onInput={(e) => {
                        const val = (e.currentTarget as HTMLInputElement).value;
                        setCages((prev) => prev.map((r, i) => (i === idx ? { ...r, cageId: val } : r)));
                      }}
                    />
                  </td>
                  <td>
                    <input
                      type="text"
                      aria-label={`Project key for ${c.cageId}`}
                      class="hs-input"
                      style={{ width: '76px' }}
                      value={c.projectKey}
                      onInput={(e) => {
                        const val = (e.currentTarget as HTMLInputElement).value.toUpperCase();
                        setCages((prev) => prev.map((r, i) => (i === idx ? { ...r, projectKey: val } : r)));
                      }}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      min={1}
                      max={64}
                      aria-label={`Tech cap swaps for ${c.cageId}`}
                      class="hs-input"
                      style={{ width: '64px' }}
                      value={c.techCapSwaps}
                      onInput={(e) => {
                        const val = Number.parseInt((e.currentTarget as HTMLInputElement).value, 10) || 1;
                        setCages((prev) => prev.map((r, i) => (i === idx ? { ...r, techCapSwaps: val } : r)));
                      }}
                    />
                  </td>
                  <td>
                    <input
                      type="text"
                      aria-label={`Remote hands AAIDs for ${c.cageId}`}
                      class="hs-input"
                      style={{ width: '160px' }}
                      placeholder="aaid-1, aaid-2"
                      value={c.remoteHandsCsv}
                      onInput={(e) => {
                        const val = (e.currentTarget as HTMLInputElement).value;
                        setCages((prev) => prev.map((r, i) => (i === idx ? { ...r, remoteHandsCsv: val } : r)));
                      }}
                    />
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' }}>
                      {c.bridgeIssueKey ? (
                        <span class="hs-chip hs-chip-ok" data-testid={`bridge-bound-${c.cageId}`}>
                          {c.bridgeIssueKey} ✓
                        </span>
                      ) : (
                        <span class="hs-chip hs-chip-warn">UNBOUND</span>
                      )}
                      <button
                        type="button"
                        class="hs-btn hs-btn-primary"
                        disabled={busy}
                        onClick={() => void onCreateBridgeIssue(c.cageId)}
                        data-testid={`btn-create-bridge-${c.cageId}`}
                      >
                        Create bridge issue
                      </button>
                      <input
                        type="text"
                        aria-label={`Existing issue key to bind for ${c.cageId}`}
                        class="hs-input"
                        style={{ width: '92px' }}
                        placeholder="ITO-101"
                        value={bindInputs[c.cageId] ?? ''}
                        onInput={(e) =>
                          setBindInputs((prev) => ({
                            ...prev,
                            [c.cageId]: (e.currentTarget as HTMLInputElement).value.toUpperCase(),
                          }))
                        }
                      />
                      <button
                        type="button"
                        class="hs-btn"
                        disabled={busy || !(bindInputs[c.cageId] ?? '').trim()}
                        onClick={() => void onBindBridgeIssue(c.cageId)}
                        data-testid={`btn-bind-bridge-${c.cageId}`}
                      >
                        Bind existing
                      </button>
                      <button
                        type="button"
                        class="hs-btn hs-btn-danger"
                        disabled={busy}
                        onClick={() => void onRemoveCage(idx, c.cageId)}
                        data-testid={`btn-remove-cage-${c.cageId}`}
                      >
                        Remove
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {missingBridgeCages.length > 0 && (
            <div class="hs-portal-banner hs-portal-banner-warn" data-testid="step2-bridge-validation-warning">
              <strong>
                {missingBridgeCages.length} cage(s) lack a bound NetBox bridge issue (
                {missingBridgeCages.map((c) => c.cageId).join(', ')}).
              </strong>
              <label class="hs-portal-check">
                <input
                  type="checkbox"
                  checked={driftMcpOnlyConfirmed}
                  onChange={(e) => setDriftMcpOnlyConfirmed((e.currentTarget as HTMLInputElement).checked)}
                  data-testid="chk-drift-mcp-only"
                />
                <span>DRIFT deltas via MCP/CLI only (explicitly bypass cage bridge issue requirement)</span>
              </label>
            </div>
          )}

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" class="hs-btn" onClick={() => goToStep(1)}>
              ← Step 1
            </button>
            <button
              type="button"
              class="hs-btn hs-btn-primary"
              disabled={busy || cages.length === 0}
              onClick={() => void onSaveCages()}
              data-testid="btn-save-cages"
            >
              Save Cages
            </button>
            <button
              type="button"
              class="hs-btn"
              disabled={!step2Valid}
              onClick={() => goToStep(3)}
              data-testid="btn-step2-next"
            >
              Next: Signing Keys →
            </button>
          </div>
        </div>
      )}

      {/* STEP 3: CRYPTOGRAPHIC KEYS */}
      {step === 3 && (
        <div class="hs-section" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }} data-testid="admin-step-3">
          <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title" style={{ margin: 0 }}>
            STEP 3 · WEBTRIGGER HMAC &amp; ED25519 SIGNING KEYS
          </h2>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              class="hs-btn hs-btn-primary"
              disabled={busy}
              onClick={() => void onRotateHmac()}
              data-testid="btn-rotate-hmac"
            >
              Generate / Rotate HMAC Secret
            </button>
            <button
              type="button"
              class="hs-btn"
              disabled={busy}
              onClick={() => void onRotateSigningKey('CUSTODY')}
              data-testid="btn-rotate-custody-key"
            >
              {(setup?.publicKeys?.custody.length ?? 0) === 0
                ? 'Generate Custody Ed25519 Key'
                : 'Rotate Custody Ed25519 Key'}
            </button>
            <button
              type="button"
              class="hs-btn"
              disabled={busy}
              onClick={() => void onRotateSigningKey('BRIDGE')}
              data-testid="btn-rotate-bridge-key"
            >
              {(setup?.publicKeys?.bridge.length ?? 0) === 0
                ? 'Generate Bridge Ed25519 Key'
                : 'Rotate Bridge Ed25519 Key'}
            </button>
          </div>

          {hmacSecretOnce && (
            <div class="hs-portal-banner hs-portal-banner-warn" role="alert" data-testid="hmac-secret-once-panel">
              <strong>ONE-TIME HMAC SECRET — COPY NOW (NEVER SHOWN AGAIN)</strong>
              <div class="hs-mono" style={{ fontSize: '12px', wordBreak: 'break-all' }}>
                keyId: {hmacSecretOnce.keyId} · secret: {hmacSecretOnce.secretOnce}
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                <CopyButton value={hmacSecretOnce.secretOnce} label="Copy HMAC Secret" />
                <button type="button" class="hs-btn" onClick={() => setHmacSecretOnce(null)}>
                  I have stored this secret
                </button>
              </div>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '10px' }}>
            <div class="hs-portal-section">
              <div class="hs-meta">CUSTODY ED25519 PUBLIC KEYS ({setup?.publicKeys?.custody.length ?? 0})</div>
              {(setup?.publicKeys?.custody ?? []).map((k) => (
                <div key={k.key_id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                  <span class="hs-mono" style={{ fontSize: '11px' }}>
                    {k.key_id} {k.retired_at > 0 ? '(RETIRED)' : '(ACTIVE)'}
                  </span>
                  <CopyButton value={k.public_key_b64} label="Copy PubKey" compact />
                </div>
              ))}
            </div>
            <div class="hs-portal-section">
              <div class="hs-meta">BRIDGE ED25519 PUBLIC KEYS ({setup?.publicKeys?.bridge.length ?? 0})</div>
              {(setup?.publicKeys?.bridge ?? []).map((k) => (
                <div key={k.key_id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                  <span class="hs-mono" style={{ fontSize: '11px' }}>
                    {k.key_id} {k.retired_at > 0 ? '(RETIRED)' : '(ACTIVE)'}
                  </span>
                  <CopyButton value={k.public_key_b64} label="Copy PubKey" compact />
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" class="hs-btn" onClick={() => goToStep(2)}>
              ← Step 2
            </button>
            <button type="button" class="hs-btn" onClick={() => goToStep(4)}>
              Next: Webtriggers &amp; CLI →
            </button>
          </div>
        </div>
      )}

      {/* STEP 4: WEBTRIGGER URLS & RUNNER CONFIG */}
      {step === 4 && (
        <div class="hs-section" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }} data-testid="admin-step-4">
          <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title" style={{ margin: 0 }}>
            STEP 4 · WEBTRIGGER ENDPOINTS &amp; NETBOX-SYNC-AGENT CONFIG
          </h2>

          <dl class="hs-explain-kv">
            <dt>Telemetry Ingest Webtrigger</dt>
            <dd>
              {setup?.webtriggerUrls.telemetryIngest ? (
                <CopyButton value={setup.webtriggerUrls.telemetryIngest} label="Copy Ingest URL" compact />
              ) : (
                'Not provisioned yet'
              )}
            </dd>
            <dt>NetBox ACK Webtrigger</dt>
            <dd>
              {setup?.webtriggerUrls.netboxAck ? (
                <CopyButton value={setup.webtriggerUrls.netboxAck} label="Copy ACK URL" compact />
              ) : (
                'Not provisioned yet'
              )}
            </dd>
          </dl>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span class="hs-meta">NETBOX SYNC AGENT CONFIG SNIPPET</span>
            <CopyButton value={runnerConfigSnippet} label="Copy Runner Config" />
          </div>
          <pre
            class="hs-mono"
            style={{
              margin: 0,
              padding: '8px',
              background: 'var(--hs-bg-0)',
              border: '1px solid var(--hs-line)',
              fontSize: '11px',
              whiteSpace: 'pre-wrap',
            }}
          >
            {runnerConfigSnippet}
          </pre>

          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" class="hs-btn" onClick={() => goToStep(3)}>
              ← Step 3
            </button>
            <button type="button" class="hs-btn" onClick={() => goToStep(5)}>
              Next: Validator Gate →
            </button>
          </div>
        </div>
      )}

      {/* STEP 5: WORKFLOW VALIDATOR (PASSIVE HEARTBEAT + LIVE PROBE) */}
      {step === 5 && (
        <div class="hs-section" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }} data-testid="admin-step-5">
          <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title" style={{ margin: 0 }}>
            STEP 5 · WORKFLOW VALIDATOR (verified-swap-gate)
          </h2>
          <p style={{ margin: 0, fontSize: '12px', color: 'var(--hs-text-2)' }}>
            HOTSWAP-THERMAL requests zero <code>manage:jira-configuration</code> scope. Attach the{' '}
            <strong>HOTSWAP Verified Swap Gate</strong> workflow validator to the Done/Resolve transition of your Ops
            project workflow in{' '}
            <a
              href={`/jira/settings/projects/${encodeURIComponent(opsKey || 'ITO')}/workflows`}
              target="_top"
              style={{ color: 'var(--hs-optimal)' }}
              data-testid="workflow-editor-link"
              onClick={(e) => {
                e.preventDefault();
                void openHostPath(`/jira/settings/projects/${encodeURIComponent(opsKey || 'ITO')}/workflows`);
              }}
            >
              Jira Project Settings → Workflows ({opsKey || 'ITO'})
            </a>
            .
          </p>

          <div class="hs-portal-section" data-testid="validator-heartbeat-panel">
            <div class="hs-meta">(a) PASSIVE VALIDATOR HEARTBEAT (validator.lastSeen)</div>
            <div class="hs-mono" style={{ fontSize: '12px', color: heartbeat?.at ? 'var(--hs-verified)' : 'var(--hs-warn)' }}>
              {heartbeat?.at && heartbeat.issueKey
                ? `Invoked ${formatMinutesAgo(heartbeat.at)} on ${heartbeat.issueKey} ✓`
                : 'Never invoked'}
            </div>
          </div>

          <div class="hs-portal-section" data-testid="validator-live-probe-panel">
            <div class="hs-meta">(b) LIVE ATTACHMENT PROBE (probeValidatorLive)</div>
            <p style={{ margin: 0, fontSize: '12px', color: 'var(--hs-text-2)' }}>
              Creates a temporary probe issue + unverified wave, attempts Done transition as you, checks for validator
              enforcement, and deletes all probe artifacts.
            </p>
            <div>
              <button
                type="button"
                class="hs-btn hs-btn-primary"
                disabled={busy}
                onClick={() => void onVerifyValidatorLive()}
                data-testid="btn-verify-validator-live"
              >
                {busy ? 'Probing…' : 'Verify validator live'}
              </button>
            </div>

            {validatorProbe && (
              <div
                class={`hs-portal-banner ${
                  validatorProbe.status === 'ATTACHED' ? 'hs-portal-banner-ok' : 'hs-portal-banner-warn'
                }`}
                role="status"
                data-testid="validator-probe-result"
              >
                <strong>
                  STATUS: {validatorProbe.status} (HTTP {validatorProbe.transitionHttpStatus ?? '—'})
                </strong>
                <span>{validatorProbe.detail}</span>
                <span class="hs-meta">
                  Probe cleanup: {validatorProbe.cleanupOk ? 'CLEAN ✓' : `FAILED (${validatorProbe.cleanupError})`}
                </span>
              </div>
            )}
          </div>

          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" class="hs-btn" onClick={() => goToStep(4)}>
              ← Step 4
            </button>
            <button type="button" class="hs-btn" onClick={() => goToStep(6)}>
              Next: Seed &amp; Health →
            </button>
          </div>
        </div>
      )}

      {/* STEP 6: CAPABILITY PROBE, DEMO SEEDER, CLEANUP, INTEGRITY & ABOUT */}
      {step === 6 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }} data-testid="admin-step-6">
          <div class="hs-section" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title" style={{ margin: 0 }}>
              STEP 6 · CAPABILITIES, DEMO HALL SEEDER &amp; CLEANUP
            </h2>

            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                class="hs-btn"
                disabled={busy}
                onClick={() => void onProbeCapabilities()}
                data-testid="btn-probe-capabilities"
              >
                Probe Capabilities
              </button>
              <label for="hs-seed-input" class="hs-meta">
                SEED
              </label>
              <input
                id="hs-seed-input"
                type="text"
                class="hs-input"
                style={{ width: '96px' }}
                value={seedVal}
                onInput={(e) => setSeedVal((e.currentTarget as HTMLInputElement).value)}
              />
              <select
                aria-label="Seed profile size"
                class="hs-input"
                value={seedProfile}
                onChange={(e) => setSeedProfile((e.currentTarget as HTMLSelectElement).value as 'S' | 'L')}
              >
                <option value="S">Profile S (2,048 GPUs)</option>
                <option value="L">Profile L (16,384 GPUs)</option>
              </select>
              <button
                type="button"
                class="hs-btn hs-btn-primary"
                disabled={busy}
                onClick={() => void onSeedDemo()}
                data-testid="btn-seed-demo"
              >
                Seed demo hall (2,048 GPUs)
              </button>
              <button
                type="button"
                class="hs-btn hs-btn-danger"
                disabled={busy}
                onClick={() => void onCleanupDemo()}
                data-testid="btn-cleanup-demo"
              >
                Cleanup demo
              </button>
            </div>

            {capProbe && (
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }} data-testid="cap-probe-chips">
                <span class={`hs-chip ${capProbe.jsmAvailable ? 'hs-chip-ok' : 'hs-chip-warn'}`}>
                  JSM: {capProbe.jsmAvailable ? 'AVAILABLE' : 'ABSENT'}
                </span>
                <span class={`hs-chip ${capProbe.assetsAvailable ? 'hs-chip-ok' : ''}`}>
                  ASSETS: {capProbe.assetsAvailable ? 'AVAILABLE' : 'OPTIONAL'}
                </span>
                <span class={`hs-chip ${capProbe.llmAvailable ? 'hs-chip-ok' : ''}`}>
                  LLM: {capProbe.llmAvailable ? capProbe.llmModel : 'TEMPLATE FALLBACK'}
                </span>
              </div>
            )}

            {activeJob && (
              <div class="hs-portal-section" data-testid="seed-job-progress">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span class="hs-mono" style={{ fontSize: '11px' }}>
                    {activeJob.job_type} ({activeJob.job_id.slice(0, 10)}) · {activeJob.status}
                  </span>
                  <span class="hs-mono" style={{ fontSize: '11px' }}>
                    {Math.round(activeJob.progress_ppm / 10_000)}%
                  </span>
                </div>
                <progress max={1_000_000} value={activeJob.progress_ppm} style={{ width: '100%', height: '8px' }} />
                {activeJob.last_error && (
                  <span class="hs-meta" style={{ color: 'var(--hs-fault)' }}>
                    {activeJob.last_error}
                  </span>
                )}
              </div>
            )}

            {cleanupReport && (
              <div class="hs-portal-banner hs-portal-banner-ok" role="status" data-testid="cleanup-report">
                {cleanupReport}
              </div>
            )}
          </div>

          {/* INTEGRITY FINDINGS & MAINTENANCE */}
          <div class="hs-section">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 class="hs-section-title" style={{ margin: 0 }}>
                INTEGRITY FINDINGS &amp; DETECTIVE SWEEP ({setup?.openIntegrityFindings.length ?? 0} OPEN)
              </h3>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  class="hs-btn"
                  disabled={busy}
                  onClick={() =>
                    void (async () => {
                      setBusy(true);
                      try {
                        await invokeResolver('runDetectiveNow', { fullSweep: false });
                        setStatusMsg('Detective integrity sweep completed.');
                        await loadSetup();
                      } catch (err) {
                        setErrorMsg(err instanceof Error ? err.message : String(err));
                      } finally {
                        setBusy(false);
                      }
                    })()
                  }
                >
                  Run Detective Now
                </button>
                {cages[0] && (
                  <button
                    type="button"
                    class="hs-btn"
                    disabled={busy}
                    onClick={() =>
                      void (async () => {
                        setBusy(true);
                        try {
                          await invokeResolver('createEpochSeal', { cageId: cages[0]!.cageId });
                          setStatusMsg(`Created Ed25519 epoch seal for cage ${cages[0]!.cageId}.`);
                        } catch (err) {
                          setErrorMsg(err instanceof Error ? err.message : String(err));
                        } finally {
                          setBusy(false);
                        }
                      })()
                    }
                  >
                    Create Epoch Seal ({cages[0].cageId})
                  </button>
                )}
              </div>
            </div>

            {setup && setup.openIntegrityFindings.length > 0 && (
              <table class="hs-table" style={{ marginTop: '8px' }}>
                <thead>
                  <tr>
                    <th scope="col">Kind</th>
                    <th scope="col">Subject</th>
                    <th scope="col">Severity</th>
                    <th scope="col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {setup.openIntegrityFindings.map((f) => (
                    <tr key={f.finding_id}>
                      <td class="hs-mono">{f.kind}</td>
                      <td class="hs-mono">{f.subject_ref}</td>
                      <td>
                        <span class="hs-chip hs-chip-fault">{f.severity}</span>
                      </td>
                      <td>
                        <button
                          type="button"
                          class="hs-btn"
                          disabled={busy}
                          onClick={() =>
                            void (async () => {
                              setBusy(true);
                              try {
                                await invokeResolver('resolveIntegrityFinding', { findingId: f.finding_id });
                                setStatusMsg(`Resolved finding ${f.finding_id.slice(0, 10)}.`);
                                await loadSetup();
                              } catch (err) {
                                setErrorMsg(err instanceof Error ? err.message : String(err));
                              } finally {
                                setBusy(false);
                              }
                            })()
                          }
                        >
                          Resolve
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" class="hs-btn" onClick={() => goToStep(5)}>
              ← Step 5
            </button>
          </div>
        </div>
      )}

      {/* REQUIRED ABOUT SECTION (`05` §6.12: "Complementing Jira Assets") */}
      <div class="hs-section" data-testid="admin-about-section">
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
