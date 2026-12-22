/**
 * Engine 1 — Unified NVIDIA Log Parser, Normalizer, Slot Resolver, Dedupe Hasher,
 * and In-Block Custody Occupant Attributor (`03_CORE_ENGINES.md` §4.1).
 *
 * Performance & ReDoS guarantees:
 * - Rejects > 256 KiB UTF-8 or > 5,000 lines with `E_INPUT_TOO_LARGE`.
 * - Linear O(total bytes); zero nested quantifiers or unbounded backtracking.
 */
import { HotswapError } from '../contracts/errors';
import { SLOT_PATH_RE } from '../contracts/ids';
import type { ParsedSignal, ParseResult, SignalV1 } from '../contracts/signals';
import { SignalV1Schema } from '../contracts/signals';
import type { CustodyLegV1 } from '../contracts/custody';
import type { HashPort } from './ports';
import { PURE_HASH_PORT, sha256Hex } from './ports';
import { utf8ToBytes } from './sha256';
import {
  isDcgmDiagObject,
  isDcgmFieldDumpObject,
  parseDcgmDiagJson,
  parseDcgmFieldDumpJson,
  type DcgmFieldSample,
} from './dcgmParser';
import { normalizePciBusId, normalizeSerial, parseSmiTextLines, parseSmiXml, sanitizeExcerpt } from './smiParser';
import { classifySignalCode, classifyXidCode, TAXONOMY_VERSION } from './xidTaxonomy';

export const MAX_LOG_INPUT_BYTES = 262_144; // 256 KiB
export const MAX_LOG_INPUT_LINES = 5_000;
export const DEDUPE_BUCKET_MS = 300_000; // 5 min

// Strictly linear bounded regexes (zero nested quantifiers)
const XID_PAYLOAD_RE =
  /^NVRM: Xid \((?:PCI:)?([0-9A-Fa-f]{4,8}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}(?:\.[0-7])?)\): (\d{1,3}),\s?(.{0,400})$/;
const REL_BOOT_PREFIX_RE = /^\[\s{0,16}(\d{1,12}(?:\.\d{1,9})?)\]/;
const SYSLOG_PREFIX_RE = /^([A-Z][a-z]{2})\s{1,4}(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\S{1,253}) kernel:/;
const ISO_PREFIX_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]{8,24}(?:Z|[+-]\d{2}:?\d{2})) (\S{1,253}) kernel:/;

const MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

export interface ResolutionContext {
  /** Maps lowercase hostname -> nodePath (e.g. `h1-r12-n03` -> `H1.C2.R12.N03`). */
  hostAlias?: ReadonlyMap<string, string>;
  /** Maps `${nodePath}|${normalizedPciBusId}` -> slotPath. */
  nodePciMap?: ReadonlyMap<string, string>;
  /** Maps `${nodePath}|${gpuIndex}` -> slotPath. */
  nodeGpuIndexMap?: ReadonlyMap<string, string>;
  /** Maps gpuUuid -> normalized serial. */
  uuidToSerial?: ReadonlyMap<string, string>;
  /** Default node context supplied by UI when user selects a node for re-resolution. */
  defaultNodePath?: string;
  /** Optional slot occupant resolver at `observedAtMs` (for attribution step 3). */
  occupantAt?: (slotPath: string, observedAtMs: number) => {
    serial?: string;
    unattributedReason?: 'EMPTY_SLOT' | 'HISTORY_PRUNED' | 'UNAVAILABLE';
  };
}

export interface ParseLogOptions {
  ingestTimeMs: number;
  bootTimeMs?: number;
  resolutionContext?: ResolutionContext;
  previousDcgmSamples?: ReadonlyMap<string, DcgmFieldSample>;
  /** Optional sink for updated fixed-window DCGM anchors (`ARM-8 H-02`). */
  onDcgmAnchors?: (anchors: ReadonlyMap<string, DcgmFieldSample>) => void;
}

/**
 * Infers the UTC epoch ms for a syslog timestamp (`Mon DD HH:MM:SS`) as the most recent past
 * calendar date <= `ingestTimeMs` (handles year-boundary wrap and leap day Feb 29 cleanly).
 */
