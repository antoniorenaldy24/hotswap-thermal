/**
 * Shared Stage-A / Stage-B / Admin / Portal Authorization Service (`04` §5.4, INV-02, B2, T-SEC-10..25).
 *
 * Strictly `asUser()`-only: takes an injected `AsUserJiraPort` (NEVER `asApp`), caches Stage-A per invocation,
 * derives `waveCages(W)` and `waveRemoteHands(W)` from SQL, and fails closed on KVS/Jira errors.
 */
import { HotswapError } from '../../contracts/errors';
import type { AuthzCheckRecord } from '../../contracts/mcp';
import { compareAscii } from '../../core/ports';
import type { DbClient } from '../../db/client';
import { buildInPlaceholders } from '../../db/client';
import { listWaveCages } from '../../db/waveRepo';
import { getAppConfigV1, type KvsPort } from '../../platform/kvs';
import type { AsUserJiraPort } from '../../platform/jira/asUserPort';
import { DEFAULT_MAX_AS_USER_CALLS, JiraRestClient } from '../../platform/jira/routes';

export type StageAPermission = 'BROWSE_PROJECTS' | 'EDIT_ISSUES';

export interface StageAContext {
  accountId: string;
  opsProjectKey: string;
  permissions: {
    BROWSE_PROJECTS: boolean;
    EDIT_ISSUES: boolean;
    ADMINISTER: boolean;
  };
  checks: AuthzCheckRecord[];
}

export interface StageBResult {
  permittedProjects: Set<string>;
  permittedCages: Set<string>;
  filteredCages: string[];
  check: AuthzCheckRecord;
}

export interface PortalAuthzContext {
  accountId: string;
  issueKey: string;
  waveId: string;
  isLicensedAgentPreview: boolean;
  waveCages: string[];
}

/**
 * Per-invocation authorization helper caching Stage-A and Stage-B results (`04` §5.4).
 */
export class AuthzSession {
  private readonly jira: JiraRestClient;
  private stageACache: StageAContext | null = null;
  private readonly stageBProjectCache = new Map<StageAPermission, { set: Set<string>; ms: number }>();

  constructor(
    asUserPort: AsUserJiraPort,
    private readonly kvs: KvsPort,
    private readonly nowMs: () => number = () => Date.now(),
    jiraMaxCalls = DEFAULT_MAX_AS_USER_CALLS,
  ) {
    this.jira = new JiraRestClient(asUserPort, { maxCalls: jiraMaxCalls });
  }

