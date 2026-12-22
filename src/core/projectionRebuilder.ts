/**
 * Pure Deterministic Ledger-to-Projection Rebuilder (`ARM-6`, `INV-05`).
 *
 * Reconstructs expected `serial_unit` locations/states and `topo_slot.installed_sn`
 * strictly from canonical `custody_leg` blocks (zero IO, zero `@forge/*`).
 * Used by Detective (`detective.ts`) and Formal/Simulation tests to verify that
 * materialized SQL projections match the cryptographic custody ledger 1:1.
 */
import type { CustodyLegV1 } from '../contracts/custody';
import type { SerialState } from '../contracts/enums';
import { compareAscii } from './ports';

export interface RebuiltSerialProjection {
  serial: string;
  locationRef: string;
  expectedState: SerialState;
  lastCageId: string;
  lastSeq: number;
  lastIntentId: string;
  lastEventType: CustodyLegV1['eventType'];
}

export interface ProjectionDriftItem {
  kind: 'SERIAL_LOCATION_DRIFT' | 'SLOT_OCCUPANT_DRIFT';
  subject: string;
  rebuiltValue: string | null;
  liveValue: string | null;
  lastIntentId?: string;
}

export interface RebuiltLedgerProjection {
  serials: Map<string, RebuiltSerialProjection>;
  slotOccupants: Map<string, string>;
  blocksProcessed: number;
}

function inferStateFromLocationAndEvent(
  locRef: string,
  eventType: CustodyLegV1['eventType'],
): SerialState {
  if (locRef.startsWith('slot:')) return 'INSTALLED';
  if (locRef.startsWith('cage:')) return 'SPARE_AVAIL';
  if (locRef.startsWith('resv:')) return 'RESERVED';
  if (locRef.startsWith('burnin:')) return 'BURN_IN';
  if (locRef.startsWith('oem:')) return 'RMA_SHIPPED';
  if (locRef === 'external:archive') return 'RETIRED_ARCHIVE';
  if (locRef.startsWith('bench:')) {
    return eventType === 'BURN_IN_FAIL' ? 'QUARANTINED' : 'PULLED';
  }
  return 'QUARANTINED';
}

/**
 * Deterministically folds all canonical `custody_leg` records across cages into
 * rebuilt `serial_unit` locations and `topo_slot.installed_sn` occupancy.
 */
export function rebuildProjectionsFromLedger(
  canonicalLegs: readonly CustodyLegV1[],
): RebuiltLedgerProjection {
  // Order deterministically by per-serial monotonic version, then timestamp, cage, seq, leg
  const ordered = [...canonicalLegs].sort(
    (a, b) =>
      a.serialVersion - b.serialVersion ||
      a.createdAt - b.createdAt ||
      compareAscii(a.cageId, b.cageId) ||
      a.seq - b.seq ||
      a.leg - b.leg,
  );

  const serials = new Map<string, RebuiltSerialProjection>();
  const seenBlocks = new Set<string>();

  for (const leg of ordered) {
    seenBlocks.add(`${leg.cageId}:${leg.seq}`);
    // Only destination (+1) legs establish the new location after each atomic custody block
    if (leg.delta !== 1) continue;
    serials.set(leg.serial, {
      serial: leg.serial,
      locationRef: leg.locRef,
      expectedState: inferStateFromLocationAndEvent(leg.locRef, leg.eventType),
      lastCageId: leg.cageId,
      lastSeq: leg.seq,
      lastIntentId: leg.intentId,
      lastEventType: leg.eventType,
    });
  }

  const slotOccupants = new Map<string, string>();
  for (const [sn, proj] of serials) {
    if (proj.locationRef.startsWith('slot:')) {
      slotOccupants.set(proj.locationRef.slice(5), sn);
    }
  }

  return {
    serials,
    slotOccupants,
    blocksProcessed: seenBlocks.size,
  };
}

/**
 * Compares ledger-rebuilt projections against live `serial_unit` and `topo_slot` rows.
 * Skips any slot currently claimed/in-flight (`SWAP_IN_PROGRESS` or non-null `claimWaveId`) per `ARM-9`.
 */
export function diffRebuiltVsLiveProjections(params: {
  rebuilt: RebuiltLedgerProjection;
  liveSerialLocations: ReadonlyMap<string, string>;
  liveSlots: readonly {
    slotPath: string;
    installedSn: string | null;
    slotState?: string;
    claimWaveId?: string | null;
  }[];
}): ProjectionDriftItem[] {
  const drifts: ProjectionDriftItem[] = [];

  for (const [sn, proj] of params.rebuilt.serials) {
    const liveLoc = params.liveSerialLocations.get(sn) ?? null;
    if (liveLoc !== null && liveLoc !== proj.locationRef) {
      drifts.push({
        kind: 'SERIAL_LOCATION_DRIFT',
        subject: sn,
        rebuiltValue: proj.locationRef,
        liveValue: liveLoc,
        lastIntentId: proj.lastIntentId,
      });
    }
  }

  for (const slot of params.liveSlots) {
    if (slot.slotState === 'SWAP_IN_PROGRESS' || slot.claimWaveId) {
      continue;
    }
    const rebuiltSn = params.rebuilt.slotOccupants.get(slot.slotPath) ?? null;
    const liveSn = slot.installedSn ?? null;
    if (rebuiltSn !== liveSn) {
      drifts.push({
        kind: 'SLOT_OCCUPANT_DRIFT',
        subject: slot.slotPath,
        rebuiltValue: rebuiltSn,
        liveValue: liveSn,
      });
    }
  }

  return drifts;
}
