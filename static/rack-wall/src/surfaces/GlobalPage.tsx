/**
 * HOTSWAP-THERMAL Global Page (`jira:globalPage` — `rack-wall-page`, `05` v2.2 §6.0–§6.4 & §6.11).
 *
 * Carbon Sheet v2.2 Stage-First Shell (`UI-D1`, `UI-D2`, `UI-D3`, `UI-D4`, `UI-D6`, `UI-V2-03/04/06/12`):
 * - Masthead (48 px, 1 row): Hall title once, 5 tabs with transform-animated indicator (collapses < 900px),
 *   search with `/` cap & fault quick-jump dropdown, single `● Live` status popover (Rev, Plan sha8, SQL/RT/LLM/JSM/MCP).
 * - KPI Ribbon (56 px Rack wall >= 1100px / 48 px narrow & other sheets, 1 row): 40 px hero capacity offline,
 *   Spare-nodes toggle with pending state, and all 6 SSOT KPIs where each metric IS its INV-15 popover trigger.
 * - Command Bar (44 px, 1 row, Rack wall only, never wraps): Plan swaps (sole filled button), Greedy|Certified|Both
 *   (shown once plan exists), Filter(n) popover, Fit, Tilt view, Certificate, More (Random cascade + Shortcuts).
 * - Unoccluded Rack Wall stage (>= 70% height at 735×777, >= 75% at 1180×780) + transform-only FLIP Push Drawer.
 * - Bottom Event Ticker (24 px): live status, recent events, `? Shortcuts`.
 * - ZERO JSX `style={{}}` props, ZERO native `<select>` elements, ZERO cyan in chrome, ZERO idle rAF!
 */
import '../../../shared/zodJitless';
import type { ComponentType } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { SpareCapMode } from '../../../../src/contracts/enums';
import type { ExplainSpec } from '../../../../src/core/explain';
import { formatCents, formatCentsPerHr } from '../../../../src/core/explain';
import { LOT_ALPHA_0, LOT_BETA_0, LOT_N_MIN, LOT_THETA } from '../../../../src/core/hazardEngine';
import type {
  BootstrapResponse,
  HallViewResponse,
  RunCascadeResponse,
  SlotDetailResponse,
  SolvePlanResponse,
  TabShellProps,
  ThermalTwinResponse,
} from '../../../shared/apiTypes';
import {
  createClientRequestId,
  formatSlotHash,
  invokeResolver,
  navigateToForgeModule,
  parseSlotFromHash,
  setWindowTitleSafe,
  type BridgeHistoryLike,
  type CspViolationRecord,
} from '../../../shared/bridge';
import { setCssVars } from '../../../shared/domStyle';
import { computePopoverPosition, ExplainPopover } from '../../../shared/ExplainPopover';
import { countActiveFilters, FilterPopover } from '../../../shared/FilterPopover';
import { StateGlyphSvg } from '../../../shared/glyphs';
import { OverflowMenu } from '../../../shared/OverflowMenu';
import {
  FleetRealtimeClient,
  type CoalescedHintBatch,
  type MeasuredHint,
  type RealtimeMode,
  type RealtimeTransportPort,
} from '../../../shared/realtimeClient';
import { CertificateDrawer } from '../command/CertificateDrawer';
import { RackWall, type ArrowMode } from '../command/RackWall';
import {
  DEFAULT_FILTERS,
  decodeHallViewCells,
  type RackWallFilters,
} from '../command/rackWallModel';
import type { ActiveCellPulse } from '../command/rackWallRenderer';
import { ShortcutDialog } from '../command/ShortcutDialog';
import { SlotDrawer } from '../command/SlotDrawer';
import { SolvePlanDrawer } from '../command/SolvePlanDrawer';

type SheetTabId = 'COMMAND' | 'WAVES' | 'RMA' | 'LOGDRIFT' | 'MCP' | 'FRONTIER';
type DrawerMode = 'NONE' | 'SLOT' | 'PLAN' | 'CERT';
type LanguageMode = 'PLAIN' | 'ENGINEER';

const TABS: ReadonlyArray<{ id: SheetTabId; label: string; sheet: string }> = [
  { id: 'COMMAND', label: 'Rack wall', sheet: '1/6' },
  { id: 'WAVES', label: 'Swap waves', sheet: '2/6' },
  { id: 'RMA', label: 'Lots & RMA', sheet: '3/6' },
  { id: 'LOGDRIFT', label: 'Logs & drift', sheet: '4/6' },
  { id: 'MCP', label: 'Captain & MCP', sheet: '5/6' },
  { id: 'FRONTIER', label: 'Frontier lab', sheet: '6/6' },
];

const START_STRIP_KEY = 'hotswap.ui.startStripDismissed.v2';

function readStartStripDismissed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(START_STRIP_KEY) === '1';
  } catch {
    return false;
  }
}

function writeStartStripDismissed(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(START_STRIP_KEY, '1');
  } catch {
    // ignore private storage restrictions
  }
}

export interface GlobalPageProps {
  history: BridgeHistoryLike | null;
  cspViolations: readonly CspViolationRecord[];
  realtimeTransport?: RealtimeTransportPort;
}

