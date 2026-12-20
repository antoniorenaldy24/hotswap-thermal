import { describe, expect, it } from 'vitest';
import { HotswapError } from '../../src/contracts/errors';
import {
  computeWebtriggerSignature,
  formatCsvRow,
  generateEd25519KeyPair,
  redactSecretsForLog,
  sanitizeCsvCell,
  signEd25519,
  verifyEd25519,
  verifyWebtriggerSignature,
} from '../../src/platform/crypto';
import {
  createAndStoreSigningKey,
  createKvsSigner,
  createMemoryKvsPort,
  getAppConfigV1,
  resolveActiveHmacSecret,
  rotateHmacSecret,
  saveAppConfigV1,
  type KvsPort,
} from '../../src/platform/kvs';
import { createFakeAsUserJiraPort, type JiraResponse } from '../../src/platform/jira/asUserPort';
import {
  DEFAULT_MAX_AS_USER_CALLS,
  isBoundedJql,
  JiraRestClient,
  MAX_PATCH_PART_PROPERTY_BYTES,
} from '../../src/platform/jira/routes';
import { LlmAdapter, selectPreferredLlmModel, type LlmSdkPort } from '../../src/platform/llm';
import {
  chunkQueueEvents,
  createQueuePort,
  MAX_BYTES_PER_PUSH,
  MAX_EVENTS_PER_PUSH,
  type QueueEventEnvelope,
} from '../../src/platform/queue';
import { RealtimePublisher, type RealtimeTransport } from '../../src/platform/realtime';
import type { HintV1 } from '../../src/contracts/hints';

