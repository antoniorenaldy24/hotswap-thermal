/**
 * Static Webtriggers (`telemetry-ingest-wt`, `netbox-ack-wt`) (`04` §5.8, INV-01, S0-G06, T-WT-01..08).
 *
 * CRITICAL INVARIANTS:
 * - Returns ONLY static `{ outputKey }` declared in `manifest.yml` — zero dynamic response egress (INV-01).
 * - Verifies body size (`<= 256 KiB`), headers, timestamp skew (`±300 s`), dual-key HMAC (`timingSafeEqual`),
 *   and single-use nonce (`INSERT IGNORE webhook_nonce`, TTL 900 s) BEFORE parsing or persisting any business rows.
 * - Never calls `asApp` synchronously — ACKs and signal application are deferred to `async-worker`.
 */
import type { WebTriggerRequest } from '@forge/api';
import {
  AckV1Schema,
  HotswapError,
  IngestBodyV1Schema,
  type AckV1,
} from '../contracts/index';
import { canonicalizeJson } from '../core/jcs';
import { computeFaultDedupeHash, parseNvidiaLog } from '../core/logParser';
import { sha256Hex } from '../core/ports';
import { generateUlid, type PrngPort } from '../core/ulid';
import {
  loadResolutionContextFromDb,
  verifyByTelemetrySighting,
} from '../app/faults/faultService';
import { DbClient } from '../db/client';
import { findSlotOccupantAtTime } from '../db/custodyRepo';
import { insertSnapshot, insertSnapshotRowsBatch, listSnapshotRowsKeyset } from '../db/driftRepo';
import { insertFaultEventIgnore } from '../db/faultRepo';
import { getSerialByUuid } from '../db/inventoryRepo';
import { enqueueJobRow } from '../db/jobRepo';
import { consumeWebhookNonce } from '../db/securityRepo';
import { getSlotByPath, type TopoSlotRow } from '../db/topoRepo';
import {
  computeWebhookNonceHash,
  createCryptoPrngPort,
  fromBase64Url,
  verifyWebtriggerSignature,
  WEBTRIGGER_MAX_BODY_BYTES,
  WEBTRIGGER_MAX_SKEW_SEC,
  WEBTRIGGER_NONCE_TTL_MS,
} from '../platform/crypto';
import {
  createForgeKvsPort,
  resolveActiveHmacSecret,
  type KvsPort,
} from '../platform/kvs';
import { createForgeQueuePort, type QueuePort } from '../platform/queue';

export const TELEMETRY_TRIGGER_KEY = 'telemetry-ingest-wt';
export const NETBOX_ACK_TRIGGER_KEY = 'netbox-ack-wt';

export type TelemetryOutputKey = 'accepted' | 'duplicate' | 'unauthorized' | 'invalid' | 'busy';
export type NetboxAckOutputKey = 'acked' | 'duplicate' | 'unauthorized' | 'invalid' | 'busy';

export interface StaticWebTriggerOutput<K extends string = string> {
  outputKey: K;
}

export interface WebtriggerDeps {
  db?: DbClient;
  kvs?: KvsPort;
  queue?: QueuePort;
  prng?: PrngPort;
  nowMs?: () => number;
}