export default function GlobalPage({ history, cspViolations, realtimeTransport }: GlobalPageProps) {
  const [activeTab, setActiveTab] = useState<SheetTabId>('COMMAND');
  const [lazyTabComp, setLazyTabComp] = useState<ComponentType<TabShellProps> | null>(null);
  const [langMode, setLangMode] = useState<LanguageMode>('PLAIN');
  const [thermalLensActive, setThermalLensActive] = useState(false);
  const [thermalIntensityBySlot, setThermalIntensityBySlot] = useState<Record<string, number> | null>(null);
  const [cinemaOpen, setCinemaOpen] = useState(false);
  const [cinemaComp, setCinemaComp] = useState<
    ComponentType<{
      hall: string;
      onFrameStatesChange: (states: Uint8Array | null) => void;
      onStoryAction: (kind: 'WALL_BLAST' | 'THERMAL' | 'SOLVE' | 'ATC' | 'TAMPER') => void;
      onClose: () => void;
    }> | null
  >(null);
  const [cinemaStates, setCinemaStates] = useState<Uint8Array | null>(null);
  const [exploringDemo, setExploringDemo] = useState(false);

  const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
  const [hallView, setHallView] = useState<HallViewResponse | null>(null);
  const [activeHall, setActiveHall] = useState('H1');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sparePending, setSparePending] = useState(false);

  // Command Tab interactive state
  const [filters, setFilters] = useState<RackWallFilters>(DEFAULT_FILTERS);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [multiSelected, setMultiSelected] = useState<Set<number>>(() => new Set());
  const [drawerMode, setDrawerMode] = useState<DrawerMode>('NONE');
  const [slotDetail, setSlotDetail] = useState<SlotDetailResponse | null>(null);
  const [slotLoading, setSlotLoading] = useState(false);
  const [slotError, setSlotError] = useState<string | null>(null);
  const [stageWidthPx, setStageWidthPx] = useState(1080);

  // Plan, Arrows, Tilt, Fit & Random Cascade
  const [plan, setPlan] = useState<SolvePlanResponse | null>(null);
  const [solving, setSolving] = useState(false);
  const [arrowMode, setArrowMode] = useState<ArrowMode>('OPTIMAL');
  const [tilted, setTilted] = useState(false);
  const [fitSeq, setFitSeq] = useState(0);
  const [cascadeSeed, setCascadeSeed] = useState('20261222');
  const [cascadeCount, setCascadeCount] = useState('12');
  const [activeCascadeSeed, setActiveCascadeSeed] = useState<number | null>(null);
  const [runningCascade, setRunningCascade] = useState(false);
  const [cascadeDialogOpen, setCascadeDialogOpen] = useState(false);

  // Search `/`, Quick-Jump, Shortcuts `?`, First-run strip, Realtime Ticker & Causality Leader
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [flyToTarget, setFlyToTarget] = useState<{ index: number; seq: number } | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [startStripHidden, setStartStripHidden] = useState<boolean>(() => readStartStripDismissed());
  const [setupNavHint, setSetupNavHint] = useState<string | null>(null);

  const [rtMode, setRtMode] = useState<RealtimeMode>('CONNECTING');
  const [ticker, setTicker] = useState<MeasuredHint[]>([]);
  const [pulses, setPulses] = useState<ActiveCellPulse[]>([]);
  const [verifiedIndices, setVerifiedIndices] = useState<Set<number>>(() => new Set());
  const [bayToast, setBayToast] = useState<{ slotPath: string; message: string } | null>(null);
  const [causalityLine, setCausalityLine] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [logBeamLine, setLogBeamLine] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [logCommitNotice, setLogCommitNotice] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchDropRef = useRef<HTMLDivElement>(null);
  const cascadeDlgRef = useRef<HTMLDialogElement>(null);
  const kpiCapRef = useRef<HTMLDivElement>(null);
  const tabsNavRef = useRef<HTMLElement>(null);
  const tabIndRef = useRef<HTMLSpanElement>(null);
  const cellScreenCoordRef = useRef<((idx: number) => { x: number; y: number } | null) | null>(null);
  const flySeqRef = useRef(1);
  const slotReqSeqRef = useRef(0);
  const spareModeSeqRef = useRef(0);
  const lastHistorySlotRef = useRef<string | null>(null);

  const model = useMemo(() => (hallView ? decodeHallViewCells(hallView) : null), [hallView]);
  const modelRef = useRef(model);
  modelRef.current = model;

  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const tiltAllowed = !reducedMotion && stageWidthPx >= 640;

  const triggerFlyTo = useCallback((idx: number) => {
    flySeqRef.current += 1;
    setFlyToTarget({ index: idx, seq: flySeqRef.current });
  }, []);

  const triggerFit = useCallback(() => {
    setFitSeq((s) => s + 1);
  }, []);

  // Lazy-load X1 Hall Cinema bar only when activated (`UI-D8` zero initial bloat)
  useEffect(() => {
    if (!cinemaOpen || cinemaComp) return;
    let cancelled = false;
    void import('../command/HallCinemaBar').then((m) => {
      if (!cancelled) setCinemaComp(() => m.default);
    });
    return () => {
      cancelled = true;
    };
  }, [cinemaOpen, cinemaComp]);

  const toggleThermalLens = useCallback(async () => {
    const next = !thermalLensActive;
    setThermalLensActive(next);
    if (next) {
      try {
        const res = await invokeResolver<ThermalTwinResponse>('getThermalTwinState', { hall: activeHall });
        setThermalIntensityBySlot(res.lensIntensityBySlot ?? {});
      } catch {
        setThermalIntensityBySlot({});
      }
    }
  }, [thermalLensActive, activeHall]);

  const onExploreDemoHall = async () => {
    setExploringDemo(true);
    setLoadError(null);
    try {
      const res = await invokeResolver<{ ok: boolean; opsProjectKey: string; jobId: string }>(
        'exploreDemoHallOneClick',
        { seed: 20261222, profile: 'S' },
      );
      setSetupNavHint(
        `Seeding 2,048-GPU demo hall on ${res.opsProjectKey} (job ${res.jobId.slice(0, 10)})… polling automatically.`,
      );
      window.setTimeout(() => void fetchData('H1'), 4000);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setExploringDemo(false);
    }
  };

  // Update SPA document title on tab switch
  useEffect(() => {
    const tabMeta = TABS.find((t) => t.id === activeTab);
    setWindowTitleSafe(`${tabMeta?.label ?? 'Rack wall'} | HOTSWAP-THERMAL`);
  }, [activeTab]);

  // Move single sliding tab indicator via transform only (`UI-V2-06`)
  useLayoutEffect(() => {
    const nav = tabsNavRef.current;
    const ind = tabIndRef.current;
    if (!nav || !ind) return;
    const activeBtn = nav.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    if (!activeBtn) return;
    const navRect = nav.getBoundingClientRect();
    const btnRect = activeBtn.getBoundingClientRect();
    setCssVars(ind, {
      '--hs-ind-x': `${Math.round(btnRect.left - navRect.left)}px`,
      '--hs-ind-w': Math.max(1, Math.round(btnRect.width)),
    });
  }, [activeTab, stageWidthPx]);

  // Open/close native <dialog> for Random Cascade
  useEffect(() => {
    const dlg = cascadeDlgRef.current;
    if (!dlg) return;
    if (cascadeDialogOpen && !dlg.open) {
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    } else if (!cascadeDialogOpen && dlg.open) {
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
    }
  }, [cascadeDialogOpen]);

  // Position search quick-jump dropdown cleanly below input
  useLayoutEffect(() => {
    if (!searchOpen || !searchInputRef.current || !searchDropRef.current) return;
    const rect = searchInputRef.current.getBoundingClientRect();
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 720;
    const pos = computePopoverPosition(rect, 320, 280, vw, vh);
    setCssVars(searchDropRef.current, {
      '--hs-pop-top': `${pos.top}px`,
      '--hs-pop-left': `${pos.left}px`,
    });
  }, [searchOpen, searchQuery]);

  // Close search dropdown on outside click
  useEffect(() => {
    if (!searchOpen) return;
    const onPointer = (ev: PointerEvent) => {
      const t = ev.target as Node | null;
      if (!t || searchInputRef.current?.contains(t) || searchDropRef.current?.contains(t)) return;
      setSearchOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [searchOpen]);

  // Lazy-load secondary sheet tabs
  useEffect(() => {
    if (activeTab === 'COMMAND') {
      setLazyTabComp(null);
      return;
    }
    let cancelled = false;
    const loadTab = async () => {
      const mod =
        activeTab === 'WAVES'
          ? await import('../tabs/WavesTab')
          : activeTab === 'RMA'
            ? await import('../tabs/RmaLotsTab')
            : activeTab === 'LOGDRIFT'
              ? await import('../tabs/LogDriftTab')
              : activeTab === 'FRONTIER'
                ? await import('../tabs/FrontierLabTab')
                : await import('../tabs/McpCaptainTab');
      if (!cancelled) setLazyTabComp(() => mod.default);
    };
    void loadTab();
    return () => {
      cancelled = true;
    };
  }, [activeTab]);

  // 600ms KPI Hairline Causality Leader (`UI-D6` Beat 5, fixes P2-4)
  const flashCausalityLeader = useCallback(
    (targetSlotIndex: number) => {
      if (reducedMotion) return;
      const kpiRect = kpiCapRef.current?.getBoundingClientRect();
      const cellPt = cellScreenCoordRef.current?.(targetSlotIndex);
      if (!kpiRect || !cellPt) return;
      setCausalityLine({
        x0: kpiRect.left + Math.min(kpiRect.width * 0.4, 80),
        y0: kpiRect.bottom,
        x1: cellPt.x,
        y1: cellPt.y,
      });
      window.setTimeout(() => setCausalityLine(null), 600);
    },
    [reducedMotion],
  );

  const fetchData = useCallback(
    async (hallToLoad = activeHall) => {
      try {
        const boot = await invokeResolver<BootstrapResponse>('getBootstrap');
        setBootstrap(boot);
        if (boot.configured) {
          const targetHall = boot.halls?.includes(hallToLoad) ? hallToLoad : (boot.halls?.[0] ?? 'H1');
          setActiveHall(targetHall);
          const hv = await invokeResolver<HallViewResponse>('getHallView', { hall: targetHall });
          setHallView(hv);
        }
        setLoadError(null);
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [activeHall],
  );

  useEffect(() => {
    const initialHash = history?.location.hash ?? (typeof window !== 'undefined' ? window.location.hash : '');
    const deepSlot = parseSlotFromHash(initialHash);
    const targetHall = deepSlot ? deepSlot.split('.')[0] || 'H1' : 'H1';
    void fetchData(targetHall);
  }, []);

  const loadSlotDetail = useCallback(async (slotPath: string) => {
    const reqId = ++slotReqSeqRef.current;
    setSlotLoading(true);
    setSlotError(null);
    try {
      const res = await invokeResolver<SlotDetailResponse>('getSlotDetail', { slotPath });
      if (reqId !== slotReqSeqRef.current) return;
      setSlotDetail(res);
    } catch (err) {
      if (reqId !== slotReqSeqRef.current) return;
      setSlotError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === slotReqSeqRef.current) setSlotLoading(false);
    }
  }, []);

  const selectSlotIndex = useCallback(
    (idx: number, multiToggle: boolean, openDrawer = true) => {
      if (!model || idx < 0 || idx >= model.slotCount) return;
      const cell = model.cells[idx]!;
      if (multiToggle) {
        setMultiSelected((prev) => {
          const next = new Set(prev);
          if (next.has(idx)) next.delete(idx);
          else next.add(idx);
          return next;
        });
      } else {
        setMultiSelected(new Set());
      }
      setSelectedIndex(idx);
      if (openDrawer) {
        setDrawerMode('SLOT');
        void loadSlotDetail(cell.slotPath);
      }
      if (history) {
        lastHistorySlotRef.current = cell.slotPath;
        history.replace(formatSlotHash(cell.slotPath));
      }
    },
    [model, history, loadSlotDetail],
  );

  // Close drawer cleanly, clear `#slot=...` hash, and auto-fit wall to 1× (`UI-V2-05` P0-4)
  const closeDrawer = useCallback(() => {
    setDrawerMode('NONE');
    triggerFit();
    if (history) history.replace('#');
  }, [history, triggerFit]);

  const handleLogCommitted = useCallback(
    (slotPaths: string[], ignoredCount: number) => {
      setActiveTab('COMMAND');
      void fetchData(activeHall);
      if (ignoredCount > 0) {
        setLogCommitNotice(
          `Committed log signals to the rack wall (${ignoredCount} app-class XID row(s) ignored — no hardware action).`,
        );
      }
      const firstPath = slotPaths[0];
      if (!firstPath) return;
      window.setTimeout(() => {
        const curModel = modelRef.current;
        if (!curModel) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const beamPulses: ActiveCellPulse[] = [];
        for (const sp of slotPaths) {
          const idx = curModel.slotIndexByPath.get(sp);
          if (idx !== undefined) beamPulses.push({ slotIndex: idx, startedAtMs: now, kind: 'FAULT' });
        }
        if (beamPulses.length > 0) {
          const primaryIdx = beamPulses[0]!.slotIndex;
          setPulses(beamPulses);
          triggerFlyTo(primaryIdx);
          selectSlotIndex(primaryIdx, false, true);
          if (!reducedMotion) {
            const pt = cellScreenCoordRef.current?.(primaryIdx);
            if (pt) {
              setLogBeamLine({ x0: 320, y0: 48, x1: pt.x, y1: pt.y });
              window.setTimeout(() => setLogBeamLine(null), 600);
            }
          }
        }
      }, 60);
    },
    [activeHall, fetchData, triggerFlyTo, selectSlotIndex, reducedMotion],
  );

  const handleNavigateToSlot = useCallback(
    (slotPath: string) => {
      setActiveTab('COMMAND');
      const curModel = modelRef.current;
      const idx = curModel?.slotIndexByPath.get(slotPath);
      if (idx !== undefined) {
        triggerFlyTo(idx);
        selectSlotIndex(idx, false, true);
      }
    },
    [triggerFlyTo, selectSlotIndex],
  );

  const handleActivateDriftOverlay = useCallback(() => {
    setFilters((f) => ({ ...f, driftOverlay: true }));
    setActiveTab('COMMAND');
  }, []);

  const restoredDeepLinkRef = useRef(false);
  useEffect(() => {
    if (!model) return;
    if (!restoredDeepLinkRef.current) {
      restoredDeepLinkRef.current = true;
      const initialHash = history?.location.hash ?? (typeof window !== 'undefined' ? window.location.hash : '');
      const slotPath = parseSlotFromHash(initialHash);
      if (slotPath) {
        const idx = model.slotIndexByPath.get(slotPath);
        if (idx !== undefined) {
          selectSlotIndex(idx, false, true);
          triggerFlyTo(idx);
        }
      }
    }
    if (!history) return;
    return history.listen((update) => {
      const sp = parseSlotFromHash(update.location.hash ?? '');
      if (!sp) {
        lastHistorySlotRef.current = null;
        setDrawerMode((cur) => (cur === 'SLOT' ? 'NONE' : cur));
        return;
      }
      if (sp === lastHistorySlotRef.current) {
        lastHistorySlotRef.current = null;
        return;
      }
      const curModel = modelRef.current;
      const idx = curModel?.slotIndexByPath.get(sp);
      if (idx !== undefined) {
        setSelectedIndex(idx);
        setDrawerMode('SLOT');
        triggerFlyTo(idx);
        void loadSlotDetail(sp);
      }
    });
  }, [model, history, selectSlotIndex, triggerFlyTo, loadSlotDetail]);

  useEffect(() => {
    if (!bootstrap?.configured) return;
    const client = new FleetRealtimeClient({
      ...(realtimeTransport ? { transport: realtimeTransport } : {}),
      onStatusChange: (m) => setRtMode(m),
      onHintReceived: (entry) => {
        setTicker((prev) => [entry, ...prev].slice(0, 20));
        if (entry.hint.type === 'BAY_STATE_CHANGED' && entry.hint.refs.slotPaths?.[0]) {
          const sp = entry.hint.refs.slotPaths[0];
          setBayToast({
            slotPath: sp,
            message: `Bay state changed on ${sp} — inspect Bad-Bay quarantine status.`,
          });
        }
      },
      onCoalescedBatch: (batch: CoalescedHintBatch) => {
        void fetchData(activeHall);
        const curModel = modelRef.current;
        const hasWaveClosed = batch.hints.some((h) => h.hint.type === 'WAVE_CLOSED');
        if (hasWaveClosed) setVerifiedIndices(new Set());
        if (curModel && batch.slotPaths.length > 0) {
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          const nextPulses: ActiveCellPulse[] = [];
          const verifiedToAdd: number[] = [];
          for (const h of batch.hints) {
            const isVerifiedHint = h.hint.type === 'ASSIGNMENT_SCANNED' || h.hint.type === 'WAVE_VERIFIED';
            const isFaultHint = h.hint.type === 'FAULT_RECORDED' || h.hint.type === 'BAY_STATE_CHANGED';
            for (const sp of h.hint.refs.slotPaths ?? []) {
              const idx = curModel.slotIndexByPath.get(sp);
              if (idx === undefined) continue;
              if (isVerifiedHint) {
                nextPulses.push({ slotIndex: idx, startedAtMs: now, kind: 'VERIFIED_RIPPLE' });
                verifiedToAdd.push(idx);
              } else if (isFaultHint) {
                nextPulses.push({ slotIndex: idx, startedAtMs: now, kind: 'FAULT' });
              }
            }
          }
          if (nextPulses.length > 0) {
            setPulses(nextPulses);
            flashCausalityLeader(nextPulses[0]!.slotIndex);
          }
          if (!hasWaveClosed && verifiedToAdd.length > 0) {
            setVerifiedIndices((prev) => {
              const next = new Set(prev);
              for (const idx of verifiedToAdd) next.add(idx);
              return next;
            });
          }
        }
      },
    });
    void client.start();
    return () => {
      void client.stop();
    };
  }, [bootstrap?.configured, activeHall, realtimeTransport, flashCausalityLeader, fetchData]);

  // Toggle Spare Capacity Mode with explicit `Updating…` state + 600ms causality leader (P2-4)
  const onSpareModeChange = async (mode: SpareCapMode) => {
    if (!bootstrap || bootstrap.spareCapMode === mode) return;
    const reqId = ++spareModeSeqRef.current;
    setSparePending(true);
    setBootstrap((prev) => (prev ? { ...prev, spareCapMode: mode } : prev));
    try {
      await invokeResolver('setSpareCapMode', { mode });
      if (reqId !== spareModeSeqRef.current) return;
      const boot = await invokeResolver<BootstrapResponse>('getBootstrap');
      if (reqId !== spareModeSeqRef.current) return;
      setBootstrap(boot);
      if (model) {
        const firstFault = model.cells.findIndex((c) => c.slotState === 'FAULTED');
        if (firstFault >= 0) flashCausalityLeader(firstFault);
      }
    } catch (err) {
      if (reqId === spareModeSeqRef.current) {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (reqId === spareModeSeqRef.current) setSparePending(false);
    }
  };

  // Plan swaps (`s` shortcut or primary button): resets wall zoom to 1× Fit, hides Start-here strip
  const runSolve = useCallback(
    async (scopePath?: string) => {
      setSolving(true);
      setLoadError(null);
      try {
        const res = await invokeResolver<SolvePlanResponse & { asyncJobId?: string; message?: string }>('solve', {
          ...(scopePath ? { scopePath } : {}),
          mode: bootstrap?.spareCapMode ?? 'HARD_STALL',
        });
        if (res.asyncJobId) {
          setLogCommitNotice(
            res.message ??
              `Large solve (>64 open faults) queued asynchronously (job ${res.asyncJobId.slice(0, 10)}). Refresh in a moment to view the certified plan.`,
          );
          return;
        }
        setPlan(res);
        setArrowMode('BOTH');
        setDrawerMode('PLAN');
        triggerFit();
        if (!startStripHidden) {
          setStartStripHidden(true);
          writeStartStripDismissed();
        }
        if (model && res.assignments?.[0]) {
          const idx = model.slotIndexByPath.get(res.assignments[0].slotPath);
          if (idx !== undefined) flashCausalityLeader(idx);
        }
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setSolving(false);
      }
    },
    [bootstrap?.spareCapMode, model, flashCausalityLeader, triggerFit, startStripHidden],
  );

  // Random Cascade (inside More menu dialog — `05` v2.2 §6.4)
  const onRunCascade = async () => {
    const seedNum = Number.parseInt(cascadeSeed, 10);
    const countNum = Math.max(8, Math.min(20, Number.parseInt(cascadeCount, 10) || 12));
    if (!Number.isFinite(seedNum) || seedNum < 0) return;
    setRunningCascade(true);
    setLoadError(null);
    try {
      const res = await invokeResolver<RunCascadeResponse>('runCascade', {
        seed: seedNum >>> 0,
        count: countNum,
        clientRequestId: createClientRequestId('casc'),
      });
      setActiveCascadeSeed(res.cascade.seed);
      setPlan(res.plan);
      setArrowMode('BOTH');
      setDrawerMode('PLAN');
      setCascadeDialogOpen(false);
      triggerFit();
      await fetchData(activeHall);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningCascade(false);
    }
  };

  // Quick-jump candidates for search dropdown (faulted/quarantined slots first — P1-6)
  const quickJumpResults = useMemo(() => {
    if (!model) return [];
    const q = searchQuery.trim().toUpperCase();
    if (!q) {
      return model.cells
        .filter((c) => c.bayState !== 'OK' || c.slotState === 'FAULTED' || c.slotState === 'WARN')
        .slice(0, 8);
    }
    return model.cells
      .filter(
        (c) =>
          c.slotPath.toUpperCase().includes(q) ||
          (c.serialSuffix && (q.endsWith(c.serialSuffix.toUpperCase()) || c.serialSuffix.toUpperCase().includes(q))),
      )
      .slice(0, 8);
  }, [model, searchQuery]);

  const jumpToSlotIdx = useCallback(
    (idx: number) => {
      setSearchOpen(false);
      setSearchNotice(null);
      setActiveTab('COMMAND');
      triggerFlyTo(idx);
      selectSlotIndex(idx, false, true);
    },
    [triggerFlyTo, selectSlotIndex],
  );

  const onSearchSubmit = (e: Event) => {
    e.preventDefault();
    if (!model) return;
    const q = searchQuery.trim().toUpperCase();
    if (!q) {
      setSearchOpen(true);
      return;
    }
    const exact = model.slotIndexByPath.get(q);
    let found = exact !== undefined ? exact : -1;
    if (found < 0) {
      found = model.cells.findIndex(
        (c) =>
          c.slotPath.toUpperCase().includes(q) ||
          (c.serialSuffix && (q.endsWith(c.serialSuffix.toUpperCase()) || c.serialSuffix.toUpperCase().includes(q))),
      );
    }
    if (found >= 0) {
      jumpToSlotIdx(found);
    } else {
      setSearchNotice(`No slot or serial matches "${q}". Try a full path like H1.C2.R12.N03.G04.`);
      setSearchOpen(false);
    }
  };

  // Global Keyboard Map (`Arrows`, `Enter`, `Esc`, `/`, `s`, `g`, `t`, `c`, `?`)
  useEffect(() => {
    const isInteractiveEl = (el: HTMLElement | null): boolean => {
      if (!el) return false;
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') {
        return true;
      }
      if (el.isContentEditable) return true;
      const role = el.getAttribute('role');
      return role === 'button' || role === 'tab' || role === 'link' || role === 'checkbox' || role === 'switch' || role === 'gridcell';
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      const inInput =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        Boolean(target?.isContentEditable);

      if (ev.key === 'Escape') {
        if (searchOpen) setSearchOpen(false);
        else if (cascadeDialogOpen) setCascadeDialogOpen(false);
        else if (shortcutsOpen) setShortcutsOpen(false);
        else if (tilted) setTilted(false);
        else if (drawerMode !== 'NONE') closeDrawer();
        return;
      }

      if (inInput) return;
      if (document.querySelector('dialog[open]') && ev.key !== '?') return;

      if (ev.key === '/') {
        ev.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        setSearchOpen(true);
        return;
      }
      if (ev.key === '?') {
        ev.preventDefault();
        setShortcutsOpen((prev) => !prev);
        return;
      }
      if (activeTab !== 'COMMAND' || !model) return;

      if (ev.key === 's' || ev.key === 'S') {
        ev.preventDefault();
        void runSolve();
      } else if (ev.key === 'g' || ev.key === 'G') {
        if (plan) {
          ev.preventDefault();
          setArrowMode((prev) => (prev === 'GREEDY' ? 'OPTIMAL' : prev === 'OPTIMAL' ? 'BOTH' : 'GREEDY'));
        }
      } else if (ev.key === 't' || ev.key === 'T') {
        if (tiltAllowed) {
          ev.preventDefault();
          setTilted((prev) => !prev);
        }
      } else if (ev.key === 'h' || ev.key === 'H') {
        ev.preventDefault();
        void toggleThermalLens();
      } else if (ev.key === 'c' || ev.key === 'C') {
        if (plan?.waveId && plan.certificate?.certSha256) {
          ev.preventDefault();
          setDrawerMode('CERT');
        }
      } else if (ev.key === 'Enter' && selectedIndex >= 0 && !isInteractiveEl(target)) {
        ev.preventDefault();
        selectSlotIndex(selectedIndex, false, true);
      } else if (
        ev.key === 'ArrowRight' ||
        ev.key === 'ArrowLeft' ||
        ev.key === 'ArrowDown' ||
        ev.key === 'ArrowUp'
      ) {
        if (target?.tagName === 'BUTTON' && target.getAttribute('role') !== 'gridcell') return;
        ev.preventDefault();
        const cur = selectedIndex < 0 ? 0 : selectedIndex;
        const delta =
          ev.key === 'ArrowRight' ? 1 : ev.key === 'ArrowLeft' ? -1 : ev.key === 'ArrowDown' ? 8 : -8;
        const next = Math.max(0, Math.min(model.slotCount - 1, cur + delta));
        selectSlotIndex(next, ev.shiftKey, false);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeTab,
    model,
    selectedIndex,
    drawerMode,
    tilted,
    tiltAllowed,
    shortcutsOpen,
    cascadeDialogOpen,
    searchOpen,
    plan,
    runSolve,
    toggleThermalLens,
    selectSlotIndex,
    closeDrawer,
  ]);

  const kpi = bootstrap?.kpi;
  const openFaultsTotal = kpi ? Object.values(kpi.openFaultsByAxis).reduce((a, b) => a + b, 0) : 0;
  const activeSheetMeta = TABS.find((t) => t.id === activeTab) ?? TABS[0]!;
  const revCode = hallView ? String(hallView.version % 10000).padStart(4, '0') : '0000';
  const planSha8 = plan?.certificate?.certSha256.slice(0, 8) ?? null;

  const openFaultsExplain: ExplainSpec = useMemo(
    () => ({
      metricId: 'open_faults',
      title: 'Open hardware faults by axis',
      displayValue: `${openFaultsTotal} open faults (${kpi?.openFaultsByAxis.CARD_HW ?? 0} card, ${kpi?.openFaultsByAxis.SLOT_HW ?? 0} slot, ${kpi?.openFaultsByAxis.UNMAPPED ?? 0} unmapped)`,
      formula: 'COUNT(DISTINCT slot_path) WHERE slot_state IN (FAULTED, SWAP_IN_PROGRESS, WARN) GROUP BY fault_axis',
      inputs: [
        { label: 'Card hardware (CARD_HW)', value: kpi?.openFaultsByAxis.CARD_HW ?? 0 },
        { label: 'Slot / bay hardware (SLOT_HW)', value: kpi?.openFaultsByAxis.SLOT_HW ?? 0 },
        { label: 'Unmapped', value: kpi?.openFaultsByAxis.UNMAPPED ?? 0 },
      ],
      intermediates: [],
      assumptions: ['App-class XIDs (13, 31, 43) are excluded because they never alter hardware state (INV-06).'],
    }),
    [kpi, openFaultsTotal],
  );

  const baysExplain: ExplainSpec = useMemo(
    () => ({
      metricId: 'bays_quarantined',
      title: 'Bays quarantined (Bad-Bay rule)',
      displayValue: `${kpi?.baysQuarantined ?? 0} bay(s) quarantined`,
      formula: '2 or more distinct cards failed in the same bay within 30 days (D >= 2)',
      inputs: [{ label: 'Quarantined bays', value: kpi?.baysQuarantined ?? 0 }],
      intermediates: [],
      assumptions: ['Quarantined bays are withheld from automated spare swaps until human inspection clears them.'],
    }),
    [kpi],
  );

  const lotsExplain: ExplainSpec = useMemo(
    () => ({
      metricId: 'lots_on_hold',
      title: 'Manufacturing lots on hold',
      displayValue: `${kpi?.lotsOnHold ?? 0} lot(s) on hold`,
      formula: `Beta-Binomial posterior (α0=${LOT_ALPHA_0}, β0=${LOT_BETA_0.toFixed(1)}); quarantined when n_eff >= ${LOT_N_MIN} and lower 95% CrI > θ (${(LOT_THETA * 100).toFixed(1)}%)`,
      inputs: [{ label: 'Lots quarantined', value: kpi?.lotsOnHold ?? 0 }],
      intermediates: [],
      assumptions: ['Spares from quarantined lots are excluded from planning unless overridden by an admin.'],
    }),
    [kpi],
  );

  const netboxExplain: ExplainSpec = useMemo(
    () => ({
      metricId: 'netbox_pending',
      title: 'NetBox changes pending',
      displayValue: `${kpi?.netboxPending ?? 0} pending changes`,
      formula: 'COUNT(*) FROM netbox_delta WHERE ack_state IN (PENDING, PUBLISHED)',
      inputs: [{ label: 'Unacknowledged deltas', value: kpi?.netboxPending ?? 0 }],
      intermediates: [],
      assumptions: ['Published zero-egress via signed Jira issue properties and pulled by netbox-sync-agent.'],
    }),
    [kpi],
  );

  const selectedSlotPath =
    model && selectedIndex >= 0 && selectedIndex < model.slotCount ? model.cells[selectedIndex]!.slotPath : '';
  const multiSelectedPaths = useMemo(() => {
    if (!model) return [];
    return [...multiSelected].map((i) => model.cells[i]?.slotPath).filter((s): s is string => Boolean(s));
  }, [model, multiSelected]);

  // Removable active filter pills for wide screens
  const activeFilterPills = useMemo(() => {
    const pills: Array<{ key: string; label: string; clear: () => void }> = [];
    if (filters.slotState !== 'ALL') {
      pills.push({
        key: 'slotState',
        label: `State: ${filters.slotState.toLowerCase()}`,
        clear: () => setFilters((f) => ({ ...f, slotState: 'ALL' })),
      });
    }
    if (filters.bayOnly) {
      pills.push({
        key: 'bayOnly',
        label: 'Bay quarantined',
        clear: () => setFilters((f) => ({ ...f, bayOnly: false })),
      });
    }
    if (filters.axis !== 'ALL') {
      pills.push({
        key: 'axis',
        label: `Axis: ${filters.axis}`,
        clear: () => setFilters((f) => ({ ...f, axis: 'ALL' })),
      });
    }
    if (filters.sku !== 'ALL') {
      pills.push({
        key: 'sku',
        label: filters.sku,
        clear: () => setFilters((f) => ({ ...f, sku: 'ALL' })),
      });
    }
    if (filters.cooling !== 'ALL') {
      pills.push({
        key: 'cooling',
        label: filters.cooling === 'LIQUID_CDU' ? 'Liquid-cooled' : 'Air-cooled',
        clear: () => setFilters((f) => ({ ...f, cooling: 'ALL' })),
      });
    }
    if (filters.lotStatus !== 'ALL') {
      pills.push({
        key: 'lotStatus',
        label: `Lot: ${filters.lotStatus.toLowerCase()}`,
        clear: () => setFilters((f) => ({ ...f, lotStatus: 'ALL' })),
      });
    }
    if (filters.domainId !== 'ALL') {
      pills.push({
        key: 'domainId',
        label: `Job: ${filters.domainId}`,
        clear: () => setFilters((f) => ({ ...f, domainId: 'ALL' })),
      });
    }
    if (filters.driftVerdict !== 'ALL') {
      pills.push({
        key: 'driftVerdict',
        label: `Drift: ${filters.driftVerdict}`,
        clear: () => setFilters((f) => ({ ...f, driftVerdict: 'ALL' })),
      });
    }
    return pills;
  }, [filters]);

  const debugRaf =
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('debug');

  const rtStatusLabel =
    rtMode === 'LIVE' ? 'Live' : rtMode === 'POLLING' ? 'Realtime: polling' : 'Connecting';

  return (
    <div class="hs-shell" data-testid="global-page-shell">
      <a href="#hs-main-stage" class="hs-skip-link visually-hidden">
        Skip to rack wall stage
      </a>

      {/* 1. MASTHEAD (48px single row: Title block once, 5 tabs / compact menu, search, single Live status popover) */}
      <header class="hs-masthead">
        <div class="hs-title-block" data-testid="drawing-title-block">
          <h1 class="hs-wordmark">Hall {activeHall}</h1>
          {bootstrap?.halls && bootstrap.halls.length > 1 && (
            <OverflowMenu
              label="Switch"
              ariaLabel="Switch hall"
              triggerClass="hs-btn hs-btn-quiet hs-btn-sm"
              panelWidth={180}
              panelHeight={180}
            >
              {(close) => (
                <div class="hs-col-tight">
                  {bootstrap.halls!.map((h) => (
                    <button
                      key={h}
                      type="button"
                      class={`hs-btn hs-btn-quiet ${h === activeHall ? 'hs-btn-active' : ''}`}
                      onClick={() => {
                        void fetchData(h);
                        close();
                      }}
                    >
                      Hall {h}
                    </button>
                  ))}
                </div>
              )}
            </OverflowMenu>
          )}
        </div>

        {/* Desktop 5-sheet tab bar with transform-only ink indicator */}
        <div class="hs-tabs-wrap">
          <nav ref={tabsNavRef} class="hs-tabs" role="tablist" aria-label="Operations sheets">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                class="hs-tab"
                aria-selected={activeTab === t.id ? 'true' : 'false'}
                onClick={() => setActiveTab(t.id)}
              >
                {t.label}
              </button>
            ))}
            <span ref={tabIndRef} class="hs-tab-indicator" aria-hidden="true" />
          </nav>
        </div>

        {/* Narrow-viewport (< 900px) single-row sheet switcher */}
        <div class="hs-sheet-menu-trigger">
          <OverflowMenu
            label={`${activeSheetMeta.label} ▾`}
            ariaLabel="Switch operations sheet"
            triggerClass="hs-btn hs-btn-quiet"
            triggerTestId="btn-sheet-menu"
            panelWidth={220}
            panelHeight={240}
          >
            {(close) => (
              <div class="hs-col-tight">
                {TABS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    class={`hs-btn hs-btn-quiet ${activeTab === t.id ? 'hs-btn-active' : ''}`}
                    onClick={() => {
                      setActiveTab(t.id);
                      close();
                    }}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            )}
          </OverflowMenu>
        </div>

        <div class="hs-masthead-right">
          {/* Plain ↔ Engineer language mode toggle (`X1`, default Plain) */}
          <button
            type="button"
            class="hs-btn hs-btn-quiet hs-btn-sm"
            onClick={() => setLangMode((m) => (m === 'PLAIN' ? 'ENGINEER' : 'PLAIN'))}
            aria-label="Toggle Plain or Engineer terminology"
            data-testid="btn-lang-toggle"
          >
            {langMode === 'PLAIN' ? 'Plain' : 'Engineer'}
          </button>

          {/* Search input >= 200px with `/` key cap + quick-jump fault dropdown */}
          <form class="hs-search-form" onSubmit={onSearchSubmit} role="search" aria-label="Rack wall search">
            <label for="hs-global-search" class="hs-sr-only">
              Find slot or serial
            </label>
            <input
              ref={searchInputRef}
              id="hs-global-search"
              type="search"
              class="hs-input hs-search-box"
              value={searchQuery}
              placeholder="Find slot or serial"
              onFocus={() => setSearchOpen(true)}
              onInput={(e) => {
                setSearchQuery((e.currentTarget as HTMLInputElement).value);
                setSearchOpen(true);
              }}
            />
            {searchQuery.trim() ? (
              <button
                type="submit"
                class="hs-search-submit-icon"
                aria-label="Jump to slot"
                data-testid="btn-search-go"
              >
                ↵
              </button>
            ) : (
              <kbd class="hs-search-kbd" aria-hidden="true">
                /
              </kbd>
            )}
            {searchOpen && model && quickJumpResults.length > 0 && (
              <div ref={searchDropRef} class="hs-search-dropdown" role="listbox" aria-label="Matching slots">
                <div class="hs-note">
                  {searchQuery.trim() ? 'Matching slots' : 'Quick jump · Faulted and quarantined'}
                </div>
                {quickJumpResults.map((c) => (
                  <button
                    key={c.slotPath}
                    type="button"
                    role="option"
                    class="hs-search-item"
                    onClick={() => jumpToSlotIdx(c.index)}
                  >
                    <span class="hs-id">{c.slotPath}</span>
                    <span
                      class={`hs-note ${
                        c.bayState !== 'OK'
                          ? 'hs-text-bay'
                          : c.slotState === 'FAULTED'
                            ? 'hs-text-fault'
                            : 'hs-ink-2'
                      }`}
                    >
                      {c.bayState !== 'OK' ? `Bay ${c.bayState.toLowerCase()}` : c.slotState.toLowerCase()}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </form>

          {/* Single Status Control Popover (SQL, Realtime, LLM, JSM, MCP, Rev, Plan sha8) */}
          <OverflowMenu
            label={
              <span class="hs-row">
                <span class="hs-status-dot" data-mode={rtMode} aria-hidden="true" />
                <span>{rtStatusLabel}</span>
              </span>
            }
            ariaLabel="System status and capabilities"
            triggerClass="hs-status-btn"
            triggerTestId="cap-realtime-chip"
            panelTestId="status-capabilities-popover"
            panelWidth={320}
            panelHeight={300}
          >
            {() => (
              <div class="hs-col">
                <div class="hs-label hs-ink-1">
                  Hall {activeHall} · Sheet {activeSheetMeta.sheet}
                </div>
                <dl class="hs-explain-kv">
                  <dt>Revision</dt>
                  <dd data-testid="status-rev-value">Rev {revCode}</dd>
                  {planSha8 && (
                    <>
                      <dt>Plan certificate</dt>
                      <dd class="hs-cert-accent">sha8 {planSha8}</dd>
                    </>
                  )}
                  <dt>Forge SQL</dt>
                  <dd class={bootstrap?.configured ? 'hs-text-ok' : 'hs-text-warn'}>
                    {bootstrap?.configured ? 'Connected' : 'Setup required'}
                  </dd>
                  <dt>Realtime</dt>
                  <dd class={rtMode === 'LIVE' ? 'hs-text-ok' : 'hs-text-warn'}>{rtStatusLabel}</dd>
                  <dt>LLM</dt>
                  <dd>{bootstrap?.capabilities?.llmAvailable ? 'Available' : 'Template fallback'}</dd>
                  <dt>JSM portal</dt>
                  <dd>{bootstrap?.jsmAvailable ? 'Available' : 'Simulator fallback'}</dd>
                  <dt>MCP</dt>
                  <dd>
                    {bootstrap?.capabilities?.mcpActive
                      ? 'MCP active'
                      : 'Not detected — use the console below (identical handlers)'}
                  </dd>
                </dl>
              </div>
            )}
          </OverflowMenu>

          {cspViolations.length > 0 && (
            <span
              class="hs-csp-chip"
              role="alert"
              title={cspViolations.map((v) => `${v.directive}: ${v.blockedUri}`).join(' | ')}
              data-testid="csp-violation-chip"
            >
              CSP {cspViolations.length}
            </span>
          )}
        </div>
      </header>

      {/* 2. SINGLE-ROW KPI RIBBON (56px Rack wall >=1100px, 48px narrow/other sheets; metric IS the INV-15 trigger) */}
      <section
        class="hs-kpi-ribbon"
        data-compact={activeTab !== 'COMMAND' ? 'true' : 'false'}
        aria-label="Fleet telemetry KPIs"
      >
        {/* KPI 1: Hero Capacity Offline Until Healthy + Spare Nodes Mode */}
        <div ref={kpiCapRef} class="hs-kpi-hero-group" data-testid="kpi-capacity-offline">
          {kpi?.capacityOfflineExplain ? (
            <ExplainPopover
              spec={kpi.capacityOfflineExplain}
              buttonLabel="Capacity offline until healthy — How computed"
            >
              <span
                class={`${activeTab === 'COMMAND' ? 'hs-ribbon-figure' : 'hs-title'} hs-kpi-hero-val hs-explain-dotted`}
                data-pending={sparePending ? 'true' : 'false'}
                data-testid="kpi-capacity-value"
              >
                {formatCentsPerHr(kpi.capacityOfflineRateCentsHr)}
              </span>
            </ExplainPopover>
          ) : (
            <span class="hs-ribbon-figure hs-kpi-hero-val" data-testid="kpi-capacity-value">
              —
            </span>
          )}
          <span class="hs-note">
            {sparePending
              ? 'Updating…'
              : kpi && bootstrap?.spareCapMode === 'CHECKPOINT_RESTART' && kpi.capacityOfflineOneTimeCents > 0
                ? `+${formatCents(kpi.capacityOfflineOneTimeCents)} restart · ${langMode === 'PLAIN' ? 'offline impact' : 'capacity offline'}`
                : langMode === 'PLAIN'
                  ? 'offline revenue impact'
                  : 'capacity offline until healthy'}
          </span>
        </div>

        <div class="hs-kpi-spare-group">
          <span class="hs-note">Spare nodes</span>
          <div class="hs-seg" role="group" aria-label="Spare nodes capacity mode">
            <button
              type="button"
              class="hs-seg-btn"
              aria-pressed={bootstrap?.spareCapMode !== 'CHECKPOINT_RESTART' ? 'true' : 'false'}
              onClick={() => void onSpareModeChange('HARD_STALL')}
              data-testid="btn-mode-hard-stall"
            >
              None, jobs stall
            </button>
            <button
              type="button"
              class="hs-seg-btn"
              aria-pressed={bootstrap?.spareCapMode === 'CHECKPOINT_RESTART' ? 'true' : 'false'}
              onClick={() => void onSpareModeChange('CHECKPOINT_RESTART')}
              data-testid="btn-mode-ckpt"
            >
              Available, restart from checkpoint
            </button>
          </div>
        </div>

        {/* KPI 2: Open faults */}
        <div class="hs-kpi-inline">
          <ExplainPopover spec={openFaultsExplain} buttonLabel="Open faults — How computed">
            <span class="hs-kpi-inline-val hs-explain-dotted" data-severity={openFaultsTotal > 0 ? 'fault' : undefined}>
              {openFaultsTotal}
            </span>
            <span>{langMode === 'PLAIN' ? 'broken GPUs' : 'open faults'}</span>
          </ExplainPopover>
        </div>

        {/* KPI 3: Bays quarantined */}
        <div class="hs-kpi-inline">
          <ExplainPopover spec={baysExplain} buttonLabel="Bays quarantined — How computed">
            <span
              class="hs-kpi-inline-val hs-explain-dotted"
              data-severity={(kpi?.baysQuarantined ?? 0) > 0 ? 'bay' : undefined}
            >
              {kpi?.baysQuarantined ?? 0}
            </span>
            <span>
              {langMode === 'PLAIN'
                ? (kpi?.baysQuarantined ?? 0) === 1
                  ? 'bad socket blocked'
                  : 'bad sockets blocked'
                : (kpi?.baysQuarantined ?? 0) === 1
                  ? 'bay quarantined'
                  : 'bays quarantined'}
            </span>
          </ExplainPopover>
        </div>

        {/* KPI 4: Spare cover days per SKU */}
        {kpi && kpi.spareCover.length > 0 && (
          <div class="hs-kpi-inline">
            <ExplainPopover spec={kpi.spareCover[0]!.explain} buttonLabel="Spare cover days — How computed">
              <span class="hs-cover-inline hs-explain-dotted">
                {kpi.spareCover.map((sc) => {
                  const shortSku = sc.sku.split('-')[0] ?? sc.sku;
                  const sev =
                    sc.coverDays !== null && sc.coverDays < 3
                      ? 'crit'
                      : sc.coverDays !== null && sc.coverDays < 7
                        ? 'warn'
                        : undefined;
                  const label =
                    sc.coverDays === null
                      ? '∞'
                      : sc.coverDays > 365
                        ? 'over 1 yr'
                        : `${Math.round(sc.coverDays)}d`;
                  return (
                    <span key={sc.sku} class="hs-cover-item" data-severity={sev}>
                      {shortSku} {label}
                    </span>
                  );
                })}
              </span>
            </ExplainPopover>
          </div>
        )}

        {/* KPI 5: Lots on hold */}
        <div class="hs-kpi-inline">
          <ExplainPopover spec={lotsExplain} buttonLabel="Lots on hold — How computed">
            <span
              class="hs-kpi-inline-val hs-explain-dotted"
              data-severity={(kpi?.lotsOnHold ?? 0) > 0 ? 'warn' : undefined}
            >
              {kpi?.lotsOnHold ?? 0}
            </span>
            <span>{(kpi?.lotsOnHold ?? 0) === 1 ? 'lot on hold' : 'lots on hold'}</span>
          </ExplainPopover>
        </div>

        {/* KPI 6: NetBox pending */}
        <div class="hs-kpi-inline">
          <ExplainPopover spec={netboxExplain} buttonLabel="NetBox changes pending — How computed">
            <span class="hs-kpi-inline-val hs-explain-dotted">{kpi?.netboxPending ?? 0}</span>
            <span>NetBox pending</span>
          </ExplainPopover>
        </div>
      </section>

      {/* 3. MAIN STAGE + TRANSFORM-ONLY FLIP PUSH DRAWER */}
      <main
        id="hs-main-stage"
        tabIndex={-1}
        class="hs-workspace"
        data-drawer-open={activeTab === 'COMMAND' && drawerMode !== 'NONE' ? 'true' : 'false'}
      >
        <div class="hs-stage-col">
          {bayToast && (
            <div class="hs-toast-bar" role="status">
              <span class="hs-row">
                <StateGlyphSvg kind="BAY_SLASH" size={12} color="var(--hs-bay)" />
                <span>{bayToast.message}</span>
              </span>
              <div class="hs-row">
                <button
                  type="button"
                  class="hs-btn hs-btn-sm"
                  onClick={() => {
                    const idx = model?.slotIndexByPath.get(bayToast.slotPath);
                    if (idx !== undefined) jumpToSlotIdx(idx);
                    setBayToast(null);
                  }}
                >
                  View bay
                </button>
                <button
                  type="button"
                  class="hs-btn hs-btn-quiet hs-btn-icon"
                  aria-label="Dismiss"
                  onClick={() => setBayToast(null)}
                >
                  ×
                </button>
              </div>
            </div>
          )}

          {loadError && (
            <div class="hs-toast-bar" role="alert">
              <span class="hs-text-fault">{loadError}</span>
              <button type="button" class="hs-btn hs-btn-sm" onClick={() => void fetchData(activeHall)}>
                Retry
              </button>
            </div>
          )}

          {searchNotice && (
            <div class="hs-toast-bar" role="status">
              <span class="hs-label">{searchNotice}</span>
              <button
                type="button"
                class="hs-btn hs-btn-quiet hs-btn-icon"
                aria-label="Dismiss"
                onClick={() => setSearchNotice(null)}
              >
                ×
              </button>
            </div>
          )}

          {logCommitNotice && (
            <div class="hs-toast-bar" role="status">
              <span class="hs-label">{logCommitNotice}</span>
              <button
                type="button"
                class="hs-btn hs-btn-quiet hs-btn-icon"
                aria-label="Dismiss"
                onClick={() => setLogCommitNotice(null)}
              >
                ×
              </button>
            </div>
          )}

          {loading ? (
            <div class="hs-tab-scroll">
              <div class="hs-label">Loading hall telemetry…</div>
              <div class="hs-skel hs-p-3">Loading rack wall</div>
            </div>
          ) : loadError && !bootstrap ? (
            <div class="hs-tab-scroll">
              <div class="hs-col">
                <h2 class="hs-title">Unable to load fleet state</h2>
                <p class="hs-lead">
                  Check the connection to the Forge backend or verify configuration in HOTSWAP-THERMAL Setup.
                </p>
                <div class="hs-row">
                  <button type="button" class="hs-btn hs-btn-primary" onClick={() => void fetchData(activeHall)}>
                    Retry
                  </button>
                </div>
              </div>
            </div>
          ) : !bootstrap?.configured ? (
            /* Empty state before seed (`UI-V2-04`) */
            <div class="hs-tab-scroll" data-testid="global-empty-setup">
              <div class="hs-col-lg">
                <h2 class="hs-title">No hall data yet.</h2>
                <p class="hs-lead">
                  Seed the 2,048-GPU demo hall in Setup (Jira admins only). It takes about 90 seconds.
                </p>
                <div class="hs-row-wrap">
                  <button
                    type="button"
                    class="hs-btn hs-btn-primary"
                    disabled={exploringDemo}
                    onClick={() => void onExploreDemoHall()}
                    data-testid="btn-explore-demo-oneclick"
                  >
                    {exploringDemo ? 'Launching 2,048-GPU demo…' : 'Explore demo hall (1-click)'}
                  </button>
                  <button
                    type="button"
                    class="hs-btn"
                    onClick={() =>
                      void navigateToForgeModule('hotswap-admin').then((ok) => {
                        if (!ok) {
                          setSetupNavHint('Open Jira Settings → Apps → HOTSWAP-THERMAL Setup.');
                        }
                      })
                    }
                    data-testid="btn-open-setup"
                  >
                    Open setup
                  </button>
                  <button type="button" class="hs-btn" onClick={() => void fetchData(activeHall)}>
                    Check again
                  </button>
                </div>
                {setupNavHint && <div class="hs-note">{setupNavHint}</div>}
              </div>
            </div>
          ) : activeTab === 'COMMAND' && model ? (
            <>
              {/* Single-row 44px Command Bar (NEVER wraps; overflow moves to More — UI-V2-03) */}
              <div class="hs-cmd-bar" data-testid="command-bar">
                <div class="hs-cmd-group">
                  <button
                    type="button"
                    class="hs-btn hs-btn-primary"
                    disabled={solving}
                    onClick={() => void runSolve()}
                    data-testid="btn-solve"
                  >
                    {solving ? 'Planning…' : 'Plan swaps'} <kbd>S</kbd>
                  </button>

                  {/* Greedy | Certified | Both toggle — appears ONLY once a plan exists; moves to More when stage < 560px (`UI-D2`, B7) */}
                  {plan && stageWidthPx >= 560 && (
                    <div class="hs-seg" role="group" aria-label="Plan arc view">
                      {(
                        [
                          ['GREEDY', 'Greedy'],
                          ['OPTIMAL', 'Certified'],
                          ['BOTH', 'Both'],
                        ] as const
                      ).map(([mode, lbl]) => (
                        <button
                          key={mode}
                          type="button"
                          class="hs-seg-btn"
                          aria-pressed={arrowMode === mode ? 'true' : 'false'}
                          onClick={() => setArrowMode(mode)}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  )}

                  <FilterPopover model={model} filters={filters} onChange={setFilters} />

                  {/* Removable active filter pills on wide viewports */}
                  {stageWidthPx >= 760 && activeFilterPills.length > 0 && (
                    <div class="hs-active-filter-pills">
                      {activeFilterPills.slice(0, 3).map((pill) => (
                        <button key={pill.key} type="button" class="hs-filter-pill" onClick={pill.clear}>
                          <span>{pill.label}</span>
                          <span aria-hidden="true">×</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {stageWidthPx >= 560 && (
                    <button type="button" class="hs-btn hs-btn-quiet" onClick={triggerFit} data-testid="btn-fit-wall">
                      Fit
                    </button>
                  )}

                  {stageWidthPx >= 640 && (
                    <button
                      type="button"
                      class={`hs-btn hs-btn-quiet ${tilted ? 'hs-btn-active' : ''}`}
                      disabled={!tiltAllowed}
                      title={reducedMotion ? 'Tilt view is disabled when reduced motion is preferred' : undefined}
                      aria-pressed={tilted ? 'true' : 'false'}
                      onClick={() => setTilted((prev) => !prev)}
                      data-testid="btn-hall-tilt"
                    >
                      Tilt view <kbd>T</kbd>
                    </button>
                  )}

                  {stageWidthPx >= 760 && (
                    <button
                      type="button"
                      class={`hs-btn hs-btn-quiet ${thermalLensActive ? 'hs-btn-active' : ''}`}
                      aria-pressed={thermalLensActive ? 'true' : 'false'}
                      onClick={() => void toggleThermalLens()}
                      data-testid="btn-thermal-lens"
                    >
                      Thermal <kbd>H</kbd>
                    </button>
                  )}

                  {stageWidthPx >= 860 && (
                    <button
                      type="button"
                      class={`hs-btn hs-btn-quiet ${cinemaOpen ? 'hs-btn-active' : ''}`}
                      aria-pressed={cinemaOpen ? 'true' : 'false'}
                      onClick={() => setCinemaOpen((v) => !v)}
                      data-testid="btn-cinema-toggle"
                    >
                      Cinema
                    </button>
                  )}

                  {plan?.waveId && plan.certificate && stageWidthPx >= 560 && (
                    <button
                      type="button"
                      class={`hs-btn hs-btn-cert ${drawerMode === 'CERT' ? 'hs-btn-active' : ''}`}
                      onClick={() => setDrawerMode('CERT')}
                      data-testid="btn-open-cert"
                    >
                      Certificate <kbd>C</kbd>
                    </button>
                  )}

                  {activeCascadeSeed !== null && stageWidthPx >= 560 && (
                    <span class="hs-chip" data-testid="active-cascade-seed">
                      Seed <span class="hs-id">{activeCascadeSeed}</span>
                    </span>
                  )}
                </div>

                {/* Overflow More Menu: Random cascade + Shortcuts + narrow-screen overflowed controls (B7 zero clipping) */}
                <div class="hs-cmd-group">
                  <OverflowMenu
                    label="More"
                    ariaLabel="More rack wall actions"
                    triggerClass="hs-btn hs-btn-quiet"
                    triggerTestId="btn-cmd-more"
                    panelWidth={260}
                    panelHeight={300}
                  >
                    {(close) => (
                      <div class="hs-col-tight">
                        {plan && stageWidthPx < 560 && (
                          <div class="hs-col-tight hs-rule-bottom">
                            <span class="hs-note">Plan arc view</span>
                            <div class="hs-seg" role="group" aria-label="Plan arc view">
                              {(
                                [
                                  ['GREEDY', 'Greedy'],
                                  ['OPTIMAL', 'Certified'],
                                  ['BOTH', 'Both'],
                                ] as const
                              ).map(([mode, lbl]) => (
                                <button
                                  key={mode}
                                  type="button"
                                  class="hs-seg-btn"
                                  aria-pressed={arrowMode === mode ? 'true' : 'false'}
                                  onClick={() => {
                                    setArrowMode(mode);
                                    close();
                                  }}
                                >
                                  {lbl}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        {stageWidthPx < 560 && (
                          <button
                            type="button"
                            class="hs-btn hs-btn-quiet"
                            onClick={() => {
                              triggerFit();
                              close();
                            }}
                          >
                            Fit wall
                          </button>
                        )}
                        {plan?.waveId && plan.certificate && stageWidthPx < 560 && (
                          <button
                            type="button"
                            class="hs-btn hs-btn-cert"
                            onClick={() => {
                              setDrawerMode('CERT');
                              close();
                            }}
                          >
                            Certificate (C)
                          </button>
                        )}
                        {activeCascadeSeed !== null && stageWidthPx < 560 && (
                          <span class="hs-chip" data-testid="active-cascade-seed">
                            Seed <span class="hs-id">{activeCascadeSeed}</span>
                          </span>
                        )}
                        <button
                          type="button"
                          class="hs-btn hs-btn-quiet"
                          onClick={() => {
                            void toggleThermalLens();
                            close();
                          }}
                        >
                          {thermalLensActive ? 'Disable thermal lens (H)' : 'Thermal lens (H)'}
                        </button>
                        <button
                          type="button"
                          class="hs-btn hs-btn-quiet"
                          onClick={() => {
                            setCinemaOpen((v) => !v);
                            close();
                          }}
                        >
                          {cinemaOpen ? 'Close hall cinema' : 'Hall cinema & 75s story'}
                        </button>
                        <button
                          type="button"
                          class="hs-btn hs-btn-quiet"
                          disabled={!bootstrap.permissions?.EDIT_ISSUES}
                          onClick={() => {
                            setCascadeDialogOpen(true);
                            close();
                          }}
                          data-testid="btn-open-cascade"
                        >
                          Random cascade…
                        </button>
                        <button
                          type="button"
                          class="hs-btn hs-btn-quiet"
                          onClick={() => {
                            setShortcutsOpen(true);
                            close();
                          }}
                        >
                          Shortcuts (?)
                        </button>
                        {countActiveFilters(filters) > 0 && (
                          <button
                            type="button"
                            class="hs-btn hs-btn-quiet"
                            onClick={() => {
                              setFilters(DEFAULT_FILTERS);
                              close();
                            }}
                          >
                            Clear filters
                          </button>
                        )}
                      </div>
                    )}
                  </OverflowMenu>
                </div>
              </div>

              {/* First-run Start-here guidance strip (32px, auto-hides on first Solve — UI-V2-04) */}
              {!startStripHidden && !plan && (
                <div class="hs-start-strip" data-testid="start-here-strip">
                  <span>
                    Start here: click a red cell to inspect why it faulted, then press <kbd>S</kbd> to plan swaps.
                  </span>
                  <button
                    type="button"
                    class="hs-btn hs-btn-quiet hs-btn-sm"
                    onClick={() => {
                      setStartStripHidden(true);
                      writeStartStripDismissed();
                    }}
                  >
                    Hide
                  </button>
                </div>
              )}

              {/* X1 · Hall Cinema Ledger-Proven Replay & 75s Story Mode Bar */}
              {cinemaOpen && cinemaComp && (() => {
                const CinemaBar = cinemaComp;
                return (
                  <CinemaBar
                    hall={activeHall}
                    onFrameStatesChange={setCinemaStates}
                    onStoryAction={(kind) => {
                      if (kind === 'WALL_BLAST') triggerFit();
                      else if (kind === 'THERMAL') void toggleThermalLens();
                      else if (kind === 'SOLVE') void runSolve();
                      else if (kind === 'ATC') setActiveTab('MCP');
                      else if (kind === 'TAMPER') setActiveTab('FRONTIER');
                    }}
                    onClose={() => {
                      setCinemaOpen(false);
                      setCinemaStates(null);
                    }}
                  />
                );
              })()}

              {/* 60fps Hybrid 2,048-GPU Rack Wall + 28px Legend + 112px Text Cage Rail */}
              <RackWall
                model={model}
                filters={filters}
                onFiltersChange={setFilters}
                selectedIndex={selectedIndex}
                multiSelected={multiSelected}
                verifiedIndices={verifiedIndices}
                optimalAssignments={plan?.assignments ?? []}
                greedyAssignments={plan?.greedyAssignments ?? []}
                planSavingsCents={plan?.savings?.objectiveCents ?? null}
                arrowMode={plan ? arrowMode : 'NONE'}
                tilted={tilted && tiltAllowed}
                drawerOpen={drawerMode !== 'NONE'}
                slotDrawerOpen={drawerMode === 'SLOT'}
                pulses={pulses}
                flyToTarget={flyToTarget}
                fitSeq={fitSeq}
                thermalLensActive={thermalLensActive}
                thermalIntensityBySlot={thermalIntensityBySlot}
                cinemaStateOverrides={cinemaStates}
                onStageWidthChange={setStageWidthPx}
                onSelectCell={(idx, multi) => selectSlotIndex(idx, multi, true)}
                onLassoSelect={(indices) => {
                  setMultiSelected(new Set(indices));
                  if (indices[0] !== undefined) {
                    setSelectedIndex(indices[0]);
                    setDrawerMode('SLOT');
                    void loadSlotDetail(model.cells[indices[0]]!.slotPath);
                  }
                }}
                onRegisterViewportRect={(getter) => {
                  cellScreenCoordRef.current = getter;
                }}
              />
            </>
          ) : activeTab === 'COMMAND' && !model ? (
            <div class="hs-tab-scroll" data-testid="global-empty-hall">
              <div class="hs-col-lg">
                <h2 class="hs-title">No hall data found.</h2>
                <p class="hs-lead">
                  This site is configured ({bootstrap.opsProjectKey}), but no GPU slots are seeded yet. Run Set up demo
                  hall in Setup to populate 2,048 GPUs.
                </p>
                <div class="hs-row-wrap">
                  <button
                    type="button"
                    class="hs-btn hs-btn-primary"
                    onClick={() =>
                      void navigateToForgeModule('hotswap-admin').then((ok) => {
                        if (!ok) {
                          setSetupNavHint('Open Jira Settings → Apps → HOTSWAP-THERMAL Setup.');
                        }
                      })
                    }
                    data-testid="btn-open-setup-empty-hall"
                  >
                    Open setup
                  </button>
                  <button type="button" class="hs-btn" onClick={() => void fetchData(activeHall)}>
                    Check again
                  </button>
                </div>
                {setupNavHint && <div class="hs-note">{setupNavHint}</div>}
              </div>
            </div>
          ) : lazyTabComp ? (
            <div class="hs-stage-col hs-tab-panel-fade" key={activeTab}>
              {(() => {
                const TabComp = lazyTabComp;
                return (
                  <TabComp
                    hall={activeHall}
                    opsProjectKey={bootstrap.opsProjectKey}
                    serviceDeskId={bootstrap.serviceDeskId ?? null}
                    jsmAvailable={Boolean(bootstrap.jsmAvailable)}
                    canEdit={Boolean(bootstrap.permissions?.EDIT_ISSUES)}
                    isAdmin={Boolean(bootstrap.permissions?.ADMINISTER)}
                    capabilities={bootstrap.capabilities}
                    rtMode={rtMode}
                    onNavigateToSlot={handleNavigateToSlot}
                    onActivateDriftOverlay={handleActivateDriftOverlay}
                    onActivateThermalLens={() => {
                      setActiveTab('COMMAND');
                      if (!thermalLensActive) void toggleThermalLens();
                    }}
                    onLogCommitted={handleLogCommitted}
                    onRefreshFleet={() => void fetchData(activeHall)}
                  />
                );
              })()}
            </div>
          ) : (
            <div class="hs-tab-scroll">
              <span class="hs-label">Loading sheet…</span>
            </div>
          )}
        </div>

        {/* PUSH RIGHT DRAWER (`clamp(320px, 32vw, 400px)`, transform FLIP, never occludes GPUs) */}
        {activeTab === 'COMMAND' && drawerMode === 'SLOT' && selectedSlotPath && (
          <SlotDrawer
            slotPath={selectedSlotPath}
            detail={slotDetail}
            loading={slotLoading}
            error={slotError}
            multiSelectedPaths={multiSelectedPaths}
            canEdit={Boolean(bootstrap?.permissions?.EDIT_ISSUES)}
            isAdmin={Boolean(bootstrap?.permissions?.ADMINISTER)}
            solving={solving}
            onClose={closeDrawer}
            onSolve={(scope) => void runSolve(scope)}
            onRefreshSlot={() => {
              void loadSlotDetail(selectedSlotPath);
              void fetchData(activeHall);
            }}
          />
        )}

        {activeTab === 'COMMAND' && drawerMode === 'PLAN' && plan && (
          <SolvePlanDrawer
            plan={plan}
            activeCascadeSeed={activeCascadeSeed}
            canEdit={Boolean(bootstrap?.permissions?.EDIT_ISSUES)}
            onOpenCertificate={() => setDrawerMode('CERT')}
            onSelectSlot={(sp) => {
              const idx = model?.slotIndexByPath.get(sp);
              if (idx !== undefined) jumpToSlotIdx(idx);
            }}
            onWaveCommitted={() => void fetchData(activeHall)}
            onClose={closeDrawer}
          />
        )}

        {activeTab === 'COMMAND' && drawerMode === 'CERT' && plan?.waveId && plan.certificate && (
          <CertificateDrawer
            waveId={plan.waveId}
            certSha256={plan.certificate.certSha256}
            onClose={() => setDrawerMode('PLAN')}
          />
        )}
      </main>

      {/* 4. BOTTOM EVENT TICKER (24px clean live ticker, dev rAF only under ?debug) */}
      <footer class="hs-ticker" aria-label="Realtime event ticker" data-testid="event-ticker">
        <div class="hs-ticker-stream">
          <span class="hs-row hs-shrink-0">
            <span class="hs-status-dot" data-mode={rtMode} aria-hidden="true" />
            <span>{rtStatusLabel}</span>
          </span>
          {ticker.length === 0 ? (
            <span class="hs-note">
              Waiting for fleet events{debugRaf ? ' · 0 idle rAF frames' : ''}
            </span>
          ) : (
            ticker.slice(0, 3).map((item) => (
              <span key={item.hint.eventId} class="hs-ticker-item">
                <strong class="hs-ink-1">{item.hint.type}</strong>
                {item.hint.refs.slotPaths?.[0] && <span class="hs-id">{item.hint.refs.slotPaths[0]}</span>}
                {item.hint.refs.waveId && <span class="hs-id">{item.hint.refs.waveId.slice(0, 8)}</span>}
                {item.latencyMs !== null && <span class="hs-text-ok">hint {item.latencyMs} ms</span>}
              </span>
            ))
          )}
        </div>
        <button
          type="button"
          class="hs-btn hs-btn-quiet hs-btn-sm hs-shrink-0"
          onClick={() => setShortcutsOpen(true)}
        >
          <kbd>?</kbd> Shortcuts
        </button>
      </footer>

      {/* 600ms KPI Hairline Causality Leader Overlay (UI-D6 Beat 5) */}
      {causalityLine && (
        <svg class="hs-causality-leader" aria-hidden="true" data-testid="causality-leader">
          <polyline
            points={`${causalityLine.x0},${causalityLine.y0} ${causalityLine.x0},${(causalityLine.y0 + causalityLine.y1) * 0.5} ${causalityLine.x1},${causalityLine.y1}`}
            fill="none"
            stroke="var(--hs-ink-1)"
            stroke-width="1"
            stroke-dasharray="4 2"
          />
          <circle cx={causalityLine.x1} cy={causalityLine.y1} r="3.5" fill="var(--hs-ink-1)" />
        </svg>
      )}

      {/* 600ms Log-Drop -> Rack Wall 1px Beam Overlay (UI-D6 Beat 1) */}
      {logBeamLine && (
        <svg class="hs-causality-leader" aria-hidden="true" data-testid="log-commit-beam">
          <line
            x1={logBeamLine.x0}
            y1={logBeamLine.y0}
            x2={logBeamLine.x1}
            y2={logBeamLine.y1}
            stroke="var(--hs-bay)"
            stroke-width="1"
          />
          <circle cx={logBeamLine.x1} cy={logBeamLine.y1} r="4" fill="var(--hs-bay)" />
        </svg>
      )}

      {/* Random Cascade Native Dialog (`More -> Random cascade…`) */}
      <dialog
        ref={cascadeDlgRef}
        class="hs-dialog"
        aria-labelledby="hs-cascade-title"
        onCancel={(e) => {
          e.preventDefault();
          setCascadeDialogOpen(false);
        }}
      >
        <div class="hs-dialog-head">
          <h2 id="hs-cascade-title" class="hs-section-title">
            Random cascade
          </h2>
          <button
            type="button"
            class="hs-btn hs-btn-quiet hs-btn-icon"
            aria-label="Dismiss"
            onClick={() => setCascadeDialogOpen(false)}
          >
            ×
          </button>
        </div>
        <div class="hs-dialog-body hs-col">
          <p class="hs-label hs-m-0">
            Injects deterministic unscripted hardware faults from any seed, then runs the certified min-cost flow solver.
          </p>
          <div class="hs-grid-2">
            <div class="hs-col-tight">
              <label for="hs-cascade-seed" class="hs-label">
                Seed
              </label>
              <input
                id="hs-cascade-seed"
                type="text"
                class="hs-input hs-id"
                value={cascadeSeed}
                onInput={(e) => setCascadeSeed((e.currentTarget as HTMLInputElement).value)}
              />
            </div>
            <div class="hs-col-tight">
              <label for="hs-cascade-count" class="hs-label">
                Number of faults (8–20)
              </label>
              <input
                id="hs-cascade-count"
                type="number"
                min={8}
                max={20}
                class="hs-input hs-id"
                value={cascadeCount}
                onInput={(e) => setCascadeCount((e.currentTarget as HTMLInputElement).value)}
              />
            </div>
          </div>
          <div class="hs-row-between hs-mt-2">
            <button type="button" class="hs-btn hs-btn-quiet" onClick={() => setCascadeDialogOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              class="hs-btn hs-btn-primary"
              disabled={runningCascade || !bootstrap?.permissions?.EDIT_ISSUES}
              onClick={() => void onRunCascade()}
              data-testid="btn-run-cascade"
            >
              {runningCascade ? 'Generating cascade…' : 'Generate cascade'}
            </button>
          </div>
        </div>
      </dialog>

      <ShortcutDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}