  /**
   * Stage-A authz (`04` §5.4): MUST execute BEFORE any Forge SQL query.
   * Reads `config:v1.opsProjectKey` from KVS -> `mypermissions` -> `/myself`.
   * Fails closed on KVS outage (`E_AUTHZ_CHECK_FAILED`), missing config (`E_NOT_CONFIGURED`),
   * or missing permission (`E_AUTHZ_FORBIDDEN`).
   */
  async requireStageA(requiredPerm: StageAPermission): Promise<StageAContext> {
    if (this.stageACache) {
      if (!this.stageACache.permissions[requiredPerm]) {
        throw new HotswapError(
          'E_AUTHZ_FORBIDDEN',
          `Missing ${requiredPerm} on configured ops project ${this.stageACache.opsProjectKey}`,
          { project: this.stageACache.opsProjectKey, permission: requiredPerm },
        );
      }
      return this.stageACache;
    }

    let opsProjectKey: string | undefined;
    try {
      const cfg = await getAppConfigV1(this.kvs);
      opsProjectKey = cfg?.opsProjectKey;
    } catch {
      throw new HotswapError(
        'E_AUTHZ_CHECK_FAILED',
        'Failed to read HOTSWAP configuration from KVS during Stage-A authorization',
      );
    }

    if (!opsProjectKey) {
      throw new HotswapError(
        'E_NOT_CONFIGURED',
        'HOTSWAP-THERMAL is not configured yet. Complete Step 1 of HOTSWAP-THERMAL Setup (ops project key).',
      );
    }

    const t0 = this.nowMs();
    let permRes: Awaited<ReturnType<JiraRestClient['getMyPermissions']>>;
    try {
      permRes = await this.jira.getMyPermissions(['BROWSE_PROJECTS', 'EDIT_ISSUES', 'ADMINISTER'], opsProjectKey);
    } catch (err) {
      if (err instanceof HotswapError) throw err;
      throw new HotswapError('E_AUTHZ_CHECK_FAILED', 'Jira mypermissions request failed');
    }
    const permMs = Math.max(0, this.nowMs() - t0);

    if (!permRes.ok) {
      throw new HotswapError(
        'E_AUTHZ_CHECK_FAILED',
        `Jira mypermissions check failed with status ${permRes.status}`,
        { status: permRes.status, project: opsProjectKey },
      );
    }

    const canBrowse = Boolean(permRes.permissions.BROWSE_PROJECTS?.havePermission);
    const canEdit = Boolean(permRes.permissions.EDIT_ISSUES?.havePermission);
    const canAdmin = Boolean(permRes.permissions.ADMINISTER?.havePermission);
    const granted = requiredPerm === 'EDIT_ISSUES' ? canEdit : canBrowse;
    const checks: AuthzCheckRecord[] = [
      { project: opsProjectKey, permission: requiredPerm, ok: granted, ms: permMs },
    ];

    if (!granted) {
      throw new HotswapError(
        'E_AUTHZ_FORBIDDEN',
        `Missing ${requiredPerm} on configured ops project ${opsProjectKey}`,
        { project: opsProjectKey, permission: requiredPerm },
      );
    }

    const meRes = await this.jira.getMyself().catch(() => ({ ok: false as const, status: 502, accountId: undefined }));
    if (!meRes.ok || !meRes.accountId) {
      throw new HotswapError('E_AUTHZ_CHECK_FAILED', `Jira /myself check failed (${meRes.status})`);
    }

    this.stageACache = {
      accountId: meRes.accountId,
      opsProjectKey,
      permissions: { BROWSE_PROJECTS: canBrowse, EDIT_ISSUES: canEdit, ADMINISTER: canAdmin },
      checks,
    };
    return this.stageACache;
  }

  /**
   * Global Jira admin check (`04` §5.4): `mypermissions?permissions=ADMINISTER`.
   */
  async requireAdmin(): Promise<{ accountId: string; check: AuthzCheckRecord }> {
    const t0 = this.nowMs();
    const res = await this.jira.getMyPermissions(['ADMINISTER']).catch(() => ({
      ok: false as const,
      status: 502,
      permissions: {} as Record<string, { havePermission: boolean }>,
    }));
    const ms = Math.max(0, this.nowMs() - t0);
    if (!res.ok) {
      throw new HotswapError('E_AUTHZ_CHECK_FAILED', `Jira ADMINISTER check failed (${res.status})`);
    }
    const ok = Boolean(res.permissions.ADMINISTER?.havePermission);
    if (!ok) {
      throw new HotswapError('E_AUTHZ_FORBIDDEN', 'Missing global ADMINISTER permission');
    }
    const me = await this.jira.getMyself().catch(() => ({ ok: false as const, status: 502, accountId: undefined }));
    if (!me.ok || !me.accountId) {
      throw new HotswapError('E_AUTHZ_CHECK_FAILED', 'Jira /myself check failed');
    }
    return {
      accountId: me.accountId,
      check: { project: '*', permission: 'ADMINISTER', ok: true, ms },
    };
  }