function getHeader(
  headers: Record<string, string[] | string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

function isValidNonceFormat(nonce: string): boolean {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return false;
  const bytes = fromBase64Url(nonce);
  return bytes.length >= 16 && bytes.length <= 32;
}

function isBackpressureError(err: unknown): boolean {
  if (err instanceof HotswapError) {
    return (
      err.code === 'E_SQL_BUDGET' ||
      err.code === 'E_CONFLICT_BUSY' ||
      err.code === 'E_RATE_LIMITED' ||
      err.code === 'E_TIMEOUT'
    );
  }
  return false;
}

export interface VerifiedWebtriggerAuth {
  ok: true;
  keyId: string;
  rawBody: string;
  nowMs: number;
}

export interface FailedWebtriggerAuth {
  ok: false;
  outputKey: 'invalid' | 'unauthorized' | 'duplicate' | 'busy';
}

/**
 * Shared 5-step static webtrigger auth + nonce verification (`04` §5.8 steps 1–5).
 * Also reused by F-S0-04 property mailbox ACK verification.
 */
export async function verifyWebtriggerHeadersAndNonce(params: {
  rawBody: string;
  keyId?: string;
  timestampStr?: string;
  nonce?: string;
  signature?: string;
  triggerKey: string;
  db: DbClient;
  kvs: KvsPort;
  nowMs: number;
}): Promise<VerifiedWebtriggerAuth | FailedWebtriggerAuth> {
  // Step 1: Body <= 256 KiB and required headers present
  if (Buffer.byteLength(params.rawBody, 'utf8') > WEBTRIGGER_MAX_BODY_BYTES) {
    return { ok: false, outputKey: 'invalid' };
  }
  if (!params.keyId || !params.timestampStr || !params.nonce || !params.signature) {
    return { ok: false, outputKey: 'invalid' };
  }
  if (!isValidNonceFormat(params.nonce)) {
    return { ok: false, outputKey: 'invalid' };
  }

  // Step 2: Timestamp skew |now - ts| <= 300 s
  const ts = Number(params.timestampStr);
  const nowSec = Math.floor(params.nowMs / 1000);
  if (!Number.isInteger(ts) || Math.abs(nowSec - ts) > WEBTRIGGER_MAX_SKEW_SEC) {
    return { ok: false, outputKey: 'unauthorized' };
  }

  // Step 3: Dual-key lookup (current OR previous while now < previousValidUntil)
  let secret: string | null;
  try {
    secret = await resolveActiveHmacSecret(params.kvs, params.keyId, params.nowMs);
  } catch {
    return { ok: false, outputKey: 'unauthorized' };
  }
  if (!secret) {
    return { ok: false, outputKey: 'unauthorized' };
  }

  // Step 4: Constant-time HMAC verification BEFORE any DB write!
  const sigValid = verifyWebtriggerSignature(
    secret,
    {
      keyId: params.keyId,
      timestampSec: params.timestampStr,
      nonce: params.nonce,
      triggerKey: params.triggerKey,
      rawBody: params.rawBody,
    },
    params.signature,
  );
  if (!sigValid) {
    return { ok: false, outputKey: 'unauthorized' };
  }

  // Step 5: Single-use nonce insert (TTL 900 s) -> 0 rows = duplicate
  try {
    const nowDb = await params.db.nowDbMs();
    const fresh = await consumeWebhookNonce(
      params.db,
      computeWebhookNonceHash(params.keyId, params.nonce),
      params.keyId,
      nowDb + WEBTRIGGER_NONCE_TTL_MS,
    );
    if (!fresh) {
      return { ok: false, outputKey: 'duplicate' };
    }
  } catch (err) {
    if (isBackpressureError(err)) {
      return { ok: false, outputKey: 'busy' };
    }
    throw err;
  }

  return { ok: true, keyId: params.keyId, rawBody: params.rawBody, nowMs: params.nowMs };
}

/**
 * Injectable handler for `telemetry-ingest-wt` (`SIGNALS`, `SNAPSHOT_BEGIN`, `SNAPSHOT_CHUNK`, `SNAPSHOT_COMMIT`).
 */
export async function handleTelemetryIngest(
  req: Pick<WebTriggerRequest, 'body' | 'headers'>,
  deps?: WebtriggerDeps,
): Promise<StaticWebTriggerOutput<TelemetryOutputKey>> {
  const nowMs = deps?.nowMs ?? (() => Date.now());
  const db = deps?.db ?? new DbClient({ clock: { nowMs } });
  const kvs = deps?.kvs ?? createForgeKvsPort();
  const queue = deps?.queue ?? createForgeQueuePort();
  const prng = deps?.prng ?? createCryptoPrngPort();
  const rawBody = typeof req.body === 'string' ? req.body : '';

  try {
    const auth = await verifyWebtriggerHeadersAndNonce({
      rawBody,
      keyId: getHeader(req.headers as Record<string, string[] | string>, 'x-hotswap-key-id'),
      timestampStr: getHeader(req.headers as Record<string, string[] | string>, 'x-hotswap-timestamp'),
      nonce: getHeader(req.headers as Record<string, string[] | string>, 'x-hotswap-nonce'),
      signature: getHeader(req.headers as Record<string, string[] | string>, 'x-hotswap-signature'),
      triggerKey: TELEMETRY_TRIGGER_KEY,
      db,
      kvs,
      nowMs: nowMs(),
    });
    if (!auth.ok) return { outputKey: auth.outputKey };

    // Step 6: JSON + Zod validation
    let jsonBody: unknown;
    try {
      jsonBody = JSON.parse(rawBody);
    } catch {
      return { outputKey: 'invalid' };
    }
    const parsed = IngestBodyV1Schema.safeParse(jsonBody);
    if (!parsed.success) {
      return { outputKey: 'invalid' };
    }

    const nowDb = await db.nowDbMs();
    const body = parsed.data;

    // Step 7: Dispatch by ingest variant
    switch (body.type) {
      case 'SIGNALS': {
        const resCtx = await loadResolutionContextFromDb(db);
        const parsedSignals = parseNvidiaLog(JSON.stringify(body.events), {
          ingestTimeMs: nowDb,
          resolutionContext: resCtx,
        }).signals;

        // Enforce topo_slot existence and Step 3 serial attribution (`03` §4.1.2, B3) before dedupe & insert
        const slotCache = new Map<string, TopoSlotRow>();
        let insertedAny = false;
        for (const sig of parsedSignals) {
          const sp = sig.resolution.slotPath;
          if (!sp) continue;
          let slot = slotCache.get(sp);
          if (!slot) {
            const fetched = await getSlotByPath(db, sp);
            if (!fetched) continue;
            slotCache.set(sp, fetched);
            slot = fetched;
          }

          let attributedSerial = sig.resolution.attributedSerial ?? sig.serial ?? null;
          if (!attributedSerial) {
            if (sig.gpuUuid) {
              const unit = await getSerialByUuid(db, sig.gpuUuid);
              if (unit) attributedSerial = String(unit.serial);
            }
            if (!attributedSerial) {
              const occ = await findSlotOccupantAtTime(
                db,
                sp,
                String(slot.home_cage_id),
                sig.observedAtMs,
              );
              if (occ.serial) {
                attributedSerial = occ.serial;
              } else if (!occ.unattributedReason && slot.installed_sn) {
                attributedSerial = String(slot.installed_sn);
              }
            }
          }

          const dedupeHash = computeFaultDedupeHash({
            slotPath: sp,
            gpuUuid: sig.gpuUuid ?? null,
            serial: attributedSerial,
            signalCode: sig.signalCode,
            observedAtMs: sig.observedAtMs,
          });
          const ins = await insertFaultEventIgnore(db, {
            dedupe_hash: dedupeHash,
            event_id: generateUlid({ nowMs: () => nowDb }, prng),
            slot_path: sp,
            serial: attributedSerial,
            gpu_uuid: sig.gpuUuid ?? null,
            signal_code: sig.signalCode,
            xid_code: sig.xidCode ?? null,
            fault_axis: sig.axis,
            policy: sig.policy,
            observed_at: sig.observedAtMs,
            observed_src: sig.observedSrc,
            ingest_channel: 'WEBTRIGGER',
            raw_excerpt: sig.rawExcerpt.slice(0, 255),
            reporter: `wt:${auth.keyId}`,
            applied_at: 0,
            demo_batch_id: null,
          });
          if (ins.inserted) insertedAny = true;
        }

        if (insertedAny) {
          const jobId = generateUlid({ nowMs: () => nowDb }, prng);
          const enq = await enqueueJobRow(db, {
            jobId,
            jobType: 'APPLY_SIGNALS',
            coalesceKey: 'apply-signals',
            paramsJson: JSON.stringify({ keyId: auth.keyId }),
            createdBy: `wt:${auth.keyId}`,
            nowDbMs: nowDb,
          });
          if (enq.enqueued) {
            await queue.pushOne({
              body: { jobId, jobType: 'APPLY_SIGNALS', params: { keyId: auth.keyId } },
            });
          }
        }
        return { outputKey: 'accepted' };
      }

      case 'SNAPSHOT_BEGIN': {
        const existing = await db.query<{ snapshot_id: string }>(
          'SELECT snapshot_id FROM snapshot WHERE snapshot_id = ? LIMIT 1',
          [body.snapshotId],
        );
        if (existing.length === 0) {
          await insertSnapshot(db, {
            snapshot_id: body.snapshotId,
            kind: body.kind,
            source: 'WEBTRIGGER',
            status: 'UPLOADING',
            expected_chunks: body.expectedChunks,
            received_chunks: 0,
            row_count: 0,
            content_sha: null,
            coverage_json: body.coverage ? JSON.stringify(body.coverage) : null,
            created_at: nowDb,
            created_by: `wt:${auth.keyId}`,
            demo_batch_id: null,
          });
        }
        return { outputKey: 'accepted' };
      }

      case 'SNAPSHOT_CHUNK': {
        const snapRows = await db.query<{ status: string; expected_chunks: number }>(
          'SELECT status, expected_chunks FROM snapshot WHERE snapshot_id = ? LIMIT 1',
          [body.snapshotId],
        );
        const snap = snapRows[0];
        if (!snap || snap.status !== 'UPLOADING' || body.chunkNo > Number(snap.expected_chunks)) {
          return { outputKey: 'invalid' };
        }
        // ARM-13: Key SNAPSHOT_CHUNK idempotently by (snapshotId, chunkNo, chunkSha)
        const computedChunkSha = sha256Hex(canonicalizeJson(body.rows));
        if (body.chunkSha && body.chunkSha !== computedChunkSha) {
          return { outputKey: 'invalid' };
        }
        const existingChunk = await db.query<{ chunk_sha: string }>(
          'SELECT chunk_sha FROM snapshot_chunk_log WHERE snapshot_id = ? AND chunk_no = ? LIMIT 1',
          [body.snapshotId, body.chunkNo],
        );
        if (existingChunk.length > 0) {
          // Identical duplicate = idempotent no-op; conflicting content for same chunkNo = rejected!
          return String(existingChunk[0]!.chunk_sha) === computedChunkSha
            ? { outputKey: 'accepted' }
            : { outputKey: 'invalid' };
        }
        const insLog = await db.execute(
          'INSERT IGNORE INTO snapshot_chunk_log (snapshot_id, chunk_no, chunk_sha, row_count, received_at) VALUES (?, ?, ?, ?, ?)',
          [body.snapshotId, body.chunkNo, computedChunkSha, body.rows.length, nowDb],
        );
        if (insLog.affectedRows === 0) {
          const raced = await db.query<{ chunk_sha: string }>(
            'SELECT chunk_sha FROM snapshot_chunk_log WHERE snapshot_id = ? AND chunk_no = ? LIMIT 1',
            [body.snapshotId, body.chunkNo],
          );
          return raced[0] && String(raced[0].chunk_sha) === computedChunkSha
            ? { outputKey: 'accepted' }
            : { outputKey: 'invalid' };
        }
        await insertSnapshotRowsBatch(
          db,
          body.rows.map((r) => ({
            snapshot_id: body.snapshotId,
            slot_path: r.slotPath,
            serial: r.serial ?? null,
            ext_id: r.extId ?? null,
            ext_selector: r.extSelector ?? null,
            demo_batch_id: null,
          })),
        );
        await db.execute(
          "UPDATE snapshot SET received_chunks = received_chunks + 1, row_count = row_count + ? WHERE snapshot_id = ? AND status = 'UPLOADING'",
          [body.rows.length, body.snapshotId],
        );
        return { outputKey: 'accepted' };
      }

      case 'THERMAL_SAMPLES': {
        // X2 Thermal Twin (`I-TWIN-1..2`): Rollups are NEVER written on interactive webtrigger paths;
        // stage bounded batch in KVS + enqueue background APPLY_THERMAL_TELEMETRY job on 900s consumer!
        const batchId = generateUlid({ nowMs: () => nowDb }, prng);
        const batchKey = `thermal:batch:${batchId}`;
        await kvs.set(batchKey, { samples: body.samples, keyId: auth.keyId, receivedAt: nowDb });
        const jobId = generateUlid({ nowMs: () => nowDb }, prng);
        const enq = await enqueueJobRow(db, {
          jobId,
          jobType: 'APPLY_THERMAL_TELEMETRY',
          paramsJson: JSON.stringify({ batchKey, sampleCount: body.samples.length, keyId: auth.keyId }),
          createdBy: `wt:${auth.keyId}`,
          nowDbMs: nowDb,
        });
        if (enq.enqueued) {
          await queue.pushOne({
            body: {
              jobId,
              jobType: 'APPLY_THERMAL_TELEMETRY',
              params: { batchKey, sampleCount: body.samples.length, keyId: auth.keyId },
            },
          });
        }
        return { outputKey: 'accepted' };
      }

      case 'SNAPSHOT_COMMIT': {
        const snapRows = await db.query<{
          kind: string;
          status: string;
          expected_chunks: number;
          received_chunks: number;
          content_sha: string | null;
        }>(
          'SELECT kind, status, expected_chunks, received_chunks, content_sha FROM snapshot WHERE snapshot_id = ? LIMIT 1',
          [body.snapshotId],
        );
        const snap = snapRows[0];
        if (!snap) return { outputKey: 'invalid' };
        if (snap.status === 'READY') {
          return snap.content_sha === body.contentSha ? { outputKey: 'accepted' } : { outputKey: 'invalid' };
        }
        if (snap.status !== 'UPLOADING' || Number(snap.received_chunks) < Number(snap.expected_chunks)) {
          return { outputKey: 'invalid' };
        }

        // Compute deterministic canonical content SHA over all uploaded rows in ASCII slot_path order
        const allRows: Array<{
          slotPath: string;
          serial: string | null;
          extId: number | null;
          extSelector: string | null;
        }> = [];
        let cursor: string | null = null;
        for (;;) {
          const page = await listSnapshotRowsKeyset(db, body.snapshotId, cursor, 2000);
          for (const r of page) {
            allRows.push({
              slotPath: String(r.slot_path),
              serial: r.serial ? String(r.serial) : null,
              extId: r.ext_id !== null ? Number(r.ext_id) : null,
              extSelector: r.ext_selector ? String(r.ext_selector) : null,
            });
          }
          if (page.length < 2000) break;
          cursor = String(page[page.length - 1]!.slot_path);
        }

        const actualSha = sha256Hex(canonicalizeJson(allRows));
        if (actualSha !== body.contentSha) {
          await db.execute("UPDATE snapshot SET status = 'FAILED' WHERE snapshot_id = ?", [body.snapshotId]);
          return { outputKey: 'invalid' };
        }

        await db.execute(
          "UPDATE snapshot SET status = 'READY', row_count = ?, content_sha = ? WHERE snapshot_id = ? AND status = 'UPLOADING'",
          [allRows.length, actualSha, body.snapshotId],
        );

        // Wire TELEMETRY snapshot sightings to power-on verification (`02` §3.3.5 row 6, T-PORTAL-11)
        if (snap.kind === 'TELEMETRY' && allRows.length > 0) {
          const pendingSlots = await db.queryLimited<{ slot_path: string }>(
            "SELECT DISTINCT a.slot_path FROM swap_assignment a JOIN swap_wave w ON w.wave_id = a.wave_id WHERE w.status = 'ACTIVE' AND a.scan_state = 'INSTALLED_SCANNED' LIMIT ?",
            [],
            200,
          );
          if (pendingSlots.length > 0) {
            const pendingSet = new Set(pendingSlots.map((r) => String(r.slot_path)));
            for (const row of allRows) {
              if (!row.serial || !pendingSet.has(row.slotPath)) continue;
              await verifyByTelemetrySighting(
                { db, prng },
                { slotPath: row.slotPath, observedSerial: row.serial, nowDbMs: nowDb },
              ).catch(() => undefined);
            }
          }
        }
        return { outputKey: 'accepted' };
      }
    }
  } catch (err) {
    if (isBackpressureError(err)) {
      return { outputKey: 'busy' };
    }
    return { outputKey: 'busy' };
  }
}

/**
 * Injectable handler for `netbox-ack-wt` (`AckV1` -> async `APPLY_ACK` job).
 */
export async function handleNetboxAck(
  req: Pick<WebTriggerRequest, 'body' | 'headers'>,
  deps?: WebtriggerDeps,
): Promise<StaticWebTriggerOutput<NetboxAckOutputKey>> {
  const nowMs = deps?.nowMs ?? (() => Date.now());
  const db = deps?.db ?? new DbClient({ clock: { nowMs } });
  const kvs = deps?.kvs ?? createForgeKvsPort();
  const queue = deps?.queue ?? createForgeQueuePort();
  const prng = deps?.prng ?? createCryptoPrngPort();
  const rawBody = typeof req.body === 'string' ? req.body : '';
  // Guard below @forge/events 200 KiB hard payload limit so oversized ACKs fail fast with 400 invalid, not 503 busy
  if (Buffer.byteLength(rawBody, 'utf8') > 190_000) {
    return { outputKey: 'invalid' };
  }

  try {
    const auth = await verifyWebtriggerHeadersAndNonce({
      rawBody,
      keyId: getHeader(req.headers as Record<string, string[] | string>, 'x-hotswap-key-id'),
      timestampStr: getHeader(req.headers as Record<string, string[] | string>, 'x-hotswap-timestamp'),
      nonce: getHeader(req.headers as Record<string, string[] | string>, 'x-hotswap-nonce'),
      signature: getHeader(req.headers as Record<string, string[] | string>, 'x-hotswap-signature'),
      triggerKey: NETBOX_ACK_TRIGGER_KEY,
      db,
      kvs,
      nowMs: nowMs(),
    });
    if (!auth.ok) return { outputKey: auth.outputKey };

    let jsonBody: unknown;
    try {
      jsonBody = JSON.parse(rawBody);
    } catch {
      return { outputKey: 'invalid' };
    }
    const parsed = AckV1Schema.safeParse(jsonBody);
    if (!parsed.success) {
      return { outputKey: 'invalid' };
    }

    const ack: AckV1 = parsed.data;
    const nowDb = await db.nowDbMs();
    const jobId = generateUlid({ nowMs: () => nowDb }, prng);
    await enqueueJobRow(db, {
      jobId,
      jobType: 'APPLY_ACK',
      paramsJson: JSON.stringify({ ack }),
      createdBy: `wt:${auth.keyId}`,
      nowDbMs: nowDb,
    });
    await queue.pushOne({
      body: { jobId, jobType: 'APPLY_ACK', params: { ack } },
    });

    return { outputKey: 'acked' };
  } catch (err) {
    if (isBackpressureError(err)) {
      return { outputKey: 'busy' };
    }
    return { outputKey: 'busy' };
  }
}

/** Forge `wt-telemetry-ingest` handler (`manifest.yml`: `triggers/webtrigger.ingestTelemetry`). */
export async function ingestTelemetry(
  req: WebTriggerRequest,
): Promise<StaticWebTriggerOutput<TelemetryOutputKey>> {
  return handleTelemetryIngest(req);
}

/** Forge `wt-netbox-ack` handler (`manifest.yml`: `triggers/webtrigger.ackNetboxDelta`). */
export async function ackNetboxDelta(
  req: WebTriggerRequest,
): Promise<StaticWebTriggerOutput<NetboxAckOutputKey>> {
  return handleNetboxAck(req);
}