export function inferSyslogTimestampUtc(
  monthName: string,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ingestTimeMs: number,
): number | undefined {
  const month = MONTHS[monthName];
  if (month === undefined || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return undefined;
  }
  const ingestDate = new Date(ingestTimeMs);
  const startYear = ingestDate.getUTCFullYear();

  // Search up to 8 years back so Feb 29 always finds its most recent leap year
  for (let year: number = startYear; year >= startYear - 8; year--) {
    const candidateMs: number = Date.UTC(year, month, day, hour, minute, second, 0);
    const check = new Date(candidateMs);
    if (
      check.getUTCFullYear() === year &&
      check.getUTCMonth() === month &&
      check.getUTCDate() === day &&
      candidateMs <= ingestTimeMs
    ) {
      return candidateMs;
    }
  }
  return undefined;
}

function parseObservedAtInput(observedAt: number | string, ingestTimeMs: number): {
  observedAtMs: number;
  observedSrc: 'ABSOLUTE' | 'INGEST_TIME';
} {
  if (typeof observedAt === 'number' && Number.isFinite(observedAt)) {
    // MCP observedAt accepts seconds (integer) or ms (>= 1e12)
    const ms = observedAt < 1e12 ? Math.trunc(observedAt * 1000) : Math.trunc(observedAt);
    return { observedAtMs: ms, observedSrc: 'ABSOLUTE' };
  }
  if (typeof observedAt === 'string') {
    const parsed = Date.parse(observedAt);
    if (Number.isFinite(parsed)) {
      return { observedAtMs: parsed, observedSrc: 'ABSOLUTE' };
    }
  }
  return { observedAtMs: ingestTimeMs, observedSrc: 'INGEST_TIME' };
}

/**
 * Resolves a signal's slot path and attributes its serial according to exact `03_CORE_ENGINES.md` §4.1.2 order.
 */
export function resolveSignalContext(
  signal: ParsedSignal,
  hints: { explicitSlotPath?: string; nodePath?: string; gpuIndex?: number },
  ctx?: ResolutionContext,
): ParsedSignal {
  let status: ParsedSignal['resolution']['status'];
  let slotPath: string | undefined;

  // Step 1: Explicit slotPath
  if (hints.explicitSlotPath && SLOT_PATH_RE.test(hints.explicitSlotPath)) {
    slotPath = hints.explicitSlotPath;
    status = 'RESOLVED';
  } else {
    // Strictly prioritize: (1) explicit hints.nodePath, (2) signal.host via hostAlias (never masked by defaultNodePath),
    // (3) ctx.defaultNodePath fallback ONLY when neither nodePath nor signal.host is present.
    let nodePath = hints.nodePath;
    let unknownHost = false;

    if (!nodePath && signal.host) {
      const mapped = ctx?.hostAlias?.get(signal.host.toLowerCase()) ?? ctx?.hostAlias?.get(signal.host);
      if (mapped) {
        nodePath = mapped;
      } else if (ctx?.hostAlias) {
        unknownHost = true;
      }
    } else if (!nodePath && !signal.host) {
      nodePath = ctx?.defaultNodePath;
    }

    if (unknownHost) {
      status = 'UNKNOWN_HOST';
    } else if (nodePath && signal.pciBusId) {
      // Step 2: (nodePath | host) + pciBusId via node_pci_map
      const mappedSlot = ctx?.nodePciMap?.get(`${nodePath}|${signal.pciBusId}`);
      if (mappedSlot) {
        slotPath = mappedSlot;
        status = 'RESOLVED';
      } else if (ctx?.nodePciMap) {
        status = 'UNKNOWN_BUS';
      } else {
        status = 'NEEDS_NODE_CONTEXT';
      }
    } else if (nodePath && hints.gpuIndex !== undefined) {
      // Step 3: nodePath + gpuIndex
      const mappedSlot = ctx?.nodeGpuIndexMap?.get(`${nodePath}|${hints.gpuIndex}`);
      if (mappedSlot) {
        slotPath = mappedSlot;
        status = 'RESOLVED';
      } else {
        status = 'UNKNOWN_BUS';
      }
    } else {
      status = 'NEEDS_NODE_CONTEXT';
    }
  }

  // Serial attribution (exact order: 1. explicit serial, 2. gpuUuid -> serial_unit, 3. slot occupant at observedAt, 4. unattributed)
  let attributedSerial: string | undefined;
  let unattributedReason: 'EMPTY_SLOT' | 'HISTORY_PRUNED' | 'UNAVAILABLE' | undefined;

  if (signal.serial) {
    attributedSerial = signal.serial;
  } else if (signal.gpuUuid && ctx?.uuidToSerial?.has(signal.gpuUuid)) {
    attributedSerial = ctx.uuidToSerial.get(signal.gpuUuid);
  } else if (slotPath && ctx?.occupantAt) {
    const occ = ctx.occupantAt(slotPath, signal.observedAtMs);
    attributedSerial = occ.serial;
    if (!attributedSerial) {
      unattributedReason = occ.unattributedReason ?? 'EMPTY_SLOT';
    }
  } else if (slotPath) {
    unattributedReason = 'UNAVAILABLE';
  }

  return {
    ...signal,
    resolution: {
      status,
      ...(slotPath ? { slotPath } : {}),
      ...(attributedSerial ? { attributedSerial } : {}),
      ...(!attributedSerial && unattributedReason ? { unattributedReason } : {}),
    },
  };
}

