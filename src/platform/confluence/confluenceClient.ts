/**
 * Neutral Confluence Cloud REST v2 Adapter (`X3 · EVIDENCE ROOM`, `asUser` only, zero external egress).
 *
 * Uses `@forge/api` `asUser().requestConfluence(...)` — 100% Atlassian product API,
 * preserving `Runs on Atlassian ELIGIBLE` and ensuring published dossiers are authored
 * by the invoking human user (never `asApp`).
 */
import api, { route } from '@forge/api';

export interface ConfluenceResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface AsUserConfluencePort {
  requestConfluence(
    pathWithQuery: ReturnType<typeof route>,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<ConfluenceResponse>;
}

export function createAsUserConfluencePort(): AsUserConfluencePort {
  return {
    async requestConfluence(pathWithQuery, init) {
      return api.asUser().requestConfluence(pathWithQuery, init) as unknown as Promise<ConfluenceResponse>;
    },
  };
}

export function createFakeAsUserConfluencePort(
  handler: (
    pathWithQuery: ReturnType<typeof route>,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => Promise<ConfluenceResponse>,
): AsUserConfluencePort {
  return { requestConfluence: handler };
}

export interface ConfluenceSpaceInfo {
  id: string;
  key: string;
  name: string;
}

export class ConfluenceRestClient {
  constructor(private readonly port: AsUserConfluencePort) {}

  /** Probes whether Confluence is installed & accessible to the user (hides UI cleanly when absent). */
  async probeSpaces(limit = 25): Promise<{
    available: boolean;
    status: number;
    spaces: ConfluenceSpaceInfo[];
  }> {
    try {
      const res = await this.port.requestConfluence(
        route`/wiki/api/v2/spaces?limit=${limit}`,
        { method: 'GET', headers: { Accept: 'application/json' } },
      );
      if (!res.ok) {
        return { available: false, status: res.status, spaces: [] };
      }
      const data = (await res.json()) as {
        results?: Array<{ id?: string; key?: string; name?: string }>;
      };
      const spaces = (data.results ?? [])
        .filter((s) => s.id && s.key)
        .map((s) => ({
          id: String(s.id),
          key: String(s.key),
          name: String(s.name ?? s.key),
        }));
      return { available: true, status: res.status, spaces };
    } catch {
      return { available: false, status: 503, spaces: [] };
    }
  }

  /** Creates a Confluence page in Atlassian Storage Format via REST API v2 (`POST /wiki/api/v2/pages`). */
  async createPage(params: {
    spaceId: string;
    title: string;
    storageXhtml: string;
    parentId?: string;
  }): Promise<{ ok: boolean; status: number; pageId?: string; webUiUrl?: string; error?: string }> {
    const body = JSON.stringify({
      spaceId: params.spaceId,
      status: 'current',
      title: params.title,
      ...(params.parentId ? { parentId: params.parentId } : {}),
      body: {
        representation: 'storage',
        value: params.storageXhtml,
      },
    });
    const res = await this.port.requestConfluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: txt.slice(0, 300) };
    }
    const data = (await res.json()) as {
      id?: string;
      _links?: { webui?: string; base?: string };
    };
    const webUiUrl =
      data._links?.base && data._links?.webui
        ? `${data._links.base}${data._links.webui}`
        : data._links?.webui;
    return {
      ok: true,
      status: res.status,
      pageId: data.id ? String(data.id) : undefined,
      webUiUrl,
    };
  }
}
