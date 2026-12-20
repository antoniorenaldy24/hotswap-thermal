/**
 * Engine 6 — Streaming O(n) 3-Way Sorted-Merge Drift Reconciler (`03_CORE_ENGINES.md` §4.6, T-DRIFT-01..08).
 *
 * Streams `L` (Ledger `topo_slot`), `N` (NetBox snapshot), and `T` (Telemetry snapshot) sorted in
 * strict ASCII byte order of `slotPath`, running in O(|L| + |N| + |T|) time and O(1) working memory.
 */
import type { DriftVerdict, SlotState } from '../contracts/enums';
import { compareAscii } from './ports';

export interface LedgerDriftRow {
  slotPath: string;
  installedSn: string | null;
  slotState: SlotState;
}

export interface SnapshotDriftRow {
  slotPath: string;
  serial: string | null;
  extId?: number | null;
  extSelector?: string | null;
}

export interface DriftFindingRecord {
  slotPath: string;
  ledgerSn: string | null;
  netboxSn: string | null;
  telemetrySn: string | null;
  tCovered: boolean;
  slotState: SlotState | null;
  verdict: DriftVerdict;
  netboxExtId: number | null;
  netboxExtSelector: string | null;
}

export interface ReconcileProposalMove {
  serial: string;
  fromLoc: string | null; // null if unknown serial -> GENESIS on approval
  toLoc: string;
}

export interface ReconcileProposal {
  slotPath: string;
  fromSerial: string | null;
  toSerial: string | null;
  homeCageId: string;
  requiresHumanApproval: true;
  requiredPermission: 'EDIT_ISSUES';
  moves: ReconcileProposalMove[];
}

/**
 * Exact 8-verdict top-down classification table (`03_CORE_ENGINES.md` §4.6).
 * `null` (`∅`) participates in equality identically to any serial value.
 */
export function classifyDriftVerdict(params: {
  ledgerSn: string | null;
  netboxSn: string | null;
  telemetrySn: string | null;
  tCovered: boolean;
  slotState: SlotState | null;
}): DriftVerdict {
  const { ledgerSn: l, netboxSn: n, telemetrySn: t, tCovered, slotState } = params;

  if (slotState === 'SWAP_IN_PROGRESS') {
    return 'IN_FLIGHT';
  }
  if (tCovered) {
    if (l === n && n === t) return 'CONVERGED';
    if (l === t && l !== n) return 'NETBOX_STALE';
    if (n === t && n !== l) return 'UNRECORDED_SWAP';
    if (l === n && l !== t) return 'WALKDOWN_REQ';
    return 'CONFLICT_3WAY';
  }
  return l === n ? 'CONVERGED_UNOBSERVED' : 'UNVERIFIED_DIVERGENCE';
}

export function extractNodePathFromSlotPath(slotPath: string): string {
  const lastDot = slotPath.lastIndexOf('.');
  return lastDot > 0 ? slotPath.slice(0, lastDot) : slotPath;
}

/**
 * Streaming O(|L| + |N| + |T|) 3-way sorted merge generator (O(1) extra memory).
 * Precondition: each input iterable yields rows in strictly ascending ASCII `slotPath` order.
 */
export function* reconcileDriftStream(params: {
  ledger: Iterable<LedgerDriftRow>;
  netbox: Iterable<SnapshotDriftRow>;
  telemetry: Iterable<SnapshotDriftRow>;
  /** Set of covered host/node identifiers matched by `hostKeyOfSlotPath(slotPath)`. */
  telemetryCoveredHosts: ReadonlySet<string>;
  hostKeyOfSlotPath?: (slotPath: string) => string;
}): Generator<DriftFindingRecord> {
  const hostKeyFn = params.hostKeyOfSlotPath ?? extractNodePathFromSlotPath;

  const itL = params.ledger[Symbol.iterator]();
  const itN = params.netbox[Symbol.iterator]();
  const itT = params.telemetry[Symbol.iterator]();

  let rL = itL.next();
  let rN = itN.next();
  let rT = itT.next();

  while (!rL.done || !rN.done || !rT.done) {
    let key: string | undefined;
    if (!rL.done) key = rL.value.slotPath;
    if (!rN.done && (key === undefined || compareAscii(rN.value.slotPath, key) < 0)) {
      key = rN.value.slotPath;
    }
    if (!rT.done && (key === undefined || compareAscii(rT.value.slotPath, key) < 0)) {
      key = rT.value.slotPath;
    }

    const slotPath = key!;
    let ledgerSn: string | null = null;
    let slotState: SlotState | null = null;
    let netboxSn: string | null = null;
    let netboxExtId: number | null = null;
    let netboxExtSelector: string | null = null;
    let telemetrySn: string | null = null;

    if (!rL.done && rL.value.slotPath === slotPath) {
      ledgerSn = rL.value.installedSn;
      slotState = rL.value.slotState;
      rL = itL.next();
    }
    if (!rN.done && rN.value.slotPath === slotPath) {
      netboxSn = rN.value.serial;
      netboxExtId = rN.value.extId ?? null;
      netboxExtSelector = rN.value.extSelector ?? null;
      rN = itN.next();
    }
    if (!rT.done && rT.value.slotPath === slotPath) {
      telemetrySn = rT.value.serial;
      rT = itT.next();
    }

    const tCovered = params.telemetryCoveredHosts.has(hostKeyFn(slotPath));
    const verdict = classifyDriftVerdict({
      ledgerSn,
      netboxSn,
      telemetrySn,
      tCovered,
      slotState,
    });

    yield {
      slotPath,
      ledgerSn,
      netboxSn,
      telemetrySn,
      tCovered,
      slotState,
      verdict,
      netboxExtId,
      netboxExtSelector,
    };
  }
}

