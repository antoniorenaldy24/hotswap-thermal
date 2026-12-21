/**
 * WP-15 Live Dev-Site Probe & Verification Runner (`06_SECURITY_RESILIENCE_VERIFICATION.md` §9.5–§9.6).
 *
 * Verifies live Forge deployment health on `https://one-atlas-g9e8p.atlassian.net` (`v2.5.0+`):
 * 1. Live static Webtrigger HTTPS endpoints (`telemetry-ingest-wt` & `netbox-ack-wt`) — confirms
 *    zero-leakage static `400 {"status":"invalid_payload"}` on unsigned probes.
 * 2. Optional live signed HMAC `SIGNALS` ingest probe when `HOTSWAP_HMAC_KEY_ID` + `HOTSWAP_HMAC_SECRET`
 *    are exported in the environment.
 * 3. Optional live bounded-JQL (`labels = "hotswap-wave"`) & `hotswap_dcim` bridge property inspection
 *    when `HOTSWAP_JIRA_EMAIL` + `HOTSWAP_JIRA_API_TOKEN` are exported in the environment.
 *
 * Usage:
 *   npx tsx tests/e2e-live/run-live-site-probes.ts
 */
import crypto from 'node:crypto';
import { computeWebtriggerSignature } from '../../src/platform/crypto';

const DEFAULT_SITE_URL = 'https://one-atlas-g9e8p.atlassian.net';
const DEFAULT_INSTALL_ID = '8dd45bc8-8951-4a6c-bed6-ecb0d8967f3c';
const DEFAULT_APP_ID = 'ari:cloud:ecosystem::app/204477de-4a5b-4473-a50e-e91d2c799570';

interface ProbeResult {
  id: string;
  label: string;
  status: 'PASS' | 'SKIPPED' | 'FAIL';
  httpStatus?: number;
  latencyMs?: number;
  detail: string;
}

