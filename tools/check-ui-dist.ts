import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * UI Dist & "Drawing Set v2: Carbon Sheet" Art-Direction / CSP Gate
 * (`05_UI_UX_REALTIME_DEMO.md` v2.2 §6.0 UI-D1, UI-D3, UI-D4, UI-D6, UI-D8).
 *
 * Enforces strictly across `static/**`:
 * 1. Forge Custom UI strict CSP (`manifest.yml` has zero `unsafe-inline` / `unsafe-eval`):
 *    - Zero `<style>` tags and zero `style="..."` inline attributes in HTML
 *    - Zero inline `<script>` bodies; all `<script src>` / `<link href>` must use relative `./` paths
 *    - Zero `eval(`, `new Function(`, or `blob:` URLs in dist JS/HTML
 *    - Zero `https?://` external URLs (outside license comments & W3C XML/SVG namespaces)
 * 2. "Carbon Sheet" Art Direction & Motion Grammar (`UI-D1`, `UI-D3`, `UI-D4`, `UI-D6`):
 *    - Zero `backdrop-filter`, `box-shadow`, `linear-gradient`, `radial-gradient`, `conic-gradient`, `text-shadow`
 *    - Zero `text-transform: uppercase` (`UI-D3` sentence case everywhere)
 *    - Zero `infinite` CSS animations (`UI-D6` 0 idle motion)
 *    - Zero `data:font/` or `data:application/` embedded font URIs in CSS
 *    - Strict `--hs-optimal` selector allowlist (`UI-D4`: cyan appears ONLY on certified elements)
 * 3. Gzip Bundle Budgets (`UI-D8`):
 *    - `rack-wall/dist` initial global JS <= 180 KiB gzipped
 *    - `rack-wall/dist` `issue-panel` / `issuePanel` chunk <= 60 KiB gzipped
 *    - any `*worker*.js` <= 40 KiB gzipped
 *    - `portal-cutsheet/dist` total JS <= 70 KiB gzipped
 */

export const UI_GZIP_BUDGETS = {
  globalInitialBytes: 180 * 1024,
  issuePanelChunkBytes: 60 * 1024,
  portalTotalBytes: 70 * 1024,
  workerFileBytes: 40 * 1024,
} as const;

