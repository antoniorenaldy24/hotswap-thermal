import type { WebTriggerRequest } from '@forge/api';

const MAX_BODY_BYTES = 262_144;
const MAX_SKEW_SECONDS = 300;

interface StaticWebTriggerOutput {
  outputKey: string;
}

function getHeader(headers: Record<string, string[]> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v[0];
  }
  return undefined;
}

function precheckStaticHeaders(req: WebTriggerRequest): StaticWebTriggerOutput | null {
  const rawBody = req.body ?? '';
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
    return { outputKey: 'invalid' };
  }
  const keyId = getHeader(req.headers, 'x-hotswap-key-id');
  const tsStr = getHeader(req.headers, 'x-hotswap-timestamp');
  const nonce = getHeader(req.headers, 'x-hotswap-nonce');
  const sig = getHeader(req.headers, 'x-hotswap-signature');
  if (!keyId || !tsStr || !nonce || !sig) {
    return { outputKey: 'invalid' };
  }
  const ts = Number(tsStr);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_SKEW_SECONDS) {
    return { outputKey: 'unauthorized' };
  }
  return null;
}

/**
 * Static webtrigger handler for `telemetry-ingest-wt` (`04` §5.8, S0-G06).
 * Always selects one static output key — zero dynamic response egress (INV-01).
 * Full HMAC dual-key + nonce replay + SQL ingest wires in WP-09.
 */
export async function ingestTelemetry(req: WebTriggerRequest): Promise<StaticWebTriggerOutput> {
  const err = precheckStaticHeaders(req);
  if (err) return err;
  return { outputKey: 'unauthorized' };
}

/**
 * Static webtrigger handler for `netbox-ack-wt` (`04` §5.8, S0-G06).
 */
export async function ackNetboxDelta(req: WebTriggerRequest): Promise<StaticWebTriggerOutput> {
  const err = precheckStaticHeaders(req);
  if (err) return err;
  return { outputKey: 'unauthorized' };
}
