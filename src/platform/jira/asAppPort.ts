import api, { route } from '@forge/api';
import type { JiraResponse } from './asUserPort';

const AS_APP_BRAND: unique symbol = Symbol('AsAppJiraPort');

/**
 * Background / system Jira port using `api.asApp()`.
 * FORBIDDEN from being imported anywhere reachable from `src/mcp/**` or `src/app/**` (`00` §8.2, INV-02).
 */
export interface AsAppJiraPort {
  readonly [AS_APP_BRAND]: true;
  requestJira(
    pathWithQuery: ReturnType<typeof route>,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<JiraResponse>;
}

export function createAsAppJiraPort(): AsAppJiraPort {
  return {
    [AS_APP_BRAND]: true,
    async requestJira(pathWithQuery, init) {
      const res = await api.asApp().requestJira(pathWithQuery, init);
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

/** Helper for test harnesses to brand a fake Jira handler as `AsAppJiraPort`. */
export function createFakeAsAppJiraPort(
  handler: AsAppJiraPort['requestJira'],
): AsAppJiraPort {
  return {
    [AS_APP_BRAND]: true,
    requestJira: handler,
  };
}

export { route };
