/**
 * Pure Canonical State Machine Transition Validators for ALL 8 Domain Machines
 * (`02_DATA_STATE_CONCURRENCY.md` §3.3.1 – §3.3.8) + Unexpected-Serial Substitution Matrix (B1).
 *
 * Any transition not listed in §3.3 MUST throw `HotswapError('E_ILLEGAL_TRANSITION', ...)`.
 */
import { isCompatBitsSatisfied } from '../contracts/compat';
import type {
  AckState,
  AssignmentReason,
  BayState,
  CoolingClass,
  LegEventType,
  LotStatus,
  ScanState,
  SerialState,
  SlotState,
  SubstitutionRejectReason,
  WaveStatus,
} from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import { nextRmaState } from './rmaMachine';

export { nextRmaState };

// ---------------------------------------------------------------------------
// 1. topo_slot.slot_state (§3.3.1)
// ---------------------------------------------------------------------------
export type SlotTransitionEvent =
  | 'FAULT_OFFLINE_OR_SWAP'
  | 'FAULT_WARN'
  | 'WARN_EXPIRED'
  | 'RESERVE_FOR_SWAP'
  | 'PULL_SCAN_ONLY'
  | 'INSTALL_SCAN_COMMITTED'
  | 'POWER_ON_VERIFIED'
  | 'ASSIGNMENT_RELEASED'
  | 'REPORT_DOA'
  | 'RECONCILE_REMOVE'
  | 'RECONCILE_INSTALL';

export function transitionSlotState(
  from: SlotState,
  event: SlotTransitionEvent,
  guards: {
    bayState?: BayState;
    claimMatchesWave?: boolean;
    custodyCanonical?: boolean;
    hasEditIssues?: boolean;
  } = {},
): SlotState {
  switch (event) {
    case 'FAULT_OFFLINE_OR_SWAP':
      if (from === 'HEALTHY' || from === 'WARN') return 'FAULTED';
      if (from === 'FAULTED') return 'FAULTED'; // idempotent P-FAULT
      break;
    case 'FAULT_WARN':
      if (from === 'HEALTHY' || from === 'WARN') return 'WARN';
      break;
    case 'WARN_EXPIRED':
      if (from === 'WARN') return 'HEALTHY';
      break;
    case 'RESERVE_FOR_SWAP':
      if (from === 'FAULTED') {
        if (guards.bayState !== 'OK' || !guards.claimMatchesWave) {
          throw new HotswapError(
            'E_ILLEGAL_TRANSITION',
            'FAULTED -> SWAP_IN_PROGRESS requires bay_state=OK and claim_wave_id=W',
          );
        }
        return 'SWAP_IN_PROGRESS';
      }
      break;
    case 'PULL_SCAN_ONLY':
      if (from === 'SWAP_IN_PROGRESS') return 'EMPTY';
      break;
    case 'INSTALL_SCAN_COMMITTED':
      if (from === 'SWAP_IN_PROGRESS' || from === 'EMPTY') {
        if (!guards.custodyCanonical) {
          throw new HotswapError('E_ILLEGAL_TRANSITION', 'Install scan requires canonical custody block');
        }
        return 'SWAP_IN_PROGRESS';
      }
      break;
    case 'POWER_ON_VERIFIED':
      if (from === 'SWAP_IN_PROGRESS') {
        if (!guards.custodyCanonical) {
          throw new HotswapError('E_ILLEGAL_TRANSITION', 'Power-on verification requires canonical custody block');
        }
        return 'HEALTHY';
      }
      break;
    case 'ASSIGNMENT_RELEASED':
    case 'REPORT_DOA':
      if (from === 'SWAP_IN_PROGRESS') return 'FAULTED';
      break;
    case 'RECONCILE_REMOVE':
      if (!guards.hasEditIssues) {
        throw new HotswapError('E_AUTHZ_FORBIDDEN', 'RECONCILE removal requires EDIT_ISSUES');
      }
      return 'EMPTY';
    case 'RECONCILE_INSTALL':
      if (from === 'EMPTY') {
        if (!guards.hasEditIssues) {
          throw new HotswapError('E_AUTHZ_FORBIDDEN', 'RECONCILE install requires EDIT_ISSUES');
        }
        return 'HEALTHY';
      }
      break;
  }
  throw new HotswapError('E_ILLEGAL_TRANSITION', `Illegal topo_slot transition ${from} on ${event}`);
}

