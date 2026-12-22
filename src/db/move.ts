/**
 * Multi-Serial Double-Entry Custody Move Protocol with Batched M2/M4 (`02_DATA_STATE_CONCURRENCY.md` §3.4 P-MOVE, C1 & B9).
 *
 * Steps:
 * - M1: `INSERT IGNORE move_intent` (idempotent on `client_request_id`).
 * - M2: Single-statement batched lock via TiDB tuple-`IN` `(serial, version, state, location_ref) IN ((...), ...)`
 *       (and batched `INSERT IGNORE` for `GENESIS`/`RMA_RECEIVE` new serials).
 * - M3: `P-APPEND` one atomic block to `shardOf(block)`.
 * - M4: Single-statement batched unlock (`CASE serial WHEN ... END`, `pending_intent = NULL`, `last_custody_ref`).
 * - M5: Caller projection hook (`topo_slot`, `swap_assignment`, `netbox_delta`).
 * - M6: `UPDATE move_intent SET status = 'DONE'`.
 */
import type { MoveItemV1 } from '../contracts/custody';
import type { CoolingClass, CustodyChannel, MoveKind, ScanState, SlotState, VerifyEvidence } from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import { shardOf, type ShardRoutingContext } from '../core/custody/shardRouter';
import type { BlockMoveSpec } from '../core/custodyCrypto';
import { canonicalizeJson } from '../core/jcs';
import { compareAscii, sha256Hex } from '../core/ports';
import {
  appendCustodyBlock,
  isIntentCommitted,
  type AppendBlockOptions,
  type AppendBlockResult,
  type CustodyRootSignerPort,
} from './append';
import {
  buildInPlaceholders,
  buildMultiRowPlaceholders,
  type DbClient,
  type SqlPrimitive,
} from './client';
import { tryTransitionWaveToVerified } from './waveRepo';

export interface GenesisSerialMetadata {
  gpuUuid: string | null;
  skuClass: string;
  lotId: string;
  vbiosInt: number;
  coolingClass: CoolingClass;
  compatBits: number;
  lineageId: string;
  generation: number;
  ntfCount?: number;
}

export interface MoveExecutionItem extends MoveItemV1 {
  /** Required when `fromState === null` (GENESIS / RMA_RECEIVE / RECONCILE genesis). */
  genesis?: GenesisSerialMetadata;
}

export type MoveProjectionSpec =
  | {
      kind: 'WAVE_RESERVE';
      waveId: string;
      slotPaths: string[];
    }
  | {
      kind: 'PORTAL_SWAP';
      waveId: string;
      slotPath: string;
      attempt: number;
      nextScanState: ScanState;
      nextSlotState: SlotState;
      nextInstalledSn: string | null;
      pulledSerial: string | null;
      installedSerial: string | null;
      substitutionOf: string | null;
      verifyNow: boolean;
      verifyEvidence: VerifyEvidence | null;
      actorAaid: string;
    }
  | {
      kind: 'DOA_PULL';
      waveId: string;
      slotPath: string;
      attempt: number;
      isRepeatDoa: boolean;
    };

export interface StoredMoveIntentPayload {
  channel: CustodyChannel;
  items: MoveExecutionItem[];
  /** Optional M5 projection specification persisted inside `move_intent.items_json` for complete roll-forward (`ARM-2`, `AGY-B B2`). */
  projection?: MoveProjectionSpec;
  /** Canonical digest binding `client_request_id` replays to the exact requested items (`ARM-11`). */
  payloadDigest?: string;
}