const BANNED_CSS_RULES: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'backdrop-filter', re: /(?:-webkit-)?backdrop-filter\s*:/i },
  { label: 'box-shadow', re: /\bbox-shadow\s*:/i },
  { label: 'linear-gradient', re: /\blinear-gradient\s*\(/i },
  { label: 'radial-gradient', re: /\bradial-gradient\s*\(/i },
  { label: 'conic-gradient', re: /\bconic-gradient\s*\(/i },
  { label: 'text-shadow', re: /\btext-shadow\s*:/i },
  { label: 'text-transform: uppercase', re: /\btext-transform\s*:\s*uppercase\b/i },
  { label: 'infinite animation', re: /\banimation(?:-iteration-count)?\s*:[^;{}]*\binfinite\b/i },
  { label: 'vh viewport unit (forbidden in auto-sized iframes)', re: /\b\d+(?:\.\d+)?[dsl]?vh\b/i },
  { label: 'data:font/application URI', re: /url\s*\(\s*['"]?data:(?:font|application)\//i },
];

/** Selectors permitted to reference `var(--hs-optimal)` (`UI-D4` certified-only allowlist). */
const OPTIMAL_CYAN_SELECTOR_ALLOWLIST = [
  /^\.hs-cert-/,
  /^\.hs-btn-cert\b/,
  /^\.hs-chip-opt\b/,
  /^\.hs-arrow-opt/,
  /^\.hs-seal-/,
  /^\.hs-hist-fill\b/,
  /\[data-hs-theme=['"]?light['"]?\]\s+\.hs-(?:chip-opt|cert-|btn-cert)/,
];

const ALLOWED_NON_NETWORK_URL_PREFIXES = [
  'http://www.w3.org/',
  'https://www.w3.org/',
  'http://json-schema.org/',
  'https://json-schema.org/',
  'https://developer.atlassian.com/',
  'https://go.atlassian.com/',
  'https://support.atlassian.com/',
  'https://iframe-resizer.com/',
  'https://reactjs.org/',
  'https://react.dev/',
  'https://preactjs.com/',
];

function stripBlockComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

function findDisallowedUrls(text: string, allowDocsInSdkJs = false): string[] {
  const cleaned = stripBlockComments(text);
  const hits: string[] = [];
  const re = /https?:\/\/[a-z0-9][^\s'"`<>()\\,;]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const url = m[0];
    if (
      url.startsWith('http://www.w3.org/') ||
      url.startsWith('https://www.w3.org/') ||
      (allowDocsInSdkJs && ALLOWED_NON_NETWORK_URL_PREFIXES.some((p) => url.startsWith(p)))
    ) {
      continue;
    }
    hits.push(url);
  }
  return hits;
}

function walkFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
}

/** Verifies every CSS rule referencing `var(--hs-optimal)` or raw certified cyan hex belongs strictly to the allowlist (`UI-D4`). */
function lintOptimalCyanAllowlist(cleanedCss: string, relFile: string): string[] {
  const violations: string[] = [];
  const blockRe = /([^{}@]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(cleanedCss)) !== null) {
    const selectorRaw = (m[1] ?? '').trim();
    const body = m[2] ?? '';
    const usesVar = /var\(\s*--hs-optimal\s*\)/.test(body);
    const usesRawHex = /#(?:56d4f5|0a6a92)\b/i.test(body);
    if (!usesVar && !usesRawHex) continue;
    const selectors = selectorRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sel of selectors) {
      if (usesRawHex && !usesVar && (/^:root\b/.test(sel) || /^\[data-hs-theme/.test(sel))) continue;
      const ok = OPTIMAL_CYAN_SELECTOR_ALLOWLIST.some((re) => re.test(sel));
      if (!ok) {
        violations.push(
          `${relFile}: selector "${sel}" uses ${usesVar ? 'var(--hs-optimal)' : 'certified cyan hex'} outside the UI-D4 certified-only allowlist`,
        );
      }
    }
  }
  return violations;
}

export function lintHtmlContent(html: string, relFile: string): string[] {
  const violations: string[] = [];
  if (/<style\b/i.test(html)) {
    violations.push(`${relFile}: inline <style> block is forbidden under strict Forge CSP (UI-D8)`);
  }
  if (/\sstyle\s*=\s*['"]/i.test(html)) {
    violations.push(`${relFile}: inline style="..." attribute is forbidden under strict Forge CSP (UI-D8)`);
  }
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const body = (m[2] ?? '').trim();
    if (body.length > 0) {
      violations.push(`${relFile}: inline <script> body is forbidden under strict Forge CSP (UI-D8)`);
    }
    const srcMatch = /\bsrc\s*=\s*['"]([^'"]+)['"]/i.exec(attrs);
    if (!srcMatch) {
      violations.push(`${relFile}: <script> tag missing src attribute`);
    } else if (!srcMatch[1]!.startsWith('./')) {
      violations.push(`${relFile}: <script src="${srcMatch[1]}"> must use relative "./" path for Forge resources`);
    }
  }
  const linkRe = /<link\b([^>]*)>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const hrefMatch = /\bhref\s*=\s*['"]([^'"]+)['"]/i.exec(attrs);
    if (hrefMatch && !hrefMatch[1]!.startsWith('./')) {
      violations.push(`${relFile}: <link href="${hrefMatch[1]}"> must use relative "./" path for Forge resources`);
    }
  }
  if (/\bblob:/i.test(html)) {
    violations.push(`${relFile}: blob: URI is forbidden under strict Forge CSP (UI-D8)`);
  }
  for (const url of findDisallowedUrls(html, false)) {
    violations.push(`${relFile}: disallowed external URL "${url}"`);
  }
  return violations;
}

export function lintCssContent(css: string, relFile: string): string[] {
  const violations: string[] = [];
  const cleaned = stripBlockComments(css);
  for (const rule of BANNED_CSS_RULES) {
    if (rule.re.test(cleaned)) {
      violations.push(`${relFile}: forbidden CSS "${rule.label}" (UI-D1/D3/D6 Carbon Sheet / UI-D8 CSP)`);
    }
  }
  violations.push(...lintOptimalCyanAllowlist(cleaned, relFile));
  for (const url of findDisallowedUrls(css, false)) {
    violations.push(`${relFile}: disallowed external URL "${url}"`);
  }
  return violations;
}

export function lintDistJsContent(js: string, relFile: string): string[] {
  const violations: string[] = [];
  const cleaned = stripBlockComments(js);
  if (/\beval\s*\(/.test(cleaned)) {
    violations.push(`${relFile}: eval() is forbidden under strict Forge CSP (UI-D8)`);
  }
  if (/\bnew\s+Function\s*\(/.test(cleaned)) {
    violations.push(`${relFile}: new Function() is forbidden under strict Forge CSP (UI-D8)`);
  }
  if (/['"`]blob:/i.test(cleaned)) {
    violations.push(`${relFile}: blob: URI is forbidden under strict Forge CSP (UI-D8)`);
  }
  // Zod v4 strict-CSP invariant: any chunk bundling Zod's Function("") eval probe MUST execute
  // `z.config({ jitless: true })` inside that same chunk before any dependent schema chunk runs.
  if (cleaned.includes('Function(``)') || cleaned.includes('Function("")') || cleaned.includes("Function('')")) {
    const setsJitless = /jitless\s*:\s*(?:!0|true)/.test(cleaned);
    if (!setsJitless) {
      violations.push(
        `${relFile}: bundles Zod Function("") probe without co-located jitless:true init (causes live script-src: eval CSP violation!)`,
      );
    }
  }
  for (const url of findDisallowedUrls(js, true)) {
    violations.push(`${relFile}: disallowed external URL "${url}"`);
  }
  return violations;
}

export interface UiDistAuditResult {
  ok: boolean;
  filesChecked: number;
  violations: string[];
  budgets: {
    rackWallGlobalGzipBytes: number;
    rackWallIssuePanelGzipBytes: number;
    portalTotalGzipBytes: number;
    maxWorkerGzipBytes: number;
  };
}

export function auditUiDist(repoRoot: string): UiDistAuditResult {
  const violations: string[] = [];
  let filesChecked = 0;

  const rackWallDist = path.join(repoRoot, 'static', 'rack-wall', 'dist');
  const portalDist = path.join(repoRoot, 'static', 'portal-cutsheet', 'dist');

  for (const reqFile of [
    path.join(rackWallDist, 'index.html'),
    path.join(rackWallDist, 'icon.svg'),
    path.join(portalDist, 'index.html'),
  ]) {
    if (!fs.existsSync(reqFile)) {
      violations.push(`Missing required UI build artifact: ${path.relative(repoRoot, reqFile).replace(/\\/g, '/')}`);
    }
  }

  // 1. Scan all static CSS files (source + dist) for Carbon Sheet Art Direction & CSP compliance
  const allStaticFiles: string[] = [];
  walkFiles(path.join(repoRoot, 'static'), allStaticFiles);
  for (const f of allStaticFiles) {
    if (path.extname(f).toLowerCase() === '.css') {
      filesChecked++;
      const rel = path.relative(repoRoot, f).replace(/\\/g, '/');
      violations.push(...lintCssContent(fs.readFileSync(f, 'utf8'), rel));
    }
  }

  // 2. Scan dist HTML, JS, and measure gzip budgets (`UI-D8`)
  let rackWallGlobalGzipBytes = 0;
  let rackWallIssuePanelGzipBytes = 0;
  let portalTotalGzipBytes = 0;
  let maxWorkerGzipBytes = 0;

  const scanBundleDir = (dir: string, kind: 'rack-wall' | 'portal') => {
    const distFiles: string[] = [];
    walkFiles(dir, distFiles);
    for (const f of distFiles) {
      const ext = path.extname(f).toLowerCase();
      const rel = path.relative(repoRoot, f).replace(/\\/g, '/');
      const base = path.basename(f).toLowerCase();

      if (ext === '.html') {
        filesChecked++;
        violations.push(...lintHtmlContent(fs.readFileSync(f, 'utf8'), rel));
      } else if (ext === '.js' || ext === '.mjs') {
        filesChecked++;
        const rawBuf = fs.readFileSync(f);
        const gzBytes = zlib.gzipSync(rawBuf, { level: 9 }).length;
        violations.push(...lintDistJsContent(rawBuf.toString('utf8'), rel));

        if (base.includes('worker')) {
          if (gzBytes > maxWorkerGzipBytes) maxWorkerGzipBytes = gzBytes;
          if (gzBytes > UI_GZIP_BUDGETS.workerFileBytes) {
            violations.push(
              `${rel}: worker gzip size ${gzBytes} B exceeds UI-D8 budget ${UI_GZIP_BUDGETS.workerFileBytes} B`,
            );
          }
        } else if (kind === 'portal') {
          portalTotalGzipBytes += gzBytes;
        } else if (base.includes('issue-panel') || base.includes('issuepanel')) {
          rackWallIssuePanelGzipBytes += gzBytes;
        } else if (
          base.includes('shared-runtime') ||
          base.includes('entry-') ||
          base.includes('rolldown-runtime') ||
          base.includes('iframe-resizer')
        ) {
          rackWallGlobalGzipBytes += gzBytes;
          rackWallIssuePanelGzipBytes += gzBytes;
        } else if (
          !base.includes('admin') &&
          !base.includes('tab-') &&
          !base.includes('lazy-')
        ) {
          rackWallGlobalGzipBytes += gzBytes;
        }
      }
    }
  };

  scanBundleDir(rackWallDist, 'rack-wall');
  scanBundleDir(portalDist, 'portal');

  if (rackWallGlobalGzipBytes > UI_GZIP_BUDGETS.globalInitialBytes) {
    violations.push(
      `static/rack-wall/dist initial global JS gzip ${rackWallGlobalGzipBytes} B exceeds UI-D8 budget ${UI_GZIP_BUDGETS.globalInitialBytes} B`,
    );
  }
  if (rackWallIssuePanelGzipBytes > UI_GZIP_BUDGETS.issuePanelChunkBytes) {
    violations.push(
      `static/rack-wall/dist issuePanel chunk gzip ${rackWallIssuePanelGzipBytes} B exceeds UI-D8 budget ${UI_GZIP_BUDGETS.issuePanelChunkBytes} B`,
    );
  }
  if (portalTotalGzipBytes > UI_GZIP_BUDGETS.portalTotalBytes) {
    violations.push(
      `static/portal-cutsheet/dist JS gzip ${portalTotalGzipBytes} B exceeds UI-D8 budget ${UI_GZIP_BUDGETS.portalTotalBytes} B`,
    );
  }

  return {
    ok: violations.length === 0,
    filesChecked,
    violations,
    budgets: {
      rackWallGlobalGzipBytes,
      rackWallIssuePanelGzipBytes,
      portalTotalGzipBytes,
      maxWorkerGzipBytes,
    },
  };
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith('copy-lint') === false && path.basename(process.argv[1]).startsWith('check-ui-dist')) {
  const res = auditUiDist(process.cwd());
  if (!res.ok) {
    for (const v of res.violations) console.error(`[check-ui-dist] FAIL: ${v}`);
    process.exit(1);
  }
  const kb = (n: number) => `${(n / 1024).toFixed(1)} KiB`;
  console.log(
    `[check-ui-dist] PASS: ${res.filesChecked} UI files verified (0 CSP/Carbon-Sheet violations; global=${kb(res.budgets.rackWallGlobalGzipBytes)}, issuePanel=${kb(res.budgets.rackWallIssuePanelGzipBytes)}, portal=${kb(res.budgets.portalTotalGzipBytes)}, worker=${kb(res.budgets.maxWorkerGzipBytes)}).`,
  );
}
