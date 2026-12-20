/**
 * Engine 5 — RMA Lineage State Machine (`02_DATA_STATE_CONCURRENCY.md` §3.3.6, `03_CORE_ENGINES.md` §4.5, T-RMA-01..06).
 */
import type { BurnInVerdict, RmaState } from '../contracts/enums';
import { HotswapError } from '../contracts/errors';

export type RmaEvent =
  | 'OPEN_FROM_QUARANTINE'
  | 'BENCH_DIAG_PASS'
  | 'BENCH_DIAG_FAIL'
  | 'START_NTF_BURN_IN'
  | 'REQUEST_OEM_RMA'
  | 'SHIP_TO_OEM'
  | 'RECEIVE_REPLACEMENT'
  | 'RESTOCK_REPLACEMENT'
  | 'REPLACEMENT_DOA_FAIL'
  | 'CLOSE_CREDIT'
  | 'CLOSE_SCRAP';

export interface RmaTransitionEvidence {
  triggerEventId?: string;
  burnInVerdict?: BurnInVerdict;
  diagLevel?: number;
  hasRemapFailure?: boolean;
  /** True if history contains XID 64, XID 95, or SMI:REMAP_FAILURE. */
  hasFlaggedRmaEvent?: boolean;
  oemRmaRef?: string;
  replacementSerial?: string;
  soakElapsed?: boolean;
  reason?: string;
}

export type RmaSideEffect =
  | 'CREATE_RMA_CASE'
  | 'SERIAL_TO_BURN_IN'
  | 'INCREMENT_NTF_COUNT'
  | 'CUSTODY_RMA_OUT'
  | 'CUSTODY_RMA_RECEIVE_INHERIT_LINEAGE'
  | 'CUSTODY_RESTOCK'
  | 'OPEN_REPLACEMENT_RMA_CASE'
  | 'RECOMPUTE_LEMON_LEVEL'
  | 'CUSTODY_ARCHIVE_SERIAL';

export interface RmaTransitionOutcome {
  from: RmaState | null;
  to: RmaState;
  sideEffects: RmaSideEffect[];
}