export interface ExecuteMoveInput {
  intentId: string;
  kind: MoveKind;
  channel: CustodyChannel;
  actorAaid: string;
  issueKey?: string | null;
  waveId?: string | null;
  clientRequestId?: string | null;
  items: readonly MoveExecutionItem[];
  routingContext: ShardRoutingContext;
  demoBatchId?: string | null;
  signer?: CustodyRootSignerPort;
  leaseMs?: number;
  /** Optional caller-supplied DB epoch ms to share one `NOW(3)` query per invocation (Class M1 budget). */
  nowDbMs?: number;
  /** Optional deterministic M5 projection spec persisted inside `move_intent` for crash-complete reaper roll-forward (`ARM-2`). */
  projectionSpec?: MoveProjectionSpec;
  /** Optional M5 projection callback executed after M4 unlock and before M6 DONE. */
  onProjections?: (appendRes: AppendBlockResult, nowDb: number) => Promise<void>;
  /** Test-only fault injection hook for crash-recovery testing (`T-CONC-03`, `T-CONC-12`). */
  crashAfterStep?: 'M1' | 'M2' | 'A4' | 'A5' | 'M4';
  appendOptions?: Omit<AppendBlockOptions, 'signer' | 'leaseMs' | 'crashAfterStep' | 'nowDbMs'>;
}

export function computeMovePayloadDigest(
  kind: MoveKind,
  cageId: string,
  sortedItems: readonly MoveExecutionItem[],
): string {
  return sha256Hex(
    canonicalizeJson({
      kind,
      cageId,
      items: sortedItems.map((it) => ({
        serial: it.serial,
        fromState: it.fromState,
        toState: it.toState,
        fromLoc: it.fromLoc,
        toLoc: it.toLoc,
        eventType: it.eventType,
      })),
    }),
  );
}

/**
 * Idempotent M5 projection rebuilder executed during P-REAPER roll-forward (`ARM-2`, `AGY-B B2`).
 * Guarantees that a crash after A5 or M4 leaves the EXACT same `topo_slot`, `swap_assignment`,
 * and `swap_wave` end state as a crash-free run (zero wedged waves or stale `RESERVED` rows).
 */
