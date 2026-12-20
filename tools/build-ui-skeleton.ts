import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

/**
 * Zero-egress Custom UI bundler (`static/rack-wall/dist` & `static/portal-cutsheet/dist`).
 * Strictly conforms to UI-D1 & UI-D8 (Forge Custom UI CSP):
 * - External `.css` files only (ZERO `<style>` blocks, ZERO inline `style="..."` HTML attributes)
 * - ESM `<script type="module" src="./app.js">` with relative `./` paths
 * - Zero external CDN links, zero banned Art-Direction CSS (`backdrop-filter`, `box-shadow`, gradients, `text-shadow`)
 */
const repoRoot = process.cwd();
const rackWallDist = path.join(repoRoot, 'static', 'rack-wall', 'dist');
const portalDist = path.join(repoRoot, 'static', 'portal-cutsheet', 'dist');

fs.mkdirSync(rackWallDist, { recursive: true });
fs.mkdirSync(portalDist, { recursive: true });

await build({
  entryPoints: [path.join(repoRoot, 'static', 'rack-wall', 'src', 'main.ts')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  outfile: path.join(rackWallDist, 'app.js'),
});

await build({
  entryPoints: [path.join(repoRoot, 'static', 'portal-cutsheet', 'src', 'main.ts')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  outfile: path.join(portalDist, 'app.js'),
});

const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#56D4F5" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" fill="#0B0F14"/><path d="M7 9h10M7 15h10M9 7v10M15 7v10"/></svg>\n`;

const rackWallCss = `:root {
  --hs-bg-0: #0B0F14;
  --hs-bg-1: #111821;
  --hs-bg-2: #18212C;
  --hs-line: #243041;
  --hs-text-1: #E6EDF3;
  --hs-text-2: #9FB0C3;
  --hs-ok: #1B232D;
  --hs-opt: #56D4F5;
  --hs-warn: #E3B341;
  --hs-fault: #F0603C;
  --hs-verified: #57D28A;
}
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--hs-bg-0); color: var(--hs-text-1); padding: 20px; }
.card { background: var(--hs-bg-1); border: 1px solid var(--hs-line); border-radius: 2px; padding: 16px; margin-bottom: 14px; }
h1 { margin: 0 0 6px; font-size: 20px; }
p { margin: 0 0 10px; color: var(--hs-text-2); font-size: 13px; }
.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 10px; }
.pill { display: inline-block; padding: 2px 8px; border-radius: 2px; border: 1px solid var(--hs-line); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 2px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; font-weight: 700; }
.badge.pass { background: var(--hs-bg-2); color: var(--hs-verified); border: 1px solid var(--hs-verified); }
.badge.fail { background: var(--hs-bg-2); color: var(--hs-fault); border: 1px solid var(--hs-fault); }
.badge.warn { background: var(--hs-bg-2); color: var(--hs-warn); border: 1px solid var(--hs-warn); }
button { background: var(--hs-bg-2); color: var(--hs-opt); border: 1px solid var(--hs-opt); border-radius: 2px; padding: 8px 14px; cursor: pointer; font-weight: 600; font-size: 13px; }
button:disabled { opacity: 0.55; cursor: wait; }
button.secondary { color: var(--hs-text-1); border-color: var(--hs-line); }
input { background: var(--hs-bg-0); color: var(--hs-text-1); border: 1px solid var(--hs-line); border-radius: 2px; padding: 8px 10px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 13px; width: 110px; }
table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 12px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--hs-line); vertical-align: top; }
th { color: var(--hs-text-2); font-weight: 600; }
.col-gate { width: 220px; }
.col-status { width: 80px; }
.col-latency { width: 90px; }
.mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-variant-numeric: tabular-nums; }
.small { font-size: 11px; word-break: break-word; color: var(--hs-text-2); }
pre { background: var(--hs-bg-0); border: 1px solid var(--hs-line); border-radius: 2px; padding: 12px; overflow: auto; font-size: 12px; max-height: 360px; margin: 10px 0 0; }
`;

const rackWallHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>HOTSWAP-THERMAL — Live Spike-0 Console</title>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <div class="card">
    <h1>HOTSWAP-THERMAL · Live Spike-0 Verification Console</h1>
    <p>Runs on Atlassian (zero egress) · Complementing Jira Assets · Deterministic Core + 41-Table TiDB Forge SQL</p>
    <div class="row">
      <span class="pill">9 MCP TOOLS</span>
      <span class="pill">5 CAPTAIN ACTIONS</span>
      <span class="pill">6 LEAST-PRIVILEGE SCOPES</span>
      <span id="cfg-status" class="badge warn">Loading bootstrap...</span>
    </div>
  </div>

  <div class="card">
    <div class="row">
      <button id="btn-run-probes">Run All Spike-0 Probes (S0-G02 / G06 / G08 / G10 / G12 / G13)</button>
      <input id="ops-key-input" type="text" value="ITO" aria-label="Ops Space Key" />
      <button id="btn-test-mcp" class="secondary">Save Ops Space &amp; Test MCP Stage-A (S0-G03)</button>
      <button id="btn-copy" class="secondary">Copy JSON Report</button>
    </div>

    <table>
      <thead>
        <tr>
          <th class="col-gate">Spike-0 Gate</th>
          <th class="col-status">Status</th>
          <th class="col-latency">Latency</th>
          <th>Live Verified Details</th>
        </tr>
      </thead>
      <tbody id="gate-rows">
        <tr><td colspan="4" class="small">Click "Run All Spike-0 Probes" to verify live Forge SQL, Realtime, Claude LLM, KVS, JSM, and Assets.</td></tr>
      </tbody>
    </table>

    <pre id="raw-out">Ready. Click "Run All Spike-0 Probes" above.</pre>
  </div>
  <script type="module" src="./app.js"></script>
</body>
</html>
`;

const portalCss = `* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0B0F14; color: #E6EDF3; padding: 16px; }
.card { background: #111821; border: 1px solid #243041; border-radius: 2px; padding: 14px; }
h2 { margin: 0 0 8px; font-size: 16px; }
p { margin: 0 0 10px; color: #9FB0C3; font-size: 13px; }
pre { background: #0B0F14; border: 1px solid #243041; border-radius: 2px; padding: 10px; font-size: 12px; overflow: auto; }
`;

const portalHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>HOTSWAP-THERMAL — Remote Hands Cut-Sheet</title>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <div class="card">
    <h2>Remote Hands Cut-Sheet &amp; Serial Scan (S0-G07 Live Probe)</h2>
    <p>Unlicensed JSM portal customer surface. Verifies asUser request access via portal-resolver.getCutSheet.</p>
    <pre id="portal-out">Initializing...</pre>
  </div>
  <script type="module" src="./app.js"></script>
</body>
</html>
`;

fs.writeFileSync(path.join(rackWallDist, 'icon.svg'), iconSvg, 'utf8');
fs.writeFileSync(path.join(rackWallDist, 'styles.css'), rackWallCss, 'utf8');
fs.writeFileSync(path.join(rackWallDist, 'index.html'), rackWallHtml, 'utf8');
fs.writeFileSync(path.join(portalDist, 'styles.css'), portalCss, 'utf8');
fs.writeFileSync(path.join(portalDist, 'index.html'), portalHtml, 'utf8');
console.log('[build:ui] Bundled zero-egress ESM @forge/bridge UI (external CSS only) into static/rack-wall/dist and static/portal-cutsheet/dist.');
