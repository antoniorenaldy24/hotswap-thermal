/**
 * Neutral Jira / JSM REST Routes & Client (`01` §2.4, `04` §5.4/§5.9, `06` §7.4, S0-G11/G12/G13).
 *
 * CRITICAL (INV-02 / `no-asapp-in-mcp`):
 * This file NEVER imports `asAppPort.ts` and NEVER references `asApp`.
 * Callers inject either `AsUserJiraPort` (MCP/user resolvers) or `AsAppJiraPort` (background jobs/portal writes).
 */
import { route } from '@forge/api';
import { HotswapError } from '../../contracts/errors';
import type { JiraResponse } from './asUserPort';

export const DEFAULT_MAX_AS_USER_CALLS = 6; // `06` §7.4 Jira REST budget
export const MAX_429_RETRIES = 2; // `06` §7.4: up to 2 retries on 429, then E_RATE_LIMITED
export const MAX_ENTITY_PROPERTY_BYTES = 32_000; // Forge entity property limit <= 32 KB (INV-04)
export const MAX_PATCH_PART_PROPERTY_BYTES = 30_000; // `04` §5.9: each patch part <= 30,000 bytes UTF-8

export interface JiraRestRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

export interface JiraRestPort {
  requestJira(
    pathWithQuery: ReturnType<typeof route>,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<JiraResponse>;
}

export interface JiraClientOptions {
  /** Enforces per-invocation Jira REST call budget (`06` §7.4: <= 6 for asUser, unlimited/higher for async jobs). */
  maxCalls?: number;
  /** Retry sleep override for fast deterministic unit tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Maximum backoff wait in ms per 429 retry (default 5,000 ms). */
  maxRetryAfterMs?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(res: JiraResponse, attempt: number, capMs: number): number {
  const hdrs = (res as { headers?: { get?(name: string): string | null } }).headers;
  const raw = hdrs?.get?.('retry-after') ?? hdrs?.get?.('Retry-After');
  if (raw) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(capMs, Math.max(50, Math.round(secs * 1000)));
    }
    const dt = Date.parse(raw);
    if (Number.isFinite(dt)) {
      return Math.min(capMs, Math.max(50, dt - Date.now()));
    }
  }
  return Math.min(capMs, 500 * Math.pow(2, attempt));
}

/**
 * Validates that a JQL string is bounded (`S0-G12`: `POST /rest/api/3/search/jql` rejects unbounded `ORDER BY ...`).
 */
export function isBoundedJql(jql: string): boolean {
  const stripped = jql.replace(/\bORDER\s+BY\b[\s\S]*$/i, '').trim();
  return stripped.length > 0 && /[=~<>]|\b(?:IN|IS|WAS)\b/i.test(stripped);
}

export interface JiraPermissionEntry {
  havePermission: boolean;
}

export interface JsmCreateRequestInput {
  serviceDeskId: string;
  requestTypeId: string;
  summary: string;
  description?: string;
  requestParticipants?: string[];
  labels?: string[];
}

export interface JsmServiceDeskInfo {
  id: string;
  projectKey: string;
  projectName: string;
}

export interface JsmRequestTypeInfo {
  id: string;
  name: string;
}

export interface JiraTransitionInfo {
  id: string;
  name: string;
  toStatusCategoryKey?: string;
}

export class JiraRestClient {
  private callCount = 0;
  private readonly maxCalls: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetryAfterMs: number;

  constructor(
    private readonly port: JiraRestPort,
    options: JiraClientOptions = {},
  ) {
    this.maxCalls = options.maxCalls ?? Number.POSITIVE_INFINITY;
    this.sleep = options.sleep ?? defaultSleep;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 5_000;
  }

  get callsExecuted(): number {
    return this.callCount;
  }

