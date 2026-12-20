/**
 * Engine 6 — Bidirectional NetBox PATCH Compiler, Dedupe/Order Keys & Monotone Supersession
 * (`02_DATA_STATE_CONCURRENCY.md` §3.3.7, `03_CORE_ENGINES.md` §4.6, B5, M9, T-DRIFT-04/09/10).
 */
import type { AckState, DeltaOrigin, NetboxTargetKind } from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import {
  NetboxDeltaV1Schema,
  type NetboxDeltaV1,
  type NetboxSelector,
} from '../contracts/netbox';
import { compareAscii } from './ports';

export interface CompileNetboxPatchInput {
  deltaId: string;
  cageId: string;
  custodySeq: number;
  slotPath: string;
  origin: DeltaOrigin;
  /** Required when `origin === 'DRIFT'` to form `'D|<runId>|<slotPath>'`. */
  driftRunId?: string;
  targetKind: NetboxTargetKind;
  netboxObjectId: number | null;
  selector: NetboxSelector;
  /** Expected current NetBox serial (precondition). */
  preconditionSerial: string | null;
  /** Populated when superseding an already-PUBLISHED delta (B5). */
  preconditionAltSerial?: string | null;
  /** New serial from Ledger (`null` compiles to `body.serial = ""`). */
  newSerial: string | null;
  /** Issue key or wave reference stored in `custom_fields.hotswap_ref`. */
  hotswapRef: string;
}

export interface CompiledNetboxDelta {
  dedupeKey: string;
  orderKey: string;
  patch: NetboxDeltaV1;
}

/**
 * Dedupe key (`02` §3.3.7, `03` §4.6):
 * - CUSTODY: `C|<cageId>|<custodySeq>|<slotPath>`
 * - DRIFT:   `D|<runId>|<slotPath>`
 */
export function makeNetboxDedupeKey(params: {
  origin: DeltaOrigin;
  cageId: string;
  custodySeq: number;
  slotPath: string;
  driftRunId?: string;
}): string {
  if (params.origin === 'CUSTODY') {
    return `C|${params.cageId}|${params.custodySeq}|${params.slotPath}`;
  }
  if (!params.driftRunId) {
    throw new HotswapError('E_VALIDATION', 'DRIFT delta requires driftRunId for dedupe_key');
  }
  return `D|${params.driftRunId}|${params.slotPath}`;
}

/**
 * Exact 36-char monotone `order_key`: `LPAD(custody_seq, 10, '0') || delta_id` (`02` §3.2 & §3.3.7).
 */
export function makeNetboxOrderKey(custodySeq: number, deltaId: string): string {
  if (!Number.isInteger(custodySeq) || custodySeq < 0 || custodySeq > 9_999_999_999) {
    throw new HotswapError('E_VALIDATION', `Invalid custodySeq for order_key: ${custodySeq}`);
  }
  return `${String(custodySeq).padStart(10, '0')}${deltaId}`;
}

export function buildNetboxPatchPath(targetKind: NetboxTargetKind, id: number | null): string {
  const idSegment = id !== null ? String(id) : '{id}';
  return targetKind === 'MODULE'
    ? `/api/dcim/modules/${idSegment}/`
    : `/api/dcim/inventory-items/${idSegment}/`;
}

export function compileNetboxPatch(input: CompileNetboxPatchInput): CompiledNetboxDelta {
  const dedupeKey = makeNetboxDedupeKey({
    origin: input.origin,
    cageId: input.cageId,
    custodySeq: input.custodySeq,
    slotPath: input.slotPath,
    driftRunId: input.driftRunId,
  });
  const orderKey = makeNetboxOrderKey(input.custodySeq, input.deltaId);

  const patch: NetboxDeltaV1 = {
    v: 1,
    deltaId: input.deltaId,
    cageId: input.cageId,
    custodySeq: input.custodySeq,
    slotPath: input.slotPath,
    origin: input.origin,
    target: {
      kind: input.targetKind,
      id: input.netboxObjectId,
      selector: input.selector,
    },
    precondition: {
      serial: input.preconditionSerial,
      altSerial: input.preconditionAltSerial ?? null,
    },
    request: {
      method: 'PATCH',
      path: buildNetboxPatchPath(input.targetKind, input.netboxObjectId),
      body: {
        serial: input.newSerial ?? '',
        custom_fields: {
          hotswap_custody_seq: input.custodySeq,
          hotswap_ref: input.hotswapRef,
        },
      },
    },
  };

  // Validate compiled delta strictly against contract schema
  const checked = NetboxDeltaV1Schema.safeParse(patch);
  if (!checked.success) {
    throw new HotswapError('E_VALIDATION', `Compiled NetBox patch failed schema validation: ${checked.error.message}`);
  }

  return { dedupeKey, orderKey, patch: checked.data };
}