function parseCanonicalSignalArray(
  items: readonly SignalV1[],
  ingestTimeMs: number,
  ctx?: ResolutionContext,
): ParsedSignal[] {
  const out: ParsedSignal[] = [];
  for (let i = 0; i < items.length; i++) {
    const s = items[i]!;
    const entry =
      s.signalCode !== undefined
        ? classifySignalCode(s.signalCode)
        : s.xidCode !== undefined
          ? classifyXidCode(s.xidCode)
          : classifySignalCode('UNMAPPED');

    const pciBusId = s.pciBusId ? normalizePciBusId(s.pciBusId) : undefined;
    const serial = s.serial ? normalizeSerial(s.serial) : undefined;
    const { observedAtMs, observedSrc } = parseObservedAtInput(s.observedAt, ingestTimeMs);

    const base: ParsedSignal = {
      lineNo: i + 1,
      sourceFormat: 'CANONICAL',
      rawExcerpt: sanitizeExcerpt(s.rawExcerpt ?? `${entry.signalCode} ${s.slotPath ?? s.host ?? ''}`.trim()),
      ...(s.host ? { host: s.host } : {}),
      ...(pciBusId ? { pciBusId } : {}),
      ...(s.gpuUuid ? { gpuUuid: s.gpuUuid } : {}),
      ...(serial ? { serial } : {}),
      signalCode: entry.signalCode,
      ...(entry.xidCode !== undefined ? { xidCode: entry.xidCode } : {}),
      axis: entry.axis,
      policy: entry.policy,
      observedAtMs,
      observedSrc,
      resolution: { status: 'NEEDS_NODE_CONTEXT' },
    };

    out.push(
      resolveSignalContext(
        base,
        { explicitSlotPath: s.slotPath, nodePath: s.nodePath, gpuIndex: s.gpuIndex },
        ctx,
      ),
    );
  }
  return out;
}

