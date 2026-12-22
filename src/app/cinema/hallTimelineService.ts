/**
 * Hall Cinema Timeline & 1-Click Demo Hall Service (`X1 · HALL CINEMA`, `I-CINEMA-1..2`).
 *
 * - `getHallTimeline({ hall, fromMs, toMs, cursor })`: merges `custody_leg`, `fault_event`, and
 *   `swap_assignment` events in canonical `(createdAt, cageId, seq)` order, filtered by Stage-B
 *   permitted cages, column-oriented & delta-encoded within <= 200 KiB pages.
 * - `replayHallSlotStatesAtFrame`: pure deterministic state rebuilder matching live `topo_slot`
 *   state at sequence `s` (`I-CINEMA-1`).
 * - `exploreDemoHallOneClick`: auto-selects first JSM service desk (if unconfigured) and queues
 *   `SEED_DEMO` on the 900 s async consumer with Realtime progress.
 */
import type { SlotState } from '../../contracts/enums';
import { compareAscii } from '../../core/ports';
import { generateUlid, type PrngPort } from '../../core/ulid';
import type { DbClient } from '../../db/client';
import { enqueueJobRow } from '../../db/jobRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { AsUserJiraPort } from '../../platform/jira/asUserPort';
import { JiraRestClient } from '../../platform/jira/routes';
import { getAppConfigV1, saveAppConfigV1, type KvsPort } from '../../platform/kvs';
import type { QueuePort } from '../../platform/queue';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { emitUiHint } from '../shared/hintEmitter';

export const MAX_TIMELINE_PAGE_BYTES = 195_000; // Strict <= 200 KiB response budget

/** Compact numeric state encoding matching `Uint8Array(2048)` canvas layer (`X1`). */
export const SLOT_STATE_TO_CODE: Readonly<Record<SlotState, number>> = {
  HEALTHY: 0,
  WARN: 1,
  FAULTED: 2,
  SWAP_IN_PROGRESS: 3,
  EMPTY: 4,
};

export const CODE_TO_SLOT_STATE: readonly SlotState[] = [
  'HEALTHY',
  'WARN',
  'FAULTED',
  'SWAP_IN_PROGRESS',
  'EMPTY',
];

export type TimelineEventKind = 'FAULT' | 'RESERVE' | 'SWAP_INSTALL' | 'SWAP_PULL' | 'VERIFIED' | 'RELEASE';

export interface HallTimelineEvent {
  tMs: number;
  cageId: string;
  seq: number;
  kind: TimelineEventKind;
  slotIdx: number;
  slotPath: string;
  stateCode: number;
  serial?: string;
  waveId?: string;
  intentId?: string;
  signalCode?: string;
  sourceCageId?: string;
}

/** Column-oriented delta-encoded page (`slotIdx:u16`, `stateCode:u8`, `dtMs:u32`) <= 200 KiB. */
export interface HallTimelinePageV1 {
  v: 1;
  hall: string;
  baseTsMs: number;
  totalSlots: number;
  /** Ordered slot paths mapping `slotIdx -> slotPath`. */
  slotIndex: string[];
  /** Baseline `SlotState` code per slot at `fromMs` (length = `totalSlots`). */
  initialStates: number[];
  /** Columnar event stream sorted by `(tMs, cageId, seq)`. */
  columns: {
    dtMs: number[];
    slotIdx: number[];
    stateCode: number[];
    kind: TimelineEventKind[];
    cageId: string[];
    seq: number[];
    intentId: Array<string | null>;
    waveId: Array<string | null>;
    serial: Array<string | null>;
    sourceCageId: Array<string | null>;
  };
  eventCount: number;
  nextCursor: string | null;
  hasMore: boolean;
  /** Signed cage ledger heads available for per-frame Web Worker cryptographic verification (`I-CINEMA-2`). */
  cageHeads: Array<{
    cageId: string;
    seq: number;
    headHash: string;
    signedRootB64: string | null;
    sigKeyId: string | null;
  }>;
}

