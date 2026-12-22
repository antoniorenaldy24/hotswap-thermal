/**
 * Admin Setup Surface (`jira:adminPage` — `hotswap-admin`, `05` v2.2 §6.10, §6.12, `UI-V2-04`, `T-UX-37..42`).
 *
 * Carbon Sheet v2.2 Upgrades:
 * - Quick Start hero (`Set up the demo hall`) orchestrates existing resolvers sequentially in <= 3 clicks:
 *   Ops project -> Signing keys (HMAC shown once + Ed25519 custody/bridge) -> Capability check -> Demo hall seed.
 * - Live `aria-live="polite"` checklist, per-step `Retry {step}` on error, completion banner with `Open rack wall`
 *   (via `@forge/bridge` `router.navigate` with honest fallback text) and numbered `Try these first` guide.
 * - Full 6-Step Advanced Setup inside a clean disclosure (preserving all 6 steps & `data-testid`s),
 *   Integrity Sweep disclosure, and required `"Complementing Jira Assets"` About section.
 * - Zero JSX `style={{}}` props, zero uppercase, zero cyan, zero `vh` units!
 */
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  createClientRequestId,
  invokeResolver,
  navigateToForgeModule,
  openHostPath,
} from '../../../shared/bridge';
import { setCssVars } from '../../../shared/domStyle';
import { CopyButton } from '../../../shared/FallbackModals';
import type {
  AssetsImportResponse,
  AutomationRuleBlueprint,
  DetectiveHealthResponse,
} from '../../../shared/apiTypes';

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

interface ServiceDeskOption {
  id: string;
  projectKey: string;
  projectName: string;
}

interface SearchedUser {
  accountId: string;
  displayName: string;
  emailAddress?: string;
  accountType?: string;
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
  availableDesks?: ServiceDeskOption[];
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

type QuickStepId = 'project' | 'keys' | 'capabilities' | 'seed';
type QuickStepStatus = 'pending' | 'running' | 'done' | 'error';

const STEPS: ReadonlyArray<{ num: 1 | 2 | 3 | 4 | 5 | 6; title: string }> = [
  { num: 1, title: '1. Ops project and request type' },
  { num: 2, title: '2. Cages and NetBox bridge' },
  { num: 3, title: '3. Signing keys' },
  { num: 4, title: '4. Webtriggers and CLI' },
  { num: 5, title: '5. Workflow validator' },
  { num: 6, title: '6. Capabilities, demo data and cleanup' },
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
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [setup, setSetup] = useState<AdminSetupPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [openWallFallback, setOpenWallFallback] = useState<string | null>(null);

  // Quick start state (`UI-V2-04`)
  const [quickSteps, setQuickSteps] = useState<Record<QuickStepId, { status: QuickStepStatus; note?: string }>>({
    project: { status: 'pending' },
    keys: { status: 'pending' },
    capabilities: { status: 'pending' },
    seed: { status: 'pending' },
  });
  const [quickRunning, setQuickRunning] = useState(false);
  const [quickDone, setQuickDone] = useState(false);

  // Step 1 state (never hardcode 'ITO' — populate from saved config or discovered JSM desks)
  const [opsKey, setOpsKey] = useState('');
  const [serviceDeskId, setServiceDeskId] = useState('');
  const [availableDesks, setAvailableDesks] = useState<ServiceDeskOption[]>([]);
  const [waveRequestTypeId, setWaveRequestTypeId] = useState('');
  const [jsmAvailable, setJsmAvailable] = useState(true);
  const [netboxTargetKind, setNetboxTargetKind] = useState<'MODULE' | 'INVENTORY_ITEM'>('MODULE');
  const [powerOnMin, setPowerOnMin] = useState('30');
  const [burnInHours, setBurnInHours] = useState('24');

  // Portal remote-hands customer lookup state (`P0-5`)
  const [portalUserQuery, setPortalUserQuery] = useState('');
  const [portalUserMatches, setPortalUserMatches] = useState<SearchedUser[]>([]);
  const [portalCustomerAaidsCsv, setPortalCustomerAaidsCsv] = useState('');

  // Step 2 state
  const [cages, setCages] = useState<EditableCage[]>([]);
  const [bindInputs, setBindInputs] = useState<Record<string, string>>({});
  const [driftMcpOnlyConfirmed, setDriftMcpOnlyConfirmed] = useState(false);

  // Step 3 state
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
  const [detectiveHealth, setDetectiveHealth] = useState<DetectiveHealthResponse | null>(null);
  const [automationRules, setAutomationRules] = useState<AutomationRuleBlueprint[]>([]);
  const [assetsImportResult, setAssetsImportResult] = useState<AssetsImportResponse | null>(null);

  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const pollTimerRef = useRef<number | null>(null);

  const loadSetup = useCallback(async () => {
    try {
      const res = await invokeResolver<AdminSetupPayload>('admin.getSetup');
      setSetup(res);
      const desks = res.availableDesks ?? [];
      setAvailableDesks(desks);
      if (res.config?.opsProjectKey) {
        setOpsKey(res.config.opsProjectKey);
      } else if (desks[0]?.projectKey) {
        setOpsKey(desks[0].projectKey);
        if (!res.config?.serviceDeskId && desks[0].id) {
          setServiceDeskId(desks[0].id);
        }
      }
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
      setQuickSteps((prev) => ({
        project: res.config?.opsProjectKey
          ? { status: 'done', note: `${res.config.opsProjectKey}${res.config.waveRequestTypeId ? `, request type ${res.config.waveRequestTypeId}` : ''}` }
          : prev.project,
        keys:
          (res.publicKeys?.custody.length ?? 0) > 0 && (res.publicKeys?.bridge.length ?? 0) > 0
            ? { status: 'done', note: 'Custody and bridge keys active' }
            : prev.keys,
        capabilities: prev.capabilities,
        seed: (res.cages ?? []).length >= 4 ? { status: 'done', note: '2,048 GPUs seeded' } : prev.seed,
      }));
      if ((res.cages ?? []).length >= 4 && res.config?.opsProjectKey) {
        setQuickDone(true);
      }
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
    setAdvancedOpen(true);
    setStep(next);
    window.setTimeout(() => stepHeadingRef.current?.focus(), 0);
  };

  const startJobPolling = (jobId: string, onComplete?: (job: JobProgress) => void) => {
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
          if (res.job.status === 'DONE' && (!res.job.job_type || res.job.job_type === 'SEED_DEMO')) {
            // Never keep stale "queued" banner once DONE (`UI-V2-04`)
            const shortId = String(res.job.job_id ?? jobId).slice(0, 10);
            setStatusMsg(`Demo hall ready (100% · job ${shortId}).`);
            setQuickSteps((p) => ({ ...p, seed: { status: 'done', note: '2,048 GPUs ready' } }));
            setQuickDone(true);
            setQuickRunning(false);
          } else if (res.job.status === 'FAILED' && res.job.last_error) {
            setErrorMsg(`${res.job.job_type} failed: ${res.job.last_error}`);
            setQuickSteps((p) => ({ ...p, seed: { status: 'error', note: res.job.last_error ?? 'Seed failed' } }));
            setQuickRunning(false);
          }
          onComplete?.(res.job);
          await loadSetup();
        }
      } catch {
        // ignore transient poll error in tests
      }
    };
    void poll();
    pollTimerRef.current = window.setInterval(() => void poll(), 2000);
  };