export function nextRmaState(
  from: RmaState | null,
  event: RmaEvent,
  evidence: RmaTransitionEvidence = {},
): RmaTransitionOutcome {
  if (from === null && event === 'OPEN_FROM_QUARANTINE') {
    if (!evidence.triggerEventId || evidence.triggerEventId.trim().length === 0) {
      throw new HotswapError('E_ILLEGAL_TRANSITION', 'OPEN_BENCH requires trigger_event_id');
    }
    return { from, to: 'OPEN_BENCH', sideEffects: ['CREATE_RMA_CASE', 'RECOMPUTE_LEMON_LEVEL'] };
  }

  switch (from) {
    case 'OPEN_BENCH': {
      if (event === 'BENCH_DIAG_PASS') {
        const levelOk = typeof evidence.diagLevel === 'number' && evidence.diagLevel >= 3;
        if (evidence.burnInVerdict !== 'PASS' || !levelOk || evidence.hasRemapFailure) {
          throw new HotswapError(
            'E_ILLEGAL_TRANSITION',
            'OPEN_BENCH -> BENCH_PASS_NTF requires burn_in_result PASS at level >= 3 with no remap failure',
          );
        }
        return { from, to: 'BENCH_PASS_NTF', sideEffects: [] };
      }
      if (event === 'BENCH_DIAG_FAIL') {
        if (evidence.burnInVerdict !== 'FAIL' && !evidence.hasFlaggedRmaEvent) {
          throw new HotswapError(
            'E_ILLEGAL_TRANSITION',
            'OPEN_BENCH -> BENCH_FAIL requires burn_in_result FAIL or flagged RMA event (XID 64/95 or remap failure)',
          );
        }
        return { from, to: 'BENCH_FAIL', sideEffects: [] };
      }
      break;
    }

    case 'BENCH_PASS_NTF': {
      if (event === 'START_NTF_BURN_IN') {
        return {
          from,
          to: 'CLOSED_NTF',
          sideEffects: ['SERIAL_TO_BURN_IN', 'INCREMENT_NTF_COUNT', 'RECOMPUTE_LEMON_LEVEL'],
        };
      }
      break;
    }

    case 'BENCH_FAIL': {
      if (event === 'REQUEST_OEM_RMA') {
        if (!evidence.oemRmaRef || evidence.oemRmaRef.trim().length === 0) {
          throw new HotswapError('E_ILLEGAL_TRANSITION', 'BENCH_FAIL -> RMA_REQUESTED requires oem_rma_ref');
        }
        return { from, to: 'RMA_REQUESTED', sideEffects: [] };
      }
      if (event === 'CLOSE_CREDIT') {
        if (!evidence.reason || evidence.reason.trim().length === 0) {
          throw new HotswapError('E_ILLEGAL_TRANSITION', 'BENCH_FAIL -> CLOSED_CREDIT requires reason');
        }
        return { from, to: 'CLOSED_CREDIT', sideEffects: ['CUSTODY_ARCHIVE_SERIAL'] };
      }
      if (event === 'CLOSE_SCRAP') {
        if (!evidence.reason || evidence.reason.trim().length === 0) {
          throw new HotswapError('E_ILLEGAL_TRANSITION', 'BENCH_FAIL -> CLOSED_SCRAPPED requires reason');
        }
        return { from, to: 'CLOSED_SCRAPPED', sideEffects: ['CUSTODY_ARCHIVE_SERIAL'] };
      }
      break;
    }

    case 'RMA_REQUESTED': {
      if (event === 'SHIP_TO_OEM') {
        return { from, to: 'SHIPPED', sideEffects: ['CUSTODY_RMA_OUT'] };
      }
      break;
    }

    case 'SHIPPED': {
      if (event === 'RECEIVE_REPLACEMENT') {
        if (!evidence.replacementSerial || evidence.replacementSerial.trim().length === 0) {
          throw new HotswapError(
            'E_ILLEGAL_TRANSITION',
            'SHIPPED -> REPLACEMENT_RECEIVED requires replacementSerial',
          );
        }
        return {
          from,
          to: 'REPLACEMENT_RECEIVED',
          sideEffects: ['CUSTODY_RMA_RECEIVE_INHERIT_LINEAGE'],
        };
      }
      if (event === 'CLOSE_CREDIT') {
        if (!evidence.reason || evidence.reason.trim().length === 0) {
          throw new HotswapError('E_ILLEGAL_TRANSITION', 'SHIPPED -> CLOSED_CREDIT requires reason');
        }
        return { from, to: 'CLOSED_CREDIT', sideEffects: ['CUSTODY_ARCHIVE_SERIAL'] };
      }
      if (event === 'CLOSE_SCRAP') {
        if (!evidence.reason || evidence.reason.trim().length === 0) {
          throw new HotswapError('E_ILLEGAL_TRANSITION', 'SHIPPED -> CLOSED_SCRAPPED requires reason');
        }
        return { from, to: 'CLOSED_SCRAPPED', sideEffects: ['CUSTODY_ARCHIVE_SERIAL'] };
      }
      break;
    }

    case 'REPLACEMENT_RECEIVED': {
      if (event === 'RESTOCK_REPLACEMENT') {
        if (evidence.burnInVerdict !== 'PASS' || !evidence.soakElapsed) {
          throw new HotswapError(
            'E_ILLEGAL_TRANSITION',
            'REPLACEMENT_RECEIVED -> CLOSED_RESTOCKED requires burn-in PASS and elapsed soak window',
          );
        }
        return { from, to: 'CLOSED_RESTOCKED', sideEffects: ['CUSTODY_RESTOCK'] };
      }
      if (event === 'REPLACEMENT_DOA_FAIL') {
        if (evidence.burnInVerdict !== 'FAIL') {
          throw new HotswapError(
            'E_ILLEGAL_TRANSITION',
            'REPLACEMENT_DOA_FAIL requires burn-in FAIL evidence',
          );
        }
        return {
          from,
          to: 'REPLACEMENT_RECEIVED',
          sideEffects: ['OPEN_REPLACEMENT_RMA_CASE', 'RECOMPUTE_LEMON_LEVEL'],
        };
      }
      break;
    }

    default:
      break;
  }

  throw new HotswapError(
    'E_ILLEGAL_TRANSITION',
    `Illegal RMA transition from ${String(from)} on event ${event}`,
  );
}

export interface LineageInheritance {
  serial: string;
  lineageId: string;
  generation: number;
  lotId: string;
}

/**
 * RMA_RECEIVE replacement genesis lineage inheritance (`03_CORE_ENGINES.md` §4.5):
 * inherits `lineageId`, increments `generation + 1`, keeps replacement's own manufacturing `lotId`.
 */
export function deriveReplacementLineage(params: {
  originalLineageId: string;
  originalGeneration: number;
  replacementSerial: string;
  replacementLotId: string;
}): LineageInheritance {
  return {
    serial: params.replacementSerial,
    lineageId: params.originalLineageId,
    generation: params.originalGeneration + 1,
    lotId: params.replacementLotId,
  };
}