// ---------------------------------------------------------------------------
// 2. topo_slot.bay_state (§3.3.2 — Safety Asymmetry INV-06)
// ---------------------------------------------------------------------------
export type BayTransitionEvent =
  | 'AUTO_BAD_BAY'
  | 'AUTO_REPEAT_DOA'
  | 'START_INSPECTION'
  | 'INSPECTOR_CLEAR'
  | 'ADMIN_OVERRIDE_CLEAR';

export interface BayTransitionGuards {
  actorKind: 'AUTOMATION' | 'HUMAN';
  hasEditIssues?: boolean;
  hasAdminister?: boolean;
  checklist?: { riserChecked: boolean; powerChecked: boolean; coolingChecked: boolean };
  reason?: string;
}

export function transitionBayState(
  from: BayState,
  event: BayTransitionEvent,
  guards: BayTransitionGuards,
): { to: BayState; requiresAudit: boolean; raisesOverrideFinding: boolean } {
  if (event === 'AUTO_BAD_BAY' || event === 'AUTO_REPEAT_DOA') {
    if (from === 'OK') {
      return { to: 'QUARANTINED', requiresAudit: false, raisesOverrideFinding: false };
    }
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Automatic bay quarantine only legal from OK, got ${from}`);
  }

  // INV-06: Automation MUST NEVER loosen bay_state to OK (or start inspection)
  if (guards.actorKind === 'AUTOMATION') {
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Automation forbidden from bay transition ${event} (INV-06)`);
  }

  if (event === 'START_INSPECTION' && from === 'QUARANTINED') {
    if (!guards.hasEditIssues) {
      throw new HotswapError('E_AUTHZ_FORBIDDEN', 'START_INSPECTION requires EDIT_ISSUES');
    }
    return { to: 'INSPECTION', requiresAudit: true, raisesOverrideFinding: false };
  }

  if (event === 'INSPECTOR_CLEAR' && from === 'INSPECTION') {
    const cl = guards.checklist;
    const reasonLen = guards.reason?.trim().length ?? 0;
    if (!guards.hasEditIssues) {
      throw new HotswapError('E_AUTHZ_FORBIDDEN', 'INSPECTOR_CLEAR requires EDIT_ISSUES');
    }
    if (!cl || !cl.riserChecked || !cl.powerChecked || !cl.coolingChecked || reasonLen < 20) {
      throw new HotswapError(
        'E_ILLEGAL_TRANSITION',
        'INSPECTION -> OK requires completed checklist (riser, power, cooling) and reason >= 20 chars',
      );
    }
    return { to: 'OK', requiresAudit: true, raisesOverrideFinding: false };
  }

  if (event === 'ADMIN_OVERRIDE_CLEAR' && from === 'QUARANTINED') {
    const reasonLen = guards.reason?.trim().length ?? 0;
    if (!guards.hasAdminister) {
      throw new HotswapError('E_AUTHZ_FORBIDDEN', 'ADMIN_OVERRIDE_CLEAR requires ADMINISTER');
    }
    if (reasonLen === 0) {
      throw new HotswapError('E_ILLEGAL_TRANSITION', 'ADMIN_OVERRIDE_CLEAR requires a reason');
    }
    return { to: 'OK', requiresAudit: true, raisesOverrideFinding: true };
  }

  throw new HotswapError('E_ILLEGAL_TRANSITION', `Illegal bay_state transition ${from} on ${event}`);
}

// ---------------------------------------------------------------------------
// 3. serial_unit.state (§3.3.3)
// ---------------------------------------------------------------------------
export type SerialTransitionEvent = LegEventType | 'BENCH_IN';

