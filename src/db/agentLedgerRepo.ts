/**
 * Agent Call Ledger (`agent_call_ledger`) & Two-Person Dispatch Approval (`dispatch_approval`) Repository (`X8`).
 *
 * CRITICAL (INV-02 / `no-asapp-in-mcp`): Pure DB layer — zero Jira/asApp/events imports.
 */
import type { AgentCallSource, AgentCallVerdict, DispatchApprovalStatus } from '../contracts/enums';
import type { AuthzCheckRecord } from '../contracts/mcp';
import {
  buildAgentReceiptSignPayload,
  computeAgentReceiptGenesisHash,
  computeAgentReceiptHash,
  type StoredAgentReceipt,
} from '../core/agentReceipt';
import type { DbClient } from './client';

export interface AgentReceiptSignerPort {
  signAgentReceipt?(payload: Uint8Array): Promise<{ keyId: string; signatureB64: string } | null>;
  signRoot?(payload: Uint8Array): Promise<{ sigB64: string; keyId: string } | null>;
}

export interface AgentCallLedgerRow {
  receipt_id: string;
  seq: number;
  request_id: string;
  tool: string;
  source: AgentCallSource;
  actor_aaid: string;
  verdict: AgentCallVerdict;
  replayed: number;
  input_digest: string;
  output_digest: string;
  authz_json: string;
  ledger_ref: string | null;
  prev_receipt_hash: string;
  receipt_hash: string;
  sig_b64: string | null;
  sig_key_id: string | null;
  created_at: number;
  demo_batch_id: string | null;
}

export interface DispatchApprovalRow {
  approval_id: string;
  wave_id: string;
  slot_path: string | null;
  plan_digest: string;
  requested_by: string;
  request_source: AgentCallSource;
  status: DispatchApprovalStatus;
  jira_issue_key: string | null;
  approver_aaids: string;
  decided_by: string | null;
  decision_reason: string | null;
  hold_expires_at: number;
  created_at: number;
  decided_at: number;
  version: number;
  demo_batch_id: string | null;
}

export function mapAgentLedgerRow(row: AgentCallLedgerRow): StoredAgentReceipt & { authzChecks: AuthzCheckRecord[] } {
  let authzChecks: AuthzCheckRecord[] = [];
  try {
    const parsed = JSON.parse(String(row.authz_json ?? '[]'));
    if (Array.isArray(parsed)) authzChecks = parsed as AuthzCheckRecord[];
  } catch {
    authzChecks = [];
  }
  return {
    receiptId: String(row.receipt_id),
    seq: Number(row.seq),
    requestId: String(row.request_id),
    tool: String(row.tool),
    source: row.source,
    actorAaid: String(row.actor_aaid),
    verdict: row.verdict,
    replayed: Number(row.replayed) === 1,
    inputDigest: String(row.input_digest),
    outputDigest: String(row.output_digest),
    ledgerRef: row.ledger_ref ? String(row.ledger_ref) : null,
    prevReceiptHash: String(row.prev_receipt_hash),
    receiptHash: String(row.receipt_hash),
    sigB64: row.sig_b64 ? String(row.sig_b64) : null,
    sigKeyId: row.sig_key_id ? String(row.sig_key_id) : null,
    ts: Number(row.created_at),
    authzChecks,
  };
}

/**
 * Appends one chained, Ed25519-signed `HOTSWAP-AGENT-RECEIPT-v1` entry to `agent_call_ledger` (`X8`, `I-MCP-2`, `I-MCP-3`).
 * Never stores raw user input — only canonical `inputDigest` and `outputDigest`.
 */