export async function reprojectFromLedger(
  db: DbClient,
  params: {
    intentId: string;
    cageId: string;
    seq: number;
    waveId?: string | null;
    payload: StoredMoveIntentPayload;
    nowDb: number;
  },
): Promise<{ projectionsApplied: number; waveVerified: boolean }> {
  let projectionsApplied = 0;
  let waveVerified = false;
  const proj = params.payload.projection;

  if (proj?.kind === 'WAVE_RESERVE') {
    if (proj.slotPaths.length > 0) {
      const aRes = await db.execute(
        `UPDATE swap_assignment SET scan_state = 'RESERVED', version = version + 1 WHERE wave_id = ? AND attempt = 0 AND slot_path IN ${buildInPlaceholders(proj.slotPaths.length)} AND scan_state = 'PLANNED'`,
        [proj.waveId, ...proj.slotPaths],
      );
      projectionsApplied += aRes.affectedRows;
      const sRes = await db.execute(
        `UPDATE topo_slot SET slot_state = 'SWAP_IN_PROGRESS', version = version + 1, updated_at = ? WHERE slot_path IN ${buildInPlaceholders(proj.slotPaths.length)} AND claim_wave_id = ? AND slot_state = 'FAULTED'`,
        [params.nowDb, ...proj.slotPaths, proj.waveId],
      );
      projectionsApplied += sRes.affectedRows;
    }
    return { projectionsApplied, waveVerified };
  }

  if (proj?.kind === 'PORTAL_SWAP') {
    if (proj.verifyNow) {
      const sRes = await db.execute(
        "UPDATE topo_slot SET slot_state = 'HEALTHY', installed_sn = ?, claim_wave_id = CASE WHEN claim_wave_id = ? THEN NULL ELSE claim_wave_id END, version = version + 1, updated_at = ? WHERE slot_path = ? AND (installed_sn IS NULL OR installed_sn <> ? OR slot_state <> 'HEALTHY' OR claim_wave_id = ?)",
        [proj.nextInstalledSn, proj.waveId, params.nowDb, proj.slotPath, proj.nextInstalledSn, proj.waveId],
      );
      projectionsApplied += sRes.affectedRows;
    } else if (proj.nextSlotState === 'EMPTY') {
      const sRes = await db.execute(
        "UPDATE topo_slot SET slot_state = 'EMPTY', installed_sn = NULL, version = version + 1, updated_at = ? WHERE slot_path = ? AND (installed_sn IS NOT NULL OR slot_state <> 'EMPTY')",
        [params.nowDb, proj.slotPath],
      );
      projectionsApplied += sRes.affectedRows;
    } else {
      const sRes = await db.execute(
        'UPDATE topo_slot SET slot_state = ?, installed_sn = ?, version = version + 1, updated_at = ? WHERE slot_path = ? AND (installed_sn IS NULL OR installed_sn <> ? OR slot_state <> ?)',
        [
          proj.nextSlotState,
          proj.nextInstalledSn,
          params.nowDb,
          proj.slotPath,
          proj.nextInstalledSn,
          proj.nextSlotState,
        ],
      );
      projectionsApplied += sRes.affectedRows;
    }

    const aRes = await db.execute(
      "UPDATE swap_assignment SET scan_state = ?, pulled_serial_scanned = COALESCE(?, pulled_serial_scanned), installed_serial_scanned = COALESCE(?, installed_serial_scanned), substitution_of = COALESCE(?, substitution_of), scanned_by = COALESCE(scanned_by, ?), pull_intent_id = COALESCE(?, pull_intent_id), custody_intent_id = COALESCE(?, custody_intent_id), installed_at = CASE WHEN ? > 0 AND installed_at = 0 THEN ? ELSE installed_at END, verified_at = CASE WHEN ? > 0 AND verified_at = 0 THEN ? ELSE verified_at END, verify_evidence = COALESCE(?, verify_evidence), version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state IN ('RESERVED', 'PULLED_SCANNED', 'EXCEPTION')",
      [
        proj.nextScanState,
        proj.pulledSerial,
        proj.installedSerial,
        proj.substitutionOf,
        proj.actorAaid,
        proj.pulledSerial ? params.intentId : null,
        proj.installedSerial ? params.intentId : null,
        proj.installedSerial ? params.nowDb : 0,
        params.nowDb,
        proj.verifyNow ? params.nowDb : 0,
        params.nowDb,
        proj.verifyEvidence,
        proj.waveId,
        proj.slotPath,
        proj.attempt,
      ],
    );
    projectionsApplied += aRes.affectedRows;

    if (proj.verifyNow) {
      const wRes = await tryTransitionWaveToVerified(db, proj.waveId, { nowDbMs: params.nowDb });
      waveVerified = wRes.transitioned;
    }
    return { projectionsApplied, waveVerified };
  }

  if (proj?.kind === 'DOA_PULL') {
    if (proj.isRepeatDoa) {
      const sRes = await db.execute(
        "UPDATE topo_slot SET slot_state = 'FAULTED', installed_sn = NULL, claim_wave_id = NULL, bay_state = CASE WHEN bay_state = 'OK' THEN 'QUARANTINED' ELSE bay_state END, bay_reason = CASE WHEN bay_state = 'OK' THEN 'REPEAT_DOA' ELSE bay_reason END, version = version + 1, updated_at = ? WHERE slot_path = ? AND (slot_state <> 'FAULTED' OR installed_sn IS NOT NULL OR claim_wave_id IS NOT NULL OR bay_state = 'OK')",
        [params.nowDb, proj.slotPath],
      );
      projectionsApplied += sRes.affectedRows;
    } else {
      const sRes = await db.execute(
        "UPDATE topo_slot SET slot_state = 'FAULTED', installed_sn = NULL, version = version + 1, updated_at = ? WHERE slot_path = ? AND (slot_state <> 'FAULTED' OR installed_sn IS NOT NULL)",
        [params.nowDb, proj.slotPath],
      );
      projectionsApplied += sRes.affectedRows;
    }
    const aRes = await db.execute(
      "UPDATE swap_assignment SET scan_state = 'FAILED_DOA', version = version + 1 WHERE wave_id = ? AND slot_path = ? AND attempt = ? AND scan_state = 'INSTALLED_SCANNED'",
      [proj.waveId, proj.slotPath, proj.attempt],
    );
    projectionsApplied += aRes.affectedRows;
    return { projectionsApplied, waveVerified };
  }

  // Fallback ledger derivation for intents persisted without explicit `projection` metadata
  const installedBySlot = new Map<string, string>();
  const pulledSlots = new Set<string>();
  for (const item of params.payload.items) {
    if (item.toLoc.startsWith('slot:')) {
      installedBySlot.set(item.toLoc.slice(5), item.serial);
    } else if (item.fromLoc.startsWith('slot:')) {
      pulledSlots.add(item.fromLoc.slice(5));
    }
  }
  for (const [slotPath, serial] of installedBySlot) {
    const sRes = await db.execute(
      "UPDATE topo_slot SET installed_sn = ?, slot_state = CASE WHEN slot_state IN ('FAULTED', 'EMPTY') THEN 'SWAP_IN_PROGRESS' ELSE slot_state END, version = version + 1, updated_at = ? WHERE slot_path = ? AND (installed_sn IS NULL OR installed_sn <> ?)",
      [serial, params.nowDb, slotPath, serial],
    );
    projectionsApplied += sRes.affectedRows;
    if (params.waveId) {
      const aRes = await db.execute(
        "UPDATE swap_assignment SET scan_state = 'INSTALLED_SCANNED', installed_serial_scanned = COALESCE(installed_serial_scanned, ?), custody_intent_id = COALESCE(custody_intent_id, ?), installed_at = CASE WHEN installed_at = 0 THEN ? ELSE installed_at END, version = version + 1 WHERE wave_id = ? AND slot_path = ? AND scan_state IN ('RESERVED', 'PULLED_SCANNED')",
        [serial, params.intentId, params.nowDb, params.waveId, slotPath],
      );
      projectionsApplied += aRes.affectedRows;
    }
  }
  for (const slotPath of pulledSlots) {
    if (installedBySlot.has(slotPath)) continue;
    const sRes = await db.execute(
      "UPDATE topo_slot SET installed_sn = NULL, slot_state = CASE WHEN slot_state = 'SWAP_IN_PROGRESS' THEN 'EMPTY' ELSE slot_state END, version = version + 1, updated_at = ? WHERE slot_path = ? AND installed_sn IS NOT NULL",
      [params.nowDb, slotPath],
    );
    projectionsApplied += sRes.affectedRows;
  }

  return { projectionsApplied, waveVerified };
}