  const parsePortalAaids = (): string[] =>
    portalCustomerAaidsCsv
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 10);

  const onSearchPortalUsers = async () => {
    const q = portalUserQuery.trim();
    if (q.length < 2) {
      setErrorMsg('Enter at least 2 characters (email or name) to search Jira users.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await invokeResolver<{ ok: boolean; users: SearchedUser[] }>('admin.searchUsers', { query: q });
      setPortalUserMatches(res.users ?? []);
      if ((res.users ?? []).length === 0) {
        setStatusMsg(`No users found matching "${q}". Add the customer under JSM Project → Customers first.`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onAddPortalCustomerAaid = async (accountId: string, label?: string) => {
    const existing = parsePortalAaids();
    if (!existing.includes(accountId)) {
      setPortalCustomerAaidsCsv([...existing, accountId].join(', '));
    }
    // If demo cages are already seeded, immediately authorize this customer on all existing cages
    if (cages.length > 0) {
      setBusy(true);
      setErrorMsg(null);
      try {
        const res = await invokeResolver<{ ok: boolean; updatedCages: number; totalCages: number }>(
          'admin.addRemoteHandsCustomer',
          { accountId },
        );
        setStatusMsg(
          `Authorized ${label ?? accountId} as remote-hands portal customer on ${res.updatedCages}/${res.totalCages} cages.`,
        );
        await loadSetup();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    } else {
      setStatusMsg(`Added ${label ?? accountId} — will be authorized on all cages when demo hall is seeded.`);
    }
  };

  // Quick Start orchestrator (`UI-V2-04`: cold install -> seeded hall in <= 3 clicks using existing resolvers!)
  const runQuickStart = async (startFrom: QuickStepId = 'project') => {
    const normalizedOpsKey = opsKey.trim().toUpperCase();
    if (startFrom === 'project' && !normalizedOpsKey) {
      setErrorMsg('Select or enter a valid Jira Ops project key before starting setup.');
      setQuickSteps((p) => ({ ...p, project: { status: 'error', note: 'Ops project key is required' } }));
      return;
    }
    setQuickRunning(true);
    setErrorMsg(null);
    setStatusMsg(null);
    const order: QuickStepId[] = ['project', 'keys', 'capabilities', 'seed'];
    const startIdx = order.indexOf(startFrom);

    try {
      if (startIdx <= 0) {
        setQuickSteps((p) => ({ ...p, project: { status: 'running', note: 'Saving ops project…' } }));
        await invokeResolver('saveSetup', {
          opsProjectKey: normalizedOpsKey,
          ...(serviceDeskId.trim() ? { serviceDeskId: serviceDeskId.trim() } : {}),
          ...(waveRequestTypeId.trim() ? { waveRequestTypeId: waveRequestTypeId.trim() } : {}),
          jsmAvailable,
          netboxTargetKind,
          swapPowerOnWindowMin: Math.max(1, Number.parseInt(powerOnMin, 10) || 30),
          burnInSoakHours: Math.max(1, Number.parseInt(burnInHours, 10) || 24),
        });
        setQuickSteps((p) => ({ ...p, project: { status: 'done', note: normalizedOpsKey } }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setQuickSteps((p) => ({ ...p, project: { status: 'error', note: msg } }));
      setQuickRunning(false);
      return;
    }

    try {
      if (startIdx <= 1) {
        setQuickSteps((p) => ({ ...p, keys: { status: 'running', note: 'Creating custody, bridge, and runner keys…' } }));
        if ((setup?.publicKeys?.custody.length ?? 0) === 0) {
          await invokeResolver('rotateSigningKey', { purpose: 'CUSTODY' });
        }
        if ((setup?.publicKeys?.bridge.length ?? 0) === 0) {
          await invokeResolver('rotateSigningKey', { purpose: 'BRIDGE' });
        }
        const hmac = await invokeResolver<{ keyId: string; secretOnce: string; previousKeyId: string | null }>('rotateHmac');
        setHmacSecretOnce(hmac);
        setQuickSteps((p) => ({ ...p, keys: { status: 'done', note: 'Custody, bridge, and runner keys created' } }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setQuickSteps((p) => ({ ...p, keys: { status: 'error', note: msg } }));
      setQuickRunning(false);
      return;
    }

    try {
      if (startIdx <= 2) {
        setQuickSteps((p) => ({ ...p, capabilities: { status: 'running', note: 'Checking SQL, realtime, LLM, and JSM…' } }));
        const probe = await invokeResolver<CapabilityProbeResult>('probeCapabilities');
        setCapProbe(probe.capabilities);
        setQuickSteps((p) => ({
          ...p,
          capabilities: {
            status: 'done',
            note: `JSM ${probe.capabilities.jsmAvailable ? 'available' : 'simulator'} · LLM ${probe.capabilities.llmAvailable ? (probe.capabilities.llmModel ?? 'available') : 'template'}`,
          },
        }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setQuickSteps((p) => ({ ...p, capabilities: { status: 'error', note: msg } }));
      setQuickRunning(false);
      return;
    }

    try {
      if (startIdx <= 3) {
        setQuickSteps((p) => ({ ...p, seed: { status: 'running', note: `Seeding 2,048 GPUs (seed ${seedVal})…` } }));
        const seedNum = Number.parseInt(seedVal, 10) || 20261222;
        const rhAaids = parsePortalAaids();
        const res = await invokeResolver<{ jobId: string; coalesced: boolean }>('seedDemo', {
          seed: seedNum,
          profile: seedProfile,
          ...(rhAaids.length > 0 ? { remoteHandsAaids: rhAaids } : {}),
          clientRequestId: createClientRequestId('seed'),
        });
        startJobPolling(res.jobId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setQuickSteps((p) => ({ ...p, seed: { status: 'error', note: msg } }));
      setQuickRunning(false);
    }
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
      setStatusMsg(`Saved ops project ${opsKey.trim().toUpperCase()}.`);
      await loadSetup();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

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
      setStatusMsg(`Created and bound bridge issue ${res.issueKey} for cage ${res.cageId}.`);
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
      setStatusMsg(`Validated and bound existing bridge issue ${res.issueKey} to cage ${res.cageId}.`);
      setBindInputs((prev) => ({ ...prev, [cageId]: '' }));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onRotateHmac = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await invokeResolver<{ keyId: string; secretOnce: string; previousKeyId: string | null }>('rotateHmac');
      setHmacSecretOnce(res);
      setStatusMsg(`Rotated runner HMAC secret (${res.keyId}). Copy it now — it is shown only once.`);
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
      setStatusMsg(`Generated new Ed25519 ${res.purpose.toLowerCase()} signing key ${res.keyId}.`);
      await loadSetup();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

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

  const onProbeCapabilities = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await invokeResolver<CapabilityProbeResult>('probeCapabilities');
      setCapProbe(res.capabilities);
      setStatusMsg('Capability check completed.');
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
      const rhAaids = parsePortalAaids();
      const res = await invokeResolver<{ jobId: string; coalesced: boolean }>('seedDemo', {
        seed: seedNum,
        profile: seedProfile,
        ...(rhAaids.length > 0 ? { remoteHandsAaids: rhAaids } : {}),
        clientRequestId: createClientRequestId('seed'),
      });
      setStatusMsg(`Seeding demo hall (${seedProfile === 'L' ? '16,384' : '2,048'} GPUs, seed ${seedNum})…`);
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
      setCleanupReport(`Cleaning up demo batch ${res.batchId} (job ${res.jobId.slice(0, 10)})…`);
      setQuickDone(false);
      startJobPolling(res.jobId, (job) => {
        if (job.status === 'DONE') setCleanupReport(`Demo batch ${res.batchId} cleaned up.`);
      });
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
  const seedPct = activeJob ? Math.round(activeJob.progress_ppm / 10_000) : 0;

  const renderStepGlyph = (st: QuickStepStatus) =>
    st === 'done' ? '✓' : st === 'running' ? '●' : st === 'error' ? '×' : '○';

  return (
    <main class="hs-admin-wrap" aria-label="HOTSWAP-THERMAL setup" data-testid="admin-wizard">
      {/* QUICK START HERO (`UI-V2-04`: cold install -> seeded hall in <= 3 clicks) */}
      <section class="hs-section" data-testid="admin-quickstart">
        <div class="hs-col-tight">
          <h1 class="hs-title">Set up the demo hall</h1>
          <p class="hs-lead">
            Seeds a sample hall with 2,048 GPUs so you can inspect fault triage, plan swaps, and test the dual
            certificate. Takes about 90 seconds.
          </p>
        </div>

        <div class="hs-grid-auto" data-testid="quickstart-project-picker">
          <div class="hs-col-tight">
            <label for="hs-qs-ops-key" class="hs-label">
              Ops project key (required)
            </label>
            {availableDesks.length > 0 ? (
              <select
                id="hs-qs-ops-key"
                class="hs-select hs-w-full"
                value={opsKey}
                onChange={(e) => {
                  const nextKey = (e.currentTarget as HTMLSelectElement).value;
                  setOpsKey(nextKey);
                  const found = availableDesks.find((d) => d.projectKey === nextKey);
                  if (found) setServiceDeskId(found.id);
                }}
                data-testid="select-qs-ops-project"
              >
                <option value="">Select a Jira / JSM project…</option>
                {availableDesks.map((d) => (
                  <option key={d.id} value={d.projectKey}>
                    {d.projectKey} — {d.projectName} (desk #{d.id})
                  </option>
                ))}
                {opsKey && !availableDesks.some((d) => d.projectKey === opsKey) && (
                  <option value={opsKey}>{opsKey}</option>
                )}
              </select>
            ) : (
              <input
                id="hs-qs-ops-key"
                type="text"
                required
                class="hs-input hs-id hs-w-full"
                placeholder="e.g. ITSM or OPS"
                value={opsKey}
                onInput={(e) => setOpsKey((e.currentTarget as HTMLInputElement).value.toUpperCase())}
                data-testid="input-qs-ops-project"
              />
            )}
          </div>
          <div class="hs-col-tight">
            <label for="hs-qs-rh-search" class="hs-label">
              Remote-hands portal customer (optional — zero-seat vendor)
            </label>
            <div class="hs-row">
              <input
                id="hs-qs-rh-search"
                type="text"
                class="hs-input hs-w-full"
                placeholder="Email or name to look up AAID"
                value={portalUserQuery}
                onInput={(e) => setPortalUserQuery((e.currentTarget as HTMLInputElement).value)}
                data-testid="input-portal-user-search"
              />
              <button
                type="button"
                class="hs-btn hs-btn-sm"
                disabled={busy}
                onClick={() => void onSearchPortalUsers()}
                data-testid="btn-portal-user-search"
              >
                Find
              </button>
            </div>
            {portalUserMatches.length > 0 && (
              <div class="hs-col-tight hs-mt-1">
                {portalUserMatches.slice(0, 5).map((u) => (
                  <div key={u.accountId} class="hs-row-between">
                    <span class="hs-note">
                      {u.displayName} {u.emailAddress ? `(${u.emailAddress})` : ''} ·{' '}
                      <code class="hs-id">{u.accountId.slice(0, 18)}</code>
                    </span>
                    <button
                      type="button"
                      class="hs-btn hs-btn-sm"
                      disabled={busy}
                      onClick={() => void onAddPortalCustomerAaid(u.accountId, u.displayName)}
                      data-testid={`btn-add-rh-${u.accountId}`}
                    >
                      Authorize
                    </button>
                  </div>
                ))}
              </div>
            )}
            {portalCustomerAaidsCsv && (
              <span class="hs-note">Queued remote-hands AAIDs: {portalCustomerAaidsCsv}</span>
            )}
          </div>
        </div>

        <ul class="hs-checklist" aria-live="polite" data-testid="quickstart-checklist">
          {(
            [
              [
                'project',
                'Ops project',
                opsKey
                  ? `${opsKey}${serviceDeskId ? ` (desk #${serviceDeskId})` : ''}${waveRequestTypeId ? `, request type ${waveRequestTypeId}` : ''}`
                  : 'Select an existing Jira project key above',
              ],
              ['keys', 'Signing keys', 'Custody Ed25519, bridge Ed25519, and runner HMAC'],
              ['capabilities', 'Capability check', 'SQL, realtime, LLM, and JSM'],
              ['seed', 'Demo hall', `2,048 GPUs, seed ${seedVal}`],
            ] as const
          ).map(([id, title, defDesc]) => {
            const st = quickSteps[id];
            return (
              <li key={id} class="hs-checklist-row" data-step-status={st.status}>
                <div class="hs-row">
                  <span
                    class={
                      st.status === 'done'
                        ? 'hs-text-ok'
                        : st.status === 'error'
                          ? 'hs-text-fault'
                          : 'hs-ink-2'
                    }
                    aria-hidden="true"
                  >
                    {renderStepGlyph(st.status)}
                  </span>
                  <div class="hs-col-tight">
                    <span class="hs-label hs-ink-1">{title}</span>
                    <span class="hs-note">{st.note ?? defDesc}</span>
                  </div>
                </div>
                <div class="hs-row">
                  {id === 'project' && (
                    <button type="button" class="hs-btn hs-btn-quiet hs-btn-sm" onClick={() => goToStep(1)}>
                      Change
                    </button>
                  )}
                  {st.status === 'error' && (
                    <button
                      type="button"
                      class="hs-btn hs-btn-sm"
                      onClick={() => void runQuickStart(id)}
                      data-testid={`btn-retry-${id}`}
                    >
                      Retry {title.toLowerCase()}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>

        {hmacSecretOnce && (
          <div class="hs-portal-banner hs-portal-banner-warn" role="alert" data-testid="hmac-secret-once-panel">
            <strong>Runner HMAC secret — copy now (shown once)</strong>
            <div class="hs-id hs-break-all">
              keyId: {hmacSecretOnce.keyId} · secret: {hmacSecretOnce.secretOnce}
            </div>
            <div class="hs-row">
              <CopyButton value={hmacSecretOnce.secretOnce} label="Copy runner secret" />
              <button type="button" class="hs-btn hs-btn-quiet" onClick={() => setHmacSecretOnce(null)}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        {activeJob && (
          <div class="hs-col-tight" data-testid="seed-job-progress">
            <div class="hs-row-between">
              <span class="hs-id">
                {activeJob.job_type} · {activeJob.status}
              </span>
              <span class="hs-id">{seedPct}%</span>
            </div>
            <div class="hs-progress-track">
              <div
                class="hs-progress-fill"
                ref={(el) => setCssVars(el, { '--hs-pct': `${seedPct}%` })}
              />
            </div>
            {activeJob.last_error && <span class="hs-label hs-text-fault">{activeJob.last_error}</span>}
          </div>
        )}

        <div class="hs-row-wrap">
          <button
            type="button"
            class="hs-btn hs-btn-primary"
            disabled={quickRunning || busy}
            onClick={() => void runQuickStart('project')}
            data-testid="btn-quickstart-setup"
          >
            {quickRunning ? 'Setting up demo hall…' : 'Set up demo hall'}
          </button>
          <button
            type="button"
            class="hs-btn hs-btn-quiet"
            disabled={quickRunning || busy}
            onClick={() => void onCleanupDemo()}
          >
            Clean up demo
          </button>
        </div>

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
        {cleanupReport && (
          <div class="hs-label" role="status" data-testid="cleanup-report">
            {cleanupReport}
          </div>
        )}

        {quickDone && (
          <div class="hs-col hs-rule-top" data-testid="quickstart-complete">
            <div class="hs-section-title hs-text-ok">
              Demo hall ready: 2,048 GPUs seeded in {opsKey || 'your ops project'}.
            </div>
            <div class="hs-row-wrap">
              <button
                type="button"
                class="hs-btn hs-btn-primary"
                onClick={() =>
                  void navigateToForgeModule('rack-wall-page').then((ok) => {
                    if (!ok) setOpenWallFallback('Open Apps → HOTSWAP-THERMAL in the Jira sidebar.');
                  })
                }
                data-testid="btn-open-rack-wall"
              >
                Open rack wall
              </button>
            </div>
            {openWallFallback && <div class="hs-note">{openWallFallback}</div>}

            <div class="hs-col-tight hs-mt-2">
              <div class="hs-label hs-ink-1">Try these first</div>
              <ol class="hs-col-tight hs-m-0">
                <li>Click a red cell to see why that slot is faulted.</li>
                <li>Press S to plan swaps and compare them with the greedy baseline.</li>
                <li>Open the certificate and run the tamper test.</li>
              </ol>
            </div>
          </div>
        )}
      </section>

      {/* ADVANCED SETUP DISCLOSURE (Full 6-step vertical stepper) */}
      <details
        class="hs-disclosure hs-rule-top"
        open={advancedOpen}
        onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
        data-testid="advanced-setup-disclosure"
      >
        <summary>Advanced setup (6 steps)</summary>

        <div class="hs-col-lg hs-mt-3">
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

          {/* STEP 1 */}
          {step === 1 && (
            <form class="hs-section" onSubmit={(e) => void onSaveStep1(e)} data-testid="admin-step-1">
              <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title">
                Ops project and request type
              </h2>
              <div class="hs-grid-auto">
                <div class="hs-col-tight">
                  <label for="hs-admin-ops" class="hs-label">
                    Ops project key
                  </label>
                  <input
                    id="hs-admin-ops"
                    type="text"
                    required
                    class="hs-input hs-id hs-w-full"
                    value={opsKey}
                    onInput={(e) => setOpsKey((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
                <div class="hs-col-tight">
                  <label for="hs-admin-desk" class="hs-label">
                    JSM service desk ID
                  </label>
                  <input
                    id="hs-admin-desk"
                    type="text"
                    class="hs-input hs-id hs-w-full"
                    placeholder="e.g. 2"
                    value={serviceDeskId}
                    onInput={(e) => setServiceDeskId((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
                <div class="hs-col-tight">
                  <label for="hs-admin-reqtype" class="hs-label">
                    Wave request type ID
                  </label>
                  <input
                    id="hs-admin-reqtype"
                    type="text"
                    class="hs-input hs-id hs-w-full"
                    placeholder="e.g. 27"
                    value={waveRequestTypeId}
                    onInput={(e) => setWaveRequestTypeId((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
                <div class="hs-col-tight">
                  <label for="hs-admin-nb-kind" class="hs-label">
                    NetBox target kind
                  </label>
                  <select
                    id="hs-admin-nb-kind"
                    class="hs-select hs-w-full"
                    value={netboxTargetKind}
                    onChange={(e) =>
                      setNetboxTargetKind((e.currentTarget as HTMLSelectElement).value as 'MODULE' | 'INVENTORY_ITEM')
                    }
                  >
                    <option value="MODULE">Module (NetBox 4.x)</option>
                    <option value="INVENTORY_ITEM">Inventory item</option>
                  </select>
                </div>
                <div class="hs-col-tight">
                  <label for="hs-admin-pwron" class="hs-label">
                    Power-on window (minutes)
                  </label>
                  <input
                    id="hs-admin-pwron"
                    type="number"
                    min={1}
                    max={1440}
                    class="hs-input hs-id hs-w-full"
                    value={powerOnMin}
                    onInput={(e) => setPowerOnMin((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
                <div class="hs-col-tight">
                  <label for="hs-admin-soak" class="hs-label">
                    Burn-in soak hours
                  </label>
                  <input
                    id="hs-admin-soak"
                    type="number"
                    min={1}
                    max={168}
                    class="hs-input hs-id hs-w-full"
                    value={burnInHours}
                    onInput={(e) => setBurnInHours((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
              </div>

              <label class="hs-portal-check">
                <input
                  type="checkbox"
                  checked={jsmAvailable}
                  onChange={(e) => setJsmAvailable((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>JSM customer portal available for remote-hands cut-sheets</span>
              </label>

              <div class="hs-row-wrap">
                <button type="submit" class="hs-btn hs-btn-primary" disabled={busy} data-testid="btn-save-step1">
                  {busy ? 'Saving…' : 'Save project settings'}
                </button>
                <button type="button" class="hs-btn" onClick={() => goToStep(2)}>
                  Next: Cages and bridge
                </button>
              </div>
            </form>
          )}

          {/* STEP 2 */}
          {step === 2 && (
            <div class="hs-section" data-testid="admin-step-2">
              <div class="hs-row-between">
                <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title">
                  Cages and NetBox bridge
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
                        projectKey: opsKey || '',
                        techCapSwaps: 6,
                        laborCents: 12_000,
                        remoteHandsCsv: '',
                        bridgeIssueKey: null,
                      },
                    ])
                  }
                >
                  Add cage
                </button>
              </div>

              <div class="hs-scroll-x">
                <table class="hs-table hs-table-dense">
                  <thead>
                    <tr>
                      <th scope="col">Cage</th>
                      <th scope="col">Project</th>
                      <th scope="col">Swaps/wave</th>
                      <th scope="col">Remote-hands AAIDs</th>
                      <th scope="col">NetBox bridge issue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cages.map((c, idx) => (
                      <tr key={`${c.cageId}:${idx}`}>
                        <td>
                          <input
                            type="text"
                            aria-label={`Cage ID row ${idx + 1}`}
                            class="hs-input hs-id"
                            size={8}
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
                            class="hs-input hs-id"
                            size={6}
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
                            class="hs-input hs-id"
                            size={4}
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
                            class="hs-input hs-id"
                            size={16}
                            placeholder="aaid-1, aaid-2"
                            value={c.remoteHandsCsv}
                            onInput={(e) => {
                              const val = (e.currentTarget as HTMLInputElement).value;
                              setCages((prev) => prev.map((r, i) => (i === idx ? { ...r, remoteHandsCsv: val } : r)));
                            }}
                          />
                        </td>
                        <td>
                          <div class="hs-row-wrap">
                            {c.bridgeIssueKey ? (
                              <span class="hs-chip hs-chip-ok" data-testid={`bridge-bound-${c.cageId}`}>
                                {c.bridgeIssueKey} ✓
                              </span>
                            ) : (
                              <span class="hs-chip hs-chip-warn">Unbound</span>
                            )}
                            <button
                              type="button"
                              class="hs-btn hs-btn-sm"
                              disabled={busy}
                              onClick={() => void onCreateBridgeIssue(c.cageId)}
                              data-testid={`btn-create-bridge-${c.cageId}`}
                            >
                              Create bridge issue
                            </button>
                            <input
                              type="text"
                              aria-label={`Existing issue key to bind for ${c.cageId}`}
                              class="hs-input hs-id"
                              size={8}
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
                              class="hs-btn hs-btn-sm"
                              disabled={busy || !(bindInputs[c.cageId] ?? '').trim()}
                              onClick={() => void onBindBridgeIssue(c.cageId)}
                              data-testid={`btn-bind-bridge-${c.cageId}`}
                            >
                              Bind existing
                            </button>
                            <button
                              type="button"
                              class="hs-btn hs-btn-danger hs-btn-sm"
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
              </div>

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
                    <span>DRIFT deltas via MCP/CLI only (bypass cage bridge issue requirement)</span>
                  </label>
                </div>
              )}

              <div class="hs-row-wrap">
                <button type="button" class="hs-btn hs-btn-quiet" onClick={() => goToStep(1)}>
                  Back
                </button>
                <button
                  type="button"
                  class="hs-btn hs-btn-primary"
                  disabled={busy || cages.length === 0}
                  onClick={() => void onSaveCages()}
                  data-testid="btn-save-cages"
                >
                  Save cages
                </button>
                <button
                  type="button"
                  class="hs-btn"
                  disabled={!step2Valid}
                  onClick={() => goToStep(3)}
                  data-testid="btn-step2-next"
                >
                  Next: Signing keys
                </button>
              </div>
            </div>
          )}

          {/* STEP 3 */}
          {step === 3 && (
            <div class="hs-section" data-testid="admin-step-3">
              <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title">
                Signing keys
              </h2>
              <div class="hs-row-wrap">
                <button
                  type="button"
                  class="hs-btn hs-btn-primary"
                  disabled={busy}
                  onClick={() => void onRotateHmac()}
                  data-testid="btn-rotate-hmac"
                >
                  Rotate HMAC secret
                </button>
                <button
                  type="button"
                  class="hs-btn"
                  disabled={busy}
                  onClick={() => void onRotateSigningKey('CUSTODY')}
                  data-testid="btn-rotate-custody-key"
                >
                  {(setup?.publicKeys?.custody.length ?? 0) === 0
                    ? 'Create custody Ed25519 key'
                    : 'Rotate custody Ed25519 key'}
                </button>
                <button
                  type="button"
                  class="hs-btn"
                  disabled={busy}
                  onClick={() => void onRotateSigningKey('BRIDGE')}
                  data-testid="btn-rotate-bridge-key"
                >
                  {(setup?.publicKeys?.bridge.length ?? 0) === 0
                    ? 'Create bridge Ed25519 key'
                    : 'Rotate bridge Ed25519 key'}
                </button>
              </div>

              <div class="hs-grid-2">
                <div class="hs-col-tight">
                  <div class="hs-label">Custody Ed25519 keys ({setup?.publicKeys?.custody.length ?? 0})</div>
                  {(setup?.publicKeys?.custody ?? []).map((k) => (
                    <div key={k.key_id} class="hs-row-between">
                      <span class="hs-id">
                        {k.key_id} {k.retired_at > 0 ? '(retired)' : '(active)'}
                      </span>
                      <CopyButton value={k.public_key_b64} label="Copy public key" compact />
                    </div>
                  ))}
                </div>
                <div class="hs-col-tight">
                  <div class="hs-label">Bridge Ed25519 keys ({setup?.publicKeys?.bridge.length ?? 0})</div>
                  {(setup?.publicKeys?.bridge ?? []).map((k) => (
                    <div key={k.key_id} class="hs-row-between">
                      <span class="hs-id">
                        {k.key_id} {k.retired_at > 0 ? '(retired)' : '(active)'}
                      </span>
                      <CopyButton value={k.public_key_b64} label="Copy public key" compact />
                    </div>
                  ))}
                </div>
              </div>

              <div class="hs-row">
                <button type="button" class="hs-btn hs-btn-quiet" onClick={() => goToStep(2)}>
                  Back
                </button>
                <button type="button" class="hs-btn" onClick={() => goToStep(4)}>
                  Next: Webtriggers and CLI
                </button>
              </div>
            </div>
          )}

          {/* STEP 4 */}
          {step === 4 && (
            <div class="hs-section" data-testid="admin-step-4">
              <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title">
                Webtriggers and CLI
              </h2>
              <dl class="hs-explain-kv">
                <dt>Telemetry ingest webtrigger</dt>
                <dd>
                  {setup?.webtriggerUrls.telemetryIngest ? (
                    <CopyButton value={setup.webtriggerUrls.telemetryIngest} label="Copy ingest URL" compact />
                  ) : (
                    'Not provisioned yet'
                  )}
                </dd>
                <dt>NetBox ACK webtrigger</dt>
                <dd>
                  {setup?.webtriggerUrls.netboxAck ? (
                    <CopyButton value={setup.webtriggerUrls.netboxAck} label="Copy ACK URL" compact />
                  ) : (
                    'Not provisioned yet'
                  )}
                </dd>
              </dl>

              <div class="hs-row-between">
                <span class="hs-label">netbox-sync-agent config snippet</span>
                <CopyButton value={runnerConfigSnippet} label="Copy runner config" />
              </div>
              <pre class="hs-code-block">{runnerConfigSnippet}</pre>

              <div class="hs-row">
                <button type="button" class="hs-btn hs-btn-quiet" onClick={() => goToStep(3)}>
                  Back
                </button>
                <button type="button" class="hs-btn" onClick={() => goToStep(5)}>
                  Next: Workflow validator
                </button>
              </div>
            </div>
          )}

          {/* STEP 5 */}
          {step === 5 && (
            <div class="hs-section" data-testid="admin-step-5">
              <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title">
                Workflow validator
              </h2>
              <p class="hs-label hs-m-0">
                HOTSWAP-THERMAL requests zero <code class="hs-id">manage:jira-configuration</code> scope. Attach the{' '}
                <strong>HOTSWAP Verified Swap Gate</strong> workflow validator to the Done/Resolve transition in{' '}
                <a
                  href={`/jira/settings/projects/${encodeURIComponent(opsKey || '')}/workflows`}
                  target="_top"
                  data-testid="workflow-editor-link"
                  onClick={(e) => {
                    e.preventDefault();
                    if (opsKey) {
                      void openHostPath(`/jira/settings/projects/${encodeURIComponent(opsKey)}/workflows`);
                    }
                  }}
                >
                  Jira project settings → Workflows ({opsKey || 'select project in Step 1'})
                </a>
                .
              </p>

              <div class="hs-col-tight" data-testid="validator-heartbeat-panel">
                <span class="hs-label">Passive heartbeat</span>
                <span class={`hs-id ${heartbeat?.at ? 'hs-text-ok' : 'hs-text-warn'}`}>
                  {heartbeat?.at && heartbeat.issueKey
                    ? `Invoked ${formatMinutesAgo(heartbeat.at)} on ${heartbeat.issueKey} ✓`
                    : 'Not invoked yet'}
                </span>
              </div>

              <div class="hs-col-tight" data-testid="validator-live-probe-panel">
                <span class="hs-label">Live attachment probe</span>
                <p class="hs-note hs-m-0">
                  Creates a temporary probe issue and unverified wave, attempts Done transition as you, checks for
                  validator enforcement, and deletes all probe artifacts.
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
                      Status: {validatorProbe.status} (HTTP {validatorProbe.transitionHttpStatus ?? '—'})
                    </strong>
                    <span>{validatorProbe.detail}</span>
                    <span class="hs-note">
                      Cleanup: {validatorProbe.cleanupOk ? 'clean ✓' : `failed (${validatorProbe.cleanupError})`}
                    </span>
                  </div>
                )}
              </div>

              <div class="hs-row">
                <button type="button" class="hs-btn hs-btn-quiet" onClick={() => goToStep(4)}>
                  Back
                </button>
                <button type="button" class="hs-btn" onClick={() => goToStep(6)}>
                  Next: Capabilities and demo data
                </button>
              </div>
            </div>
          )}

          {/* STEP 6 */}
          {step === 6 && (
            <div class="hs-section" data-testid="admin-step-6">
              <h2 ref={stepHeadingRef} tabIndex={-1} class="hs-section-title">
                Capabilities, demo data and cleanup
              </h2>
              <div class="hs-row-wrap">
                <button
                  type="button"
                  class="hs-btn"
                  disabled={busy}
                  onClick={() => void onProbeCapabilities()}
                  data-testid="btn-probe-capabilities"
                >
                  Check capabilities
                </button>
                <label for="hs-seed-input" class="hs-label">
                  Seed
                </label>
                <input
                  id="hs-seed-input"
                  type="text"
                  class="hs-input hs-id"
                  size={10}
                  value={seedVal}
                  onInput={(e) => setSeedVal((e.currentTarget as HTMLInputElement).value)}
                />
                <select
                  aria-label="Seed profile size"
                  class="hs-select"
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
                  Set up demo hall
                </button>
                <button
                  type="button"
                  class="hs-btn hs-btn-danger"
                  disabled={busy}
                  onClick={() => void onCleanupDemo()}
                  data-testid="btn-cleanup-demo"
                >
                  Clean up demo
                </button>
              </div>

              {capProbe && (
                <div class="hs-row-wrap" data-testid="cap-probe-chips">
                  <span class={`hs-chip ${capProbe.jsmAvailable ? 'hs-chip-ok' : 'hs-chip-warn'}`}>
                    JSM: {capProbe.jsmAvailable ? 'available' : 'absent'}
                  </span>
                  <span class={`hs-chip ${capProbe.assetsAvailable ? 'hs-chip-ok' : ''}`}>
                    Assets: {capProbe.assetsAvailable ? 'available' : 'optional'}
                  </span>
                  <span class={`hs-chip ${capProbe.llmAvailable ? 'hs-chip-ok' : ''}`}>
                    LLM: {capProbe.llmAvailable ? capProbe.llmModel : 'template fallback'}
                  </span>
                </div>
              )}

              <div class="hs-row">
                <button type="button" class="hs-btn hs-btn-quiet" onClick={() => goToStep(5)}>
                  Back
                </button>
              </div>
            </div>
          )}
        </div>
      </details>

      {/* INTEGRITY SWEEP DISCLOSURE */}
      <details class="hs-disclosure hs-rule-top">
        <summary>Integrity sweep ({setup?.openIntegrityFindings.length ?? 0} open findings)</summary>
        <div class="hs-col hs-mt-3">
          <div class="hs-row-wrap">
            <button
              type="button"
              class="hs-btn"
              disabled={busy}
              onClick={() =>
                void (async () => {
                  setBusy(true);
                  try {
                    const qRes = await invokeResolver<{ queued?: boolean; jobId?: string }>('runDetectiveNow', {
                      fullSweep: false,
                    });
                    setStatusMsg(
                      qRes?.queued && qRes.jobId
                        ? `Integrity sweep queued asynchronously (job ${qRes.jobId.slice(0, 10)}).`
                        : 'Integrity sweep completed.',
                    );
                    const dh = await invokeResolver<DetectiveHealthResponse>('getDetectiveHealth').catch(() => null);
                    if (dh) setDetectiveHealth(dh);
                    await loadSetup();
                  } catch (err) {
                    setErrorMsg(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                })()
              }
            >
              Run integrity sweep
            </button>
            <button
              type="button"
              class="hs-btn"
              disabled={busy}
              onClick={() =>
                void invokeResolver<DetectiveHealthResponse>('getDetectiveHealth')
                  .then((dh) => setDetectiveHealth(dh))
                  .catch((err) => setErrorMsg(err instanceof Error ? err.message : String(err)))
              }
              data-testid="btn-check-detective-health"
            >
              Check 26h freshness
            </button>
            {detectiveHealth && (
              <span
                class={`hs-chip ${detectiveHealth.stale ? 'hs-chip-warn' : 'hs-chip-ok'}`}
                data-testid="detective-health-chip"
              >
                {detectiveHealth.stale
                  ? detectiveHealth.alarmMessage ?? 'Stale (> 26h)'
                  : 'Detective fresh (< 26h) ✓'}
              </span>
            )}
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
                      setStatusMsg(`Sealed custody epoch for ${cages[0]!.cageId}.`);
                    } catch (err) {
                      setErrorMsg(err instanceof Error ? err.message : String(err));
                    } finally {
                      setBusy(false);
                    }
                  })()
                }
              >
                Seal custody epoch ({cages[0].cageId})
              </button>
            )}
          </div>

          {setup && setup.openIntegrityFindings.length > 0 && (
            <table class="hs-table hs-table-dense">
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
                    <td class="hs-id">{f.kind}</td>
                    <td class="hs-id">{f.subject_ref}</td>
                    <td>
                      <span class="hs-chip hs-chip-fault">{f.severity}</span>
                    </td>
                    <td>
                      <button
                        type="button"
                        class="hs-btn hs-btn-sm"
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
      </details>

      {/* X4a · JIRA AUTOMATION RULE PACK & X4b · INBOUND JIRA ASSETS CMDB IMPORT */}
      <details class="hs-disclosure hs-rule-top" data-testid="admin-nervous-system">
        <summary>Jira Automation rule pack &amp; inbound Assets CMDB topology import</summary>
        <div class="hs-col hs-mt-3">
          <div class="hs-row-wrap">
            <button
              type="button"
              class="hs-btn"
              disabled={busy}
              onClick={() =>
                void invokeResolver<{ ok: boolean; rules: AutomationRuleBlueprint[] }>('getAutomationRulePack')
                  .then((res) => setAutomationRules(res.rules ?? []))
                  .catch((err) => setErrorMsg(err instanceof Error ? err.message : String(err)))
              }
              data-testid="btn-load-automation-pack"
            >
              Load 3 Jira Automation rules
            </button>
            <button
              type="button"
              class="hs-btn"
              disabled={busy}
              onClick={() =>
                void (async () => {
                  setBusy(true);
                  try {
                    const res = await invokeResolver<AssetsImportResponse>('importTopologyFromAssets', {});
                    setAssetsImportResult(res);
                  } catch (err) {
                    setErrorMsg(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                })()
              }
              data-testid="btn-import-assets-topology"
            >
              Import topology from Jira Assets (AQL)
            </button>
          </div>

          {assetsImportResult && (
            <div class="hs-note" role="status" data-testid="assets-import-result">
              {assetsImportResult.note}
            </div>
          )}

          {automationRules.length > 0 && (
            <div class="hs-col-tight" data-testid="automation-rule-pack-list">
              {automationRules.map((rule) => (
                <div key={rule.id} class="hs-section hs-col-tight">
                  <div class="hs-row-between">
                    <span class="hs-label hs-ink-1">{rule.name}</span>
                    <CopyButton value={JSON.stringify(rule.jsonTemplate, null, 2)} label="Copy rule JSON" compact />
                  </div>
                  <span class="hs-note">
                    Trigger: {rule.trigger} · Actions: {rule.actionsUsed.join(', ')}
                  </span>
                  <span class="hs-note">{rule.guardNote}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </details>

      {/* REQUIRED ABOUT SECTION (`05` §6.12: "Complementing Jira Assets") */}
      <section class="hs-section" data-testid="admin-about-section">
        <h2 class="hs-section-title">About</h2>
        <p class="hs-label hs-m-0">
          Complementing Jira Assets. HOTSWAP-THERMAL runs on Atlassian with zero egress. It adds XID and DCGM fault
          triage, certified min-cost-flow spare planning, Ed25519 custody chaining, and two-way NetBox reconciliation,
          and can link to existing Jira Assets objects.
        </p>
      </section>
    </main>
  );
}
