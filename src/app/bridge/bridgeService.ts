/**
 * Bidirectional NetBox Async Entity-Property Bridge (Header-Last Commit), Signed ACK Processing,
 * and MCP `netbox-changeset` Export (`04` §5.2, §5.8–5.9 M10-P1, `02` §3.3.7 B5, T-JOB-01..03).
 */
import { HotswapError } from '../../contracts/errors';
import {
  AckV1Schema,
  HotswapDcimHeaderV1Schema,
  HotswapDcimPatchPartV1Schema,
  type AckV1,
  type HotswapDcimHeaderV1,
  type HotswapDcimPatchPartV1,
  type NetboxDeltaV1,
} from '../../contracts/netbox';
import { canonicalizeJson } from '../../core/jcs';
import { compareAscii, sha256Hex } from '../../core/ports';
import { generateUlid, type PrngPort } from '../../core/ulid';
import {
  applyNetboxDeltaAck,
  type NetboxDeltaRow,
} from '../../db/bridgeRepo';
import { buildInPlaceholders, type DbClient } from '../../db/client';
import { getCageLedgerHead } from '../../db/custodyRepo';
import { withJobMutex } from '../../db/governor';
import { insertAuditLog } from '../../db/securityRepo';
import { listSpareCages } from '../../db/topoRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import {
  JiraRestClient,
  MAX_PATCH_PART_PROPERTY_BYTES,
  type JiraRestPort,
} from '../../platform/jira/routes';
import type { KvsSignerPort } from '../../platform/kvs';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { enqueueCoalescedFromMcp, type McpQueuePushLike } from '../jobs/enqueueFromMcp';
import { emitUiHint } from '../shared/hintEmitter';

export const MAX_BRIDGE_PARTS = 32; // `hotswap_dcim_patches_01..32` (`04` §5.9)
export const HEADER_PROP_KEY = 'hotswap_dcim';

export function patchPartPropKey(partNo: number): string {
  return `hotswap_dcim_patches_${String(partNo).padStart(2, '0')}`;
}

export interface BridgePublishResult {
  issueKey: string;
  ackState: HotswapDcimHeaderV1['ackState'];
  bundleParts: number;
  bundleSha256: string;
  includedDeltaCount: number;
  withheldDeltaCount: number;
  backpressure: boolean;
  publishedMarkedCount: number;
  stalePartsDeleted: number;
}

/**
 * Packs deltas into `<= 32` signed parts where EVERY serialized `HotswapDcimPatchPartV1` fits strictly
 * within `<= 30,000` bytes UTF-8 (`04` §5.9). Excess deltas beyond 32 parts are withheld (backpressure).
 */
export function partitionDeltasIntoBoundedParts(params: {
  issueKey: string;
  cageId: string;
  deltas: readonly NetboxDeltaV1[];
  keyId: string;
}): {
  includedDeltas: NetboxDeltaV1[];
  partsOfDeltas: NetboxDeltaV1[][];
  withheldCount: number;
} {
  const partsOfDeltas: NetboxDeltaV1[][] = [];
  let current: NetboxDeltaV1[] = [];
  const placeholderSig = 'A'.repeat(86);

  const measurePartBytes = (candidate: NetboxDeltaV1[], partIdx: number): number => {
    const sample: HotswapDcimPatchPartV1 = {
      v: 1,
      part: partIdx,
      parts: MAX_BRIDGE_PARTS,
      issueKey: params.issueKey,
      cageId: params.cageId,
      deltas: candidate,
      keyId: params.keyId,
      sig: placeholderSig,
    };
    return Buffer.byteLength(JSON.stringify(sample), 'utf8');
  };

  let withheldCount = 0;
  for (const d of params.deltas) {
    if (partsOfDeltas.length >= MAX_BRIDGE_PARTS) {
      withheldCount++;
      continue;
    }
    const nextCandidate = [...current, d];
    if (current.length > 0 && measurePartBytes(nextCandidate, partsOfDeltas.length + 1) > MAX_PATCH_PART_PROPERTY_BYTES) {
      partsOfDeltas.push(current);
      if (partsOfDeltas.length >= MAX_BRIDGE_PARTS) {
        withheldCount++;
        current = [];
        continue;
      }
      current = [d];
    } else {
      current = nextCandidate;
    }
  }
  if (current.length > 0 && partsOfDeltas.length < MAX_BRIDGE_PARTS) {
    partsOfDeltas.push(current);
  } else if (current.length > 0) {
    withheldCount += current.length;
  }

  const includedDeltas = partsOfDeltas.flat();
  return { includedDeltas, partsOfDeltas, withheldCount };
}

