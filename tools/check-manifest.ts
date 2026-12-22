import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { CAPTAIN_AGENT_ACTIONS, MCP_TOOL_NAMES } from '../src/contracts/mcp';

const EXPECTED_SCOPES = [
  'read:jira-work',
  'write:jira-work',
  'read:jira-user',
  'read:servicedesk-request',
  'write:servicedesk-request',
  'storage:app',
  'read:page:confluence',
  'write:page:confluence',
  'read:space:confluence',
] as const;

export interface ManifestAuditResult {
  ok: boolean;
  errors: string[];
  summary: {
    scopes: string[];
    mcpActions: string[];
    agentActions: string[];
    functionCount: number;
    webtriggerCount: number;
  };
}

function getStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function auditManifest(repoRoot: string): ManifestAuditResult {
  const errors: string[] = [];
  const manifestPath = path.join(repoRoot, 'manifest.yml');
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      errors: ['manifest.yml not found'],
      summary: { scopes: [], mcpActions: [], agentActions: [], functionCount: 0, webtriggerCount: 0 },
    };
  }

  const doc = parseYaml(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const modules = (doc.modules ?? {}) as Record<string, unknown>;
  const permissions = (doc.permissions ?? {}) as Record<string, unknown>;

  // 1. Zero external egress (INV-01)
  if (permissions.external !== undefined) {
    errors.push('INV-01 violation: permissions.external MUST NOT be present in manifest.yml');
  }
  if (permissions.content !== undefined) {
    errors.push('INV-01 violation: remote permissions.content MUST NOT be present in manifest.yml');
  }

  // 2. Exact 9 least-privilege product scopes (6 Jira/JSM/storage + 3 Confluence Evidence Room; 0 external egress)
  const scopes = getStringArray(permissions.scopes);
  const missingScopes = EXPECTED_SCOPES.filter((s) => !scopes.includes(s));
  const extraScopes = scopes.filter((s) => !(EXPECTED_SCOPES as readonly string[]).includes(s));
  if (missingScopes.length > 0 || extraScopes.length > 0 || scopes.length !== EXPECTED_SCOPES.length) {
    errors.push(
      `T-SEC-01 violation: permissions.scopes must equal exact ${EXPECTED_SCOPES.length} product scopes [${EXPECTED_SCOPES.join(', ')}]; missing=[${missingScopes.join(', ')}] extra=[${extraScopes.join(', ')}]`,
    );
  }

  // 3. SDK-only packages MUST NOT appear as manifest modules
  for (const forbiddenMod of ['forge:realtime', 'realtime', 'forge:kvs', 'kvs']) {
    if (modules[forbiddenMod] !== undefined) {
      errors.push(`Manifest error: '${forbiddenMod}' is SDK-only and MUST NOT appear under modules`);
    }
  }

  // 4. Webtriggers MUST ALL use response.type: static (INV-01)
  const webtriggers = Array.isArray(modules.webtrigger)
    ? (modules.webtrigger as Array<Record<string, unknown>>)
    : [];
  if (webtriggers.length !== 2) {
    errors.push(`Expected 2 webtrigger modules, found ${webtriggers.length}`);
  }
  for (const wt of webtriggers) {
    const resp = (wt.response ?? {}) as Record<string, unknown>;
    if (resp.type !== 'static') {
      errors.push(`INV-01 violation: webtrigger '${String(wt.key)}' must declare response.type: static`);
    }
  }

  // 5. Actions & rovo:mcp (9 tools) & rovo:agent (<= 5 actions, T-SEC-22)
  const actions = Array.isArray(modules.action)
    ? (modules.action as Array<Record<string, unknown>>)
    : [];
  const actionKeys = new Set(actions.map((a) => String(a.key)));
  for (const tool of MCP_TOOL_NAMES) {
    if (!actionKeys.has(tool)) {
      errors.push(`Missing required action '${tool}' in modules.action`);
    }
  }

  const mcpMods = Array.isArray(modules['rovo:mcp'])
    ? (modules['rovo:mcp'] as Array<Record<string, unknown>>)
    : [];
  let mcpActions: string[] = [];
  if (mcpMods.length !== 1) {
    errors.push(`Expected 1 rovo:mcp module, found ${mcpMods.length}`);
  } else {
    const m = mcpMods[0]!;
    if (Array.isArray(m.actions)) {
      mcpActions = getStringArray(m.actions);
    } else if (Array.isArray(m.tools)) {
      mcpActions = (m.tools as Array<unknown>).map((t) =>
        typeof t === 'string' ? t : String((t as Record<string, unknown>).action ?? (t as Record<string, unknown>).key),
      );
    }
    if (mcpActions.length !== MCP_TOOL_NAMES.length) {
      errors.push(`Expected ${MCP_TOOL_NAMES.length} actions on rovo:mcp, found ${mcpActions.length}`);
    }
  }

  const agentMods = Array.isArray(modules['rovo:agent'])
    ? (modules['rovo:agent'] as Array<Record<string, unknown>>)
    : [];
  let agentActions: string[] = [];
  if (agentMods.length !== 1) {
    errors.push(`Expected 1 rovo:agent module, found ${agentMods.length}`);
  } else {
    agentActions = getStringArray(agentMods[0]!.actions);
    if (agentActions.length > 5) {
      errors.push(`T-SEC-22 violation: rovo:agent attaches ${agentActions.length} actions (max 5)`);
    }
    for (const a of CAPTAIN_AGENT_ACTIONS) {
      if (!agentActions.includes(a)) {
        errors.push(`T-SEC-22: expected Cage Captain action '${a}' missing`);
      }
    }
  }

  // 6. Prompt alignment (T-SEC-22): every MCP tool mentioned in prompts/cage-captain.md is attached or explicitly marked unavailable
  const promptPath = path.join(repoRoot, 'prompts', 'cage-captain.md');
  if (!fs.existsSync(promptPath)) {
    errors.push('prompts/cage-captain.md not found');
  } else {
    const promptText = fs.readFileSync(promptPath, 'utf8');
    const unavailableSection = promptText.match(/NOT attached[\s\S]*?(?=\n##|$)/i)?.[0] ?? '';
    for (const tool of MCP_TOOL_NAMES) {
      const mentioned = new RegExp(`\\b${tool}\\b`).test(promptText);
      if (mentioned && !agentActions.includes(tool) && !new RegExp(`\\b${tool}\\b`).test(unavailableSection)) {
        errors.push(
          `T-SEC-22: prompts/cage-captain.md mentions unattached tool '${tool}' outside the explicit 'NOT attached' list`,
        );
      }
    }
  }

  // 7. Functions exist on disk (12 core/trigger/postfn/weekly + MCP_TOOL_NAMES.length handlers = 29)
  const functions = Array.isArray(modules.function)
    ? (modules.function as Array<Record<string, unknown>>)
    : [];
  const expectedFunctions = 12 + MCP_TOOL_NAMES.length;
  if (functions.length !== expectedFunctions) {
    errors.push(`Expected ${expectedFunctions} functions in manifest.yml, found ${functions.length}`);
  }
  for (const fn of functions) {
    const fnKey = String(fn.key ?? '');
    if (fnKey.length > 23) {
      errors.push(`Forge limit violation: function key '${fnKey}' exceeds 23 characters (${fnKey.length})`);
    }
    const handler = String(fn.handler ?? '');
    const modulePart = handler.split('.')[0] ?? '';
    const tsPath = path.join(repoRoot, 'src', `${modulePart}.ts`);
    if (!fs.existsSync(tsPath)) {
      errors.push(`Function '${fnKey}' handler '${handler}' missing source file ${path.relative(repoRoot, tsPath)}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      scopes,
      mcpActions,
      agentActions,
      functionCount: functions.length,
      webtriggerCount: webtriggers.length,
    },
  };
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith('check-manifest')) {
  const res = auditManifest(process.cwd());
  if (!res.ok) {
    for (const e of res.errors) console.error(`[check-manifest] FAIL: ${e}`);
    process.exit(1);
  }
  console.log(
    `[check-manifest] PASS: ${res.summary.scopes.length} scopes, ${res.summary.mcpActions.length} MCP actions, ${res.summary.agentActions.length} agent actions, ${res.summary.functionCount} functions, ${res.summary.webtriggerCount} static webtriggers.`,
  );
}
