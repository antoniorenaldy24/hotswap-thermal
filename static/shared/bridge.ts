/**
 * Typed `@forge/bridge` Client, `view.createHistory()` Deep-Links & CSP Monitor (`UI-D8`).
 *
 * `@forge/bridge` eagerly calls `getCallBridge()` at module evaluation time and throws outside
 * a Forge iframe; lazy-loading it on demand keeps all UI components cleanly testable in Vitest
 * and mockable via `window.__HOTSWAP_MOCK_BRIDGE__`.
 */

type ForgeBridgeModule = typeof import('@forge/bridge');
let bridgePromise: Promise<ForgeBridgeModule> | null = null;
function loadForgeBridge(): Promise<ForgeBridgeModule> {
  if (!bridgePromise) {
    bridgePromise = import('@forge/bridge');
  }
  return bridgePromise;
}

export interface BridgeHistoryLike {
  location: { pathname: string; search: string; hash: string };
  push: (to: string) => void;
  replace: (to: string) => void;
  listen: (listener: (update: { location: { hash: string; search: string; pathname: string } }) => void) => () => void;
}

export interface MockBridgePort {
  invoke: <T>(name: string, payload?: Record<string, unknown>) => Promise<T>;
  getContext?: () => Promise<{
    moduleKey: string;
    siteUrl?: string;
    theme?: { colorMode?: string };
    extension?: Record<string, unknown>;
  }>;
  createHistory?: () => Promise<BridgeHistoryLike>;
  enableTheme?: () => Promise<void>;
  openRouterUrl?: (url: string) => Promise<void>;
}

let cachedSiteUrl: string | null = null;

/** Returns the host Jira siteUrl (e.g. `https://site.atlassian.net`) captured from `view.getContext()`. */
export function getCachedSiteUrl(): string | null {
  return cachedSiteUrl;
}

/** Opens a host-relative Jira path via `@forge/bridge` `router.open` (safe inside Forge CDN iframe). */
export async function openHostPath(relPath: string): Promise<boolean> {
  const fullUrl = cachedSiteUrl ? `${cachedSiteUrl.replace(/\/$/, '')}${relPath}` : relPath;
  if (typeof window !== 'undefined' && window.__HOTSWAP_MOCK_BRIDGE__) {
    if (window.__HOTSWAP_MOCK_BRIDGE__.openRouterUrl) {
      await window.__HOTSWAP_MOCK_BRIDGE__.openRouterUrl(fullUrl);
      return true;
    }
    return false;
  }
  try {
    const { router } = await loadForgeBridge();
    await router.open(fullUrl);
    return true;
  } catch {
    return false;
  }
}

/** Navigates to another Forge module in the same app (e.g., `rack-wall-page` or `hotswap-admin`) via `@forge/bridge` `router.navigate`. */
export async function navigateToForgeModule(moduleKey: string): Promise<boolean> {
  if (typeof window !== 'undefined' && window.__HOTSWAP_MOCK_BRIDGE__) {
    if (window.__HOTSWAP_MOCK_BRIDGE__.openRouterUrl) {
      await window.__HOTSWAP_MOCK_BRIDGE__.openRouterUrl(`module:${moduleKey}`);
      return true;
    }
    return false;
  }
  try {
    const { router } = await loadForgeBridge();
    await router.navigate({ target: 'module', moduleKey } as Parameters<typeof router.navigate>[0]);
    return true;
  } catch {
    return false;
  }
}

declare global {
  interface Window {
    __HOTSWAP_MOCK_BRIDGE__?: MockBridgePort;
  }
}

export interface CspViolationRecord {
  directive: string;
  blockedUri: string;
  at: number;
}

export interface ForgeEnvironment {
  moduleKey: string;
  themeMode: 'dark' | 'light';
  extension: Record<string, unknown>;
  history: BridgeHistoryLike | null;
}

export async function invokeResolver<T>(name: string, payload?: Record<string, unknown>): Promise<T> {
  if (typeof window !== 'undefined' && window.__HOTSWAP_MOCK_BRIDGE__) {
    return window.__HOTSWAP_MOCK_BRIDGE__.invoke<T>(name, payload);
  }
  const { invoke } = await loadForgeBridge();
  const res = await invoke<T>(name, payload);
  return res as T;
}

/**
 * Initializes Forge runtime context, host theme (for non-dark surfaces), shareable `view.createHistory()`,
 * and signals `view.emitReadyEvent()`.
 */