export function transitionSerialState(
  from: SerialState | null,
  event: SerialTransitionEvent,
  toOverride?: SerialState,
): { to: SerialState; writesCustodyLegs: boolean } {
  if (event === 'RECONCILE') {
    if (!toOverride) {
      throw new HotswapError('E_ILLEGAL_TRANSITION', 'RECONCILE requires explicit target serial state');
    }
    return { to: toOverride, writesCustodyLegs: true };
  }
  if (from === null && (event === 'GENESIS' || event === 'RMA_RECEIVE')) {
    const target = toOverride ?? (event === 'RMA_RECEIVE' ? 'BURN_IN' : 'SPARE_AVAIL');
    if (target === 'SPARE_AVAIL' || target === 'INSTALLED' || target === 'BURN_IN') {
      return { to: target, writesCustodyLegs: true };
    }
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Illegal GENESIS/RMA_RECEIVE target state ${target}`);
  }
  if (from === 'SPARE_AVAIL' && event === 'RESERVE') return { to: 'RESERVED', writesCustodyLegs: true };
  if (from === 'RESERVED' && event === 'RELEASE') return { to: 'SPARE_AVAIL', writesCustodyLegs: true };
  if ((from === 'RESERVED' || from === 'SPARE_AVAIL') && event === 'SWAP_INSTALL') {
    return { to: 'INSTALLED', writesCustodyLegs: true };
  }
  if (from === 'INSTALLED' && event === 'SWAP_PULL') return { to: 'PULLED', writesCustodyLegs: true };
  if (from === 'PULLED' && event === 'BENCH_IN') {
    // State-only CAS: location unchanged (bench:C -> bench:C), writes ZERO custody legs (§3.3.3)
    return { to: 'QUARANTINED', writesCustodyLegs: false };
  }
  if (from === 'QUARANTINED' && event === 'BURN_IN_START') return { to: 'BURN_IN', writesCustodyLegs: true };
  if (from === 'BURN_IN' && event === 'RESTOCK') return { to: 'SPARE_AVAIL', writesCustodyLegs: true };
  if (from === 'BURN_IN' && event === 'BURN_IN_FAIL') return { to: 'QUARANTINED', writesCustodyLegs: true };
  if (from === 'QUARANTINED' && event === 'RMA_OUT') return { to: 'RMA_SHIPPED', writesCustodyLegs: true };
  if ((from === 'RMA_SHIPPED' || from === 'QUARANTINED') && event === 'ARCHIVE') {
    return { to: 'RETIRED_ARCHIVE', writesCustodyLegs: true };
  }
  if (from === 'SPARE_AVAIL' && (event === 'TRANSFER_OUT' || event === 'TRANSFER_IN')) {
    return { to: 'SPARE_AVAIL', writesCustodyLegs: true };
  }

  throw new HotswapError('E_ILLEGAL_TRANSITION', `Illegal serial_unit transition ${String(from)} on ${event}`);
}

// ---------------------------------------------------------------------------
// 4. swap_wave.status (§3.3.4)
// ---------------------------------------------------------------------------
export type WaveTransitionEvent =
  | 'PLAN_CREATE'
  | 'EXPIRE'
  | 'COMMIT_START'
  | 'COMMIT_ACTIVATE'
  | 'COMMIT_REVERT'
  | 'ALL_VERIFIED'
  | 'CLOSE_VALIDATED'
  | 'CANCEL';

export function transitionWaveStatus(
  from: WaveStatus | null,
  event: WaveTransitionEvent,
  guards: {
    certVerified?: boolean;
    planDigestMatches?: boolean;
    latestOpenEmpty?: boolean;
    hasOpenScannedOrException?: boolean;
  } = {},
): WaveStatus {
  if (from === null && event === 'PLAN_CREATE') {
    if (!guards.certVerified) {
      throw new HotswapError('E_CERT_INVALID', 'Wave plan requires verified dual certificate (INV-08)');
    }
    return 'PLANNED';
  }
  if (from === 'PLANNED' && event === 'EXPIRE') return 'EXPIRED';
  if (from === 'PLANNED' && event === 'COMMIT_START') {
    if (!guards.planDigestMatches) {
      throw new HotswapError('E_STALE_PLAN', 'commit-wave plan_digest mismatch');
    }
    return 'COMMITTING';
  }
  if (from === 'COMMITTING' && event === 'COMMIT_ACTIVATE') return 'ACTIVE';
  if (from === 'COMMITTING' && event === 'COMMIT_REVERT') return 'PLANNED';
  if (from === 'ACTIVE' && event === 'ALL_VERIFIED') {
    if (!guards.latestOpenEmpty) {
      throw new HotswapError('E_ILLEGAL_TRANSITION', 'ACTIVE -> VERIFIED requires latestOpen(W) = empty');
    }
    return 'VERIFIED';
  }
  if (from === 'VERIFIED' && event === 'CLOSE_VALIDATED') return 'CLOSED';
  if ((from === 'PLANNED' || from === 'ACTIVE') && event === 'CANCEL') {
    if (guards.hasOpenScannedOrException) {
      throw new HotswapError(
        'E_ILLEGAL_TRANSITION',
        'Cannot cancel wave while any latest assignment is PULLED_SCANNED, INSTALLED_SCANNED, or EXCEPTION',
      );
    }
    return 'CANCELLED';
  }

  throw new HotswapError('E_ILLEGAL_TRANSITION', `Illegal swap_wave transition ${String(from)} on ${event}`);
}

// ---------------------------------------------------------------------------
// 5. swap_assignment.scan_state (§3.3.5) + Substitution Matrix (B1)
// ---------------------------------------------------------------------------
export type ScanTransitionEvent =
  | 'RESERVE_SPARE'
  | 'MARK_EXPEDITE'
  | 'SCAN_PULL_ONLY'
  | 'SCAN_INSTALL'
  | 'CONFIRM_POWER_ON'
  | 'REPORT_DOA'
  | 'RAISE_EXCEPTION'
  | 'RESOLVE_EXCEPTION'
  | 'RELEASE';

export function transitionScanState(
  from: ScanState,
  event: ScanTransitionEvent,
  options: {
    resolveTo?: 'RESERVED' | 'PULLED_SCANNED' | 'INSTALLED_SCANNED';
    releaseReason?: AssignmentReason;
  } = {},
): ScanState {
  switch (event) {
    case 'RESERVE_SPARE':
      if (from === 'PLANNED') return 'RESERVED';
      break;
    case 'MARK_EXPEDITE':
      if (from === 'PLANNED') return 'EXPEDITE_PENDING';
      break;
    case 'SCAN_PULL_ONLY':
      if (from === 'RESERVED') return 'PULLED_SCANNED';
      break;
    case 'SCAN_INSTALL':
      if (from === 'RESERVED' || from === 'PULLED_SCANNED') return 'INSTALLED_SCANNED';
      break;
    case 'CONFIRM_POWER_ON':
      if (from === 'INSTALLED_SCANNED') return 'VERIFIED';
      break;
    case 'REPORT_DOA':
      // Explicitly ONLY from INSTALLED_SCANNED (power-on window) — NEVER re-opens VERIFIED! (D17)
      if (from === 'INSTALLED_SCANNED') return 'FAILED_DOA';
      break;
    case 'RAISE_EXCEPTION':
      if (from === 'RESERVED' || from === 'PULLED_SCANNED') return 'EXCEPTION';
      break;
    case 'RESOLVE_EXCEPTION':
      if (from === 'EXCEPTION' && options.resolveTo) return options.resolveTo;
      break;
    case 'RELEASE':
      if (from === 'RESERVED' || from === 'EXPEDITE_PENDING' || from === 'PLANNED') {
        if (!options.releaseReason) {
          throw new HotswapError('E_ILLEGAL_TRANSITION', 'RELEASE requires an explicit AssignmentReason');
        }
        return 'RELEASED';
      }
      break;
  }
  throw new HotswapError('E_ILLEGAL_TRANSITION', `Illegal scan_state transition ${from} on ${event}`);
}

export interface SubstitutionCandidateUnit {
  serial: string;
  state: SerialState;
  locationRef: string;
  skuClass: string;
  coolingClass: CoolingClass;
  compatBits: number;
  vbiosInt: number;
  lotQuarantined: boolean;
  ntfCount: number;
  pendingIntent: string | null;
}

export interface SubstitutionSlotSpec {
  requiredSku: string;
  coolingClass: CoolingClass;
  compatBits: number;
  minVbiosInt: number;
  sourceCageId: string;
}

export type SubstitutionDecision =
  | { decision: 'ACCEPT_SAME_CAGE'; actualCageId: string }
  | { decision: 'HELD_FOR_NOC'; exceptionCode: 'SUBSTITUTION_CROSS_CAGE'; actualCageId: string }
  | {
      decision: 'REJECT';
      reason: SubstitutionRejectReason;
      raisesDriftOnSlot: boolean;
      raisesDriftOnOtherSlot?: string;
    };

/**
 * Pure Unexpected-Serial Substitution Matrix evaluator (`02_DATA_STATE_CONCURRENCY.md` §3.3.5 B1).
 */
export function evaluateUnexpectedSubstitution(
  unit: SubstitutionCandidateUnit | null,
  slot: SubstitutionSlotSpec,
): SubstitutionDecision {
  if (!unit) {
    return { decision: 'REJECT', reason: 'UNKNOWN_SERIAL', raisesDriftOnSlot: false };
  }

  // State checks first (matching exact B1 table)
  if (unit.state === 'RESERVED') {
    return { decision: 'REJECT', reason: 'RESERVED_ELSEWHERE', raisesDriftOnSlot: false };
  }
  if (unit.state === 'INSTALLED') {
    const otherSlot = unit.locationRef.startsWith('slot:') ? unit.locationRef.slice(5) : undefined;
    return {
      decision: 'REJECT',
      reason: 'INSTALLED_ELSEWHERE',
      raisesDriftOnSlot: true,
      ...(otherSlot ? { raisesDriftOnOtherSlot: otherSlot } : {}),
    };
  }
  if (unit.state !== 'SPARE_AVAIL') {
    return { decision: 'REJECT', reason: 'NOT_A_SPARE', raisesDriftOnSlot: true };
  }
  if (unit.pendingIntent !== null) {
    return { decision: 'REJECT', reason: 'STATE', raisesDriftOnSlot: false };
  }

  // INV-07 physical & safety compatibility checks
  if (unit.skuClass !== slot.requiredSku) {
    return { decision: 'REJECT', reason: 'SKU', raisesDriftOnSlot: false };
  }
  if (unit.coolingClass !== slot.coolingClass) {
    return { decision: 'REJECT', reason: 'COOLING', raisesDriftOnSlot: false };
  }
  if (!isCompatBitsSatisfied(unit.compatBits, slot.compatBits)) {
    return { decision: 'REJECT', reason: 'COMPAT', raisesDriftOnSlot: false };
  }
  if (unit.vbiosInt < slot.minVbiosInt) {
    return { decision: 'REJECT', reason: 'VBIOS', raisesDriftOnSlot: false };
  }
  if (unit.lotQuarantined) {
    return { decision: 'REJECT', reason: 'LOT', raisesDriftOnSlot: false };
  }
  if (unit.ntfCount >= 2) {
    return { decision: 'REJECT', reason: 'NTF', raisesDriftOnSlot: false };
  }

  if (!unit.locationRef.startsWith('cage:')) {
    return { decision: 'REJECT', reason: 'STATE', raisesDriftOnSlot: false };
  }
  const actualCageId = unit.locationRef.slice(5);
  if (actualCageId === slot.sourceCageId) {
    return { decision: 'ACCEPT_SAME_CAGE', actualCageId };
  }
  return {
    decision: 'HELD_FOR_NOC',
    exceptionCode: 'SUBSTITUTION_CROSS_CAGE',
    actualCageId,
  };
}

// ---------------------------------------------------------------------------
// 7. netbox_delta.ack_state (§3.3.7)
// ---------------------------------------------------------------------------
export type NetboxAckTransitionEvent = 'PUBLISH' | 'ACK' | 'REJECT' | 'SUPERSEDE';

export function transitionNetboxAckState(
  from: AckState,
  event: NetboxAckTransitionEvent,
): AckState {
  if (event === 'PUBLISH' && from === 'PENDING') return 'PUBLISHED';
  if (event === 'ACK' && (from === 'PUBLISHED' || from === 'PENDING')) return 'ACKED';
  if (event === 'ACK' && from === 'SUPERSEDED') return 'SUPERSEDED'; // B5 late ACK keeps SUPERSEDED
  if (event === 'REJECT' && from === 'PUBLISHED') return 'REJECTED';
  if (event === 'SUPERSEDE' && (from === 'PENDING' || from === 'PUBLISHED')) return 'SUPERSEDED';
  throw new HotswapError('E_ILLEGAL_TRANSITION', `Illegal netbox_delta ack_state transition ${from} on ${event}`);
}

// ---------------------------------------------------------------------------
// 8. lot_health.status (§3.3.8 — Sticky Quarantine)
// ---------------------------------------------------------------------------
export function transitionLotStatus(
  from: LotStatus,
  to: LotStatus,
  guards: { actorKind: 'AUTOMATION' | 'HUMAN'; hasAdminister?: boolean; reason?: string },
): LotStatus {
  if (from === to) return to;

  if (guards.actorKind === 'AUTOMATION') {
    if (from === 'QUARANTINED' || from === 'RELEASED_OVERRIDE') {
      throw new HotswapError(
        'E_ILLEGAL_TRANSITION',
        `Automation cannot release sticky lot status ${from} -> ${to} (INV-06)`,
      );
    }
    if (to === 'RELEASED_OVERRIDE') {
      throw new HotswapError('E_ILLEGAL_TRANSITION', 'Automation cannot set RELEASED_OVERRIDE');
    }
    return to;
  }

  // Human override: QUARANTINED -> RELEASED_OVERRIDE requires ADMINISTER + reason
  if (from === 'QUARANTINED' && to === 'RELEASED_OVERRIDE') {
    if (!guards.hasAdminister || !guards.reason || guards.reason.trim().length === 0) {
      throw new HotswapError(
        'E_AUTHZ_FORBIDDEN',
        'QUARANTINED -> RELEASED_OVERRIDE requires ADMINISTER and a non-empty reason',
      );
    }
    return 'RELEASED_OVERRIDE';
  }

  throw new HotswapError('E_ILLEGAL_TRANSITION', `Illegal lot_health transition ${from} -> ${to}`);
}