function tryParseJsonFormat(
  trimmed: string,
  options: ParseLogOptions,
): ParseResult | null {
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  // (a) Canonical SignalV1 object, array, or { events: SignalV1[] }
  if (Array.isArray(parsed)) {
    const valid: SignalV1[] = [];
    const unparsedLines: number[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const check = SignalV1Schema.safeParse(parsed[i]);
      if (check.success && (check.data.xidCode !== undefined || check.data.signalCode !== undefined)) {
        valid.push(check.data);
      } else {
        unparsedLines.push(i + 1);
      }
    }
    return {
      signals: parseCanonicalSignalArray(valid, options.ingestTimeMs, options.resolutionContext),
      unparsedLines,
      warnings: [],
      taxonomyVersion: TAXONOMY_VERSION,
    };
  }

  if (typeof parsed === 'object' && parsed !== null) {
    const rec = parsed as Record<string, unknown>;

    // (b) dcgmi diag -j
    if (isDcgmDiagObject(rec)) {
      const diag = parseDcgmDiagJson(rec, options.ingestTimeMs);
      return {
        signals: diag.signals.map((sig, idx) =>
          resolveSignalContext(sig, diag.signalHints[idx] ?? {}, options.resolutionContext),
        ),
        unparsedLines: [],
        warnings: diag.warnings,
        taxonomyVersion: TAXONOMY_VERSION,
      };
    }

    // (c) DCGM field dump
    if (isDcgmFieldDumpObject(rec)) {
      const dump = parseDcgmFieldDumpJson(rec, options.ingestTimeMs, options.previousDcgmSamples);
      options.onDcgmAnchors?.(dump.anchors);
      return {
        signals: dump.signals.map((sig, idx) =>
          resolveSignalContext(sig, dump.signalHints[idx] ?? {}, options.resolutionContext),
        ),
        unparsedLines: [],
        warnings: dump.warnings,
        taxonomyVersion: TAXONOMY_VERSION,
      };
    }

    // Canonical SignalBatch wrapper { events: [...] }
    if (Array.isArray(rec['events'])) {
      const valid: SignalV1[] = [];
      const unparsedLines: number[] = [];
      const eventsArr = rec['events'] as unknown[];
      for (let i = 0; i < eventsArr.length; i++) {
        const check = SignalV1Schema.safeParse(eventsArr[i]);
        if (check.success && (check.data.xidCode !== undefined || check.data.signalCode !== undefined)) {
          valid.push(check.data);
        } else {
          unparsedLines.push(i + 1);
        }
      }
      return {
        signals: parseCanonicalSignalArray(valid, options.ingestTimeMs, options.resolutionContext),
        unparsedLines,
        warnings: [],
        taxonomyVersion: TAXONOMY_VERSION,
      };
    }

    // Single canonical SignalV1 object
    const single = SignalV1Schema.safeParse(rec);
    if (single.success && (single.data.xidCode !== undefined || single.data.signalCode !== undefined)) {
      return {
        signals: parseCanonicalSignalArray([single.data], options.ingestTimeMs, options.resolutionContext),
        unparsedLines: [],
        warnings: [],
        taxonomyVersion: TAXONOMY_VERSION,
      };
    }
  }

  return {
    signals: [],
    unparsedLines: [1],
    warnings: ['JSON payload did not match Canonical SignalV1, dcgmi diag -j, or DCGM field dump'],
    taxonomyVersion: TAXONOMY_VERSION,
  };
}

/**
 * Main Engine 1 parser entrypoint (`03_CORE_ENGINES.md` §4.1.2).
 */
