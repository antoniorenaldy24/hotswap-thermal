// @vitest-environment jsdom
/**
 * Batch E4 Comprehensive Frontier UI & Multi-Surface Forge DOM Suite:
 *   - X1: Hall Cinema ledger replay, 75s Story Mode, Plain/Engineer toggle, 1-click Explore Demo Hall
 *   - X2: Thermal (H) Rack Wall lens + FrontierLab Thermal Twin & CDU Pump Failure simulator
 *   - X3: ConfluenceProofCard live in-browser dual-cert verification + ConfluencePostmortemAction + IssuePanel dossier publish
 *   - X4a/X4b: NocWidget (`dashboards:widget`), DispatchBoardPage (`jiraServiceManagement:queuePage`), AdminPage Automation pack + Assets CMDB import + 26h Detective freshness
 *   - X5/X6: SolvePlanDrawer & FrontierLab Pareto Frontier SVG + 30d Counterfactual Oracle (`Estimate · 95% CI`) + Pre-Positioning (`kind: PREPOSITION`)
 *   - X7: 10-Attack Interactive Tamper Theater (`10/10 = 100%`)
 *   - X8: Agent Air-Traffic Control (ATC) receipts + Two-Person Rule Approve/Reject in McpCaptainTab
 *   - X9: Multi-Industry Specialized Fleet Lenses ROI switcher
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { solveWavePlan } from '../../src/core/mcfSolver';
import { buildSolverInputFromSeedWorld, generateSeedWorld } from '../../src/core/seederModel';
import AdminPage from '../../static/rack-wall/src/surfaces/AdminPage';
import ConfluencePostmortemAction from '../../static/rack-wall/src/surfaces/ConfluencePostmortemAction';
import ConfluenceProofCard from '../../static/rack-wall/src/surfaces/ConfluenceProofCard';
import DispatchBoardPage from '../../static/rack-wall/src/surfaces/DispatchBoardPage';
import GlobalPage from '../../static/rack-wall/src/surfaces/GlobalPage';
import IssuePanel from '../../static/rack-wall/src/surfaces/IssuePanel';
import NocWidget from '../../static/rack-wall/src/surfaces/NocWidget';
import FrontierLabTab from '../../static/rack-wall/src/tabs/FrontierLabTab';
import McpCaptainTab from '../../static/rack-wall/src/tabs/McpCaptainTab';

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

describe('Batch E4 — Frontier UI (X1–X9) & Multi-Surface Forge Modules', () => {
  it('X1 & X2 on GlobalPage: 1-click Explore Demo Hall, Plain/Engineer toggle, Thermal (H) lens & Hall Cinema + 75s Story Mode', async () => {
    const calls: string[] = [];
    // 1. Unconfigured site -> 1-click Explore demo hall
    setMockBridge(async (fn) => {
      calls.push(fn);
      if (fn === 'getBootstrap') {
        return {
          ok: true,
          configured: false,
          opsProjectKey: null,
          spareCapMode: 'HARD_STALL',
          permissions: { BROWSE_PROJECTS: true, EDIT_ISSUES: true, ADMINISTER: true },
          capabilities: null,
          kpi: null,
          activeDemoBatch: null,
        };
      }
      if (fn === 'exploreDemoHallOneClick') {
        return { ok: true, opsProjectKey: 'ITO', jsmAvailable: true, serviceDeskId: '2', jobId: '01JSEED1CLICK0000000000001' };
      }
      return { ok: true };
    });

    const emptyView = render(<GlobalPage history={null} cspViolations={[]} />);
    await waitFor(() => expect(emptyView.getByTestId('btn-explore-demo-oneclick')).toBeTruthy());
    fireEvent.click(emptyView.getByTestId('btn-explore-demo-oneclick'));
    await waitFor(() => expect(calls).toContain('exploreDemoHallOneClick'));
    cleanup();

    // 2. Configured site -> Plain/Engineer toggle, Thermal (H) lens, and Hall Cinema + 75s Story Mode
    const world = generateSeedWorld({ seed: 20261222, profile: 'S' });
    const h1 = world.slots.filter((s) => s.hall === 'H1');
    const buf = new Uint8Array(h1.length * 4);
    calls.length = 0;

    setMockBridge(async (fn) => {
      calls.push(fn);
      if (fn === 'getBootstrap') {
        return {
          ok: true,
          configured: true,
          opsProjectKey: 'ITO',
          jsmAvailable: true,
          halls: ['H1'],
          spareCapMode: 'HARD_STALL',
          permissions: { BROWSE_PROJECTS: true, EDIT_ISSUES: true, ADMINISTER: true },
          capabilities: { jsmAvailable: true, llmAvailable: true, mcpActive: true },
          kpi: {
            capacityOfflineRateCentsHr: 120_000,
            capacityOfflineOneTimeCents: 0,
            capacityOfflineHeadline: '$1,200.00/hr',
            openFaultsByAxis: { CARD_HW: 4 },
            baysQuarantined: 1,
            lotsOnHold: 1,
            netboxPending: 2,
            spareCover: [],
          },
          activeDemoBatch: null,
        };
      }
      if (fn === 'getHallView') {
        return {
          ok: true,
          hall: 'H1',
          version: 7,
          slotCount: h1.length,
          cells: Buffer.from(buf).toString('base64'),
          skus: ['H100-SXM5-80G'],
          domains: ['', 'J-TRAIN-A'],
          legendCounts: { HEALTHY: h1.length, WARN: 0, FAULTED: 0, SWAP_IN_PROGRESS: 0, EMPTY: 0, BAY_QUARANTINED: 0, BAY_INSPECTION: 0, DRIFT: 0 },
          cages: [],
        };
      }
      if (fn === 'getThermalTwinState') {
        return {
          ok: true,
          advisoryOnly: true,
          hall: 'H1',
          dataSource: 'SEED_MODEL',
          totalSlots: h1.length,
          unknownCount: 0,
          healthyCount: h1.length - 1,
          driftWarnCount: 0,
          foulingAlarmCount: 1,
          cduLoopSummary: { totalPowerKw: 920, supplyTempC: 32, returnTempC: 39.2, deltaTC: 7.2, flowLpm: 1400 },
          anomalies: [],
          lensIntensityBySlot: { [h1[0]!.slotPath]: 0.85 },
        };
      }
      if (fn === 'getHallTimeline') {
        return {
          ok: true,
          v: 1,
          hall: 'H1',
          baseTsMs: 1_767_000_000_000,
          totalSlots: h1.length,
          slotIndex: h1.map((s) => s.slotPath),
          initialStates: new Array<number>(h1.length).fill(0),
          columns: {
            dtMs: [0, 1000],
            slotIdx: [0, 1],
            stateCode: [2, 3],
            kind: ['FAULT', 'SWAP_PULL'],
            cageId: ['SPC-A', 'SPC-A'],
            seq: [11, 12],
            intentId: [null, '01JINT01'],
            waveId: [null, '01JWAVE01'],
            serial: ['SN-1', 'SN-2'],
            sourceCageId: [null, 'SPC-A'],
          },
          eventCount: 2,
          nextCursor: null,
          hasMore: false,
          cageHeads: [{ cageId: 'SPC-A', seq: 12, headHash: 'a'.repeat(64), signedRootB64: 'SIG_OK', sigKeyId: 'cus-01' }],
        };
      }
      return { ok: true, events: [] };
    });

    const view = render(<GlobalPage history={null} cspViolations={[]} />);
    await waitFor(() => {
      expect(view.getByRole('grid')).toBeTruthy();
      expect(view.getByTestId('btn-lang-toggle').textContent).toBe('Plain');
    });
    expect(view.container.textContent).toContain('offline revenue impact');

    fireEvent.click(view.getByTestId('btn-lang-toggle'));
    expect(view.getByTestId('btn-lang-toggle').textContent).toBe('Engineer');
    expect(view.container.textContent).toContain('capacity offline until healthy');

    // Keyboard `h` activates X2 Thermal Lens
    fireEvent.keyDown(window, { key: 'h' });
    await waitFor(() => expect(calls).toContain('getThermalTwinState'));

    // Open X1 Hall Cinema & 75s Story Mode
    fireEvent.click(view.getByTestId('btn-cinema-toggle'));
    await waitFor(() => expect(view.getByTestId('cinema-frame-proof').textContent).toContain('Proven · SPC-A#12'));
    fireEvent.click(view.getByTestId('btn-story-mode'));
    expect(view.getByTestId('story-mode-strip').textContent).toContain('Chapter 1/5');
    fireEvent.click(view.getByTestId('btn-story-next'));
    expect(view.getByTestId('story-mode-strip').textContent).toContain('Chapter 2/5');
  });

  it('X2, X5, X6, X7, X3, X9 on FrontierLabTab: exercises all 5 frontier engineering panels end-to-end', async () => {
    setMockBridge(async (fn) => {
      if (fn === 'getThermalTwinState') {
        return {
          ok: true,
          advisoryOnly: true,
          hall: 'H1',
          dataSource: 'LIVE_ROLLUP',
          totalSlots: 2048,
          unknownCount: 2040,
          healthyCount: 7,
          driftWarnCount: 0,
          foulingAlarmCount: 1,
          cduLoopSummary: { totalPowerKw: 950.4, supplyTempC: 32, returnTempC: 39.8, deltaTC: 7.8, flowLpm: 1500 },
          anomalies: [
            {
              slotPath: 'H1.C4.R25.N01.G00',
              coolingClass: 'LIQUID_CDU',
              status: 'FOULING_ALARM',
              advisoryOnly: true,
              identifiable: true,
              reason: 'Cold-plate R_th +42%',
              sampleCount: 20,
              nominalRthKW: 0.032,
              estimatedRthKW: 0.0454,
              driftPct: 41.9,
              zScore: 8.2,
              latestTempC: 81.2,
              latestPowerW: 1100,
              predictedTdpTempC: 86.5,
              headroomAtTdpC: -3.5,
              anomalyIntensity: 0.92,
              hazardMultiplier: 2.05,
            },
          ],
          lensIntensityBySlot: { 'H1.C4.R25.N01.G00': 0.92 },
        };
      }
      if (fn === 'simulateCduFailure') {
        return {
          ok: true,
          advisoryOnly: true,
          elapsedMs: 4.2,
          simulation: {
            scenarioLabel: 'CDU failure (C4)',
            targetRows: ['C4'],
            residualFlowFraction: 0.15,
            horizonSec: 600,
            totalSlotsEvaluated: 2048,
            affectedSlotsCount: 512,
            throttlingSlotsCount: 410,
            earliestThrottleSec: 18.4,
            capacityAtRiskRateCentsHr: 19_200_000,
            capacityAtRiskHeadline: '$192,000.00/hr across 2 synchronous training domains',
            throttlingSlotPaths: ['H1.C4.R25.N01.G00'],
          },
        };
      }
      if (fn === 'computeParetoFrontier') {
        return {
          ok: true,
          mode: 'HARD_STALL',
          faultCount: 9,
          solvesExecuted: 3,
          allCertificatesVerified: true,
          points: [
            { index: 0, label: 'Min Cash', alpha: 1, beta: 0, cash60: 600_000, scar60: 3_000_000, cashCents: 10_000, scarCents: 50_000, certSha256: 'a'.repeat(64), verified: true, maxViolation: 0, residualArcsChecked: 812 },
            { index: 1, label: 'Balanced', alpha: 1, beta: 1, cash60: 660_000, scar60: 1_200_000, cashCents: 11_000, scarCents: 20_000, certSha256: 'b'.repeat(64), verified: true, maxViolation: 0, residualArcsChecked: 812 },
          ],
          segments: [
            { fromPointIndex: 0, toPointIndex: 1, alpha: 1, beta: 1, exactNormal: true, certSha256: 'b'.repeat(64), verified: true, maxViolation: 0, residualArcsChecked: 812 },
          ],
        };
      }
      if (fn === 'runCounterfactualOracle') {
        return {
          ok: true,
          isEstimate: true,
          disclaimer: 'Monte Carlo estimate (95% CI).',
          seedHex: '0000002a',
          horizonDays: 30,
          trials: 500,
          optimalImmediateCashCents: 11_000,
          greedyImmediateCashCents: 10_000,
          immediateCashDeltaCents: 1_000,
          optimalFuture: { meanCents: 120_000, p10Cents: 0, p50Cents: 100_000, p90Cents: 280_000, ci95LoCents: 100_000, ci95HiCents: 140_000 },
          greedyFuture: { meanCents: 4_240_000, p10Cents: 1_000_000, p50Cents: 4_000_000, p90Cents: 8_500_000, ci95LoCents: 3_600_000, ci95HiCents: 4_880_000 },
          netExpectedSavingsCents: 4_120_000,
          netSavingsCi95LoCents: 3_500_000,
          netSavingsCi95HiCents: 4_750_000,
          stockoutProbGreedy: 0.584,
          stockoutProbOptimal: 0.092,
          probOptimalBeatsGreedy: 0.94,
          plainHeadline: 'Avoids $41,200.00 expected 30d downtime (95% CI).',
        };
      }
      if (fn === 'planPrePositioningWave') {
        return {
          ok: true,
          forecastDisclaimer: 'Advisory forecast input; PREPOSITION dual certificate proves global optimality.',
          thermalHazardBoostedCages: ['SPC-C'],
          verification: { verified: true, kind: 'PREPOSITION', maxViolation: 0, residualArcsChecked: 320, certSha256: 'c'.repeat(64) },
          plan: {
            transfers: [{ fromCageId: 'SPC-A', toCageId: 'SPC-C', sku: 'H200-SXM5-141G', count: 3, serials: ['S1', 'S2', 'S3'], transferCostCents: 75_000 }],
            statusQuoObj60: 25_200_000,
            optimalObj60: 4_500_000,
            totalTransferCostCents: 75_000,
            netExpectedSavingsCents: 345_000,
            summaryHeadline: 'Move 3 spares across cages to save $3,450.00 expected shortage risk.',
          },
        };
      }
      if (fn === 'runTamperMutationMatrix') {
        return {
          ok: true,
          totalAttacks: 10,
          detectedCount: 10,
          detectionRatePct: 100,
          matrixDigestSha256: 'd'.repeat(64),
          rows: Array.from({ length: 10 }, (_, i) => ({
            id: i + 1,
            code: `ATK-${String(i + 1).padStart(2, '0')}`,
            name: `Attack ${i + 1}`,
            detector: 'Real Verifier',
            detected: true,
            detail: 'Caught',
          })),
        };
      }
      if (fn === 'probeConfluenceSpaces') {
        return { ok: true, available: true, spaces: [{ id: 'sp-1', key: 'OPS', name: 'Operations' }] };
      }
      if (fn === 'resolveProofCard') {
        return {
          ok: true,
          card: {
            kind: 'SERIAL_MERKLE_DISCLOSURE',
            fetchedAtMs: Date.now(),
            liveVerified: true,
            supersededByWaveId: null,
            supersededWarning: null,
            serialCard: {
              serial: 'DEMO-H200-90008',
              cageId: 'SPC-A',
              disclosureMode: 'SELECTIVE_MERKLE_INCLUSION',
              anchorKind: 'EPOCH_SEAL',
              anchorSignatureStatus: 'VALID',
              merkleRoot: 'e'.repeat(64),
              disclosedLegCount: 4,
              omittedOtherSerialLegs: 180,
              totalCageLegsInRange: 184,
              allProofsVerified: true,
              lemonEscalationHash: null,
              keyHistory: [{ keyId: 'cus-01', status: 'RETIRED', createdAt: 1, retiredAt: 2, publicKeySpkiB64Url: 'PUB1' }],
            },
          },
        };
      }
      if (fn === 'publishEvidenceDossier') {
        return {
          ok: true,
          mode: 'PUBLISHED_CONFLUENCE',
          pageId: 'pg-555',
          webUiUrl: '/wiki/pages/555',
          title: 'HOTSWAP OEM RMA Evidence Dossier',
          narrationSource: 'TEMPLATE_FALLBACK',
          proofDigestSha256: 'e'.repeat(64),
          storageXhtml: '<ac:structured-macro ac:name="hotswap-proof-card" />',
          markdown: '# OEM RMA Evidence Dossier',
        };
      }
      if (fn === 'getIndustryLenses') {
        return {
          ok: true,
          lenses: [
            { id: 'AI_GPU_CLUSTER', name: 'AI Datacenter GPU Fleet', tagline: 'H200 clusters', unitNoun: 'GPU', unitNounPlural: 'GPUs', depotNoun: 'Cage', bayNoun: 'Bay', skuExamples: ['H200'], typicalUnitCostUsd: 35000, downtimeRateUsdPerHr: 4800, expediteFreightUsd: 1850, leadTimeDays: 14, complianceStandard: 'SOC 2', custodyImperative: 'Ledger', badBayEquivalent: 'Bad socket' },
            { id: 'MEDICAL_MRI_CRYO', name: 'Medical MRI / CT Cryo-Head Fleet', tagline: '3T MRI', unitNoun: 'Cryo Module', unitNounPlural: 'Cryo Modules', depotNoun: 'Sterile Depot', bayNoun: 'Gantry Bay', skuExamples: ['MRI-CRYO'], typicalUnitCostUsd: 120000, downtimeRateUsdPerHr: 3200, expediteFreightUsd: 4500, leadTimeDays: 21, complianceStandard: 'FDA 21 CFR Part 11', custodyImperative: 'Traceability', badBayEquivalent: 'Gantry rail' },
          ],
          projection: {
            lens: { id: 'MEDICAL_MRI_CRYO', name: 'Medical MRI / CT Cryo-Head Fleet', tagline: '3T MRI', unitNoun: 'Cryo Module', unitNounPlural: 'Cryo Modules', depotNoun: 'Sterile Depot', bayNoun: 'Gantry Bay', skuExamples: ['MRI-CRYO'], typicalUnitCostUsd: 120000, downtimeRateUsdPerHr: 3200, expediteFreightUsd: 4500, leadTimeDays: 21, complianceStandard: 'FDA 21 CFR Part 11', custodyImperative: 'Traceability', badBayEquivalent: 'Gantry rail' },
            fleetUnits: 2048,
            monthlyFaultRatePct: 1.8,
            projectedMonthlyFaults: 36.9,
            baselineAnnualDowntimeUsd: 8_500_000,
            optimizedAnnualSavingsUsd: 1_445_000,
            avoidedBadBayDestructionUsd: 1_590_000,
            totalAnnualValueUsd: 3_035_000,
            assumptionsNote: 'Deterministic estimate.',
          },
        };
      }
      return { ok: true };
    });

    const view = render(<FrontierLabTab hall="H1" opsProjectKey="ITO" canEdit isAdmin />);

    // 1. X2 Thermal Twin + CDU failure what-if
    await waitFor(() => expect(view.getByTestId('frontier-thermal-panel').textContent).toContain('2040 unknown'));
    fireEvent.click(view.getByTestId('btn-run-cdu-whatif'));
    await waitFor(() => {
      const txt = view.getByTestId('cdu-whatif-result').textContent ?? '';
      expect(txt).toContain('$192,000.00/hr at risk');
      expect(txt).toContain('410 GPUs throttle');
      expect(txt).not.toContain('NaN');
      expect(txt).toContain('4.2 ms');
    });

    // 2. X5 Pareto + Counterfactual Oracle + X6 Pre-Positioning
    fireEvent.click(view.getByTestId('frontier-tab-pareto_prepos'));
    fireEvent.click(view.getByTestId('btn-run-pareto-prepos'));
    await waitFor(() => {
      expect(view.getByTestId('frontier-pareto-chart')).toBeTruthy();
      const oracleTxt = view.getByTestId('frontier-oracle-result').textContent ?? '';
      expect(oracleTxt).toContain('Estimate · 95% CI');
      expect(oracleTxt).toContain('58.4% → 9.2%');
      expect(oracleTxt).not.toContain('NaN');
      const preposTxt = view.getByTestId('frontier-prepos-result').textContent ?? '';
      expect(preposTxt).toContain('kind: PREPOSITION');
      expect(preposTxt).toContain('3 spares to rebalance');
    });

    // 3. X7 10-Attack Tamper Theater
    fireEvent.click(view.getByTestId('frontier-tab-tamper'));
    fireEvent.click(view.getByTestId('btn-run-tamper-matrix'));
    await waitFor(() => expect(view.getByTestId('tamper-matrix-result').textContent).toContain('10/10 (100%) caught'));

    // 4. X3 Confluence Evidence Room
    fireEvent.click(view.getByTestId('frontier-tab-evidence'));
    await waitFor(() => expect(view.getByTestId('btn-inspect-proof-card')).toBeTruthy());
    fireEvent.click(view.getByTestId('btn-inspect-proof-card'));
    await waitFor(() => expect(view.getByTestId('evidence-proof-card-preview').textContent).toContain('Selective Disclosure'));
    fireEvent.click(view.getByTestId('btn-publish-dossier'));
    await waitFor(() => expect(view.getByTestId('evidence-published-result').textContent).toContain('pg-555'));

    // 5. X9 Specialized Industry Lenses
    fireEvent.click(view.getByTestId('frontier-tab-lenses'));
    await waitFor(() => expect(view.getByTestId('lens-btn-MEDICAL_MRI_CRYO')).toBeTruthy());
    fireEvent.click(view.getByTestId('lens-btn-MEDICAL_MRI_CRYO'));
    await waitFor(() => expect(view.getByTestId('lens-projection-card').textContent).toContain('FDA 21 CFR Part 11'));
  });

  it('X8 ATC in McpCaptainTab + X3 ConfluenceProofCard / PostmortemAction + X4a NocWidget / DispatchBoardPage + IssuePanel & AdminPage E4 actions', async () => {
    const world = generateSeedWorld({ seed: 20261222, profile: 'S' });
    const solved = solveWavePlan(buildSolverInputFromSeedWorld(world, 'HARD_STALL'));
    const calls: string[] = [];

    setMockBridge(async (fn) => {
      calls.push(fn);
      if (fn === 'getAgentAtcFeed') {
        return {
          ok: true,
          receipts: [
            {
              receipt_id: '01JREC00000000000000000001',
              request_id: '01JREQ00000000000000000001',
              tool: 'request-dispatch',
              source: 'MCP',
              actor_aaid: 'agent-user-1',
              verdict: 'HOLD_CREATED',
              input_digest: 'a'.repeat(64),
              output_digest: 'b'.repeat(64),
              error_code: null,
              denied_cages_json: null,
              sig_key_id: 'cus-01',
              sig_b64: 'ED25519SIG',
              created_at: Date.now(),
            },
          ],
        };
      }
      if (fn === 'listDispatchApprovals') {
        return {
          ok: true,
          approvals: [
            {
              approval_id: '01JAPPR0000000000000000001',
              wave_id: '01JWAVE0000000000000000001',
              slot_path: null,
              plan_digest: 'f'.repeat(64),
              requested_by: 'agent-user-1',
              request_source: 'MCP',
              status: 'PENDING',
              approved_by: null,
              decision_reason: null,
              jira_issue_key: null,
              expires_at: Date.now() + 600_000,
              created_at: Date.now(),
              decided_at: 0,
            },
          ],
        };
      }
      if (fn === 'approveDispatchHold') {
        return { ok: true, jiraIssueKey: 'ITO-888', status: 'ACTIVE' };
      }
      if (fn === 'resolveProofCard') {
        return {
          ok: true,
          card: {
            kind: 'WAVE_CERTIFICATE',
            fetchedAtMs: Date.now(),
            liveVerified: true,
            supersededByWaveId: '01JNEWERWAVE00000000000002',
            supersededWarning: 'Superseded by newer wave 01JNEWERWAVE00000000000002 covering overlapping slots.',
            waveCard: {
              waveId: '01JWAVE0000000000000000001',
              status: 'VERIFIED',
              jiraIssueKey: 'ITO-888',
              certSha256: solved.verification.certSha256,
              planDigest: solved.planDigest,
              maxViolation: 0,
              residualArcsChecked: solved.verification.residualArcsChecked,
              optimalSavingsDisplay: '$3,771.76',
              certificate: solved.certificate,
            },
          },
        };
      }
      if (fn === 'probeConfluenceSpaces') {
        return { ok: true, available: true, spaces: [{ id: 'sp-ops', key: 'OPS', name: 'Ops' }] };
      }
      if (fn === 'publishEvidenceDossier') {
        return {
          ok: true,
          mode: 'PUBLISHED_CONFLUENCE',
          pageId: 'pg-901',
          webUiUrl: '/wiki/pages/901',
          title: 'HOTSWAP Postmortem',
          narrationSource: 'TEMPLATE_FALLBACK',
          proofDigestSha256: solved.verification.certSha256,
          storageXhtml: '<ac:structured-macro ac:name="hotswap-proof-card" />',
          markdown: '# Postmortem',
        };
      }
      if (fn === 'getBootstrap') {
        return {
          ok: true,
          configured: true,
          opsProjectKey: 'ITO',
          spareCapMode: 'HARD_STALL',
          capabilities: {},
          kpi: { capacityOfflineRateCentsHr: 480_000, capacityOfflineOneTimeCents: 0, capacityOfflineHeadline: '$4,800/hr', openFaultsByAxis: { CARD_HW: 3 }, baysQuarantined: 1, lotsOnHold: 0, netboxPending: 1, spareCover: [] },
          activeDemoBatch: null,
        };
      }
      if (fn === 'listWaves') {
        return {
          ok: true,
          waves: [{ wave_id: '01JWAVE0000000000000000001', status: 'ACTIVE', scope_path: 'H1', spare_cap_mode: 'HARD_STALL', fault_count: 2, expedite_count: 0, blocked_bay_count: 0, optimal_obj60: 100, greedy_obj60: 200, optimal_cash60: 100, greedy_cash60: 200, jira_issue_key: 'ITO-888', cert_verified: 1, max_violation: 0, verified_count: 1, total_count: 2, created_by: 'u1', created_at: 1, updated_at: 1, expires_at: 2 }],
        };
      }
      if (fn === 'getIssuePanelData') {
        return {
          ok: true,
          kind: 'WAVE',
          wave: { wave_id: '01JWAVE0000000000000000001', status: 'VERIFIED', cert_verified: 1, cert_sha256: solved.verification.certSha256 },
          assignments: [],
          custodyLegs: [],
        };
      }
      if (fn === 'admin.getSetup') {
        return {
          ok: true,
          config: { opsProjectKey: 'ITO', jsmAvailable: true },
          cages: [],
          webtriggerUrls: { telemetryIngest: null, netboxAck: null },
          validatorHeartbeat: null,
          openIntegrityFindings: [],
        };
      }
      if (fn === 'getDetectiveHealth') {
        return { ok: true, lastSuccessAt: Date.now() - 60_000, ageMs: 60_000, stale: false, alarmMessage: null };
      }
      if (fn === 'getAutomationRulePack') {
        return {
          ok: true,
          rules: [
            { id: 'r1', name: 'XID Auto-Triage', trigger: 'Issue Created', summary: 'Triage', actionsUsed: ['plan-wave'], guardNote: 'Read/plan only', jsonTemplate: {} },
          ],
        };
      }
      if (fn === 'importTopologyFromAssets') {
        return { ok: true, assetsAvailable: true, workspaceId: 'ws-1', objectsScanned: 12, slotsImported: 12, cagesEnsured: 2, skippedInvalid: 0, note: 'Imported 12 topology slots.' };
      }
      return { ok: true };
    });

    // 1. McpCaptainTab X8 ATC & Two-Person Rule Approve
    const mcp = render(<McpCaptainTab hall="H1" opsProjectKey="ITO" canEdit />);
    await waitFor(() => expect(mcp.getByTestId('btn-approve-hold-01JAPPR0000000000000000001')).toBeTruthy());
    expect(mcp.getByTestId('agent-atc-feed-panel').textContent).toContain('Ed25519 ✓');
    fireEvent.click(mcp.getByTestId('btn-approve-hold-01JAPPR0000000000000000001'));
    await waitFor(() => expect(mcp.getByTestId('atc-decision-notice').textContent).toContain('ITO-888'));
    cleanup();

    // 2. X3 ConfluenceProofCard live in-browser verification + superseded warning
    const card = render(<ConfluenceProofCard extension={{ config: { waveId: '01JWAVE0000000000000000001' } }} />);
    await waitFor(() => expect(card.getByTestId('proof-card-superseded')).toBeTruthy());
    fireEvent.click(card.getByTestId('btn-proof-card-verify-browser'));
    await waitFor(() =>
      expect(card.getByTestId('proof-card-browser-result').textContent).toContain('Browser re-verified ✓ · 0 violations'),
    );
    cleanup();

    // 3. X3 ConfluencePostmortemAction
    const act = render(<ConfluencePostmortemAction />);
    await waitFor(() => expect((act.getByTestId('btn-act-publish') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(act.getByTestId('btn-act-publish'));
    await waitFor(() => expect(act.getByTestId('postmortem-act-result').textContent).toContain('pg-901'));
    cleanup();

    // 4. X4a NocWidget (`dashboards:widget`)
    const widget = render(<NocWidget />);
    await waitFor(() => expect(widget.getByTestId('noc-widget-impact').textContent).toContain('$4,800.00/hr'));
    expect(widget.container.textContent).toContain('request-dispatch');
    cleanup();

    // 5. X4a DispatchBoardPage (`jiraServiceManagement:queuePage`)
    const board = render(<DispatchBoardPage />);
    await waitFor(() => expect(board.getByTestId('board-approve-01JAPPR0000000000000000001')).toBeTruthy());
    fireEvent.click(board.getByTestId('board-approve-01JAPPR0000000000000000001'));
    await waitFor(() => expect(board.getByTestId('dispatch-board-notice').textContent).toContain('ITO-888'));
    cleanup();

    // 6. IssuePanel X3 publish evidence dossier
    const panel = render(<IssuePanel extension={{ issue: { key: 'ITO-888' } }} />);
    await waitFor(() => expect(panel.getByTestId('btn-issue-publish-dossier')).toBeTruthy());
    fireEvent.click(panel.getByTestId('btn-issue-publish-dossier'));
    await waitFor(() => expect(panel.getByTestId('issue-dossier-notice').textContent).toContain('pg-901'));
    cleanup();

    // 7. AdminPage X4a/X4b/ARM-9 additions
    const admin = render(<AdminPage />);
    await waitFor(() => expect(admin.getByTestId('btn-load-automation-pack')).toBeTruthy());
    fireEvent.click(admin.getByTestId('btn-load-automation-pack'));
    await waitFor(() => expect(admin.getByTestId('automation-rule-pack-list').textContent).toContain('XID Auto-Triage'));
    fireEvent.click(admin.getByTestId('btn-import-assets-topology'));
    await waitFor(() => expect(admin.getByTestId('assets-import-result').textContent).toContain('Imported 12'));
    fireEvent.click(admin.getByTestId('btn-check-detective-health'));
    await waitFor(() => expect(admin.getByTestId('detective-health-chip').textContent).toContain('Detective fresh'));
    expect(calls).toContain('importTopologyFromAssets');
  });
});
