import { kvs } from '@forge/kvs';
import {
  HotswapError,
  type AuthzCheckRecord,
} from '../contracts/index';
import { route, type AsUserJiraPort } from '../platform/jira/asUserPort';

export type RequiredStageAPermission = 'BROWSE_PROJECTS' | 'EDIT_ISSUES';

export interface StageAAuthzContext {
  accountId: string;
  opsProjectKey: string;
  checks: AuthzCheckRecord[];
}

interface ConfigV1 {
  opsProjectKey?: string;
}

/**
 * Stage-A `asUser()` authorization (`04` §5.4, INV-02).
 * MUST execute BEFORE any Forge SQL query on every `rovo:mcp` and `rovo:agent` call.
 */
export async function runStageAAuthz(
  jira: AsUserJiraPort,
  requiredPerm: RequiredStageAPermission,
): Promise<StageAAuthzContext> {
  const cfg = (await kvs.get('config:v1')) as ConfigV1 | undefined;
  const opsProjectKey = cfg?.opsProjectKey;
  if (!opsProjectKey) {
    throw new HotswapError(
      'E_NOT_CONFIGURED',
      'HOTSWAP-THERMAL is not configured yet. Complete Step 1 of HOTSWAP-THERMAL Setup (ops project key).',
    );
  }

  const t0 = Date.now();
  const permRes = await jira.requestJira(
    route`/rest/api/3/mypermissions?projectKey=${opsProjectKey}&permissions=BROWSE_PROJECTS,EDIT_ISSUES`,
  );
  const permMs = Math.max(0, Date.now() - t0);

  if (!permRes.ok) {
    throw new HotswapError(
      'E_AUTHZ_CHECK_FAILED',
      `Jira mypermissions check failed with status ${permRes.status}`,
      { status: permRes.status, project: opsProjectKey },
    );
  }

  const permJson = (await permRes.json()) as {
    permissions?: Record<string, { havePermission?: boolean }>;
  };
  const granted = Boolean(permJson.permissions?.[requiredPerm]?.havePermission);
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

  const meRes = await jira.requestJira(route`/rest/api/3/myself`);
  if (!meRes.ok) {
    throw new HotswapError('E_AUTHZ_CHECK_FAILED', `Jira /myself check failed (${meRes.status})`);
  }
  const meJson = (await meRes.json()) as { accountId?: string };
  if (!meJson.accountId) {
    throw new HotswapError('E_AUTHZ_CHECK_FAILED', 'Jira /myself response missing accountId');
  }

  return {
    accountId: meJson.accountId,
    opsProjectKey,
    checks,
  };
}