/**
 * Coalesced async publisher (`04` §5.9 M10-P1 — `PUBLISH_PROPERTIES` consumer, `asApp` Jira port injected by worker):
 * 1. Acquires `job_mutex('bridge:<issueKey>')`.
 * 2. Loads live (`PENDING`/`PUBLISHED`) deltas for `issueKey` (newest `order_key` per slot), plus worst `ackState`.
 * 3. Writes signed parts `01..n` FIRST (`<= 30,000` bytes each, `<= 32` parts).
 * 4. Writes `hotswap_dcim` header LAST (atomic commit point carrying `bundleParts` & `bundleSha256`).
 * 5. Best-effort deletes stale parts `> n`.
 * 6. Marks included `PENDING` deltas `PUBLISHED`.
 */
export async function publishPropertiesForIssue(params: {
  db: DbClient;
  jiraPort: JiraRestPort;
  signer: KvsSignerPort;
  issueKey: string;
  workerOwnerId: string;
  nowDbMs?: number;
}): Promise<BridgePublishResult> {
  const { db, issueKey } = params;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const jira = new JiraRestClient(params.jiraPort, { maxCalls: 80 });

  return withJobMutex(db, `bridge:${issueKey}`, params.workerOwnerId, 120_000, async () => {
    // Keyset-page ALL non-superseded deltas tied to this issueKey so > 1,000 deltas (32-part backpressure,
    // exact pendingCount, and oldest REJECTED status) are NEVER truncated (B13.1)
    const allRows: NetboxDeltaRow[] = [];
    let orderCursor: string | null = null;
    for (;;) {
      const page: NetboxDeltaRow[] =
        orderCursor === null
          ? await db.queryLimited<NetboxDeltaRow>(
              "SELECT delta_id, cage_id, custody_seq, slot_path, origin, dedupe_key, order_key, wave_id, jira_issue_key, target_kind, netbox_object_id, selector_json, precondition_serial, precondition_alt_serial, new_serial, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at, demo_batch_id FROM netbox_delta WHERE jira_issue_key = ? AND ack_state <> 'SUPERSEDED' ORDER BY order_key DESC LIMIT ?",
              [issueKey],
              1000,
            )
          : await db.queryLimited<NetboxDeltaRow>(
              "SELECT delta_id, cage_id, custody_seq, slot_path, origin, dedupe_key, order_key, wave_id, jira_issue_key, target_kind, netbox_object_id, selector_json, precondition_serial, precondition_alt_serial, new_serial, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at, demo_batch_id FROM netbox_delta WHERE jira_issue_key = ? AND ack_state <> 'SUPERSEDED' AND order_key < ? ORDER BY order_key DESC LIMIT ?",
              [issueKey, orderCursor],
              1000,
            );
      allRows.push(...page);
      if (page.length < 1000) break;
      orderCursor = String(page[page.length - 1]!.order_key);
    }

    // Keep newest order_key per slot for live PENDING/PUBLISHED bundle; pick primaryCage from FIRST (newest) row (B13.2)
    const liveBySlot = new Map<string, NetboxDeltaRow>();
    let hasRejected = false;
    let hasPendingOrPublished = false;
    let hasAcked = false;
    let maxSeq = 0;
    let primaryCage = 'SPC-Z';
    let primaryCageSet = false;

    for (const r of allRows) {
      if (Number(r.custody_seq) > maxSeq) maxSeq = Number(r.custody_seq);
      if (!primaryCageSet) {
        primaryCage = String(r.cage_id);
        primaryCageSet = true;
      }
      if (r.ack_state === 'REJECTED') hasRejected = true;
      else if (r.ack_state === 'PENDING' || r.ack_state === 'PUBLISHED') {
        hasPendingOrPublished = true;
        if (!liveBySlot.has(String(r.slot_path))) {
          liveBySlot.set(String(r.slot_path), r);
        }
      } else if (r.ack_state === 'ACKED') {
        hasAcked = true;
      }
    }

    const liveRows = [...liveBySlot.values()].sort(
      (a, b) => Number(a.custody_seq) - Number(b.custody_seq) || compareAscii(String(a.order_key), String(b.order_key)),
    );
    const parsedDeltas: NetboxDeltaV1[] = liveRows.map((r) => JSON.parse(String(r.patch_json)) as NetboxDeltaV1);

    // Read previous header best-effort to know how many stale parts to delete after commit
    const prevHdr = await jira.getIssueProperty<HotswapDcimHeaderV1>(issueKey, HEADER_PROP_KEY).catch(() => ({
      ok: false,
      status: 404,
      value: undefined,
    }));
    const prevParts = Number(prevHdr.value?.bundleParts ?? 0);

    // Partition and sign (`04` §5.9: Ed25519 over HOTSWAP-NETBOX-BUNDLE-v1|sha256(JCS(all deltas)))
    const probeSign = await params.signer.signNetboxBundle(sha256Hex('[]'));
    if (!probeSign) {
      throw new HotswapError('E_NOT_CONFIGURED', 'Bridge Ed25519 signing key not configured in KVS');
    }

    const { includedDeltas, partsOfDeltas, withheldCount } = partitionDeltasIntoBoundedParts({
      issueKey,
      cageId: primaryCage,
      deltas: parsedDeltas,
      keyId: probeSign.keyId,
    });

    const canonicalAllDeltas = canonicalizeJson(includedDeltas);
    const bundleSha256 = sha256Hex(canonicalAllDeltas);
    const bundleSig = await params.signer.signNetboxBundle(bundleSha256);
    if (!bundleSig) {
      throw new HotswapError('E_NOT_CONFIGURED', 'Failed to sign NetBox patch bundle');
    }

    // Step 3: Write parts 01..n FIRST (`04` §5.9)
    const nParts = partsOfDeltas.length;
    for (let i = 0; i < nParts; i++) {
      const partObj: HotswapDcimPatchPartV1 = HotswapDcimPatchPartV1Schema.parse({
        v: 1,
        part: i + 1,
        parts: nParts,
        issueKey,
        cageId: primaryCage,
        deltas: partsOfDeltas[i]!,
        keyId: bundleSig.keyId,
        sig: bundleSig.signatureB64,
      });
      const res = await jira.putIssueProperty(
        issueKey,
        patchPartPropKey(i + 1),
        partObj,
        MAX_PATCH_PART_PROPERTY_BYTES,
      );
      if (!res.ok) {
        throw new HotswapError('E_INTERNAL', `Failed to write ${patchPartPropKey(i + 1)} (${res.status})`);
      }
    }

    // Step 4: Write `hotswap_dcim` header LAST (atomic commit point! `04` §5.9)
    // ackState worst order: REJECTED > PENDING > ACKED > NONE
    const ackState: HotswapDcimHeaderV1['ackState'] = hasRejected
      ? 'REJECTED'
      : hasPendingOrPublished
        ? 'PENDING'
        : hasAcked
          ? 'ACKED'
          : 'NONE';

    const headerObj: HotswapDcimHeaderV1 = HotswapDcimHeaderV1Schema.parse({
      v: 1,
      ackState,
      deltaSeq: maxSeq,
      cageId: primaryCage,
      pendingCount: liveRows.length,
      bundleParts: nParts,
      bundleSha256,
      updatedAt: nowDb,
    });
    const hdrRes = await jira.putIssueProperty(issueKey, HEADER_PROP_KEY, headerObj, 1024);
    if (!hdrRes.ok) {
      throw new HotswapError('E_INTERNAL', `Failed to write ${HEADER_PROP_KEY} header (${hdrRes.status})`);
    }

    // Step 5: Delete stale parts above n best-effort
    let stalePartsDeleted = 0;
    for (let p = nParts + 1; p <= prevParts; p++) {
      const del = await jira.deleteIssueProperty(issueKey, patchPartPropKey(p)).catch(() => ({ ok: false }));
      if (del.ok) stalePartsDeleted++;
    }

    // Step 6: Mark included PENDING deltas PUBLISHED in bounded chunks <= 250 IDs (B13.3)
    let publishedMarkedCount = 0;
    const includedIds = includedDeltas.map((d) => d.deltaId);
    for (let i = 0; i < includedIds.length; i += 250) {
      const batch = includedIds.slice(i, i + 250);
      const upd = await db.execute(
        `UPDATE netbox_delta SET ack_state = 'PUBLISHED', published_at = ? WHERE delta_id IN ${buildInPlaceholders(batch.length)} AND ack_state = 'PENDING'`,
        [nowDb, ...batch],
      );
      publishedMarkedCount += upd.affectedRows;
    }

    return {
      issueKey,
      ackState,
      bundleParts: nParts,
      bundleSha256,
      includedDeltaCount: includedDeltas.length,
      withheldDeltaCount: withheldCount,
      backpressure: withheldCount > 0,
      publishedMarkedCount,
      stalePartsDeleted,
    };
  });
}

