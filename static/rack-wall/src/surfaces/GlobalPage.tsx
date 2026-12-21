/**
 * HOTSWAP-THERMAL Global Page (`jira:globalPage` — `rack-wall-page`, `05` §6.0–§6.4 & §6.11).
 *
 * Implements the complete Drawing-Set fixed non-occluding grid:
 * - Masthead (52 px): Title block (`HALL · REV · PLAN SHA8 · SHEET n/5`), 5 sheet tabs, `/` search, capability pills
 * - Architectural KPI Ledger Strip (~64 px): all 6 SSOT KPIs + Spare-Nodes toggle + INV-15 popovers + 600ms causality leader
 * - Command Tab Stage + Push Right Drawer (420 px, never floats over GPUs):
 *   60fps Rack Wall, Hall Tilt (`t`), Filter Bar, Random Cascade toolbar, Slot Inspector, Solve Plan, Dual Certificate Drawer
 * - Bottom Event Ticker (28 px): last 20 realtime hints with measured `hint X ms` latency + Bay Quarantine toast
 */
import '../../../shared/zodJitless';
import type { ComponentType } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { CoolingClass, DriftVerdict, FaultAxis, LotStatus, SlotState, SpareCapMode } from '../../../../src/contracts/enums';
import type { ExplainSpec } from '../../../../src/core/explain';
import { formatCents, formatCentsPerHr } from '../../../../src/core/explain';
import type {
  BootstrapResponse,
  HallViewResponse,
  RunCascadeResponse,
  SlotDetailResponse,
  SolvePlanResponse,
  TabShellProps,
} from '../../../shared/apiTypes';
import {
  createClientRequestId,
  formatSlotHash,
  invokeResolver,
  parseSlotFromHash,
  setWindowTitleSafe,
  type BridgeHistoryLike,
  type CspViolationRecord,
} from '../../../shared/bridge';
import { ExplainPopover } from '../../../shared/ExplainPopover';
import { StateGlyphSvg } from '../../../shared/glyphs';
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

type SheetTabId = 'COMMAND' | 'WAVES' | 'RMA' | 'LOGDRIFT' | 'MCP';
type DrawerMode = 'NONE' | 'SLOT' | 'PLAN' | 'CERT';

const TABS: ReadonlyArray<{ id: SheetTabId; label: string; sheet: string }> = [
  { id: 'COMMAND', label: 'Command', sheet: '1/5' },
  { id: 'WAVES', label: 'Waves & Custody', sheet: '2/5' },
  { id: 'RMA', label: 'RMA & Lots', sheet: '3/5' },
  { id: 'LOGDRIFT', label: 'Log Drop & Drift', sheet: '4/5' },
  { id: 'MCP', label: 'MCP & Captain', sheet: '5/5' },
];

export interface GlobalPageProps {
  history: BridgeHistoryLike | null;
  cspViolations: readonly CspViolationRecord[];
  /** Optional realtime transport injection for deterministic DOM/realtime tests */
  realtimeTransport?: RealtimeTransportPort;
}

