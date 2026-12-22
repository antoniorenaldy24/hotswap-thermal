/**
 * Two-Person Human Approval Service for External Agent Dispatch (`X8`, `I-MCP-1`).
 *
 * CRITICAL INVARIANT (`I-MCP-1`):
 *   No external agent path (`MCP` / `ROVO`) may transition a physical GPU serial to `RESERVED`
 *   without a human approval event recorded in `dispatch_approval` and `audit_log`.
 *   1. `requestDispatchHold`: places time-limited soft `HOLD` on `swap_assignment`, creates
 *      a `dispatch_approval(PENDING)` row and JSM approval request (using existing scopes, 0 new scopes),
 *      and touches ZERO `serial_unit` `RESERVED` custody blocks.
 *   2. `approveDispatchHold`: verifies distinct human approver (`approverAaid !== requested_by` unless
 *      `singleAdminDemoMode`), verifies hold is unexpired (else `E_HOLD_EXPIRED`), atomically CASes
 *      `dispatch_approval` `PENDING -> APPROVED`, records `audit_log`, and converts `HOLD -> RESERVED`
 *      via `commitWave` (or `reserveSpareFromRetryPlan`).
 *   3. `rejectDispatchHold`: atomically rejects hold and reverts `HOLD -> PLANNED`.
 *
 * CRITICAL SECURITY (`INV-02` / `no-asapp-in-mcp`):
 *   Uses injected `AsUserJiraPort` ONLY — zero `asApp` reachability!
 */
import type { DualCertificateV1 } from '../../contracts/certificate';
import type { AgentCallSource, CustodyChannel } from '../../contracts/enums';
import { HotswapError } from '../../contracts/errors';
import { verifyDualCertificate } from '../../core/dualCertificate';
import { generateUlid, type PrngPort } from '../../core/ulid';
import type { CustodyRootSignerPort } from '../../db/append';
import {
  findPendingDispatchApproval,
  getDispatchApprovalById,
  insertDispatchApproval,
  type DispatchApprovalRow,
} from '../../db/agentLedgerRepo';
import type { DbClient } from '../../db/client';
import { insertAuditLog } from '../../db/securityRepo';
import { getWaveById, loadVerifiedWaveCertJson } from '../../db/waveRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { AsUserJiraPort } from '../../platform/jira/asUserPort';
import { JiraRestClient } from '../../platform/jira/routes';
import { getAppConfigV1, type KvsPort } from '../../platform/kvs';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { computeWaveRemoteHands } from '../authz/authzService';
import type { McpQueuePushLike } from '../jobs/enqueueFromMcp';
import { emitUiHint } from '../shared/hintEmitter';
import {
  commitWave,
  reserveSpareFromRetryPlan,
  type CommitWaveResult,
} from '../waves/waveCommitService';

export const DEFAULT_DISPATCH_HOLD_TTL_MS = 30 * 60_000; // 30 minutes (`X8`)

export interface DispatchApprovalDeps {
  db: DbClient;
  jiraAsUser: AsUserJiraPort;
  kvs: KvsPort;
  signer?: CustodyRootSignerPort;
  realtime?: RealtimePublisherPort;
  mcpQueue?: McpQueuePushLike;
  prng?: PrngPort;
}

export interface RequestDispatchHoldResult {
  mode: 'HOLD_PENDING_APPROVAL';
  status: 'PENDING_APPROVAL';
  approvalId: string;
  waveId: string;
  slotPath: string | null;
  planDigest: string;
  holdExpiresAt: number;
  heldAssignments: number;
  jiraIssueKey: string | null;
  approverAaids: string[];
  replayed: boolean;
  remediation: string;
}

/**
 * Places a time-limited soft `HOLD` for a planned wave (or retry slot) and creates a Two-Person
 * human approval request (`dispatch_approval` + JSM approval request). ZERO spares are `RESERVED`.
 */
