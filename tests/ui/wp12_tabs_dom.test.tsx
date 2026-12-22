// @vitest-environment jsdom
/**
 * WP-12 Interactive DOM & Contract Tests (`05` §6.5–§6.8, `T-UX-20..24`).
 *
 * Mirrors exact real resolver contracts from `src/resolvers/main.ts` (`B1–B10` verified):
 * - Sheet 2/5 `WavesTab`: wave list + `cost60ToDisplayCents` exact `$` savings + Greedy baseline copy + per-wave progress bar,
 *   client-side QR SVG, custody `NOC_SIMULATED` vs `PORTAL` badges + Ed25519 signature state, `verifyWaveChain`,
 *   in-app `"Simulated (NOC)"` simulator (with `LIQUID_CDU` cooling from `topo_slot` JOIN), `LineageRingsSvg` `LEMON ×2` + `getEscalationPack`.
 * - Sheet 3/5 `RmaLotsTab`: evidence-gated RMA board (ZERO drag-and-drop), `recordBurnIn` with level-3 DCGM sample,
 *   `rmaTransition` sending ONLY human metadata (zero client-forged burn-in/soak), Beta-Binomial Forest Plot SVG (`θ = 5.0%`),
 *   INV-15 popover, and Admin `overrideLot` (`reason >= 20 chars`).
 * - Sheet 4/5 `LogDriftTab`: 3 authentic sample logs (PCI `0000:7b:00.0` targeting Hero Bad-Bay `G04`), `parseLog` dry-run
 *   (struck-through `APP_IGNORED`, `${lineNo}:${signalCode}` unresolved slot input), `commitSignals` + Beat 1 callback,
 *   Drift Donut SVG + `NETBOX_STALE` `queueBridgePublish` + real `patch_json` + `UNRECORDED_SWAP` confirm dialog previewing 4 balanced ±1 legs,
 *   Bridge Viewer header, part sizes & signature state on initial mount.
 * - Sheet 5/5 `McpCaptainTab`: capability banner (`Not detected` vs `MCP active`), 9-tool picker, live jitless Zod validation
 *   (ZERO `Function` calls), `mcpConsoleExecute` trace pane, Cage Captain safe markdown + `commit-wave` confirmation card.
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GREEDY_BASELINE_LABEL } from '../../src/core/explain';
import { computeLotPosterior } from '../../src/core/hazardEngine';
import LogDriftTab from '../../static/rack-wall/src/tabs/LogDriftTab';
import McpCaptainTab, { SafeMarkdownBlock } from '../../static/rack-wall/src/tabs/McpCaptainTab';
import RmaLotsTab from '../../static/rack-wall/src/tabs/RmaLotsTab';
import WavesTab from '../../static/rack-wall/src/tabs/WavesTab';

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

describe('WP-12 Sheet 2/5 — WavesTab (cost60 Conversion, QR Cut-Sheet, Signature & Channel Badges, Simulator, Lineage Rings)', () => {
  it('displays exact cost60-converted $ savings, wave progress bars, QR SVG, custody signature & channel badges, simulator, and Lemon ×2 rings', async () => {
    const calls: Array<{ fn: string; payload: unknown }> = [];
    const waveId = '01J00000000000000000000001';
    const certSha = 'a'.repeat(64);

    // 180,000 - 120,000 = 60,000 cost60 = 1,000 cents = $10.00 (NEVER $600.00!)
    // 36,000 - 24,000 = 12,000 cost60 = 200 cents = $2.00 (NEVER $120.00!)
    setMockBridge(async (fn, payload) => {
      calls.push({ fn, payload });
      if (fn === 'listWaves') {
        return {
          ok: true,
          waves: [
            {
              wave_id: waveId,
              status: 'ACTIVE',
              scope_path: 'H1',
              spare_cap_mode: 'HARD_STALL',
              fault_count: 2,
              expedite_count: 0,
              blocked_bay_count: 1,
              optimal_obj60: 120_000,
              greedy_obj60: 180_000,
              optimal_cash60: 24_000,
              greedy_cash60: 36_000,
              jira_issue_key: 'ITO-401',
              cert_verified: 1,
              max_violation: 0,
              verified_count: 1,
              total_count: 2,
              created_by: 'aaid-noc',
              created_at: Date.now() - 300_000,
              updated_at: Date.now(),
              expires_at: Date.now() + 900_000,
            },
          ],
        };
      }
      if (fn === 'getPlan') {
        return {
          ok: true,
          wave: {
            wave_id: waveId,
            status: 'ACTIVE',
            scope_path: 'H1',
            spare_cap_mode: 'HARD_STALL',
            fault_count: 2,
            expedite_count: 0,
            blocked_bay_count: 1,
            optimal_obj60: 120_000,
            greedy_obj60: 180_000,
            optimal_cash60: 24_000,
            greedy_cash60: 36_000,
            jira_issue_key: 'ITO-401',
            cert_verified: 1,
            max_violation: 0,
            cert_sha256: certSha,
            created_by: 'aaid-noc',
            created_at: Date.now() - 300_000,
            updated_at: Date.now(),
            expires_at: Date.now() + 900_000,
          },
          assignments: [
            {
              slot_path: 'H1.C4.R25.N01.G00',
              attempt: 0,
              assign_kind: 'SPARE',
              source_cage_id: 'SPC-B',
              home_cage_id: 'SPC-B',
              pulled_serial_expected: 'SN-B200-00101',
              assigned_serial: 'SN-B200-09901',
              scan_state: 'FAILED_DOA',
              chassis_type: 'HGX-B200-8GPU-LC',
              cooling_class: 'LIQUID_CDU',
              eta_min: 12,
            },
            {
              slot_path: 'H1.C4.R25.N01.G00',
              attempt: 1,
              assign_kind: 'SPARE',
              source_cage_id: 'SPC-B',
              home_cage_id: 'SPC-B',
              pulled_serial_expected: 'SN-B200-00101',
              assigned_serial: 'SN-B200-09902',
              scan_state: 'RESERVED',
              chassis_type: 'HGX-B200-8GPU-LC',
              cooling_class: 'LIQUID_CDU',
              eta_min: 14,
            },
          ],
          custodyLegs: [
            {
              cage_id: 'SPC-B',
              seq: 11,
              event_type: 'SWAP',
              serial: 'SN-B200-09901',
              loc_ref: 'slot:H1.C4.R25.N01.G00',
              delta: 1,
              channel: 'PORTAL',
              entry_hash: 'b'.repeat(64),
              actor_aaid: 'aaid-tech-1',
            },
            {
              cage_id: 'SPC-B',
              seq: 12,
              event_type: 'SWAP',
              serial: 'SN-B200-09902',
              loc_ref: 'slot:H1.C4.R25.N01.G01',
              delta: 1,
              channel: 'NOC_SIMULATED',
              entry_hash: 'c'.repeat(64),
              actor_aaid: 'aaid-noc',
            },
          ],
          retryPlans: [],
          cageSignatures: {
            'SPC-B': { signed: true, keyId: 'cus-live-01' },
          },
        };
      }
      if (fn === 'verifyWaveChain') {
        return {
          ok: true,
          waveId,
          verified: true,
          cages: [{ cageId: 'SPC-B', ok: true, verifiedLegs: 12, headSeq: 12, rootSignatureStatus: 'VALID' }],
        };
      }
      if (fn === 'getLineage') {
        return {
          ok: true,
          lineage: {
            lineage_id: 'L-0007',
            root_serial: 'SN-H100-07001',
            generations: 3,
            rma_count_365d: 2,
            lemon_level: 2,
            escalation_pack_id: null,
          },
          units: [
            { serial: 'SN-H100-07001', sku_class: 'H100-SXM5-80G', lot_id: 'LOT-A', state: 'RMA_SHIPPED', location_ref: 'oem:R1', generation: 1, ntf_count: 0 },
            { serial: 'SN-H100-07002', sku_class: 'H100-SXM5-80G', lot_id: 'LOT-B', state: 'QUARANTINED', location_ref: 'bench:SPC-A', generation: 2, ntf_count: 0 },
          ],
          rmaCases: [
            { rma_id: '01J00000000000000000000R01', serial: 'SN-H100-07001', state: 'CLOSED_RESTOCKED', oem_rma_ref: 'NV-1001', replacement_serial: 'SN-H100-07002' },
            { rma_id: '01J00000000000000000000R02', serial: 'SN-H100-07002', state: 'OPEN_BENCH', fault_axis: 'CARD_HW' },
          ],
        };
      }
      if (fn === 'getEscalationPack') {
        return {
          ok: true,
          packId: '01J0000000000000000000PACK',
          lineageId: 'L-0007',
          lemonLevel: 2,
          sha256: 'e'.repeat(64),
          markdown: '# OEM Lemon ×2 Escalation Pack\nLineage L-0007 failed twice.',
          bundleJson: JSON.stringify({ lineageId: 'L-0007', lemonLevel: 2 }),
        };
      }
      throw new Error(`Unexpected resolver ${fn}`);
    });

    const { getByTestId, getAllByTestId, container } = render(
      <WavesTab hall="H1" opsProjectKey="ITO" jsmAvailable={false} canEdit />,
    );

    // 1. Wave list + EXACT cost60-converted $ savings ($10.00 / $2.00, NOT $600.00!) + progress bar + verbatim Greedy baseline copy
    const waveRow = await waitFor(() => getByTestId(`wave-row-${waveId}`));
    expect(waveRow.textContent).toContain('$10.00');
    expect(waveRow.textContent).toContain('$2.00');
    expect(waveRow.textContent).not.toContain('$600');
    expect(waveRow.querySelector('[role="progressbar"]')).toBeTruthy();
    expect(getByTestId('waves-greedy-baseline').textContent).toContain(GREEDY_BASELINE_LABEL);

    // 2. Client-side QR SVG generated without external URLs + 0 of 1 verified renders exact 0% fill (`P1-4`)
    await waitFor(() => expect(getByTestId('cutsheet-qr-box')).toBeTruthy());
    expect(getByTestId('wave-progress-bar').querySelector('[data-pct]')?.getAttribute('data-pct')).toBe('0');
    const qrSvg = getByTestId('cutsheet-qr-box').querySelector('svg');
    expect(qrSvg?.querySelector('path')?.getAttribute('d')?.length).toBeGreaterThan(20);

    // 3. Custody timeline distinguishes PORTAL vs NOC_SIMULATED + shows block signature state
    expect(getByTestId('custody-channel-NOC_SIMULATED').className).toContain('hs-chip-warn');
    expect(getByTestId('custody-channel-PORTAL').className).toContain('hs-chip-ok');
    expect(getAllByTestId('custody-sig-SPC-B')[0]?.textContent).toContain('Signed (cus-live-01)');

    // 4. Verify chain for this wave
    fireEvent.click(getByTestId('btn-verify-wave-chain'));
    await waitFor(() => expect(getByTestId('chain-verify-result').textContent).toContain('Verified ✓'));

    // 5. Auto-shown Simulator deduplicates to latest attempt #1 only AND shows LIQUID_CDU checklist + per-row Simulate scan button
    expect(getByTestId('btn-sim-scan-H1.C4.R25.N01.G00')).toBeTruthy();
    expect(getByTestId('simulated-noc-banner').textContent).toContain('Simulated (NOC)');
    const simCards = getByTestId('noc-simulator-panel').querySelectorAll('[data-testid^="portal-card-"]');
    expect(simCards.length).toBe(1);
    expect(getByTestId('noc-simulator-panel').textContent).toContain('CDU quick-disconnects closed');

    // 6. RMA Lineage Concentric Rings (`Lemon ×2` badge + segment click + Escalation Pack sha256)
    await waitFor(() => expect(getByTestId('lemon-ring-badge').textContent).toContain('Lemon ×2'));
    const firstSeg = container.querySelector('[data-lineage-seg]');
    fireEvent.click(firstSeg!);
    await waitFor(() => expect(getByTestId('lineage-segment-evidence')).toBeTruthy());

    fireEvent.click(getByTestId('btn-generate-escalation-pack'));
    await waitFor(() => expect(getByTestId('escalation-pack-preview').textContent).toContain('e'.repeat(64)));
    expect(calls.some((c) => c.fn === 'getEscalationPack')).toBe(true);
  });
});

describe('WP-12 Sheet 3/5 — RmaLotsTab (Zero Drag-Drop, Authoritative Server Burn-In, Forest Plot, Admin Override)', () => {
  it('uploads burn-in JSON, submits human-only evidence on rmaTransition (no forged verdict), renders Forest Plot, and validates Admin override >= 20 chars', async () => {
    const calls: Array<{ fn: string; payload: unknown }> = [];
    const rmaBench = '01J0000000000000000000RMA0';
    const rmaFail = '01J0000000000000000000RMA1';
    const post = computeLotPosterior({ skuClass: 'H100-SXM5-80G', lotId: 'LOT-BAD-01', nEff: 40, kFail: 7 });

    setMockBridge(async (fn, payload) => {
      calls.push({ fn, payload });
      if (fn === 'listRmaCases') {
        return {
          ok: true,
          cases: [
            {
              rma_id: rmaBench,
              serial: 'SN-H100-05550',
              lineage_id: 'L-0006',
              state: 'OPEN_BENCH',
              fault_axis: 'CARD_HW',
              oem_rma_ref: null,
              jira_issue_key: null,
              replacement_serial: null,
              opened_at: Date.now() - 86_400_000,
              updated_at: Date.now(),
              lemon_level: 0,
              generations: 1,
            },
            {
              rma_id: rmaFail,
              serial: 'SN-H100-05551',
              lineage_id: 'L-0007',
              state: 'BENCH_FAIL',
              fault_axis: 'CARD_HW',
              oem_rma_ref: null,
              jira_issue_key: 'ITO-501',
              replacement_serial: null,
              opened_at: Date.now() - 86_400_000,
              updated_at: Date.now(),
              lemon_level: 2,
              generations: 2,
            },
          ],
        };
      }
      if (fn === 'getLots') {
        return {
          ok: true,
          lots: [
            {
              skuClass: 'H100-SXM5-80G',
              lotId: 'LOT-BAD-01',
              nEff: 40,
              kFail: 7,
              pMeanPpm: post.pMeanPpm,
              pLoPpm: post.pLoPpm,
              pHiPpm: post.pHiPpm,
              status: 'QUARANTINED',
              display: '7/40 (17.5%, 95% CrI 8.2%–30.1%)',
              explain: post.explain,
            },
          ],
        };
      }
      if (fn === 'recordBurnIn') {
        return { ok: true, resultId: '01J0000000000000000000BI01', verdict: 'PASS', level: 3, reasons: [] };
      }
      if (fn === 'rmaTransition') {
        return { ok: true, rmaId: rmaFail, from: 'BENCH_FAIL', to: 'RMA_REQUESTED', lemonLevel: 2 };
      }
      if (fn === 'overrideLot') {
        return { ok: true, status: 'RELEASED_OVERRIDE' };
      }
      throw new Error(`Unexpected ${fn}`);
    });

    const { getByTestId, container } = render(<RmaLotsTab hall="H1" opsProjectKey="ITO" canEdit isAdmin />);

    await waitFor(() => expect(getByTestId(`rma-card-${rmaBench}`)).toBeTruthy());
    // ZERO drag-and-drop allowed (`05` §6.6)
    expect(container.querySelectorAll('[draggable="true"]').length).toBe(0);

    // 1. Upload Burn-In (`dcgmi diag -r 3 -j`, level: 3)
    fireEvent.click(getByTestId(`btn-burnin-${rmaBench}`));
    fireEvent.submit(getByTestId('btn-submit-burnin').closest('form')!);
    await waitFor(() => expect(calls.some((c) => c.fn === 'recordBurnIn')).toBe(true));
    const burnInCall = calls.find((c) => c.fn === 'recordBurnIn')?.payload as { diagJson: Record<string, Record<string, unknown>> };
    expect(burnInCall.diagJson['DCGM GPU Diagnostic']?.level).toBe(3);

    // 2. Transition BENCH_PASS_NTF -> client MUST NOT forge burnInVerdict/diagLevel/soakElapsed (B3)
    await waitFor(() => expect((getByTestId(`btn-rma-${rmaBench}-BENCH_DIAG_PASS`) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(getByTestId(`btn-rma-${rmaBench}-BENCH_DIAG_PASS`));
    fireEvent.submit(getByTestId('btn-confirm-rma-transition').closest('form')!);
    await waitFor(() => expect(calls.some((c) => c.fn === 'rmaTransition')).toBe(true));
    const passCall = calls.find((c) => c.fn === 'rmaTransition')?.payload as { evidence?: Record<string, unknown> };
    expect(passCall.evidence?.burnInVerdict).toBeUndefined();
    expect(passCall.evidence?.diagLevel).toBeUndefined();
    expect(passCall.evidence?.soakElapsed).toBeUndefined();

    // 3. Forest Plot SVG precedes RMA Evidence Board in DOM (`P1-3`), with headline + vertical theta = 5.0% dashed line
    const forestSec = getByTestId('lot-forest-section');
    const rmaBoard = getByTestId('rma-evidence-board');
    expect(Boolean(forestSec.compareDocumentPosition(rmaBoard) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(getByTestId('lot-forest-headline').textContent).toContain('1 lot quarantined');
    expect(getByTestId('lot-forest-svg')).toBeTruthy();
    expect(getByTestId('forest-theta-line')).toBeTruthy();
    expect(getByTestId('forest-row-LOT-BAD-01')).toBeTruthy();

    // 4. Admin Lot Release Override requires >= 20 chars
    await waitFor(() => expect((getByTestId('btn-override-lot-LOT-BAD-01') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(getByTestId('btn-override-lot-LOT-BAD-01'));
    const confirmBtn = getByTestId('btn-confirm-lot-override') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    const reasonTa = container.querySelector('#hs-lot-override-reason') as HTMLTextAreaElement;
    fireEvent.input(reasonTa, { target: { value: 'OEM confirmed firmware fix verified across 10 units in bench burn-in.' } });
    await waitFor(() => expect((getByTestId('btn-confirm-lot-override') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.submit(reasonTa.closest('form')!);
    await waitFor(() => expect(calls.some((c) => c.fn === 'overrideLot')).toBe(true));
  });
});

describe('WP-12 Sheet 4/5 — LogDriftTab (Hero Bad-Bay Sample, 4-Leg RECONCILE Dialog, Queue to Bridge, Bridge Parts & Sig)', () => {
  it('parses dmesg PCI 0000:7b:00.0 + struck-through XID 13, queues NETBOX_STALE via queueBridgePublish, previews 4 balanced RECONCILE legs, and renders bridge parts/sig on mount', async () => {
    const onLogCommitted = vi.fn();
    const onActivateDriftOverlay = vi.fn();
    const calls: Array<{ fn: string; payload: unknown }> = [];
    const staleFindingId = '01J000000000000000000DRFT0';
    const reconFindingId = '01J000000000000000000DRFT1';

    setMockBridge(async (fn, payload) => {
      calls.push({ fn, payload });
      if (fn === 'getDriftRun') {
        return {
          ok: true,
          run: {
            run_id: '01J0000000000000000000RUN1',
            status: 'DONE',
            counts_json: JSON.stringify({ CONVERGED: 2040, NETBOX_STALE: 5, UNRECORDED_SWAP: 3 }),
            started_at: Date.now() - 60_000,
            finished_at: Date.now(),
          },
          findings: [
            {
              finding_id: staleFindingId,
              run_id: '01J0000000000000000000RUN1',
              slot_path: 'H1.C1.R01.N01.G01',
              ledger_sn: 'SN-H100-LEDGER',
              netbox_sn: 'SN-H100-STALE',
              telemetry_sn: 'SN-H100-LEDGER',
              t_covered: 1,
              verdict: 'NETBOX_STALE',
              resolution: 'OPEN',
              delta_id: '01J000000000000000000DLT01',
              patch_json: JSON.stringify({ op: 'PATCH_MODULE_SERIAL', newSerial: 'SN-H100-LEDGER' }),
              delta_jira_issue_key: 'ITO-90',
              cage_id: 'SPC-A',
              created_at: Date.now(),
            },
            {
              finding_id: reconFindingId,
              run_id: '01J0000000000000000000RUN1',
              slot_path: 'H1.C2.R12.N03.G04',
              ledger_sn: 'SN-H100-OLD01',
              netbox_sn: 'SN-H100-NEW99',
              telemetry_sn: 'SN-H100-NEW99',
              t_covered: 1,
              verdict: 'UNRECORDED_SWAP',
              resolution: 'OPEN',
              delta_id: null,
              cage_id: 'SPC-A',
              created_at: Date.now(),
            },
          ],
        };
      }
      if (fn === 'getBridgeState') {
        return {
          ok: true,
          jql: 'issue.property[hotswap_dcim].ackState = "PENDING"',
          selectedIssueKey: 'ITO-90',
          cages: [{ cageId: 'SPC-A', bridgeIssueKey: 'ITO-90' }],
          headerProperty: { v: 1, ackState: 'PENDING', bundleParts: 1 },
          parts: [
            {
              partKey: 'hotswap_dcim_patches_01',
              part: 1,
              bytes: 1842,
              deltaCount: 5,
              keyId: 'brg-01',
              signed: true,
            },
          ],
          signatureState: { signed: true, keyId: 'brg-01' },
          deltas: [],
          lastAckAt: Date.now() - 120_000,
        };
      }
      if (fn === 'queueBridgePublish') {
        return { ok: true, issueKey: 'ITO-90', jobId: '01J000000000000000000JOB90', coalesced: false };
      }
      if (fn === 'parseLog') {
        return {
          ok: true,
          taxonomyVersion: 'XID_TAXONOMY_V1',
          unparsedLines: [],
          warnings: [],
          signals: [
            {
              lineNo: 1,
              sourceFormat: 'DMESG',
              rawExcerpt: 'NVRM: Xid (PCI:0000:7b:00): 79',
              pciBusId: '0000:7b:00.0',
              signalCode: 'XID:79',
              xidCode: 79,
              axis: 'SLOT_HW',
              policy: 'SWAP',
              observedAtMs: 1766376000000,
              observedSrc: 'INGEST_CLOCK',
              resolution: { status: 'RESOLVED', slotPath: 'H1.C2.R12.N03.G04' },
            },
            {
              lineNo: 2,
              sourceFormat: 'DMESG',
              rawExcerpt: 'NVRM: Xid (PCI:0000:7b:00): 13',
              pciBusId: '0000:7b:00.0',
              signalCode: 'XID:13',
              xidCode: 13,
              axis: 'APP_IGNORED',
              policy: 'IGNORE',
              observedAtMs: 1766376001000,
              observedSrc: 'INGEST_CLOCK',
              resolution: { status: 'RESOLVED', slotPath: 'H1.C2.R12.N03.G04' },
            },
          ],
        };
      }
      if (fn === 'commitSignals') {
        return {
          ok: true,
          persisted: [{ eventId: '01J00000000000000000000EV1', dedupe: 'NEW' }],
          transitions: [{ slotPath: 'H1.C2.R12.N03.G04', slot: ['HEALTHY', 'FAULTED'], bay: ['OK', 'QUARANTINED'] }],
          headlines: ['Bay QUARANTINED — 2 distinct cards failed in H1.C2.R12.N03.G04'],
        };
      }
      if (fn === 'approveReconcile') {
        return { ok: true };
      }
      throw new Error(`Unexpected ${fn}`);
    });

    const { getByTestId, container } = render(
      <LogDriftTab
        hall="H1"
        opsProjectKey="ITO"
        canEdit
        onLogCommitted={onLogCommitted}
        onActivateDriftOverlay={onActivateDriftOverlay}
      />,
    );

    // 1. Parse dmesg sample (targets PCI 0000:7b:00 -> G04) & verify XID 13 struck through
    fireEvent.click(getByTestId('sample-dmesg-btn'));
    fireEvent.click(getByTestId('btn-parse-log'));
    await waitFor(() => expect(getByTestId('parse-result-table')).toBeTruthy());
    const parseCall = calls.find((c) => c.fn === 'parseLog')?.payload as { text: string };
    expect(parseCall.text).toContain('0000:7b:00');
    expect(container.querySelector('tr[data-axis="APP_IGNORED"] del')?.textContent).toContain('No hardware action');

    // 2. Commit signals -> triggers Beat 1 callback
    fireEvent.click(getByTestId('btn-commit-signals'));
    await waitFor(() => expect(onLogCommitted).toHaveBeenCalledWith(['H1.C2.R12.N03.G04'], 1));

    // 3. NETBOX_STALE -> "Queue to bridge" invokes `queueBridgePublish` (outbound PUBLISH_PROPERTIES)
    fireEvent.click(getByTestId(`btn-queue-bridge-${staleFindingId}`));
    await waitFor(() => expect(calls.some((c) => c.fn === 'queueBridgePublish')).toBe(true));

    // 4. UNRECORDED_SWAP -> Approve RECONCILE confirm dialog shows ALL 4 balanced double-entry legs (`INV-09`)
    fireEvent.click(getByTestId(`btn-reconcile-${reconFindingId}`));
    const legsTable = getByTestId('reconcile-legs-preview');
    expect(legsTable.querySelectorAll('tbody tr').length).toBe(4);
    expect(legsTable.textContent).toContain('unknown:SPC-A');
    fireEvent.click(getByTestId('btn-confirm-reconcile'));
    await waitFor(() => expect(calls.some((c) => c.fn === 'approveReconcile')).toBe(true));

    // 5. Bridge Viewer renders JQL, Ed25519 signature chip, and part list with byte sizes on mount
    expect(getByTestId('bridge-jql-text').textContent).toBe('issue.property[hotswap_dcim].ackState = "PENDING"');
    expect(getByTestId('bridge-signature-chip').textContent).toContain('Signed (brg-01)');
    expect(getByTestId('bridge-parts-table').textContent).toContain('hotswap_dcim_patches_01');
    expect(getByTestId('bridge-parts-table').textContent).toContain('1,842 B');
  });

  it('distinguishes never-run drift state from zero-drift and triggers startDriftRun via Run drift check button (P0-2)', async () => {
    const calls: string[] = [];
    setMockBridge(async (fn) => {
      calls.push(fn);
      if (fn === 'getDriftRun') return { ok: true, run: null, findings: [] };
      if (fn === 'getBridgeState') {
        return { ok: true, jql: 'issue.property[hotswap_dcim].ackState = "PENDING"', cages: [], headerProperty: null, deltas: [], lastAckAt: null };
      }
      if (fn === 'startDriftRun') return { ok: true, jobId: '01J0000000000000000000DJ01', coalesced: false, runId: '01J0000000000000000000DR01' };
      if (fn === 'getJob') return { ok: true, job: { status: 'DONE' } };
      return { ok: true };
    });

    const { getByTestId, queryByTestId } = render(<LogDriftTab hall="H1" opsProjectKey="ITO" canEdit />);
    await waitFor(() => expect(getByTestId('drift-never-run').textContent).toContain("Drift check hasn't run yet."));
    expect(queryByTestId('drift-donut-svg')).toBeNull();
    fireEvent.click(getByTestId('btn-run-drift-check'));
    await waitFor(() => expect(calls).toContain('startDriftRun'));
  });
});

describe('WP-12 Sheet 5/5 — McpCaptainTab (Capability Banner, 9-Tool Jitless Zod Console, Cage Captain)', () => {
  it('shows exact MCP fallback copy, validates JSON with jitless Zod (0 Function calls), executes MCP trace, and gates Captain commit-wave', async () => {
    const fnSpy = vi.spyOn(globalThis, 'Function');
    const calls: Array<{ fn: string; payload: unknown }> = [];

    setMockBridge(async (fn, payload) => {
      calls.push({ fn, payload });
      if (fn === 'mcpConsoleExecute') {
        const p = payload as { tool: string; input: Record<string, unknown> };
        return {
          ok: true,
          tool: p.tool,
          contractVersion: '1.0',
          requestId: '01J0000000000000000000REQ1',
          data: { lots: [], verified: true, maxViolation: 0, residualArcsChecked: 12418 },
          authz: {
            accountId: 'aaid-tester',
            checks: [{ project: 'ITO', permission: 'BROWSE_PROJECTS', ok: true, ms: 18 }],
          },
          timingsMs: { authz: 18, sql: 22, core: 4, total: 44 },
        };
      }
      if (fn === 'captainAsk') {
        return {
          ok: true,
          requiresConfirmation: true,
          tool: 'commit-wave',
          markdown: '## Ready to Commit\n- Review wave digest before executing.\n<script>alert(1)</script>',
          source: 'TEMPLATE_FALLBACK',
          model: 'deterministic-template',
          factsUsed: ['wave:01J00000000000000000000001', 'cert:verified'],
          confirmPayload: {
            waveId: '01J00000000000000000000001',
            planDigest: 'f'.repeat(64),
          },
        };
      }
      throw new Error(`Unexpected ${fn}`);
    });

    const { getByTestId, container } = render(
      <McpCaptainTab
        hall="H1"
        opsProjectKey="ITO"
        jsmAvailable={false}
        canEdit
        capabilities={{ mcpActive: false, llmAvailable: false }}
        rtMode="POLLING"
      />,
    );

    expect(getByTestId('mcp-capability-status').textContent).toContain(
      'Not detected — use the console below (identical handlers)',
    );

    const toolSelect = getByTestId('mcp-tool-select') as HTMLSelectElement;
    expect(toolSelect.options.length).toBe(17);

    fireEvent.change(toolSelect, { target: { value: 'where-is-serial' } });
    const editor = getByTestId('mcp-json-editor') as HTMLTextAreaElement;
    expect(editor.value).toContain('DEMO-H200-90008');

    fireEvent.input(editor, { target: { value: '{"serial": "x"}' } });
    expect(getByTestId('mcp-schema-status').textContent).toContain('Schema invalid');
    expect((getByTestId('btn-mcp-execute') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.input(editor, { target: { value: '{"serial": "DEMO-H200-90008"}' } });
    expect(getByTestId('mcp-schema-status').textContent).toContain('Schema valid');
    fireEvent.click(getByTestId('btn-mcp-execute'));
    await waitFor(() => expect(getByTestId('mcp-trace-pane').textContent).toContain('BROWSE_PROJECTS'));
    expect(fnSpy).not.toHaveBeenCalled();

    const qInput = container.querySelector('#hs-captain-q') as HTMLInputElement;
    fireEvent.input(qInput, { target: { value: 'Commit the latest swap wave' } });
    fireEvent.click(getByTestId('btn-ask-captain'));
    await waitFor(() => expect(getByTestId('captain-confirm-card')).toBeTruthy());
    expect(getByTestId('captain-source-chip').textContent).toBe('Template');
    expect(container.querySelectorAll('script').length).toBe(0);

    fireEvent.click(getByTestId('btn-captain-confirm-commit'));
    await waitFor(() => expect(getByTestId('captain-confirm-result')).toBeTruthy());
    expect(calls.some((c) => c.fn === 'mcpConsoleExecute' && (c.payload as { tool: string }).tool === 'commit-wave')).toBe(
      true,
    );
  });

  it('renders SafeMarkdownBlock headings, pipe tables, bold, and inline code with zero raw markdown markers or scripts (UI-V2-10)', () => {
    const md = [
      '## Quarantined Lots',
      'Lot `LOT-H200-2609B` is **quarantined** above `5.0%`.',
      '',
      '| Lot | Failed | Mean |',
      '| --- | --- | --- |',
      '| `LOT-H200-2609B` | 14/64 | 11.1% |',
      '',
      '1. Inspect `H1.C2.R12.N03.G04`',
      '<img src=x onerror=alert(1)>',
    ].join('\n');
    const view = render(<SafeMarkdownBlock text={md} />);
    expect(view.container.querySelector('h3')?.textContent).toBe('Quarantined Lots');
    expect(view.container.querySelector('table tbody tr td')?.textContent).toBe('LOT-H200-2609B');
    expect(view.container.querySelector('strong')?.textContent).toBe('quarantined');
    expect(view.container.querySelectorAll('code').length).toBeGreaterThanOrEqual(3);
    expect(view.container.querySelectorAll('img, script').length).toBe(0);
    expect(view.container.textContent).not.toContain('| --- |');
    expect(view.container.textContent).not.toContain('## ');
    expect(view.container.textContent).not.toContain('`LOT-H200-2609B`');
  });
});