/**
 * Applies a validated `AckV1` payload from `netbox-ack-wt` or the property mailbox fallback (`04` §5.8, `02` §3.3.7 B5).
 */
export async function applySignedNetboxAck(params: {
  db: DbClient;
  ack: AckV1;
  realtime?: RealtimePublisherPort;
  mcpQueue?: McpQueuePushLike;
  prng?: PrngPort;
  nowDbMs?: number;
}): Promise<{ updated: number; supersededLateAcks: number; issuesRequeued: string[] }> {
  const valid = AckV1Schema.parse(params.ack);
  const { db } = params;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = params.prng ?? createCryptoPrngPort();

  let updated = 0;
  let supersededLateAcks = 0;
  const touchedIssues = new Set<string>();

  for (const r of valid.results) {
    const res = await applyNetboxDeltaAck(db, {
      deltaId: r.deltaId,
      outcome: r.outcome,
      runnerId: valid.runnerId,
      rejectReason: r.reason ?? null,
      netboxObjectId: r.netboxObjectId ?? null,
      ackedAtMs: r.appliedAt,
    });
    if (res.updated) {
      updated++;
      if (res.wasSuperseded) supersededLateAcks++;
      const iRows = await db.query<{ jira_issue_key: string | null }>(
        'SELECT jira_issue_key FROM netbox_delta WHERE delta_id = ? LIMIT 1',
        [r.deltaId],
      );
      if (iRows[0]?.jira_issue_key) {
        touchedIssues.add(String(iRows[0].jira_issue_key));
      }
    }
  }

  if (valid.witnessed.length > 0) {
    await insertAuditLog(db, {
      auditId: generateUlid({ nowMs: () => nowDb }, prng),
      actorAaid: `runner:${valid.runnerId}`,
      action: 'NETBOX_ACK_WITNESS',
      subject: valid.cageId,
      detailsJson: JSON.stringify({ witnessed: valid.witnessed, resultsCount: valid.results.length }),
      nowDbMs: nowDb,
    });
  }

  for (const issueKey of touchedIssues) {
    await enqueueCoalescedFromMcp(
      db,
      'PUBLISH_PROPERTIES',
      { issueKey },
      {
        coalesceKey: `bridge:${issueKey}`,
        createdBy: `runner:${valid.runnerId}`,
        delayInSeconds: 2,
        nowDbMs: nowDb,
        prng,
        queue: params.mcpQueue,
      },
    );
  }

  await emitUiHint(db, params.realtime, 'BRIDGE_ACKED', {}, { nowDbMs: nowDb, prng });
  return { updated, supersededLateAcks, issuesRequeued: [...touchedIssues].sort(compareAscii) };
}