export async function requestDispatchHold(
  deps: DispatchApprovalDeps,
  params: {
    waveId: string;
    planDigest: string;
    slotPath?: string;
    actorAaid: string;
    source: AgentCallSource;
    holdMinutes?: number;
    assertWaveCagesEditable?: (waveId: string) => Promise<void>;
    nowDbMs?: number;
  },
): Promise<RequestDispatchHoldResult> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const slotPath = params.slotPath ?? null;

  const wave = await getWaveById(db, params.waveId);
  if (!wave) {
    throw new HotswapError('E_NOT_FOUND', `Wave ${params.waveId} not found`);
  }

  if (slotPath) {
    if (wave.status !== 'ACTIVE') {
      throw new HotswapError(
        'E_WAVE_NOT_ACTIVE',
        `Retry dispatch hold requires an ACTIVE wave (wave ${params.waveId} is ${wave.status})`,
        { status: wave.status },
      );
    }
  } else {
    if (wave.status !== 'PLANNED') {
      throw new HotswapError(
        'E_STALE_PLAN',
        `Wave ${params.waveId} cannot be placed on dispatch hold from status ${wave.status}`,
        { status: wave.status },
      );
    }
    if (Number(wave.expires_at) > 0 && nowDb > Number(wave.expires_at)) {
      throw new HotswapError('E_STALE_PLAN', `Wave ${params.waveId} plan has expired; re-plan required`);
    }
    if (String(wave.plan_digest) !== params.planDigest) {
      throw new HotswapError('E_STALE_PLAN', `planDigest mismatch for wave ${params.waveId}`);
    }
    // Verify dual certificate BEFORE creating approval hold (INV-08 + ARM-11)
    const loadedCert = await loadVerifiedWaveCertJson(db, params.waveId);
    if (!loadedCert.ok || !loadedCert.certJson) {
      throw new HotswapError('E_CERT_INVALID', `Stored wave certificate invalid: ${loadedCert.reason ?? 'missing'}`);
    }
    let parsedCert: DualCertificateV1;
    try {
      parsedCert = JSON.parse(loadedCert.certJson) as DualCertificateV1;
    } catch {
      throw new HotswapError('E_CERT_INVALID', 'Stored wave certificate JSON is corrupt');
    }
    const certCheck = verifyDualCertificate(parsedCert);
    if (!certCheck.verified || certCheck.maxViolation !== 0 || parsedCert.inputDigest !== String(wave.input_digest)) {
      throw new HotswapError('E_CERT_INVALID', 'Dual certificate verification failed (INV-08)');
    }
  }

  // Stage-B authz on waveCages(W) BEFORE any DB mutation
  if (params.assertWaveCagesEditable) {
    await params.assertWaveCagesEditable(params.waveId);
  }

  // Idempotent replay if an unexpired PENDING hold already exists for (waveId, planDigest, slotPath)
  const existing = await findPendingDispatchApproval(db, {
    waveId: params.waveId,
    planDigest: params.planDigest,
    slotPath,
    nowDb,
  });
  if (existing) {
    const heldRows = await db.query<{ cnt: number | string }>(
      "SELECT COUNT(*) AS cnt FROM swap_assignment WHERE wave_id = ? AND scan_state = 'HOLD'",
      [params.waveId],
    );
    let approvers: string[];
    try {
      approvers = JSON.parse(String(existing.approver_aaids ?? '[]')) as string[];
    } catch {
      approvers = [];
    }
    return {
      mode: 'HOLD_PENDING_APPROVAL',
      status: 'PENDING_APPROVAL',
      approvalId: String(existing.approval_id),
      waveId: params.waveId,
      slotPath,
      planDigest: params.planDigest,
      holdExpiresAt: Number(existing.hold_expires_at),
      heldAssignments: Number(heldRows[0]?.cnt ?? 0),
      jiraIssueKey: existing.jira_issue_key ? String(existing.jira_issue_key) : null,
      approverAaids: approvers,
      replayed: true,
      remediation:
        'A distinct human cage captain must approve this dispatch hold in Jira/HOTSWAP UI before spares transition HOLD -> RESERVED.',
    };
  }

  const cfg = await getAppConfigV1(deps.kvs).catch(() => null);
  const ttlMin = params.holdMinutes ?? cfg?.dispatchHoldTtlMin ?? 30;
  const holdExpiresAt = nowDb + Math.max(5, Math.min(1440, ttlMin)) * 60_000;
  const approvalId = generateUlid({ nowMs: () => nowDb }, prng);

  const { remoteHandsAaids } = await computeWaveRemoteHands(db, params.waveId);
  const approverAaids = remoteHandsAaids.filter((id) => id !== params.actorAaid);

  // Place soft HOLD on PLANNED assignments (zero physical serial_unit reservations!)
  let heldAssignments = 0;
  if (!slotPath) {
    const holdUpd = await db.execute(
      "UPDATE swap_assignment SET scan_state = 'HOLD', version = version + 1 WHERE wave_id = ? AND attempt = 0 AND scan_state = 'PLANNED'",
      [params.waveId],
    );
    heldAssignments = holdUpd.affectedRows;
  }

  // Create JSM approval request (existing write:servicedesk-request scope, zero new scopes; graceful if JSM absent)
  let jiraIssueKey: string | null = wave.jira_issue_key ? String(wave.jira_issue_key) : null;
  if (!jiraIssueKey && cfg?.jsmAvailable && cfg.serviceDeskId && cfg.waveRequestTypeId) {
    const jira = new JiraRestClient(deps.jiraAsUser, { maxCalls: 4 });
    const summary = `[APPROVAL REQUIRED] HOTSWAP Dispatch Hold ${params.waveId.slice(0, 10)} (${heldAssignments} slot(s))`;
    const description = [
      `Two-Person Rule Approval Request (I-MCP-1)`,
      `Approval ID: ${approvalId}`,
      `Wave ID: ${params.waveId}`,
      `Plan Digest: ${params.planDigest}`,
      `Requested By (${params.source}): ${params.actorAaid}`,
      `Hold Expires At (epoch ms): ${holdExpiresAt}`,
      `Action required: A distinct human cage captain must approve before spares move HOLD -> RESERVED.`,
    ].join('\n');
    const created = await jira
      .createJsmRequest({
        serviceDeskId: cfg.serviceDeskId,
        requestTypeId: cfg.waveRequestTypeId,
        summary,
        description,
      })
      .catch(() => ({ ok: false as const, status: 500, issueKey: undefined }));
    if (created.ok && created.issueKey) {
      jiraIssueKey = created.issueKey;
      await jira.addIssueLabels(jiraIssueKey, ['hotswap-wave', 'hotswap-approval-hold']).catch(() => undefined);
    }
  }

  await insertDispatchApproval(db, {
    approval_id: approvalId,
    wave_id: params.waveId,
    slot_path: slotPath,
    plan_digest: params.planDigest,
    requested_by: params.actorAaid,
    request_source: params.source,
    status: 'PENDING',
    jira_issue_key: jiraIssueKey,
    approver_aaids: JSON.stringify(approverAaids),
    decided_by: null,
    decision_reason: null,
    hold_expires_at: holdExpiresAt,
    created_at: nowDb,
    decided_at: 0,
    demo_batch_id: wave.demo_batch_id,
  });

  await insertAuditLog(db, {
    auditId: generateUlid({ nowMs: () => nowDb }, prng),
    actorAaid: params.actorAaid,
    action: 'DISPATCH_HOLD_CREATED',
    subject: `${params.waveId}:${approvalId}`,
    detailsJson: JSON.stringify({
      approvalId,
      waveId: params.waveId,
      slotPath,
      source: params.source,
      heldAssignments,
      holdExpiresAt,
      jiraIssueKey,
    }),
    nowDbMs: nowDb,
  });

  await emitUiHint(
    db,
    deps.realtime,
    'DISPATCH_HOLD_CREATED',
    { waveId: params.waveId, approvalId },
    { nowDbMs: nowDb, prng },
  );

  return {
    mode: 'HOLD_PENDING_APPROVAL',
    status: 'PENDING_APPROVAL',
    approvalId,
    waveId: params.waveId,
    slotPath,
    planDigest: params.planDigest,
    holdExpiresAt,
    heldAssignments,
    jiraIssueKey,
    approverAaids,
    replayed: false,
    remediation:
      'A distinct human cage captain must approve this dispatch hold in Jira/HOTSWAP UI before spares transition HOLD -> RESERVED.',
  };
}