export interface ExecuteMoveResult {
  replayed: boolean;
  intentId: string;
  cageId: string;
  seq: number;
  headHash: string;
  lastCustodyRef: string;
}

/**
 * Shared batched M4 unlock (`02` §3.4 P-MOVE M4) used by BOTH live `executeCustodyMove`
 * and `P-REAPER` roll-forward so crash recovery is 100% identical to normal completion.
 */
export async function executeBatchedUnlockM4(
  db: DbClient,
  params: {
    intentId: string;
    cageId: string;
    seq: number;
    items: readonly MoveExecutionItem[];
    nowDb: number;
  },
): Promise<number> {
  const sorted = params.items.slice().sort((a, b) => compareAscii(a.serial, b.serial));
  const lastCustodyRef = `${params.cageId}:${params.seq}`;

  const stateCaseParts: string[] = [];
  const stateParams: SqlPrimitive[] = [];
  const locCaseParts: string[] = [];
  const locParams: SqlPrimitive[] = [];
  const installSerials: string[] = [];

  for (const item of sorted) {
    stateCaseParts.push('WHEN ? THEN ?');
    stateParams.push(item.serial, item.toState);
    locCaseParts.push('WHEN ? THEN ?');
    locParams.push(item.serial, item.toLoc);
    if (item.toLoc.startsWith('slot:')) {
      installSerials.push(item.serial);
    }
  }

  let firstInstallExpr = 'first_install_at';
  const firstInstallParams: SqlPrimitive[] = [];
  if (installSerials.length > 0) {
    firstInstallExpr = `CASE WHEN serial IN ${buildInPlaceholders(installSerials.length)} AND first_install_at = 0 THEN ? ELSE first_install_at END`;
    firstInstallParams.push(...installSerials, params.nowDb);
  }

  const sql =
    `UPDATE serial_unit SET ` +
    `state = CASE serial ${stateCaseParts.join(' ')} ELSE state END, ` +
    `location_ref = CASE serial ${locCaseParts.join(' ')} ELSE location_ref END, ` +
    `pending_intent = NULL, ` +
    `last_custody_ref = ?, ` +
    `version = version + 1, ` +
    `first_install_at = ${firstInstallExpr}, ` +
    `updated_at = ? ` +
    `WHERE pending_intent = ?`;

  const allParams: SqlPrimitive[] = [
    ...stateParams,
    ...locParams,
    lastCustodyRef,
    ...firstInstallParams,
    params.nowDb,
    params.intentId,
  ];

  const res = await db.execute(sql, allParams);
  return res.affectedRows;
}

