// @vitest-environment jsdom
/**
 * WP-11 Interactive DOM & Component Integration Tests (`T-UX-02, 03, 08, 09, 10..19`).
 *
 * Exercises real Preact components (`GlobalPage`, `SlotDrawer`, `SolvePlanDrawer`, `CertificateDrawer`,
 * `IssuePanel`, `AdminPage`) wired to deterministic seeded core data via `window.__HOTSWAP_MOCK_BRIDGE__`.
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  explainCapacityOffline,
  explainSpareCoverDays,
  GREEDY_BASELINE_LABEL,
} from '../../src/core/explain';
import { evaluateBadBay } from '../../src/core/hazardEngine';
import { solveWavePlan } from '../../src/core/mcfSolver';
import { buildSolverInputFromSeedWorld, generateSeedWorld, HERO_BAD_BAY_SLOT } from '../../src/core/seederModel';
import type {
  BootstrapResponse,
  HallViewResponse,
  SlotDetailResponse,
  SolvePlanResponse,
} from '../../static/shared/apiTypes';
import AdminPage from '../../static/rack-wall/src/surfaces/AdminPage';
import GlobalPage from '../../static/rack-wall/src/surfaces/GlobalPage';
import IssuePanel from '../../static/rack-wall/src/surfaces/IssuePanel';
import { SlotDrawer } from '../../static/rack-wall/src/command/SlotDrawer';
import { ExplainPopover } from '../../static/shared/ExplainPopover';
import { OverflowMenu } from '../../static/shared/OverflowMenu';

function buildFixtureData() {
  const world = generateSeedWorld({ seed: 20261222, profile: 'S' });
  const solved = solveWavePlan(buildSolverInputFromSeedWorld(world, 'HARD_STALL'));
  const h1Slots = world.slots.filter((s) => s.hall === 'H1');

  const buf = new Uint8Array(h1Slots.length * 4);
  const skus = ['H100-SXM5-80G', 'H200-SXM5-141G', 'B200-SXM-LC'];
  const slotStatePack = { HEALTHY: 0, WARN: 1, FAULTED: 2, SWAP_IN_PROGRESS: 3, EMPTY: 4 } as const;
  const bayStatePack = { OK: 0, QUARANTINED: 1, INSPECTION: 2 } as const;
  const racksMap = new Map<
    string,
    { row: string; rack: string; startIdx: number; count: number; cooling: 'AIR' | 'LIQUID_CDU'; homeCageId: string; firstSlot: string }
  >();
  const suffixes: string[] = [];

  for (let i = 0; i < h1Slots.length; i++) {
    const s = h1Slots[i]!;
    const prev = racksMap.get(s.rackPath);
    if (prev) prev.count++;
    else {
      racksMap.set(s.rackPath, {
        row: s.rowCode,
        rack: s.rackPath.split('.')[2] ?? s.rackPath,
        startIdx: i,
        count: 1,
        cooling: s.coolingClass,
        homeCageId: s.homeCageId,
        firstSlot: s.slotPath,
      });
    }
    const sn = s.installedSn ?? '';
    suffixes.push(sn.length >= 5 ? sn.slice(-5) : '-----');
    buf[i * 4] = (slotStatePack[s.slotState] & 7) | ((bayStatePack[s.bayState] & 3) << 3);
    buf[i * 4 + 1] = Math.max(0, skus.indexOf(s.requiredSku));
    buf[i * 4 + 2] = 0;
    buf[i * 4 + 3] = 1;
  }

  let spareCapMode: 'HARD_STALL' | 'CHECKPOINT_RESTART' = 'HARD_STALL';
  const makeBootstrap = (): BootstrapResponse => ({
    ok: true,
    configured: true,
    opsProjectKey: 'ITO',
    jsmAvailable: true,
    halls: ['H1'],
    spareCapMode,
    permissions: { BROWSE_PROJECTS: true, EDIT_ISSUES: true, ADMINISTER: true },
    capabilities: { jsmAvailable: true, llmAvailable: true, mcpActive: true },
    kpi: {
      capacityOfflineRateCentsHr: spareCapMode === 'HARD_STALL' ? 240640 : 1880,
      capacityOfflineOneTimeCents: spareCapMode === 'HARD_STALL' ? 0 : 120320,
      capacityOfflineHeadline:
        spareCapMode === 'HARD_STALL' ? '$2,406.40/hr' : '$18.80/hr + $1,203.20 one-time restart cost',
      capacityOfflineExplain: explainCapacityOffline({
        mode: spareCapMode,
        totalRateCentsHr: spareCapMode === 'HARD_STALL' ? 240640 : 1880,
        ckptPenaltyCents: spareCapMode === 'HARD_STALL' ? 0 : 120320,
        drainedNodes: 1,
        syncJobCount: 1,
        elasticJobCount: 0,
        unallocatedDrainedGpus: 0,
        idleRateCentsGpuHr: 235,
      }),
      openFaultsByAxis: { CARD_HW: 7, SLOT_HW: 1, FACILITY: 0 },
      baysQuarantined: 1,
      lotsOnHold: 1,
      netboxPending: 3,
      spareCover: [
        {
          sku: 'H100-SXM5-80G',
          onHand: 18,
          coverDays: 41,
          explain: explainSpareCoverDays({
            cageId: 'FLEET',
            skuClass: 'H100-SXM5-80G',
            onHandUnits: 18,
            installedCount: 1024,
            trailingFailures90d: 12,
            trailingGpuDays90d: 92160,
            priorFail: 1,
            priorGpuDays: 4000,
            leadTimeDays: 14,
          }),
        },
        {
          sku: 'H200-SXM5-141G',
          onHand: 4,
          coverDays: 4,
          explain: explainSpareCoverDays({
            cageId: 'FLEET',
            skuClass: 'H200-SXM5-141G',
            onHandUnits: 4,
            installedCount: 512,
            trailingFailures90d: 18,
            trailingGpuDays90d: 46080,
            priorFail: 1,
            priorGpuDays: 4000,
            leadTimeDays: 21,
          }),
        },
      ],
    },
    activeDemoBatch: {
      batchId: 'demo-s-20261222',
      seed: 20261222,
      profile: 'S',
      status: 'ACTIVE',
      createdAt: 1_766_400_000_000,
    },
  });

  const hallView: HallViewResponse = {
    ok: true,
    hall: 'H1',
    version: 42,
    slotCount: h1Slots.length,
    cells: Buffer.from(buf).toString('base64'),
    serialSuffixes: suffixes.join(''),
    racks: [...racksMap.values()],
    faultAxes: {},
    driftVerdicts: {},
    skus,
    domains: ['', 'J-TRAIN-A'],
    legendCounts: {
      HEALTHY: 2039,
      WARN: 1,
      FAULTED: 8,
      SWAP_IN_PROGRESS: 0,
      EMPTY: 0,
      BAY_QUARANTINED: 1,
      BAY_INSPECTION: 0,
      DRIFT: 0,
    },
    cages: world.cages.map((c) => ({
      cageId: c.cageId,
      hall: c.hall,
      techCapSwaps: c.techCapSwaps,
      techCapLabel: `Tech capacity: ${c.techCapSwaps} swaps per wave (admin-set)`,
      laborCents: c.laborCents,
      onHandBySku: { 'H100-SXM5-80G': 6 },
    })),
  };

  const certJson = JSON.stringify(solved.certificate);
  const planResp: SolvePlanResponse = {
    ok: true,
    waveId: '01JFQ7M9X2W000000000000001',
    planDigest: solved.planDigest,
    expiresAt: Date.now() + 1_800_000,
    mode: 'HARD_STALL',
    optimal: {
      obj60: solved.optimalObj60,
      cash60: solved.optimalCash60,
      display: solved.savings.objectiveSavingsDisplay,
    },
    greedy: {
      obj60: solved.greedy.greedyObj60,
      cash60: solved.greedy.greedyCash60,
      baselineLabel: GREEDY_BASELINE_LABEL,
    },
    savings: {
      objectiveCents: solved.savings.objectiveSavingsCents,
      cashCents: solved.savings.cashSavingsCents,
    },
    assignments: solved.assignments,
    greedyAssignments: solved.greedy.assignments,
    blockedBays: solved.blockedBays,
    certificate: {
      verified: true,
      maxViolation: 0,
      residualArcsChecked: solved.verification.residualArcsChecked,
      certSha256: solved.verification.certSha256,
      pinned: 0,
    },
    solverMs: 14,
  };

  const makeSlotDetail = (slotPath: string): SlotDetailResponse => {
    const slot = h1Slots.find((s) => s.slotPath === slotPath) ?? h1Slots[0]!;
    const bayEval = evaluateBadBay({
      slotPath: slot.slotPath,
      cooling: slot.coolingClass,
      currentBayState: slot.bayState,
      bayClearedAtMs: 0,
      nowMs: 1_766_400_000_000,
      events: [
        { serial: 'DEMO-H100-00101', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: 1_766_390_000_000 },
        { serial: 'DEMO-H100-00102', axis: 'SLOT_HW', signalCode: 'XID:79', observedAtMs: 1_766_395_000_000 },
      ],
    });
    return {
      ok: true,
      slot: {
        slot_path: slot.slotPath,
        node_path: slot.nodePath,
        rack_path: slot.rackPath,
        hall: slot.hall,
        row_code: slot.rowCode,
        gpu_index: slot.gpuIndex,
        chassis_type: slot.chassisType,
        cooling_class: slot.coolingClass,
        required_sku: slot.requiredSku,
        home_cage_id: slot.homeCageId,
        installed_sn: slot.installedSn,
        slot_state: slot.slotState,
        bay_state: slot.bayState,
        bay_cleared_at: 0,
        bay_reason: slot.bayReason,
      },
      unit: {
        serial: slot.installedSn ?? 'DEMO-H100-00102',
        gpu_uuid: 'GPU-1111',
        sku_class: slot.requiredSku,
        lot_id: 'LOT-H100-2510A',
        state: 'INSTALLED',
        lineage_id: 'LIN-00010',
        generation: 1,
        ntf_count: 0,
        card_suspect: 0,
      },
      faults30d: [
        {
          dedupe_hash: 'h1',
          event_id: '01JFQ7M9X2E000000000000001',
          slot_path: slot.slotPath,
          serial: slot.installedSn,
          signal_code: 'XID:79',
          xid_code: 79,
          fault_axis: 'SLOT_HW',
          policy: 'OFFLINE',
          observed_at: 1_766_395_000_000,
          ingest_channel: 'LOG_DROP',
          raw_excerpt: 'NVRM: Xid 79',
        },
        {
          dedupe_hash: 'h2',
          event_id: '01JFQ7M9X2E000000000000002',
          slot_path: slot.slotPath,
          serial: slot.installedSn,
          signal_code: 'XID:13',
          xid_code: 13,
          fault_axis: 'APP_IGNORED',
          policy: 'RECORD_ONLY',
          observed_at: 1_766_395_500_000,
          ingest_channel: 'LOG_DROP',
          raw_excerpt: 'NVRM: Xid 13',
        },
      ],
      bayEvaluation: bayEval,
      bayExplain: bayEval.explain,
      impact: {
        slotPath: slot.slotPath,
        rateCentsHr: 240640,
        ckptPenaltyCents: 0,
        affectedDomainIds: ['J-TRAIN-A'],
      },
      impactExplain: explainCapacityOffline({
        mode: spareCapMode,
        totalRateCentsHr: 240640,
        ckptPenaltyCents: 0,
        drainedNodes: 1,
        syncJobCount: 1,
        elasticJobCount: 0,
        unallocatedDrainedGpus: 0,
        idleRateCentsGpuHr: 235,
      }),
      activeAssignments: [],
    };
  };

  const setModeCalls: string[] = [];
  const solvePayloads: Array<Record<string, unknown> | undefined> = [];
  window.__HOTSWAP_MOCK_BRIDGE__ = {
    invoke: async <T,>(name: string, payload?: Record<string, unknown>): Promise<T> => {
      if (name === 'getBootstrap') return makeBootstrap() as unknown as T;
      if (name === 'getHallView') return hallView as unknown as T;
      if (name === 'setSpareCapMode') {
        spareCapMode = (payload?.mode as 'HARD_STALL' | 'CHECKPOINT_RESTART') ?? 'HARD_STALL';
        setModeCalls.push(spareCapMode);
        return { ok: true, mode: spareCapMode } as unknown as T;
      }
      if (name === 'getSlotDetail') {
        return makeSlotDetail(String(payload?.slotPath ?? HERO_BAD_BAY_SLOT)) as unknown as T;
      }
      if (name === 'solve') {
        solvePayloads.push(payload);
        return planResp as unknown as T;
      }
      if (name === 'getCertChunk') {
        return {
          ok: true,
          waveId: planResp.waveId!,
          chunkNo: 0,
          totalChunks: 1,
          certSha256: solved.verification.certSha256,
          body: certJson,
        } as unknown as T;
      }
      if (name === 'runCascade') {
        return {
          ok: true,
          cascade: { seed: Number(payload?.seed ?? 999), count: 10, injectedSlotPaths: [] },
          plan: planResp,
        } as unknown as T;
      }
      if (name === 'getEventsSince') return { ok: true, events: [] } as unknown as T;
      if (name === 'getIssuePanelData') {
        return {
          ok: true,
          kind: 'WAVE',
          wave: { wave_id: planResp.waveId, status: 'ACTIVE', cert_verified: 1, cert_sha256: solved.verification.certSha256 },
          assignments: [{ slot_path: HERO_BAD_BAY_SLOT, source_cage_id: 'SPC-B', assigned_serial: 'DEMO-H100-02001', scan_state: 'PLANNED' }],
          custodyLegs: [],
        } as unknown as T;
      }
      if (name === 'admin.getSetup') {
        return {
          ok: true,
          config: { opsProjectKey: 'ITO', jsmAvailable: true },
          cages: [],
          webtriggerUrls: { telemetryIngest: null, netboxAck: null },
          validatorHeartbeat: null,
          openIntegrityFindings: [],
        } as unknown as T;
      }
      return { ok: true } as unknown as T;
    },
  };

  return { setModeCalls, solvePayloads, certSha256: solved.verification.certSha256, makeSlotDetail };
}

describe('WP-11 DOM Integration Tests (T-UX-02, 03, 08, 09, 10..19)', () => {
  afterEach(() => {
    cleanup();
    delete window.__HOTSWAP_MOCK_BRIDGE__;
    vi.restoreAllMocks();
  });

  it('renders Drawing Set title block, 6 KPIs + INV-15 popovers (incl. tech_cap_swaps), ARIA grid, keyboard map & Solve → Guilloche Tamper/Reset flow', async () => {
    const { setModeCalls } = buildFixtureData();
    const { getByTestId, getByRole, getByText, getAllByText, queryByTestId, getByLabelText } = render(
      <GlobalPage history={null} cspViolations={[]} />,
    );

    // 1. Wait for seeded Hall H1 + Carbon Sheet masthead + ARIA grid with guaranteed initial focusable cell (`T-UX-03`, `§7`)
    await waitFor(() => {
      expect(getByTestId('drawing-title-block').textContent).toContain('Hall H1');
      expect(getByRole('grid')).toBeTruthy();
    });
    expect(getByRole('grid').querySelector('[tabindex="0"]')).toBeTruthy();
    expect(getByTestId('kpi-capacity-value').textContent).toContain('$2,406.40/hr');

    // Status popover exposes hall revision (`rev 0042`) & capabilities cleanly
    fireEvent.click(getByTestId('cap-realtime-chip'));
    await waitFor(() => {
      expect(getByText(/rev 0042/i)).toBeTruthy();
    });
    fireEvent.keyDown(document, { key: 'Escape' });

    // 2. INV-15 Popover on Cage Dock shows admin-set tech_cap_swaps (`T-UX-08`, M8-P4)
    const cageBtn = getByLabelText(/Cage SPC-A capacity details/i);
    fireEvent.click(cageBtn);
    await waitFor(() => {
      expect(getAllByText(/Tech capacity: 2 swaps per wave \(admin-set\)/i).length).toBeGreaterThanOrEqual(1);
    });
    fireEvent.keyDown(document, { key: 'Escape' });

    // 3. Toggle Spare Nodes Mode -> persists `CHECKPOINT_RESTART` & updates honest impact (`05` §6.2)
    fireEvent.click(getByText('Available, restart from checkpoint'));
    await waitFor(() => {
      expect(setModeCalls).toContain('CHECKPOINT_RESTART');
      expect(getByTestId('kpi-capacity-value').textContent).toContain('$18.80/hr');
    });

    // 4. Search `/` flies to HERO_BAD_BAY_SLOT & opens Slot Inspector with Isometric Schematic Cutaway + APP_IGNORED strike-through
    const searchInput = getByLabelText('Find slot or serial');
    fireEvent.input(searchInput, { target: { value: HERO_BAD_BAY_SLOT } });
    fireEvent.submit(searchInput.closest('form')!);
    await waitFor(() => {
      expect(getByTestId('slot-drawer')).toBeTruthy();
      expect(getByText(/Schematic ·/i)).toBeTruthy();
      expect(getByText('App-class error. No hardware action.')).toBeTruthy();
    });

    // 5. Keyboard `s` solves wave -> Solve Plan Drawer displays required Greedy baseline copy & certified badge (`T-UX-02`, `T-UX-12`)
    // Also verify B5 (focused button Enter is NOT hijacked while a slot is selected) and B6 (Greedy arrows keep 4 4 dashes per v2.2!)
    const solveBtn = getByTestId('btn-solve');
    solveBtn.focus();
    const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    solveBtn.dispatchEvent(enterEv);
    expect(enterEv.defaultPrevented).toBe(false);

    fireEvent.keyDown(window, { key: 's' });
    await waitFor(() => {
      expect(getByTestId('solve-plan-drawer')).toBeTruthy();
      expect(getByTestId('greedy-baseline-note').textContent).toContain(GREEDY_BASELINE_LABEL);
    });
    const greedyPaths = getByTestId('plan-arrows-svg').querySelectorAll('g[data-arrow-kind="GREEDY"] path');
    expect(greedyPaths.length).toBeGreaterThanOrEqual(1);
    for (const p of greedyPaths) {
      expect(p.getAttribute('stroke-dasharray')).toBe('4 4');
      expect(p.classList.contains('hs-arrow-diff')).toBe(false);
    }

    // 6. Keyboard `t` activates Hall Tilt read-only lens (`UI-D5`)
    fireEvent.keyDown(window, { key: 't' });
    await waitFor(() => {
      expect(getByTestId('rack-wall-viewport').getAttribute('data-tilted')).toBe('true');
    });
    fireEvent.keyDown(window, { key: 'Escape' }); // exits tilt cleanly
    await waitFor(() => {
      expect(getByTestId('rack-wall-viewport').getAttribute('data-tilted')).toBe('false');
    });

    // 7. Keyboard `c` opens Dual Certificate Drawer with Guilloche Seal -> Tamper Test fractures red -> Reset re-knits (`T-UX-14..16`)
    fireEvent.keyDown(window, { key: 'c' });
    await waitFor(() => {
      expect(getByTestId('certificate-drawer')).toBeTruthy();
      expect(getByTestId('guilloche-segments')).toBeTruthy();
    });
    await waitFor(() => {
      const fig = getByTestId('certificate-drawer').querySelector('[data-seal-status]');
      expect(fig?.getAttribute('data-seal-status')).toBe('VERIFIED');
    });

    fireEvent.click(getByTestId('btn-tamper-potential'));
    await waitFor(() => {
      const fig = getByTestId('certificate-drawer').querySelector('[data-seal-status]');
      expect(fig?.getAttribute('data-seal-status')).toBe('FRACTURED');
      expect(getByTestId('tamper-status').textContent).toContain('The certificate no longer holds');
      const fracturedSegs = getByTestId('guilloche-segments').querySelectorAll('[data-fractured="true"]');
      expect(fracturedSegs.length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.click(getByTestId('btn-tamper-reset'));
    await waitFor(() => {
      const fig = getByTestId('certificate-drawer').querySelector('[data-seal-status]');
      expect(fig?.getAttribute('data-seal-status')).toBe('VERIFIED');
      expect(queryByTestId('tamper-status')).toBeNull();
    });

    // 8. Random Cascade opens from `More` menu & shows active seed pill (`05` §6.4)
    fireEvent.click(getByTestId('btn-cmd-more'));
    await waitFor(() => expect(getByTestId('btn-open-cascade')).toBeTruthy());
    fireEvent.click(getByTestId('btn-open-cascade'));
    await waitFor(() => expect(getByTestId('btn-run-cascade')).toBeTruthy());
    fireEvent.click(getByTestId('btn-run-cascade'));
    await waitFor(() => {
      expect(getByTestId('active-cascade-seed').textContent).toContain('Seed 20261222');
    });
  });

  it('renders IssuePanel with compact Guilloche seal and AdminPage with required "Complementing Jira Assets" copy', async () => {
    buildFixtureData();
    const panel = render(<IssuePanel extension={{ issue: { key: 'ITO-42' } }} />);
    await waitFor(() => {
      expect(panel.getByText(/ITO-42/)).toBeTruthy();
      expect(panel.getByText(/Optimal ✓ Dual certificate verified, 0 violations/)).toBeTruthy();
    });
    panel.unmount();

    const admin = render(<AdminPage />);
    await waitFor(() => {
      expect(admin.getAllByText(/Complementing Jira Assets/i).length).toBeGreaterThanOrEqual(1);
    });
  });

  it('B2 & B4 regressions: delivers live FAULT_RECORDED / ASSIGNMENT_SCANNED / WAVE_CLOSED hints via fresh modelRef and solves exact multi-rack common scope', async () => {
    const { makeSlotDetail } = buildFixtureData();
    let pushHint: ((payload: unknown) => void) | null = null;
    const { getByTestId } = render(
      <GlobalPage
        history={null}
        cspViolations={[]}
        realtimeTransport={{
          subscribe: async (_ch, cb) => {
            pushHint = (p) => cb(p);
            return { unsubscribe: async () => undefined };
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(getByTestId('drawing-title-block').textContent).toContain('Hall H1');
      expect(pushHint).not.toBeNull();
    });

    const now = Date.now();
    pushHint!({
      v: 1,
      eventId: '01JFQ7M9X2RT00000000000001',
      type: 'FAULT_RECORDED',
      refs: { slotPaths: [HERO_BAD_BAY_SLOT] },
      at: now - 120,
    });
    pushHint!({
      v: 1,
      eventId: '01JFQ7M9X2RT00000000000002',
      type: 'ASSIGNMENT_SCANNED',
      refs: { slotPaths: [HERO_BAD_BAY_SLOT] },
      at: now - 80,
    });
    await waitFor(() => {
      expect(getByTestId('event-ticker').textContent).toContain('FAULT_RECORDED');
      expect(getByTestId('event-ticker').textContent).toContain('ASSIGNMENT_SCANNED');
    });

    pushHint!({
      v: 1,
      eventId: '01JFQ7M9X2RT00000000000003',
      type: 'WAVE_CLOSED',
      refs: { waveId: '01JFQ7M9X2W000000000000001' },
      at: now,
    });
    await waitFor(() => {
      expect(getByTestId('event-ticker').textContent).toContain('WAVE_CLOSED');
    });

    // B4: Multi-rack selection passes exact common topology scope `H1.C1` (never single `slot.rack_path`)
    const receivedScopes: Array<string | undefined> = [];
    const slotView = render(
      <SlotDrawer
        slotPath="H1.C1.R01.N01.G01"
        detail={makeSlotDetail('H1.C1.R01.N01.G01')}
        loading={false}
        error={null}
        multiSelectedPaths={['H1.C1.R01.N01.G01', 'H1.C1.R02.N03.G04']}
        canEdit={true}
        isAdmin={true}
        solving={false}
        onClose={() => undefined}
        onSolve={(scope) => receivedScopes.push(scope)}
        onRefreshSlot={() => undefined}
      />,
    );
    const scopedBtn = slotView.getByTestId('btn-solve-scoped');
    expect(scopedBtn.textContent).toContain('H1.C1');
    fireEvent.click(scopedBtn);
    expect(receivedScopes).toEqual(['H1.C1']);
  });

  it('B2 regression: reopening ExplainPopover and OverflowMenu at the same trigger preserves --hs-pop-top and --hs-pop-left CSS vars', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 700, configurable: true });
    const rect = { top: 500, bottom: 528, left: 850, right: 980, width: 130, height: 28, x: 850, y: 500, toJSON: () => ({}) };

    const popView = render(
      <ExplainPopover
        spec={{
          metricId: 'test',
          title: 'Test metric',
          displayValue: '42',
          formula: 'x = 42',
          inputs: [],
          intermediates: [],
          assumptions: [],
        }}
        triggerTestId="b2-explain-btn"
      />,
    );
    const btn = popView.getByTestId('b2-explain-btn');
    vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue(rect as DOMRect);

    // Open #1 -> Close -> Open #2 at identical trigger coords
    fireEvent.click(btn);
    const panel1 = popView.container.querySelector('.hs-explain-panel') as HTMLElement;
    const top1 = panel1.style.getPropertyValue('--hs-pop-top');
    const left1 = panel1.style.getPropertyValue('--hs-pop-left');
    expect(top1).toMatch(/^\d+px$/);
    expect(left1).toMatch(/^\d+px$/);

    fireEvent.click(btn); // close
    expect(popView.container.querySelector('.hs-explain-panel')).toBeNull();

    fireEvent.click(btn); // reopen at identical coords
    const panel2 = popView.container.querySelector('.hs-explain-panel') as HTMLElement;
    expect(panel2.style.getPropertyValue('--hs-pop-top')).toBe(top1);
    expect(panel2.style.getPropertyValue('--hs-pop-left')).toBe(left1);
    popView.unmount();

    const menuView = render(
      <OverflowMenu label="More" ariaLabel="More" triggerTestId="b2-menu-btn" panelTestId="b2-menu-panel">
        {() => <div>Menu item</div>}
      </OverflowMenu>,
    );
    const mBtn = menuView.getByTestId('b2-menu-btn');
    vi.spyOn(mBtn, 'getBoundingClientRect').mockReturnValue(rect as DOMRect);

    fireEvent.click(mBtn);
    const mPanel1 = menuView.getByTestId('b2-menu-panel');
    const mTop1 = mPanel1.style.getPropertyValue('--hs-pop-top');
    const mLeft1 = mPanel1.style.getPropertyValue('--hs-pop-left');
    expect(mTop1).toMatch(/^\d+px$/);
    expect(mLeft1).toMatch(/^\d+px$/);

    fireEvent.click(mBtn);
    fireEvent.click(mBtn);
    const mPanel2 = menuView.getByTestId('b2-menu-panel');
    expect(mPanel2.style.getPropertyValue('--hs-pop-top')).toBe(mTop1);
    expect(mPanel2.style.getPropertyValue('--hs-pop-left')).toBe(mLeft1);
  });
});
