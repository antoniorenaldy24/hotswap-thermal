/**
 * Real TiDB 7.5 Verification & Concurrency Lane (`ARM-1..4`, `ARM-11`, `X8`).
 *
 * Connects to a live TiDB server (default `127.0.0.1:4000`, e.g. `pingcap/tidb:v7.5.1`
 * via WSL Docker locally or GitHub Actions service container in CI) over the real MySQL
 * wire protocol (`mysql2/promise` — devDependency only, NEVER imported by `src/**`) and
 * executes 9 end-to-end production protocol probes against real TiDB MVCC, strict DDL,
 * and multi-connection concurrency:
 *
 *   1. Full V000 + 41 V001 + 6 V002 migrations + idempotent re-run (`ensureMigrationsLazy`, `ensureSchemaReady`)
 *   2. Real TiDB `nowDbMs()` (`NOW(3)`), strict VARCHAR width rejection (`1406`), tuple-`IN`, `DELETE ... LIMIT`
 *   3. Real `seedDemoFleet('S')` + exact-integer MCF `planSwapWave` + `wave_cert_chunk` verification
 *   4. `ARM-2 / AB-02`: monotonic `lease_epoch` fences a slow writer after reaper revocation (0 double-spend)
 *   5. `ARM-2`: 6-way TRUE multi-connection parallel custody contention on the same cage shard (`SPC-B`)
 *   6. `ARM-2 / AGY-B B2`: crash-after-A5 rolls forward M4 + M5 completely so wave reaches `VERIFIED`
 *   7. `ARM-3` & `ARM-4`: stale `knownVersion` retry, commit lease busy fence, JQL `waveId` dedupe, `cancelWave` fence
 *   8. `ARM-11`: P-MOVE `client_request_id` canonical payload-digest binding (identical replays, mutated throws `E_CONFLICT_CAS`)
 *   9. `X8`: Proof-carrying MCP (`plan-wave`, `request-dispatch` Two-Person Rule soft HOLD -> distinct human approval -> `RESERVED`,
 *      `prove-serial` Selective Disclosure Merkle proof, `verify-receipt` Ed25519 chain verification)
 */
