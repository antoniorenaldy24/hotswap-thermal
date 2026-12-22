import { errorCodes, ForgeSQLAPIError } from '@forge/sql';
import { afterEach, describe, expect, it } from 'vitest';
import { HotswapError } from '../../src/contracts/errors';
import { compareAscii } from '../../src/core/ports';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { generateUlid } from '../../src/core/ulid';
import {
  applyNetboxDeltaAck,
  insertNetboxDeltaWithSupersession,
  markDeltasPublished,
} from '../../src/db/bridgeRepo';
import {
  chunkMultiRowInsert,
  DbClient,
  isDuplicateKeyError,
  mapSqlError,
  MAX_SQL_PAYLOAD_BYTES,
} from '../../src/db/client';
import {
  checkpointDriftRun,
  insertDriftFindingsBatch,
  insertDriftRun,
  insertSnapshot,
  insertSnapshotRowsBatch,
  listSnapshotRowsKeyset,
} from '../../src/db/driftRepo';
import {
  casBenchInSerial,
  getLotHealth,
  getSerialUnit,
  insertSerialUnitsBatch,
  upsertLotHealth,
} from '../../src/db/inventoryRepo';
import {
  casTransitionRmaCase,
  insertBurnInResult,
  insertEscalationPack,
  insertRmaCase,
  listLineageRmaCasesInWindow,
  upsertLineage,
} from '../../src/db/rmaRepo';
import {
  countOccupancyScopedXid63,
  insertFaultEventIgnore,
  markFaultEventApplied,
} from '../../src/db/faultRepo';
import {
  acquireJobMutex,
  computeBudgetMaxStatements,
  computeSqlBudgetBackoffSeconds,
  normalizeOwnerId,
  releaseJobMutex,
  SqlJobGovernor,
  withJobMutex,
} from '../../src/db/governor';
import { checkpointJobProgress, claimJobForExecution, enqueueJobRow } from '../../src/db/jobRepo';
import { V001_MIGRATIONS } from '../../src/db/migrationsData';
import {
  assertDemoSeedSafe,
  computeIdempotencyHash,
  consumeWebhookNonce,
  getAppConfig,
  getIdempotencyRecord,
  openIntegrityFinding,
  putIdempotencyRecord,
  recordValidatorHeartbeat,
  resolveIntegrityFinding,
  setAppConfig,
} from '../../src/db/securityRepo';
import {
  insertTopoSlotsBatch,
  listSlotsKeyset,
  listUnclaimedFaultedSlots,
  type TopoSlotRow,
} from '../../src/db/topoRepo';
import {
  consumeRetryPlanAtomic,
  insertSwapAssignment,
  insertWaveWithCertificate,
  listWaveCages,
  loadVerifiedWaveCertJson,
  queryLatestOpenAssignments,
  tryTransitionWaveToVerified,
  upsertRetryPlan,
} from '../../src/db/waveRepo';
import { ensureMigrationsLazy } from '../../src/workers/migrate';
import { createTidbTestHarness, type TidbTestHarness } from './tidbSqliteHarness';

let activeHarness: TidbTestHarness | null = null;

afterEach(() => {
  if (activeHarness) {
    activeHarness.close();
    activeHarness = null;
  }
});

function mkHarness(applyAll = true): TidbTestHarness {
  activeHarness = createTidbTestHarness({ applyAll41Migrations: applyAll });
  return activeHarness;
}

