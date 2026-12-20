/**
 * Admin Setup Wizard Services (`04` §5.11, `05` §6.10, `06` §7.2/§7.3/S0-G05', T-WF-10, T-UX-41..42).
 *
 * Zero `manage:jira-configuration` scope (D18):
 * - Step 2: `createBridgeIssue` / `bindBridgeIssue` (P-CAS on `spare_cage.bridge_issue_key`).
 * - Step 3: `rotateHmacKey` (dual-key 7d grace, secret returned once) & `rotateSigningKey` (`CUSTODY`/`BRIDGE`).
 * - Step 5: `probeValidatorLive` (creates `hotswap-probe` issue `asUser`, inserts `__PROBE__` wave + open assignment,
 *   attempts first Done transition, reports `ATTACHED` on 4xx validator error or `NOT_ATTACHED` on 2xx, deletes probe artifacts)
 *   and `getValidatorHeartbeat` (`validator.lastSeen`).
 */
import { HotswapError } from '../../contracts/errors';
import { generateUlid, type PrngPort } from '../../core/ulid';
import type { DbClient } from '../../db/client';
import { insertSigningKey, retireSigningKey } from '../../db/custodyRepo';
import { getAppConfig, insertAuditLog } from '../../db/securityRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { AsUserJiraPort } from '../../platform/jira/asUserPort';
import { JiraRestClient } from '../../platform/jira/routes';
import {
  createAndStoreSigningKey,
  getAppConfigV1,
  rotateHmacSecret,
  type KvsPort,
} from '../../platform/kvs';

export interface SetupServiceDeps {
  db: DbClient;
  kvs: KvsPort;
  jiraAsUser: AsUserJiraPort;
  prng?: PrngPort;
}

/** Admin Step 2a: Create a new cage bridge issue `asUser` and bind `spare_cage.bridge_issue_key` via P-CAS. */
export async function createCageBridgeIssue(
  deps: SetupServiceDeps,
  params: { cageId: string; actorAaid: string; nowDbMs?: number },
): Promise<{ cageId: string; issueKey: string }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  const cageRows = await db.query<{ project_key: string; version: number }>(
    'SELECT project_key, version FROM spare_cage WHERE cage_id = ? LIMIT 1',
    [params.cageId],
  );
  const cage = cageRows[0];
  if (!cage) throw new HotswapError('E_NOT_FOUND', `Spare cage ${params.cageId} not found`);

  const jira = new JiraRestClient(deps.jiraAsUser, { maxCalls: 6 });
  const created = await jira.createJiraIssue({
    projectKey: String(cage.project_key),
    issueTypeName: 'Task',
    summary: `HOTSWAP NetBox bridge — ${params.cageId}`,
    labels: ['hotswap-bridge'],
  });
  if (!created.ok || !created.issueKey) {
    throw new HotswapError('E_INTERNAL', `Failed to create bridge issue in project ${cage.project_key} (${created.status})`);
  }

  const upd = await db.execute(
    'UPDATE spare_cage SET bridge_issue_key = ?, version = version + 1 WHERE cage_id = ? AND version = ?',
    [created.issueKey, params.cageId, Number(cage.version)],
  );
  if (upd.affectedRows !== 1) {
    throw new HotswapError('E_CONFLICT_CAS', `Concurrent spare_cage update while binding bridge issue for ${params.cageId}`);
  }

  await insertAuditLog(db, {
    auditId: generateUlid({ nowMs: () => nowDb }, prng),
    actorAaid: params.actorAaid,
    action: 'BRIDGE_ISSUE_CREATED',
    subject: params.cageId,
    detailsJson: JSON.stringify({ issueKey: created.issueKey, projectKey: cage.project_key }),
  });

  return { cageId: params.cageId, issueKey: created.issueKey };
}

/** Admin Step 2b: Validate existing issue belongs to cage's project `asUser` and bind via P-CAS. */
export async function bindExistingBridgeIssue(
  deps: SetupServiceDeps,
  params: { cageId: string; issueKey: string; actorAaid: string; nowDbMs?: number },
): Promise<{ cageId: string; issueKey: string }> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();

  const cageRows = await db.query<{ project_key: string; version: number }>(
    'SELECT project_key, version FROM spare_cage WHERE cage_id = ? LIMIT 1',
    [params.cageId],
  );
  const cage = cageRows[0];
  if (!cage) throw new HotswapError('E_NOT_FOUND', `Spare cage ${params.cageId} not found`);

  const jira = new JiraRestClient(deps.jiraAsUser, { maxCalls: 6 });
  const issue = await jira.getIssue(params.issueKey);
  if (!issue.ok || !issue.key) {
    throw new HotswapError('E_NOT_FOUND', `Issue ${params.issueKey} not found or inaccessible`);
  }
  if (issue.projectKey !== String(cage.project_key)) {
    throw new HotswapError(
      'E_VALIDATION',
      `Issue ${params.issueKey} belongs to project ${issue.projectKey ?? 'UNKNOWN'}, expected ${cage.project_key}`,
    );
  }

  const upd = await db.execute(
    'UPDATE spare_cage SET bridge_issue_key = ?, version = version + 1 WHERE cage_id = ? AND version = ?',
    [params.issueKey, params.cageId, Number(cage.version)],
  );
  if (upd.affectedRows !== 1) {
    throw new HotswapError('E_CONFLICT_CAS', `Concurrent spare_cage update for ${params.cageId}`);
  }

  await insertAuditLog(db, {
    auditId: generateUlid({ nowMs: () => nowDb }, prng),
    actorAaid: params.actorAaid,
    action: 'BRIDGE_ISSUE_BOUND',
    subject: params.cageId,
    detailsJson: JSON.stringify({ issueKey: params.issueKey }),
  });

  return { cageId: params.cageId, issueKey: params.issueKey };
}