  async request(
    pathWithQuery: ReturnType<typeof route>,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<JiraResponse> {
    if (this.callCount >= this.maxCalls) {
      throw new HotswapError(
        'E_RATE_LIMITED',
        `Jira REST call budget exceeded (max ${this.maxCalls} calls per invocation)`,
        { retryAfterMs: 1000, maxCalls: this.maxCalls },
      );
    }
    for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
      this.callCount++;
      const res = await this.port.requestJira(pathWithQuery, init);
      if (res.status !== 429) {
        return res;
      }
      const retryAfterMs = parseRetryAfterMs(res, attempt, this.maxRetryAfterMs);
      if (attempt >= MAX_429_RETRIES) {
        throw new HotswapError(
          'E_RATE_LIMITED',
          `Jira REST rate limited (429) after ${MAX_429_RETRIES} retries`,
          { retryAfterMs },
        );
      }
      await this.sleep(retryAfterMs);
    }
    throw new HotswapError('E_RATE_LIMITED', 'Jira REST rate limited (429)', { retryAfterMs: 1000 });
  }

  async getMyPermissions(
    permissions: readonly string[],
    projectKey?: string,
  ): Promise<{ ok: boolean; status: number; permissions: Record<string, JiraPermissionEntry> }> {
    const permsCsv = permissions.join(',');
    const url = projectKey
      ? route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=${permsCsv}`
      : route`/rest/api/3/mypermissions?permissions=${permsCsv}`;
    const res = await this.request(url);
    if (!res.ok) {
      return { ok: false, status: res.status, permissions: {} };
    }
    const body = (await res.json()) as {
      permissions?: Record<string, { havePermission?: boolean }>;
    };
    const mapped: Record<string, JiraPermissionEntry> = {};
    for (const [k, v] of Object.entries(body.permissions ?? {})) {
      mapped[k] = { havePermission: Boolean(v?.havePermission) };
    }
    return { ok: true, status: res.status, permissions: mapped };
  }

  async getMyself(): Promise<{ ok: boolean; status: number; accountId?: string; displayName?: string }> {
    const res = await this.request(route`/rest/api/3/myself`);
    if (!res.ok) return { ok: false, status: res.status };
    const body = (await res.json()) as { accountId?: string; displayName?: string };
    return {
      ok: true,
      status: res.status,
      accountId: typeof body.accountId === 'string' ? body.accountId : undefined,
      displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
    };
  }

  async getProject(
    projectKey: string,
  ): Promise<{ ok: boolean; status: number; key?: string; name?: string }> {
    const res = await this.request(route`/rest/api/3/project/${projectKey}`);
    if (!res.ok) return { ok: false, status: res.status };
    const body = (await res.json()) as { key?: string; name?: string };
    return {
      ok: true,
      status: res.status,
      key: typeof body.key === 'string' ? body.key : undefined,
      name: typeof body.name === 'string' ? body.name : undefined,
    };
  }

  async searchUsers(
    query: string,
    maxResults = 10,
  ): Promise<{
    ok: boolean;
    status: number;
    users: Array<{ accountId: string; displayName: string; emailAddress?: string; accountType?: string }>;
  }> {
    const res = await this.request(
      route`/rest/api/3/user/search?query=${query}&maxResults=${String(maxResults)}`,
    );
    if (!res.ok) return { ok: false, status: res.status, users: [] };
    const body = (await res.json()) as Array<{
      accountId?: string;
      displayName?: string;
      emailAddress?: string;
      accountType?: string;
    }>;
    const users = (Array.isArray(body) ? body : [])
      .filter((u) => typeof u.accountId === 'string' && u.accountId.length > 0)
      .map((u) => ({
        accountId: String(u.accountId),
        displayName: String(u.displayName ?? u.accountId),
        ...(typeof u.emailAddress === 'string' ? { emailAddress: u.emailAddress } : {}),
        ...(typeof u.accountType === 'string' ? { accountType: u.accountType } : {}),
      }));
    return { ok: true, status: res.status, users };
  }

  /**
   * Stage-B single-call project permission lookup (`04` §5.4):
   * `POST /rest/api/3/permissions/project` with `{ permissions: [...] }` -> returns permitted project keys.
   */
  async getPermittedProjects(
    permissions: readonly string[],
    projectKeys?: readonly string[],
  ): Promise<{ ok: boolean; status: number; projectKeys: Set<string> }> {
    const payload: Record<string, unknown> = { permissions: [...permissions] };
    if (projectKeys && projectKeys.length > 0) {
      payload.projects = [...projectKeys];
    }
    const res = await this.request(route`/rest/api/3/permissions/project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, projectKeys: new Set() };
    }
    const body = (await res.json()) as {
      projects?: Array<{ id?: string; key?: string }>;
    };
    const keys = new Set<string>();
    for (const p of body.projects ?? []) {
      if (typeof p.key === 'string' && p.key.length > 0) keys.add(p.key);
    }
    return { ok: true, status: res.status, projectKeys: keys };
  }

  async getServiceDesks(): Promise<{ ok: boolean; status: number; desks: JsmServiceDeskInfo[] }> {
    const res = await this.request(route`/rest/servicedeskapi/servicedesk`);
    if (!res.ok) return { ok: false, status: res.status, desks: [] };
    const body = (await res.json()) as {
      values?: Array<{ id?: string; projectKey?: string; projectName?: string }>;
    };
    return {
      ok: true,
      status: res.status,
      desks: (body.values ?? []).map((d) => ({
        id: String(d.id ?? ''),
        projectKey: String(d.projectKey ?? ''),
        projectName: String(d.projectName ?? ''),
      })),
    };
  }

  async getRequestTypes(serviceDeskId: string): Promise<{ ok: boolean; status: number; requestTypes: JsmRequestTypeInfo[] }> {
    const res = await this.request(route`/rest/servicedeskapi/servicedesk/${serviceDeskId}/requesttype`);
    if (!res.ok) return { ok: false, status: res.status, requestTypes: [] };
    const body = (await res.json()) as { values?: Array<{ id?: string; name?: string }> };
    return {
      ok: true,
      status: res.status,
      requestTypes: (body.values ?? []).map((r) => ({
        id: String(r.id ?? ''),
        name: String(r.name ?? ''),
      })),
    };
  }

  /**
   * Portal customer access verification (`04` §5.4 TB-3): `asUser GET /rest/servicedeskapi/request/{issueKey}`.
   */
  async checkPortalRequestAccess(issueKey: string): Promise<{ ok: boolean; status: number }> {
    const res = await this.request(route`/rest/servicedeskapi/request/${issueKey}`);
    return { ok: res.ok, status: res.status };
  }

  /**
   * Tiered JSM request creation (`03` §4.4.7 J1/J2, D18):
   * `raiseOnBehalfOf` is NEVER included in the payload.
   */
  async createJsmRequest(
    input: JsmCreateRequestInput,
  ): Promise<{ ok: boolean; status: number; issueKey?: string; errorBody?: string }> {
    const requestFieldValues: Record<string, unknown> = {
      summary: input.summary,
    };
    if (input.description !== undefined) {
      requestFieldValues.description = input.description;
    }
    const payload: Record<string, unknown> = {
      serviceDeskId: input.serviceDeskId,
      requestTypeId: input.requestTypeId,
      requestFieldValues,
    };
    if (input.requestParticipants && input.requestParticipants.length > 0) {
      payload.requestParticipants = [...new Set(input.requestParticipants)];
    }

    const res = await this.request(route`/rest/servicedeskapi/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errorBody = await res.text().catch(() => '');
      return { ok: false, status: res.status, errorBody: errorBody.slice(0, 500) };
    }
    const json = (await res.json()) as { issueKey?: string };
    return { ok: true, status: res.status, issueKey: json.issueKey };
  }

  async addJsmParticipants(
    issueKey: string,
    accountIds: readonly string[],
  ): Promise<{ ok: boolean; status: number; errorBody?: string }> {
    const unique = [...new Set(accountIds)].filter((a) => a.length > 0);
    if (unique.length === 0) return { ok: true, status: 200 };
    const res = await this.request(route`/rest/servicedeskapi/request/${issueKey}/participant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountIds: unique }),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, errorBody: (await res.text().catch(() => '')).slice(0, 500) };
    }
    return { ok: true, status: res.status };
  }

  async createJiraIssue(params: {
    projectKey: string;
    issueTypeName?: string;
    summary: string;
    descriptionText?: string;
    labels?: readonly string[];
  }): Promise<{ ok: boolean; status: number; issueKey?: string; errorBody?: string }> {
    const fields: Record<string, unknown> = {
      project: { key: params.projectKey },
      issuetype: { name: params.issueTypeName ?? 'Task' },
      summary: params.summary,
      labels: [...(params.labels ?? [])],
    };
    if (params.descriptionText) {
      fields.description = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: params.descriptionText }],
          },
        ],
      };
    }
    const res = await this.request(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, errorBody: (await res.text().catch(() => '')).slice(0, 500) };
    }
    const json = (await res.json()) as { key?: string };
    return { ok: true, status: res.status, issueKey: json.key };
  }

  async getIssue(
    issueKey: string,
  ): Promise<{ ok: boolean; status: number; key?: string; projectKey?: string; labels?: string[]; summary?: string }> {
    const res = await this.request(route`/rest/api/3/issue/${issueKey}?fields=project,labels,summary`);
    if (!res.ok) return { ok: false, status: res.status };
    const json = (await res.json()) as {
      key?: string;
      fields?: { project?: { key?: string }; labels?: string[]; summary?: string };
    };
    return {
      ok: true,
      status: res.status,
      key: json.key,
      projectKey: json.fields?.project?.key,
      labels: json.fields?.labels ?? [],
      summary: json.fields?.summary,
    };
  }

  async addIssueLabels(issueKey: string, labels: readonly string[]): Promise<{ ok: boolean; status: number }> {
    if (labels.length === 0) return { ok: true, status: 200 };
    const res = await this.request(route`/rest/api/3/issue/${issueKey}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        update: {
          labels: labels.map((l) => ({ add: l })),
        },
      }),
    });
    return { ok: res.ok, status: res.status };
  }

  async updateIssueSummaryAndAddLabel(
    issueKey: string,
    summary: string,
    labelToAdd: string,
  ): Promise<{ ok: boolean; status: number }> {
    const res = await this.request(route`/rest/api/3/issue/${issueKey}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: { summary },
        update: { labels: [{ add: labelToAdd }] },
      }),
    });
    return { ok: res.ok, status: res.status };
  }

  async deleteIssue(issueKey: string): Promise<{ ok: boolean; status: number }> {
    const res = await this.request(route`/rest/api/3/issue/${issueKey}`, { method: 'DELETE' });
    return { ok: res.ok, status: res.status };
  }

  async addComment(issueKey: string, text: string): Promise<{ ok: boolean; status: number }> {
    const res = await this.request(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        },
      }),
    });
    return { ok: res.ok, status: res.status };
  }

  async getTransitions(issueKey: string): Promise<{ ok: boolean; status: number; transitions: JiraTransitionInfo[] }> {
    const res = await this.request(route`/rest/api/3/issue/${issueKey}/transitions`);
    if (!res.ok) return { ok: false, status: res.status, transitions: [] };
    const json = (await res.json()) as {
      transitions?: Array<{ id?: string; name?: string; to?: { statusCategory?: { key?: string } } }>;
    };
    return {
      ok: true,
      status: res.status,
      transitions: (json.transitions ?? []).map((t) => ({
        id: String(t.id ?? ''),
        name: String(t.name ?? ''),
        toStatusCategoryKey: t.to?.statusCategory?.key,
      })),
    };
  }

  async transitionIssue(
    issueKey: string,
    transitionId: string,
  ): Promise<{ ok: boolean; status: number; errorBody?: string }> {
    const res = await this.request(route`/rest/api/3/issue/${issueKey}/transitions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transition: { id: transitionId } }),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, errorBody: (await res.text().catch(() => '')).slice(0, 1000) };
    }
    return { ok: true, status: res.status };
  }

  /**
   * Bounded enhanced JQL search (`POST /rest/api/3/search/jql`, `S0-G12`).
   */
  async searchIssuesJql(
    jql: string,
    maxResults = 100,
    nextPageToken?: string,
  ): Promise<{
    ok: boolean;
    status: number;
    issues: Array<{ key: string; labels: string[]; statusCategoryKey?: string }>;
    nextPageToken?: string;
  }> {
    if (!isBoundedJql(jql)) {
      throw new HotswapError(
        'E_VALIDATION',
        'Enhanced JQL search requires a bounded predicate clause (S0-G12)',
        { jql },
      );
    }
    const payload: Record<string, unknown> = {
      jql,
      maxResults: Math.min(100, Math.max(1, maxResults)),
      fields: ['labels', 'status'],
    };
    if (nextPageToken) payload.nextPageToken = nextPageToken;

    const res = await this.request(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return { ok: false, status: res.status, issues: [] };
    const json = (await res.json()) as {
      issues?: Array<{
        key?: string;
        fields?: { labels?: string[]; status?: { statusCategory?: { key?: string } } };
      }>;
      nextPageToken?: string;
    };
    return {
      ok: true,
      status: res.status,
      issues: (json.issues ?? [])
        .filter((i) => typeof i.key === 'string')
        .map((i) => ({
          key: i.key!,
          labels: i.fields?.labels ?? [],
          statusCategoryKey: i.fields?.status?.statusCategory?.key,
        })),
      nextPageToken: json.nextPageToken,
    };
  }

  /**
   * Writes an issue entity property enforcing the <= 32 KB platform cap (INV-04, `04` §5.9).
   */
  async putIssueProperty(
    issueKey: string,
    propertyKey: string,
    value: unknown,
    maxBytes = MAX_ENTITY_PROPERTY_BYTES,
  ): Promise<{ ok: boolean; status: number; byteLength: number }> {
    const body = JSON.stringify(value);
    const byteLength = Buffer.byteLength(body, 'utf8');
    if (byteLength > maxBytes) {
      throw new HotswapError(
        'E_INPUT_TOO_LARGE',
        `Issue property ${propertyKey} exceeds ${maxBytes} bytes (${byteLength} bytes)`,
        { propertyKey, byteLength, maxBytes },
      );
    }
    const res = await this.request(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    return { ok: res.ok, status: res.status, byteLength };
  }

  async getIssueProperty<T = unknown>(
    issueKey: string,
    propertyKey: string,
  ): Promise<{ ok: boolean; status: number; value?: T }> {
    const res = await this.request(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`);
    if (!res.ok) return { ok: false, status: res.status };
    const json = (await res.json()) as { value?: T };
    return { ok: true, status: res.status, value: json.value };
  }

  async deleteIssueProperty(issueKey: string, propertyKey: string): Promise<{ ok: boolean; status: number }> {
    const res = await this.request(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`, {
      method: 'DELETE',
    });
    return { ok: res.ok, status: res.status };
  }

  /**
   * Multipart attachment upload for Lemon x2 escalation packs (`S0-G11`).
   */
  async uploadAttachment(
    issueKey: string,
    filename: string,
    contentUtf8: string,
    contentType = 'application/json',
  ): Promise<{ ok: boolean; status: number }> {
    const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '_');
    const boundary = '----HotswapThermalBoundary987654321';
    const body =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n` +
      `${contentUtf8}\r\n` +
      `--${boundary}--\r\n`;

    const res = await this.request(route`/rest/api/3/issue/${issueKey}/attachments`, {
      method: 'POST',
      headers: {
        'X-Atlassian-Token': 'no-check',
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });
    return { ok: res.ok, status: res.status };
  }

  /** Optional Jira Assets discovery probe (`01` §2.5, S0-G12). Never fails core functionality. */
  async probeAssetsWorkspaces(): Promise<{ available: boolean; workspaceIds: string[]; status: number }> {
    const res = await this.request(route`/rest/servicedeskapi/assets/workspace`);
    if (!res.ok) return { available: false, workspaceIds: [], status: res.status };
    const json = (await res.json()) as { values?: Array<{ workspaceId?: string }> };
    const ids = (json.values ?? [])
      .map((w) => w.workspaceId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    return { available: ids.length > 0, workspaceIds: ids, status: res.status };
  }
}
