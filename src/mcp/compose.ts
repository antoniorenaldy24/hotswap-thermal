import crypto from 'node:crypto';
import { generateUlid } from '../core/ulid';
import { createAsUserJiraPort, type AsUserJiraPort } from '../platform/jira/asUserPort';
import { enqueueFromMcp } from '../app/jobs/enqueueFromMcp';

export interface McpRuntimeDeps {
  jira: AsUserJiraPort;
  enqueueFromMcp: typeof enqueueFromMcp;
  nowMs: () => number;
  newRequestId: () => string;
}

/**
 * MCP dependency composition root (`04` §5.5 item 6, INV-02).
 * Accepts ONLY `AsUserJiraPort` and audited `enqueueFromMcp`. Zero `asApp` reachability.
 */
export function composeMcpDeps(overrides?: Partial<McpRuntimeDeps>): McpRuntimeDeps {
  const nowMs = overrides?.nowMs ?? (() => Date.now());
  const prng = {
    nextU32(): number {
      return crypto.randomBytes(4).readUInt32BE(0);
    },
  };
  return {
    jira: overrides?.jira ?? createAsUserJiraPort(),
    enqueueFromMcp: overrides?.enqueueFromMcp ?? enqueueFromMcp,
    nowMs,
    newRequestId: overrides?.newRequestId ?? (() => generateUlid({ nowMs }, prng)),
  };
}
