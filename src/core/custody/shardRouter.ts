/**
 * Deterministic Custody Shard Router (`02_DATA_STATE_CONCURRENCY.md` §3.4 SR, C1, INV-09d).
 *
 * Every custody block commits atomically to exactly one cage shard `c = shardOf(block)` by 4-priority precedence:
 * 1. Any leg touching `slot:P` -> `home_cage_id(P)` (all slot legs in the block MUST share one home cage).
 * 2. First serial's destination is cage-scoped (`cage:`, `resv:`, `bench:`, `burnin:`, `unknown:`) -> `C`.
 * 3. First serial's origin is cage-scoped -> `C`.
 * 4. Neither (e.g. `oem:R -> external:archive`) -> cage parsed from `serial_unit.last_custody_ref` (`"<cage_id>:<seq>"`).
 *
 * `transit:A>B` is NOT cage-scoped (`TRANSFER_OUT` -> A via priority 3; `TRANSFER_IN` -> B via priority 2).
 * Multi-serial non-slot blocks MUST route every item to the same shard, else `E_ILLEGAL_BLOCK`.
 */
import type { MoveItemV1 } from '../../contracts/custody';
import { HotswapError } from '../../contracts/errors';
import { LAST_CUSTODY_REF_RE, LOCATION_REF_RE } from '../../contracts/ids';

export type ParsedLocationRef =
  | { kind: 'slot'; slotPath: string }
  | { kind: 'cage' | 'bench' | 'burnin' | 'unknown'; cageId: string }
  | { kind: 'resv'; cageId: string; waveId: string }
  | { kind: 'transit'; fromCage: string; toCage: string }
  | { kind: 'oem'; rmaId: string }
  | { kind: 'external'; endpoint: 'genesis' | 'archive' };

export function parseLocationRef(locRef: string): ParsedLocationRef {
  if (!LOCATION_REF_RE.test(locRef)) {
    throw new HotswapError('E_ILLEGAL_BLOCK', `Invalid custody location_ref: "${locRef}"`);
  }
  const colon = locRef.indexOf(':');
  const prefix = locRef.slice(0, colon);
  const rest = locRef.slice(colon + 1);

  switch (prefix) {
    case 'slot':
      return { kind: 'slot', slotPath: rest };
    case 'cage':
    case 'bench':
    case 'burnin':
    case 'unknown':
      return { kind: prefix, cageId: rest };
    case 'resv': {
      const idx = rest.indexOf(':');
      return { kind: 'resv', cageId: rest.slice(0, idx), waveId: rest.slice(idx + 1) };
    }
    case 'transit': {
      const idx = rest.indexOf('>');
      return { kind: 'transit', fromCage: rest.slice(0, idx), toCage: rest.slice(idx + 1) };
    }
    case 'oem':
      return { kind: 'oem', rmaId: rest };
    case 'external':
      return { kind: 'external', endpoint: rest as 'genesis' | 'archive' };
    default:
      throw new HotswapError('E_ILLEGAL_BLOCK', `Unrecognized location_ref prefix: "${locRef}"`);
  }
}

export function extractCageScope(loc: ParsedLocationRef): string | undefined {
  if (
    loc.kind === 'cage' ||
    loc.kind === 'resv' ||
    loc.kind === 'bench' ||
    loc.kind === 'burnin' ||
    loc.kind === 'unknown'
  ) {
    return loc.cageId;
  }
  return undefined;
}

export function parseCageFromLastCustodyRef(lastCustodyRef: string | null | undefined): string | undefined {
  if (!lastCustodyRef || !LAST_CUSTODY_REF_RE.test(lastCustodyRef)) {
    return undefined;
  }
  const idx = lastCustodyRef.lastIndexOf(':');
  return idx > 0 ? lastCustodyRef.slice(0, idx) : undefined;
}

export interface ShardRoutingBlockItem {
  serial: string;
  fromLoc: string;
  toLoc: string;
}

export interface ShardRoutingContext {
  homeCageOfSlot: (slotPath: string) => string | undefined;
  lastCustodyRefOfSerial?: (serial: string) => string | null | undefined;
}

export function shardOf(
  items: readonly (Pick<MoveItemV1, 'serial' | 'fromLoc' | 'toLoc'> | ShardRoutingBlockItem)[],
  ctx: ShardRoutingContext,
): string {
  if (items.length === 0) {
    throw new HotswapError('E_ILLEGAL_BLOCK', 'Custody block must contain at least one move item');
  }

  const parsedItems = items.map((item) => {
    if (item.fromLoc === item.toLoc) {
      throw new HotswapError(
        'E_ILLEGAL_BLOCK',
        `Zero-delta custody move disallowed for serial ${item.serial} at ${item.fromLoc}`,
      );
    }
    return {
      serial: item.serial,
      from: parseLocationRef(item.fromLoc),
      to: parseLocationRef(item.toLoc),
    };
  });

  // Priority 1: Any leg touching `slot:P` -> `home_cage_id(P)`. All slot legs MUST share one home cage.
  let slotHomeCage: string | undefined;
  for (const p of parsedItems) {
    for (const loc of [p.from, p.to]) {
      if (loc.kind === 'slot') {
        const home = ctx.homeCageOfSlot(loc.slotPath);
        if (!home) {
          throw new HotswapError(
            'E_ILLEGAL_BLOCK',
            `Cannot route block: unknown home_cage_id for slot ${loc.slotPath}`,
          );
        }
        if (slotHomeCage === undefined) {
          slotHomeCage = home;
        } else if (slotHomeCage !== home) {
          throw new HotswapError(
            'E_ILLEGAL_BLOCK',
            `Block touches slots across multiple home cages (${slotHomeCage} vs ${home})`,
          );
        }
      }
    }
  }
  if (slotHomeCage !== undefined) {
    return slotHomeCage;
  }

  // Non-slot block: Priorities 2..4 applied to each item; all items MUST agree on one shard.
  let blockShard: string | undefined;
  for (const p of parsedItems) {
    // Priority 2: destination cage-scoped
    let itemShard = extractCageScope(p.to);
    // Priority 3: origin cage-scoped
    if (!itemShard) {
      itemShard = extractCageScope(p.from);
    }
    // Priority 4: previous canonical shard from serial_unit.last_custody_ref
    if (!itemShard) {
      const prevRef = ctx.lastCustodyRefOfSerial?.(p.serial);
      itemShard = parseCageFromLastCustodyRef(prevRef);
    }
    if (!itemShard) {
      throw new HotswapError(
        'E_ILLEGAL_BLOCK',
        `Cannot determine shard for non-slot move of serial ${p.serial} (${p.from.kind} -> ${p.to.kind}): missing last_custody_ref`,
      );
    }
    if (blockShard === undefined) {
      blockShard = itemShard;
    } else if (blockShard !== itemShard) {
      throw new HotswapError(
        'E_ILLEGAL_BLOCK',
        `Multi-serial non-slot block spans multiple shards (${blockShard} vs ${itemShard}); split into per-shard blocks`,
      );
    }
  }

  return blockShard!;
}