  /**
   * Stage-B single-call project permission check (`04` §5.4, T-SEC-14, T-SEC-25):
   * - `mode === 'REQUIRE_ALL'` (mutations): every target cage's `project_key` MUST be permitted, else `E_AUTHZ_FORBIDDEN`.
   * - `mode === 'FILTER'` (reads): returns permitted cages and `filteredCages[]`.
   */
  async checkStageBCages(
    db: DbClient,
    cageIds: readonly string[],
    permission: StageAPermission,
    mode: 'REQUIRE_ALL' | 'FILTER',
  ): Promise<StageBResult> {
    const uniqueCages = Array.from(new Set(cageIds)).sort(compareAscii);
    if (uniqueCages.length === 0) {
      return {
        permittedProjects: new Set(),
        permittedCages: new Set(),
        filteredCages: [],
        check: { project: '*', permission, ok: true, ms: 0 },
      };
    }

    const cageRows = await db.queryLimited<{ cage_id: string; project_key: string }>(
      `SELECT cage_id, project_key FROM spare_cage WHERE cage_id IN ${buildInPlaceholders(uniqueCages.length)} ORDER BY cage_id ASC LIMIT ?`,
      uniqueCages,
      uniqueCages.length,
    );
    const cageToProject = new Map<string, string>();
    for (const r of cageRows) {
      cageToProject.set(String(r.cage_id), String(r.project_key));
    }

    const targetProjects = Array.from(new Set(cageToProject.values())).sort(compareAscii);
    let cached = this.stageBProjectCache.get(permission);
    if (!cached) {
      const t0 = this.nowMs();
      const res = await this.jira.getPermittedProjects([permission]).catch(() => ({
        ok: false as const,
        status: 502,
        projectKeys: new Set<string>(),
      }));
      const ms = Math.max(0, this.nowMs() - t0);
      if (!res.ok) {
        throw new HotswapError(
          'E_AUTHZ_CHECK_FAILED',
          `Stage-B /permissions/project check failed (${res.status})`,
        );
      }
      cached = { set: res.projectKeys, ms };
      this.stageBProjectCache.set(permission, cached);
    }

    const permittedCages = new Set<string>();
    const filteredCages: string[] = [];
    const missingProjects: string[] = [];

    for (const c of uniqueCages) {
      const proj = cageToProject.get(c);
      if (!proj) {
        filteredCages.push(c);
        continue;
      }
      if (cached.set.has(proj)) {
        permittedCages.add(c);
      } else {
        filteredCages.push(c);
        if (!missingProjects.includes(proj)) missingProjects.push(proj);
      }
    }

    const allOk = filteredCages.length === 0;
    const check: AuthzCheckRecord = {
      project: targetProjects.join(',') || '*',
      permission,
      ok: allOk,
      ms: cached.ms,
    };

    if (mode === 'REQUIRE_ALL' && !allOk) {
      throw new HotswapError(
        'E_AUTHZ_FORBIDDEN',
        `Missing ${permission} on target cage project(s): ${missingProjects.join(', ') || filteredCages.join(', ')}`,
        { permission, missingProjects, filteredCages },
      );
    }

    return {
      permittedProjects: cached.set,
      permittedCages,
      filteredCages,
      check,
    };
  }

  /**
   * Convenience Stage-B check for a wave W over `waveCages(W)` (union of home + source cages) plus optional extra cages (e.g. cross-cage substitution cage Y).
   */
  async checkStageBWave(
    db: DbClient,
    waveId: string,
    permission: StageAPermission,
    mode: 'REQUIRE_ALL' | 'FILTER',
    extraCages: readonly string[] = [],
  ): Promise<StageBResult> {
    const waveCages = await listWaveCages(db, waveId);
    const allCages = Array.from(new Set([...waveCages, ...extraCages])).sort(compareAscii);
    return this.checkStageBCages(db, allCages, permission, mode);
  }