export async function appendAgentCallReceipt(
  db: DbClient,
  params: {
    receiptId: string;
    requestId: string;
    tool: string;
    source: AgentCallSource;
    actorAaid: string;
    verdict: AgentCallVerdict;
    replayed: boolean;
    inputDigest: string;
    outputDigest: string;
    authzChecks: readonly AuthzCheckRecord[];
    ledgerRef?: string | null;
    signer?: AgentReceiptSignerPort;
    nowDbMs?: number;
    demoBatchId?: string | null;
  },
): Promise<StoredAgentReceipt> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const tailRows = await db.query<{ seq: number; receipt_hash: string }>(
    'SELECT seq, receipt_hash FROM agent_call_ledger ORDER BY seq DESC, created_at DESC LIMIT 1',
  );
  const prevSeq = tailRows[0] ? Number(tailRows[0].seq) : 0;
  const prevReceiptHash = tailRows[0]?.receipt_hash
    ? String(tailRows[0].receipt_hash)
    : computeAgentReceiptGenesisHash();
  const nextSeq = prevSeq + 1;

  const signable = {
    requestId: params.requestId,
    tool: params.tool,
    source: params.source,
    actorAaid: params.actorAaid,
    verdict: params.verdict,
    replayed: params.replayed,
    inputDigest: params.inputDigest,
    outputDigest: params.outputDigest,
    ledgerRef: params.ledgerRef ?? null,
    prevReceiptHash,
    ts: nowDb,
  };

  const payloadBytes = buildAgentReceiptSignPayload(signable);
  const receiptHash = computeAgentReceiptHash(signable);

  let sigB64: string | null = null;
  let sigKeyId: string | null = null;
  if (params.signer) {
    try {
      if (params.signer.signAgentReceipt) {
        const signed = await params.signer.signAgentReceipt(payloadBytes);
        if (signed) {
          sigB64 = signed.signatureB64;
          sigKeyId = signed.keyId;
        }
      } else if (params.signer.signRoot) {
        const signed = await params.signer.signRoot(payloadBytes);
        if (signed) {
          sigB64 = signed.sigB64;
          sigKeyId = signed.keyId;
        }
      }
    } catch {
      sigB64 = null;
      sigKeyId = null;
    }
  }

  await db.execute(
    'INSERT IGNORE INTO agent_call_ledger (receipt_id, seq, request_id, tool, source, actor_aaid, verdict, replayed, input_digest, output_digest, authz_json, ledger_ref, prev_receipt_hash, receipt_hash, sig_b64, sig_key_id, created_at, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      params.receiptId,
      nextSeq,
      params.requestId,
      params.tool,
      params.source,
      params.actorAaid,
      params.verdict,
      params.replayed ? 1 : 0,
      params.inputDigest,
      params.outputDigest,
      JSON.stringify(params.authzChecks),
      params.ledgerRef ?? null,
      prevReceiptHash,
      receiptHash,
      sigB64,
      sigKeyId,
      nowDb,
      params.demoBatchId ?? null,
    ],
  );

  return {
    receiptId: params.receiptId,
    seq: nextSeq,
    ...signable,
    receiptHash,
    sigB64,
    sigKeyId,
  };
}

export async function getAgentCallReceipt(
  db: DbClient,
  idOrRequestId: string,
): Promise<(StoredAgentReceipt & { authzChecks: AuthzCheckRecord[] }) | null> {
  const rows = await db.query<AgentCallLedgerRow>(
    'SELECT receipt_id, seq, request_id, tool, source, actor_aaid, verdict, replayed, input_digest, output_digest, authz_json, ledger_ref, prev_receipt_hash, receipt_hash, sig_b64, sig_key_id, created_at, demo_batch_id FROM agent_call_ledger WHERE receipt_id = ? OR request_id = ? LIMIT 1',
    [idOrRequestId, idOrRequestId],
  );
  return rows[0] ? mapAgentLedgerRow(rows[0]) : null;
}

export async function listRecentAgentCalls(
  db: DbClient,
  limit = 50,
): Promise<Array<StoredAgentReceipt & { authzChecks: AuthzCheckRecord[] }>> {
  const rows = await db.queryLimited<AgentCallLedgerRow>(
    'SELECT receipt_id, seq, request_id, tool, source, actor_aaid, verdict, replayed, input_digest, output_digest, authz_json, ledger_ref, prev_receipt_hash, receipt_hash, sig_b64, sig_key_id, created_at, demo_batch_id FROM agent_call_ledger ORDER BY seq DESC, created_at DESC LIMIT ?',
    [],
    Math.min(200, Math.max(1, limit)),
  );
  return rows.map(mapAgentLedgerRow);
}

// --- Dispatch Approvals (X8 Two-Person Human Approval Rule) ---

export async function insertDispatchApproval(
  db: DbClient,
  row: Omit<DispatchApprovalRow, 'version'>,
): Promise<void> {
  await db.execute(
    'INSERT INTO dispatch_approval (approval_id, wave_id, slot_path, plan_digest, requested_by, request_source, status, jira_issue_key, approver_aaids, decided_by, decision_reason, hold_expires_at, created_at, decided_at, version, demo_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
    [
      row.approval_id,
      row.wave_id,
      row.slot_path,
      row.plan_digest,
      row.requested_by,
      row.request_source,
      row.status,
      row.jira_issue_key,
      row.approver_aaids,
      row.decided_by,
      row.decision_reason,
      row.hold_expires_at,
      row.created_at,
      row.decided_at,
      row.demo_batch_id,
    ],
  );
}

