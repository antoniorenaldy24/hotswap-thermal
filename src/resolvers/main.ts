import Resolver from '@forge/resolver';
import { sql } from '@forge/sql';
import { kvs } from '@forge/kvs';
import {
  HotswapError,
  McpConsoleExecuteInputSchema,
} from '../contracts';
import { createAsUserJiraPort, route } from '../platform/jira/asUserPort';
import { runSpike0Probes } from '../app/probes/spike0';
import { MCP_HANDLER_MAP } from '../mcp/handlers';

const resolver = new Resolver();

resolver.define('getBootstrap', async () => {
  const cfg = (await kvs.get('config:v1')) as Record<string, unknown> | undefined;
  return {
    ok: true,
    stage: 'WP-01',
    configured: Boolean(cfg?.opsProjectKey),
    opsProjectKey: cfg?.opsProjectKey ?? null,
  };
});

resolver.define('probeSpike0', async ({ payload }) => {
  const raw = (payload ?? {}) as { probeId?: string };
  const probeId =
    typeof raw.probeId === 'string' && raw.probeId.length > 0
      ? raw.probeId.slice(0, 32)
      : `s0-${Date.now()}`;
  const jira = createAsUserJiraPort();
  const gates = await runSpike0Probes(jira, probeId);
  return { ok: gates.every((g) => g.ok), probeId, gates };
});

/** Admin-only quick setup for Spike-0 live verification (sets `config:v1.opsProjectKey`). */
resolver.define('saveQuickOpsConfig', async ({ payload }) => {
  const raw = (payload ?? {}) as { opsProjectKey?: string };
  const opsProjectKey = typeof raw.opsProjectKey === 'string' ? raw.opsProjectKey.trim().toUpperCase() : '';
  if (!/^[A-Z][A-Z0-9_]{1,15}$/.test(opsProjectKey)) {
    throw new HotswapError('E_VALIDATION', 'opsProjectKey must be a valid Jira project key (e.g. ITO)');
  }
  const jira = createAsUserJiraPort();
  const permRes = await jira.requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  if (!permRes.ok) {
    throw new HotswapError('E_AUTHZ_CHECK_FAILED', `ADMINISTER check failed (${permRes.status})`);
  }
  const permJson = (await permRes.json()) as {
    permissions?: Record<string, { havePermission?: boolean }>;
  };
  if (!permJson.permissions?.ADMINISTER?.havePermission) {
    throw new HotswapError('E_AUTHZ_FORBIDDEN', 'Jira ADMINISTER permission is required to save setup config');
  }
  const existing = ((await kvs.get('config:v1')) as Record<string, unknown> | undefined) ?? {};
  const next = { ...existing, opsProjectKey, updatedAt: Date.now() };
  await kvs.set('config:v1', next);
  return { ok: true, opsProjectKey };
});

resolver.define('getValidatorHeartbeat', async () => {
  const res = await sql
    .prepare<{ cfg_value: string; updated_at: number }>(
      'SELECT cfg_value, updated_at FROM app_config WHERE cfg_key = ? LIMIT 1',
    )
    .bindParams('validator.lastSeen')
    .execute();
  const row = res.rows[0];
  return {
    ok: true,
    heartbeat: row ? (JSON.parse(row.cfg_value) as Record<string, unknown>) : null,
    updatedAt: row?.updated_at ?? null,
  };
});

/** Executes identical `src/mcp/handlers.ts` code path (`asUser` only, `04` §5.11). */
resolver.define('mcpConsoleExecute', async ({ payload }) => {
  const parsed = McpConsoleExecuteInputSchema.safeParse(payload);
  if (!parsed.success) {
    throw new HotswapError('E_VALIDATION', 'Invalid MCP console request', {
      issues: parsed.error.issues,
    });
  }
  const fn = MCP_HANDLER_MAP[parsed.data.tool];
  return fn(parsed.data.input);
});

export const handler = resolver.getDefinitions();