/**
 * Verifies an existing `dispatch_approval` row is legitimately `APPROVED` by a human (`I-MCP-1`).
 */
export async function assertValidHumanApproval(
  db: DbClient,
  kvs: KvsPort,
  params: {
    approvalId: string;
    waveId: string;
    planDigest: string;
    slotPath?: string | null;
    nowDb: number;
  },
): Promise<DispatchApprovalRow> {
  const row = await getDispatchApprovalById(db, params.approvalId);
  if (!row) {
    throw new HotswapError('E_APPROVAL_REQUIRED', `Dispatch approval ${params.approvalId} not found`);
  }
  if (String(row.wave_id) !== params.waveId || String(row.plan_digest) !== params.planDigest) {
    throw new HotswapError(
      'E_APPROVAL_REQUIRED',
      `Dispatch approval ${params.approvalId} does not match wave ${params.waveId} / planDigest`,
    );
  }
  if ((params.slotPath ?? null) !== (row.slot_path ? String(row.slot_path) : null)) {
    throw new HotswapError('E_APPROVAL_REQUIRED', `Dispatch approval ${params.approvalId} slotPath mismatch`);
  }
  if (row.status === 'EXPIRED' || (row.status === 'PENDING' && Number(row.hold_expires_at) <= params.nowDb)) {
    throw new HotswapError(
      'E_HOLD_EXPIRED',
      `Dispatch hold ${params.approvalId} has expired; re-plan the wave and request a new approval`,
      { approvalId: params.approvalId, waveId: params.waveId, hint: 're-plan' },
    );
  }
  if (row.status !== 'APPROVED' || !row.decided_by) {
    throw new HotswapError(
      'E_APPROVAL_REQUIRED',
      `Dispatch approval ${params.approvalId} is ${row.status} (human approval required before HOLD -> RESERVED)`,
      { approvalId: params.approvalId, status: row.status },
    );
  }
  const cfg = await getAppConfigV1(kvs).catch(() => null);
  if (!cfg?.singleAdminDemoMode && String(row.decided_by) === String(row.requested_by)) {
    throw new HotswapError(
      'E_APPROVAL_REQUIRED',
      'Two-person rule violation: approver must be a different human than the requesting actor',
    );
  }
  return row;
}