/**
 * Executes P-MOVE M1..M6 atomically with batched M2/M4 (`02` §3.4, C1 & B9).
 */
export async function executeCustodyMove(
  db: DbClient,
  input: ExecuteMoveInput,
): Promise<ExecuteMoveResult> {
  if (input.items.length === 0) {
    throw new HotswapError('E_ILLEGAL_BLOCK', 'P-MOVE requires at least 1 move item');
  }

  // Canonical serial ordering prevents deadlock/contention skew in M2/M4
  const sortedItems = input.items.slice().sort((a, b) => compareAscii(a.serial, b.serial));
  const serialSeen = new Set<string>();
  for (const item of sortedItems) {
    if (serialSeen.has(item.serial)) {
      throw new HotswapError('E_ILLEGAL_BLOCK', `Duplicate serial ${item.serial} inside single P-MOVE block`);
    }
    serialSeen.add(item.serial);
    if (item.fromState === null && !item.genesis) {
      throw new HotswapError('E_VALIDATION', `Genesis move item ${item.serial} missing genesis metadata`);
    }
  }

  // Deterministic shard routing BEFORE any DB mutation (`02` §3.4 SR)
  const targetCageId = shardOf(sortedItems, input.routingContext);

  const nowDb = input.nowDbMs ?? (await db.nowDbMs());
  const payloadDigest = computeMovePayloadDigest(input.kind, targetCageId, sortedItems);
  const payloadJson = JSON.stringify({
    channel: input.channel,
    items: sortedItems,
    ...(input.projectionSpec ? { projection: input.projectionSpec } : {}),
    payloadDigest,
  } satisfies StoredMoveIntentPayload);

  // M1: Insert move_intent (idempotent replay on duplicate client_request_id)
  const m1Res = await db.execute(
    "INSERT IGNORE INTO move_intent (intent_id, kind, cage_id, items_json, status, actor_aaid, issue_key, wave_id, client_request_id, created_at, updated_at, demo_batch_id) VALUES (?, ?, ?, ?, 'STARTED', ?, ?, ?, ?, ?, ?, ?)",
    [
      input.intentId,
      input.kind,
      targetCageId,
      payloadJson,
      input.actorAaid,
      input.issueKey ?? null,
      input.waveId ?? null,
      input.clientRequestId ?? null,
      nowDb,
      nowDb,
      input.demoBatchId ?? null,
    ],
  );

  if (m1Res.affectedRows === 0) {
    if (!input.clientRequestId) {
      throw new HotswapError(
        'E_CONFLICT_CAS',
        `Duplicate move_intent intent_id=${input.intentId} without client_request_id`,
      );
    }
    const existing = await db.query<{
      intent_id: string;
      kind: MoveKind;
      cage_id: string;
      items_json: string;
      status: string;
    }>(
      'SELECT intent_id, kind, cage_id, items_json, status FROM move_intent WHERE client_request_id = ? LIMIT 1',
      [input.clientRequestId],
    );
    const prev = existing[0];
    if (prev) {
      // ARM-11: Bind P-MOVE replays strictly to the canonical digest of the original payload
      let prevDigest: string | null;
      try {
        const parsedPrev = JSON.parse(String(prev.items_json)) as StoredMoveIntentPayload;
        prevDigest =
          parsedPrev.payloadDigest ??
          computeMovePayloadDigest(prev.kind, String(prev.cage_id), parsedPrev.items ?? []);
      } catch {
        prevDigest = null;
      }
      if (prevDigest !== null && prevDigest !== payloadDigest) {
        throw new HotswapError(
          'E_CONFLICT_CAS',
          `client_request_id=${input.clientRequestId} already bound to a different P-MOVE payload`,
          { existingIntentId: prev.intent_id },
        );
      }
    }
    if (prev && (prev.status === 'DONE' || prev.status === 'ROLLED_FORWARD')) {
      const commitInfo = await isIntentCommitted(db, prev.cage_id, prev.intent_id);
      const seq = commitInfo.seq ?? 0;
      let headHash = '';
      if (seq > 0) {
        const legRows = await db.query<{ entry_hash: string }>(
          'SELECT entry_hash FROM custody_leg WHERE cage_id = ? AND seq = ? AND intent_id = ? ORDER BY leg DESC LIMIT 1',
          [prev.cage_id, seq, prev.intent_id],
        );
        headHash = String(legRows[0]?.entry_hash ?? '');
      }
      return {
        replayed: true,
        intentId: prev.intent_id,
        cageId: prev.cage_id,
        seq,
        headHash,
        lastCustodyRef: `${prev.cage_id}:${seq}`,
      };
    }
    throw new HotswapError(
      'E_CONFLICT_BUSY',
      `Duplicate client_request_id=${input.clientRequestId} currently in status=${prev?.status ?? 'UNKNOWN'}`,
    );
  }

  if (input.crashAfterStep === 'M1') {
    throw new HotswapError('E_INTERNAL', 'Injected crash after P-MOVE M1');
  }

  // M2: Batched lock (one statement for existing serials via TiDB tuple-IN; one batched INSERT IGNORE for genesis serials)
  const existingItems = sortedItems.filter((it) => it.fromState !== null);
  const genesisItems = sortedItems.filter((it) => it.fromState === null);

  let lockedExisting = 0;
  let insertedGenesis = 0;

  if (existingItems.length > 0) {
    const tuplePlaceholders = buildMultiRowPlaceholders(existingItems.length, 4);
    const lockParams: SqlPrimitive[] = [input.intentId];
    for (const it of existingItems) {
      lockParams.push(it.serial, it.expectedVersion, it.fromState!, it.fromLoc);
    }
    const m2Res = await db.execute(
      `UPDATE serial_unit SET pending_intent = ?, version = version + 1 WHERE (serial, version, state, location_ref) IN (${tuplePlaceholders}) AND pending_intent IS NULL`,
      lockParams,
    );
    lockedExisting = m2Res.affectedRows;
  }

  if (lockedExisting === existingItems.length && genesisItems.length > 0) {
    const genPrefix =
      'INSERT IGNORE INTO serial_unit (serial, gpu_uuid, sku_class, lot_id, vbios_int, cooling_class, compat_bits, location_ref, state, lineage_id, generation, ntf_count, card_suspect, first_install_at, burn_in_started_at, pending_intent, last_custody_ref, assets_object_id, version, updated_at, demo_batch_id) VALUES ';
    const genParams: SqlPrimitive[] = [];
    for (const it of genesisItems) {
      if (!it.genesis) {
        throw new HotswapError('E_VALIDATION', `Genesis move item ${it.serial} missing genesis metadata`);
      }
      genParams.push(
        it.serial,
        it.genesis.gpuUuid,
        it.genesis.skuClass,
        it.genesis.lotId,
        it.genesis.vbiosInt,
        it.genesis.coolingClass,
        it.genesis.compatBits,
        it.fromLoc,
        it.toState,
        it.genesis.lineageId,
        it.genesis.generation,
        it.genesis.ntfCount ?? 0,
        0,
        0,
        0,
        input.intentId,
        null,
        null,
        0,
        nowDb,
        input.demoBatchId ?? null,
      );
    }
    const genRes = await db.execute(
      genPrefix + buildMultiRowPlaceholders(genesisItems.length, 21),
      genParams,
    );
    insertedGenesis = genRes.affectedRows;
  }

  // Shortfall at M2 -> identify exact true losers BEFORE releasing our M2 locks (cur.pending_intent === input.intentId won!),
  // then release our locks, abort intent, and raise E_CONFLICT_CAS with exact `{ losers }` (`02` §3.4 M2).
  if (lockedExisting !== existingItems.length || insertedGenesis !== genesisItems.length) {
    const allSerials = sortedItems.map((it) => it.serial);
    const currentRows = await db.queryLimited<{
      serial: string;
      state: string;
      location_ref: string;
      version: number;
      pending_intent: string | null;
    }>(
      `SELECT serial, state, location_ref, version, pending_intent FROM serial_unit WHERE serial IN ${buildInPlaceholders(allSerials.length)} LIMIT ?`,
      allSerials,
      allSerials.length,
    );
    const bySerial = new Map(currentRows.map((r) => [String(r.serial), r]));
    const losers: Array<{
      serial: string;
      actualState: string | null;
      actualLocation: string | null;
      actualVersion: number | null;
      pendingIntent: string | null;
    }> = [];
    for (const it of sortedItems) {
      const cur = bySerial.get(it.serial);
      // Before unlock, any serial whose pending_intent === input.intentId definitively WON M2 (not a loser)
      const wonLock = cur !== undefined && cur.pending_intent === input.intentId;
      if (!wonLock) {
        losers.push({
          serial: it.serial,
          actualState: cur ? String(cur.state) : null,
          actualLocation: cur ? String(cur.location_ref) : null,
          actualVersion: cur ? Number(cur.version) : null,
          pendingIntent: cur?.pending_intent ? String(cur.pending_intent) : null,
        });
      }
    }

    if (lockedExisting > 0 && existingItems.length > 0) {
      const existSerials = existingItems.map((it) => it.serial);
      await db.execute(
        `UPDATE serial_unit SET pending_intent = NULL, version = version + 1 WHERE pending_intent = ? AND serial IN ${buildInPlaceholders(existSerials.length)}`,
        [input.intentId, ...existSerials],
      );
    }
    if (insertedGenesis > 0 && genesisItems.length > 0) {
      const genSerials = genesisItems.map((it) => it.serial);
      await db.execute(
        `DELETE FROM serial_unit WHERE pending_intent = ? AND serial IN ${buildInPlaceholders(genSerials.length)}`,
        [input.intentId, ...genSerials],
      );
    }
    await db.execute(
      "UPDATE move_intent SET status = 'ABORTED', updated_at = ? WHERE intent_id = ?",
      [nowDb, input.intentId],
    );
    throw new HotswapError(
      'E_CONFLICT_CAS',
      `P-MOVE M2 lock shortfall on intent ${input.intentId}: locked ${lockedExisting}/${existingItems.length} existing, ${insertedGenesis}/${genesisItems.length} genesis`,
      { losers },
    );
  }

  if (input.crashAfterStep === 'M2') {
    throw new HotswapError('E_INTERNAL', 'Injected crash after P-MOVE M2');
  }

  // M3: P-APPEND one block containing all legs (2 per serial, hashed channel) to shardOf(block)
  const blockMoves: BlockMoveSpec[] = sortedItems.map((it) => ({
    serial: it.serial,
    fromLoc: it.fromLoc,
    toLoc: it.toLoc,
    eventType: it.eventType,
    serialVersion: it.fromState === null ? 1 : it.expectedVersion + 1,
  }));

  let appendRes: AppendBlockResult;
  try {
    appendRes = await appendCustodyBlock(
      db,
      {
        cageId: targetCageId,
        intentId: input.intentId,
        channel: input.channel,
        actorAaid: input.actorAaid,
        issueKey: input.issueKey ?? null,
        waveId: input.waveId ?? null,
        moves: blockMoves,
        demoBatchId: input.demoBatchId ?? null,
      },
      {
        ...input.appendOptions,
        nowDbMs: nowDb,
        signer: input.signer,
        leaseMs: input.leaseMs,
        crashAfterStep:
          input.crashAfterStep === 'A4' || input.crashAfterStep === 'A5'
            ? input.crashAfterStep
            : undefined,
      },
    );
  } catch (err) {
    // E_CONFLICT_BUSY only occurs pre-A5 (A1 lease exhaustion or A4 dup collision) -> guaranteed uncommitted;
    // release M2 locks immediately so healthy spares aren't stranded for 60 s waiting on P-REAPER.
    // All uncertain failures (E_LEASE_LOST, E_TIMEOUT, crash after A5) stay STARTED for P-REAPER's committed(I) check.
    if (err instanceof HotswapError && err.code === 'E_CONFLICT_BUSY') {
      if (genesisItems.length > 0) {
        const genSerials = genesisItems.map((it) => it.serial);
        await db.execute(
          `DELETE FROM serial_unit WHERE pending_intent = ? AND serial IN ${buildInPlaceholders(genSerials.length)}`,
          [input.intentId, ...genSerials],
        );
      }
      if (existingItems.length > 0) {
        const existSerials = existingItems.map((it) => it.serial);
        await db.execute(
          `UPDATE serial_unit SET pending_intent = NULL, version = version + 1 WHERE pending_intent = ? AND serial IN ${buildInPlaceholders(existSerials.length)}`,
          [input.intentId, ...existSerials],
        );
      }
      await db.execute(
        "UPDATE move_intent SET status = 'ABORTED', updated_at = ? WHERE intent_id = ? AND status = 'STARTED'",
        [nowDb, input.intentId],
      );
    }
    throw err;
  }

  // M4: Single-statement batched unlock (reuses appendRes.createdAt -> 0 extra NOW(3) round-trips!)
  // ARM-2: Verify exact affectedRows === sortedItems.length (zero extra SQL on happy path; verifies roll-forward idempotency on shortfall)
  const commitTs = appendRes.createdAt;
  const expectedCustodyRef = `${targetCageId}:${appendRes.seq}`;
  const unlockedRows = await executeBatchedUnlockM4(db, {
    intentId: input.intentId,
    cageId: targetCageId,
    seq: appendRes.seq,
    items: sortedItems,
    nowDb: commitTs,
  });
  if (unlockedRows !== sortedItems.length) {
    const allSerials = sortedItems.map((it) => it.serial);
    const checkRows = await db.queryLimited<{
      serial: string;
      pending_intent: string | null;
      last_custody_ref: string | null;
    }>(
      `SELECT serial, pending_intent, last_custody_ref FROM serial_unit WHERE serial IN ${buildInPlaceholders(allSerials.length)} LIMIT ?`,
      allSerials,
      allSerials.length,
    );
    const allAlreadyRolledForward =
      checkRows.length === sortedItems.length &&
      checkRows.every(
        (r) => r.pending_intent === null && String(r.last_custody_ref ?? '') === expectedCustodyRef,
      );
    if (!allAlreadyRolledForward) {
      throw new HotswapError(
        'E_CONFLICT_CAS',
        `P-MOVE M4 unlock shortfall on intent ${input.intentId}: expected ${sortedItems.length}, unlocked ${unlockedRows}`,
        { expected: sortedItems.length, unlocked: unlockedRows, intentId: input.intentId },
      );
    }
  }

  if (input.crashAfterStep === 'M4') {
    throw new HotswapError('E_INTERNAL', 'Injected crash after P-MOVE M4');
  }

  // M5: Optional projection updates (topo_slot, swap_assignment, netbox_delta)
  if (input.onProjections) {
    await input.onProjections(appendRes, commitTs);
  }

  // M6: Finalize move_intent -> DONE
  await db.execute(
    "UPDATE move_intent SET status = 'DONE', updated_at = ? WHERE intent_id = ? AND status = 'STARTED'",
    [commitTs, input.intentId],
  );

  return {
    replayed: false,
    intentId: input.intentId,
    cageId: targetCageId,
    seq: appendRes.seq,
    headHash: appendRes.headHash,
    lastCustodyRef: `${targetCageId}:${appendRes.seq}`,
  };
}