  /**
   * Portal cut-sheet authorization (`04` §5.4, T-SEC-24):
   * 1. `asUser GET /rest/servicedeskapi/request/{issueKey}` returns 2xx (customer has JSM portal access).
   * 2. AND caller's `accountId ∈ waveRemoteHands(W)` (deduplicated union of `spare_cage.remote_hands_aaids` over `waveCages(W)`),
   *    OR caller has `EDIT_ISSUES` on the configured ops project (licensed agent previewing).
   */
  async requirePortalAccess(
    db: DbClient,
    issueKey: string,
    waveId: string,
    callerAccountId?: string,
  ): Promise<PortalAuthzContext> {
    const access = await this.jira.checkPortalRequestAccess(issueKey).catch(() => ({
      ok: false as const,
      status: 502,
    }));
    if (!access.ok) {
      if (access.status === 401 || access.status === 403 || access.status === 404) {
        throw new HotswapError(
          'E_PORTAL_FORBIDDEN',
          `You do not have portal access to request ${issueKey}. Ask NOC to add you as a request participant.`,
          { issueKey, status: access.status },
        );
      }
      throw new HotswapError(
        'E_AUTHZ_CHECK_FAILED',
        `JSM portal request access check failed (${access.status})`,
      );
    }

    // Prefer Forge-injected `req.context.accountId` because unlicensed JSM portal customers
    // frequently receive 403 Forbidden from `asUser GET /rest/api/3/myself`.
    let accountId =
      typeof callerAccountId === 'string' && callerAccountId.trim().length > 0
        ? callerAccountId.trim()
        : undefined;
    if (!accountId) {
      const me = await this.jira.getMyself().catch(() => ({ ok: false as const, status: 502, accountId: undefined }));
      if (!me.ok || !me.accountId) {
        throw new HotswapError('E_AUTHZ_CHECK_FAILED', 'Jira /myself check failed for portal caller');
      }
      accountId = me.accountId;
    }

    const { waveCages, remoteHandsAaids } = await computeWaveRemoteHands(db, waveId);
    if (remoteHandsAaids.includes(accountId)) {
      return {
        accountId,
        issueKey,
        waveId,
        isLicensedAgentPreview: false,
        waveCages,
      };
    }

    // Fallback: licensed agent previewing (`EDIT_ISSUES` on ops project AND Stage-B `waveCages(W)`)
    const cfg = await getAppConfigV1(this.kvs).catch(() => null);
    if (cfg?.opsProjectKey) {
      const perm = await this.jira.getMyPermissions(['EDIT_ISSUES'], cfg.opsProjectKey).catch(() => ({
        ok: false as const,
        status: 502,
        permissions: {} as Record<string, { havePermission: boolean }>,
      }));
      if (perm.ok && perm.permissions.EDIT_ISSUES?.havePermission) {
        if (waveCages.length > 0) {
          await this.checkStageBWave(db, waveId, 'EDIT_ISSUES', 'REQUIRE_ALL');
        }
        return {
          accountId,
          issueKey,
          waveId,
          isLicensedAgentPreview: true,
          waveCages,
        };
      }
    }

    throw new HotswapError(
      'E_PORTAL_FORBIDDEN',
      `Caller is not assigned to remote hands for wave ${waveId} cages (${waveCages.join(', ')}) and lacks EDIT_ISSUES preview permission. Ask NOC to add you as a participant.`,
      { issueKey, waveId, waveCages },
    );
  }
}

/**
 * Computes `waveCages(W)` and deduplicated `waveRemoteHands(W)` strictly from SQL (`04` §5.4 B2 & §5.5 H4-P1).
 */
export async function computeWaveRemoteHands(
  db: DbClient,
  waveId: string,
): Promise<{ waveCages: string[]; remoteHandsAaids: string[] }> {
  const waveCages = await listWaveCages(db, waveId);
  if (waveCages.length === 0) return { waveCages: [], remoteHandsAaids: [] };

  const rows = await db.queryLimited<{ cage_id: string; remote_hands_aaids: string }>(
    `SELECT cage_id, remote_hands_aaids FROM spare_cage WHERE cage_id IN ${buildInPlaceholders(waveCages.length)} ORDER BY cage_id ASC LIMIT ?`,
    waveCages,
    waveCages.length,
  );

  const aaids = new Set<string>();
  for (const r of rows) {
    try {
      const parsed = JSON.parse(String(r.remote_hands_aaids ?? '[]'));
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === 'string' && id.trim().length > 0) {
            aaids.add(id.trim());
          }
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return { waveCages, remoteHandsAaids: [...aaids].sort(compareAscii) };
}
