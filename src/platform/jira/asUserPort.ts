import api, { route } from '@forge/api';

const AS_USER_BRAND: unique symbol = Symbol('AsUserJiraPort');

export interface JiraResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

/**
 * Branded `asUser()` Jira port (`04` §5.5 item 6, INV-02).
 * Only this port is accepted by `src/mcp/compose.ts`; `asApp` cannot satisfy this type.
 */
export interface AsUserJiraPort {
  readonly [AS_USER_BRAND]: true;
  requestJira(
    pathWithQuery: ReturnType<typeof route>,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<JiraResponse>;
}

export function createAsUserJiraPort(): AsUserJiraPort {
  return {
    [AS_USER_BRAND]: true,
    async requestJira(pathWithQuery, init) {
      const res = await api.asUser().requestJira(pathWithQuery, init);
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        json: () => res.json(),
        text: () => res.text(),
      };
    },
  };
}

/** Helper for test harnesses to brand a fake Jira handler as `AsUserJiraPort`. */
export function createFakeAsUserJiraPort(
  handler: AsUserJiraPort['requestJira'],
): AsUserJiraPort {
  return {
    [AS_USER_BRAND]: true,
    requestJira: handler,
  };
}

export { route };
