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
import type { CoolingClass, CustodyChannel, MoveKind } from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import { shardOf, type ShardRoutingContext } from '../core/custody/shardRouter';
import type { BlockMoveSpec } from '../core/custodyCrypto';
import { compareAscii } from '../core/ports';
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

export interface StoredMoveIntentPayload {
  channel: CustodyChannel;
  items: MoveExecutionItem[];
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
  /** Optional M5 projection callback executed after M4 unlock and before M6 DONE. */
  onProjections?: (appendRes: AppendBlockResult, nowDb: number) => Promise<void>;
  /** Test-only fault injection hook for crash-recovery testing (`T-CONC-03`, `T-CONC-12`). */
  crashAfterStep?: 'M1' | 'M2' | 'A4' | 'A5' | 'M4';
  appendOptions?: Omit<AppendBlockOptions, 'signer' | 'leaseMs' | 'crashAfterStep' | 'nowDbMs'>;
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
  const payloadJson = JSON.stringify({
    channel: input.channel,
    items: sortedItems,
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
      cage_id: string;
      status: string;
    }>(
      'SELECT intent_id, cage_id, status FROM move_intent WHERE client_request_id = ? LIMIT 1',
      [input.clientRequestId],
    );
    const prev = existing[0];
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
  const commitTs = appendRes.createdAt;
  await executeBatchedUnlockM4(db, {
    intentId: input.intentId,
    cageId: targetCageId,
    seq: appendRes.seq,
    items: sortedItems,
    nowDb: commitTs,
  });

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
