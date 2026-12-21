/**
 * WP-14 Cross-Language TypeScript <-> Python Cryptographic Parity & End-to-End CLI Tests (`T-CLI-01..12`, `L-10`, `L-15`).
 *
 * ZERO mocked cryptography:
 * 1. Seeds real 41-table TiDB/SQLite DB with real Node.js `Ed25519` keys.
 * 2. Executes `EPOCH` seal #1 -> `exportSealedCustodyBundle` -> `P-PRUNE` prefix compaction -> new custody moves ->
 *    `EPOCH` seal #2 -> `exportSealedCustodyBundle` #2.
 * 3. Spawns the real Python `netbox-sync-agent verify-chain` CLI subprocess to verify BOTH stitched TypeScript-signed
 *    exports byte-for-byte via PyNaCl + Python JCS + Python Merkle + `LP(channel)` hashing!
 * 4. Publishes a real TypeScript-signed NetBox bridge bundle (`publishPropertiesForIssue`) and verifies it in Python
 *    (`verify_and_assemble_patch_bundle`), proving RFC 8785 JCS + Ed25519 cross-language parity!
 * 5. Signs real HMAC webtrigger headers in Python (`build_webtrigger_headers`) and feeds them directly into TypeScript
 *    `handleTelemetryIngest` & `handleNetboxAck`, proving byte-identical HMAC-SHA256 + `SNAPSHOT_COMMIT` `contentSha` parity!
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createXoshiro128StarStar } from '../../src/core/prng';
import {
  HEADER_PROP_KEY,
  publishPropertiesForIssue,
} from '../../src/app/bridge/bridgeService';
import {
  createEpochSealForCage,
  exportSealedCustodyBundle,
} from '../../src/app/custody/custodyQueryService';
import { planSwapWave } from '../../src/app/planning/wavePlanService';
import { submitPortalScan } from '../../src/app/portal/portalCutSheetService';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { adminRotateHmacKey, adminRotateSigningKey } from '../../src/app/setup/setupService';
import { commitWave } from '../../src/app/waves/waveCommitService';
import { pruneCustodyPrefix } from '../../src/db/prune';
import { verifyEd25519 } from '../../src/platform/crypto';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import { createKvsSigner, createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { createQueuePort } from '../../src/platform/queue';
import { RealtimePublisher } from '../../src/platform/realtime';
import { handleNetboxAck, handleTelemetryIngest } from '../../src/triggers/webtrigger';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

const COMPANION_ROOT = path.resolve(process.cwd(), 'companion', 'netbox-sync-agent');

function toMultiHeaders(h: Record<string, string>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, [v]]));
}

function runPython(args: string[]): string {
  return execFileSync('python', args, {
    cwd: COMPANION_ROOT,
    env: {
      ...process.env,
      PYTHONPATH: COMPANION_ROOT,
      PYTHONIOENCODING: 'utf-8',
    },
    encoding: 'utf8',
  });
}

describe('WP-14 Cross-Language TypeScript <-> Python Cryptographic & CLI Parity (T-CLI-01..12)', () => {
  it('verifies TypeScript-generated stitched pruned custody exports, NetBox Ed25519 bridge bundles, and Python HMAC webtrigger payloads end-to-end', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotswap-wp14-'));
    try {
      const now = 1_766_800_000_000;
      const harness = createTidbTestHarness({ initialNowMs: now });
      const db = harness.createClient();
      const kvs = createMemoryKvsPort();
      const signer = createKvsSigner(kvs);
      const rng = createXoshiro128StarStar(7777);
      const prng = { nextU32: () => rng.nextU32() };
      const realtime = new RealtimePublisher({ publish: async () => ({ ok: true }) }, () => now);
      const mcpQueued: unknown[] = [];
      const mcpQueue = {
        async push(ev: unknown) {
          mcpQueued.push(ev);
          return { jobId: `mq-${mcpQueued.length}` };
        },
      };
      const propsStore = new Map<string, unknown>();

      await saveAppConfigV1(kvs, { opsProjectKey: 'ITO', jsmAvailable: true });
      const cusKey = await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin-1', nowDbMs: now });
      const brgKey = await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin-1', nowDbMs: now });
      const hmacKey = await adminRotateHmacKey({ db, kvs, prng }, { actorAaid: 'admin-1', nowDbMs: now });

      const jiraHandler = async (pathObj: unknown, init?: { method?: string; body?: string }) => {
        const url =
          typeof pathObj === 'object' && pathObj !== null && 'value' in pathObj
            ? String((pathObj as { value: string }).value)
            : String(pathObj);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST' && (url.includes('/rest/servicedeskapi/request') || url.includes('/rest/api/3/issue'))) {
          return { ok: true, status: 201, json: async () => ({ issueKey: 'ITO-701', key: 'ITO-701' }), text: async () => '{"key":"ITO-701"}' };
        }
        const m = /\/rest\/api\/3\/issue\/([^/]+)\/properties\/([^?]+)/.exec(url);
        if (m) {
          const pk = `${m[1]}:${m[2]}`;
          if (method === 'PUT') {
            propsStore.set(pk, JSON.parse(init?.body ?? '{}'));
            return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
          }
          if (method === 'GET') {
            const v = propsStore.get(pk);
            if (v === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
            return { ok: true, status: 200, json: async () => ({ value: v }), text: async () => JSON.stringify({ value: v }) };
          }
          if (method === 'DELETE') {
            propsStore.delete(pk);
            return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
          }
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
      };
      const fakeJira = createFakeAsUserJiraPort(jiraHandler as Parameters<typeof createFakeAsUserJiraPort>[0]);

      await seedDemoWorld(
        { db, signer, realtime, prng },
        { seed: 20261222, profile: 'S', opsProjectKey: 'ITO', actorAaid: 'admin-1', nowDbMs: now },
      );

      // 1. Pick a faulted slot on a known cage, plan + commit wave, seal EPOCH #1, export #1
      const faultedRow = (
        await db.query<{ slot_path: string; home_cage_id: string }>(
          "SELECT slot_path, home_cage_id FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 1",
        )
      )[0]!;
      const cageId = faultedRow.home_cage_id;
      const plan = await planSwapWave({ db, realtime, prng }, { scopePath: faultedRow.slot_path, createdBy: 'admin-1', nowDbMs: now });
      await commitWave(
        { db, jiraAsUser: fakeJira, kvs, signer, realtime, mcpQueue, prng },
        { waveId: plan.waveId, planDigest: plan.planDigest, actorAaid: 'admin-1', channel: 'UI', nowDbMs: now },
      );

      const seal1 = await createEpochSealForCage(db, signer, { cageId, prng, nowDbMs: now + 1000 });
      expect(seal1).toBeTruthy();
      const export1 = await exportSealedCustodyBundle(db, { cageId, nowDbMs: now + 2000 });
      const exp1Path = path.join(tmpDir, 'export1.json');
      fs.writeFileSync(exp1Path, export1.bundleJson, 'utf8');

      // 2. Append another custody block (portal scan -> SWAP + VERIFIED + NetBox delta), then P-PRUNE through seal1.toSeq!
      const assign = (
        await db.query<{ pulled_serial_expected: string | null; assigned_serial: string | null }>(
          'SELECT pulled_serial_expected, assigned_serial FROM swap_assignment WHERE wave_id = ? AND slot_path = ? LIMIT 1',
          [plan.waveId, faultedRow.slot_path],
        )
      )[0]!;
      await submitPortalScan(
        { db, signer, realtime, mcpQueue, prng },
        {
          waveId: plan.waveId,
          submission: {
            slotPath: faultedRow.slot_path,
            ...(assign.pulled_serial_expected ? { pulledSerial: assign.pulled_serial_expected } : {}),
            installedSerial: assign.assigned_serial!,
            powerOn: 'OK',
            clientRequestId: 'wp14-scan-1',
          },
          actorAaid: 'rh-1',
          channel: 'PORTAL',
          nowDbMs: now + 5_000,
        },
      );

      // Verify P-PRUNE G5 blocks while wave is still VERIFIED (open), then close the wave and prune through seal1.toSeq!
      harness.clock.setMs(now + 10_000);
      const blockedPrune = await pruneCustodyPrefix(db, {
        cageId,
        toSeq: seal1!.toSeq,
        actorAaid: 'admin-1',
        auditId: '01HWP14PRUNEBLOCK000000001',
        verifyPort: { ed25519Verify: verifyEd25519 },
        adminExplicit: true,
        minRetentionDays: 0,
      });
      expect(blockedPrune.pruned).toBe(false);
      expect(blockedPrune.guardFailed).toBe('G5');

      await db.execute("UPDATE swap_wave SET status = 'CLOSED', updated_at = ? WHERE wave_id = ?", [
        now + 9_000,
        plan.waveId,
      ]);

      const pruneRes = await pruneCustodyPrefix(db, {
        cageId,
        toSeq: seal1!.toSeq,
        actorAaid: 'admin-1',
        auditId: '01HWP14PRUNEOKEY0000000002',
        verifyPort: { ed25519Verify: verifyEd25519 },
        adminExplicit: true,
        minRetentionDays: 0,
      });
      expect(pruneRes.pruned).toBe(true);
      expect(pruneRes.rowsDeleted).toBeGreaterThan(0);

      // Seal EPOCH #2 & export #2 (post-prune!)
      const seal2 = await createEpochSealForCage(db, signer, { cageId, prng, nowDbMs: now + 12_000 });
      expect(seal2).toBeTruthy();
      const export2 = await exportSealedCustodyBundle(db, { cageId, nowDbMs: now + 13_000 });
      const exp2Path = path.join(tmpDir, 'export2.json');
      fs.writeFileSync(exp2Path, export2.bundleJson, 'utf8');

      // 3. Invoke real Python `netbox-sync-agent verify-chain` over BOTH stitched TS exports!
      const statePath = path.join(tmpDir, 'state.json');
      const verifyOut = runPython([
        '-m',
        'hotswap_sync.cli',
        'verify-chain',
        '--export',
        exp1Path,
        '--export',
        exp2Path,
        '--pubkey',
        `${cusKey.keyId}=${cusKey.publicKeySpkiB64Url}`,
        '--state-path',
        statePath,
      ]);
      expect(verifyOut).toContain(`CHAIN VALID [${cageId}]`);
      expect(verifyOut).toContain('exports=2');
      expect(verifyOut).toContain('seams=1');
      expect(verifyOut).toContain('root_sig=VALID');

      // 4. Publish real TypeScript-signed NetBox bridge bundle & verify with Python PyNaCl + Python JCS!
      const pubRes = await publishPropertiesForIssue({
        db,
        jiraPort: fakeJira,
        signer,
        issueKey: 'ITO-701',
        workerOwnerId: 'wp14-bridge-worker',
        nowDbMs: now + 15_000,
      });
      expect(pubRes.bundleParts).toBeGreaterThanOrEqual(1);

      const bridgeFixture = {
        issueKey: 'ITO-701',
        header: propsStore.get(`ITO-701:${HEADER_PROP_KEY}`),
        parts: Array.from({ length: pubRes.bundleParts }, (_, i) =>
          propsStore.get(`ITO-701:hotswap_dcim_patches_${String(i + 1).padStart(2, '0')}`),
        ),
        pubkeys: { [brgKey.keyId]: brgKey.publicKeySpkiB64Url },
      };
      const bridgeFixturePath = path.join(tmpDir, 'bridge_bundle.json');
      fs.writeFileSync(bridgeFixturePath, JSON.stringify(bridgeFixture), 'utf8');

      const pyBridgeOut = runPython([
        '-c',
        `import json, sys; from pathlib import Path; from hotswap_sync.models import HotswapDcimHeaderV1, HotswapDcimPatchPartV1; from hotswap_sync.bridge_client import verify_and_assemble_patch_bundle; d = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8')); b = verify_and_assemble_patch_bundle(issue_key=d['issueKey'], header=HotswapDcimHeaderV1.model_validate(d['header']), parts=[HotswapDcimPatchPartV1.model_validate(p) for p in d['parts']], bridge_pubkeys=d['pubkeys']); print(json.dumps({'ok': True, 'count': len(b.deltas), 'sha': b.bundle_sha256}))`,
        bridgeFixturePath,
      ]);
      const pyBridgeParsed = JSON.parse(pyBridgeOut) as { ok: boolean; count: number; sha: string };
      expect(pyBridgeParsed.ok).toBe(true);
      expect(pyBridgeParsed.count).toBeGreaterThanOrEqual(1);
      expect(pyBridgeParsed.sha).toBe(pubRes.bundleSha256);

      // 5. Python signs Webtrigger HMAC for `SIGNALS` & `AckV1`, and TypeScript `handleTelemetryIngest` / `handleNetboxAck` ACCEPTS them!
      const deltaRow = (
        await db.query<{ delta_id: string }>('SELECT delta_id FROM netbox_delta WHERE jira_issue_key = ? LIMIT 1', ['ITO-701'])
      )[0]!;
      const pySignOut = runPython([
        '-c',
        `import json, sys; from hotswap_sync.crypto import build_webtrigger_headers, generate_nonce, TELEMETRY_TRIGGER_KEY, NETBOX_ACK_TRIGGER_KEY; from hotswap_sync.jcs import canonicalize_json; secret, key_id, ts, slot_path, cage_id, delta_id = sys.argv[1:7]; sig_body = canonicalize_json({'type': 'SIGNALS', 'v': 1, 'events': [{'slotPath': slot_path, 'xidCode': 79, 'signalCode': 'XID:79', 'observedAt': int(ts)*1000, 'rawExcerpt': 'NVRM: Xid 79 from Python'}]}); ack_body = canonicalize_json({'v': 1, 'runnerId': 'py-runner', 'cageId': cage_id, 'results': [{'deltaId': delta_id, 'outcome': 'ACKED', 'appliedAt': int(ts)*1000}], 'witnessed': []}); print(json.dumps({'sigHeaders': build_webtrigger_headers(secret, key_id=key_id, timestamp_sec=int(ts), nonce=generate_nonce(), trigger_key=TELEMETRY_TRIGGER_KEY, raw_body=sig_body), 'sigBody': sig_body, 'ackHeaders': build_webtrigger_headers(secret, key_id=key_id, timestamp_sec=int(ts), nonce=generate_nonce(), trigger_key=NETBOX_ACK_TRIGGER_KEY, raw_body=ack_body), 'ackBody': ack_body}))`,
        hmacKey.secretOnce,
        hmacKey.keyId,
        String(Math.floor(now / 1000)),
        faultedRow.slot_path,
        cageId,
        deltaRow.delta_id,
      ]);
      const pySigned = JSON.parse(pySignOut) as {
        sigHeaders: Record<string, string>;
        sigBody: string;
        ackHeaders: Record<string, string>;
        ackBody: string;
      };
      const queued: unknown[] = [];
      const queue = createQueuePort({
        async push(ev) {
          queued.push(ev);
          return { jobId: `j-${queued.length}` };
        },
      });

      const ingRes = await handleTelemetryIngest(
        { body: pySigned.sigBody, headers: toMultiHeaders(pySigned.sigHeaders) },
        { db, kvs, queue, prng, nowMs: () => now },
      );
      expect(ingRes.outputKey).toBe('accepted');

      const ackRes = await handleNetboxAck(
        { body: pySigned.ackBody, headers: toMultiHeaders(pySigned.ackHeaders) },
        { db, kvs, queue, prng, nowMs: () => now },
      );
      expect(ackRes.outputKey).toBe('acked');

      // 6. Python `push_snapshot_rows` (SNAPSHOT_BEGIN -> CHUNK -> COMMIT) parity with TS `handleTelemetryIngest` contentSha!
      const pySnapOut = runPython([
        '-c',
        `import json, os, sys, httpx
from hotswap_sync.config import AgentConfig, ForgeConfig
from hotswap_sync.ingest import push_snapshot_rows
secret, key_id, ts, slot_a, slot_b = sys.argv[1:6]
os.environ['WP14_HMAC'] = secret
captured = []
def handler(req: httpx.Request) -> httpx.Response:
    captured.append({'headers': dict(req.headers), 'body': req.content.decode('utf-8')})
    return httpx.Response(202, json={'status': 'accepted'})
cfg = AgentConfig(forge=ForgeConfig(ingest_url='https://wt.local/ingest', hmac_key_id=key_id, hmac_secret_env='WP14_HMAC'))
with httpx.Client(transport=httpx.MockTransport(handler)) as cli:
    res = push_snapshot_rows(cfg, kind='NETBOX', rows=[
        {'slotPath': slot_b, 'serial': 'SN-B-002', 'extId': 202, 'extSelector': 'devB:GPU2'},
        {'slotPath': slot_a, 'serial': 'SN-A-001', 'extId': 101, 'extSelector': 'devA:GPU1'},
    ], chunk_size=1, http_client=cli, now_sec_fn=lambda: int(ts))
print(json.dumps({'res': res, 'requests': captured}))`,
        hmacKey.secretOnce,
        hmacKey.keyId,
        String(Math.floor(now / 1000)),
        'H1.C1.R01.N01.G01',
        'H1.C1.R01.N01.G02',
      ]);
      const pySnap = JSON.parse(pySnapOut) as {
        res: { snapshotId: string; contentSha: string; chunks: number };
        requests: Array<{ headers: Record<string, string>; body: string }>;
      };
      expect(pySnap.res.chunks).toBe(2);
      expect(pySnap.requests.length).toBe(4); // BEGIN + 2 CHUNKs + COMMIT
      for (const req of pySnap.requests) {
        const res = await handleTelemetryIngest(
          { body: req.body, headers: toMultiHeaders(req.headers) },
          { db, kvs, queue, prng, nowMs: () => now },
        );
        expect(res.outputKey).toBe('accepted');
      }
      const snapRow = (
        await db.query<{ status: string; content_sha: string; row_count: number }>(
          'SELECT status, content_sha, row_count FROM snapshot WHERE snapshot_id = ? LIMIT 1',
          [pySnap.res.snapshotId],
        )
      )[0]!;
      expect(snapRow.status).toBe('READY');
      expect(snapRow.row_count).toBe(2);
      expect(snapRow.content_sha).toBe(pySnap.res.contentSha);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