/**
 * Human approves a `PENDING` dispatch hold, enforcing Two-Person separation of duties,
 * recording the human approval in `dispatch_approval` + `audit_log`, and converting
 * `HOLD -> RESERVED` atomically via CAS (`I-MCP-1`).
 */
export async function approveDispatchHold(
  deps: DispatchApprovalDeps,
  params: {
    approvalId: string;
    approverAaid: string;
    reason?: string;
    permittedCages?: ReadonlySet<string>;
    assertWaveCagesEditable?: (waveId: string) => Promise<void>;
    assertCagesEditable?: (cageIds: readonly string[]) => Promise<void>;
    nowDbMs?: number;
  },
): Promise<{
  approvalId: string;
  status: 'APPROVED';
  waveId: string;
  approverAaid: string;
  commitResult?: CommitWaveResult;
  reserveResult?: Awaited<ReturnType<typeof reserveSpareFromRetryPlan>>;
}> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  const row = await getDispatchApprovalById(db, params.approvalId);
  if (!row) {
    throw new HotswapError('E_NOT_FOUND', `Dispatch approval ${params.approvalId} not found`);
  }
  if (row.status === 'EXPIRED') {
    throw new HotswapError(
      'E_HOLD_EXPIRED',
      `Dispatch hold ${params.approvalId} expired before approval; re-plan the wave`,
      { approvalId: params.approvalId, waveId: row.wave_id, hint: 're-plan' },
    );
  }
  if (row.status !== 'PENDING') {
    throw new HotswapError(
      'E_ILLEGAL_TRANSITION',
      `Dispatch approval ${params.approvalId} is already ${row.status}`,
      { status: row.status },
    );
  }

  // Enforce hold expiry BEFORE approving
  if (nowDb >= Number(row.hold_expires_at)) {
    await db.execute(
      "UPDATE dispatch_approval SET status = 'EXPIRED', decided_at = ?, decision_reason = 'Hold expired before approval', version = version + 1 WHERE approval_id = ? AND status = 'PENDING' AND version = ?",
      [nowDb, params.approvalId, Number(row.version)],
    );
    await db.execute(
      "UPDATE swap_assignment SET scan_state = 'PLANNED', exception_code = 'HOLD_EXPIRED', version = version + 1 WHERE wave_id = ? AND scan_state = 'HOLD'",
      [row.wave_id],
    );
    throw new HotswapError(
      'E_HOLD_EXPIRED',
      `Dispatch hold ${params.approvalId} expired at ${row.hold_expires_at}; re-plan the wave`,
      { approvalId: params.approvalId, waveId: row.wave_id, hint: 're-plan' },
    );
  }

  // Two-Person Rule: distinct human approver required unless admin explicitly enabled singleAdminDemoMode
  const cfg = await getAppConfigV1(deps.kvs).catch(() => null);
  if (!cfg?.singleAdminDemoMode && params.approverAaid === String(row.requested_by)) {
    throw new HotswapError(
      'E_APPROVAL_REQUIRED',
      'Two-person rule: the human approver must be a distinct user from the actor who requested dispatch',
      { requestedBy: row.requested_by, approverAaid: params.approverAaid },
    );
  }

  if (params.assertWaveCagesEditable) {
    await params.assertWaveCagesEditable(String(row.wave_id));
  }

  // Atomic CAS PENDING -> APPROVED
  const casApprove = await db.execute(
    "UPDATE dispatch_approval SET status = 'APPROVED', decided_by = ?, decision_reason = ?, decided_at = ?, version = version + 1 WHERE approval_id = ? AND status = 'PENDING' AND version = ?",
    [
      params.approverAaid,
      params.reason ?? 'Approved via Two-Person Rule',
      nowDb,
      params.approvalId,
      Number(row.version),
    ],
  );
  if (casApprove.affectedRows !== 1) {
    throw new HotswapError('E_CONFLICT_CAS', `Concurrent decision detected on dispatch approval ${params.approvalId}`);
  }

  await insertAuditLog(db, {
    auditId: generateUlid({ nowMs: () => nowDb }, prng),
    actorAaid: params.approverAaid,
    action: 'DISPATCH_HOLD_APPROVED',
    subject: `${row.wave_id}:${params.approvalId}`,
    detailsJson: JSON.stringify({
      approvalId: params.approvalId,
      waveId: row.wave_id,
      slotPath: row.slot_path,
      requestedBy: row.requested_by,
      approverAaid: params.approverAaid,
      reason: params.reason ?? 'Approved via Two-Person Rule',
    }),
    nowDbMs: nowDb,
  });

  const channel: CustodyChannel = 'UI';
  if (row.slot_path) {
    const reserveResult = await reserveSpareFromRetryPlan(
      { db, signer: deps.signer, realtime: deps.realtime, prng },
      {
        waveId: String(row.wave_id),
        slotPath: String(row.slot_path),
        planDigest: String(row.plan_digest),
        actorAaid: params.approverAaid,
        channel,
        assertCagesEditable: params.assertCagesEditable,
        nowDbMs: nowDb,
      },
    );
    await emitUiHint(
      db,
      deps.realtime,
      'DISPATCH_APPROVED',
      { waveId: String(row.wave_id), approvalId: params.approvalId },
      { nowDbMs: nowDb, prng },
    );
    return {
      approvalId: params.approvalId,
      status: 'APPROVED',
      waveId: String(row.wave_id),
      approverAaid: params.approverAaid,
      reserveResult,
    };
  }

  const commitResult = await commitWave(deps, {
    waveId: String(row.wave_id),
    planDigest: String(row.plan_digest),
    actorAaid: params.approverAaid,
    channel,
    idempotencyKey: `approve:${params.approvalId}`,
    permittedCages: params.permittedCages,
    assertWaveCagesEditable: params.assertWaveCagesEditable,
    existingJiraIssueKey: row.jira_issue_key ? String(row.jira_issue_key) : null,
    nowDbMs: nowDb,
  });

  await emitUiHint(
    db,
    deps.realtime,
    'DISPATCH_APPROVED',
    { waveId: String(row.wave_id), approvalId: params.approvalId },
    { nowDbMs: nowDb, prng },
  );

  return {
    approvalId: params.approvalId,
    status: 'APPROVED',
    waveId: String(row.wave_id),
    approverAaid: params.approverAaid,
    commitResult,
  };
}

