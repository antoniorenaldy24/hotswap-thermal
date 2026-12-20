/**
 * MCP Authorization Entry (`04_INTEGRATIONS_MCP_AGENT_LLM_NETBOX.md` §5.4, INV-02).
 *
 * Delegates strictly to the shared `asUser()`-only `AuthzSession` in `src/app/authz/authzService.ts`.
 * Stage-A executes BEFORE any Forge SQL query; Stage-B derives `waveCages(W)` / cage project sets
 * via single-call `/rest/api/3/permissions/project`. Zero `asApp` reachability.
 */
import {
  AuthzSession,
  type StageAContext,
  type StageAPermission,
  type StageBResult,
} from '../app/authz/authzService';
import { createForgeKvsPort, type KvsPort } from '../platform/kvs';
import type { AsUserJiraPort } from '../platform/jira/asUserPort';

export { AuthzSession };
export type { StageAContext, StageAPermission, StageBResult };
export type RequiredStageAPermission = StageAPermission;
export type StageAAuthzContext = StageAContext;

export function createMcpAuthzSession(
  jira: AsUserJiraPort,
  kvs: KvsPort = createForgeKvsPort(),
  nowMs: () => number = () => Date.now(),
): AuthzSession {
  return new AuthzSession(jira, kvs, nowMs);
}

/**
 * Convenience single-call Stage-A guard (`04` §5.4, INV-02).
 */
export async function runStageAAuthz(
  jira: AsUserJiraPort,
  requiredPerm: StageAPermission,
  kvs: KvsPort = createForgeKvsPort(),
  nowMs: () => number = () => Date.now(),
): Promise<StageAContext> {
  const session = createMcpAuthzSession(jira, kvs, nowMs);
  return session.requireStageA(requiredPerm);
}