export async function initForgeEnvironment(options: { forceDark?: boolean } = {}): Promise<ForgeEnvironment> {
  const mock = typeof window !== 'undefined' ? window.__HOTSWAP_MOCK_BRIDGE__ : undefined;

  let moduleKey = 'rack-wall-page';
  let colorMode: 'dark' | 'light' = 'dark';
  let extension: Record<string, unknown> = {};
  let history: BridgeHistoryLike | null = null;

  try {
    const ctx = mock?.getContext
      ? await mock.getContext()
      : await (await loadForgeBridge()).view.getContext();
    if (ctx?.moduleKey) moduleKey = ctx.moduleKey;
    const rawSiteUrl = (ctx as { siteUrl?: unknown } | undefined)?.siteUrl;
    if (typeof rawSiteUrl === 'string' && rawSiteUrl.length > 0) {
      cachedSiteUrl = rawSiteUrl.replace(/\/$/, '');
    }
    if (ctx?.extension && typeof ctx.extension === 'object') {
      extension = ctx.extension as Record<string, unknown>;
    }
    const hostColorMode = ctx?.theme?.colorMode;
    if (!options.forceDark && hostColorMode === 'light') {
      colorMode = 'light';
    }
  } catch {
    // Fallback gracefully in local dev or test runners outside Forge iframe
  }

  // Enable host theme tokens for Issue Panel, Admin Page, and Portal (`05` §6.1)
  if (!options.forceDark) {
    try {
      if (mock?.enableTheme) {
        await mock.enableTheme();
      } else {
        await (await loadForgeBridge()).view.theme.enable();
      }
    } catch {
      // Strict CSP fallback: our external tokens.css [data-hs-theme] tokens remain complete
    }
  }

  if (typeof document !== 'undefined') {
    document.documentElement.dataset.hsTheme = options.forceDark ? 'dark' : colorMode;
  }

  // Shareable global-page deep links via `view.createHistory()` (`UI-D8`)
  if (moduleKey === 'rack-wall-page') {
    try {
      if (mock?.createHistory) {
        history = await mock.createHistory();
      } else {
        const h = await (await loadForgeBridge()).view.createHistory();
        history = {
          location: {
            pathname: h.location.pathname ?? '',
            search: h.location.search ?? '',
            hash: h.location.hash ?? '',
          },
          push: (to) => h.push(to),
          replace: (to) => h.replace(to),
          listen: (cb) =>
            h.listen((loc) => {
              const raw = loc as unknown as {
                location?: { pathname?: string; search?: string; hash?: string };
                pathname?: string;
                search?: string;
                hash?: string;
              };
              const target = raw.location ?? raw;
              cb({
                location: {
                  pathname: target.pathname ?? '',
                  search: target.search ?? '',
                  hash: target.hash ?? '',
                },
              });
            }),
        };
      }
    } catch {
      history = null;
    }
  }

  if (!mock) {
    try {
      await (await loadForgeBridge()).view.emitReadyEvent();
    } catch {
      // ignore outside Forge iframe
    }
  }

  return { moduleKey, themeMode: options.forceDark ? 'dark' : colorMode, extension, history };
}

export function setWindowTitleSafe(title: string): void {
  if (typeof document !== 'undefined') {
    document.title = title;
  }
  if (typeof window !== 'undefined' && !window.__HOTSWAP_MOCK_BRIDGE__) {
    void loadForgeBridge()
      .then((b) => b.view.changeWindowTitle(title))
      .catch(() => undefined);
  }
}

/**
 * Subscribe to browser `securitypolicyviolation` events so dev builds surface any CSP violation
 * immediately as a red diagnostic chip (`UI-D8`).
 */
export function attachCspViolationMonitor(onViolation: (v: CspViolationRecord) => void): () => void {
  if (typeof document === 'undefined') return () => undefined;
  const listener = (ev: Event) => {
    const spv = ev as SecurityPolicyViolationEvent;
    onViolation({
      directive: spv.violatedDirective || spv.effectiveDirective || 'csp',
      blockedUri: spv.blockedURI || 'inline',
      at: Date.now(),
    });
  };
  document.addEventListener('securitypolicyviolation', listener);
  return () => document.removeEventListener('securitypolicyviolation', listener);
}

/** Generates a URL-safe idempotency key (`<= 64` chars) using WebCrypto. */
export function createClientRequestId(prefix = 'ui'): string {
  const bytes = new Uint8Array(10);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    const t = Date.now();
    for (let i = 0; i < bytes.length; i++) bytes[i] = (t >> (i * 3)) & 0xff;
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}-${hex}`.slice(0, 64);
}

/** Parse `#slot=H1.C2.R12.N03.G04` from history hash or `location.hash`. */
export function parseSlotFromHash(hash: string): string | null {
  const clean = hash.replace(/^#/, '');
  const params = new URLSearchParams(clean);
  const slot = params.get('slot');
  return slot && slot.trim().length > 0 ? slot.trim() : null;
}

/** Format canonical `#slot=...` hash string. */
export function formatSlotHash(slotPath: string | null): string {
  return slotPath ? `#slot=${encodeURIComponent(slotPath)}` : '#';
}