/**
 * Human rejects a `PENDING` dispatch hold, reverting `HOLD -> PLANNED` with zero physical reservations.
 */
export async function rejectDispatchHold(
  deps: Pick<DispatchApprovalDeps, 'db' | 'realtime' | 'prng'>,
  params: {
    approvalId: string;
    approverAaid: string;
    reason: string;
    assertWaveCagesEditable?: (waveId: string) => Promise<void>;
    nowDbMs?: number;
  },
): Promise<{ approvalId: string; status: 'REJECTED'; waveId: string }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  const row = await getDispatchApprovalById(db, params.approvalId);
  if (!row) {
    throw new HotswapError('E_NOT_FOUND', `Dispatch approval ${params.approvalId} not found`);
  }
  if (row.status !== 'PENDING') {
    throw new HotswapError('E_ILLEGAL_TRANSITION', `Dispatch approval ${params.approvalId} is already ${row.status}`);
  }
  if (params.assertWaveCagesEditable) {
    await params.assertWaveCagesEditable(String(row.wave_id));
  }

  const casRej = await db.execute(
    "UPDATE dispatch_approval SET status = 'REJECTED', decided_by = ?, decision_reason = ?, decided_at = ?, version = version + 1 WHERE approval_id = ? AND status = 'PENDING' AND version = ?",
    [params.approverAaid, params.reason, nowDb, params.approvalId, Number(row.version)],
  );
  if (casRej.affectedRows !== 1) {
    throw new HotswapError('E_CONFLICT_CAS', `Concurrent decision detected on dispatch approval ${params.approvalId}`);
  }

  await db.execute(
    "UPDATE swap_assignment SET scan_state = 'PLANNED', exception_code = 'HOLD_REJECTED', version = version + 1 WHERE wave_id = ? AND scan_state = 'HOLD'",
    [row.wave_id],
  );

  await insertAuditLog(db, {
    auditId: generateUlid({ nowMs: () => nowDb }, prng),
    actorAaid: params.approverAaid,
    action: 'DISPATCH_HOLD_REJECTED',
    subject: `${row.wave_id}:${params.approvalId}`,
    detailsJson: JSON.stringify({
      approvalId: params.approvalId,
      waveId: row.wave_id,
      rejectedBy: params.approverAaid,
      reason: params.reason,
    }),
    nowDbMs: nowDb,
  });

  await emitUiHint(
    db,
    deps.realtime,
    'DISPATCH_HOLD_EXPIRED',
    { waveId: String(row.wave_id), approvalId: params.approvalId },
    { nowDbMs: nowDb, prng },
  );

  return {
    approvalId: params.approvalId,
    status: 'REJECTED',
    waveId: String(row.wave_id),
  };
}
