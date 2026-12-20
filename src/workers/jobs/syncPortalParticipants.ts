/**
 * `SYNC_PORTAL_PARTICIPANTS` Async Job Consumer (`04` §5.5 H4-P1, T-SEC-21, T-APP-JSM-02).
 *
 * Confused-deputy defense:
 * 1. Validates payload strictly with `{ waveId: ULID }` (ignores/rejects any client-supplied accountIds).
 * 2. Requires `swap_wave.status IN ('ACTIVE', 'VERIFIED')` and non-null `jira_issue_key`.
 * 3. Re-derives `ids := waveRemoteHands(waveId)` strictly from SQL (`waveCages(W)`).
 * 4. Calls `asApp POST /rest/servicedeskapi/request/{key}/participant { accountIds: ids }`.
 * 5. On 4xx: posts an `asApp` comment listing the remote hands to add manually and writes an `audit_log` entry.
 */
import { z } from 'zod';
import { UlidSchema } from '../../contracts/ids';
import { generateUlid, type PrngPort } from '../../core/ulid';
import { computeWaveRemoteHands } from '../../app/authz/authzService';
import type { DbClient } from '../../db/client';
import { insertAuditLog } from '../../db/securityRepo';
import { getWaveById } from '../../db/waveRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { AsAppJiraPort } from '../../platform/jira/asAppPort';
import { JiraRestClient } from '../../platform/jira/routes';

const SyncPortalParticipantsInputSchema = z.object({
  waveId: UlidSchema,
});

export interface SyncPortalParticipantsResult {
  waveId: string;
  issueKey: string | null;
  status: 'SYNCED' | 'SKIPPED_STATE' | 'SKIPPED_EMPTY' | 'FALLBACK_COMMENT';
  participantCount: number;
  httpStatus?: number;
}

export async function runSyncPortalParticipantsJob(params: {
  db: DbClient;
  jiraAsApp: AsAppJiraPort;
  rawParams: unknown;
  prng?: PrngPort;
  nowDbMs?: number;
}): Promise<SyncPortalParticipantsResult> {
  // Explicitly extract ONLY waveId so any attacker-supplied `accountIds` field is completely ignored (T-SEC-21)
  const parsed = SyncPortalParticipantsInputSchema.parse(params.rawParams);
  const { db } = params;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = params.prng ?? createCryptoPrngPort();

  const wave = await getWaveById(db, parsed.waveId);
  if (!wave || (wave.status !== 'ACTIVE' && wave.status !== 'VERIFIED') || !wave.jira_issue_key) {
    return {
      waveId: parsed.waveId,
      issueKey: wave?.jira_issue_key ? String(wave.jira_issue_key) : null,
      status: 'SKIPPED_STATE',
      participantCount: 0,
    };
  }

  const issueKey = String(wave.jira_issue_key);
  // Strictly SQL-derived `waveRemoteHands(W)` over `waveCages(W)`
  const { remoteHandsAaids } = await computeWaveRemoteHands(db, parsed.waveId);
  if (remoteHandsAaids.length === 0) {
    return {
      waveId: parsed.waveId,
      issueKey,
      status: 'SKIPPED_EMPTY',
      participantCount: 0,
    };
  }

  const jira = new JiraRestClient(params.jiraAsApp, { maxCalls: 6 });
  const res = await jira.addJsmParticipants(issueKey, remoteHandsAaids);
  if (res.ok) {
    await insertAuditLog(db, {
      auditId: generateUlid({ nowMs: () => nowDb }, prng),
      actorAaid: 'system:sync-portal-participants',
      action: 'PORTAL_PARTICIPANTS_SYNCED',
      subject: issueKey,
      detailsJson: JSON.stringify({ waveId: parsed.waveId, participantCount: remoteHandsAaids.length }),
      nowDbMs: nowDb,
    });
    return {
      waveId: parsed.waveId,
      issueKey,
      status: 'SYNCED',
      participantCount: remoteHandsAaids.length,
      httpStatus: res.status,
    };
  }

  if (res.status >= 400 && res.status < 500) {
    const manualList = remoteHandsAaids.join(', ');
    await jira
      .addComment(
        issueKey,
        `HOTSWAP could not add remote-hands participants automatically (HTTP ${res.status}). Please add these Atlassian account IDs as request participants so they can open the portal cut-sheet: ${manualList}`,
      )
      .catch(() => undefined);
    await insertAuditLog(db, {
      auditId: generateUlid({ nowMs: () => nowDb }, prng),
      actorAaid: 'system:sync-portal-participants',
      action: 'PORTAL_PARTICIPANTS_MANUAL_FALLBACK',
      subject: issueKey,
      detailsJson: JSON.stringify({
        waveId: parsed.waveId,
        httpStatus: res.status,
        participantCount: remoteHandsAaids.length,
      }),
      nowDbMs: nowDb,
    });
    return {
      waveId: parsed.waveId,
      issueKey,
      status: 'FALLBACK_COMMENT',
      participantCount: remoteHandsAaids.length,
      httpStatus: res.status,
    };
  }

  throw new Error(`Transient Jira failure adding participants to ${issueKey} (HTTP ${res.status})`);
}