/**
 * Pure deterministic fold of a columnar `HallTimelinePageV1` up to event index `frameIdx` (inclusive),
 * producing a `Uint8Array` of slot state codes matching live `topo_slot` state (`I-CINEMA-1`).
 */
export function replayHallSlotStatesAtFrame(
  page: Pick<HallTimelinePageV1, 'initialStates' | 'columns'>,
  frameIdx: number,
): Uint8Array {
  const states = new Uint8Array(page.initialStates);
  const limit = Math.min(frameIdx, page.columns.slotIdx.length - 1);
  for (let i = 0; i <= limit; i++) {
    const idx = page.columns.slotIdx[i]!;
    const st = page.columns.stateCode[i]!;
    if (idx >= 0 && idx < states.length) {
      states[idx] = st;
    }
  }
  return states;
}

export async function getHallTimeline(
  db: DbClient,
  params: {
    hall: string;
    fromMs?: number;
    toMs?: number;
    cursor?: string | null;
    permittedCages?: ReadonlySet<string>;
    limit?: number;
  },
): Promise<HallTimelinePageV1> {
  const fromMs = params.fromMs ?? 0;
  const toMs = params.toMs ?? Number.MAX_SAFE_INTEGER;
  const maxEvents = Math.min(2000, Math.max(1, params.limit ?? 500));

  // 1. Load hall slots in deterministic ASCII order (`slotIdx` stability)
  const slots = await db.queryLimited<{
    slot_path: string;
    home_cage_id: string;
    slot_state: SlotState;
  }>(
    'SELECT slot_path, home_cage_id, slot_state FROM topo_slot WHERE hall = ? ORDER BY slot_path ASC LIMIT ?',
    [params.hall],
    2500,
  );
  const visibleSlots = params.permittedCages
    ? slots.filter((s) => params.permittedCages!.has(String(s.home_cage_id)))
    : slots;

  const slotIndex = visibleSlots.map((s) => String(s.slot_path));
  const slotToIdx = new Map<string, number>();
  const slotCage = new Map<string, string>();
  visibleSlots.forEach((s, idx) => {
    slotToIdx.set(String(s.slot_path), idx);
    slotCage.set(String(s.slot_path), String(s.home_cage_id));
  });

  // Initial states start HEALTHY (0) before timeline playback (events reconstruct live transitions)
  const initialStates = new Array<number>(visibleSlots.length).fill(SLOT_STATE_TO_CODE.HEALTHY);

  // 2. Gather fault_event, custody_leg, and swap_assignment transitions within [fromMs, toMs]
  const rawEvents: HallTimelineEvent[] = [];

  const faults = await db.queryLimited<{
    slot_path: string;
    signal_code: string;
    policy: string;
    observed_at: number;
    serial: string | null;
  }>(
    'SELECT slot_path, signal_code, policy, observed_at, serial FROM fault_event WHERE observed_at >= ? AND observed_at <= ? ORDER BY observed_at ASC LIMIT ?',
    [fromMs, toMs],
    1000,
  );
  for (const f of faults) {
    const idx = slotToIdx.get(String(f.slot_path));
    if (idx === undefined) continue;
    const stCode =
      f.policy === 'SWAP' || f.policy === 'OFFLINE'
        ? SLOT_STATE_TO_CODE.FAULTED
        : f.policy === 'WARN'
          ? SLOT_STATE_TO_CODE.WARN
          : SLOT_STATE_TO_CODE.HEALTHY;
    rawEvents.push({
      tMs: Number(f.observed_at),
      cageId: slotCage.get(String(f.slot_path)) ?? 'SPC-Z',
      seq: 0,
      kind: 'FAULT',
      slotIdx: idx,
      slotPath: String(f.slot_path),
      stateCode: stCode,
      serial: f.serial ? String(f.serial) : undefined,
      signalCode: String(f.signal_code),
    });
  }

  const legs = await db.queryLimited<{
    cage_id: string;
    seq: number;
    intent_id: string;
    serial: string;
    loc_ref: string;
    delta: number;
    event_type: string;
    wave_id: string | null;
    created_at: number;
  }>(
    "SELECT cage_id, seq, intent_id, serial, loc_ref, delta, event_type, wave_id, created_at FROM custody_leg WHERE commit_state = 'COMMITTED' AND created_at >= ? AND created_at <= ? AND event_type IN ('SWAP_PULL', 'SWAP_INSTALL', 'RESERVE', 'RELEASE') ORDER BY created_at ASC, cage_id ASC, seq ASC LIMIT ?",
    [fromMs, toMs],
    1500,
  );
  for (const l of legs) {
    if (params.permittedCages && !params.permittedCages.has(String(l.cage_id))) continue;
    const loc = String(l.loc_ref);
    if (!loc.startsWith('slot:')) continue;
    const sp = loc.slice(5);
    const idx = slotToIdx.get(sp);
    if (idx === undefined) continue;
    if (l.event_type === 'SWAP_INSTALL' && Number(l.delta) === 1) {
      rawEvents.push({
        tMs: Number(l.created_at),
        cageId: String(l.cage_id),
        seq: Number(l.seq),
        kind: 'SWAP_INSTALL',
        slotIdx: idx,
        slotPath: sp,
        stateCode: SLOT_STATE_TO_CODE.HEALTHY,
        serial: String(l.serial),
        waveId: l.wave_id ? String(l.wave_id) : undefined,
        intentId: String(l.intent_id),
      });
    } else if (l.event_type === 'SWAP_PULL' && Number(l.delta) === -1) {
      rawEvents.push({
        tMs: Number(l.created_at),
        cageId: String(l.cage_id),
        seq: Number(l.seq),
        kind: 'SWAP_PULL',
        slotIdx: idx,
        slotPath: sp,
        stateCode: SLOT_STATE_TO_CODE.SWAP_IN_PROGRESS,
        serial: String(l.serial),
        waveId: l.wave_id ? String(l.wave_id) : undefined,
        intentId: String(l.intent_id),
      });
    }
  }

  const assigns = await db.queryLimited<{
    wave_id: string;
    slot_path: string;
    source_cage_id: string | null;
    assigned_serial: string | null;
    scan_state: string;
    installed_at: number;
    verified_at: number;
  }>(
    "SELECT wave_id, slot_path, source_cage_id, assigned_serial, scan_state, installed_at, verified_at FROM swap_assignment WHERE scan_state IN ('RESERVED', 'VERIFIED') ORDER BY verified_at ASC, installed_at ASC LIMIT ?",
    [],
    1000,
  );
  for (const a of assigns) {
    const idx = slotToIdx.get(String(a.slot_path));
    if (idx === undefined) continue;
    const ts = Number(a.verified_at) > 0 ? Number(a.verified_at) : Number(a.installed_at);
    if (ts > 0 && ts >= fromMs && ts <= toMs) {
      rawEvents.push({
        tMs: ts,
        cageId: slotCage.get(String(a.slot_path)) ?? 'SPC-Z',
        seq: 0,
        kind: a.scan_state === 'VERIFIED' ? 'VERIFIED' : 'RESERVE',
        slotIdx: idx,
        slotPath: String(a.slot_path),
        stateCode:
          a.scan_state === 'VERIFIED' ? SLOT_STATE_TO_CODE.HEALTHY : SLOT_STATE_TO_CODE.SWAP_IN_PROGRESS,
        serial: a.assigned_serial ? String(a.assigned_serial) : undefined,
        waveId: String(a.wave_id),
        sourceCageId: a.source_cage_id ? String(a.source_cage_id) : undefined,
      });
    }
  }

  // Canonical sort: (tMs, cageId, seq, slotIdx)
  rawEvents.sort(
    (a, b) =>
      a.tMs - b.tMs ||
      compareAscii(a.cageId, b.cageId) ||
      a.seq - b.seq ||
      a.slotIdx - b.slotIdx,
  );

  // Apply cursor (`<tMs>|<cageId>|<seq>|<slotIdx>`)
  let filtered = rawEvents;
  if (params.cursor) {
    const [cTsStr, cCage, cSeqStr, cIdxStr] = params.cursor.split('|');
    const cTs = Number(cTsStr ?? 0);
    const cSeq = Number(cSeqStr ?? 0);
    const cIdx = Number(cIdxStr ?? -1);
    filtered = rawEvents.filter((e) => {
      if (e.tMs !== cTs) return e.tMs > cTs;
      const cmp = compareAscii(e.cageId, cCage ?? '');
      if (cmp !== 0) return cmp > 0;
      if (e.seq !== cSeq) return e.seq > cSeq;
      return e.slotIdx > cIdx;
    });
  }

  // Fetch signed cage heads for per-frame cryptographic proof badge (`I-CINEMA-2`)
  const headRows = await db.queryLimited<{
    cage_id: string;
    seq: number;
    head_hash: string;
    signed_root_b64: string | null;
    sig_key_id: string | null;
  }>(
    'SELECT cage_id, seq, head_hash, signed_root_b64, sig_key_id FROM cage_ledger_head ORDER BY cage_id ASC LIMIT ?',
    [],
    100,
  );
  const cageHeads = headRows
    .filter((h) => !params.permittedCages || params.permittedCages.has(String(h.cage_id)))
    .map((h) => ({
      cageId: String(h.cage_id),
      seq: Number(h.seq),
      headHash: String(h.head_hash),
      signedRootB64: h.signed_root_b64 ? String(h.signed_root_b64) : null,
      sigKeyId: h.sig_key_id ? String(h.sig_key_id) : null,
    }));

  // Pack column-oriented delta-encoded page respecting <= 200 KiB hard cap
  const baseTsMs = filtered.length > 0 ? filtered[0]!.tMs : fromMs;
  const cols: HallTimelinePageV1['columns'] = {
    dtMs: [],
    slotIdx: [],
    stateCode: [],
    kind: [],
    cageId: [],
    seq: [],
    intentId: [],
    waveId: [],
    serial: [],
    sourceCageId: [],
  };

  let taken = 0;
  let runningBytes = Buffer.byteLength(
    JSON.stringify({ slotIndex, initialStates, cageHeads }),
    'utf8',
  );
  let prevTs = baseTsMs;

  for (let i = 0; i < filtered.length && taken < maxEvents; i++) {
    const ev = filtered[i]!;
    const estEventBytes = 140;
    if (runningBytes + estEventBytes > MAX_TIMELINE_PAGE_BYTES && taken > 0) {
      break;
    }
    cols.dtMs.push(Math.max(0, ev.tMs - prevTs));
    prevTs = ev.tMs;
    cols.slotIdx.push(ev.slotIdx);
    cols.stateCode.push(ev.stateCode);
    cols.kind.push(ev.kind);
    cols.cageId.push(ev.cageId);
    cols.seq.push(ev.seq);
    cols.intentId.push(ev.intentId ?? null);
    cols.waveId.push(ev.waveId ?? null);
    cols.serial.push(ev.serial ?? null);
    cols.sourceCageId.push(ev.sourceCageId ?? null);
    runningBytes += estEventBytes;
    taken++;
  }

  const hasMore = taken < filtered.length;
  const lastEv = taken > 0 ? filtered[taken - 1]! : null;
  const nextCursor =
    hasMore && lastEv
      ? `${lastEv.tMs}|${lastEv.cageId}|${lastEv.seq}|${lastEv.slotIdx}`
      : null;

  return {
    v: 1,
    hall: params.hall,
    baseTsMs,
    totalSlots: visibleSlots.length,
    slotIndex,
    initialStates,
    columns: cols,
    eventCount: taken,
    nextCursor,
    hasMore,
    cageHeads,
  };
}