/** Admin Step 3a: Rotate dual-key HMAC secret and audit-log (`04` §5.8, `06` §7.2). */
export async function adminRotateHmacKey(
  deps: Pick<SetupServiceDeps, 'db' | 'kvs' | 'prng'>,
  params: { actorAaid: string; nowDbMs?: number },
): Promise<{ keyId: string; secretOnce: string; previousKeyId: string | null; previousValidUntil: number }> {
  const nowDb = params.nowDbMs ?? (await deps.db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const keyId = `hmac-${generateUlid({ nowMs: () => nowDb }, prng).slice(-10).toLowerCase()}`;

  const res = await rotateHmacSecret(deps.kvs, keyId, nowDb);
  await insertAuditLog(deps.db, {
    auditId: generateUlid({ nowMs: () => nowDb }, prng),
    actorAaid: params.actorAaid,
    action: 'HMAC_KEY_ROTATED',
    subject: keyId,
    detailsJson: JSON.stringify({ previousKeyId: res.previousKeyId, previousValidUntil: res.previousValidUntil }),
  });
  return res;
}

/** Admin Step 3b: Generate & rotate Ed25519 custody or bridge signing key (`02` §3.5, `06` §7.2). */
export async function adminRotateSigningKey(
  deps: Pick<SetupServiceDeps, 'db' | 'kvs' | 'prng'>,
  params: { purpose: 'CUSTODY' | 'BRIDGE'; actorAaid: string; nowDbMs?: number },
): Promise<{ keyId: string; purpose: 'CUSTODY' | 'BRIDGE'; publicKeySpkiB64Url: string; retiredKeyId: string | null }> {
  const nowDb = params.nowDbMs ?? (await deps.db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const prefix = params.purpose === 'CUSTODY' ? 'cus' : 'brg';
  const keyId = `${prefix}-${generateUlid({ nowMs: () => nowDb }, prng).slice(-10).toLowerCase()}`;

  const created = await createAndStoreSigningKey(deps.kvs, params.purpose, keyId);
  await insertSigningKey(deps.db, {
    key_id: keyId,
    purpose: params.purpose,
    alg: 'Ed25519',
    public_key_b64: created.publicKeySpkiB64Url,
    created_at: nowDb,
    retired_at: 0,
  });

  if (created.previousKeyId) {
    await retireSigningKey(deps.db, created.previousKeyId, nowDb);
  }

  await insertAuditLog(deps.db, {
    auditId: generateUlid({ nowMs: () => nowDb }, prng),
    actorAaid: params.actorAaid,
    action: `SIGNING_KEY_ROTATED_${params.purpose}`,
    subject: keyId,
    detailsJson: JSON.stringify({ retiredKeyId: created.previousKeyId }),
  });

  return {
    keyId,
    purpose: params.purpose,
    publicKeySpkiB64Url: created.publicKeySpkiB64Url,
    retiredKeyId: created.previousKeyId,
  };
}

/** Admin Step 5a: Reads passive validator heartbeat (`validator.lastSeen`, H4-P4). */
export async function getValidatorHeartbeat(
  db: DbClient,
): Promise<{ issueKey: string; at: number } | null> {
  const raw = await getAppConfig(db, 'validator.lastSeen');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { issueKey?: string; at?: number };
    if (typeof parsed.issueKey === 'string' && typeof parsed.at === 'number') {
      return { issueKey: parsed.issueKey, at: parsed.at };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Admin Step 5b: Live workflow validator attachment probe (`S0-G05'`, `T-WF-10`, `05` §6.10, zero `manage:jira-configuration` scope).
 * 1. Creates temporary `hotswap-probe` issue `asUser` in ops project.
 * 2. Inserts a synthetic `__PROBE__` wave + 1 unverified `RESERVED` assignment bound to that issue key.
 * 3. Attempts the first Done-category transition `asUser`:
 *    - 4xx containing validator block message -> `ATTACHED`.
 *    - 2xx -> `NOT_ATTACHED`.
 * 4. Deletes probe issue and synthetic SQL rows in `finally`, reporting any cleanup failure honestly.
 */
export async function probeValidatorLive(
  deps: SetupServiceDeps,
  params: { actorAaid: string; nowDbMs?: number },
): Promise<{
  status: 'ATTACHED' | 'NOT_ATTACHED' | 'INCONCLUSIVE';
  probeIssueKey: string | null;
  transitionHttpStatus: number | null;
  detail: string;
  cleanupOk: boolean;
  cleanupError?: string;
}> {
  const { db, kvs } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const cfg = await getAppConfigV1(kvs);
  const opsProjectKey = cfg?.opsProjectKey;
  if (!opsProjectKey) {
    throw new HotswapError('E_NOT_CONFIGURED', 'Configure opsProjectKey before probing the workflow validator');
  }

  const jira = new JiraRestClient(deps.jiraAsUser, { maxCalls: 8 });
  const probeWaveId = generateUlid({ nowMs: () => nowDb }, prng);
  let probeIssueKey: string | null = null;
  let status: 'ATTACHED' | 'NOT_ATTACHED' | 'INCONCLUSIVE' = 'INCONCLUSIVE';
  let transitionHttpStatus: number | null = null;
  let detail: string;
  let cleanupOk = true;
  let cleanupError: string | undefined;

  try {
    const created = await jira.createJiraIssue({
      projectKey: opsProjectKey,
      issueTypeName: 'Task',
      summary: `[HOTSWAP PROBE] Validator check ${probeWaveId.slice(-6)}`,
      labels: ['hotswap-probe'],
    });
    if (!created.ok || !created.issueKey) {
      throw new HotswapError('E_INTERNAL', `Could not create probe issue (${created.status})`);
    }
    probeIssueKey = created.issueKey;

    const zeroSha = '0'.repeat(64);
    await db.execute(
      "INSERT INTO swap_wave (wave_id, status, scope_path, spare_cap_mode, input_digest, plan_digest, cert_sha256, cert_chunks, cert_verified, max_violation, residual_arcs, optimal_obj60, greedy_obj60, optimal_cash60, greedy_cash60, fault_count, expedite_count, blocked_bay_count, pinned_count, solver_ms, jira_issue_key, jira_project_key, expires_at, created_by, created_at, updated_at, version, demo_batch_id) VALUES (?, 'ACTIVE', '__PROBE__', 'HARD_STALL', ?, ?, ?, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, ?, ?, 0, ?, ?, ?, 0, NULL)",
      [probeWaveId, zeroSha, zeroSha, zeroSha, probeIssueKey, opsProjectKey, params.actorAaid, nowDb, nowDb],
    );
    await db.execute(
      "INSERT INTO swap_assignment (wave_id, slot_path, attempt, assign_kind, pulled_serial_expected, pulled_serial_scanned, assigned_serial, installed_serial_scanned, substitution_of, source_cage_id, eta_min, edge_obj60, edge_cash60, plan_digest, scan_state, exception_code, scanned_by, pull_intent_id, custody_intent_id, installed_at, verified_at, verify_evidence, version, demo_batch_id) VALUES (?, 'H1.C1.R01.N01.G01', 0, 'SPARE', NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, 0, ?, 'RESERVED', NULL, NULL, NULL, NULL, 0, 0, NULL, 0, NULL)",
      [probeWaveId, zeroSha],
    );

    const trs = await jira.getTransitions(probeIssueKey);
    const doneTr = trs.transitions.find((t) => t.toStatusCategoryKey === 'done');
    if (!doneTr) {
      detail = 'No Done transition found on probe issue workflow';
    } else {
      const trRes = await jira.transitionIssue(probeIssueKey, doneTr.id);
      transitionHttpStatus = trRes.status;
      if (trRes.ok) {
        status = 'NOT_ATTACHED';
        detail = `Done transition '${doneTr.name}' succeeded (HTTP ${trRes.status}) despite unverified probe assignment`;
      } else if (trRes.status >= 400 && trRes.status < 500) {
        const msg = trRes.errorBody ?? '';
        const isHotswapBlock = /not verified|hotswap|custody/i.test(msg);
        status = isHotswapBlock ? 'ATTACHED' : 'INCONCLUSIVE';
        detail = isHotswapBlock
          ? `Validator blocked Done transition as expected (HTTP ${trRes.status}): ${msg.slice(0, 200)}`
          : `Transition returned HTTP ${trRes.status} without HOTSWAP validator message: ${msg.slice(0, 200)}`;
      } else {
        detail = `Transition returned unexpected HTTP ${trRes.status}`;
      }
    }
  } finally {
    // Clean up probe SQL rows and Jira issue unconditionally
    try {
      await db.execute('DELETE FROM swap_assignment WHERE wave_id = ?', [probeWaveId]);
      await db.execute('DELETE FROM swap_wave WHERE wave_id = ?', [probeWaveId]);
    } catch (e) {
      cleanupOk = false;
      cleanupError = `SQL cleanup failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (probeIssueKey) {
      const del = await jira.deleteIssue(probeIssueKey).catch(() => ({ ok: false, status: 500 }));
      if (!del.ok && del.status !== 404) {
        cleanupOk = false;
        cleanupError = `${cleanupError ? `${cleanupError}; ` : ''}Failed to delete probe issue ${probeIssueKey} (HTTP ${del.status})`;
      }
    }
  }

  return {
    status,
    probeIssueKey,
    transitionHttpStatus,
    detail,
    cleanupOk,
    ...(cleanupError ? { cleanupError } : {}),
  };
}