function makeJsonResponse(status: number, body: unknown, headers?: Record<string, string>): JiraResponse {
  const hdrMap = new Map<string, string>(
    Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => hdrMap.get(name.toLowerCase()) ?? null },
    async json() {
      return body;
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

describe('WP-06 Platform Adapters (T-PLAT-*, T-RT-01..05, T-SEC-*)', () => {
  it('T-PLAT-CRYPTO: Ed25519 sign/verify, Webtrigger HMAC, secret redaction & CSV formula-injection guard', () => {
    const pair = generateEd25519KeyPair();
    const sig = signEd25519(pair.privateKeyPkcs8B64, 'HOTSWAP-ROOT-v1|SPC-A|1|abc|intent1');
    expect(verifyEd25519(pair.publicKeySpkiB64Url, 'HOTSWAP-ROOT-v1|SPC-A|1|abc|intent1', sig)).toBe(true);
    expect(verifyEd25519(pair.publicKeySpkiB64Url, 'HOTSWAP-ROOT-v1|SPC-A|1|abd|intent1', sig)).toBe(false);

    const macInput = {
      keyId: 'hk-01',
      timestampSec: 1766400000,
      nonce: 'abcDEF1234567890abcdef',
      triggerKey: 'telemetry-ingest-wt',
      rawBody: '{"v":1,"type":"SIGNALS","events":[]}',
    };
    const wtSig = computeWebtriggerSignature('super-secret-value', macInput);
    expect(wtSig).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(verifyWebtriggerSignature('super-secret-value', macInput, wtSig)).toBe(true);
    expect(verifyWebtriggerSignature('wrong-secret', macInput, wtSig)).toBe(false);
    expect(verifyWebtriggerSignature('super-secret-value', { ...macInput, rawBody: '{}' }, wtSig)).toBe(false);

    // Log redaction (`06` §7.2: keys matching /secret|token|sk:|hmac/i)
    const redacted = redactSecretsForLog({
      ok: true,
      hmacSecret: 'leaked-1',
      apiToken: 'leaked-2',
      'sk:custody:k1': 'leaked-3',
      nested: { rawValue: 'sk:bridge:b1', safe: 'SPC-A' },
    }) as Record<string, unknown>;
    expect(redacted.hmacSecret).toBe('[REDACTED]');
    expect(redacted.apiToken).toBe('[REDACTED]');
    expect(redacted['sk:custody:k1']).toBe('[REDACTED]');
    expect((redacted.nested as Record<string, unknown>).rawValue).toBe('[REDACTED]');
    expect((redacted.nested as Record<string, unknown>).safe).toBe('SPC-A');

    // CSV formula-injection guard (`06` §7.1)
    expect(sanitizeCsvCell('=CMD|"/C calc"!A0')).toBe('"\'=CMD|""/C calc""!A0"');
    expect(sanitizeCsvCell('+1234')).toBe("'+1234");
    expect(sanitizeCsvCell('-1234')).toBe("'-1234");
    expect(sanitizeCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(sanitizeCsvCell('  =HYPERLINK("x")')).toBe('"\'  =HYPERLINK(""x"")"');
    expect(formatCsvRow(['H1.C2.R12.N03.G04', 'DEMO-H100-00001', '=1+1'])).toBe(
      "H1.C2.R12.N03.G04,DEMO-H100-00001,'=1+1",
    );
  });

  it('T-PLAT-KVS: dual-key HMAC 7d rotation, Ed25519 custody/bridge signing & KVS failure UNSIGNED fallback', async () => {
    const kvs = createMemoryKvsPort();
    const t0 = 1_766_400_000_000;

    const r1 = await rotateHmacSecret(kvs, 'hk-1', t0);
    expect(r1.secretOnce.length).toBeGreaterThan(30);
    expect(r1.previousKeyId).toBeNull();
    expect(await resolveActiveHmacSecret(kvs, 'hk-1', t0 + 1000)).toBe(r1.secretOnce);

    const r2 = await rotateHmacSecret(kvs, 'hk-2', t0 + 1000);
    expect(r2.previousKeyId).toBe('hk-1');
    // Both current and previous valid inside 7d grace window
    expect(await resolveActiveHmacSecret(kvs, 'hk-2', t0 + 2000)).toBe(r2.secretOnce);
    expect(await resolveActiveHmacSecret(kvs, 'hk-1', t0 + 2000)).toBe(r1.secretOnce);
    // Previous expired after 7 days
    expect(await resolveActiveHmacSecret(kvs, 'hk-1', r2.previousValidUntil + 1)).toBeNull();

    // Ed25519 custody & bridge keys (private keys stay in secrets only)
    const cKey = await createAndStoreSigningKey(kvs, 'CUSTODY', 'cus-01');
    const bKey = await createAndStoreSigningKey(kvs, 'BRIDGE', 'brg-01');
    expect('privateKeyPkcs8B64' in cKey).toBe(false);
    expect(kvs.secrets.has('sk:custody:cus-01')).toBe(true);
    expect(kvs.secrets.has('sk:bridge:brg-01')).toBe(true);

    const signer = createKvsSigner(kvs);
    const rootPayload = new TextEncoder().encode(
      `HOTSWAP-ROOT-v1|SPC-A|1|${'a'.repeat(64)}|01JABCDEFGHJKMNPQRSTVWXYZ0`,
    );
    const rootSig = await signer.signRoot(rootPayload);
    expect(rootSig?.keyId).toBe('cus-01');
    expect(verifyEd25519(cKey.publicKeySpkiB64Url, rootPayload, rootSig!.sigB64)).toBe(true);

    const bundleSig = await signer.signNetboxBundle('[{"v":1}]');
    expect(bundleSig?.keyId).toBe('brg-01');
    expect(bKey.publicKeySpkiB64Url.length).toBeGreaterThan(20);

    // KVS outage gracefully yields null so P-APPEND commits UNSIGNED (`02` §3.5, `06` §7.5)
    const brokenKvs: KvsPort = {
      async get() {
        throw new Error('KVS down');
      },
      async set() {},
      async delete() {},
      async getSecret() {
        throw new Error('KVS down');
      },
      async setSecret() {},
      async deleteSecret() {},
    };
    const fallbackSigner = createKvsSigner(brokenKvs);
    expect(await fallbackSigner.signRoot(rootPayload)).toBeNull();

    await saveAppConfigV1(kvs, { opsProjectKey: 'ITO' });
    const cfg = await getAppConfigV1(kvs);
    expect(cfg?.opsProjectKey).toBe('ITO');
  });

  it('T-PLAT-JIRA: bounded JQL, 429 retry/backoff, call budget, no raiseOnBehalfOf & 30KB property guard', async () => {
    expect(isBoundedJql('ORDER BY updated DESC')).toBe(false);
    expect(isBoundedJql('labels = "hotswap-wave" ORDER BY updated DESC')).toBe(true);

    const calls: Array<{ url: string; method?: string; body?: string; headers?: Record<string, string> }> = [];
    let fail429Count = 2;

    const fakePort = createFakeAsUserJiraPort(async (pathWithQuery, init) => {
      const url = String((pathWithQuery as unknown as { value?: string }).value ?? pathWithQuery);
      calls.push({ url, method: init?.method, body: init?.body, headers: init?.headers });
      if (url.includes('/search/jql') && fail429Count > 0) {
        fail429Count--;
        return makeJsonResponse(429, { error: 'rate limited' }, { 'retry-after': '1' });
      }
      if (url.includes('/search/jql')) {
        return makeJsonResponse(200, { issues: [{ key: 'ITO-10', fields: { labels: ['hotswap-wave'] } }] });
      }
      if (url.includes('/servicedeskapi/request')) {
        return makeJsonResponse(201, { issueKey: 'ITO-99' });
      }
      if (url.includes('/attachments')) {
        return makeJsonResponse(200, [{ id: '1' }]);
      }
      return makeJsonResponse(200, {});
    });

    const sleeps: number[] = [];
    const client = new JiraRestClient(fakePort, {
      maxCalls: DEFAULT_MAX_AS_USER_CALLS,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    // Unbounded JQL rejected before HTTP call
    await expect(client.searchIssuesJql('ORDER BY updated DESC')).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });

    // 429 retried twice with Retry-After then succeeds
    const searchRes = await client.searchIssuesJql('labels = "hotswap-wave"');
    expect(searchRes.ok).toBe(true);
    expect(searchRes.issues[0]?.key).toBe('ITO-10');
    expect(sleeps).toEqual([1000, 1000]);

    // JSM create NEVER includes raiseOnBehalfOf
    const jsmRes = await client.createJsmRequest({
      serviceDeskId: '2',
      requestTypeId: '27',
      summary: 'Wave 1',
      description: 'Swap 2 GPUs',
      requestParticipants: ['acc-1', 'acc-1', 'acc-2'],
    });
    expect(jsmRes.ok).toBe(true);
    expect(jsmRes.issueKey).toBe('ITO-99');
    const jsmBody = JSON.parse(calls.find((c) => c.url.includes('/servicedeskapi/request'))!.body!) as Record<
      string,
      unknown
    >;
    expect('raiseOnBehalfOf' in jsmBody).toBe(false);
    expect(jsmBody.requestParticipants).toEqual(['acc-1', 'acc-2']);

    // Property size limit enforced before network call
    const huge = { blob: 'x'.repeat(MAX_PATCH_PART_PROPERTY_BYTES + 100) };
    await expect(
      client.putIssueProperty('ITO-99', 'hotswap_dcim_patches_01', huge, MAX_PATCH_PART_PROPERTY_BYTES),
    ).rejects.toMatchObject({ code: 'E_INPUT_TOO_LARGE' });

    // Attachment upload sends X-Atlassian-Token: no-check
    const att = await client.uploadAttachment('ITO-99', 'lemon-pack.json', '{"v":1}');
    expect(att.ok).toBe(true);
    const attCall = calls.find((c) => c.url.includes('/attachments'))!;
    expect(attCall.headers?.['X-Atlassian-Token']).toBe('no-check');

    // Call budget enforcement (> 6 calls -> E_RATE_LIMITED)
    await client.getMyself(); // call #6
    await expect(client.getMyself()).rejects.toMatchObject({ code: 'E_RATE_LIMITED' });
  });

  it('T-PLAT-LLM: selects latest claude-sonnet-5-5 -> 5 -> 4-6, caches 1h, backs off on 429', async () => {
    expect(
      selectPreferredLlmModel([
        { model: 'claude-opus-5-5', class: 'opus', status: 'active' },
        { model: 'claude-sonnet-4-6', class: 'sonnet', status: 'active' },
        { model: 'claude-sonnet-5-5', class: 'sonnet', status: 'active' },
        { model: 'claude-haiku-5-5', class: 'haiku', status: 'active' },
        { model: 'claude-sonnet-9-9', class: 'sonnet', status: 'deprecated' },
      ]),
    ).toBe('claude-sonnet-5-5');

    const kvs = createMemoryKvsPort();
    let now = 1_766_400_000_000;
    let listCalls = 0;
    let trigger429 = false;
    const sdk: LlmSdkPort = {
      async list() {
        listCalls++;
        return {
          models: [
            { model: 'claude-haiku-5-5', class: 'haiku', status: 'active' },
            { model: 'claude-sonnet-5-5', class: 'sonnet', status: 'active' },
          ],
        };
      },
      async chat() {
        if (trigger429) {
          const e = new Error('429 rate limit exceeded') as Error & { status: number; retryAfterMs: number };
          e.status = 429;
          e.retryAfterMs = 30_000;
          throw e;
        }
        return { text: '## Summary\nSwap complete.', finishReason: 'end_turn' };
      },
    };

    const adapter = new LlmAdapter(sdk, kvs, () => now);
    const r1 = await adapter.generateProse({ systemPrompt: 'sys', userPrompt: 'usr' });
    expect(r1.ok).toBe(true);
    expect(r1.model).toBe('claude-sonnet-5-5');
    const r2 = await adapter.generateProse({ systemPrompt: 'sys', userPrompt: 'usr' });
    expect(r2.ok).toBe(true);
    expect(listCalls).toBe(1); // 1h KVS cache hit

    trigger429 = true;
    const r3 = await adapter.generateProse({ systemPrompt: 'sys', userPrompt: 'usr' });
    expect(r3.ok).toBe(false);
    expect(r3.reason).toBe('RATE_LIMITED');

    // Within backoff window -> immediately returns RATE_LIMITED without calling SDK
    trigger429 = false;
    const r4 = await adapter.generateProse({ systemPrompt: 'sys', userPrompt: 'usr' });
    expect(r4.ok).toBe(false);
    expect(r4.reason).toBe('RATE_LIMITED');

    // After backoff expires -> succeeds again
    now += 31_000;
    const r5 = await adapter.generateProse({ systemPrompt: 'sys', userPrompt: 'usr' });
    expect(r5.ok).toBe(true);
  });

  it('T-PLAT-QUEUE: chunks async pushes strictly within <= 50 events and <= 200 KB per push', async () => {
    const events: QueueEventEnvelope[] = Array.from({ length: 120 }, (_, i) => ({
      body: { jobType: 'PUBLISH_PROPERTIES', params: { issueKey: `ITO-${i + 1}` } },
    }));
    const chunks = chunkQueueEvents(events);
    expect(chunks.length).toBe(3);
    expect(chunks.every((c) => c.length <= MAX_EVENTS_PER_PUSH)).toBe(true);

    // Byte-size chunking
    const bigEvents: QueueEventEnvelope[] = Array.from({ length: 10 }, (_, i) => ({
      body: { jobType: 'APPLY_SIGNALS', params: { idx: i, pad: 'a'.repeat(50_000) } },
    }));
    const bigChunks = chunkQueueEvents(bigEvents);
    expect(bigChunks.length).toBeGreaterThanOrEqual(3);
    for (const ch of bigChunks) {
      expect(Buffer.byteLength(JSON.stringify(ch), 'utf8')).toBeLessThanOrEqual(MAX_BYTES_PER_PUSH);
    }

    let pushCount = 0;
    const qp = createQueuePort({
      async push() {
        pushCount++;
        return { jobId: `j-${pushCount}` };
      },
    });
    const res = await qp.pushBatch(events);
    expect(res.batchCount).toBe(3);
    expect(pushCount).toBe(3);
  });

  it('T-RT-01..05: HintV1 rejects costs/free text, collapses > 64 slots, enforces 5/s & 1/s caps, degrades safely', async () => {
    const published: HintV1[] = [];
    let failTransport = false;
    const transport: RealtimeTransport = {
      async publish(_channel, payload) {
        if (failTransport) throw new Error('realtime down');
        published.push(payload);
        return { ok: true };
      },
    };
    let now = 1_766_400_000_000;
    const pub = new RealtimePublisher(transport, () => now);

    // T-RT-01: extra cost/free-text fields rejected strictly (INV-14)
    const badHint = {
      v: 1,
      eventId: '01JABCDEFGHJKMNPQRSTVWXYZ0',
      type: 'FAULT_RECORDED',
      refs: { slotPaths: ['H1.C2.R12.N03.G04'], costCents: 12000 },
      at: now,
    } as unknown as HintV1;
    await expect(pub.publishHint(badHint)).rejects.toBeInstanceOf(HotswapError);

    // T-RT-02: > 64 slotPaths collapses to hall-level refresh
    const manySlots = Array.from({ length: 70 }, (_, i) => {
      const r = String(Math.floor(i / 8) + 1).padStart(2, '0');
      const g = String((i % 8) + 1).padStart(2, '0');
      return `H1.C1.R${r}.N01.G${g}`;
    });
    const bigRes = await pub.publishHint({
      v: 1,
      eventId: '01JABCDEFGHJKMNPQRSTVWXYZ1',
      type: 'SLOT_STATE_CHANGED',
      refs: { slotPaths: manySlots },
      at: now,
    });
    expect(bigRes.published).toBe(true);
    expect(published[0]?.refs.slotPaths).toBeUndefined();
    expect(published[0]?.refs.hall).toBe('H1');

    // T-RT-03: interactive soft cap 5/s (already published 1 above -> next 4 succeed, 6th throttled)
    for (let i = 2; i <= 5; i++) {
      const r = await pub.publishHint({
        v: 1,
        eventId: `01JABCDEFGHJKMNPQRSTVWXYZ${i}`,
        type: 'FAULT_RECORDED',
        refs: { hall: 'H1' },
        at: now,
      });
      expect(r.published).toBe(true);
    }
    const throttled = await pub.publishHint({
      v: 1,
      eventId: '01JABCDEFGHJKMNPQRSTVWXYZ6',
      type: 'FAULT_RECORDED',
      refs: { hall: 'H1' },
      at: now,
    });
    expect(throttled.throttled).toBe(true);
    expect(throttled.published).toBe(false);

    // T-RT-05: batch job <= 1/sec per batchKey
    const b1 = await pub.publishHint(
      { v: 1, eventId: '01JABCDEFGHJKMNPQRSTVWXYZ7', type: 'SEED_PROGRESS', refs: { hall: 'H1' }, at: now },
      { batchKey: 'seed:1' },
    );
    const b2 = await pub.publishHint(
      { v: 1, eventId: '01JABCDEFGHJKMNPQRSTVWXYZ8', type: 'SEED_PROGRESS', refs: { hall: 'H1' }, at: now + 200 },
      { batchKey: 'seed:1' },
    );
    expect(b1.published).toBe(true);
    expect(b2.throttled).toBe(true);

    // T-RT-04: transport outage degrades gracefully without throwing
    now += 2000;
    failTransport = true;
    const deg = await pub.publishHint({
      v: 1,
      eventId: '01JABCDEFGHJKMNPQRSTVWXYZ9',
      type: 'WAVE_VERIFIED',
      refs: { hall: 'H1' },
      at: now,
    });
    expect(deg.published).toBe(false);
    expect(deg.degraded).toBe(true);
  });
});