export async function getDispatchApprovalById(
  db: DbClient,
  approvalId: string,
): Promise<DispatchApprovalRow | null> {
  const rows = await db.query<DispatchApprovalRow>(
    'SELECT approval_id, wave_id, slot_path, plan_digest, requested_by, request_source, status, jira_issue_key, approver_aaids, decided_by, decision_reason, hold_expires_at, created_at, decided_at, version, demo_batch_id FROM dispatch_approval WHERE approval_id = ? LIMIT 1',
    [approvalId],
  );
  return rows[0] ?? null;
}

export async function findPendingDispatchApproval(
  db: DbClient,
  params: { waveId: string; planDigest: string; slotPath?: string | null; nowDb: number },
): Promise<DispatchApprovalRow | null> {
  const rows = params.slotPath
    ? await db.query<DispatchApprovalRow>(
        "SELECT approval_id, wave_id, slot_path, plan_digest, requested_by, request_source, status, jira_issue_key, approver_aaids, decided_by, decision_reason, hold_expires_at, created_at, decided_at, version, demo_batch_id FROM dispatch_approval WHERE wave_id = ? AND slot_path = ? AND plan_digest = ? AND status = 'PENDING' AND hold_expires_at > ? ORDER BY created_at DESC LIMIT 1",
        [params.waveId, params.slotPath, params.planDigest, params.nowDb],
      )
    : await db.query<DispatchApprovalRow>(
        "SELECT approval_id, wave_id, slot_path, plan_digest, requested_by, request_source, status, jira_issue_key, approver_aaids, decided_by, decision_reason, hold_expires_at, created_at, decided_at, version, demo_batch_id FROM dispatch_approval WHERE wave_id = ? AND slot_path IS NULL AND plan_digest = ? AND status = 'PENDING' AND hold_expires_at > ? ORDER BY created_at DESC LIMIT 1",
        [params.waveId, params.planDigest, params.nowDb],
      );
  return rows[0] ?? null;
}

export async function listDispatchApprovals(
  db: DbClient,
  options?: { status?: DispatchApprovalStatus; waveId?: string; limit?: number },
): Promise<DispatchApprovalRow[]> {
  const lim = Math.min(200, Math.max(1, options?.limit ?? 50));
  if (options?.waveId && options?.status) {
    return db.queryLimited<DispatchApprovalRow>(
      'SELECT approval_id, wave_id, slot_path, plan_digest, requested_by, request_source, status, jira_issue_key, approver_aaids, decided_by, decision_reason, hold_expires_at, created_at, decided_at, version, demo_batch_id FROM dispatch_approval WHERE wave_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?',
      [options.waveId, options.status],
      lim,
    );
  }
  if (options?.waveId) {
    return db.queryLimited<DispatchApprovalRow>(
      'SELECT approval_id, wave_id, slot_path, plan_digest, requested_by, request_source, status, jira_issue_key, approver_aaids, decided_by, decision_reason, hold_expires_at, created_at, decided_at, version, demo_batch_id FROM dispatch_approval WHERE wave_id = ? ORDER BY created_at DESC LIMIT ?',
      [options.waveId],
      lim,
    );
  }
  if (options?.status) {
    return db.queryLimited<DispatchApprovalRow>(
      'SELECT approval_id, wave_id, slot_path, plan_digest, requested_by, request_source, status, jira_issue_key, approver_aaids, decided_by, decision_reason, hold_expires_at, created_at, decided_at, version, demo_batch_id FROM dispatch_approval WHERE status = ? ORDER BY created_at DESC LIMIT ?',
      [options.status],
      lim,
    );
  }
  return db.queryLimited<DispatchApprovalRow>(
    'SELECT approval_id, wave_id, slot_path, plan_digest, requested_by, request_source, status, jira_issue_key, approver_aaids, decided_by, decision_reason, hold_expires_at, created_at, decided_at, version, demo_batch_id FROM dispatch_approval ORDER BY created_at DESC LIMIT ?',
    [],
    lim,
  );
}
