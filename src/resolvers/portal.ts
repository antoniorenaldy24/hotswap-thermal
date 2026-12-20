import Resolver from '@forge/resolver';
import {
  HotswapError,
  ScanSubmissionV1Schema,
} from '../contracts/index';
import { createAsUserJiraPort, route } from '../platform/jira/asUserPort';

const resolver = new Resolver();

/**
 * Free JSM Portal Remote-Hands Cut-Sheet resolver (`04` §5.11, S0-G07).
 * Verifies request access on EVERY call via `asUser GET /rest/servicedeskapi/request/{issueKey}`.
 */
async function assertPortalRequestAccess(issueKey: string): Promise<void> {
  const jira = createAsUserJiraPort();
  const res = await jira.requestJira(route`/rest/servicedeskapi/request/${issueKey}`);
  if (!res.ok) {
    throw new HotswapError(
      'E_PORTAL_FORBIDDEN',
      'You do not have access to this swap wave request. Ask NOC to add you as a request participant.',
      { issueKey, status: res.status },
    );
  }
}

resolver.define('getCutSheet', async ({ context }) => {
  const ext = (context.extension ?? {}) as { request?: { key?: string } };
  const issueKey = ext.request?.key;
  if (!issueKey) {
    throw new HotswapError('E_NOT_FOUND', 'No JSM request key found in portal context');
  }
  await assertPortalRequestAccess(issueKey);
  return {
    ok: true,
    stage: 'WP-01',
    issueKey,
    assignments: [],
  };
});

resolver.define('submitScan', async ({ payload, context }) => {
  const ext = (context.extension ?? {}) as { request?: { key?: string } };
  const issueKey = ext.request?.key;
  if (!issueKey) {
    throw new HotswapError('E_NOT_FOUND', 'No JSM request key found in portal context');
  }
  await assertPortalRequestAccess(issueKey);
  const parsed = ScanSubmissionV1Schema.safeParse(payload);
  if (!parsed.success) {
    throw new HotswapError('E_VALIDATION', 'Invalid scan submission payload', {
      issues: parsed.error.issues,
    });
  }
  return {
    ok: true,
    stage: 'WP-01',
    issueKey,
    accepted: parsed.data.slotPath,
  };
});

export const handler = resolver.getDefinitions();