export default function GlobalPage({ history, cspViolations, realtimeTransport }: GlobalPageProps) {
  const [activeTab, setActiveTab] = useState<SheetTabId>('COMMAND');
  const [lazyTabComp, setLazyTabComp] = useState<ComponentType<TabShellProps> | null>(null);

  const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
  const [hallView, setHallView] = useState<HallViewResponse | null>(null);
  const [activeHall, setActiveHall] = useState('H1');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Command Tab interactive state
  const [filters, setFilters] = useState<RackWallFilters>(DEFAULT_FILTERS);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [multiSelected, setMultiSelected] = useState<Set<number>>(() => new Set());
  const [drawerMode, setDrawerMode] = useState<DrawerMode>('NONE');
  const [slotDetail, setSlotDetail] = useState<SlotDetailResponse | null>(null);
  const [slotLoading, setSlotLoading] = useState(false);
  const [slotError, setSlotError] = useState<string | null>(null);

  // Plan, Arrows, Tilt & Random Cascade
  const [plan, setPlan] = useState<SolvePlanResponse | null>(null);
  const [solving, setSolving] = useState(false);
  const [arrowMode, setArrowMode] = useState<ArrowMode>('OPTIMAL');
  const [tilted, setTilted] = useState(false);
  const [cascadeSeed, setCascadeSeed] = useState('20261222');
  const [cascadeCount, setCascadeCount] = useState('12');
  const [activeCascadeSeed, setActiveCascadeSeed] = useState<number | null>(null);
  const [runningCascade, setRunningCascade] = useState(false);

  // Search `/`, Shortcuts `?`, Realtime Ticker & Causality Leader
  const [searchQuery, setSearchQuery] = useState('');
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [flyToTarget, setFlyToTarget] = useState<{ index: number; seq: number } | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [rtMode, setRtMode] = useState<RealtimeMode>('CONNECTING');
  const [ticker, setTicker] = useState<MeasuredHint[]>([]);
  const [pulses, setPulses] = useState<ActiveCellPulse[]>([]);
  const [verifiedIndices, setVerifiedIndices] = useState<Set<number>>(() => new Set());
  const [bayToast, setBayToast] = useState<{ slotPath: string; message: string } | null>(null);
  const [causalityLine, setCausalityLine] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [logBeamLine, setLogBeamLine] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [logCommitNotice, setLogCommitNotice] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const kpiCapRef = useRef<HTMLDivElement>(null);
  const cellScreenCoordRef = useRef<((idx: number) => { x: number; y: number } | null) | null>(null);
  const flySeqRef = useRef(1);
  const slotReqSeqRef = useRef(0);
  const spareModeSeqRef = useRef(0);
  const lastHistorySlotRef = useRef<string | null>(null);

  const model = useMemo(() => (hallView ? decodeHallViewCells(hallView) : null), [hallView]);
  const modelRef = useRef(model);
  modelRef.current = model;

  const triggerFlyTo = useCallback((idx: number) => {
    flySeqRef.current += 1;
    setFlyToTarget({ index: idx, seq: flySeqRef.current });
  }, []);

  // Update SPA document title on tab switch (Modern Web Guidance accessibility)
  useEffect(() => {
    const tabMeta = TABS.find((t) => t.id === activeTab);
    setWindowTitleSafe(`${tabMeta?.label ?? 'Command'} | HOTSWAP-THERMAL`);
  }, [activeTab]);

  // Lazy-load secondary sheet tabs (`tab-waves`, `tab-rma`, `tab-logdrift`, `tab-mcp`)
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
              : await import('../tabs/McpCaptainTab');
      if (!cancelled) setLazyTabComp(() => mod.default);
    };
    void loadTab();
    return () => {
      cancelled = true;
    };
  }, [activeTab]);

  // Trigger 600 ms Hairline Causality Leader from KPI cell to causing GPU cell (`UI-D6` Beat 5)
  const flashCausalityLeader = useCallback((targetSlotIndex: number) => {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const kpiRect = kpiCapRef.current?.getBoundingClientRect();
    const cellPt = cellScreenCoordRef.current?.(targetSlotIndex);
    if (!kpiRect || !cellPt) return;
    setCausalityLine({
      x0: kpiRect.left + kpiRect.width * 0.35,
      y0: kpiRect.bottom,
      x1: cellPt.x,
      y1: cellPt.y,
    });
    window.setTimeout(() => setCausalityLine(null), 600);
  }, []);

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
    // M4: Honor non-default hall prefix in initial deep link (`#slot=H2.C1...`) before first fetch
    const initialHash = history?.location.hash ?? (typeof window !== 'undefined' ? window.location.hash : '');
    const deepSlot = parseSlotFromHash(initialHash);
    const targetHall = deepSlot ? (deepSlot.split('.')[0] || 'H1') : 'H1';
    void fetchData(targetHall);
  }, []);

  // Load slot details when a slot is selected (monotonic guard prevents stale overwrite)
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
      if (reqId === slotReqSeqRef.current) {
        setSlotLoading(false);
      }
    }
  }, []);

  // Select a GPU cell, sync shareable `#slot=...` via `view.createHistory()`, and open Push Drawer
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

  // Close SlotDrawer cleanly and clear `#slot=...` hash (`M4`)
  const closeDrawer = useCallback(() => {
    setDrawerMode('NONE');
    if (history) {
      history.replace('#');
    }
  }, [history]);

  // UI-D6 Beat 1: Commit log -> switch to Command wall + 1 px beam landing on affected cell + pulse
  const handleLogCommitted = useCallback(
    (slotPaths: string[], ignoredCount: number) => {
      setActiveTab('COMMAND');
      void fetchData(activeHall);
      if (ignoredCount > 0) {
        setLogCommitNotice(
          `Committed log signals to Rack Wall (${ignoredCount} app-class XID row(s) struck through — zero hardware action).`,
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
          if (idx !== undefined) {
            beamPulses.push({ slotIndex: idx, startedAtMs: now, kind: 'FAULT' });
          }
        }
        if (beamPulses.length > 0) {
          const primaryIdx = beamPulses[0]!.slotIndex;
          setPulses(beamPulses);
          triggerFlyTo(primaryIdx);
          selectSlotIndex(primaryIdx, false, true);
          if (typeof window !== 'undefined' && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            const pt = cellScreenCoordRef.current?.(primaryIdx);
            if (pt) {
              setLogBeamLine({ x0: 320, y0: 52, x1: pt.x, y1: pt.y });
              window.setTimeout(() => setLogBeamLine(null), 600);
            }
          }
        }
      }, 60);
    },
    [activeHall, fetchData, triggerFlyTo, selectSlotIndex],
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

  // Restore deep-linked `#slot=...` on load AND listen to Back/Forward history navigation (`UI-D8`, `M4`)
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

  // Wire `@forge/realtime` fleet hint client (`05` §6.11, `T-RT-01..05`, `B2`: uses `modelRef` & clears `verifiedIndices` on `WAVE_CLOSED`)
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
        if (hasWaveClosed) {
          // UI-D4: VERIFIED green shows for wave duration, then settles back to quiet graphite
          setVerifiedIndices(new Set());
        }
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
  }, [bootstrap?.configured, activeHall, realtimeTransport]);

  // Toggle Spare Capacity Mode (`HARD_STALL` | `CHECKPOINT_RESTART`) persisted in KVS (`05` §6.2)
  const onSpareModeChange = async (mode: SpareCapMode) => {
    if (!bootstrap || bootstrap.spareCapMode === mode) return;
    const reqId = ++spareModeSeqRef.current;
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
    }
  };

  // Solve optimal swap wave (`s` shortcut or toolbar button)
  const runSolve = useCallback(
    async (scopePath?: string) => {
      setSolving(true);
      setLoadError(null);
      try {
        const res = await invokeResolver<SolvePlanResponse>('solve', {
          ...(scopePath ? { scopePath } : {}),
          mode: bootstrap?.spareCapMode ?? 'HARD_STALL',
        });
        setPlan(res);
        setArrowMode('BOTH');
        setDrawerMode('PLAN');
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
    [bootstrap?.spareCapMode, model, flashCausalityLeader],
  );

  // Random Cascade (`05` §6.4: seed + count 8..20 + Generate)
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
      await fetchData(activeHall);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningCascade(false);
    }
  };

  // Search `/` by slot path or serial suffix -> 400 ms fly-to + select (`05` §6.3)
  const onSearchSubmit = (e: Event) => {
    e.preventDefault();
    if (!model) return;
    const q = searchQuery.trim().toUpperCase();
    if (!q) return;
    const exact = model.slotIndexByPath.get(q);
    let found = exact !== undefined ? exact : -1;
    if (found < 0) {
      found = model.cells.findIndex(
        (c) =>
          c.slotPath.toUpperCase().includes(q) ||
          (c.serialSuffix && q.endsWith(c.serialSuffix.toUpperCase())) ||
          (c.serialSuffix && c.serialSuffix.toUpperCase().includes(q)),
      );
    }
    if (found >= 0) {
      setSearchNotice(null);
      setActiveTab('COMMAND');
      triggerFlyTo(found);
      selectSlotIndex(found, false, true);
    } else {
      setSearchNotice(`No slot/serial suffix matching "${q}" in hall ${model.hall}`);
    }
  };

  // Global Keyboard Map (`Arrows`, `Enter`, `Esc`, `/`, `s`, `g`, `t`, `c`, `?` — `05` §6.3, `T-UX-02`, `B5`)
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
        if (shortcutsOpen) {
          setShortcutsOpen(false);
        } else if (tilted) {
          setTilted(false);
        } else if (drawerMode !== 'NONE') {
          closeDrawer();
        }
        return;
      }

      if (inInput) return;
      if (document.querySelector('dialog[open]') && ev.key !== '?') return;

      if (ev.key === '/') {
        ev.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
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
        ev.preventDefault();
        setArrowMode((prev) => (prev === 'GREEDY' ? 'OPTIMAL' : prev === 'OPTIMAL' ? 'BOTH' : 'GREEDY'));
      } else if (ev.key === 't' || ev.key === 'T') {
        ev.preventDefault();
        setTilted((prev) => !prev);
      } else if (ev.key === 'c' || ev.key === 'C') {
        if (plan?.waveId && plan.certificate?.certSha256) {
          ev.preventDefault();
          setDrawerMode('CERT');
        }
      } else if (ev.key === 'Enter' && selectedIndex >= 0 && !isInteractiveEl(target)) {
        // B5: Never hijack native Enter activation on focused buttons, links, tabs, or gridcells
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
  }, [activeTab, model, selectedIndex, drawerMode, tilted, shortcutsOpen, plan, runSolve, selectSlotIndex, closeDrawer]);

  const kpi = bootstrap?.kpi;
  const openFaultsTotal = kpi
    ? Object.values(kpi.openFaultsByAxis).reduce((a, b) => a + b, 0)
    : 0;

  const activeSheetMeta = TABS.find((t) => t.id === activeTab) ?? TABS[0]!;
  const planSha8 = plan?.certificate?.certSha256.slice(0, 8) ?? '--------';

  // Fallback ExplainSpecs for KPIs that don't ship a full precomputed ExplainSpec from backend
  const openFaultsExplain: ExplainSpec = useMemo(
    () => ({
      metricId: 'open_faults',
      title: 'Open Hardware Faults by Axis',
      displayValue: `${openFaultsTotal} active faulted/warn slots`,
      formula: 'COUNT(DISTINCT slot_path) WHERE slot_state IN (FAULTED, SWAP_IN_PROGRESS, WARN) GROUP BY fault_axis',
      inputs: [
        { label: 'CARD_HW', value: kpi?.openFaultsByAxis.CARD_HW ?? 0 },
        { label: 'SLOT_HW', value: kpi?.openFaultsByAxis.SLOT_HW ?? 0 },
        { label: 'UNMAPPED', value: kpi?.openFaultsByAxis.UNMAPPED ?? 0 },
      ],
      intermediates: [],
      assumptions: ['App-class XIDs (13/31/43) are excluded because they never alter hardware state (INV-06).'],
    }),
    [kpi, openFaultsTotal],
  );

  const baysExplain: ExplainSpec = useMemo(
    () => ({
      metricId: 'bays_quarantined',
      title: 'Bays Quarantined (Bad-Bay)',
      displayValue: `${kpi?.baysQuarantined ?? 0} bays`,
      formula: 'COUNT(*) FROM topo_slot WHERE bay_state = QUARANTINED (triggered when distinct failing serials D >= 2 in 30d)',
      inputs: [{ label: 'Quarantined Bays', value: kpi?.baysQuarantined ?? 0 }],
      intermediates: [],
      assumptions: ['Quarantined bays are withheld from automated spare swaps until human inspection clears them.'],
    }),
    [kpi],
  );

  const lotsExplain: ExplainSpec = useMemo(
    () => ({
      metricId: 'lots_on_hold',
      title: 'Manufacturing Lots on Hold',
      displayValue: `${kpi?.lotsOnHold ?? 0} quarantined lots`,
      formula: 'Beta-Binomial posterior (α0=0.5, β0=66.0); QUARANTINED when P(p > θ | data) > 0.99 and n_eff >= 10',
      inputs: [{ label: 'Lots Quarantined', value: kpi?.lotsOnHold ?? 0 }],
      intermediates: [],
      assumptions: ['Spares from quarantined lots are excluded from MCF planning unless overridden by an admin.'],
    }),
    [kpi],
  );

  const netboxExplain: ExplainSpec = useMemo(
    () => ({
      metricId: 'netbox_pending',
      title: 'NetBox Pending Deltas',
      displayValue: `${kpi?.netboxPending ?? 0} deltas`,
      formula: 'COUNT(*) FROM netbox_delta WHERE ack_state IN (PENDING, PUBLISHED)',
      inputs: [{ label: 'Unacknowledged Deltas', value: kpi?.netboxPending ?? 0 }],
      intermediates: [],
      assumptions: ['Published zero-egress via signed Jira issue properties and pulled by netbox-sync-agent.'],
    }),
    [kpi],
  );

  const selectedSlotPath =
    model && selectedIndex >= 0 && selectedIndex < model.slotCount
      ? model.cells[selectedIndex]!.slotPath
      : '';
  const multiSelectedPaths = useMemo(() => {
    if (!model) return [];
    return [...multiSelected].map((i) => model.cells[i]?.slotPath).filter((s): s is string => Boolean(s));
  }, [model, multiSelected]);

  const filterCounts = useMemo(() => {
    if (!model) {
      return {
        faulted: 0,
        warn: 0,
        swap: 0,
        bay: 0,
        liquid: 0,
        air: 0,
        drift: 0,
      };
    }
    let faulted = 0;
    let warn = 0;
    let swap = 0;
    let bay = 0;
    let liquid = 0;
    let air = 0;
    let drift = 0;
    for (const c of model.cells) {
      if (c.slotState === 'FAULTED') faulted++;
      if (c.slotState === 'WARN') warn++;
      if (c.slotState === 'SWAP_IN_PROGRESS') swap++;
      if (c.bayState !== 'OK') bay++;
      if (c.cooling === 'LIQUID_CDU') liquid++;
      else air++;
      if (c.hasDrift) drift++;
    }
    return { faulted, warn, swap, bay, liquid, air, drift };
  }, [model]);

  return (
    <div class="hs-shell" data-testid="global-page-shell">
      <a href="#hs-main-stage" class="hs-skip-link visually-hidden">
        Skip to Rack Wall stage
      </a>

      {/* 1. MASTHEAD (52 px Drafting Title Block + 5 Sheet Tabs + `/` Search + Capability Pills) */}
      <header class="hs-masthead">
        <div class="hs-title-block">
          <h1 class="hs-wordmark">HOTSWAP-THERMAL</h1>
          <div class="hs-sheet-stamp" data-testid="drawing-title-block">
            <span>HALL {activeHall}</span>
            <span>REV {hallView ? String(hallView.version % 10000).padStart(4, '0') : '0000'}</span>
            <span>PLAN {planSha8}</span>
            <span>SHEET {activeSheetMeta.sheet}</span>
          </div>
        </div>

        <nav class="hs-tabs" role="tablist" aria-label="Operations sheets">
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
        </nav>

        <div class="hs-masthead-right">
          <form class="hs-search-form" onSubmit={onSearchSubmit} role="search" aria-label="Search slot or serial">
            <label for="hs-global-search" class="visually-hidden">
              Search GPU serial or slot path
            </label>
            <input
              ref={searchInputRef}
              id="hs-global-search"
              type="search"
              class="hs-input hs-search-box"
              value={searchQuery}
              placeholder="/ Slot or serial…"
              onInput={(e) => setSearchQuery((e.currentTarget as HTMLInputElement).value)}
            />
            <button type="submit" class="hs-btn" style={{ minBlockSize: '26px', padding: '2px 7px' }} data-testid="btn-search-go">
              Go
            </button>
          </form>

          <div class="hs-cap-strip" aria-label="Platform capabilities">
            <span class={`hs-chip ${bootstrap?.configured ? 'hs-chip-ok' : 'hs-chip-warn'}`}>SQL</span>
            <span
              class={`hs-chip ${rtMode === 'LIVE' ? 'hs-chip-ok' : 'hs-chip-warn'}`}
              data-testid="cap-realtime-chip"
            >
              {rtMode === 'POLLING' ? 'Realtime: polling' : rtMode === 'LIVE' ? 'RT' : 'RT…'}
            </span>
            <span class={`hs-chip ${bootstrap?.capabilities?.llmAvailable ? 'hs-chip-ok' : ''}`}>LLM</span>
            <span class={`hs-chip ${bootstrap?.capabilities?.mcpActive ? 'hs-chip-ok' : ''}`}>MCP</span>
            <span class={`hs-chip ${bootstrap?.jsmAvailable ? 'hs-chip-ok' : ''}`}>JSM</span>
            {cspViolations.length > 0 && (
              <span class="hs-csp-chip" role="alert" data-testid="csp-violation-chip">
                CSP:{cspViolations.length}
              </span>
            )}
          </div>
        </div>
      </header>

      {/* 2. ARCHITECTURAL KPI LEDGER STRIP (~64 px, all 6 SSOT KPIs + INV-15 Popovers + Spare-Nodes toggle) */}
      <section class="hs-kpi-ledger" aria-label="Fleet telemetry KPIs">
        {/* KPI 1: Capacity Offline Until Healthy + Spare Nodes Mode Segmented Toggle */}
        <div ref={kpiCapRef} class="hs-kpi-cell" data-testid="kpi-capacity-offline">
          <div class="hs-kpi-head">
            <span class="hs-meta">CAPACITY OFFLINE UNTIL HEALTHY</span>
            {kpi?.capacityOfflineExplain && (
              <ExplainPopover spec={kpi.capacityOfflineExplain} buttonLabel="How Capacity Offline is computed" />
            )}
          </div>
          <div class="hs-kpi-value-row">
            <span class="hs-num-hero" style={{ color: 'var(--hs-fault)' }} data-testid="kpi-capacity-value">
              {kpi ? formatCentsPerHr(kpi.capacityOfflineRateCentsHr) : '—'}
            </span>
            {kpi && bootstrap?.spareCapMode === 'CHECKPOINT_RESTART' && kpi.capacityOfflineOneTimeCents > 0 && (
              <span class="hs-kpi-sub">+{formatCents(kpi.capacityOfflineOneTimeCents)} 1x</span>
            )}
            <div class="hs-seg" role="group" aria-label="Spare nodes capacity mode">
              <button
                type="button"
                class="hs-seg-btn"
                aria-pressed={bootstrap?.spareCapMode !== 'CHECKPOINT_RESTART' ? 'true' : 'false'}
                onClick={() => void onSpareModeChange('HARD_STALL')}
              >
                None (Hard Stall)
              </button>
              <button
                type="button"
                class="hs-seg-btn"
                aria-pressed={bootstrap?.spareCapMode === 'CHECKPOINT_RESTART' ? 'true' : 'false'}
                onClick={() => void onSpareModeChange('CHECKPOINT_RESTART')}
              >
                Available (Ckpt)
              </button>
            </div>
          </div>
        </div>

        {/* KPI 2: Open Faults (by axis) */}
        <div class="hs-kpi-cell">
          <div class="hs-kpi-head">
            <span class="hs-meta">OPEN FAULTS</span>
            <ExplainPopover spec={openFaultsExplain} buttonLabel="How Open Faults is computed" />
          </div>
          <div class="hs-kpi-value-row">
            <span class="hs-num-hero">{openFaultsTotal}</span>
            <span class="hs-kpi-sub">
              C:{kpi?.openFaultsByAxis.CARD_HW ?? 0} · S:{kpi?.openFaultsByAxis.SLOT_HW ?? 0} · U:
              {kpi?.openFaultsByAxis.UNMAPPED ?? 0}
            </span>
          </div>
        </div>

        {/* KPI 3: Bays Quarantined */}
        <div class="hs-kpi-cell">
          <div class="hs-kpi-head">
            <span class="hs-meta">BAYS QUARANTINED</span>
            <ExplainPopover spec={baysExplain} buttonLabel="How Bays Quarantined is computed" />
          </div>
          <div class="hs-kpi-value-row">
            <span class="hs-num-hero" style={{ color: (kpi?.baysQuarantined ?? 0) > 0 ? 'var(--hs-bay)' : undefined }}>
              {kpi?.baysQuarantined ?? 0}
            </span>
            <span class="hs-kpi-sub">D ≥ 2 / 30d</span>
          </div>
        </div>

        {/* KPI 4: Spare Cover Days per SKU (<7d amber, <3d red) */}
        <div class="hs-kpi-cell">
          <div class="hs-kpi-head">
            <span class="hs-meta">SPARE COVER DAYS</span>
            {kpi?.spareCover[0] && (
              <ExplainPopover spec={kpi.spareCover[0].explain} buttonLabel="How Spare Cover Days is computed" />
            )}
          </div>
          <div class="hs-cover-list">
            {(kpi?.spareCover ?? []).map((sc) => {
              const shortSku = sc.sku.split('-')[0] ?? sc.sku;
              const sev =
                sc.coverDays !== null && sc.coverDays < 3
                  ? 'crit'
                  : sc.coverDays !== null && sc.coverDays < 7
                    ? 'warn'
                    : 'ok';
              return (
                <span key={sc.sku} class="hs-cover-pill" data-severity={sev}>
                  {shortSku} {sc.coverDays !== null ? `${Math.round(sc.coverDays)}d` : '∞'}
                </span>
              );
            })}
          </div>
        </div>

        {/* KPI 5: Lots on Hold */}
        <div class="hs-kpi-cell">
          <div class="hs-kpi-head">
            <span class="hs-meta">LOTS ON HOLD</span>
            <ExplainPopover spec={lotsExplain} buttonLabel="How Lots on Hold is computed" />
          </div>
          <div class="hs-kpi-value-row">
            <span class="hs-num-hero" style={{ color: (kpi?.lotsOnHold ?? 0) > 0 ? 'var(--hs-warn)' : undefined }}>
              {kpi?.lotsOnHold ?? 0}
            </span>
            <span class="hs-kpi-sub">β-Binomial</span>
          </div>
        </div>

        {/* KPI 6: NetBox Pending */}
        <div class="hs-kpi-cell">
          <div class="hs-kpi-head">
            <span class="hs-meta">NETBOX PENDING</span>
            <ExplainPopover spec={netboxExplain} buttonLabel="How NetBox Pending is computed" />
          </div>
          <div class="hs-kpi-value-row">
            <span class="hs-num-hero">{kpi?.netboxPending ?? 0}</span>
            <span class="hs-kpi-sub">Zero-egress</span>
          </div>
        </div>
      </section>

      {/* 3. MAIN STAGE + PUSH RIGHT DRAWER (`420 px`, ZERO FLOATING OCCLUSION) */}
      <main
        id="hs-main-stage"
        tabIndex={-1}
        class="hs-workspace"
        data-drawer-open={activeTab === 'COMMAND' && drawerMode !== 'NONE' ? 'true' : 'false'}
      >
        <div class="hs-stage-col">
          {bayToast && (
            <div class="hs-toast-bar" role="status">
              <span>
                <StateGlyphSvg kind="BAY_SLASH" size={12} color="var(--hs-bay)" /> {bayToast.message}
              </span>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  class="hs-btn hs-btn-primary"
                  onClick={() => {
                    const idx = model?.slotIndexByPath.get(bayToast.slotPath);
                    if (idx !== undefined) {
                      triggerFlyTo(idx);
                      selectSlotIndex(idx, false, true);
                    }
                    setBayToast(null);
                  }}
                >
                  View bay
                </button>
                <button type="button" class="hs-btn hs-btn-icon" onClick={() => setBayToast(null)}>
                  ×
                </button>
              </div>
            </div>
          )}

          {loadError && (
            <div class="hs-toast-bar" style={{ borderColor: 'var(--hs-fault)' }} role="alert">
              <span style={{ color: 'var(--hs-fault)' }}>{loadError}</span>
              <button type="button" class="hs-btn" onClick={() => void fetchData(activeHall)}>
                Retry
              </button>
            </div>
          )}

          {searchNotice && (
            <div class="hs-toast-bar" style={{ borderColor: 'var(--hs-warn)' }} role="status">
              <span class="hs-meta">{searchNotice}</span>
              <button type="button" class="hs-btn hs-btn-icon" onClick={() => setSearchNotice(null)}>
                ×
              </button>
            </div>
          )}

          {logCommitNotice && (
            <div class="hs-toast-bar" style={{ borderColor: 'var(--hs-bay)' }} role="status">
              <span class="hs-meta">{logCommitNotice}</span>
              <button type="button" class="hs-btn hs-btn-icon" onClick={() => setLogCommitNotice(null)}>
                ×
              </button>
            </div>
          )}

          {loading ? (
            <div class="hs-panel-surface">
              <div class="hs-meta">Initializing HOTSWAP-THERMAL fleet state…</div>
            </div>
          ) : loadError && !bootstrap ? (
            <div class="hs-panel-surface">
              <div class="hs-banner">
                <div>
                  <div class="hs-meta">BOOTSTRAP FAILED</div>
                  <div style={{ fontSize: '14px', fontWeight: 600 }}>
                    Unable to load fleet state from Forge backend. Retry or verify Jira Settings (gear icon) → Apps → HOTSWAP-THERMAL Setup.
                  </div>
                </div>
                <button type="button" class="hs-btn hs-btn-primary" onClick={() => void fetchData(activeHall)}>
                  Retry Bootstrap
                </button>
              </div>
            </div>
          ) : !bootstrap?.configured ? (
            <div class="hs-panel-surface">
              <div class="hs-banner">
                <div>
                  <div class="hs-meta">SETUP REQUIRED</div>
                  <div style={{ fontSize: '14px', fontWeight: 600 }}>
                    Open Jira Settings (gear icon) → Apps → HOTSWAP-THERMAL Setup to configure Ops Project, Keys, and Seed the 2,048-GPU Hall.
                  </div>
                </div>
                <button type="button" class="hs-btn hs-btn-primary" onClick={() => void fetchData(activeHall)}>
                  Re-check Setup
                </button>
              </div>
            </div>
          ) : activeTab === 'COMMAND' && model ? (
            <>
              {/* Command Action Toolbar (Solve, Arrows, Hall Tilt, Cert, Random Cascade, `?`) */}
              <div class="hs-cmd-toolbar">
                <div class="hs-cmd-group">
                  <button
                    type="button"
                    class="hs-btn hs-btn-primary"
                    disabled={solving}
                    onClick={() => void runSolve()}
                    data-testid="btn-solve"
                  >
                    {solving ? 'Solving…' : 'Solve (S)'}
                  </button>

                  <div class="hs-seg" role="group" aria-label="Assignment arrow mode">
                    {(['GREEDY', 'OPTIMAL', 'BOTH'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        class="hs-seg-btn"
                        aria-pressed={arrowMode === m ? 'true' : 'false'}
                        onClick={() => setArrowMode(m)}
                      >
                        {m}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    class={`hs-btn ${tilted ? 'hs-btn-active' : ''}`}
                    aria-pressed={tilted ? 'true' : 'false'}
                    onClick={() => setTilted((prev) => !prev)}
                    data-testid="btn-hall-tilt"
                  >
                    {tilted ? 'Tilt ON (T)' : 'Hall Tilt (T)'}
                  </button>

                  {plan?.waveId && plan.certificate && (
                    <button
                      type="button"
                      class={`hs-btn ${drawerMode === 'CERT' ? 'hs-btn-active' : ''}`}
                      onClick={() => setDrawerMode('CERT')}
                      data-testid="btn-open-cert"
                    >
                      Certificate (C)
                    </button>
                  )}

                  {bootstrap.halls && bootstrap.halls.length > 1 && (
                    <select
                      aria-label="Select hall"
                      class="hs-input"
                      value={activeHall}
                      onChange={(e) => void fetchData((e.currentTarget as HTMLSelectElement).value)}
                    >
                      {bootstrap.halls.map((h) => (
                        <option key={h} value={h}>
                          Hall {h}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {/* Random Cascade Unscripted Toolbar (`05` §6.4: seed + count 8..20 + Generate) */}
                <div class="hs-cmd-group">
                  <label for="hs-cascade-seed" class="hs-meta">
                    SEED
                  </label>
                  <input
                    id="hs-cascade-seed"
                    type="text"
                    class="hs-input"
                    style={{ width: '88px' }}
                    value={cascadeSeed}
                    onInput={(e) => setCascadeSeed((e.currentTarget as HTMLInputElement).value)}
                  />
                  <label for="hs-cascade-count" class="hs-meta">
                    N
                  </label>
                  <input
                    id="hs-cascade-count"
                    type="number"
                    min={8}
                    max={20}
                    class="hs-input"
                    style={{ width: '52px' }}
                    value={cascadeCount}
                    onInput={(e) => setCascadeCount((e.currentTarget as HTMLInputElement).value)}
                  />
                  <button
                    type="button"
                    class="hs-btn"
                    disabled={runningCascade || !bootstrap.permissions?.EDIT_ISSUES}
                    onClick={() => void onRunCascade()}
                    data-testid="btn-run-cascade"
                  >
                    {runningCascade ? 'Generating…' : 'Generate Cascade'}
                  </button>
                  {activeCascadeSeed !== null && (
                    <span class="hs-chip hs-chip-opt" data-testid="active-cascade-seed">
                      SEED {activeCascadeSeed}
                    </span>
                  )}
                  <button
                    type="button"
                    class="hs-btn hs-btn-icon"
                    aria-label="Keyboard shortcuts"
                    onClick={() => setShortcutsOpen(true)}
                  >
                    ?
                  </button>
                </div>
              </div>

              {/* Filter Bar: State, Axis, SKU, Cooling, Lot Status, Job Domain, Drift Verdict (`05` §6.3) */}
              <div class="hs-filter-bar" role="toolbar" aria-label="Rack Wall filters">
                <button
                  type="button"
                  class="hs-filter-chip"
                  aria-pressed={filters.slotState === 'FAULTED' ? 'true' : 'false'}
                  onClick={() =>
                    setFilters((f) => ({ ...f, slotState: f.slotState === 'FAULTED' ? 'ALL' : 'FAULTED' }))
                  }
                >
                  <StateGlyphSvg kind="FAULT_X" size={10} color="var(--hs-fault)" /> Faulted
                  <span class="hs-filter-count">{filterCounts.faulted}</span>
                </button>
                <button
                  type="button"
                  class="hs-filter-chip"
                  aria-pressed={filters.slotState === 'WARN' ? 'true' : 'false'}
                  onClick={() => setFilters((f) => ({ ...f, slotState: f.slotState === 'WARN' ? 'ALL' : 'WARN' }))}
                >
                  <StateGlyphSvg kind="WARN_BANG" size={10} color="var(--hs-warn)" /> Warn
                  <span class="hs-filter-count">{filterCounts.warn}</span>
                </button>
                <button
                  type="button"
                  class="hs-filter-chip"
                  aria-pressed={filters.slotState === 'SWAP_IN_PROGRESS' ? 'true' : 'false'}
                  onClick={() =>
                    setFilters((f) => ({
                      ...f,
                      slotState: f.slotState === 'SWAP_IN_PROGRESS' ? 'ALL' : 'SWAP_IN_PROGRESS',
                    }))
                  }
                >
                  <StateGlyphSvg kind="SWAP_ARROWS" size={10} /> Swap
                  <span class="hs-filter-count">{filterCounts.swap}</span>
                </button>
                <button
                  type="button"
                  class="hs-filter-chip"
                  aria-pressed={filters.bayOnly ? 'true' : 'false'}
                  onClick={() => setFilters((f) => ({ ...f, bayOnly: !f.bayOnly }))}
                >
                  <StateGlyphSvg kind="BAY_SLASH" size={10} color="var(--hs-bay)" /> Bay Quar
                  <span class="hs-filter-count">{filterCounts.bay}</span>
                </button>
                <button
                  type="button"
                  class="hs-filter-chip"
                  aria-pressed={filters.cooling === 'LIQUID_CDU' ? 'true' : 'false'}
                  onClick={() =>
                    setFilters((f) => ({
                      ...f,
                      cooling: f.cooling === 'LIQUID_CDU' ? 'ALL' : 'LIQUID_CDU',
                    }))
                  }
                >
                  Liquid CDU <span class="hs-filter-count">{filterCounts.liquid}</span>
                </button>
                <button
                  type="button"
                  class="hs-filter-chip"
                  aria-pressed={filters.driftOverlay ? 'true' : 'false'}
                  onClick={() => setFilters((f) => ({ ...f, driftOverlay: !f.driftOverlay }))}
                >
                  Drift Overlay <span class="hs-filter-count">{filterCounts.drift}</span>
                </button>

                <select
                  aria-label="Filter by fault axis"
                  class="hs-input"
                  style={{ minBlockSize: '24px', padding: '1px 6px' }}
                  value={filters.axis}
                  onChange={(e) =>
                    setFilters((f) => ({ ...f, axis: (e.currentTarget as HTMLSelectElement).value as FaultAxis | 'ALL' }))
                  }
                >
                  <option value="ALL">Axis: All</option>
                  <option value="CARD_HW">CARD_HW</option>
                  <option value="SLOT_HW">SLOT_HW</option>
                  <option value="APP_IGNORED">APP_IGNORED</option>
                  <option value="UNMAPPED">UNMAPPED</option>
                </select>

                <select
                  aria-label="Filter by SKU"
                  class="hs-input"
                  style={{ minBlockSize: '24px', padding: '1px 6px' }}
                  value={filters.sku}
                  onChange={(e) => setFilters((f) => ({ ...f, sku: (e.currentTarget as HTMLSelectElement).value }))}
                >
                  <option value="ALL">SKU: All</option>
                  {model.skus.map((sku) => (
                    <option key={sku} value={sku}>
                      {sku}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Filter by lot status"
                  class="hs-input"
                  style={{ minBlockSize: '24px', padding: '1px 6px' }}
                  value={filters.lotStatus}
                  onChange={(e) =>
                    setFilters((f) => ({
                      ...f,
                      lotStatus: (e.currentTarget as HTMLSelectElement).value as LotStatus | 'ALL',
                    }))
                  }
                >
                  <option value="ALL">Lot: All</option>
                  <option value="QUARANTINED">Lot Quarantined</option>
                  <option value="WATCH">Lot Watch</option>
                  <option value="OK">Lot OK</option>
                </select>

                <select
                  aria-label="Filter by job domain"
                  class="hs-input"
                  style={{ minBlockSize: '24px', padding: '1px 6px' }}
                  value={filters.domainId}
                  onChange={(e) => setFilters((f) => ({ ...f, domainId: (e.currentTarget as HTMLSelectElement).value }))}
                >
                  <option value="ALL">Job: All</option>
                  {model.domains.filter(Boolean).map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Filter by drift verdict"
                  class="hs-input"
                  style={{ minBlockSize: '24px', padding: '1px 6px' }}
                  value={filters.driftVerdict}
                  onChange={(e) =>
                    setFilters((f) => ({
                      ...f,
                      driftVerdict: (e.currentTarget as HTMLSelectElement).value as DriftVerdict | 'ALL',
                    }))
                  }
                >
                  <option value="ALL">Drift: All</option>
                  <option value="NETBOX_STALE">NETBOX_STALE</option>
                  <option value="UNRECORDED_SWAP">UNRECORDED_SWAP</option>
                  <option value="WALKDOWN_REQ">WALKDOWN_REQ</option>
                  <option value="CONFLICT_3WAY">CONFLICT_3WAY</option>
                  <option value="CONVERGED_UNOBSERVED">CONVERGED_UNOBSERVED</option>
                  <option value="UNVERIFIED_DIVERGENCE">UNVERIFIED_DIVERGENCE</option>
                </select>

                <select
                  aria-label="Filter by cooling"
                  class="hs-input"
                  style={{ minBlockSize: '24px', padding: '1px 6px' }}
                  value={filters.cooling}
                  onChange={(e) =>
                    setFilters((f) => ({
                      ...f,
                      cooling: (e.currentTarget as HTMLSelectElement).value as CoolingClass | 'ALL',
                    }))
                  }
                >
                  <option value="ALL">Cooling: All</option>
                  <option value="AIR">AIR</option>
                  <option value="LIQUID_CDU">LIQUID_CDU</option>
                </select>

                <select
                  aria-label="Filter by slot state"
                  class="hs-input"
                  style={{ minBlockSize: '24px', padding: '1px 6px' }}
                  value={filters.slotState}
                  onChange={(e) =>
                    setFilters((f) => ({
                      ...f,
                      slotState: (e.currentTarget as HTMLSelectElement).value as SlotState | 'ALL',
                    }))
                  }
                >
                  <option value="ALL">State: All</option>
                  <option value="HEALTHY">HEALTHY</option>
                  <option value="WARN">WARN</option>
                  <option value="FAULTED">FAULTED</option>
                  <option value="SWAP_IN_PROGRESS">SWAP_IN_PROGRESS</option>
                  <option value="EMPTY">EMPTY</option>
                </select>

                <button
                  type="button"
                  class="hs-filter-chip"
                  onClick={() => setFilters(DEFAULT_FILTERS)}
                >
                  Reset
                </button>
              </div>

              {/* 60fps Hybrid 2,048-GPU Rack Wall */}
              <RackWall
                model={model}
                filters={filters}
                selectedIndex={selectedIndex}
                multiSelected={multiSelected}
                verifiedIndices={verifiedIndices}
                optimalAssignments={plan?.assignments ?? []}
                greedyAssignments={plan?.greedyAssignments ?? []}
                arrowMode={plan ? arrowMode : 'NONE'}
                tilted={tilted}
                drawerOpen={drawerMode !== 'NONE'}
                pulses={pulses}
                flyToTarget={flyToTarget}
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
          ) : lazyTabComp ? (
            (() => {
              const TabComp = lazyTabComp;
              return (
                <TabComp
                  hall={activeHall}
                  opsProjectKey={bootstrap.opsProjectKey}
                  jsmAvailable={Boolean(bootstrap.jsmAvailable)}
                  canEdit={Boolean(bootstrap.permissions?.EDIT_ISSUES)}
                  isAdmin={Boolean(bootstrap.permissions?.ADMINISTER)}
                  capabilities={bootstrap.capabilities}
                  rtMode={rtMode}
                  onNavigateToSlot={handleNavigateToSlot}
                  onActivateDriftOverlay={handleActivateDriftOverlay}
                  onLogCommitted={handleLogCommitted}
                  onRefreshFleet={() => void fetchData(activeHall)}
                />
              );
            })()
          ) : (
            <div class="hs-panel-surface">
              <span class="hs-meta">Loading sheet…</span>
            </div>
          )}
        </div>

        {/* PUSH RIGHT DRAWER (420 px, never occludes GPU cells — UI-D2) */}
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
            arrowMode={arrowMode}
            tilted={tilted}
            activeCascadeSeed={activeCascadeSeed}
            canEdit={Boolean(bootstrap?.permissions?.EDIT_ISSUES)}
            onArrowModeChange={(m) => setArrowMode(m)}
            onToggleTilt={() => setTilted((prev) => !prev)}
            onOpenCertificate={() => setDrawerMode('CERT')}
            onSelectSlot={(sp) => {
              const idx = model?.slotIndexByPath.get(sp);
              if (idx !== undefined) {
                triggerFlyTo(idx);
                selectSlotIndex(idx, false, true);
              }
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

      {/* 4. BOTTOM EVENT TICKER (28 px, last 20 realtime hints + measured `hint X ms` stamp) */}
      <footer class="hs-ticker" aria-label="Realtime event ticker" data-testid="event-ticker">
        <span style={{ color: 'var(--hs-optimal)', fontWeight: 600 }}>EVENT LOG</span>
        {ticker.length === 0 ? (
          <span style={{ color: 'var(--hs-text-3)' }}>
            Listening on hotswap.v1.fleet · 0 idle rAF frames · Press ? for keyboard map
          </span>
        ) : (
          ticker.map((item) => (
            <span key={item.hint.eventId} class="hs-ticker-item">
              <strong style={{ color: 'var(--hs-text-1)' }}>{item.hint.type}</strong>
              {item.hint.refs.slotPaths?.[0] && <span>{item.hint.refs.slotPaths[0]}</span>}
              {item.hint.refs.waveId && <span>W:{item.hint.refs.waveId.slice(0, 8)}</span>}
              {item.latencyMs !== null && (
                <span style={{ color: 'var(--hs-verified)' }}>hint {item.latencyMs} ms</span>
              )}
            </span>
          ))
        )}
      </footer>

      {/* 600ms KPI Hairline Causality Leader Overlay (UI-D6 Beat 5) */}
      {causalityLine && (
        <svg class="hs-causality-leader" aria-hidden="true">
          <polyline
            points={`${causalityLine.x0},${causalityLine.y0} ${causalityLine.x0},${(causalityLine.y0 + causalityLine.y1) * 0.5} ${causalityLine.x1},${causalityLine.y1}`}
            fill="none"
            stroke="var(--hs-optimal)"
            stroke-width="1"
            stroke-dasharray="4 2"
          />
          <circle cx={causalityLine.x1} cy={causalityLine.y1} r="3.5" fill="var(--hs-optimal)" />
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

      <ShortcutDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}