export function parseNvidiaLog(rawInput: string, options: ParseLogOptions): ParseResult {
  // Bounds enforcement: <= 256 KiB UTF-8 and <= 5,000 lines
  const byteLen = utf8ToBytes(rawInput).byteLength;
  if (byteLen > MAX_LOG_INPUT_BYTES) {
    throw new HotswapError(
      'E_INPUT_TOO_LARGE',
      `Log input size ${byteLen} bytes exceeds maximum ${MAX_LOG_INPUT_BYTES} bytes (256 KiB)`,
    );
  }

  const lines = rawInput.split(/\r?\n/);
  if (lines.length > MAX_LOG_INPUT_LINES) {
    throw new HotswapError(
      'E_INPUT_TOO_LARGE',
      `Log input has ${lines.length} lines, exceeding maximum ${MAX_LOG_INPUT_LINES} lines`,
    );
  }

  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return { signals: [], unparsedLines: [], warnings: [], taxonomyVersion: TAXONOMY_VERSION };
  }

  // 1. JSON detection
  const jsonRes = tryParseJsonFormat(trimmed, options);
  if (jsonRes) {
    return jsonRes;
  }

  // 2. XML detection (`<?xml` or `<nvidia_smi_log`)
  if (trimmed.startsWith('<?xml') || trimmed.startsWith('<nvidia_smi_log')) {
    const xmlOut = parseSmiXml(rawInput, options.ingestTimeMs);
    return {
      signals: xmlOut.signals.map((s) => resolveSignalContext(s, {}, options.resolutionContext)),
      unparsedLines: xmlOut.unparsedLines,
      warnings: xmlOut.warnings,
      taxonomyVersion: TAXONOMY_VERSION,
    };
  }

  // 3. Text: kernel XID dmesg/syslog/journal + `nvidia-smi -q` text
  const signals: ParsedSignal[] = [];
  const unparsedLines: number[] = [];
  const warnings: string[] = [];

  // First check if text contains nvidia-smi -q GPU blocks
  const smiOut = parseSmiTextLines(lines, options.ingestTimeMs);
  for (const s of smiOut.signals) {
    signals.push(resolveSignalContext(s, {}, options.resolutionContext));
  }
  warnings.push(...smiOut.warnings);

  let usedRelativeFallback = false;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    if (smiOut.matchedLineNumbers.has(lineNo)) continue;

    const line = lines[i]!;
    if (line.trim().length === 0) continue;

    // Fast literal anchor check guarantees linear O(total bytes) scanning even on adversarial fuzz input
    const anchorIdx = line.indexOf('NVRM: Xid (');
    if (anchorIdx === -1) {
      unparsedLines.push(lineNo);
      continue;
    }

    const tail = line.slice(anchorIdx);
    const xidMatch = XID_PAYLOAD_RE.exec(tail);
    if (!xidMatch) {
      unparsedLines.push(lineNo);
      continue;
    }

    const pciBusId = normalizePciBusId(xidMatch[1]!);
    const xidCode = Number.parseInt(xidMatch[2]!, 10);
    if (!pciBusId || !Number.isInteger(xidCode)) {
      unparsedLines.push(lineNo);
      continue;
    }

    const prefix = line.slice(0, anchorIdx).trim();
    let host: string | undefined;
    let observedAtMs = options.ingestTimeMs;
    let observedSrc: 'ABSOLUTE' | 'RELATIVE_BOOT' | 'INGEST_TIME' = 'INGEST_TIME';

    const isoM = ISO_PREFIX_RE.exec(prefix);
    if (isoM) {
      const parsed = Date.parse(isoM[1]!);
      if (Number.isFinite(parsed)) {
        observedAtMs = parsed;
        observedSrc = 'ABSOLUTE';
      }
      host = isoM[2];
    } else {
      const sysM = SYSLOG_PREFIX_RE.exec(prefix);
      if (sysM) {
        const inferred = inferSyslogTimestampUtc(
          sysM[1]!,
          Number.parseInt(sysM[2]!, 10),
          Number.parseInt(sysM[3]!, 10),
          Number.parseInt(sysM[4]!, 10),
          Number.parseInt(sysM[5]!, 10),
          options.ingestTimeMs,
        );
        if (inferred !== undefined) {
          observedAtMs = inferred;
          observedSrc = 'ABSOLUTE';
        }
        host = sysM[6];
      } else {
        const relM = REL_BOOT_PREFIX_RE.exec(prefix);
        if (relM) {
          const secs = Number.parseFloat(relM[1]!);
          if (options.bootTimeMs !== undefined && Number.isFinite(secs)) {
            observedAtMs = Math.round(options.bootTimeMs + secs * 1000);
            observedSrc = 'RELATIVE_BOOT';
          } else {
            usedRelativeFallback = true;
          }
        }
      }
    }

    const entry = classifyXidCode(xidCode);
    const parsedSig: ParsedSignal = {
      lineNo,
      sourceFormat: 'DMESG',
      rawExcerpt: sanitizeExcerpt(line),
      ...(host ? { host } : {}),
      pciBusId,
      signalCode: entry.signalCode,
      xidCode,
      axis: entry.axis,
      policy: entry.policy,
      observedAtMs,
      observedSrc,
      resolution: { status: 'NEEDS_NODE_CONTEXT' },
    };

    signals.push(resolveSignalContext(parsedSig, {}, options.resolutionContext));
  }

  if (usedRelativeFallback) {
    warnings.push('Relative boot dmesg timestamps encountered without bootTimeMs hint; used ingest time.');
  }

  // Canonical line ordering
  signals.sort((a, b) => a.lineNo - b.lineNo);

  return {
    signals,
    unparsedLines,
    warnings,
    taxonomyVersion: TAXONOMY_VERSION,
  };
}