import mysql, { type Pool, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import assert from 'node:assert/strict';
import { seedDemoWorld } from '../src/app/seeder/seederService';
import { adminRotateSigningKey } from '../src/app/setup/setupService';
import { approveDispatchHold } from '../src/app/dispatch/dispatchApprovalService';
import { planSwapWave } from '../src/app/planning/wavePlanService';
import { submitPortalScan } from '../src/app/portal/portalCutSheetService';
import { cancelWave, commitWave } from '../src/app/waves/waveCommitService';
import { HotswapError } from '../src/contracts/errors';
import { verifyCageChain } from '../src/core/custodyCrypto';
import { createXoshiro128StarStar } from '../src/core/prng';
import { generateUlid } from '../src/core/ulid';
import { INTERACTIVE_LEASE_MS, type CustodyRootSignerPort } from '../src/db/append';
import { DbClient, type SqlDriver, type SqlPrimitive } from '../src/db/client';
import {
  getCageLedgerHead,
  listAllCanonicalLegsForCage,
  listSigningKeys,
} from '../src/db/custodyRepo';
import { getSerialUnit } from '../src/db/inventoryRepo';
import { executeCustodyMove } from '../src/db/move';
import { runReaperSweep } from '../src/db/reaper';
import { getSlotByPath } from '../src/db/topoRepo';
import { getWaveById, loadVerifiedWaveCertJson, tryTransitionWaveToVerified } from '../src/db/waveRepo';
import {
  planWave as mcpPlanWave,
  proveSerial as mcpProveSerial,
  requestDispatch as mcpRequestDispatch,
  verifyReceipt as mcpVerifyReceipt,
} from '../src/mcp/handlers';
import { verifyEd25519 } from '../src/platform/crypto';
import {
  createFakeAsUserJiraPort,
  type JiraResponse,
} from '../src/platform/jira/asUserPort';
import {
  createKvsSigner,
  createMemoryKvsPort,
  saveAppConfigV1,
} from '../src/platform/kvs';
import { RealtimePublisher } from '../src/platform/realtime';
import { ensureMigrationsLazy, ensureSchemaReady } from '../src/workers/migrate';

function createRealTidbDriver(pool: Pool): SqlDriver {
  return {
    async query<T extends object>(
      statement: string,
      params: readonly SqlPrimitive[],
    ): Promise<T[]> {
      const [rows] = await pool.query<RowDataPacket[]>(statement, [...params]);
      return rows as unknown as T[];
    },
    async execute(statement: string, params: readonly SqlPrimitive[]) {
      const [res] = await pool.query<ResultSetHeader>(statement, [...params]);
      return {
        affectedRows: Number(res.affectedRows ?? 0),
        insertId: Number(res.insertId ?? 0),
        fieldCount: Number(res.fieldCount ?? 0),
        info: String(res.info ?? ''),
        serverStatus: Number(res.serverStatus ?? 0),
        warningStatus: Number(res.warningStatus ?? 0),
      };
    },
    async executeDDL(statement: string): Promise<void> {
      await pool.query(statement);
    },
  };
}

function makeJsonRes(status: number, body: unknown): JiraResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeFakeJira(opts: { accountId: string; jsmIssueKey?: string }) {
  const createdIssues: string[] = [];
  let seq = 1;
  const handler = async (route: { value?: string } | unknown, init?: { method?: string; body?: string }) => {
    const url =
      typeof route === 'object' && route !== null && 'value' in route
        ? String((route as { value: string }).value)
        : String(route);
    const method = init?.method ?? 'GET';
    if (url.includes('/rest/api/3/myself')) return makeJsonRes(200, { accountId: opts.accountId });
    if (url.includes('/rest/api/3/mypermissions')) {
      return makeJsonRes(200, {
        permissions: {
          BROWSE_PROJECTS: { havePermission: true },
          EDIT_ISSUES: { havePermission: true },
          ADMINISTER: { havePermission: true },
        },
      });
    }
    if (url.includes('/rest/api/3/permissions/project')) {
      return makeJsonRes(200, { projects: [{ key: 'OPS' }] });
    }
    if (url.endsWith('/rest/servicedeskapi/request') && method === 'POST') {
      const key = opts.jsmIssueKey ?? `OPS-TIDB-${seq++}`;
      createdIssues.push(key);
      return makeJsonRes(201, { issueKey: key });
    }
    if (url.includes('/rest/api/3/issue') && !url.includes('/properties/') && !url.includes('/comment') && method === 'POST') {
      const key = opts.jsmIssueKey ?? `OPS-TIDB-${seq++}`;
      createdIssues.push(key);
      return makeJsonRes(201, { key });
    }
    return makeJsonRes(200, {});
  };
  return {
    createdIssues,
    asUser: createFakeAsUserJiraPort(handler as Parameters<typeof createFakeAsUserJiraPort>[0]),
  };
}

async function main() {
  const host = process.env.TIDB_HOST ?? '127.0.0.1';
  const port = Number(process.env.TIDB_PORT ?? '4000');
  const user = process.env.TIDB_USER ?? 'root';
  const password = process.env.TIDB_PASSWORD ?? '';
  const database = process.env.TIDB_DATABASE ?? 'hotswap_ci';

  const t0 = Date.now();
  const adminConn = await mysql.createConnection({ host, port, user, password });
  let serverVersion: string;
  try {
    const [verRows] = await adminConn.query<RowDataPacket[]>('SELECT VERSION() AS v');
    serverVersion = String(verRows[0]?.v ?? 'unknown');
    await adminConn.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await adminConn.query(`CREATE DATABASE \`${database}\``);
  } finally {
    await adminConn.end();
  }

  const pool = mysql.createPool({
    host,
    port,
    user,
    password,
    database,
    connectionLimit: 16,
    waitForConnections: true,
  });

  const makeDb = (deadlineMs = 60_000) =>
    new DbClient({ driver: createRealTidbDriver(pool), deadlineMs });

  const prng = createXoshiro128StarStar(20261222);
  const kvs = createMemoryKvsPort();
  const kvsSigner = createKvsSigner(kvs);
  const custodySigner: CustodyRootSignerPort = kvsSigner;
  const realtime = new RealtimePublisher({
    publish: async () => ({ ok: true }),
    publishAgent: async () => ({ ok: true }),
  });
  const fakeQueue = { push: async () => ({ jobId: 'q-tidb-1' }) };

  try {
    // ── Probe 1: Full V000 + 41 V001 + 6 V002 + 3 V003 migrations + idempotent re-run ──
    const db1 = makeDb();
    const m1 = await ensureMigrationsLazy(db1, 'tidb-worker-1');
    assert.equal(m1.appliedTables, 50, 'Expected 41 V001 + 6 V002 + 3 V003 statements applied');
    assert.equal(m1.skippedBecauseLocked, false);

    // Idempotent second run (verifies TiDB 1060 Duplicate column handling on live V002/V003 ALTERs!)
    const m2 = await ensureMigrationsLazy(makeDb(), 'tidb-worker-2');
    assert.equal(m2.appliedTables, 50);

    const tables = await makeDb().query<Record<string, string>>('SHOW TABLES');
    assert.equal(tables.length, 45, `Expected exact 45 TiDB tables (41 V001 + 2 V002 + 2 V003), got ${tables.length}`);
    await ensureSchemaReady(makeDb(), kvs, 'tidb-worker-ready');
    // Verify V003 schema objects exist and accept TiDB strict inserts/rollups
    const nowInit = await makeDb().nowDbMs();
    await makeDb().execute(
      'INSERT INTO snapshot_chunk_log (snapshot_id, chunk_no, chunk_sha, row_count, received_at) VALUES (?, 1, ?, 1, ?) ON DUPLICATE KEY UPDATE row_count = VALUES(row_count)',
      ['01JTIDBPROBE00000000000001', 'a'.repeat(64), nowInit],
    );
    await makeDb().execute(
      'DELETE FROM snapshot_chunk_log WHERE snapshot_id = ? LIMIT 1',
      ['01JTIDBPROBE00000000000001'],
    );
    console.log(`[TiDB Probe 1/9] PASS — ${serverVersion}: 45 tables live & V002/V003 ALTER idempotency verified.`);

    // ── Probe 2: Real TiDB nowDbMs(), strict DDL width enforcement (1406), tuple-IN, DELETE LIMIT ──
    const db2 = makeDb();
    const nowDb = await db2.nowDbMs();
    assert.ok(nowDb > 1_700_000_000_000, `Invalid TiDB nowDbMs=${nowDb}`);

    // Strict DDL width enforcement: `KEY` expands to `VARCHAR(64)` — 80-char string MUST fail with TiDB 1406!
    let strictWidthRejected = false;
    try {
      await db2.execute(
        'INSERT INTO cage_ledger_head (cage_id, seq, head_hash, updated_at) VALUES (?, 0, ?, ?)',
        ['C'.repeat(80), '0'.repeat(64), nowDb],
      );
    } catch {
      strictWidthRejected = true;
    }
    assert.equal(strictWidthRejected, true, 'Real TiDB MUST reject over-length VARCHAR(64) write (errno 1406)');
    console.log(`[TiDB Probe 2/9] PASS — real NOW(3)=${nowDb}, strict VARCHAR truncation enforced.`);

    // ── Probe 3: Real seedDemoWorld('S') + Exact-Integer MCF planSwapWave + Dual Cert ──
    await saveAppConfigV1(kvs, {
      opsProjectKey: 'OPS',
      jsmAvailable: true,
      serviceDeskId: '2',
      waveRequestTypeId: '64',
    });
    await adminRotateSigningKey(
      { db: makeDb(), kvs, prng },
      { purpose: 'CUSTODY', actorAaid: 'admin-tidb', nowDbMs: nowDb },
    );
    const seedRes = await seedDemoWorld(
      { db: makeDb(), signer: custodySigner, realtime, prng },
      {
        seed: 20261222,
        profile: 'S',
        opsProjectKey: 'OPS',
        actorAaid: 'admin-tidb',
        remoteHandsAaids: ['rh-tidb-1'],
        nowDbMs: nowDb,
      },
    );
    assert.ok(seedRes.slotsSeeded > 0 && seedRes.serialsSeeded > 0);
    const custodyKeys = await listSigningKeys(makeDb(), 'CUSTODY');
    const pubKeyMap = new Map(custodyKeys.map((k) => [String(k.key_id), String(k.public_key_b64)]));

    const plan1 = await planSwapWave({ db: makeDb(), prng }, { createdBy: 'admin-tidb', nowDbMs: nowDb });
    assert.equal(plan1.certificate.verified, true);
    assert.equal(plan1.certificate.maxViolation, 0);
    const loadedCert = await loadVerifiedWaveCertJson(makeDb(), plan1.waveId);
    assert.equal(loadedCert.ok, true);
    console.log(
      `[TiDB Probe 3/9] PASS — seeded ${seedRes.slotsSeeded} slots / ${seedRes.serialsSeeded} serials & MCF wave ${plan1.waveId} (maxViolation=0).`,
    );

    // ── Probe 4: ARM-2 / AB-02 monotonic lease_epoch fences slow writer after reaper revocation ──
    const sparesSpcB = await makeDb().query<{ serial: string; version: number }>(
      "SELECT serial, version FROM serial_unit WHERE state = 'SPARE_AVAIL' AND location_ref = 'cage:SPC-B' ORDER BY serial ASC LIMIT 8",
    );
    assert.ok(sparesSpcB.length >= 7, 'Need >= 7 available spares in SPC-B');
    const slowSpare = sparesSpcB[0]!;
    const headBeforeSlow = await getCageLedgerHead(makeDb(), 'SPC-B');
    assert.ok(headBeforeSlow);
    const seqBeforeSlow = Number(headBeforeSlow.seq);
    const slowIntentId = generateUlid({ nowMs: () => nowDb + 10 }, prng);
    let observedEpoch = 0;

    let slowError: unknown = null;
    try {
      await executeCustodyMove(makeDb(60_000), {
        intentId: slowIntentId,
        kind: 'RESERVE',
        channel: 'MCP',
        actorAaid: 'slow-worker',
        waveId: plan1.waveId,
        items: [
          {
            serial: slowSpare.serial,
            expectedVersion: Number(slowSpare.version),
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: 'cage:SPC-B',
            toLoc: `resv:SPC-B:${plan1.waveId}`,
            eventType: 'RESERVE',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer: custodySigner,
        appendOptions: {
          onAfterHeadRead: async ({ leaseEpoch }) => {
            observedEpoch = leaseEpoch;
            const rDb = makeDb();
            const cur = await rDb.nowDbMs();
            // Age lease & intent in real TiDB so reaper revokes expired lease and bumps lease_epoch
            await rDb.execute(
              'UPDATE cage_ledger_head SET lease_until = ? WHERE cage_id = ? AND lease_owner = ?',
              [cur - 5_000, 'SPC-B', slowIntentId],
            );
            await rDb.execute(
              'UPDATE move_intent SET created_at = ? WHERE intent_id = ?',
              [cur - INTERACTIVE_LEASE_MS - 65_000, slowIntentId],
            );
            const sweep = await runReaperSweep(rDb, {
              reaperId: generateUlid({ nowMs: () => cur }, prng),
              signer: custodySigner,
            });
            assert.equal(sweep.intentsRolledBack, 1, 'Reaper must roll back stalled intent');
            const headAfter = await getCageLedgerHead(makeDb(), 'SPC-B');
            assert.equal(headAfter?.lease_owner, null);
            assert.equal(Number(headAfter?.lease_epoch), observedEpoch + 1, 'Reaper must bump lease_epoch');
          },
        },
      });
    } catch (err) {
      slowError = err;
    }
    assert.ok(slowError instanceof HotswapError && slowError.code === 'E_LEASE_LOST', `Expected E_LEASE_LOST, got ${String(slowError)}`);
    assert.equal(Number((await getCageLedgerHead(makeDb(), 'SPC-B'))?.seq), seqBeforeSlow);
    assert.equal((await getSerialUnit(makeDb(), slowSpare.serial))?.state, 'SPARE_AVAIL');
    console.log(`[TiDB Probe 4/9] PASS — ARM-2 AB-02 epoch fence (epoch ${observedEpoch} -> ${observedEpoch + 1}) blocked slow writer with E_LEASE_LOST.`);

    // ── Probe 5: ARM-2 TRUE 6-way concurrent multi-connection contention on same cage shard (SPC-B) ──
    const parallelSpares = sparesSpcB.slice(1, 7);
    const parallelResults = await Promise.all(
      parallelSpares.map((sp, idx) =>
        executeCustodyMove(makeDb(60_000), {
          intentId: generateUlid({ nowMs: () => nowDb + 100 + idx }, prng),
          kind: 'RESERVE',
          channel: 'UI',
          actorAaid: `parallel-worker-${idx}`,
          waveId: plan1.waveId,
          items: [
            {
              serial: sp.serial,
              expectedVersion: Number(sp.version),
              fromState: 'SPARE_AVAIL',
              toState: 'RESERVED',
              fromLoc: 'cage:SPC-B',
              toLoc: `resv:SPC-B:${plan1.waveId}`,
              eventType: 'RESERVE',
            },
          ],
          routingContext: { homeCageOfSlot: () => undefined },
          signer: custodySigner,
        }),
      ),
    );
    const seqSet = new Set(parallelResults.map((r) => r.seq));
    assert.equal(seqSet.size, 6, 'All 6 concurrent TiDB writers must acquire distinct monotonic seqs');

    // Release all 6 back to SPARE_AVAIL cleanly & verify cryptographic custody chain on REAL TiDB
    for (let i = 0; i < parallelSpares.length; i++) {
      const sp = (await getSerialUnit(makeDb(), parallelSpares[i]!.serial))!;
      await executeCustodyMove(makeDb(), {
        intentId: generateUlid({ nowMs: () => nowDb + 200 + i }, prng),
        kind: 'RELEASE',
        channel: 'UI',
        actorAaid: 'admin-tidb',
        waveId: plan1.waveId,
        items: [
          {
            serial: sp.serial,
            expectedVersion: Number(sp.version),
            fromState: 'RESERVED',
            toState: 'SPARE_AVAIL',
            fromLoc: sp.location_ref,
            toLoc: 'cage:SPC-B',
            eventType: 'RELEASE',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer: custodySigner,
      });
    }
    const spcBHead = (await getCageLedgerHead(makeDb(), 'SPC-B'))!;
    const { legs: spcBLegs } = await listAllCanonicalLegsForCage(makeDb(), 'SPC-B', 0, Number(spcBHead.seq));
    const chainCheck = verifyCageChain({
      legs: spcBLegs,
      head: {
        cageId: 'SPC-B',
        seq: Number(spcBHead.seq),
        headHash: String(spcBHead.head_hash),
        headIntentId: spcBHead.head_intent_id ? String(spcBHead.head_intent_id) : null,
        signedRootB64: spcBHead.signed_root_b64 ? String(spcBHead.signed_root_b64) : null,
        sigKeyId: spcBHead.sig_key_id ? String(spcBHead.sig_key_id) : null,
        prunedThroughSeq: Number(spcBHead.pruned_through_seq),
        prunedAnchorHash: spcBHead.pruned_anchor_hash ? String(spcBHead.pruned_anchor_hash) : null,
        prunedSealId: spcBHead.pruned_seal_id ? String(spcBHead.pruned_seal_id) : null,
      },
      publicKeysById: pubKeyMap,
      verifyPort: { ed25519Verify: verifyEd25519 },
    });
    assert.equal(chainCheck.ok, true, `Chain verification failed on real TiDB: ${JSON.stringify(chainCheck.issues)}`);
    assert.equal(chainCheck.rootSignatureStatus, 'VALID');
    console.log(`[TiDB Probe 5/9] PASS — 6-way true concurrent TiDB contention linearized (seq=${spcBHead.seq}, Ed25519 chain VALID).`);

    // ── Probe 6: ARM-2 / AGY-B B2 Crash-after-A5 complete roll-forward (M4 + M5 -> VERIFIED) ──
    const jiraAdmin = makeFakeJira({ accountId: 'admin-tidb' });
    const committed1 = await commitWave(
      { db: makeDb(), jiraAsUser: jiraAdmin.asUser, kvs, signer: custodySigner, mcpQueue: fakeQueue, prng },
      {
        waveId: plan1.waveId,
        planDigest: plan1.planDigest,
        actorAaid: 'admin-tidb',
        channel: 'UI',
        idempotencyKey: 'tidb-commit-1',
      },
    );
    assert.equal(committed1.status, 'ACTIVE');

    // Complete all assignments normally EXCEPT the last one, where we inject crashAfterStep: 'A5'!
    const assignedRows = await makeDb().query<{
      slot_path: string;
      pulled_serial_expected: string | null;
      assigned_serial: string | null;
      assign_kind: string;
    }>(
      "SELECT slot_path, pulled_serial_expected, assigned_serial, assign_kind FROM swap_assignment WHERE wave_id = ? AND scan_state = 'RESERVED' ORDER BY slot_path ASC",
      [plan1.waveId],
    );
    assert.ok(assignedRows.length > 0);
    for (let i = 0; i < assignedRows.length; i++) {
      const a = assignedRows[i]!;
      const isLast = i === assignedRows.length - 1;
      const submitPromise = submitPortalScan(
        { db: makeDb(), signer: custodySigner, mcpQueue: fakeQueue, prng, ...(isLast ? { crashAfterStep: 'A5' as const } : {}) },
        {
          waveId: plan1.waveId,
          actorAaid: 'rh-tidb-1',
          channel: 'PORTAL',
          submission: {
            slotPath: a.slot_path,
            pulledSerial: String(a.pulled_serial_expected),
            installedSerial: String(a.assigned_serial),
            powerOn: 'OK',
            clientRequestId: `tidb-scan-${i}`,
          },
        },
      );
      if (isLast) {
        let crashed = false;
        try {
          await submitPromise;
        } catch (err) {
          crashed = err instanceof Error && err.message.includes('Injected crash after P-APPEND A5');
        }
        assert.equal(crashed, true, 'Expected injected crash after A5');
      } else {
        await submitPromise;
      }
    }

    assert.equal((await getWaveById(makeDb(), plan1.waveId))?.status, 'ACTIVE');
    // Age the crashed STARTED intent past 60s and run real reaper on TiDB
    const nowAfterCrash = await makeDb().nowDbMs();
    await makeDb().execute(
      "UPDATE move_intent SET created_at = ? WHERE wave_id = ? AND status = 'STARTED'",
      [nowAfterCrash - 120_000, plan1.waveId],
    );
    const rfSweep = await runReaperSweep(makeDb(), {
      reaperId: generateUlid({ nowMs: () => nowAfterCrash }, prng),
      signer: custodySigner,
    });
    assert.equal(rfSweep.intentsRolledForward, 1, 'Reaper must roll forward M4+M5 for crashed A5 intent');
    const lastSlot = assignedRows[assignedRows.length - 1]!;
    assert.equal((await getSlotByPath(makeDb(), lastSlot.slot_path))?.slot_state, 'HEALTHY');
    assert.equal((await getSerialUnit(makeDb(), String(lastSlot.assigned_serial)))?.state, 'INSTALLED');
    assert.equal((await getWaveById(makeDb(), plan1.waveId))?.status, 'VERIFIED');
    console.log(`[TiDB Probe 6/9] PASS — ARM-2 AGY-B B2 crash-after-A5 rolled forward M4+M5 completely on real TiDB -> wave VERIFIED.`);

    // ── Probe 7: ARM-3 stale version retry & ARM-4 commit lease + JQL dedupe + cancelWave fence ──
    const healthySlots = await makeDb().query<{ slot_path: string }>(
      "SELECT slot_path FROM topo_slot WHERE slot_state = 'HEALTHY' AND claim_wave_id IS NULL ORDER BY slot_path ASC LIMIT 2",
    );
    assert.equal(healthySlots.length, 2);
    await makeDb().execute(
      "UPDATE topo_slot SET slot_state = 'FAULTED', updated_at = ? WHERE slot_path = ?",
      [await makeDb().nowDbMs(), healthySlots[0]!.slot_path],
    );
    const plan2 = await planSwapWave({ db: makeDb(), prng }, { createdBy: 'admin-tidb' });
    const nowP7 = await makeDb().nowDbMs();
    // Simulate active commit lease held by another worker
    await makeDb().execute(
      "UPDATE swap_wave SET status = 'COMMITTING', commit_lease_owner = '01JTIDBOTHER00000000000001', commit_lease_until = ?, commit_lease_epoch = 1 WHERE wave_id = ?",
      [nowP7 + 60_000, plan2.waveId],
    );
    let createCalls = 0;
    const jiraDedup = createFakeAsUserJiraPort(async (r, init) => {
      const u = (r as { value?: string }).value ?? '';
      if (u.includes('/rest/api/3/search/jql')) {
        return makeJsonRes(200, { issues: [{ key: 'OPS-TIDB-DEDUP-7', fields: { labels: ['hotswap-wave'] } }] });
      }
      if (u.includes('/rest/servicedeskapi/request') && init?.method === 'POST') {
        createCalls++;
        return makeJsonRes(201, { issueKey: 'OPS-DUP-BAD' });
      }
      return makeJsonRes(200, {});
    });
    let busyErr: unknown = null;
    try {
      await commitWave(
        { db: makeDb(), jiraAsUser: jiraDedup, kvs, signer: custodySigner, mcpQueue: fakeQueue, prng },
        { waveId: plan2.waveId, planDigest: plan2.planDigest, actorAaid: 'admin-tidb', channel: 'UI', idempotencyKey: 'tidb-busy' },
      );
    } catch (e) {
      busyErr = e;
    }
    assert.ok(busyErr instanceof HotswapError && busyErr.code === 'E_CONFLICT_BUSY' && busyErr.retryable);
    // Expire commit lease -> resume dedupes ticket via JQL (0 duplicate tickets created)
    await makeDb().execute('UPDATE swap_wave SET commit_lease_until = ? WHERE wave_id = ?', [nowP7 - 1_000, plan2.waveId]);
    const resumed2 = await commitWave(
      { db: makeDb(), jiraAsUser: jiraDedup, kvs, signer: custodySigner, mcpQueue: fakeQueue, prng },
      { waveId: plan2.waveId, planDigest: plan2.planDigest, actorAaid: 'admin-tidb', channel: 'UI', idempotencyKey: 'tidb-resume' },
    );
    assert.equal(resumed2.status, 'ACTIVE');
    assert.equal(resumed2.jiraIssueKey, 'OPS-TIDB-DEDUP-7');
    assert.equal(createCalls, 0);

    // Verify ARM-3 stale knownVersion retry on tryTransitionWaveToVerified
    await makeDb().execute(
      "UPDATE swap_assignment SET scan_state = 'VERIFIED', version = version + 1 WHERE wave_id = ?",
      [plan2.waveId],
    );
    const tr = await tryTransitionWaveToVerified(makeDb(), plan2.waveId, { knownVersion: 0 });
    assert.equal(tr.transitioned, true, 'ARM-3 stale knownVersion must retry and transition ACTIVE -> VERIFIED');
    assert.equal((await getWaveById(makeDb(), plan2.waveId))?.status, 'VERIFIED');
    console.log(`[TiDB Probe 7/9] PASS — ARM-3 stale version retry & ARM-4 commit lease + JQL dedupe verified on real TiDB.`);

    // ── Probe 8: ARM-11 P-MOVE client_request_id canonical payload digest binding ──
    const availForIdem = await makeDb().query<{ serial: string; version: number }>(
      "SELECT serial, version FROM serial_unit WHERE state = 'SPARE_AVAIL' AND location_ref = 'cage:SPC-B' LIMIT 2",
    );
    assert.equal(availForIdem.length, 2);
    const idemItem = {
      serial: availForIdem[0]!.serial,
      expectedVersion: Number(availForIdem[0]!.version),
      fromState: 'SPARE_AVAIL' as const,
      toState: 'RESERVED' as const,
      fromLoc: 'cage:SPC-B',
      toLoc: `resv:SPC-B:${plan2.waveId}`,
      eventType: 'RESERVE' as const,
    };
    const mFirst = await executeCustodyMove(makeDb(), {
      intentId: generateUlid({ nowMs: () => nowP7 + 500 }, prng),
      kind: 'RESERVE',
      channel: 'MCP',
      actorAaid: 'admin-tidb',
      waveId: plan2.waveId,
      clientRequestId: 'tidb-idem-bind-1',
      items: [idemItem],
      routingContext: { homeCageOfSlot: () => undefined },
      signer: custodySigner,
    });
    const mReplaySame = await executeCustodyMove(makeDb(), {
      intentId: generateUlid({ nowMs: () => nowP7 + 501 }, prng),
      kind: 'RESERVE',
      channel: 'MCP',
      actorAaid: 'admin-tidb',
      waveId: plan2.waveId,
      clientRequestId: 'tidb-idem-bind-1',
      items: [idemItem],
      routingContext: { homeCageOfSlot: () => undefined },
      signer: custodySigner,
    });
    assert.equal(mReplaySame.replayed, true);
    assert.equal(mReplaySame.seq, mFirst.seq);

    let mismatchErr: unknown = null;
    try {
      await executeCustodyMove(makeDb(), {
        intentId: generateUlid({ nowMs: () => nowP7 + 502 }, prng),
        kind: 'RESERVE',
        channel: 'MCP',
        actorAaid: 'admin-tidb',
        waveId: plan2.waveId,
        clientRequestId: 'tidb-idem-bind-1',
        items: [{ ...idemItem, serial: availForIdem[1]!.serial }],
        routingContext: { homeCageOfSlot: () => undefined },
        signer: custodySigner,
      });
    } catch (e) {
      mismatchErr = e;
    }
    assert.ok(mismatchErr instanceof HotswapError && mismatchErr.code === 'E_CONFLICT_CAS');
    // Release spare back so fleet stays clean
    const movedSp = (await getSerialUnit(makeDb(), availForIdem[0]!.serial))!;
    await executeCustodyMove(makeDb(), {
      intentId: generateUlid({ nowMs: () => nowP7 + 503 }, prng),
      kind: 'RELEASE',
      channel: 'UI',
      actorAaid: 'admin-tidb',
      waveId: plan2.waveId,
      items: [
        {
          serial: movedSp.serial,
          expectedVersion: Number(movedSp.version),
          fromState: 'RESERVED',
          toState: 'SPARE_AVAIL',
          fromLoc: movedSp.location_ref,
          toLoc: 'cage:SPC-B',
          eventType: 'RELEASE',
        },
      ],
      routingContext: { homeCageOfSlot: () => undefined },
      signer: custodySigner,
    });
    console.log(`[TiDB Probe 8/9] PASS — ARM-11 client_request_id canonical payload-digest binding verified on real TiDB.`);

    // ── Probe 9: X8 Proof-Carrying MCP, Two-Person Rule, Selective Disclosure Merkle Proof & Signed Receipt Chain ──
    await makeDb().execute(
      "UPDATE topo_slot SET slot_state = 'FAULTED', updated_at = ? WHERE slot_path = ?",
      [await makeDb().nowDbMs(), healthySlots[1]!.slot_path],
    );
    const agentJira = makeFakeJira({ accountId: 'agent-tidb-claude', jsmIssueKey: 'OPS-HOLD-TIDB' });
    const captainJira = makeFakeJira({ accountId: 'captain-tidb-human' });
    const mkMcpDeps = (jira: ReturnType<typeof makeFakeJira>['asUser']) => ({
      db: makeDb(),
      jira,
      kvs,
      signer: kvsSigner,
      realtime,
      prng,
      nowMs: () => Date.now(),
      mcpQueue: { push: async () => ({ jobId: 'q-tidb-1' }) },
    });

    const mcpPlan = await mcpPlanWave({}, mkMcpDeps(agentJira.asUser));
    assert.equal(mcpPlan.ok, true);
    if (!mcpPlan.ok) throw new Error('mcpPlan failed');
    assert.equal(mcpPlan.proof?.kind, 'DUAL_CERTIFICATE');
    assert.equal(mcpPlan.receipt?.domain, 'HOTSWAP-AGENT-RECEIPT-v1');
    assert.ok(mcpPlan.receipt?.sigB64);

    const wId3 = String(mcpPlan.data.waveId);
    const pd3 = String(mcpPlan.data.planDigest);
    const holdRes = await mcpRequestDispatch({ waveId: wId3, planDigest: pd3, holdMinutes: 15 }, mkMcpDeps(agentJira.asUser));
    assert.equal(holdRes.ok, true);
    if (!holdRes.ok) throw new Error('request-dispatch failed');
    assert.equal(holdRes.data.mode, 'HOLD_PENDING_APPROVAL');
    const approvalId = holdRes.data.approvalId;

    // Self-approval blocked (`I-MCP-1` Two-Person Rule)
    let selfRejected = false;
    try {
      await approveDispatchHold(
        { db: makeDb(), jiraAsUser: agentJira.asUser, kvs, signer: custodySigner, realtime, mcpQueue: fakeQueue, prng },
        { approvalId, approverAaid: 'agent-tidb-claude' },
      );
    } catch (e) {
      selfRejected = e instanceof HotswapError && e.code === 'E_APPROVAL_REQUIRED';
    }
    assert.equal(selfRejected, true, 'Same actor must not self-approve');

    // Distinct human approves -> HOLD -> RESERVED + ACTIVE reusing OPS-HOLD-TIDB
    const approved = await approveDispatchHold(
      { db: makeDb(), jiraAsUser: captainJira.asUser, kvs, signer: custodySigner, realtime, mcpQueue: fakeQueue, prng },
      { approvalId, approverAaid: 'captain-tidb-human', reason: 'Verified on Real TiDB 7.5' },
    );
    assert.equal(approved.status, 'APPROVED');
    assert.equal(approved.commitResult?.status, 'ACTIVE');
    assert.equal(approved.commitResult?.jiraIssueKey, 'OPS-HOLD-TIDB');
    assert.equal(captainJira.createdIssues.length, 0);

    // Cancel wave3 cleanly to verify ARM-4 cancelWave on real TiDB too
    const cancelled = await cancelWave(
      { db: makeDb(), signer: custodySigner, prng },
      { waveId: wId3, actorAaid: 'captain-tidb-human', channel: 'UI' },
    );
    assert.equal(cancelled.status, 'CANCELLED');

    // Verify Selective Disclosure Merkle Proof + Signed Receipt Chain on real TiDB
    const proved = await mcpProveSerial({ serial: slowSpare.serial, cageId: 'SPC-B' }, mkMcpDeps(agentJira.asUser));
    assert.equal(proved.ok, true);
    if (!proved.ok) throw new Error('prove-serial failed');
    assert.equal(proved.data.allProofsVerified, true);
    assert.equal(proved.data.anchorSignatureStatus, 'VALID');

    const verifiedRec = await mcpVerifyReceipt(
      { receiptId: holdRes.receipt!.receiptId },
      mkMcpDeps(agentJira.asUser),
    );
    assert.equal(verifiedRec.ok, true);
    if (!verifiedRec.ok) throw new Error('verify-receipt failed');
    assert.equal(verifiedRec.data.valid, true);
    assert.equal(verifiedRec.data.signatureStatus, 'VALID');
    assert.equal(verifiedRec.data.chainLinkValid, true);
    console.log(`[TiDB Probe 9/9] PASS — X8 Two-Person Rule, Selective Disclosure Merkle Proof, & Ed25519 Receipt Chain verified on real TiDB.`);

    console.log(
      `\n[ARM-1 Real TiDB Lane] ALL 9/9 PROBES PASSED on ${serverVersion} (${host}:${port}/${database}) in ${Date.now() - t0} ms.`,
    );
  } finally {
    await pool.end();
  }
}

void main().catch((err) => {
  console.error('[ARM-1 Real TiDB Lane] FAIL:', err);
  process.exit(1);
});
