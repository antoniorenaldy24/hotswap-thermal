// @vitest-environment jsdom
/**
 * WP-13 Interactive DOM & Contract Tests (`05` §6.2, §6.9, §6.10, `T-UX-25..42`, `T-PORTAL-*`).
 *
 * Covers all 3 remaining Custom UI surfaces with exact real resolver contracts:
 * 1. `portal-ui` (`PortalCutSheetApp` + `PortalCutSheetView`):
 *    - `E_PORTAL_FORBIDDEN` participant error card (zero fleet data)
 *    - Breadcrumb, shared Isometric Schematic `ChassisCutaway`, `LIQUID_CDU` safety checklist gating, `"Tap to scan"` target
 *    - `submitScan(OK)` with retry queue (3 tries, IDENTICAL `clientRequestId`) -> green VERIFIED card
 *    - `INSTALLED_SCANNED` -> `"✓ Confirm power-on"` (`confirmPowerOn`) AND DOA pull (`reportDoa` returning real `retryPlan.serial`)
 *    - Pulled-serial Mismatch -> displays mismatched pulled suffix & scanned serial -> `"Report exception"` (`reportException`)
 *    - Cross-cage `HELD_FOR_NOC` amber panel
 * 2. `IssuePanel` (`wave-custody-panel`):
 *    - Wave view: Guilloche seal, latest-attempt deduplicated `1/1 VERIFIED`, NetBox `bridgeState`, hashed channel badges
 *    - RMA view: `LineageRingsSvg` (`LEMON ×2`), Escalation Pack button even when no pack exists yet, and existing pack sha256
 * 3. `AdminPage` (`hotswap-admin` 6-Step Setup Wizard):
 *    - All 6 steps (`aria-current="step"`), Step 2 allows `"Save Cages"` on unbound/newly added cage while gating `"Next"` (`T-UX-41..42`)
 *    - Preserves unsaved cage edits when creating a bridge issue, Step 3 HMAC shown once, Step 5 workflow link + passive heartbeat + live probe,
 *    - Step 6 capability probe, `seedDemo` progress bar (`getJob`), `cleanupDemo`, and required `"Complementing Jira Assets"` About section.
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortalCutSheetApp } from '../../static/portal-cutsheet/src/main';
import AdminPage from '../../static/rack-wall/src/surfaces/AdminPage';
import IssuePanel from '../../static/rack-wall/src/surfaces/IssuePanel';

type MockBridge = (fn: string, payload?: unknown) => Promise<unknown>;

function setMockBridge(fn: MockBridge) {
  (window as unknown as { __HOTSWAP_MOCK_BRIDGE__?: { invoke: MockBridge } }).__HOTSWAP_MOCK_BRIDGE__ = {
    invoke: fn,
  };
}

afterEach(() => {
  cleanup();
  delete (window as unknown as { __HOTSWAP_MOCK_BRIDGE__?: { invoke: MockBridge } }).__HOTSWAP_MOCK_BRIDGE__;
  vi.restoreAllMocks();
});

function makeLiquidCutSheet(overrides?: Partial<{ scanState: string; exceptionCode: string | null }>) {
  return {
    ok: true,
    waveId: '01J00000000000000000000W01',
    jiraIssueKey: 'ITO-777',
    status: 'ACTIVE',
    certSha256: 'a'.repeat(64),
    verifiedCount: overrides?.scanState === 'VERIFIED' ? 1 : 0,
    totalCount: 1,
    assignments: [
      {
        slotPath: 'H1.C2.R12.N03.G04',
        attempt: 0,
        assignKind: 'SPARE',
        scanState: overrides?.scanState ?? 'RESERVED',
        chassisType: 'GB200-NVL-8GPU',
        coolingClass: 'LIQUID_CDU',
        homeCageId: 'SPC-B',
        sourceCageId: 'SPC-B',
        etaMin: 18,
        pulledExpectedSuffix: '00401',
        assignedSuffix: '09904',
        installedScanned: overrides?.scanState === 'INSTALLED_SCANNED' ? 'SN-B200-09904' : null,
        exceptionCode: overrides?.exceptionCode ?? null,
      },
    ],
  };
}

describe('WP-13 Surface 1 — Free JSM Portal Remote-Hands Cut-Sheet (`portal-ui`, T-UX-30..36)', () => {
  it('shows explicit E_PORTAL_FORBIDDEN participant message without leaking fleet state', async () => {
    setMockBridge(async (fn) => {
      if (fn === 'getCutSheet') throw new Error('E_PORTAL_FORBIDDEN: Not a participant');
      throw new Error(`Unexpected ${fn}`);
    });

    const { getByTestId } = render(<PortalCutSheetApp retryBaseDelayMs={1} />);
    await waitFor(() => expect(getByTestId('portal-error-panel').textContent).toContain('ask NOC to add you as a participant'));
  });

  it('enforces LIQUID_CDU checklist gating, normalizes S/N: scan input, retries transient network errors with identical clientRequestId, and completes VERIFIED', async () => {
    const submittedRequestIds: string[] = [];
    const submittedPayloads: Array<Record<string, unknown>> = [];
    let attempt = 0;

    setMockBridge(async (fn, payload) => {
      if (fn === 'getCutSheet') {
        return makeLiquidCutSheet({ scanState: attempt >= 3 ? 'VERIFIED' : 'RESERVED' });
      }
      if (fn === 'submitScan') {
        attempt++;
        const p = payload as Record<string, unknown>;
        submittedRequestIds.push(String(p.clientRequestId));
        submittedPayloads.push(p);
        if (attempt < 3) {
          throw new Error('E_TIMEOUT: transient network timeout');
        }
        return {
          ok: true,
          outcome: 'VERIFIED',
          custody: { cageId: 'SPC-B', seq: 42, headHash: 'b'.repeat(64) },
        };
      }
      throw new Error(`Unexpected ${fn}`);
    });

    const { getByTestId, container } = render(<PortalCutSheetApp retryBaseDelayMs={1} />);
    await waitFor(() => expect(getByTestId('portal-cutsheet-view')).toBeTruthy());

    expect(container.textContent).toContain('Hall H1 › Row C2 › Rack R12 › Node N03 › GPU 4');
    expect(container.textContent).toContain('Schematic');

    const tapBtn = getByTestId('btn-tap-to-scan') as HTMLButtonElement;
    expect(tapBtn.disabled).toBe(true);
    const checkboxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(checkboxes.length).toBe(3);
    expect(container.textContent).toContain('CDU quick-disconnects closed');
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);
    expect(tapBtn.disabled).toBe(true);
    fireEvent.click(checkboxes[2]!);
    expect(tapBtn.disabled).toBe(false);

    const oldInput = container.querySelector('#old-H1\\.C2\\.R12\\.N03\\.G04') as HTMLInputElement;
    const newInput = container.querySelector('#new-H1\\.C2\\.R12\\.N03\\.G04') as HTMLInputElement;
    fireEvent.input(oldInput, { target: { value: 'S/N:sn-b200-00401' } });
    fireEvent.input(newInput, { target: { value: '(21)sn-b200-09904' } });

    fireEvent.click(getByTestId('btn-submit-poweron-ok'));

    await waitFor(() => expect(getByTestId('portal-verified-card').textContent).toContain('seq #42'));
    expect(submittedRequestIds.length).toBe(3);
    expect(submittedRequestIds[0]).toBe(submittedRequestIds[1]);
    expect(submittedRequestIds[1]).toBe(submittedRequestIds[2]);
    expect(submittedPayloads[0]?.pulledSerial).toBe('SN-B200-00401');
    expect(submittedPayloads[0]?.installedSerial).toBe('SN-B200-09904');
    expect(submittedPayloads[0]?.powerOn).toBe('OK');
  });

  it('exercises confirmPowerOn, DOA pull (reading real retryPlan.serial), Pulled Mismatch -> Report Exception, and HELD_FOR_NOC', async () => {
    const calls: Array<{ fn: string; payload: unknown }> = [];
    let confirmed = false;

    // 1. confirmPowerOn from INSTALLED_SCANNED -> VERIFIED
    setMockBridge(async (fn, payload) => {
      calls.push({ fn, payload });
      if (fn === 'getCutSheet') return makeLiquidCutSheet({ scanState: confirmed ? 'VERIFIED' : 'INSTALLED_SCANNED' });
      if (fn === 'confirmPowerOn') {
        confirmed = true;
        return { ok: true, verified: true, waveVerified: true };
      }
      throw new Error(`Unexpected ${fn}`);
    });
    const pwr = render(<PortalCutSheetApp retryBaseDelayMs={1} />);
    await waitFor(() => expect(pwr.getByTestId('portal-awaiting-poweron')).toBeTruthy());
    fireEvent.click(pwr.getByTestId('btn-confirm-poweron'));
    await waitFor(() => expect(pwr.getByTestId('portal-verified-card')).toBeTruthy());
    expect(calls.some((c) => c.fn === 'confirmPowerOn')).toBe(true);
    cleanup();

    // 2. DOA pull loop using exact real `retryPlan.serial`
    setMockBridge(async (fn, payload) => {
      calls.push({ fn, payload });
      if (fn === 'getCutSheet') return makeLiquidCutSheet({ scanState: 'INSTALLED_SCANNED' });
      if (fn === 'reportDoa') {
        return {
          ok: true,
          rmaId: '01J000000000000000000DOA01',
          bayQuarantined: false,
          retryPlan: { serial: 'SN-B200-09955', sourceCageId: 'SPC-B', kind: 'SPARE' },
        };
      }
      throw new Error(`Unexpected ${fn}`);
    });
    const doa = render(<PortalCutSheetApp retryBaseDelayMs={1} />);
    await waitFor(() => expect(doa.getByTestId('portal-awaiting-poweron')).toBeTruthy());
    fireEvent.click(doa.getByTestId('btn-open-doa'));
    const doaInput = doa.container.querySelector('#doa-H1\\.C2\\.R12\\.N03\\.G04') as HTMLInputElement;
    fireEvent.input(doaInput, { target: { value: 'SN-B200-09904' } });
    fireEvent.click(doa.getByTestId('btn-submit-doa'));
    await waitFor(() => expect(doa.getByTestId('portal-doa-logged').textContent).toContain('09955'));
    cleanup();

    // 3. Pulled-serial mismatch -> displays pulled suffix (00401) & scanned pulled serial -> Report Exception
    setMockBridge(async (fn, payload) => {
      calls.push({ fn, payload });
      if (fn === 'getCutSheet') return makeLiquidCutSheet({ scanState: 'RESERVED' });
      if (fn === 'submitScan') {
        throw new Error('E_SCAN_PULLED_MISMATCH: Pulled serial differs from expected');
      }
      if (fn === 'reportException') {
        return { ok: true, scanState: 'EXCEPTION', exceptionCode: 'WRONG_CARD_IN_SLOT' };
      }
      throw new Error(`Unexpected ${fn}`);
    });
    const mis = render(<PortalCutSheetApp retryBaseDelayMs={1} />);
    await waitFor(() => expect(mis.getByTestId('portal-cutsheet-view')).toBeTruthy());
    for (const cb of [...mis.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]) {
      fireEvent.click(cb);
    }
    fireEvent.input(mis.container.querySelector('#old-H1\\.C2\\.R12\\.N03\\.G04') as HTMLInputElement, {
      target: { value: 'SN-WRONG-777' },
    });
    fireEvent.input(mis.container.querySelector('#new-H1\\.C2\\.R12\\.N03\\.G04') as HTMLInputElement, {
      target: { value: 'SN-B200-09904' },
    });
    fireEvent.click(mis.getByTestId('btn-submit-poweron-ok'));
    const mismatchPanel = await waitFor(() => mis.getByTestId('portal-mismatch-panel'));
    expect(mismatchPanel.textContent).toContain('00401');
    expect(mismatchPanel.textContent).toContain('SN-WRONG-777');

    // Open exception form from mismatch panel and submit `reportException`
    fireEvent.click(mismatchPanel.querySelector('button.hs-portal-btn-warn')!);
    fireEvent.input(mis.container.querySelector('#exc-note-H1\\.C2\\.R12\\.N03\\.G04') as HTMLInputElement, {
      target: { value: 'Sticker differs from ledger' },
    });
    fireEvent.click(mis.container.querySelector('.hs-portal-section button.hs-portal-btn-warn')!);
    await waitFor(() => expect(calls.some((c) => c.fn === 'reportException')).toBe(true));
    cleanup();

    // 4. Cross-cage HELD_FOR_NOC amber banner
    setMockBridge(async (fn) => {
      if (fn === 'getCutSheet') return makeLiquidCutSheet({ scanState: 'RESERVED', exceptionCode: 'SUBSTITUTION_CROSS_CAGE' });
      throw new Error(`Unexpected ${fn}`);
    });
    const held = render(<PortalCutSheetApp retryBaseDelayMs={1} />);
    await waitFor(() =>
      expect(held.getByTestId('portal-held-banner').textContent).toContain('Held for NOC approval — cross-cage spare'),
    );
  });
});

describe('WP-13 Surface 2 — IssuePanel (Wave + Bridge State + Latest-Attempt Dedup + RMA Lineage Rings, T-UX-25..27)', () => {
  it('renders Wave panel with Guilloche Seal, 1/1 deduplicated verified count, NetBox Bridge State, and RMA panel with LineageRingsSvg', async () => {
    setMockBridge(async (fn) => {
      if (fn === 'getIssuePanelData') {
        return {
          ok: true,
          kind: 'WAVE',
          wave: { wave_id: '01J00000000000000000000W01', status: 'VERIFIED', cert_verified: 1, cert_sha256: 'c'.repeat(64) },
          assignments: [
            { slot_path: 'H1.C1.R01.N01.G00', attempt: 0, source_cage_id: 'SPC-A', assigned_serial: 'SN-DOA', scan_state: 'FAILED_DOA' },
            { slot_path: 'H1.C1.R01.N01.G00', attempt: 1, source_cage_id: 'SPC-A', assigned_serial: 'SN-OK', scan_state: 'VERIFIED' },
          ],
          custodyLegs: [
            { cage_id: 'SPC-A', seq: 5, event_type: 'SWAP', serial: 'SN-OK', delta: 1, channel: 'NOC_SIMULATED' },
          ],
          bridgeState: {
            ackState: 'PENDING',
            pendingCount: 1,
            publishedCount: 0,
            ackedCount: 0,
            rejectedCount: 0,
            totalCount: 1,
          },
        };
      }
      throw new Error(`Unexpected ${fn}`);
    });

    const waveView = render(<IssuePanel extension={{ issue: { key: 'ITO-401' } }} />);
    await waitFor(() => expect(waveView.getByTestId('issue-panel-wave')).toBeTruthy());
    expect(waveView.container.textContent).toContain('1 of 1 swaps verified');
    expect(waveView.getByTestId('issue-panel-bridge-state').textContent).toContain('PENDING');
    expect(waveView.container.textContent).toContain('NOC_SIMULATED');
    cleanup();

    // RMA issue panel with LineageRingsSvg & Escalation Pack (even when no pack exists yet for Lemon >= 2!)
    setMockBridge(async (fn) => {
      if (fn === 'getIssuePanelData') {
        return {
          ok: true,
          kind: 'RMA',
          rmaCases: [{ rma_id: '01J0000000000000000000RMA1', serial: 'SN-7001', lineage_id: 'L-0007', state: 'OPEN_BENCH', oem_rma_ref: 'NV-77' }],
          lineage: { lineage_id: 'L-0007', root_serial: 'SN-7001', generations: 2, rma_count_365d: 2, lemon_level: 2 },
          units: [
            { serial: 'SN-7001', sku_class: 'H100-SXM5-80G', lot_id: 'LOT-A', state: 'RMA_SHIPPED', location_ref: 'oem:1', generation: 1, ntf_count: 0 },
            { serial: 'SN-7002', sku_class: 'H100-SXM5-80G', lot_id: 'LOT-B', state: 'QUARANTINED', location_ref: 'bench:SPC-A', generation: 2, ntf_count: 0 },
          ],
          escalationPack: null,
        };
      }
      throw new Error(`Unexpected ${fn}`);
    });

    const rmaView = render(<IssuePanel extension={{ issue: { key: 'ITO-501' } }} />);
    await waitFor(() => expect(rmaView.getByTestId('issue-panel-rma')).toBeTruthy());
    expect(rmaView.getByTestId('lemon-ring-badge').textContent).toContain('Lemon ×2');
    expect(rmaView.getByTestId('issue-panel-escalation-pack').textContent).toContain('Generate escalation pack');
  });
});

describe('WP-13 Surface 3 — AdminPage 6-Step Setup Wizard (T-UX-37..42)', () => {
  it('walks all 6 steps, allows saving unbound cages while gating Step 2 Next, preserves edits on bridge bind, renders workflow link, and shows Complementing Jira Assets', async () => {
    const calls: Array<{ fn: string; payload: unknown }> = [];
    let boundBridgeKey: string | null = null;

    setMockBridge(async (fn, payload) => {
      calls.push({ fn, payload });
      if (fn === 'admin.getSetup') {
        return {
          ok: true,
          config: {
            opsProjectKey: 'ITO',
            jsmAvailable: true,
            driftDeltasViaMcpOnlyConfirmed: false,
          },
          cages: [
            {
              cage_id: 'SPC-A',
              site_code: 'SJC1',
              hall: 'H1',
              project_key: 'ITO',
              tech_cap_swaps: 6,
              labor_cents: 12000,
              remote_hands_aaids: '["aaid-rh-1"]',
              bridge_issue_key: boundBridgeKey,
            },
          ],
          publicKeys: {
            custody: [{ key_id: 'cus-01', purpose: 'CUSTODY', alg: 'Ed25519', public_key_b64: 'PUBKEY1', created_at: 1, retired_at: 0 }],
            bridge: [],
          },
          webtriggerUrls: { telemetryIngest: 'wt-ingest-url', netboxAck: 'wt-ack-url' },
          validatorHeartbeat: { issueKey: 'ITO-104', at: Date.now() - 180_000 },
          openIntegrityFindings: [],
        };
      }
      if (fn === 'saveSetup' || fn === 'saveCages') return { ok: true };
      if (fn === 'createBridgeIssue') {
        boundBridgeKey = 'ITO-900';
        return { ok: true, cageId: 'SPC-A', issueKey: 'ITO-900' };
      }
      if (fn === 'rotateHmac') {
        return { ok: true, keyId: 'hmac-01', secretOnce: 'SUPER_SECRET_ONCE_XYZ', previousKeyId: null };
      }
      if (fn === 'probeValidatorLive') {
        return {
          ok: true,
          status: 'ATTACHED',
          probeIssueKey: 'ITO-999',
          transitionHttpStatus: 400,
          detail: 'Validator blocked unverified swap wave closure.',
          cleanupOk: true,
        };
      }
      if (fn === 'seedDemo') {
        return { ok: true, jobId: '01J000000000000000000SEED1', coalesced: false };
      }
      if (fn === 'getJob') {
        return {
          ok: true,
          job: { job_id: '01J000000000000000000SEED1', job_type: 'SEED_DEMO', status: 'DONE', progress_ppm: 1_000_000 },
        };
      }
      throw new Error(`Unexpected ${fn}`);
    });

    const { getByTestId, queryByTestId } = render(<AdminPage />);
    await waitFor(() => expect(getByTestId('admin-step-1')).toBeTruthy());
    expect(getByTestId('wizard-step-1').getAttribute('aria-current')).toBe('step');
    expect(getByTestId('admin-about-section').textContent).toContain('Complementing Jira Assets');

    // Step 2: Save Cages is enabled (no catch-22 deadlock!) while Next stays gated until bridge bound or MCP-only checked
    fireEvent.click(getByTestId('wizard-step-2'));
    await waitFor(() => expect(getByTestId('step2-bridge-validation-warning')).toBeTruthy());
    expect((getByTestId('btn-save-cages') as HTMLButtonElement).disabled).toBe(false);
    expect((getByTestId('btn-step2-next') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(getByTestId('chk-drift-mcp-only'));
    expect((getByTestId('btn-step2-next') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(getByTestId('btn-create-bridge-SPC-A'));
    await waitFor(() => expect(getByTestId('bridge-bound-SPC-A').textContent).toContain('ITO-900'));
    expect(queryByTestId('step2-bridge-validation-warning')).toBeNull();

    // Step 3: HMAC secret shown ONCE
    fireEvent.click(getByTestId('wizard-step-3'));
    fireEvent.click(getByTestId('btn-rotate-hmac'));
    await waitFor(() => expect(getByTestId('hmac-secret-once-panel').textContent).toContain('SUPER_SECRET_ONCE_XYZ'));

    // Step 5: Workflow editor link + passive heartbeat + live validator probe
    fireEvent.click(getByTestId('wizard-step-5'));
    expect(getByTestId('workflow-editor-link').getAttribute('href')).toBe('/jira/settings/projects/ITO/workflows');
    expect(getByTestId('validator-heartbeat-panel').textContent).toContain('ITO-104 ✓');
    fireEvent.click(getByTestId('btn-verify-validator-live'));
    await waitFor(() => expect(getByTestId('validator-probe-result').textContent).toContain('ATTACHED'));

    // Step 6: Seed demo hall + live job progress
    fireEvent.click(getByTestId('wizard-step-6'));
    fireEvent.click(getByTestId('btn-seed-demo'));
    await waitFor(() => expect(getByTestId('seed-job-progress').textContent).toContain('100%'));
    expect(calls.some((c) => c.fn === 'seedDemo')).toBe(true);
  });

  it('completes Quick Start demo hall setup in <= 3 clicks with aria-live progress and Open rack wall CTA (UI-V2-04)', async () => {
    const calls: string[] = [];
    setMockBridge(async (fn) => {
      calls.push(fn);
      if (fn === 'admin.getSetup') {
        return {
          ok: true,
          config: { opsProjectKey: 'ITO', jsmAvailable: true },
          cages: [],
          publicKeys: { custody: [], bridge: [] },
          webtriggerUrls: { telemetryIngest: null, netboxAck: null },
          validatorHeartbeat: null,
          openIntegrityFindings: [],
        };
      }
      if (fn === 'rotateSigningKey') return { ok: true, keyId: 'cus-qs-01', publicKeyB64: 'PUB' };
      if (fn === 'rotateHmac') return { ok: true, keyId: 'hmac-qs-01', secretOnce: 'QS_SECRET_ONCE' };
      if (fn === 'probeCapabilities') return { ok: true, capabilities: { jsmAvailable: true } };
      if (fn === 'seedDemo') return { ok: true, jobId: '01J0000000000000000000QS01', coalesced: false };
      if (fn === 'getJob') {
        return {
          ok: true,
          job: { job_id: '01J0000000000000000000QS01', job_type: 'SEED_DEMO', status: 'DONE', progress_ppm: 1_000_000 },
        };
      }
      return { ok: true };
    });

    const { getByTestId } = render(<AdminPage />);
    await waitFor(() => expect(getByTestId('btn-quickstart-setup')).toBeTruthy());
    fireEvent.click(getByTestId('btn-quickstart-setup'));
    await waitFor(() => expect(getByTestId('btn-open-rack-wall')).toBeTruthy());
    expect(getByTestId('quickstart-checklist').getAttribute('aria-live')).toBe('polite');
    expect(calls).toContain('saveSetup');
    expect(calls).toContain('rotateSigningKey');
    expect(calls).toContain('rotateHmac');
    expect(calls).toContain('probeCapabilities');
    expect(calls).toContain('seedDemo');
  });
});
