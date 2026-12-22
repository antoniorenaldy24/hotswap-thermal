/**
 * WP-15 End-to-End In-Process Integration Gate Suite (`L-01..L-15`, `T-PERF-01..10`, Degradation Matrix)
 * (`06_SECURITY_RESILIENCE_VERIFICATION.md` §9.4–§9.6).
 *
 * NOTE: Runs in-process with SQLite TiDB emulation (`createTidbTestHarness`) and faked Atlassian REST/KVS ports
 * alongside real cryptographic primitives and the real Python companion CLI:
 * - Real 41-table expanded DDL schema via SQLite TiDB emulation (`createTidbTestHarness`)
 * - Real Node.js Ed25519 + HMAC-SHA256 + RFC 8785 JCS
 * - Real Python `netbox-sync-agent` CLI (`xid tail`, `verify-chain`, `apply`, `ack`)
 * - Real `main-resolver`, `portal-resolver`, `MCP_HANDLER_MAP`, `validateSwapClosure`,
 *   `runDetectiveSweep`, `runScheduledReaper`, `handleTelemetryIngest`, `handleNetboxAck`, `processAsyncEvents`
 * - Real Browser Worker Dual-Cert Verifier (`verifyCertificateDetailed`, `tamperCertificateCopy`)
 * (Live Forge Cloud TiDB/JSM/Realtime/LLM verification is executed separately on deployed Forge environments.)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { DualCertificateV1 } from '../../src/contracts/certificate';
import { computeSlotImpact } from '../../src/core/impactModel';
import { canonicalizeJson } from '../../src/core/jcs';
import { solveWavePlan } from '../../src/core/mcfSolver';
import { createXoshiro128StarStar } from '../../src/core/prng';
import {
  HERO_BAD_BAY_SLOT,
  HERO_LEMON_LINEAGE_ID,
  HERO_LEMON_SLOT,
} from '../../src/core/seederModel';
import {
  HEADER_PROP_KEY,
  patchPartPropKey,
  publishPropertiesForIssue,
} from '../../src/app/bridge/bridgeService';
import { cleanupDemoBatch } from '../../src/app/cleanup/cleanupService';
import {
  createEpochSealForCage,
  exportSealedCustodyBundle,
} from '../../src/app/custody/custodyQueryService';
import { runDriftReconciliation } from '../../src/app/drift/driftService';
import { generateLemonEscalationPack, recordBurnInResult, transitionRmaCase } from '../../src/app/rma/rmaService';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { adminRotateHmacKey, adminRotateSigningKey } from '../../src/app/setup/setupService';
import { executeCustodyMove } from '../../src/db/move';
import { pruneCustodyPrefix } from '../../src/db/prune';
import { insertRmaCase } from '../../src/db/rmaRepo';
import { MCP_HANDLER_MAP } from '../../src/mcp/handlers';
import { verifyEd25519 } from '../../src/platform/crypto';
import { createFakeAsAppJiraPort } from '../../src/platform/jira/asAppPort';
import { createFakeAsUserJiraPort } from '../../src/platform/jira/asUserPort';
import { createKvsSigner, createMemoryKvsPort, saveAppConfigV1 } from '../../src/platform/kvs';
import { createQueuePort } from '../../src/platform/queue';
import { RealtimePublisher } from '../../src/platform/realtime';
import { createMainResolverHandlers } from '../../src/resolvers/main';
import { createPortalResolverHandlers } from '../../src/resolvers/portal';
import { handleNetboxAck, handleTelemetryIngest } from '../../src/triggers/webtrigger';
import { validateSwapClosure } from '../../src/validators/swapClosure';
import { processAsyncEvents } from '../../src/workers/asyncWorker';
import { runDetectiveSweep } from '../../src/workers/detective';
import { runScheduledReaper } from '../../src/workers/reaper';
import {
  tamperCertificateCopy,
  verifyCertificateDetailed,
} from '../../static/shared/certVerifyCore';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

const COMPANION_ROOT = path.resolve(process.cwd(), 'companion', 'netbox-sync-agent');
const SLOT_STATES_UNPACK = ['HEALTHY', 'WARN', 'FAULTED', 'SWAP_IN_PROGRESS', 'EMPTY'] as const;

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

function decodePackedSlotState(
  hallView: {
    hall: string;
    slotCount: number;
    cells: string;
    racks: Array<{ row: string; rack: string; startIdx: number; count: number }>;
  },
  targetSlotPath: string,
): string | null {
  const bytes = Buffer.from(hallView.cells, 'base64');
  for (const r of hallView.racks) {
    for (let off = 0; off < r.count; off++) {
      const idx = r.startIdx + off;
      const nodeNum = String(Math.floor(off / 8) + 1).padStart(2, '0');
      const gpuNum = String((off % 8) + 1).padStart(2, '0');
      const sp = `${hallView.hall}.${r.row}.${r.rack}.N${nodeNum}.G${gpuNum}`;
      if (sp === targetSlotPath) {
        const b0 = bytes[idx * 4] ?? 0;
        return SLOT_STATES_UNPACK[b0 & 0x07] ?? null;
      }
    }
  }
  return null;
}

interface MockJiraState {
  nextIssueNum: number;
  issues: Map<string, { key: string; summary: string; labels: string[]; done: boolean }>;
  props: Map<string, unknown>;
  comments: Array<{ issueKey: string; text: string }>;
  deletedIssues: string[];
}

function createE2eWorld(options?: {
  now?: number;
  seed?: number;
  jsmAvailable?: boolean;
  rovoDisabledOverride?: boolean;
  seedWorld?: boolean;
}) {
  const now = options?.now ?? 1_766_800_000_000;
  const harness = createTidbTestHarness({ initialNowMs: now });
  const db = harness.createClient();
  const kvs = createMemoryKvsPort();
  const signer = createKvsSigner(kvs);
  const rng = createXoshiro128StarStar(20261222);
  const prng = { nextU32: () => rng.nextU32() };
  const publishedHints: Array<{ channel: string; payload: unknown }> = [];
  const realtime = new RealtimePublisher(
    {
      publish: async (channel, payload) => {
        publishedHints.push({ channel, payload });
        return { ok: true };
      },
    },
    () => harness.clock.nowMs(),
  );
  const queuedEvents: Array<{ body: Record<string, unknown>; delayInSeconds?: number }> = [];
  const queue = createQueuePort({
    async push(ev) {
      const list = Array.isArray(ev) ? ev : [ev];
      for (const item of list) {
        queuedEvents.push({
          body: (item.body ?? {}) as Record<string, unknown>,
          ...(item.delayInSeconds !== undefined ? { delayInSeconds: item.delayInSeconds } : {}),
        });
      }
      return { jobId: `q-${queuedEvents.length}` };
    },
  });
  const mcpQueue = {
    async push(ev: { body: Record<string, unknown>; delayInSeconds?: number }) {
      queuedEvents.push({
        body: ev.body,
        ...(ev.delayInSeconds ? { delayInSeconds: ev.delayInSeconds } : {}),
      });
      return { jobId: `mq-${queuedEvents.length}` };
    },
  };

  const jiraState: MockJiraState = {
    nextIssueNum: 900,
    issues: new Map(),
    props: new Map(),
    comments: [],
    deletedIssues: [],
  };

  const makeJiraHandler = (actor: {
    accountId: string;
    canBrowse: boolean;
    canEdit: boolean;
    isAdmin: boolean;
    portalAccess?: boolean;
  }) => {
    return async (pathObj: unknown, init?: { method?: string; body?: string }) => {
      const url =
        typeof pathObj === 'object' && pathObj !== null && 'value' in pathObj
          ? String((pathObj as { value: string }).value)
          : String(pathObj);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.includes('/rest/api/3/myself')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ accountId: actor.accountId, displayName: actor.accountId }),
          text: async () => JSON.stringify({ accountId: actor.accountId }),
        };
      }
      if (url.includes('/rest/api/3/mypermissions')) {
        const body = {
          permissions: {
            BROWSE_PROJECTS: { havePermission: actor.canBrowse },
            EDIT_ISSUES: { havePermission: actor.canEdit },
            ADMINISTER: { havePermission: actor.isAdmin },
          },
        };
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
      }
      if (method === 'POST' && url.includes('/rest/api/3/permissions/project')) {
        const reqBody = init?.body ? (JSON.parse(init.body) as { permissions?: string[] }) : {};
        const perms = reqBody.permissions ?? [];
        const allowed =
          (perms.includes('EDIT_ISSUES') && actor.canEdit) ||
          (perms.includes('BROWSE_PROJECTS') && actor.canBrowse);
        const projects = allowed ? [{ id: '10000', key: 'ITO' }] : [];
        return {
          ok: true,
          status: 200,
          json: async () => ({ projects }),
          text: async () => JSON.stringify({ projects }),
        };
      }
      if (method === 'GET' && /\/rest\/servicedeskapi\/request\/([^?]+)/.test(url)) {
        if (actor.portalAccess === false) {
          return { ok: false, status: 403, json: async () => ({ errorMessage: 'Forbidden' }), text: async () => 'Forbidden' };
        }
        return { ok: true, status: 200, json: async () => ({ issueKey: 'ITO-901' }), text: async () => '{"issueKey":"ITO-901"}' };
      }
      if (method === 'POST' && url.includes('/rest/servicedeskapi/request')) {
        const key = `ITO-${++jiraState.nextIssueNum}`;
        jiraState.issues.set(key, { key, summary: 'Wave JSM', labels: ['hotswap-wave'], done: false });
        return { ok: true, status: 201, json: async () => ({ issueKey: key, key }), text: async () => JSON.stringify({ issueKey: key }) };
      }
      if (method === 'POST' && url.endsWith('/rest/api/3/issue')) {
        const key = `ITO-${++jiraState.nextIssueNum}`;
        const parsed = init?.body ? (JSON.parse(init.body) as { fields?: { summary?: string; labels?: string[] } }) : {};
        jiraState.issues.set(key, {
          key,
          summary: parsed.fields?.summary ?? 'Wave Issue',
          labels: parsed.fields?.labels ?? ['hotswap-wave'],
          done: false,
        });
        return { ok: true, status: 201, json: async () => ({ key }), text: async () => JSON.stringify({ key }) };
      }
      if (method === 'DELETE' && /\/rest\/api\/3\/issue\/([^?]+)$/.test(url)) {
        const k = /\/rest\/api\/3\/issue\/([^?]+)$/.exec(url)![1]!;
        jiraState.issues.delete(k);
        jiraState.deletedIssues.push(k);
        return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
      }
      if (method === 'POST' && /\/rest\/api\/3\/issue\/([^/]+)\/comment/.test(url)) {
        const k = /\/rest\/api\/3\/issue\/([^/]+)\/comment/.exec(url)![1]!;
        jiraState.comments.push({ issueKey: k, text: init?.body ?? '' });
        return { ok: true, status: 201, json: async () => ({ id: 'c1' }), text: async () => '{"id":"c1"}' };
      }
      if (method === 'POST' && url.includes('/rest/api/3/search/jql')) {
        const doneIssues = [...jiraState.issues.values()]
          .filter((i) => i.done && i.labels.includes('hotswap-wave'))
          .map((i) => ({ key: i.key, fields: { labels: i.labels, status: { statusCategory: { key: 'done' } } } }));
        return {
          ok: true,
          status: 200,
          json: async () => ({ issues: doneIssues, isLast: true }),
          text: async () => JSON.stringify({ issues: doneIssues, isLast: true }),
        };
      }
      const propMatch = /\/rest\/api\/3\/issue\/([^/]+)\/properties\/([^?]+)/.exec(url);
      if (propMatch) {
        const pk = `${propMatch[1]}:${propMatch[2]}`;
        if (method === 'PUT') {
          jiraState.props.set(pk, JSON.parse(init?.body ?? '{}'));
          return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
        }
        if (method === 'GET') {
          const val = jiraState.props.get(pk);
          if (val === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
          return { ok: true, status: 200, json: async () => ({ value: val }), text: async () => JSON.stringify({ value: val }) };
        }
        if (method === 'DELETE') {
          jiraState.props.delete(pk);
          return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
        }
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    };
  };

  const jiraAdmin = createFakeAsUserJiraPort(
    makeJiraHandler({ accountId: 'admin-1', canBrowse: true, canEdit: true, isAdmin: true }) as Parameters<typeof createFakeAsUserJiraPort>[0],
  );
  const jiraPortalCustomer = createFakeAsUserJiraPort(
    makeJiraHandler({ accountId: 'rh-customer-1', canBrowse: false, canEdit: false, isAdmin: false, portalAccess: true }) as Parameters<typeof createFakeAsUserJiraPort>[0],
  );
  const jiraUnauthorized = createFakeAsUserJiraPort(
    makeJiraHandler({ accountId: 'unauth-user', canBrowse: false, canEdit: false, isAdmin: false, portalAccess: false }) as Parameters<typeof createFakeAsUserJiraPort>[0],
  );
  const jiraAsApp = createFakeAsAppJiraPort(
    makeJiraHandler({ accountId: 'app-system', canBrowse: true, canEdit: true, isAdmin: true }) as Parameters<typeof createFakeAsAppJiraPort>[0],
  );

  const mainResolver = createMainResolverHandlers({
    db,
    kvs,
    jiraAsUser: jiraAdmin,
    jiraAsApp,
    signer,
    realtime,
    queue,
    llm: null,
    prng,
    nowMs: () => harness.clock.nowMs(),
  });
  const portalResolver = createPortalResolverHandlers({
    db,
    kvs,
    jiraAsUser: jiraPortalCustomer,
    signer,
    realtime,
    mcpQueue,
    prng,
    nowMs: () => harness.clock.nowMs(),
  });

  const init = async () => {
    await saveAppConfigV1(kvs, {
      opsProjectKey: 'ITO',
      serviceDeskId: '2',
      waveRequestTypeId: '27',
      jsmAvailable: options?.jsmAvailable ?? true,
      rovoDisabledOverride: options?.rovoDisabledOverride ?? false,
    });
    const cusKey = await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'CUSTODY', actorAaid: 'admin-1', nowDbMs: now });
    const brgKey = await adminRotateSigningKey({ db, kvs, prng }, { purpose: 'BRIDGE', actorAaid: 'admin-1', nowDbMs: now });
    const hmacKey = await adminRotateHmacKey({ db, kvs, prng }, { actorAaid: 'admin-1', nowDbMs: now });
    let seedResult = null;
    if (options?.seedWorld !== false) {
      seedResult = await seedDemoWorld(
        { db, signer, jiraForArtifacts: jiraAsApp, realtime, prng },
        {
          seed: options?.seed ?? 20261222,
          profile: 'S',
          opsProjectKey: 'ITO',
          actorAaid: 'admin-1',
          remoteHandsAaids: ['rh-customer-1'],
          nowDbMs: now,
        },
      );
    }
    return { cusKey, brgKey, hmacKey, seedResult };
  };

  const getAssignSerials = async (waveId: string, slotPath: string, attempt = 0) => {
    const rows = await db.query<{ pulled_serial_expected: string | null; assigned_serial: string | null }>(
      'SELECT pulled_serial_expected, assigned_serial FROM swap_assignment WHERE wave_id = ? AND slot_path = ? AND attempt = ? LIMIT 1',
      [waveId, slotPath, attempt],
    );
    return rows[0]!;
  };

  return {
    now,
    harness,
    db,
    kvs,
    signer,
    prng,
    realtime,
    publishedHints,
    queue,
    mcpQueue,
    queuedEvents,
    jiraState,
    jiraAdmin,
    jiraPortalCustomer,
    jiraUnauthorized,
    jiraAsApp,
    mainResolver,
    portalResolver,
    init,
    getAssignSerials,
  };
}

describe('WP-15 End-to-End Live/Automated Gates (L-01..L-15, T-PERF-01..10 & Degradation)', () => {
  it('L-01, L-02, L-03: Python xid tail ingest -> Rack Wall FAULTED; dmesg log drop -> Bad-Bay QUARANTINED + XID 13 inert; Impact toggle & golden Bad-Lot', async () => {
    const env = createE2eWorld();
    const { hmacKey } = await env.init();

    // L-01: Pick a HEALTHY slot with a known PCI mapping and push via Python `tail_and_push_xid_stream`!
    const healthySlot = (
      await env.db.query<{ slot_path: string; pci_bus_id: string; node_path: string }>(
        "SELECT s.slot_path, m.pci_bus_id, s.node_path FROM topo_slot s JOIN node_pci_map m ON m.slot_path = s.slot_path WHERE s.slot_state = 'HEALTHY' AND s.bay_state = 'OK' ORDER BY s.slot_path ASC LIMIT 1",
      )
    )[0]!;
    const hostRow = (
      await env.db.query<{ hostname: string }>('SELECT hostname FROM host_alias WHERE node_path = ? LIMIT 1', [
        healthySlot.node_path,
      ])
    )[0]!;

    const pyTailOut = runPython([
      '-c',
      `import json, os, sys, httpx
from hotswap_sync.config import AgentConfig, ForgeConfig
from hotswap_sync.ingest import tail_and_push_xid_stream
secret, key_id, ts, pci, host = sys.argv[1:6]
os.environ['L01_HMAC'] = secret
captured = []
def handler(req: httpx.Request) -> httpx.Response:
    captured.append({'headers': dict(req.headers), 'body': req.content.decode('utf-8')})
    return httpx.Response(202, json={'status': 'accepted'})
cfg = AgentConfig(forge=ForgeConfig(ingest_url='https://wt.local/ingest', hmac_key_id=key_id, hmac_secret_env='L01_HMAC'))
lines = [f'Dec 21 06:00:00 {host} kernel: NVRM: Xid (PCI:{pci}): 79, pid=1234, GPU has fallen off the bus.']
with httpx.Client(transport=httpx.MockTransport(handler)) as cli:
    tail_and_push_xid_stream(cfg, lines, host=host, http_client=cli, now_sec_fn=lambda: int(ts))
print(json.dumps(captured))`,
      hmacKey.secretOnce,
      hmacKey.keyId,
      String(Math.floor(env.now / 1000)),
      healthySlot.pci_bus_id,
      hostRow.hostname,
    ]);
    const captured = JSON.parse(pyTailOut) as Array<{ headers: Record<string, string>; body: string }>;
    expect(captured.length).toBe(1);

    const wtRes = await handleTelemetryIngest(
      { body: captured[0]!.body, headers: toMultiHeaders(captured[0]!.headers) },
      { db: env.db, kvs: env.kvs, queue: env.queue, prng: env.prng, nowMs: () => env.now },
    );
    expect(wtRes.outputKey).toBe('accepted');

    // Execute queued APPLY_SIGNALS job in real asyncWorker
    const applyJobs = env.queuedEvents.splice(0, env.queuedEvents.length);
    const workerOut = await processAsyncEvents(
      applyJobs.map((e, i) => ({ jobId: `l01-${i}`, body: e.body }) as never),
      { db: env.db, kvs: env.kvs, jiraAsApp: env.jiraAsApp, signer: env.signer, realtime: env.realtime, queue: env.queue, prng: env.prng, nowMs: () => env.now },
    );
    expect(workerOut.some((w) => w.jobType === 'APPLY_SIGNALS' && w.status === 'DONE')).toBe(true);

    const viewAfterL01 = await env.mainResolver.getHallView({ payload: { hall: 'H1' } });
    expect(viewAfterL01.slotCount).toBe(2048);
    expect(decodePackedSlotState(viewAfterL01, healthySlot.slot_path)).toBe('FAULTED');

    // L-02: Authentic dmesg drop targeting Hero Bad-Bay (`H1.C2.R12.N03.G04`, 2nd distinct card) + inert XID 13
    const heroPci = (
      await env.db.query<{ pci_bus_id: string }>('SELECT pci_bus_id FROM node_pci_map WHERE slot_path = ? LIMIT 1', [
        HERO_BAD_BAY_SLOT,
      ])
    )[0]!;
    const heroNode = HERO_BAD_BAY_SLOT.slice(0, HERO_BAD_BAY_SLOT.lastIndexOf('.'));
    const heroHost = (
      await env.db.query<{ hostname: string }>('SELECT hostname FROM host_alias WHERE node_path = ? LIMIT 1', [
        heroNode,
      ])
    )[0]!;
    const siblingHealthy = (
      await env.db.query<{ slot_path: string; pci_bus_id: string }>(
        "SELECT s.slot_path, m.pci_bus_id FROM topo_slot s JOIN node_pci_map m ON m.slot_path = s.slot_path WHERE s.node_path = ? AND s.slot_path <> ? AND s.slot_state = 'HEALTHY' LIMIT 1",
        [heroNode, HERO_BAD_BAY_SLOT],
      )
    )[0]!;

    const dmesgSample = [
      `Dec 21 06:05:01 ${heroHost.hostname} kernel: NVRM: Xid (PCI:${heroPci.pci_bus_id}): 79, pid=9912, GPU has fallen off the bus.`,
      `Dec 21 06:05:02 ${heroHost.hostname} kernel: NVRM: Xid (PCI:${siblingHealthy.pci_bus_id}): 13, pid=9913, Graphics Exception: ESR 0x405840`,
    ].join('\n');

    const dryRun = await env.mainResolver.parseLog({ payload: { text: dmesgSample, nodeContext: heroNode } });
    expect(dryRun.signals.length).toBe(2);
    const xid79Row = dryRun.signals.find((r) => r.signalCode === 'XID:79')!;
    const xid13Row = dryRun.signals.find((r) => r.signalCode === 'XID:13')!;
    expect(xid79Row.resolution.slotPath).toBe(HERO_BAD_BAY_SLOT);
    expect(xid13Row.axis).toBe('APP_IGNORED');
    expect(xid13Row.policy).toBe('RECORD_ONLY');

    await env.mainResolver.commitSignals({
      payload: {
        signals: [
          { slotPath: HERO_BAD_BAY_SLOT, xidCode: 79, signalCode: 'XID:79', observedAt: env.now, rawExcerpt: 'XID 79 hero bay' },
          { slotPath: siblingHealthy.slot_path, xidCode: 13, signalCode: 'XID:13', observedAt: env.now, rawExcerpt: 'XID 13 app class' },
        ],
      },
    });
    const heroSlotRow = (
      await env.db.query<{ bay_state: string }>('SELECT bay_state FROM topo_slot WHERE slot_path = ? LIMIT 1', [
        HERO_BAD_BAY_SLOT,
      ])
    )[0]!;
    const sibSlotRow = (
      await env.db.query<{ slot_state: string; bay_state: string }>('SELECT slot_state, bay_state FROM topo_slot WHERE slot_path = ? LIMIT 1', [
        siblingHealthy.slot_path,
      ])
    )[0]!;
    expect(heroSlotRow.bay_state).toBe('QUARANTINED');
    expect(sibSlotRow.slot_state).toBe('HEALTHY');
    expect(sibSlotRow.bay_state).toBe('OK');

    // L-03: Impact toggle (`HARD_STALL` vs `CHECKPOINT_RESTART`) + exact worked examples (`03` §4.3) + golden Bad-Lot `LOT-H200-2609B`
    const impactWorld = {
      slots: Array.from({ length: 8 }, (_, g) => ({
        slotPath: `H1.C1.R01.N01.G0${g + 1}`,
        nodePath: 'H1.C1.R01.N01',
      })),
      domains: [
        {
          domainId: 'JOB-EX',
          domainKind: 'SYNC_TRAIN' as const,
          name: 'Worked Example',
          gpuCount: 1024,
          replicaGpus: 1,
          rateCentsGpuHr: 235,
          ckptIntervalMin: 30,
          restartMin: 15,
        },
      ],
      members: Array.from({ length: 8 }, (_, g) => ({
        domainId: 'JOB-EX',
        slotPath: `H1.C1.R01.N01.G0${g + 1}`,
      })),
    };
    const hardEx = computeSlotImpact(impactWorld, 'H1.C1.R01.N01.G01', 'HARD_STALL');
    const ckptEx = computeSlotImpact(impactWorld, 'H1.C1.R01.N01.G01', 'CHECKPOINT_RESTART');
    expect(hardEx.rateCentsHr).toBe(240_640); // $2,406.40/hr
    expect(ckptEx.rateCentsHr).toBe(1_880);   // $18.80/hr
    expect(ckptEx.ckptPenaltyCents).toBe(120_320); // $1,203.20

    await env.mainResolver.setSpareCapMode({ payload: { mode: 'HARD_STALL' } });
    const hardBoot = await env.mainResolver.getBootstrap();
    await env.mainResolver.setSpareCapMode({ payload: { mode: 'CHECKPOINT_RESTART' } });
    const ckptBoot = await env.mainResolver.getBootstrap();
    expect(hardBoot.kpi?.capacityOfflineRateCentsHr ?? 0).toBeGreaterThan(ckptBoot.kpi?.capacityOfflineRateCentsHr ?? 0);

    const lotsRes = await env.mainResolver.getLots({ payload: {} });
    const badLot = lotsRes.lots.find((l) => l.lotId === 'LOT-H200-2609B')!;
    expect(badLot).toBeTruthy();
    expect(badLot.status).toBe('QUARANTINED');
    expect(badLot.kFail).toBe(14);
    expect(badLot.nEff).toBe(64);
    expect(badLot.pLoPpm).toBe(63328);
    expect(badLot.pHiPpm).toBe(170149);
  });

  it('L-04: Solve, Browser Worker Dual-Certificate verification + Tamper Test + Reset, and unscripted judge-seeded cascade', async () => {
    const env = createE2eWorld();
    await env.init();

    const solved = await env.mainResolver.solve({ payload: { scopePath: 'H1' } });
    expect(solved.ok).toBe(true);
    expect('waveId' in solved).toBe(true);
    if (!('waveId' in solved)) return;

    expect(solved.optimal.obj60).toBeLessThanOrEqual(solved.greedy.obj60);
    expect(solved.certificate.verified).toBe(true);
    expect(solved.certificate.maxViolation).toBe(0);

    // Reconstruct full DualCertificateV1 from chunks and verify in Browser Worker core (`< 150 ms`)
    const planDetails = await env.mainResolver.getPlan({ payload: { waveId: solved.waveId } });
    const totalChunks = Number(planDetails.wave.cert_chunks);
    let certJson = '';
    for (let n = 0; n < totalChunks; n++) {
      const ch = await env.mainResolver.getCertChunk({ payload: { waveId: solved.waveId, n } });
      certJson += ch.body;
    }
    const cert = JSON.parse(certJson) as DualCertificateV1;

    const tCert0 = performance.now();
    const workerReport = verifyCertificateDetailed(cert);
    const certVerifyMs = performance.now() - tCert0;
    expect(workerReport.verification.verified).toBe(true);
    expect(workerReport.verification.maxViolation).toBe(0);
    expect(certVerifyMs).toBeLessThan(150);

    // Tamper tests: both potential perturbation & assignment swap MUST be detected and fracture Guilloche rings
    const tPot = tamperCertificateCopy(cert, 'PERTURB_POTENTIAL');
    const rPot = verifyCertificateDetailed(tPot.tampered);
    expect(rPot.verification.verified).toBe(false);
    expect(rPot.violatingBuckets.length).toBeGreaterThanOrEqual(1);

    const tSwap = tamperCertificateCopy(cert, 'SWAP_ASSIGNMENTS');
    const rSwap = verifyCertificateDetailed(tSwap.tampered);
    expect(rSwap.verification.verified).toBe(false);

    // Reset restores verified state (immutability of original cert)
    expect(verifyCertificateDetailed(cert).verification.verified).toBe(true);

    // Unscripted judge-chosen seed cascade (`20269999`, count 8..20)
    const cascade = await env.mainResolver.runCascade({ payload: { seed: 20269999, count: 8 } });
    expect(cascade.ok).toBe(true);
    expect(cascade.cascade.signals.length).toBe(8);
    expect(cascade.plan.certificate.verified).toBe(true);
    expect(cascade.plan.optimal.obj60).toBeLessThanOrEqual(cascade.plan.greedy.obj60);
  });

  it('L-05 & L-06: Commit (J1) -> Unlicensed Portal Customer Scan -> VERIFIED + Realtime Hint -> Validator Block/Allow & Detective Bypass Catch', async () => {
    const env = createE2eWorld();
    await env.init();

    const faulted = await env.db.query<{ slot_path: string }>(
      "SELECT slot_path FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 2",
    );
    expect(faulted.length).toBe(2);

    const solved = await env.mainResolver.solve({ payload: { scopePath: faulted[0]!.slot_path } });
    if (!('waveId' in solved)) throw new Error('expected sync solve');

    const committed = await env.mainResolver.commitWave({
      payload: { waveId: solved.waveId, planDigest: solved.planDigest },
    });
    expect(committed.status).toBe('ACTIVE');
    expect(committed.jsmTier).toBe('J1');
    const issueKey = committed.jiraIssueKey;

    // L-06 (part 1): Validator MUST BLOCK closure while wave is ACTIVE / unverified
    const blockedVal = await validateSwapClosure(
      { issue: { key: issueKey }, transition: { to: { statusCategory: { key: 'done' } } } },
      { db: env.db },
    );
    expect(blockedVal.result).toBe(false);
    expect(blockedVal.errorMessage).toContain('slots not verified');

    // L-05: Unlicensed portal customer fetches cut-sheet & submits verified swap scan
    const portalCtx = { extension: { request: { key: issueKey } } };
    const sheet = await env.portalResolver.getCutSheet({ context: portalCtx });
    expect(sheet.waveId).toBe(solved.waveId);
    const assignSlot = sheet.assignments[0]!.slotPath;
    const serials = await env.getAssignSerials(solved.waveId, assignSlot);

    const hintsBefore = env.publishedHints.length;
    const scanOut = await env.portalResolver.submitScan({
      context: portalCtx,
      payload: {
        slotPath: assignSlot,
        ...(serials.pulled_serial_expected ? { pulledSerial: serials.pulled_serial_expected } : {}),
        installedSerial: serials.assigned_serial!,
        powerOn: 'OK',
        clientRequestId: 'l05-portal-scan-1',
      },
    });
    expect(scanOut.outcome).toBe('VERIFIED');
    expect(env.publishedHints.length).toBeGreaterThan(hintsBefore);

    // IssuePanel reflects VERIFIED wave + signed custody legs
    const panel = await env.mainResolver.getIssuePanelData({ payload: { issueKey } });
    expect(panel.kind).toBe('WAVE');
    if (panel.kind === 'WAVE') {
      expect(panel.custodyLegs.length).toBeGreaterThanOrEqual(2);
    }

    // L-06 (part 2): Validator MUST ALLOW closure now and close `VERIFIED -> CLOSED`
    const allowedVal = await validateSwapClosure(
      { issue: { key: issueKey }, transition: { to: { statusCategory: { key: 'done' } } } },
      { db: env.db },
    );
    expect(allowedVal.result).toBe(true);

    // L-06 (part 3): Bulk-transition bypass on a second unverified wave is caught by `runDetectiveSweep`
    const solved2 = await env.mainResolver.solve({ payload: { scopePath: faulted[1]!.slot_path } });
    if (!('waveId' in solved2)) throw new Error('expected sync solve');
    const committed2 = await env.mainResolver.commitWave({
      payload: { waveId: solved2.waveId, planDigest: solved2.planDigest },
    });
    const bypassedKey = committed2.jiraIssueKey;
    env.jiraState.issues.get(bypassedKey)!.done = true;

    const detReport = await runDetectiveSweep({
      db: env.db,
      jiraAsApp: env.jiraAsApp,
      kvs: env.kvs,
      signer: env.signer,
      realtime: env.realtime,
      prng: env.prng,
      nowMs: () => env.now + 60_000,
      skipEpochSeals: true,
    });
    expect(detReport.validatorBypasses).toBeGreaterThanOrEqual(1);
    expect(env.jiraState.comments.some((c) => c.issueKey === bypassedKey)).toBe(true);
    const findings = await env.db.query<{ kind: string; subject_ref: string }>(
      "SELECT kind, subject_ref FROM integrity_finding WHERE kind = 'VALIDATOR_BYPASS' AND subject_ref = ?",
      [bypassedKey],
    );
    expect(findings.length).toBe(1);
  });

  it('L-07: Drift -> Signed Property Bridge -> Python netbox-sync-agent apply + signed ACK -> JQL header ackState ACKED', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotswap-l07-'));
    try {
      const env = createE2eWorld();
      const { brgKey, hmacKey, seedResult } = await env.init();

      const drift = await runDriftReconciliation(
        { db: env.db, signer: env.signer, realtime: env.realtime, mcpQueue: env.mcpQueue, prng: env.prng },
        {
          netboxSnapshotId: seedResult!.netboxSnapshotId,
          telemetrySnapshotId: seedResult!.telemetrySnapshotId,
          actorAaid: 'admin-1',
          nowDbMs: env.now + 1000,
        },
      );
      expect(drift.status).toBe('DONE');

      const anyDelta = (
        await env.db.query<{ delta_id: string; cage_id: string; jira_issue_key: string | null }>(
          "SELECT delta_id, cage_id, jira_issue_key FROM netbox_delta WHERE ack_state IN ('PENDING', 'PUBLISHED') LIMIT 1",
        )
      )[0];
      const bridgeIssue = anyDelta?.jira_issue_key ?? 'ITO-990';
      if (anyDelta && !anyDelta.jira_issue_key) {
        await env.db.execute('UPDATE netbox_delta SET jira_issue_key = ? WHERE delta_id = ?', [
          bridgeIssue,
          anyDelta.delta_id,
        ]);
      }

      const pub = await publishPropertiesForIssue({
        db: env.db,
        jiraPort: env.jiraAsApp,
        signer: env.signer,
        issueKey: bridgeIssue,
        workerOwnerId: 'l07-worker',
        nowDbMs: env.now + 2000,
      });
      expect(pub.bundleParts).toBeGreaterThanOrEqual(1);

      const header = env.jiraState.props.get(`${bridgeIssue}:${HEADER_PROP_KEY}`);
      const parts = Array.from({ length: pub.bundleParts }, (_, i) =>
        env.jiraState.props.get(`${bridgeIssue}:${patchPartPropKey(i + 1)}`),
      );
      const bundleFile = path.join(tmpDir, 'l07_bundle.json');
      const stateFile = path.join(tmpDir, 'l07_state.json');
      fs.writeFileSync(
        bundleFile,
        JSON.stringify({
          issueKey: bridgeIssue,
          header,
          parts,
          pubkeys: { [brgKey.keyId]: brgKey.publicKeySpkiB64Url },
        }),
        'utf8',
      );

      // Python CLI verifies Ed25519 signature, applies PATCHes to mocked NetBox HTTP, and signs HMAC AckV1
      const pyResStr = runPython([
        '-c',
        `import json, os, sys, httpx
from pathlib import Path
from hotswap_sync.config import AgentConfig, AgentState, ForgeConfig, NetboxConfig
from hotswap_sync.models import HotswapDcimHeaderV1, HotswapDcimPatchPartV1
from hotswap_sync.bridge_client import verify_and_assemble_patch_bundle, apply_deltas
from hotswap_sync.crypto import build_webtrigger_headers, generate_nonce, NETBOX_ACK_TRIGGER_KEY
from hotswap_sync.jcs import canonicalize_json

bundle_path, state_path, secret, key_id, ts = sys.argv[1:6]
os.environ['L07_NB_TOK'] = 'nb-tok'
d = json.loads(Path(bundle_path).read_text(encoding='utf-8'))
bundle = verify_and_assemble_patch_bundle(
    issue_key=d['issueKey'],
    header=HotswapDcimHeaderV1.model_validate(d['header']),
    parts=[HotswapDcimPatchPartV1.model_validate(p) for p in d['parts']],
    bridge_pubkeys=d['pubkeys'],
)
state = AgentState(Path(state_path))
pre_by_slot = {dl.slotPath: dl.precondition.serial or '' for dl in bundle.deltas}
id_by_slot = {dl.slotPath: dl.target.id or (5000 + i) for i, dl in enumerate(bundle.deltas)}
def nb_handler(req: httpx.Request) -> httpx.Response:
    url = str(req.url)
    if req.method == 'GET':
        for dl in bundle.deltas:
            if dl.target.id and f'/{dl.target.id}/' in url:
                return httpx.Response(200, json={'id': dl.target.id, 'serial': dl.precondition.serial or ''})
            if dl.target.selector.device in url:
                return httpx.Response(200, json={'results': [{'id': id_by_slot[dl.slotPath], 'serial': pre_by_slot[dl.slotPath]}]})
        return httpx.Response(200, json={'results': []})
    if req.method == 'PATCH':
        return httpx.Response(200, json={'ok': True})
    return httpx.Response(404)

cfg = AgentConfig(netbox=NetboxConfig(url='https://netbox.local', token_env='L07_NB_TOK'), forge=ForgeConfig(hmac_key_id=key_id))
with httpx.Client(transport=httpx.MockTransport(nb_handler)) as cli:
    apply_out = apply_deltas(cfg, state, bundle.deltas, execute=True, http_client=cli, now_ms_fn=lambda: int(ts)*1000)

ack_payload = {
    'v': 1,
    'runnerId': 'l07-py-runner',
    'cageId': bundle.cage_id,
    'results': [r.to_wire_dict() for r in apply_out.results],
    'witnessed': [],
}
raw_body = canonicalize_json(ack_payload)
headers = build_webtrigger_headers(secret, key_id=key_id, timestamp_sec=int(ts), nonce=generate_nonce(), trigger_key=NETBOX_ACK_TRIGGER_KEY, raw_body=raw_body)
print(json.dumps({'count': len(apply_out.results), 'acked': sum(1 for r in apply_out.results if r.outcome == 'ACKED'), 'headers': headers, 'body': raw_body}))`,
        bundleFile,
        stateFile,
        hmacKey.secretOnce,
        hmacKey.keyId,
        String(Math.floor(env.now / 1000)),
      ]);
      const pyRes = JSON.parse(pyResStr) as {
        count: number;
        acked: number;
        headers: Record<string, string>;
        body: string;
      };
      expect(pyRes.count).toBeGreaterThanOrEqual(1);
      expect(pyRes.acked).toBe(pyRes.count);

      env.queuedEvents.length = 0;
      const ackWt = await handleNetboxAck(
        { body: pyRes.body, headers: toMultiHeaders(pyRes.headers) },
        { db: env.db, kvs: env.kvs, queue: env.queue, prng: env.prng, nowMs: () => env.now + 3000 },
      );
      expect(ackWt.outputKey).toBe('acked');

      const ackJobs = env.queuedEvents.splice(0, env.queuedEvents.length);
      const workerOut = await processAsyncEvents(
        ackJobs.map((e, i) => ({ jobId: `l07-ack-${i}`, body: e.body }) as never),
        { db: env.db, kvs: env.kvs, jiraAsApp: env.jiraAsApp, signer: env.signer, realtime: env.realtime, queue: env.queue, prng: env.prng, nowMs: () => env.now + 4000 },
      );
      expect(workerOut.some((w) => w.jobType === 'APPLY_ACK' && w.status === 'DONE')).toBe(true);

      const pubAfter = await publishPropertiesForIssue({
        db: env.db,
        jiraPort: env.jiraAsApp,
        signer: env.signer,
        issueKey: bridgeIssue,
        workerOwnerId: 'l07-worker-2',
        nowDbMs: env.now + 5000,
      });
      expect(pubAfter.ackState).toBe('ACKED');
      const finalHeader = env.jiraState.props.get(`${bridgeIssue}:${HEADER_PROP_KEY}`) as { ackState: string };
      expect(finalHeader.ackState).toBe('ACKED');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('L-08 & Degradation Mode (No JSM + Rovo Disabled): External MCP authorized vs forbidden + byte-identical Console parity + J0/Template fallbacks', async () => {
    const env = createE2eWorld({ jsmAvailable: false, rovoDisabledOverride: true });
    await env.init();

    const anyUnit = (
      await env.db.query<{ serial: string }>("SELECT serial FROM serial_unit WHERE state = 'INSTALLED' LIMIT 1")
    )[0]!;

    // Authorized MCP call (`source: 'MCP'`) vs Console (`source: 'CONSOLE'`) -> byte-equal `data`!
    const mcpRes = await MCP_HANDLER_MAP['where-is-serial'](
      { serial: anyUnit.serial },
      { db: env.db, jira: env.jiraAdmin, kvs: env.kvs, signer: env.signer, realtime: env.realtime, mcpQueue: env.mcpQueue, prng: env.prng, nowMs: () => env.now, source: 'MCP' },
    );
    const consoleRes = await env.mainResolver.mcpConsoleExecute({
      payload: { tool: 'where-is-serial', input: { serial: anyUnit.serial } },
    });
    expect(mcpRes.ok).toBe(true);
    expect(consoleRes.ok).toBe(true);
    if (mcpRes.ok && consoleRes.ok) {
      expect(canonicalizeJson(mcpRes.data)).toBe(canonicalizeJson(consoleRes.data));
    }

    // Unauthorized user -> `E_AUTHZ_FORBIDDEN` BEFORE executing ANY SQL query (INV-02 Stage-A)!
    const sqlBefore = env.db.getMetrics().statementCount;
    const forbiddenRes = await MCP_HANDLER_MAP['where-is-serial'](
      { serial: anyUnit.serial },
      { db: env.db, jira: env.jiraUnauthorized, kvs: env.kvs, signer: env.signer, realtime: env.realtime, mcpQueue: env.mcpQueue, prng: env.prng, nowMs: () => env.now, source: 'MCP' },
    );
    expect(forbiddenRes.ok).toBe(false);
    if (!forbiddenRes.ok) {
      expect(forbiddenRes.error.code).toBe('E_AUTHZ_FORBIDDEN');
    }
    expect(env.db.getMetrics().statementCount).toBe(sqlBefore);

    // Degradation Mode (`06` §9.6 #2): JSM absent -> commit uses J0 standard Jira issue; Rovo disabled -> in-app Captain answers via template
    const faulted = (
      await env.db.query<{ slot_path: string }>("SELECT slot_path FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' LIMIT 1")
    )[0]!;
    const plan = await env.mainResolver.solve({ payload: { scopePath: faulted.slot_path } });
    if (!('waveId' in plan)) throw new Error('expected sync solve');
    const j0Commit = await env.mainResolver.commitWave({
      payload: { waveId: plan.waveId, planDigest: plan.planDigest },
    });
    expect(j0Commit.jsmTier).toBe('J0');

    const captain = await env.mainResolver.captainAsk({
      payload: { question: `Where is serial ${anyUnit.serial}?` },
    });
    expect(captain.ok).toBe(true);
    expect(captain.source).toBe('TEMPLATE_FALLBACK');
  });

  it('L-09, L-10, L-15: RMA lineage LEMON x2 reproducible pack + EPOCH seal -> export -> P-PRUNE -> stitched Python verify-chain -> Detective seam check clean', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotswap-l15-'));
    try {
      const env = createE2eWorld();
      const { cusKey } = await env.init();

      // L-09: Swap out Gen-1 Lemon card (`DEMO-H200-90008` in `HERO_LEMON_SLOT`) -> opens 2nd RMA -> LEMON x2 reproducible pack!
      const lemonPlan = await env.mainResolver.solve({ payload: { scopePath: HERO_LEMON_SLOT } });
      if (!('waveId' in lemonPlan)) throw new Error('expected sync solve for HERO_LEMON_SLOT');
      const lemonComm = await env.mainResolver.commitWave({
        payload: { waveId: lemonPlan.waveId, planDigest: lemonPlan.planDigest },
      });
      const lemonSerials = await env.getAssignSerials(lemonPlan.waveId, HERO_LEMON_SLOT);
      await env.portalResolver.submitScan({
        context: { extension: { request: { key: lemonComm.jiraIssueKey } } },
        payload: {
          slotPath: HERO_LEMON_SLOT,
          ...(lemonSerials.pulled_serial_expected ? { pulledSerial: lemonSerials.pulled_serial_expected } : {}),
          installedSerial: lemonSerials.assigned_serial!,
          powerOn: 'OK',
          clientRequestId: 'l09-lemon-swap',
        },
      });
      await validateSwapClosure(
        { issue: { key: lemonComm.jiraIssueKey }, transition: { to: { statusCategory: { key: 'done' } } } },
        { db: env.db },
      );

      // Open Gen-1 RMA on pulled Lemon serial (`DEMO-H200-90008`), record failing diag, transition -> BENCH_FAIL (elevates L-0007 to LEMON x2!)
      const gen1RmaId = '01HL09LEMONRMAGEN100000001';
      await insertRmaCase(env.db, {
        rma_id: gen1RmaId,
        serial: lemonSerials.pulled_serial_expected!,
        lineage_id: HERO_LEMON_LINEAGE_ID,
        state: 'OPEN_BENCH',
        trigger_event_id: null,
        fault_axis: 'CARD_HW',
        oem_rma_ref: null,
        jira_issue_key: lemonComm.jiraIssueKey,
        replacement_serial: null,
        opened_at: env.now + 500,
        updated_at: env.now + 500,
        closed_at: 0,
        demo_batch_id: null,
      });
      const trRes = await transitionRmaCase(
        { db: env.db, signer: env.signer, realtime: env.realtime, prng: env.prng },
        {
          rmaId: gen1RmaId,
          event: 'BENCH_DIAG_FAIL',
          evidence: { hasFlaggedRmaEvent: true },
          actorAaid: 'admin-1',
          nowDbMs: env.now + 750,
        },
      );
      expect(trRes.to).toBe('BENCH_FAIL');
      expect(trRes.lemonLevel).toBeGreaterThanOrEqual(2);

      const pack1 = await generateLemonEscalationPack(
        { db: env.db, signer: env.signer, realtime: env.realtime, prng: env.prng },
        { lineageId: HERO_LEMON_LINEAGE_ID, actorAaid: 'admin-1', nowDbMs: env.now + 1000 },
      );
      const pack2 = await generateLemonEscalationPack(
        { db: env.db, signer: env.signer, realtime: env.realtime, prng: env.prng },
        { lineageId: HERO_LEMON_LINEAGE_ID, actorAaid: 'admin-1', nowDbMs: env.now + 1000 },
      );
      expect(pack1.lemonLevel).toBeGreaterThanOrEqual(2);
      expect(pack1.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(pack1.sha256).toBe(pack2.sha256);

      // Exercise `recordBurnInResult` on Gen-1 serial with clean post-pull soak window (zero HW events during soak)
      const bi = await recordBurnInResult(
        { db: env.db, prng: env.prng },
        {
          serial: lemonSerials.pulled_serial_expected!,
          rmaId: gen1RmaId,
          diagJson: {
            'DCGM GPU Diagnostic': {
              version: '3.3.7',
              level: 3,
              test_categories: [
                { category: 'Hardware', tests: [{ name: 'diagnostic', results: [{ gpu_id: 0, status: 'Pass' }] }] },
              ],
            },
          },
          startedAtMs: env.now + 2_000,
          finishedAtMs: env.now + 2_000 + 5 * 3_600_000,
          actorAaid: 'admin-1',
          nowDbMs: env.now + 2_000 + 5 * 3_600_000,
        },
      );
      expect(bi.verdict).toBe('PASS');

      // L-10 & L-15: EPOCH seal #1 -> export #1 -> swap & close -> P-PRUNE -> EPOCH seal #2 -> export #2 -> Python stitched verify-chain -> Detective seam check
      const faulted = (
        await env.db.query<{ slot_path: string; home_cage_id: string }>(
          "SELECT slot_path, home_cage_id FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 1",
        )
      )[0]!;
      const cageId = faulted.home_cage_id;
      const seal1 = await createEpochSealForCage(env.db, env.signer, { cageId, prng: env.prng, nowDbMs: env.now + 2000 });
      expect(seal1).toBeTruthy();
      const exp1 = await exportSealedCustodyBundle(env.db, { cageId, nowDbMs: env.now + 3000 });
      const exp1File = path.join(tmpDir, 'exp1.json');
      fs.writeFileSync(exp1File, exp1.bundleJson, 'utf8');

      const solved = await env.mainResolver.solve({ payload: { scopePath: faulted.slot_path } });
      if (!('waveId' in solved)) throw new Error('expected sync solve');
      const comm = await env.mainResolver.commitWave({ payload: { waveId: solved.waveId, planDigest: solved.planDigest } });
      const a0Serials = await env.getAssignSerials(solved.waveId, faulted.slot_path);
      await env.portalResolver.submitScan({
        context: { extension: { request: { key: comm.jiraIssueKey } } },
        payload: {
          slotPath: faulted.slot_path,
          ...(a0Serials.pulled_serial_expected ? { pulledSerial: a0Serials.pulled_serial_expected } : {}),
          installedSerial: a0Serials.assigned_serial!,
          powerOn: 'OK',
          clientRequestId: 'l15-scan-1',
        },
      });
      await validateSwapClosure(
        { issue: { key: comm.jiraIssueKey }, transition: { to: { statusCategory: { key: 'done' } } } },
        { db: env.db },
      );

      env.harness.clock.setMs(env.now + 10_000);
      const pruned = await pruneCustodyPrefix(env.db, {
        cageId,
        toSeq: seal1!.toSeq,
        actorAaid: 'admin-1',
        auditId: '01HL15PRUNEAUDIT0000000001',
        verifyPort: { ed25519Verify: verifyEd25519 },
        adminExplicit: true,
        minRetentionDays: 0,
      });
      expect(pruned.pruned).toBe(true);

      const seal2 = await createEpochSealForCage(env.db, env.signer, { cageId, prng: env.prng, nowDbMs: env.now + 12_000 });
      expect(seal2).toBeTruthy();
      const exp2 = await exportSealedCustodyBundle(env.db, { cageId, nowDbMs: env.now + 13_000 });
      const exp2File = path.join(tmpDir, 'exp2.json');
      fs.writeFileSync(exp2File, exp2.bundleJson, 'utf8');

      const verifyOut = runPython([
        '-m',
        'hotswap_sync.cli',
        'verify-chain',
        '--export',
        exp1File,
        '--export',
        exp2File,
        '--pubkey',
        `${cusKey.keyId}=${cusKey.publicKeySpkiB64Url}`,
        '--state-path',
        path.join(tmpDir, 'state.json'),
      ]);
      expect(verifyOut).toContain(`CHAIN VALID [${cageId}]`);
      expect(verifyOut).toContain('seams=1');
      expect(verifyOut).toContain('root_sig=VALID');

      const det = await runDetectiveSweep({
        db: env.db,
        jiraAsApp: env.jiraAsApp,
        kvs: env.kvs,
        signer: env.signer,
        realtime: env.realtime,
        prng: env.prng,
        nowMs: () => env.now + 20_000,
        skipEpochSeals: true,
      });
      expect(det.chainBreaks).toBe(0);
      expect(det.sigInvalids).toBe(0);
      expect(det.walkBreaks).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('L-12, L-13, L-14: 1-Click Cleanup (0 residue), A5->M4 Crash Recovery by Reaper, and Full End-to-End DOA Retry Loop', async () => {
    const env = createE2eWorld();
    const { seedResult } = await env.init();

    // L-14: Full DOA retry loop
    const faultedSlots = await env.db.query<{ slot_path: string }>(
      "SELECT slot_path FROM topo_slot WHERE slot_state = 'FAULTED' AND bay_state = 'OK' ORDER BY slot_path ASC LIMIT 2",
    );
    const slot14 = faultedSlots[0]!.slot_path;
    const plan14 = await env.mainResolver.solve({ payload: { scopePath: slot14 } });
    if (!('waveId' in plan14)) throw new Error('expected sync solve');
    const comm14 = await env.mainResolver.commitWave({ payload: { waveId: plan14.waveId, planDigest: plan14.planDigest } });
    const ctx14 = { extension: { request: { key: comm14.jiraIssueKey } } };
    const serials14 = await env.getAssignSerials(plan14.waveId, slot14, 0);

    const pendingScan = await env.portalResolver.submitScan({
      context: ctx14,
      payload: {
        slotPath: slot14,
        ...(serials14.pulled_serial_expected ? { pulledSerial: serials14.pulled_serial_expected } : {}),
        installedSerial: serials14.assigned_serial!,
        powerOn: 'PENDING',
        clientRequestId: 'l14-pending-1',
      },
    });
    expect(pendingScan.outcome).toBe('INSTALLED_PENDING_POWER_ON');

    const doaOut = await env.portalResolver.reportDoa({
      context: ctx14,
      payload: {
        slotPath: slot14,
        doaSerialScanned: serials14.assigned_serial!,
        clientRequestId: 'l14-doa-1',
      },
    });
    expect(doaOut.outcome).toBe('DOA_RECORDED');
    expect(doaOut.retryPlan).toBeTruthy();

    // Validator MUST still BLOCK while latest attempt is FAILED_DOA
    const blockMid = await validateSwapClosure({ issue: { key: comm14.jiraIssueKey } }, { db: env.db });
    expect(blockMid.result).toBe(false);

    // Reserve certified retry spare -> attempt=1 RESERVED
    const resv14 = await env.mainResolver.reserveSpare({
      payload: {
        waveId: plan14.waveId,
        slotPath: slot14,
        planDigest: doaOut.retryPlan!.planDigest,
        clientRequestId: 'l14-resv-1',
      },
    });
    expect(resv14.ok).toBe(true);
    expect(resv14.attempt).toBe(1);
    expect(resv14.serial).toBeTruthy();

    // Portal install scan on attempt=1 with `powerOn: 'OK'` -> wave VERIFIED despite attempt=0 FAILED_DOA
    const finalScan = await env.portalResolver.submitScan({
      context: ctx14,
      payload: {
        slotPath: slot14,
        installedSerial: resv14.serial!,
        powerOn: 'OK',
        clientRequestId: 'l14-final-1',
      },
    });
    expect(finalScan.outcome).toBe('VERIFIED');

    const allow14 = await validateSwapClosure(
      { issue: { key: comm14.jiraIssueKey }, transition: { to: { statusCategory: { key: 'done' } } } },
      { db: env.db },
    );
    expect(allow14.result).toBe(true);

    // L-13: Crash injection after A5 (custody committed, serial lock still pending, M4 skipped) -> Reaper rolls forward in 1 run!
    const spareUnit = (
      await env.db.query<{ serial: string; version: number; location_ref: string }>(
        "SELECT serial, version, location_ref FROM serial_unit WHERE state = 'SPARE_AVAIL' AND pending_intent IS NULL LIMIT 1",
      )
    )[0]!;
    const srcCage = spareUnit.location_ref.replace('cage:', '');
    await expect(
      executeCustodyMove(env.db, {
        intentId: '01J00000000000000000000013',
        kind: 'RESERVE',
        channel: 'UI',
        actorAaid: 'admin-1',
        waveId: '01J00000000000000000000099',
        items: [
          {
            serial: spareUnit.serial,
            expectedVersion: Number(spareUnit.version),
            fromState: 'SPARE_AVAIL',
            toState: 'RESERVED',
            fromLoc: `cage:${srcCage}`,
            toLoc: `resv:${srcCage}:01J00000000000000000000099`,
            eventType: 'RESERVE',
          },
        ],
        routingContext: { homeCageOfSlot: () => undefined },
        signer: env.signer,
        nowDbMs: env.now + 30_000,
        demoBatchId: seedResult!.batchId,
        crashAfterStep: 'A5',
      }),
    ).rejects.toThrow(/A5/i);

    env.harness.clock.setMs(env.now + 300_000);
    const reaperDb = env.harness.createClient({ deadlineMs: 600_000 });
    const reapRes = await runScheduledReaper({
      db: reaperDb,
      jiraAsApp: env.jiraAsApp,
      kvs: env.kvs,
      signer: env.signer,
      realtime: env.realtime,
      mcpQueue: env.mcpQueue,
      prng: env.prng,
      nowMs: () => env.now + 300_000,
      staleIntentAgeMs: 60_000,
      skipMailbox: true,
    });
    expect(reapRes.core.intentsRolledForward).toBeGreaterThanOrEqual(1);
    const recoveredUnit = (
      await reaperDb.query<{ state: string; pending_intent: string | null }>(
        'SELECT state, pending_intent FROM serial_unit WHERE serial = ? LIMIT 1',
        [spareUnit.serial],
      )
    )[0]!;
    expect(recoveredUnit.state).toBe('RESERVED');
    expect(recoveredUnit.pending_intent).toBeNull();

    // L-12: 1-Click Demo Cleanup leaves ZERO rows tagged `demo_batch_id` across ALL tables
    const cleanup = await cleanupDemoBatch({
      db: reaperDb,
      batchId: seedResult!.batchId,
      jiraForCleanup: env.jiraAsApp,
      realtime: env.realtime,
      nowDbMs: env.now + 130_000,
    });
    expect(cleanup.rowsDeleted).toBeGreaterThan(2000);

    const checkTables = [
      'topo_slot',
      'serial_unit',
      'custody_leg',
      'cage_ledger_head',
      'swap_wave',
      'fault_event',
      'lot_health',
      'rma_case',
      'lineage',
    ];
    for (const tbl of checkTables) {
      const rem = await reaperDb.query<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${tbl} WHERE demo_batch_id = ?`, [
        seedResult!.batchId,
      ]);
      expect(Number(rem[0]!.cnt)).toBe(0);
    }
  });

  it('T-PERF-01..10: All SSOT §9.4 backend/solver/SQL budget classes R / M1 / M2 asserted', async () => {
    const tSeed0 = performance.now();
    const env = createE2eWorld();
    await env.init();
    expect(performance.now() - tSeed0).toBeLessThan(120_000);

    // T-PERF-01 & Class R (<= 12 stmts, <= 64 KiB, < 600 ms)
    const stmtBeforeR = env.db.getMetrics().statementCount;
    const tHall0 = performance.now();
    const hallView = await env.mainResolver.getHallView({ payload: { hall: 'H1' } });
    const hallMs = performance.now() - tHall0;
    const stmtR = env.db.getMetrics().statementCount - stmtBeforeR;
    const payloadBytes = Buffer.byteLength(JSON.stringify(hallView), 'utf8');
    expect(hallView.slotCount).toBe(2048);
    expect(stmtR).toBeLessThanOrEqual(12);
    expect(payloadBytes).toBeLessThanOrEqual(65_536);
    expect(hallMs).toBeLessThan(600);

    // T-PERF-02: Solve F <= 64 end-to-end < 2.0 s, core < 120 ms
    const tSolve0 = performance.now();
    const solved = await env.mainResolver.solve({ payload: { scopePath: 'H1' } });
    const solveE2eMs = performance.now() - tSolve0;
    expect('waveId' in solved).toBe(true);
    if (!('waveId' in solved)) return;
    expect(solveE2eMs).toBeLessThan(2_000);
    expect(solved.solverMs).toBeLessThan(120);

    // T-PERF-03 & T-PERF-04: Solve F = 256 core (< 250 ms) + Browser Worker verify on E >= 15,000 arcs (< 150 ms)
    const cages8 = Array.from({ length: 8 }, (_, i) => ({
      cageId: `SPC-${i}`,
      techCap: 40,
      laborCents: 18_000,
    }));
    const faults256 = Array.from({ length: 256 }, (_, idx) => {
      const rackNum = Math.floor(idx / 8) + 1; // 1..32 -> 256 strictly unique slots
      const rackPath = `H1.C${((rackNum - 1) % 4) + 1}.R${String(rackNum).padStart(2, '0')}`;
      return {
        slotPath: `${rackPath}.N01.G0${(idx % 8) + 1}`,
        requiredSku: 'H100-SXM5-80G',
        cooling: 'AIR' as const,
        compatBits: 1,
        minVbios: 960_000,
        rackPath,
        rateCentsHr: 240_000 - idx * 400,
        swapMin: 45,
        observedAtMs: 1_000 + idx,
        bayOk: true,
      };
    });
    const eta256: Array<{ cageId: string; rackPath: string; etaMin: number }> = [];
    for (const c of cages8) {
      for (let r = 1; r <= 32; r++) {
        eta256.push({
          cageId: c.cageId,
          rackPath: `H1.C${((r - 1) % 4) + 1}.R${String(r).padStart(2, '0')}`,
          etaMin: 15 + ((r * 7) % 90),
        });
      }
    }
    const units320 = Array.from({ length: 320 }, (_, i) => ({
      serial: `SN-P256-${String(i).padStart(4, '0')}`,
      sku: 'H100-SXM5-80G',
      vbios: 960_010 + (Math.floor(i / 8) % 8),
      cooling: 'AIR' as const,
      compatBits: 1,
      cageId: `SPC-${i % 8}`,
      lotQuarantined: false,
      ntfCount: 0,
    }));
    const scarcity8 = cages8.map((c) => ({
      cageId: c.cageId,
      sku: 'H100-SXM5-80G',
      piCents: Array.from({ length: 40 }, (_, j) => j * 5_000),
    }));
    const t256 = performance.now();
    const p256 = solveWavePlan({
      mode: 'HARD_STALL',
      faults: faults256,
      units: units320,
      cages: cages8,
      eta: eta256,
      scarcity: scarcity8,
      expedite: [{ sku: 'H100-SXM5-80G', expediteCents: 450_000, expediteEtaMin: 1440 }],
      pinned: [],
    });
    const ms256 = performance.now() - t256;
    expect(p256.verification.verified).toBe(true);
    expect(p256.certificate.arcs.length).toBeGreaterThanOrEqual(15_000);
    expect(ms256).toBeLessThan(250);

    // T-PERF-04: Browser Worker core verification over E >= 15,000 arcs strictly < 150 ms
    const tWorker15k = performance.now();
    const worker15k = verifyCertificateDetailed(p256.certificate);
    const worker15kMs = performance.now() - tWorker15k;
    expect(worker15k.verification.verified).toBe(true);
    expect(worker15kMs).toBeLessThan(150);

    // T-PERF-10 Class M2 (`commitWave` <= 8 + 20 * (#sourceCages + 1) stmts, < 2,500 ms)
    const srcCages = new Set(solved.assignments.map((a) => a.sourceCage).filter(Boolean)).size;
    const stmtBeforeM2 = env.db.getMetrics().statementCount;
    const tM2 = performance.now();
    const comm = await env.mainResolver.commitWave({
      payload: { waveId: solved.waveId, planDigest: solved.planDigest },
    });
    const m2Ms = performance.now() - tM2;
    const stmtM2 = env.db.getMetrics().statementCount - stmtBeforeM2;
    expect(stmtM2).toBeLessThanOrEqual(8 + 20 * (srcCages + 1));
    expect(m2Ms).toBeLessThan(2_500);

    // T-PERF-09 & Class M1 (`submitScan` <= 24 stmts, < 1,800 ms e2e with active 32-part bridge & async publication!)
    for (let partNo = 1; partNo <= 32; partNo++) {
      env.jiraState.props.set(`${comm.jiraIssueKey}:${patchPartPropKey(partNo)}`, {
        v: 1,
        part: partNo,
        parts: 32,
        issueKey: comm.jiraIssueKey,
        cageId: 'SPC-A',
        deltas: [],
        keyId: 'brg-active',
        sig: 'A'.repeat(86),
      });
    }
    env.jiraState.props.set(`${comm.jiraIssueKey}:${HEADER_PROP_KEY}`, {
      v: 1,
      ackState: 'PENDING',
      deltaSeq: 1,
      cageId: 'SPC-A',
      pendingCount: 32,
      bundleParts: 32,
      bundleSha256: '0'.repeat(64),
      updatedAt: env.now,
    });
    const firstSlot = solved.assignments[0]!.slotPath;
    const firstSerials = await env.getAssignSerials(solved.waveId, firstSlot, 0);
    const stmtBeforeM1 = env.db.getMetrics().statementCount;
    const tM1 = performance.now();
    const scanM1 = await env.portalResolver.submitScan({
      context: { extension: { request: { key: comm.jiraIssueKey } } },
      payload: {
        slotPath: firstSlot,
        ...(firstSerials.pulled_serial_expected ? { pulledSerial: firstSerials.pulled_serial_expected } : {}),
        installedSerial: firstSerials.assigned_serial!,
        powerOn: 'OK',
        clientRequestId: 'tperf-m1-1',
      },
    });
    const m1Ms = performance.now() - tM1;
    const stmtM1 = env.db.getMetrics().statementCount - stmtBeforeM1;
    expect(scanM1.outcome).toBe('VERIFIED');
    expect(stmtM1).toBeLessThanOrEqual(24);
    expect(m1Ms).toBeLessThan(1_800);

    // T-PERF-05: Validator < 1.5 s
    const tVal = performance.now();
    await validateSwapClosure({ issue: { key: comm.jiraIssueKey } }, { db: env.db });
    expect(performance.now() - tVal).toBeLessThan(1_500);
  });
});