/**
 * Read-only MCP `netbox-changeset` export (`04` §5.2): Stage-B filtered, paged <= 200 deltas, signed bundle.
 */
export async function exportNetboxChangeset(params: {
  db: DbClient;
  signer: KvsSignerPort;
  cageId?: string;
  sinceSeq: number;
  cursor?: string;
  permittedCages?: ReadonlySet<string>;
  limit?: number;
}): Promise<{
  deltas: NetboxDeltaV1[];
  bundleSig: { keyId: string; sigB64: string; canonicalSha256: string };
  nextCursor?: string;
  perCageHead: Array<{ cageId: string; seq: number }>;
}> {
  const { db } = params;
  const pageLimit = Math.min(200, Math.max(1, params.limit ?? 200));

  const allCages = await listSpareCages(db, 200);
  const targetCages = allCages
    .map((c) => String(c.cage_id))
    .filter((cid) => (!params.cageId || cid === params.cageId) && (!params.permittedCages || params.permittedCages.has(cid)))
    .sort(compareAscii);

  const perCageHead: Array<{ cageId: string; seq: number }> = [];
  for (const cid of targetCages) {
    const head = await getCageLedgerHead(db, cid);
    perCageHead.push({ cageId: cid, seq: head?.seq ?? 0 });
  }

  if (targetCages.length === 0) {
    const emptyCanonical = '[]';
    const emptySha = sha256Hex(emptyCanonical);
    const sig = await params.signer.signNetboxBundle(emptySha);
    return {
      deltas: [],
      bundleSig: {
        keyId: sig?.keyId ?? 'UNSIGNED',
        sigB64: sig?.signatureB64 ?? '',
        canonicalSha256: emptySha,
      },
      perCageHead,
    };
  }

  // Per `01` §2.6 / `04` §5.2: `cursor` overrides `sinceSeq` when provided (B13.4)
  const afterOrderKey = params.cursor ?? '';
  const rows = await db.queryLimited<NetboxDeltaRow>(
    afterOrderKey
      ? `SELECT delta_id, cage_id, custody_seq, slot_path, origin, dedupe_key, order_key, wave_id, jira_issue_key, target_kind, netbox_object_id, selector_json, precondition_serial, precondition_alt_serial, new_serial, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at, demo_batch_id FROM netbox_delta WHERE cage_id IN ${buildInPlaceholders(targetCages.length)} AND ack_state IN ('PENDING', 'PUBLISHED') AND order_key > ? ORDER BY order_key ASC LIMIT ?`
      : `SELECT delta_id, cage_id, custody_seq, slot_path, origin, dedupe_key, order_key, wave_id, jira_issue_key, target_kind, netbox_object_id, selector_json, precondition_serial, precondition_alt_serial, new_serial, patch_json, ack_state, reject_reason, runner_id, published_at, acked_at, created_at, demo_batch_id FROM netbox_delta WHERE cage_id IN ${buildInPlaceholders(targetCages.length)} AND ack_state IN ('PENDING', 'PUBLISHED') AND custody_seq >= ? ORDER BY order_key ASC LIMIT ?`,
    afterOrderKey ? [...targetCages, afterOrderKey] : [...targetCages, params.sinceSeq],
    pageLimit + 1,
  );

  const hasMore = rows.length > pageLimit;
  const page = hasMore ? rows.slice(0, pageLimit) : rows;
  const deltas: NetboxDeltaV1[] = page.map((r) => JSON.parse(String(r.patch_json)) as NetboxDeltaV1);
  const nextCursor = hasMore ? String(page[page.length - 1]!.order_key) : undefined;

  const canonical = canonicalizeJson(deltas);
  const canonicalSha256 = sha256Hex(canonical);
  const signed = await params.signer.signNetboxBundle(canonicalSha256);

  return {
    deltas,
    bundleSig: {
      keyId: signed?.keyId ?? 'UNSIGNED',
      sigB64: signed?.signatureB64 ?? '',
      canonicalSha256,
    },
    ...(nextCursor ? { nextCursor } : {}),
    perCageHead,
  };
}
