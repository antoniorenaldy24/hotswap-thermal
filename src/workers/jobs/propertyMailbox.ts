/**
 * F-S0-04 Property Mailbox Fallback ACK Processor (`04` §5.8, `04` §5.11 `syncMailboxNow`).
 *
 * Reads `hotswap_dcim_ack` issue property on cage bridge issues (`asApp`), verifies the embedded
 * HMAC headers (dual-key + ±300 s skew + single-use nonce), applies the validated `AckV1`, and deletes the property.
 */
import { z } from 'zod';
import { AckV1Schema } from '../../contracts/netbox';
import { canonicalizeJson } from '../../core/jcs';
import type { PrngPort } from '../../core/ulid';
import { applySignedNetboxAck } from '../../app/bridge/bridgeService';
import type { McpQueuePushLike } from '../../app/jobs/enqueueFromMcp';
import type { DbClient } from '../../db/client';
import { listSpareCages } from '../../db/topoRepo';
import type { AsAppJiraPort } from '../../platform/jira/asAppPort';
import { JiraRestClient } from '../../platform/jira/routes';
import type { KvsPort } from '../../platform/kvs';
import type { RealtimePublisherPort } from '../../platform/realtime';
import {
  NETBOX_ACK_TRIGGER_KEY,
  verifyWebtriggerHeadersAndNonce,
} from '../../triggers/webtrigger';

export const MAILBOX_ACK_PROP_KEY = 'hotswap_dcim_ack';

const MailboxAckEnvelopeSchema = z.object({
  keyId: z.string().min(1).max(64),
  timestamp: z.union([z.number().int(), z.string().min(1).max(32)]),
  nonce: z.string().min(16).max(64),
  signature: z.string().min(1).max(128),
  rawBody: z.string().max(262_144).optional(),
  ack: AckV1Schema,
});

export interface MailboxSyncResult {
  issuesChecked: number;
  processed: number;
  rejected: number;
  deltasUpdated: number;
}

export async function pollPropertyMailboxAcks(params: {
  db: DbClient;
  jiraAsApp: AsAppJiraPort;
  kvs: KvsPort;
  realtime?: RealtimePublisherPort;
  mcpQueue?: McpQueuePushLike;
  prng?: PrngPort;
  issueKeys?: readonly string[];
  nowMs?: () => number;
}): Promise<MailboxSyncResult> {
  const { db } = params;
  const nowFn = params.nowMs ?? (() => Date.now());
  const jira = new JiraRestClient(params.jiraAsApp, { maxCalls: 100 });

  let targets: string[];
  if (params.issueKeys && params.issueKeys.length > 0) {
    targets = [...new Set(params.issueKeys)];
  } else {
    const cages = await listSpareCages(db, 200);
    targets = Array.from(
      new Set(
        cages
          .map((c) => (c.bridge_issue_key ? String(c.bridge_issue_key) : null))
          .filter((k): k is string => Boolean(k)),
      ),
    );
  }

  let processed = 0;
  let rejected = 0;
  let deltasUpdated = 0;

  for (const issueKey of targets) {
    const prop = await jira.getIssueProperty<unknown>(issueKey, MAILBOX_ACK_PROP_KEY).catch(() => ({
      ok: false,
      status: 404,
      value: undefined,
    }));
    if (!prop.ok || prop.value === undefined || prop.value === null) {
      continue;
    }

    const parsed = MailboxAckEnvelopeSchema.safeParse(prop.value);
    if (!parsed.success) {
      rejected++;
      continue;
    }

    const env = parsed.data;
    const rawBody = env.rawBody ?? canonicalizeJson(env.ack);
    const auth = await verifyWebtriggerHeadersAndNonce({
      rawBody,
      keyId: env.keyId,
      timestampStr: String(env.timestamp),
      nonce: env.nonce,
      signature: env.signature,
      triggerKey: NETBOX_ACK_TRIGGER_KEY,
      db,
      kvs: params.kvs,
      nowMs: nowFn(),
    });

    if (!auth.ok) {
      if (auth.outputKey === 'duplicate') {
        await jira.deleteIssueProperty(issueKey, MAILBOX_ACK_PROP_KEY).catch(() => undefined);
      } else {
        rejected++;
      }
      continue;
    }

    // If rawBody was supplied explicitly, verify ack matches rawBody
    if (env.rawBody !== undefined) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(env.rawBody);
      } catch {
        rejected++;
        continue;
      }
      const checked = AckV1Schema.safeParse(decoded);
      if (!checked.success) {
        rejected++;
        continue;
      }
      const res = await applySignedNetboxAck({
        db,
        ack: checked.data,
        realtime: params.realtime,
        mcpQueue: params.mcpQueue,
        prng: params.prng,
      });
      deltasUpdated += res.updated;
    } else {
      const res = await applySignedNetboxAck({
        db,
        ack: env.ack,
        realtime: params.realtime,
        mcpQueue: params.mcpQueue,
        prng: params.prng,
      });
      deltasUpdated += res.updated;
    }

    await jira.deleteIssueProperty(issueKey, MAILBOX_ACK_PROP_KEY).catch(() => undefined);
    processed++;
  }

  return {
    issuesChecked: targets.length,
    processed,
    rejected,
    deltasUpdated,
  };
}