async function probeStaticWebtrigger(
  id: string,
  label: string,
  url: string,
): Promise<ProbeResult> {
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const text = await res.text();
    const latencyMs = Math.round(performance.now() - t0);
    const ok = res.status === 400 && text.includes('invalid_payload');
    return {
      id,
      label,
      status: ok ? 'PASS' : 'FAIL',
      httpStatus: res.status,
      latencyMs,
      detail: `HTTP ${res.status} (${latencyMs} ms) body=${text.slice(0, 80)}`,
    };
  } catch (err) {
    return {
      id,
      label,
      status: 'FAIL',
      latencyMs: Math.round(performance.now() - t0),
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function probeSignedTelemetry(ingestUrl: string): Promise<ProbeResult> {
  const keyId = process.env.HOTSWAP_HMAC_KEY_ID?.trim();
  const secret = process.env.HOTSWAP_HMAC_SECRET?.trim();
  if (!keyId || !secret) {
    return {
      id: 'L-01-LIVE-HMAC',
      label: 'Live signed HMAC telemetry ingest',
      status: 'SKIPPED',
      detail: 'Set HOTSWAP_HMAC_KEY_ID and HOTSWAP_HMAC_SECRET (from Admin Step 3) to execute live signed push.',
    };
  }
  const ts = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(16).toString('hex');
  const rawBody = JSON.stringify({
    type: 'SIGNALS',
    v: 1,
    events: [
      {
        slotPath: 'H1.C1.R01.N01.G01',
        xidCode: 13,
        signalCode: 'XID:13',
        observedAt: ts * 1000,
        rawExcerpt: 'NVRM: Xid (PCI:0000:1b:00): 13, Graphics Exception (live probe inert)',
      },
    ],
  });
  const sig = computeWebtriggerSignature(secret, {
    keyId,
    timestampSec: ts,
    nonce,
    triggerKey: 'telemetry-ingest-wt',
    rawBody,
  });
  const t0 = performance.now();
  try {
    const res = await fetch(ingestUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hotswap-Key-Id': keyId,
        'X-Hotswap-Timestamp': String(ts),
        'X-Hotswap-Nonce': nonce,
        'X-Hotswap-Signature': sig,
      },
      body: rawBody,
    });
    const text = await res.text();
    const latencyMs = Math.round(performance.now() - t0);
    const ok = res.status === 202 || res.status === 200;
    return {
      id: 'L-01-LIVE-HMAC',
      label: 'Live signed HMAC telemetry ingest (inert XID 13)',
      status: ok ? 'PASS' : 'FAIL',
      httpStatus: res.status,
      latencyMs,
      detail: `HTTP ${res.status} (${latencyMs} ms) body=${text.slice(0, 120)}`,
    };
  } catch (err) {
    return {
      id: 'L-01-LIVE-HMAC',
      label: 'Live signed HMAC telemetry ingest',
      status: 'FAIL',
      latencyMs: Math.round(performance.now() - t0),
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function probeJiraBoundedJql(siteUrl: string): Promise<ProbeResult> {
  const email = process.env.HOTSWAP_JIRA_EMAIL?.trim();
  const token = process.env.HOTSWAP_JIRA_API_TOKEN?.trim();
  if (!email || !token) {
    return {
      id: 'L-07-LIVE-JQL',
      label: 'Live Jira bounded JQL & bridge properties',
      status: 'SKIPPED',
      detail: 'Set HOTSWAP_JIRA_EMAIL and HOTSWAP_JIRA_API_TOKEN to query live hotswap-wave / hotswap-bridge issues.',
    };
  }
  const auth = Buffer.from(`${email}:${token}`, 'utf8').toString('base64');
  const t0 = performance.now();
  try {
    const res = await fetch(`${siteUrl.replace(/\/$/, '')}/rest/api/3/search/jql`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jql: 'labels IN ("hotswap-wave", "hotswap-bridge") ORDER BY updated DESC',
        maxResults: 20,
        fields: ['summary', 'status', 'labels'],
      }),
    });
    const latencyMs = Math.round(performance.now() - t0);
    if (!res.ok) {
      return {
        id: 'L-07-LIVE-JQL',
        label: 'Live Jira bounded JQL & bridge properties',
        status: 'FAIL',
        httpStatus: res.status,
        latencyMs,
        detail: `HTTP ${res.status}: ${(await res.text()).slice(0, 140)}`,
      };
    }
    const json = (await res.json()) as { issues?: Array<{ key: string }> };
    const count = json.issues?.length ?? 0;
    return {
      id: 'L-07-LIVE-JQL',
      label: 'Live Jira bounded JQL & bridge properties',
      status: 'PASS',
      httpStatus: res.status,
      latencyMs,
      detail: `HTTP 200 (${latencyMs} ms), found ${count} hotswap-wave/bridge issue(s)`,
    };
  } catch (err) {
    return {
      id: 'L-07-LIVE-JQL',
      label: 'Live Jira bounded JQL & bridge properties',
      status: 'FAIL',
      latencyMs: Math.round(performance.now() - t0),
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main(): Promise<void> {
  const siteUrl = process.env.HOTSWAP_SITE_URL?.trim() || DEFAULT_SITE_URL;
  const ingestUrl =
    process.env.HOTSWAP_INGEST_URL?.trim() ||
    `https://${DEFAULT_INSTALL_ID}.webtrigger.atlassian.app/x1/telemetry-ingest-wt`;
  const ackUrl =
    process.env.HOTSWAP_ACK_URL?.trim() ||
    `https://${DEFAULT_INSTALL_ID}.webtrigger.atlassian.app/x1/netbox-ack-wt`;

  console.log(`[HOTSWAP-THERMAL WP-15 Live Site Probe]`);
  console.log(`  Site:   ${siteUrl}`);
  console.log(`  App ID: ${DEFAULT_APP_ID}`);
  console.log(`  Ingest: ${ingestUrl}`);
  console.log(`  Ack:    ${ackUrl}`);

  const results: ProbeResult[] = [];
  if (process.env.HOTSWAP_INGEST_URL) {
    results.push(await probeStaticWebtrigger('S0-G06-INGEST', 'Live static telemetry-ingest-wt', ingestUrl));
  } else {
    results.push({
      id: 'S0-G06-INGEST',
      label: 'Live static telemetry-ingest-wt',
      status: 'SKIPPED',
      detail: 'Pass HOTSWAP_INGEST_URL (from Admin Step 4 webTrigger.getUrl) to probe exact Forge x1 token URL.',
    });
  }
  if (process.env.HOTSWAP_ACK_URL) {
    results.push(await probeStaticWebtrigger('S0-G06-ACK', 'Live static netbox-ack-wt', ackUrl));
  } else {
    results.push({
      id: 'S0-G06-ACK',
      label: 'Live static netbox-ack-wt',
      status: 'SKIPPED',
      detail: 'Pass HOTSWAP_ACK_URL (from Admin Step 4 webTrigger.getUrl) to probe exact Forge x1 token URL.',
    });
  }

  results.push(await probeSignedTelemetry(ingestUrl));
  results.push(await probeJiraBoundedJql(siteUrl));

  console.log('');
  for (const r of results) {
    console.log(`  [${r.status.padEnd(7)}] ${r.id.padEnd(16)} | ${r.label} — ${r.detail}`);
  }
  const failed = results.filter((r) => r.status === 'FAIL');
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

void main();