export interface KeysetDriftPageProvider {
  nextLedgerPage(afterPath: string | null, limit: number): readonly LedgerDriftRow[];
  nextNetboxPage(afterPath: string | null, limit: number): readonly SnapshotDriftRow[];
  nextTelemetryPage(afterPath: string | null, limit: number): readonly SnapshotDriftRow[];
}

function* paginateKeyset<T extends { slotPath: string }>(
  fetchPage: (afterPath: string | null, limit: number) => readonly T[],
  pageSize: number,
  initialCursor: string | null,
): Generator<T> {
  let cursor = initialCursor;
  for (;;) {
    const page = fetchPage(cursor, pageSize);
    if (page.length === 0) break;
    for (const row of page) {
      yield row;
    }
    cursor = page[page.length - 1]!.slotPath;
    if (page.length < pageSize) break;
  }
}

/**
 * Keyset-paginated 3-way drift reconciliation (`03_CORE_ENGINES.md` §4.6, T-DRIFT-03).
 * Produces exact byte-identical findings to single-pass streaming regardless of page size.
 */
export function reconcileDriftPaged(params: {
  provider: KeysetDriftPageProvider;
  pageSize: number;
  startAfterCursor?: string | null;
  telemetryCoveredHosts: ReadonlySet<string>;
  hostKeyOfSlotPath?: (slotPath: string) => string;
}): {
  findings: DriftFindingRecord[];
  counts: Record<DriftVerdict, number>;
  lastCursorPath: string | null;
} {
  const cursor = params.startAfterCursor ?? null;
  const stream = reconcileDriftStream({
    ledger: paginateKeyset(
      (c, lim) => params.provider.nextLedgerPage(c, lim),
      params.pageSize,
      cursor,
    ),
    netbox: paginateKeyset(
      (c, lim) => params.provider.nextNetboxPage(c, lim),
      params.pageSize,
      cursor,
    ),
    telemetry: paginateKeyset(
      (c, lim) => params.provider.nextTelemetryPage(c, lim),
      params.pageSize,
      cursor,
    ),
    telemetryCoveredHosts: params.telemetryCoveredHosts,
    hostKeyOfSlotPath: params.hostKeyOfSlotPath,
  });

  const counts: Record<DriftVerdict, number> = {
    IN_FLIGHT: 0,
    CONVERGED: 0,
    NETBOX_STALE: 0,
    UNRECORDED_SWAP: 0,
    WALKDOWN_REQ: 0,
    CONFLICT_3WAY: 0,
    CONVERGED_UNOBSERVED: 0,
    UNVERIFIED_DIVERGENCE: 0,
  };

  const findings: DriftFindingRecord[] = [];
  let lastCursorPath: string | null = cursor;

  for (const f of stream) {
    counts[f.verdict]++;
    lastCursorPath = f.slotPath;
    findings.push(f);
  }

  return { findings, counts, lastCursorPath };
}

/**
 * Builds a human-approval-required `RECONCILE` move proposal for an `UNRECORDED_SWAP` finding
 * (`03_CORE_ENGINES.md` §4.6: NetBox -> Ledger direction is NEVER automatic).
 */
export function buildUnrecordedSwapProposal(params: {
  finding: DriftFindingRecord;
  homeCageId: string;
  /** Current tracked location of `finding.netboxSn` if known in `serial_unit`, or null if unknown serial. */
  observedSerialCurrentLoc: string | null;
}): ReconcileProposal | null {
  if (params.finding.verdict !== 'UNRECORDED_SWAP') {
    return null;
  }

  const moves: ReconcileProposalMove[] = [];
  if (params.finding.ledgerSn !== null) {
    moves.push({
      serial: params.finding.ledgerSn,
      fromLoc: `slot:${params.finding.slotPath}`,
      toLoc: `unknown:${params.homeCageId}`,
    });
  }
  if (params.finding.netboxSn !== null) {
    moves.push({
      serial: params.finding.netboxSn,
      fromLoc: params.observedSerialCurrentLoc ?? 'external:genesis',
      toLoc: `slot:${params.finding.slotPath}`,
    });
  }

  return {
    slotPath: params.finding.slotPath,
    fromSerial: params.finding.ledgerSn,
    toSerial: params.finding.netboxSn,
    homeCageId: params.homeCageId,
    requiresHumanApproval: true,
    requiredPermission: 'EDIT_ISSUES',
    moves,
  };
}