describe('WP-04 Migrations, DbClient, SQL Governor & Repositories (T-DB-01..12, 26..29)', () => {
  it('T-DB-01: 50,000 ULIDs round-trip through SQL -> JS Map with zero collisions & ASCII sort parity', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(50000);
    let ts = 1_766_400_000_000;

    const generated: string[] = [];
    for (let i = 0; i < 50_000; i++) {
      if (i % 100 === 0) ts++;
      generated.push(generateUlid({ nowMs: () => ts }, prng));
    }
    expect(new Set(generated).size).toBe(50_000);

    // Insert all 50,000 ULIDs in bulk into audit_log (PK CHAR(26) ascii_bin)
    h.sqlite.exec('BEGIN');
    const stmt = h.sqlite.prepare(
      'INSERT INTO audit_log (audit_id, actor_aaid, action, subject, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (let i = 0; i < generated.length; i++) {
      stmt.run(generated[i]!, 'sys', 'ULID_TEST', 's', '{}', ts);
    }
    h.sqlite.exec('COMMIT');

    // Read back via DbClient keyset pages into JS Map -> 0 collisions & identical ASCII order
    const jsSorted = generated.slice().sort(compareAscii);
    const readMap = new Map<string, number>();
    const readList: string[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page: Array<{ audit_id: string }> =
        cursor === null
          ? await db.queryLimited<{ audit_id: string }>(
              'SELECT audit_id FROM audit_log ORDER BY audit_id ASC LIMIT ?',
              [],
              10_000,
            )
          : await db.queryLimited<{ audit_id: string }>(
              'SELECT audit_id FROM audit_log WHERE audit_id > ? ORDER BY audit_id ASC LIMIT ?',
              [cursor],
              10_000,
            );
      if (page.length === 0) break;
      for (const r of page) {
        readMap.set(r.audit_id, 1);
        readList.push(r.audit_id);
      }
      cursor = page[page.length - 1]!.audit_id;
      if (page.length < 10_000) break;
    }

    expect(readMap.size).toBe(50_000);
    expect(readList).toEqual(jsSorted);
  });

  it('T-DB-02: lazy 41-table migrations run idempotently under job_mutex("migrate")', async () => {
    const h = mkHarness(false); // start completely empty DB
    const db = h.createClient();

    expect(V001_MIGRATIONS.length).toBe(41);
    const first = await ensureMigrationsLazy(db, 'worker-1');
    expect(first).toEqual({ appliedTables: 50, skippedBecauseLocked: false });

    // Re-running is idempotent
    const second = await ensureMigrationsLazy(db, 'worker-2');
    expect(second).toEqual({ appliedTables: 50, skippedBecauseLocked: false });

    // Verify all 45 physical tables exist (41 V001 + 2 V002 + 2 V003: thermal_rollup, snapshot_chunk_log)
    const tables = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC",
    );
    expect(tables.length).toBe(45);

    // While another worker holds migrate mutex, lazy migration skips safely
    expect(await acquireJobMutex(db, 'migrate', 'holder-1', 60_000)).toBe(true);
    const locked = await ensureMigrationsLazy(db, 'worker-3');
    expect(locked.skippedBecauseLocked).toBe(true);
    await releaseJobMutex(db, 'migrate', 'holder-1');
  });

  it('T-DB-03: DbClient enforces 900 KiB payload guard, positive LIMIT, 512 KiB chunking, deadline & error mapping', async () => {
    const h = mkHarness();
    const db = h.createClient({ deadlineMs: 5_000 });

    // Payload > 900 KiB rejected BEFORE hitting driver
    const giant = 'X'.repeat(MAX_SQL_PAYLOAD_BYTES + 100);
    await expect(
      db.execute('INSERT INTO app_config (cfg_key, cfg_value, updated_at, updated_by) VALUES (?, ?, ?, ?)', [
        'big',
        giant,
        1000,
        'sys',
      ]),
    ).rejects.toMatchObject({ code: 'E_INPUT_TOO_LARGE' });

    // queryLimited rejects missing LIMIT or invalid bounds
    await expect(db.queryLimited('SELECT * FROM app_config', [], 10)).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });
    await expect(db.queryLimited('SELECT * FROM app_config LIMIT ?', [], 0)).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });

    // queryLimited rewrites trailing LIMIT ? to a validated integer literal (TiDB / Forge SQL compatibility)
    const capturedQueries: Array<{ sql: string; params: readonly unknown[] }> = [];
    const spyDb = new DbClient({
      driver: {
        async query<T extends object>(statement: string, params: readonly unknown[]): Promise<T[]> {
          capturedQueries.push({ sql: statement, params });
          return [];
        },
        async execute() {
          return {
            affectedRows: 0,
            fieldCount: 0,
            info: '',
            insertId: 0,
            serverStatus: 0,
            warningStatus: 0,
          };
        },
        async executeDDL() {},
      },
      clock: h.clock,
    });
    await spyDb.queryLimited('SELECT cfg_key FROM app_config WHERE cfg_key > ? ORDER BY cfg_key ASC LIMIT ?', ['a'], 25);
    expect(capturedQueries).toEqual([
      {
        sql: 'SELECT cfg_key FROM app_config WHERE cfg_key > ? ORDER BY cfg_key ASC LIMIT 25',
        params: ['a'],
      },
    ]);

    // Deadline enforcement
    h.clock.advanceMs(6_000);
    await expect(db.query('SELECT 1')).rejects.toMatchObject({ code: 'E_TIMEOUT' });

    // chunkMultiRowInsert splits safely under 512 KiB
    const rows = Array.from({ length: 1200 }, (_, i) => ({ id: i, payload: 'A'.repeat(600) }));
    const chunks = chunkMultiRowInsert('INSERT INTO t VALUES ', rows, (r) => [r.id, r.payload]);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks.reduce((s, c) => s + c.items.length, 0)).toBe(1200);

    // @forge/sql error mapping
    const errTimeout = new ForgeSQLAPIError(
      { status: 504, statusText: 'Gateway Timeout' },
      { code: errorCodes.QUERY_TIMED_OUT, message: 'query timed out' },
    );
    expect(mapSqlError(errTimeout).code).toBe('E_TIMEOUT');

    const err429 = new ForgeSQLAPIError(
      { status: 429, statusText: 'Too Many Requests' },
      { code: errorCodes.SQL_EXECUTION_ERROR, message: 'throttled' },
    );
    expect(mapSqlError(err429).code).toBe('E_RATE_LIMITED');

    const err503 = new ForgeSQLAPIError(
      { status: 503, statusText: 'Service Unavailable' },
      { code: errorCodes.SQL_EXECUTION_ERROR, message: 'sql budget exhausted' },
    );
    expect(mapSqlError(err503).code).toBe('E_SQL_BUDGET');

    // Blocking 7 regression: ForgeSQLAPIError carrying TiDB ER_DUP_ENTRY / errno 1062 inside err.context
    const errForgeDup = new ForgeSQLAPIError(
      { status: 400, statusText: 'Bad Request' },
      {
        code: errorCodes.SQL_EXECUTION_ERROR,
        message: 'SQL execution error',
        context: {
          debug: {
            code: 'ER_DUP_ENTRY',
            errno: 1062,
            sqlMessage: "Duplicate entry 'SPC-A-1-0' for key 'custody_leg.PRIMARY'",
          },
        },
      },
    );
    expect(isDuplicateKeyError(errForgeDup)).toBe(true);
    expect(mapSqlError(errForgeDup).message).toContain('ER_DUP_ENTRY');
    expect(mapSqlError(errForgeDup).message).toContain('custody_leg.PRIMARY');
    expect(isDuplicateKeyError(new Error('invalid primary key syntax'))).toBe(false);
    expect(DbClient).toBeDefined();
  });

  it('T-DB-04: keyset paging on topo_slot matches JS ASCII byte sort across page sizes', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(404);
    const now = h.clock.nowMs();

    const paths = [
      'H1.C1.R01.N01.G01',
      'H1.C1.R01.N01.G08',
      'H1.C2.R09.N02.G03',
      'H1.C2.R12.N03.G04',
      'H1.C3.R19.N05.G02',
      'H1.C4.R25.N08.G07',
      'H2.C1.R01.N01.G01',
    ];
    const rows: TopoSlotRow[] = prng.shuffle(paths).map((sp) => ({
      slot_id: generateUlid({ nowMs: () => now }, prng),
      slot_path: sp,
      node_path: sp.slice(0, sp.lastIndexOf('.')),
      rack_path: sp.split('.').slice(0, 3).join('.'),
      hall: sp.split('.')[0]!,
      row_code: sp.split('.')[1]!,
      gpu_index: 0,
      chassis_type: 'HGX-H100-8GPU',
      cooling_class: 'AIR',
      required_sku: 'H100-SXM5-80G',
      compat_bits: 1,
      min_vbios_int: 960010,
      home_cage_id: 'SPC-A',
      installed_sn: null,
      claim_wave_id: null,
      slot_state: 'HEALTHY',
      bay_state: 'OK',
      bay_cleared_at: 0,
      bay_reason: null,
      warn_until: 0,
      assets_object_id: null,
      version: 0,
      updated_at: now,
      demo_batch_id: null,
    }));
    await insertTopoSlotsBatch(db, rows);

    const collected: string[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await listSlotsKeyset(db, cursor, 2);
      if (page.length === 0) break;
      collected.push(...page.map((r) => r.slot_path));
      cursor = page[page.length - 1]!.slot_path;
      if (page.length < 2) break;
    }
    expect(collected).toEqual(paths.slice().sort(compareAscii));
  });

  it('T-DB-05: SqlJobGovernor enforces 30s/60s SQL window, 600s wall limit, 15s->240s backoff, and job_mutex lease', async () => {
    const h = mkHarness();
    const gov = new SqlJobGovernor({ clock: h.clock });

    gov.recordSqlMs(15_000);
    expect(gov.checkPause().shouldPause).toBe(false);
    gov.recordSqlMs(15_500);
    const pSql = gov.checkPause();
    expect(pSql.shouldPause).toBe(true);
    expect(pSql.reason).toBe('SQL_WINDOW_BUDGET');
    expect(pSql.delayInSeconds).toBe(60);

    // Advance 61s -> rolling SQL window drains cleanly
    h.clock.advanceMs(61_000);
    expect(gov.checkPause().shouldPause).toBe(false);

    // Advance past 600s wall limit -> WALL_TIME_BUDGET pause
    h.clock.advanceMs(540_000);
    expect(gov.checkPause().reason).toBe('WALL_TIME_BUDGET');

    // Backoff curve: 15, 30, 60, 120, 240, 240
    expect([0, 1, 2, 3, 4, 5].map(computeSqlBudgetBackoffSeconds)).toEqual([15, 30, 60, 120, 240, 240]);
    expect(computeBudgetMaxStatements('R')).toBe(12);
    expect(computeBudgetMaxStatements('M1')).toBe(24);
    expect(computeBudgetMaxStatements('M2', 3)).toBe(88);

    // job_mutex exclusion & lease expiry takeover (each worker uses its own fresh DbClient invocation)
    const db1 = h.createClient();
    expect(await acquireJobMutex(db1, 'heavy', 'job-1', 10_000)).toBe(true);
    await expect(withJobMutex(h.createClient(), 'heavy', 'job-2', 10_000, async () => 'nope')).rejects.toMatchObject({
      code: 'E_CONFLICT_BUSY',
    });
    h.clock.advanceMs(11_000);
    const ok = await withJobMutex(h.createClient(), 'heavy', 'job-2', 10_000, async () => 'won');
    expect(ok).toBe('won');
  });

  it('T-DB-06..10: job coalescing, P-IDEMP, nonces, heartbeat, latestOpen(W), NetBox supersession, XID:63 SQL & demo collision', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(610);
    const mkId = () => generateUlid({ nowMs: () => h.clock.nowMs() }, prng);

    // Job coalescing (T-JOB-01/02): 50 concurrent enqueues -> 1 QUEUED row; claiming clears queued_marker -> next enqueue succeeds!
    let insertedJobs = 0;
    let firstJobId = '';
    for (let i = 0; i < 50; i++) {
      const id = mkId();
      const res = await enqueueJobRow(db, {
        jobId: id,
        jobType: 'PUBLISH_PROPERTIES',
        coalesceKey: 'OPS-BRIDGE-A',
        paramsJson: JSON.stringify({ issueKey: 'OPS-BRIDGE-A' }),
        createdBy: 'user-1',
      });
      if (res.enqueued) {
        insertedJobs++;
        firstJobId = id;
      }
    }
    expect(insertedJobs).toBe(1);
    expect(await claimJobForExecution(db, firstJobId, 'worker-1')).toBe(true);
    const secondEnq = await enqueueJobRow(db, {
      jobId: mkId(),
      jobType: 'PUBLISH_PROPERTIES',
      coalesceKey: 'OPS-BRIDGE-A',
      paramsJson: JSON.stringify({ issueKey: 'OPS-BRIDGE-A' }),
      createdBy: 'user-1',
    });
    expect(secondEnq.enqueued).toBe(true);

    // P-IDEMP + single-use nonce + validator heartbeat
    const idemHash = computeIdempotencyHash('commit-wave', 'acct-1', 'req-1');
    expect(await getIdempotencyRecord(db, idemHash)).toBeNull();
    await putIdempotencyRecord(db, { idemHash, tool: 'commit-wave', responseJson: '{"ok":true}' });
    expect(await getIdempotencyRecord(db, idemHash)).toBe('{"ok":true}');

    expect(await consumeWebhookNonce(db, 'a'.repeat(64), 'k1', h.clock.nowMs() + 60_000)).toBe(true);
    expect(await consumeWebhookNonce(db, 'a'.repeat(64), 'k1', h.clock.nowMs() + 60_000)).toBe(false);

    const hbDb = h.createClient();
    await recordValidatorHeartbeat(hbDb, 'OPS-99');
    expect(hbDb.getMetrics().statementCount).toBeLessThanOrEqual(2);
    const hb = await getAppConfig(db, 'validator.lastSeen');
    expect(hb).toContain('OPS-99');

    // Empty string config value preserved (not coerced to null)
    await setAppConfig(db, 'empty.test', '', 'sys');
    expect(await getAppConfig(db, 'empty.test')).toBe('');

    // Overlong (>26 char) worker/owner IDs normalize deterministically to <=26 chars for TiDB CHAR(26) parity
    const longWorker = 'worker:01J00000000000000000000001';
    expect(normalizeOwnerId(longWorker).length).toBeLessThanOrEqual(26);
    const normJobId = mkId();
    await enqueueJobRow(db, { jobId: normJobId, jobType: 'SEED_DEMO', paramsJson: '{}', createdBy: 'u1' });
    expect(await claimJobForExecution(db, normJobId, longWorker, 60_000)).toBe(true);
    expect(
      await checkpointJobProgress(db, {
        jobId: normJobId,
        workerId: longWorker,
        status: 'DONE',
        cursorJson: '{}',
        progressPpm: 1_000_000,
        sqlMsDelta: 10,
      }),
    ).toBe(true);

    // Crashed RUNNING job with expired lease can be reclaimed by claimJobForExecution
    const stuckJobId = mkId();
    await enqueueJobRow(db, {
      jobId: stuckJobId,
      jobType: 'DRIFT_RUN',
      paramsJson: '{}',
      createdBy: 'u1',
    });
    expect(await claimJobForExecution(db, stuckJobId, 'worker-dead', 5_000)).toBe(true);
    expect(await claimJobForExecution(db, stuckJobId, 'worker-alive', 5_000)).toBe(false);
    h.clock.advanceMs(6_000);
    expect(await claimJobForExecution(h.createClient(), stuckJobId, 'worker-alive', 5_000)).toBe(true);
    h.clock.advanceMs(-6_000); // restore virtual time for subsequent assertions in this test

    // Wave cert chunking + latestOpen(W) (ignores superseded FAILED_DOA, blocks latest FAILED_DOA) + waveCages + retry_plan
    const waveId = mkId();
    const certBody = '{"v":1,"pad":"' + 'x'.repeat(300_000) + '"}';
    const { sha256Hex } = await import('../../src/core/ports');
    const certSha = sha256Hex(certBody);
    const { certChunks } = await insertWaveWithCertificate(
      db,
      {
        wave_id: waveId,
        status: 'ACTIVE',
        scope_path: 'H1',
        spare_cap_mode: 'HARD_STALL',
        input_digest: '1'.repeat(64),
        plan_digest: '2'.repeat(64),
        cert_sha256: certSha,
        cert_verified: 1,
        max_violation: 0,
        residual_arcs: 10,
        optimal_obj60: 1000,
        greedy_obj60: 1200,
        optimal_cash60: 1000,
        greedy_cash60: 1200,
        fault_count: 2,
        expedite_count: 1,
        blocked_bay_count: 0,
        pinned_count: 0,
        solver_ms: 5,
        jira_issue_key: 'OPS-500',
        jira_project_key: 'OPS',
        expires_at: h.clock.nowMs() + 1_800_000,
        created_by: 'u1',
        created_at: h.clock.nowMs(),
        updated_at: h.clock.nowMs(),
        demo_batch_id: null,
      },
      certBody,
    );
    expect(certChunks).toBe(2);
    const loadedCert = await loadVerifiedWaveCertJson(db, waveId);
    expect(loadedCert.ok).toBe(true);
    expect(loadedCert.certJson).toBe(certBody);

    // Seed 2 slots for waveCages(W)
    const now = h.clock.nowMs();
    await insertTopoSlotsBatch(db, [
      {
        slot_id: mkId(),
        slot_path: 'H1.C2.R12.N03.G04',
        node_path: 'H1.C2.R12.N03',
        rack_path: 'H1.C2.R12',
        hall: 'H1',
        row_code: 'C2',
        gpu_index: 3,
        chassis_type: 'HGX-H100-8GPU',
        cooling_class: 'AIR',
        required_sku: 'H100-SXM5-80G',
        compat_bits: 1,
        min_vbios_int: 0,
        home_cage_id: 'SPC-B',
        installed_sn: 'SN-1',
        claim_wave_id: waveId,
        slot_state: 'SWAP_IN_PROGRESS',
        bay_state: 'OK',
        bay_cleared_at: 0,
        bay_reason: null,
        warn_until: 0,
        assets_object_id: null,
        version: 0,
        updated_at: now,
        demo_batch_id: null,
      },
      {
        slot_id: mkId(),
        slot_path: 'H1.C3.R19.N05.G02',
        node_path: 'H1.C3.R19.N05',
        rack_path: 'H1.C3.R19',
        hall: 'H1',
        row_code: 'C3',
        gpu_index: 1,
        chassis_type: 'HGX-H200-8GPU',
        cooling_class: 'AIR',
        required_sku: 'H200-SXM5-141G',
        compat_bits: 1,
        min_vbios_int: 0,
        home_cage_id: 'SPC-C',
        installed_sn: 'SN-2',
        claim_wave_id: waveId,
        slot_state: 'FAULTED',
        bay_state: 'OK',
        bay_cleared_at: 0,
        bay_reason: null,
        warn_until: 0,
        assets_object_id: null,
        version: 0,
        updated_at: now,
        demo_batch_id: null,
      },
    ]);

    // Attempt 0 FAILED_DOA on slot 1 -> blocks latestOpen(W)
    await insertSwapAssignment(db, {
      wave_id: waveId,
      slot_path: 'H1.C2.R12.N03.G04',
      attempt: 0,
      assign_kind: 'SPARE',
      pulled_serial_expected: 'SN-1',
      pulled_serial_scanned: 'SN-1',
      assigned_serial: 'SPARE-Z1',
      installed_serial_scanned: 'SPARE-Z1',
      substitution_of: null,
      source_cage_id: 'SPC-Z',
      eta_min: 120,
      edge_obj60: 100,
      edge_cash60: 100,
      plan_digest: null,
      scan_state: 'FAILED_DOA',
      exception_code: null,
      scanned_by: 'tech-1',
      pull_intent_id: null,
      custody_intent_id: null,
      installed_at: now,
      verified_at: 0,
      verify_evidence: null,
      version: 0,
      demo_batch_id: null,
    });
    // Slot 2 EXPEDITE_PENDING -> never blocks latestOpen(W)
    await insertSwapAssignment(db, {
      wave_id: waveId,
      slot_path: 'H1.C3.R19.N05.G02',
      attempt: 0,
      assign_kind: 'EXPEDITE_RMA',
      pulled_serial_expected: 'SN-2',
      pulled_serial_scanned: null,
      assigned_serial: null,
      installed_serial_scanned: null,
      substitution_of: null,
      source_cage_id: null,
      eta_min: 1440,
      edge_obj60: 500,
      edge_cash60: 500,
      plan_digest: null,
      scan_state: 'EXPEDITE_PENDING',
      exception_code: null,
      scanned_by: null,
      pull_intent_id: null,
      custody_intent_id: null,
      installed_at: 0,
      verified_at: 0,
      verify_evidence: null,
      version: 0,
      demo_batch_id: null,
    });

    expect(await queryLatestOpenAssignments(db, waveId)).toEqual([
      { slot_path: 'H1.C2.R12.N03.G04', attempt: 0, scan_state: 'FAILED_DOA' },
    ]);
    expect(await listWaveCages(db, waveId)).toEqual(['SPC-B', 'SPC-C', 'SPC-Z']);

    // Certified retry_plan atomic consume -> succeeds once, second consume fails
    const retryDigest = '3'.repeat(64);
    await upsertRetryPlan(db, {
      wave_id: waveId,
      slot_path: 'H1.C2.R12.N03.G04',
      for_attempt: 1,
      reason: 'DOA_RETRY',
      assign_kind: 'SPARE',
      serial: 'SPARE-Z2',
      source_cage_id: 'SPC-Z',
      eta_min: 120,
      edge_obj60: 100,
      edge_cash60: 100,
      input_digest: '4'.repeat(64),
      plan_digest: retryDigest,
      cert_sha256: '5'.repeat(64),
      cert_json: '{}',
      cert_verified: 1,
      expires_at: now + 1_800_000,
      consumed_at: 0,
      created_at: now,
      demo_batch_id: null,
    });
    // Refresh unconsumed retry_plan in place via P-CAS -> succeeds and bumps version
    await upsertRetryPlan(db, {
      wave_id: waveId,
      slot_path: 'H1.C2.R12.N03.G04',
      for_attempt: 1,
      reason: 'DOA_RETRY',
      assign_kind: 'SPARE',
      serial: 'SPARE-Z2',
      source_cage_id: 'SPC-Z',
      eta_min: 120,
      edge_obj60: 100,
      edge_cash60: 100,
      input_digest: '4'.repeat(64),
      plan_digest: retryDigest,
      cert_sha256: '5'.repeat(64),
      cert_json: '{"refreshed":true}',
      cert_verified: 1,
      expires_at: now + 1_900_000,
      consumed_at: 0,
      created_at: now,
      demo_batch_id: null,
    });
    expect(
      await consumeRetryPlanAtomic(db, {
        waveId,
        slotPath: 'H1.C2.R12.N03.G04',
        forAttempt: 1,
        planDigest: retryDigest,
      }),
    ).toBe(true);
    expect(
      await consumeRetryPlanAtomic(db, {
        waveId,
        slotPath: 'H1.C2.R12.N03.G04',
        forAttempt: 1,
        planDigest: retryDigest,
      }),
    ).toBe(false);
    // Blocking 6 regression: upsertRetryPlan MUST refuse to overwrite already-consumed plan!
    await expect(
      upsertRetryPlan(db, {
        wave_id: waveId,
        slot_path: 'H1.C2.R12.N03.G04',
        for_attempt: 1,
        reason: 'DOA_RETRY',
        assign_kind: 'SPARE',
        serial: 'SPARE-OVERWRITE-BAD',
        source_cage_id: 'SPC-Z',
        eta_min: 120,
        edge_obj60: 100,
        edge_cash60: 100,
        input_digest: '4'.repeat(64),
        plan_digest: '9'.repeat(64),
        cert_sha256: '5'.repeat(64),
        cert_json: '{}',
        cert_verified: 1,
        expires_at: now + 2_000_000,
        consumed_at: 0,
        created_at: now,
        demo_batch_id: null,
      }),
    ).rejects.toMatchObject({ code: 'E_STALE_PLAN' });

    // Attempt 1 VERIFIED supersedes attempt 0 FAILED_DOA -> latestOpen(W) becomes empty!
    await insertSwapAssignment(db, {
      wave_id: waveId,
      slot_path: 'H1.C2.R12.N03.G04',
      attempt: 1,
      assign_kind: 'SPARE',
      pulled_serial_expected: null,
      pulled_serial_scanned: null,
      assigned_serial: 'SPARE-Z2',
      installed_serial_scanned: 'SPARE-Z2',
      substitution_of: null,
      source_cage_id: 'SPC-Z',
      eta_min: 120,
      edge_obj60: 100,
      edge_cash60: 100,
      plan_digest: retryDigest,
      scan_state: 'VERIFIED',
      exception_code: null,
      scanned_by: 'tech-1',
      pull_intent_id: null,
      custody_intent_id: null,
      installed_at: now,
      verified_at: now,
      verify_evidence: 'PORTAL_POWER_ON_OK',
      version: 0,
      demo_batch_id: null,
    });
    expect(await queryLatestOpenAssignments(db, waveId)).toEqual([]);

    // Blocking 5 regression: transitioning wave ACTIVE -> VERIFIED clears claim_wave_id on EXPEDITE_PENDING slot
    // so the still-FAULTED slot immediately returns to listUnclaimedFaultedSlots!
    expect((await listUnclaimedFaultedSlots(db, 'H1')).map((s) => s.slot_path)).toEqual([]);
    const verWave = await tryTransitionWaveToVerified(db, waveId);
    expect(verWave.transitioned).toBe(true);
    expect((await listUnclaimedFaultedSlots(db, 'H1')).map((s) => s.slot_path)).toEqual([
      'H1.C3.R19.N05.G02',
    ]);

    // NetBox delta supersession + 3-step altSerial carry-forward + late ACK anti-wedge in real SQL
    const d1Id = mkId();
    const d2Id = mkId();
    const d3Id = mkId();
    await insertNetboxDeltaWithSupersession(db, {
      delta_id: d1Id,
      cage_id: 'SPC-B',
      custody_seq: 10,
      slot_path: 'H1.C2.R12.N03.G04',
      origin: 'CUSTODY',
      dedupe_key: 'C|SPC-B|10|H1.C2.R12.N03.G04',
      order_key: `0000000010${d1Id}`,
      wave_id: waveId,
      jira_issue_key: 'OPS-500',
      target_kind: 'MODULE',
      netbox_object_id: 8812,
      selector_json: '{"device":"h1-r12-n03"}',
      precondition_serial: 'SN-0',
      precondition_alt_serial: null,
      new_serial: 'SN-10',
      patch_json: JSON.stringify({ precondition: { serial: 'SN-0', altSerial: null } }),
      created_at: now,
      demo_batch_id: null,
    });
    await markDeltasPublished(db, 'SPC-B', `0000000010${d1Id}`);
    const r2 = await insertNetboxDeltaWithSupersession(db, {
      delta_id: d2Id,
      cage_id: 'SPC-B',
      custody_seq: 11,
      slot_path: 'H1.C2.R12.N03.G04',
      origin: 'CUSTODY',
      dedupe_key: 'C|SPC-B|11|H1.C2.R12.N03.G04',
      order_key: `0000000011${d2Id}`,
      wave_id: waveId,
      jira_issue_key: 'OPS-500',
      target_kind: 'MODULE',
      netbox_object_id: 8812,
      selector_json: '{"device":"h1-r12-n03"}',
      precondition_serial: 'SN-10',
      precondition_alt_serial: null,
      new_serial: 'SN-11',
      patch_json: JSON.stringify({ precondition: { serial: 'SN-10', altSerial: null } }),
      created_at: now + 10,
      demo_batch_id: null,
    });
    expect(r2.altSerial).toBe('SN-10');
    const r3 = await insertNetboxDeltaWithSupersession(db, {
      delta_id: d3Id,
      cage_id: 'SPC-B',
      custody_seq: 12,
      slot_path: 'H1.C2.R12.N03.G04',
      origin: 'CUSTODY',
      dedupe_key: 'C|SPC-B|12|H1.C2.R12.N03.G04',
      order_key: `0000000012${d3Id}`,
      wave_id: waveId,
      jira_issue_key: 'OPS-500',
      target_kind: 'MODULE',
      netbox_object_id: 8812,
      selector_json: '{"device":"h1-r12-n03"}',
      precondition_serial: 'SN-11',
      precondition_alt_serial: null,
      new_serial: 'SN-12',
      patch_json: JSON.stringify({ precondition: { serial: 'SN-11', altSerial: null } }),
      created_at: now + 20,
      demo_batch_id: null,
    });
    expect(r3.altSerial).toBe('SN-10');
    const lateAck = await applyNetboxDeltaAck(db, { deltaId: d1Id, outcome: 'ACKED', runnerId: 'runner-1' });
    expect(lateAck.wasSuperseded).toBe(true);

    // Minor 2 regression: ACK d3, then insert delayed older delta (seq=9) -> lands SUPERSEDED (never resurrects as PENDING!)
    await markDeltasPublished(db, 'SPC-B', `0000000012${d3Id}`);
    expect((await applyNetboxDeltaAck(db, { deltaId: d3Id, outcome: 'ACKED', runnerId: 'runner-1' })).updated).toBe(true);
    const dOldId = mkId();
    const lateOld = await insertNetboxDeltaWithSupersession(db, {
      delta_id: dOldId,
      cage_id: 'SPC-B',
      custody_seq: 9,
      slot_path: 'H1.C2.R12.N03.G04',
      origin: 'CUSTODY',
      dedupe_key: 'C|SPC-B|9|H1.C2.R12.N03.G04',
      order_key: `0000000009${dOldId}`,
      wave_id: waveId,
      jira_issue_key: 'OPS-500',
      target_kind: 'MODULE',
      netbox_object_id: 8812,
      selector_json: '{"device":"h1-r12-n03"}',
      precondition_serial: 'SN-OLD',
      precondition_alt_serial: null,
      new_serial: 'SN-0',
      patch_json: '{}',
      created_at: now - 5,
      demo_batch_id: null,
    });
    expect(lateOld.effectiveAckState).toBe('SUPERSEDED');

    // P-FAULT idempotency + occupancy-scoped XID:63 SQL count
    const f1 = await insertFaultEventIgnore(db, {
      dedupe_hash: 'a'.repeat(64),
      event_id: mkId(),
      slot_path: 'H1.C2.R12.N03.G04',
      serial: null,
      gpu_uuid: null,
      signal_code: 'XID:63',
      xid_code: 63,
      fault_axis: 'CARD_HW',
      policy: 'RESET_REQUIRED',
      observed_at: now - 10_000, // pre-install
      observed_src: 'ABSOLUTE',
      ingest_channel: 'MCP',
      raw_excerpt: 'pre-install',
      reporter: null,
      applied_at: 0,
      demo_batch_id: null,
    });
    expect(f1.inserted).toBe(true);
    expect(
      (
        await insertFaultEventIgnore(db, {
          dedupe_hash: 'a'.repeat(64),
          event_id: mkId(),
          slot_path: 'H1.C2.R12.N03.G04',
          serial: null,
          gpu_uuid: null,
          signal_code: 'XID:63',
          xid_code: 63,
          fault_axis: 'CARD_HW',
          policy: 'RESET_REQUIRED',
          observed_at: now - 10_000,
          observed_src: 'ABSOLUTE',
          ingest_channel: 'MCP',
          raw_excerpt: 'dup',
          reporter: null,
          applied_at: 0,
          demo_batch_id: null,
        })
      ).inserted,
    ).toBe(false);
    expect(await markFaultEventApplied(db, 'a'.repeat(64))).toBe(true);
    await insertFaultEventIgnore(db, {
      dedupe_hash: 'b'.repeat(64),
      event_id: mkId(),
      slot_path: 'H1.C2.R12.N03.G04',
      serial: 'SPARE-Z2',
      gpu_uuid: null,
      signal_code: 'XID:63',
      xid_code: 63,
      fault_axis: 'CARD_HW',
      policy: 'RESET_REQUIRED',
      observed_at: now - 1_000,
      observed_src: 'ABSOLUTE',
      ingest_channel: 'MCP',
      raw_excerpt: 'post-install',
      reporter: null,
      applied_at: 0,
      demo_batch_id: null,
    });
    const xid63Counts = await countOccupancyScopedXid63(db, {
      slotPath: 'H1.C2.R12.N03.G04',
      currentSerial: 'SPARE-Z2',
      occupantInstalledAtMs: now - 5_000, // ignores pre-install unattributed at now - 10_000!
      t30dMs: now - 30 * 86_400_000,
    });
    expect(xid63Counts).toEqual({ serialCount: 1, unattributedCount: 0, total: 1 });

    // Demo collision guard rejects seeding H1 when non-demo slots exist
    await expect(assertDemoSeedSafe(db, ['H1'])).rejects.toThrow(HotswapError);
    await expect(assertDemoSeedSafe(db, ['H1'])).rejects.toMatchObject({ code: 'E_SEED_COLLISION' });
  });

  it('T-DB-26: EXPLAIN confirms indexed query plans for idx_loc_time, idx_slot_state, idx_serial & idx_slot_axis_time', () => {
    const h = mkHarness();
    const pLoc = h.explainQueryPlan(
      'SELECT seq, leg, serial, delta, intent_id, commit_state FROM custody_leg WHERE loc_ref = ? AND created_at <= ? ORDER BY created_at DESC, seq DESC, leg DESC LIMIT 16',
      ['slot:H1.C2.R12.N03.G04', 1_766_400_000_000],
    );
    expect(pLoc.join(' ')).toContain('custody_leg_idx_loc_time');

    const pSlot = h.explainQueryPlan(
      "SELECT wave_id, attempt FROM swap_assignment WHERE slot_path = ? AND scan_state = 'RESERVED'",
      ['H1.C2.R12.N03.G04'],
    );
    expect(pSlot.join(' ')).toContain('swap_assignment_idx_slot_state');

    const pSerial = h.explainQueryPlan(
      'SELECT seq, leg, loc_ref, delta FROM custody_leg WHERE serial = ? ORDER BY serial_version ASC',
      ['DEMO-H100-00001'],
    );
    expect(pSerial.join(' ')).toContain('custody_leg_idx_serial');

    const pFault = h.explainQueryPlan(
      "SELECT serial FROM fault_event WHERE slot_path = ? AND fault_axis = 'SLOT_HW' AND observed_at > ?",
      ['H1.C2.R12.N03.G04', 0],
    );
    expect(pFault.join(' ')).toContain('fault_event_idx_slot_axis_time');
  });

  it('T-DB-28: integrity_finding deduplicates concurrent OPEN rows and resolves/re-opens same subject cleanly via open_marker', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(2828);
    const mkId = () => generateUlid({ nowMs: () => h.clock.nowMs() }, prng);

    const f1 = mkId();
    expect(
      (
        await openIntegrityFinding(db, {
          findingId: f1,
          kind: 'VALIDATOR_BYPASS',
          subjectRef: 'OPS-42',
          severity: 'HIGH',
          detailsJson: '{}',
        })
      ).opened,
    ).toBe(true);

    // Duplicate OPEN on same (kind, subject_ref) deduplicates cleanly (open_marker=1 collision)
    expect(
      (
        await openIntegrityFinding(db, {
          findingId: mkId(),
          kind: 'VALIDATOR_BYPASS',
          subjectRef: 'OPS-42',
          severity: 'HIGH',
          detailsJson: '{}',
        })
      ).opened,
    ).toBe(false);

    // Resolve sets open_marker = NULL -> re-opening and re-resolving the SAME subject twice succeeds cleanly!
    expect(await resolveIntegrityFinding(db, f1, 'admin-1')).toBe(true);

    const f2 = mkId();
    expect(
      (
        await openIntegrityFinding(db, {
          findingId: f2,
          kind: 'VALIDATOR_BYPASS',
          subjectRef: 'OPS-42',
          severity: 'HIGH',
          detailsJson: '{"repeat":2}',
        })
      ).opened,
    ).toBe(true);
    expect(await resolveIntegrityFinding(db, f2, 'admin-1')).toBe(true);

    const rows = await db.query<{ status: string; open_marker: number | null }>(
      "SELECT status, open_marker FROM integrity_finding WHERE kind = 'VALIDATOR_BYPASS' AND subject_ref = 'OPS-42'",
    );
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.status === 'RESOLVED' && r.open_marker === null)).toBe(true);
  });

  it('T-DB-11..12 & T-DRIFT-10: inventory/RMA/drift real-SQL round-trips (BENCH_IN writes 0 legs) + 100 concurrent NetBox deltas leave 1 live delta', async () => {
    const h = mkHarness();
    const db = h.createClient();
    const prng = createXoshiro128StarStar(1112);
    const now = h.clock.nowMs();
    const mkId = () => generateUlid({ nowMs: () => now }, prng);

    // casBenchInSerial: PULLED -> QUARANTINED writes 0 custody legs (02 §3.3.3)
    const lineageId = mkId();
    await insertSerialUnitsBatch(db, [
      {
        serial: 'SN-BENCH-1',
        gpu_uuid: 'GPU-1111',
        sku_class: 'H100-SXM5-80G',
        lot_id: 'LOT-A',
        vbios_int: 960010,
        cooling_class: 'AIR',
        compat_bits: 1,
        location_ref: 'bench:SPC-A',
        state: 'PULLED',
        lineage_id: lineageId,
        generation: 0,
        ntf_count: 0,
        card_suspect: 0,
        first_install_at: now - 10_000,
        burn_in_started_at: 0,
        pending_intent: null,
        last_custody_ref: 'SPC-A:1',
        assets_object_id: null,
        version: 0,
        updated_at: now,
        demo_batch_id: null,
      },
    ]);
    expect(await casBenchInSerial(db, 'SN-BENCH-1', 0)).toBe(true);
    expect(await casBenchInSerial(db, 'SN-BENCH-1', 0)).toBe(false);
    const benched = (await getSerialUnit(db, 'SN-BENCH-1'))!;
    expect(benched.state).toBe('QUARANTINED');
    expect(benched.location_ref).toBe('bench:SPC-A');
    const legs = await db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM custody_leg');
    expect(Number(legs[0]!.cnt)).toBe(0);

    // lot_health sticky QUARANTINED guard (02 §3.3.8): automated recompute with override_by=null MUST NOT clear quarantine
    await upsertLotHealth(db, {
      sku_class: 'H200-SXM5-141G',
      lot_id: 'LOT-H200-2609B',
      n_eff: 64,
      k_fail: 14,
      p_mean_ppm: 111_111,
      p_lo_ppm: 63_328,
      p_hi_ppm: 170_149,
      status: 'QUARANTINED',
      computed_at: now,
      override_by: null,
      override_reason: null,
      demo_batch_id: null,
    });
    await upsertLotHealth(db, {
      sku_class: 'H200-SXM5-141G',
      lot_id: 'LOT-H200-2609B',
      n_eff: 200,
      k_fail: 14,
      p_mean_ppm: 40_000,
      p_lo_ppm: 20_000,
      p_hi_ppm: 60_000,
      status: 'OK',
      computed_at: now + 1000,
      override_by: null,
      override_reason: null,
      demo_batch_id: null,
    });
    expect((await getLotHealth(db, 'H200-SXM5-141G', 'LOT-H200-2609B'))?.status).toBe('QUARANTINED');
    // Explicit human override DOES transition to RELEASED_OVERRIDE
    await upsertLotHealth(db, {
      sku_class: 'H200-SXM5-141G',
      lot_id: 'LOT-H200-2609B',
      n_eff: 200,
      k_fail: 14,
      p_mean_ppm: 40_000,
      p_lo_ppm: 20_000,
      p_hi_ppm: 60_000,
      status: 'RELEASED_OVERRIDE',
      computed_at: now + 2000,
      override_by: 'admin-1',
      override_reason: 'OEM screened replacement lot',
      demo_batch_id: null,
    });
    expect((await getLotHealth(db, 'H200-SXM5-141G', 'LOT-H200-2609B'))?.status).toBe('RELEASED_OVERRIDE');

    // RMA lineage, case CAS, burn-in, and escalation pack round-trip
    await upsertLineage(db, {
      lineage_id: lineageId,
      root_serial: 'SN-BENCH-1',
      generations: 1,
      rma_count_365d: 1,
      lemon_level: 0,
      escalation_pack_id: null,
      updated_at: now,
      demo_batch_id: null,
    });
    const rmaId = mkId();
    await insertRmaCase(db, {
      rma_id: rmaId,
      serial: 'SN-BENCH-1',
      lineage_id: lineageId,
      state: 'OPEN_BENCH',
      trigger_event_id: null,
      fault_axis: 'CARD_HW',
      oem_rma_ref: null,
      jira_issue_key: 'OPS-RMA-1',
      replacement_serial: null,
      opened_at: now,
      updated_at: now,
      closed_at: 0,
      demo_batch_id: null,
    });
    await insertBurnInResult(db, {
      result_id: mkId(),
      serial: 'SN-BENCH-1',
      rma_id: rmaId,
      source: 'DCGMI_L3',
      level: 3,
      verdict: 'FAIL',
      details_json: '{"err":"HBM"}',
      started_at: now - 1000,
      finished_at: now,
      recorded_by: 'tech-1',
      demo_batch_id: null,
    });
    expect(
      await casTransitionRmaCase(db, {
        rmaId,
        expectedVersion: 0,
        expectedState: 'OPEN_BENCH',
        nextState: 'BENCH_FAIL',
      }),
    ).toBe(true);
    expect((await listLineageRmaCasesInWindow(db, lineageId, now - 86_400_000)).length).toBe(1);
    await insertEscalationPack(db, {
      pack_id: mkId(),
      lineage_id: lineageId,
      lemon_level: 2,
      sha256: 'f'.repeat(64),
      markdown: '# Pack',
      bundle_json: '{}',
      cover_letter: null,
      cover_source: 'TEMPLATE',
      created_at: now,
      created_by: 'u1',
      demo_batch_id: null,
    });

    // Drift snapshot keyset paging + drift run + findings
    const snapId = mkId();
    await insertSnapshot(db, {
      snapshot_id: snapId,
      kind: 'NETBOX',
      source: 'RUNNER',
      status: 'READY',
      expected_chunks: 1,
      received_chunks: 1,
      row_count: 3,
      content_sha: 'a'.repeat(64),
      coverage_json: null,
      created_at: now,
      created_by: 'runner-1',
      demo_batch_id: null,
    });
    await insertSnapshotRowsBatch(db, [
      { snapshot_id: snapId, slot_path: 'H1.C1.R01.N01.G03', serial: 'S3', ext_id: 3, ext_selector: null, demo_batch_id: null },
      { snapshot_id: snapId, slot_path: 'H1.C1.R01.N01.G01', serial: 'S1', ext_id: 1, ext_selector: null, demo_batch_id: null },
      { snapshot_id: snapId, slot_path: 'H1.C1.R01.N01.G02', serial: 'S2', ext_id: 2, ext_selector: null, demo_batch_id: null },
    ]);
    const p1 = await listSnapshotRowsKeyset(db, snapId, null, 2);
    const p2 = await listSnapshotRowsKeyset(db, snapId, p1[p1.length - 1]!.slot_path, 2);
    expect([...p1, ...p2].map((r) => r.slot_path)).toEqual([
      'H1.C1.R01.N01.G01',
      'H1.C1.R01.N01.G02',
      'H1.C1.R01.N01.G03',
    ]);
    const runId = mkId();
    await insertDriftRun(db, {
      run_id: runId,
      netbox_snapshot_id: snapId,
      telemetry_snapshot_id: null,
      status: 'RUNNING',
      cursor_path: null,
      counts_json: '{}',
      started_at: now,
      finished_at: 0,
      created_by: 'u1',
      demo_batch_id: null,
    });
    await insertDriftFindingsBatch(db, [
      {
        finding_id: mkId(),
        run_id: runId,
        slot_path: 'H1.C1.R01.N01.G01',
        ledger_sn: 'S1-NEW',
        netbox_sn: 'S1',
        telemetry_sn: null,
        t_covered: 0,
        verdict: 'NETBOX_STALE',
        resolution: 'OPEN',
        delta_id: null,
        created_at: now,
        demo_batch_id: null,
      },
    ]);
    await checkpointDriftRun(db, {
      runId,
      cursorPath: 'H1.C1.R01.N01.G03',
      countsJson: '{"NETBOX_STALE":1}',
      status: 'DONE',
      finishedAt: now + 50,
    });

    // T-DRIFT-10: 100 concurrent delta inserts on the SAME slot -> EXACTLY 1 live delta survives (greatest order_key)
    const d0 = mkId();
    await insertNetboxDeltaWithSupersession(db, {
      delta_id: d0,
      cage_id: 'SPC-A',
      custody_seq: 1,
      slot_path: 'H1.C1.R01.N01.G01',
      origin: 'CUSTODY',
      dedupe_key: 'C|SPC-A|1|H1.C1.R01.N01.G01',
      order_key: `0000000001${d0}`,
      wave_id: null,
      jira_issue_key: null,
      target_kind: 'MODULE',
      netbox_object_id: 1,
      selector_json: '{}',
      precondition_serial: 'SN-INIT',
      precondition_alt_serial: null,
      new_serial: 'SN-PUB-0',
      patch_json: JSON.stringify({ precondition: { serial: 'SN-INIT', altSerial: null } }),
      created_at: now,
      demo_batch_id: null,
    });
    await markDeltasPublished(db, 'SPC-A', `0000000001${d0}`);

    const seqs = prng.shuffle(Array.from({ length: 100 }, (_, i) => i + 2));
    await Promise.all(
      seqs.map((seq) => {
        const did = generateUlid({ nowMs: () => now + seq }, prng);
        const ok = `${String(seq).padStart(10, '0')}${did}`;
        return insertNetboxDeltaWithSupersession(h.createClient(), {
          delta_id: did,
          cage_id: 'SPC-A',
          custody_seq: seq,
          slot_path: 'H1.C1.R01.N01.G01',
          origin: 'CUSTODY',
          dedupe_key: `C|SPC-A|${seq}|H1.C1.R01.N01.G01`,
          order_key: ok,
          wave_id: null,
          jira_issue_key: null,
          target_kind: 'MODULE',
          netbox_object_id: 1,
          selector_json: '{}',
          precondition_serial: `SN-${seq - 1}`,
          precondition_alt_serial: null,
          new_serial: `SN-${seq}`,
          patch_json: JSON.stringify({ precondition: { serial: `SN-${seq - 1}`, altSerial: null } }),
          created_at: now + seq,
          demo_batch_id: null,
        });
      }),
    );

    const live = await db.query<{ custody_seq: number; precondition_alt_serial: string | null }>(
      "SELECT custody_seq, precondition_alt_serial FROM netbox_delta WHERE slot_path = 'H1.C1.R01.N01.G01' AND ack_state IN ('PENDING', 'PUBLISHED')",
    );
    expect(live.length).toBe(1);
    expect(Number(live[0]!.custody_seq)).toBe(101);
    expect(live[0]!.precondition_alt_serial).toBe('SN-PUB-0');
  });
});