export interface TrackedNetboxDelta {
  deltaId: string;
  slotPath: string;
  dedupeKey: string;
  orderKey: string;
  ackState: AckState;
  newSerial: string | null;
  patch: NetboxDeltaV1;
  ackedAt: number;
}

/**
 * Pure reference model of `02` §3.3.7 monotone `order_key` supersession + `precondition_alt_serial` (B5, M9).
 * Guarantees:
 * - Duplicate `dedupeKey` is an idempotent no-op (zero duplicate key error).
 * - Under ANY arrival ordering of concurrent deltas for the same `slotPath`, exactly ONE live
 *   (`PENDING` or `PUBLISHED`) delta — the one with greatest `orderKey` — survives.
 * - Superseding an already-`PUBLISHED` delta populates `precondition.altSerial` with that delta's `newSerial`.
 */
export function applyDeltaInsertAndSupersession(
  existing: readonly TrackedNetboxDelta[],
  incoming: TrackedNetboxDelta,
): {
  inserted: boolean;
  deltas: TrackedNetboxDelta[];
  supersededDeltaIds: string[];
} {
  // INSERT IGNORE via uk_dedupe
  if (existing.some((d) => d.dedupeKey === incoming.dedupeKey)) {
    return { inserted: false, deltas: existing.slice(), supersededDeltaIds: [] };
  }

  const supersededDeltaIds: string[] = [];
  let bestAltOrderKey = '';
  let carriedAltSerial: string | null = null;
  let hasHigherLive = false;

  const next = existing.map((d) => {
    if (d.slotPath !== incoming.slotPath) return d;
    if (d.ackState !== 'PENDING' && d.ackState !== 'PUBLISHED') return d;

    const cmp = compareAscii(d.orderKey, incoming.orderKey);
    if (cmp < 0) {
      supersededDeltaIds.push(d.deltaId);
      // Carry forward PUBLISHED.newSerial OR an inherited altSerial from an unpublished PENDING delta (B5)
      const candidateAlt =
        d.ackState === 'PUBLISHED' ? d.newSerial : (d.patch.precondition.altSerial ?? null);
      if (candidateAlt !== null && (carriedAltSerial === null || compareAscii(d.orderKey, bestAltOrderKey) > 0)) {
        bestAltOrderKey = d.orderKey;
        carriedAltSerial = candidateAlt;
      }
      return { ...d, ackState: 'SUPERSEDED' as const };
    } else if (cmp > 0) {
      hasHigherLive = true;
    }
    return d;
  });

  // If incoming arrived late (lower order_key than an already-live delta), incoming is immediately SUPERSEDED
  let finalIncoming: TrackedNetboxDelta = {
    ...incoming,
    ackState: hasHigherLive ? 'SUPERSEDED' : incoming.ackState,
  };

  if (!hasHigherLive && carriedAltSerial !== null) {
    finalIncoming = {
      ...finalIncoming,
      patch: {
        ...finalIncoming.patch,
        precondition: {
          ...finalIncoming.patch.precondition,
          altSerial: carriedAltSerial,
        },
      },
    };
  }

  next.push(finalIncoming);
  return { inserted: true, deltas: next, supersededDeltaIds };
}

/**
 * Applies a runner ACK to a tracked delta (`02` §3.3.7 B5 late-ACK anti-wedge rule):
 * a late ACK arriving for a `SUPERSEDED` delta records `ackedAt` ONLY while keeping `ackState = 'SUPERSEDED'`.
 */
export function applyDeltaAck(
  delta: TrackedNetboxDelta,
  outcome: 'ACKED' | 'REJECTED',
  ackedAtMs: number,
): TrackedNetboxDelta {
  if (delta.ackState === 'SUPERSEDED') {
    return { ...delta, ackedAt: ackedAtMs };
  }
  return { ...delta, ackState: outcome, ackedAt: ackedAtMs };
}