/**
 * Deterministic dedupe hash (`03_CORE_ENGINES.md` §4.1.4):
 * `SHA-256(slot_path | (gpu_uuid ∨ serial ∨ "") | signal_code | floor(observed_at_ms / 300000))`
 */
export function computeFaultDedupeHash(
  params: {
    slotPath: string;
    gpuUuid?: string | null;
    serial?: string | null;
    signalCode: string;
    observedAtMs: number;
  },
  hashPort: HashPort = PURE_HASH_PORT,
): string {
  const identity = params.gpuUuid || params.serial || '';
  const bucket = Math.floor(params.observedAtMs / DEDUPE_BUCKET_MS);
  const payload = `${params.slotPath}|${identity}|${params.signalCode}|${bucket}`;
  return sha256Hex(payload, hashPort);
}

export interface SlotOccupantAttributionInput {
  slotPath: string;
  observedAtMs: number;
  /** Legs touching `slot:${slotPath}` in `home_cage_id(slotPath)` (may include orphan/PENDING rows). */
  legs: readonly Pick<CustodyLegV1, 'seq' | 'leg' | 'serial' | 'locRef' | 'delta' | 'intentId' | 'createdAt'>[];
  /** Current shard head `seq` and `pruned_through_seq`. */
  headSeq: number;
  prunedThroughSeq: number;
  /** Map of canonical `intent_id` for each `seq` in `(prunedThroughSeq, headSeq]`. */
  canonicalIntentBySeq: ReadonlyMap<number, string>;
}

export interface SlotOccupantAttributionResult {
  serial?: string;
  unattributedReason?: 'EMPTY_SLOT' | 'HISTORY_PRUNED';
  matchedSeq?: number;
}

/**
 * Pure in-block slot occupant attribution at `observedAtMs` (`03_CORE_ENGINES.md` §4.1.2 H7, T-XID-13):
 * (a) Drops rows failing P-APPEND visibility (`seq > prunedThroughSeq && seq <= headSeq && intentId === canonical(seq)`).
 * (b) Finds greatest surviving `seq` `S*` with `createdAt <= observedAtMs`.
 * (c) Selects the serial with `delta = +1` on `slot:P` inside block `S*` (immune to lexicographic serial tie-break!).
 *     If block `S*` only has `delta = -1` (pull-only), slot was EMPTY -> unattributed (`EMPTY_SLOT`).
 * (d) If no surviving leg exists and `prunedThroughSeq > 0`, returns `HISTORY_PRUNED`.
 */
export function attributeSlotOccupantAtTime(
  input: SlotOccupantAttributionInput,
): SlotOccupantAttributionResult {
  const targetLoc = `slot:${input.slotPath}`;
  let maxSeq = -1;

  const visible: Array<Pick<CustodyLegV1, 'seq' | 'leg' | 'serial' | 'locRef' | 'delta' | 'intentId' | 'createdAt'>> = [];

  for (const row of input.legs) {
    if (row.locRef !== targetLoc) continue;
    if (row.createdAt > input.observedAtMs) continue;
    if (row.seq <= input.prunedThroughSeq || row.seq > input.headSeq) continue;
    if (input.canonicalIntentBySeq.get(row.seq) !== row.intentId) continue;

    visible.push(row);
    if (row.seq > maxSeq) {
      maxSeq = row.seq;
    }
  }

  if (maxSeq === -1) {
    return input.prunedThroughSeq > 0
      ? { unattributedReason: 'HISTORY_PRUNED' }
      : { unattributedReason: 'EMPTY_SLOT' };
  }

  // Inside block maxSeq, find the serial installed (+1) onto slot:P
  for (const row of visible) {
    if (row.seq === maxSeq && row.delta === 1) {
      return { serial: row.serial, matchedSeq: maxSeq };
    }
  }

  // Only -1 leg(s) in S* => card was pulled and slot was empty at observedAtMs
  return { unattributedReason: 'EMPTY_SLOT', matchedSeq: maxSeq };
}