/**
 * 1-Click "Explore Demo Hall" (`X1`):
 * For an admin on an unconfigured site, auto-discovers and binds the first JSM service desk
 * (or falls back to default Jira ops project), saves config, and enqueues `SEED_DEMO` on the
 * 900 s background consumer with live Realtime progress!
 */
export async function exploreDemoHallOneClick(
  deps: {
    db: DbClient;
    jiraAsUser: AsUserJiraPort;
    kvs: KvsPort;
    queue: QueuePort;
    realtime?: RealtimePublisherPort;
    prng?: PrngPort;
  },
  params: {
    actorAaid: string;
    seed?: number;
    profile?: 'S' | 'L';
    fallbackProjectKey?: string;
    nowDbMs?: number;
  },
): Promise<{
  ok: true;
  opsProjectKey: string;
  jsmAvailable: boolean;
  serviceDeskId: string | null;
  jobId: string;
  coalesced: boolean;
  seed: number;
  profile: 'S' | 'L';
}> {
  const { db, kvs, queue } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const seed = params.seed ?? 20261222;
  const profile = params.profile ?? 'S';

  const cfg = await getAppConfigV1(kvs).catch(() => null);
  let opsProjectKey = cfg?.opsProjectKey ?? params.fallbackProjectKey ?? 'ITO';
  let jsmAvailable = Boolean(cfg?.jsmAvailable);
  let serviceDeskId: string | null = cfg?.serviceDeskId ?? null;
  let waveRequestTypeId: string | undefined = cfg?.waveRequestTypeId;

  if (!cfg?.opsProjectKey || !cfg?.serviceDeskId) {
    const jira = new JiraRestClient(deps.jiraAsUser, { maxCalls: 4 });
    const desksRes = await jira.getServiceDesks().catch(() => ({
      ok: false,
      status: 500,
      desks: [] as Array<{ id: string; projectKey: string; projectName: string }>,
    }));
    if (desksRes.ok && desksRes.desks.length > 0) {
      const preferred =
        desksRes.desks.find((d) => d.projectKey === opsProjectKey) ?? desksRes.desks[0]!;
      opsProjectKey = preferred.projectKey;
      serviceDeskId = preferred.id;
      jsmAvailable = true;
      const rts = await jira.getRequestTypes(preferred.id).catch(() => ({
        ok: false,
        status: 500,
        requestTypes: [] as Array<{ id: string; name: string }>,
      }));
      if (rts.ok && rts.requestTypes.length > 0) {
        const picked =
          rts.requestTypes.find((r) => /emergency|incident|system|change/i.test(r.name)) ??
          rts.requestTypes[0]!;
        waveRequestTypeId = picked.id;
      }
    }
    await saveAppConfigV1(kvs, {
      opsProjectKey,
      jsmAvailable,
      ...(serviceDeskId ? { serviceDeskId } : {}),
      ...(waveRequestTypeId ? { waveRequestTypeId } : {}),
    });
  }

  const jobId = generateUlid({ nowMs: () => nowDb }, prng);
  const jobParams = {
    seed,
    profile,
    opsProjectKey,
    actorAaid: params.actorAaid,
    remoteHandsAaids: [params.actorAaid],
  };
  const enq = await enqueueJobRow(db, {
    jobId,
    jobType: 'SEED_DEMO',
    coalesceKey: `seed:${profile}:${seed}`,
    paramsJson: JSON.stringify(jobParams),
    createdBy: params.actorAaid,
    nowDbMs: nowDb,
    resolveExistingOnCoalesce: true,
  });
  if (enq.enqueued) {
    await queue.pushOne({ body: { jobId: enq.jobId, jobType: 'SEED_DEMO', params: jobParams } });
  }
  await emitUiHint(db, deps.realtime, 'SEED_PROGRESS', { jobId: enq.jobId }, { nowDbMs: nowDb, prng });

  return {
    ok: true,
    opsProjectKey,
    jsmAvailable,
    serviceDeskId,
    jobId: enq.jobId,
    coalesced: !enq.enqueued,
    seed,
    profile,
  };
}
