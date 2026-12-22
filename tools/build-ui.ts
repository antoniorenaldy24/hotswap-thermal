import fs from 'node:fs';
import path from 'node:path';
import { build as viteBuild } from 'vite';

/**
 * Production Zero-Egress Custom UI Bundler (`UI-D1`, `UI-D3`, `UI-D8`).
 *
 * Builds:
 * 1. `static/rack-wall/dist/` — Vite ESM code-split by `moduleKey` (`global-page`, `issue-panel`, `admin-page`, `tab-*`)
 *    + external CSS only (zero `<style>`, zero inline `style="..."`)
 *    + local OFL IBM Plex `.woff2` Latin subsets (`assetsInlineLimit: 0`)
 *    + `icon.svg`
 * 2. `static/rack-wall/dist/verify.worker.js` — Standalone ES module Web Worker (`new Worker('./verify.worker.js', { type: 'module' })`)
 *    importing ONLY pure `src/core/*` + `src/contracts/*` (zero `node:*`, zero `blob:` URI).
 * 3. `static/portal-cutsheet/dist/` — Mobile-first JSM Portal Cut-Sheet ESM bundle (`<= 70 KiB` gzipped).
 */

const repoRoot = process.cwd();
const rackWallRoot = path.join(repoRoot, 'static', 'rack-wall');
const rackWallDist = path.join(rackWallRoot, 'dist');
const portalRoot = path.join(repoRoot, 'static', 'portal-cutsheet');
const portalDist = path.join(portalRoot, 'dist');

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#56D4F5" stroke-width="1.75" stroke-linecap="square" stroke-linejoin="miter"><rect x="2" y="2" width="20" height="20" fill="#0E0F10"/><path d="M6 8h12M6 12h12M6 16h12M10 6v12M14 6v12"/></svg>\n`;

function cleanDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function buildRackWallCodeSplitting() {
  return {
    groups: [
      {
        name: 'shared-runtime',
        priority: 35,
        test: (id: string) => {
          const norm = id.replace(/\\/g, '/');
          return (
            norm.includes('/node_modules/preact/') ||
            norm.includes('/node_modules/@forge/bridge/') ||
            norm.includes('/static/shared/bridge.ts') ||
            norm.includes('/static/shared/domStyle.ts') ||
            norm.includes('/static/shared/glyphs.tsx') ||
            norm.includes('/src/core/explain.ts') ||
            norm.includes('/static/shared/guilloche.ts') ||
            norm.includes('/static/shared/GuillocheSeal.tsx') ||
            norm.includes('/static/shared/LineageRingsSvg.tsx') ||
            norm.includes('/static/shared/FallbackModals.tsx')
          );
        },
      },
      {
        name: 'zod-jitless',
        priority: 34,
        test: (id: string) => {
          const norm = id.replace(/\\/g, '/');
          return (
            norm.includes('/node_modules/zod/') ||
            norm.includes('/static/shared/zodJitless.ts')
          );
        },
      },
      {
        name: 'issue-panel',
        priority: 30,
        test: (id: string) => id.replace(/\\/g, '/').includes('/surfaces/IssuePanel'),
      },
      {
        name: 'admin-page',
        priority: 30,
        test: (id: string) => id.replace(/\\/g, '/').includes('/surfaces/AdminPage'),
      },
      {
        name: 'global-page',
        priority: 28,
        test: (id: string) => {
          const norm = id.replace(/\\/g, '/');
          return (
            norm.includes('/surfaces/GlobalPage') ||
            (norm.includes('/command/') && !norm.includes('/command/HallCinemaBar')) ||
            norm.includes('/static/shared/realtimeClient.ts') ||
            norm.includes('/static/shared/verifyClient.ts') ||
            norm.includes('/static/shared/certVerifyCore.ts') ||
            norm.includes('/static/shared/ChassisCutaway.tsx') ||
            norm.includes('/static/shared/ExplainPopover.tsx') ||
            norm.includes('/static/shared/palette.ts') ||
            norm.includes('/src/core/') ||
            (norm.includes('/src/contracts/') && !norm.includes('/src/contracts/mcp.ts'))
          );
        },
      },
      {
        name: 'lazy-proof-card',
        priority: 25,
        test: (id: string) => {
          const norm = id.replace(/\\/g, '/');
          return (
            norm.includes('/surfaces/ConfluenceProofCard') ||
            norm.includes('/surfaces/ConfluencePostmortemAction')
          );
        },
      },
      {
        name: 'lazy-noc-widget',
        priority: 25,
        test: (id: string) => id.replace(/\\/g, '/').includes('/surfaces/NocWidget'),
      },
      {
        name: 'lazy-dispatch-board',
        priority: 25,
        test: (id: string) => id.replace(/\\/g, '/').includes('/surfaces/DispatchBoardPage'),
      },
      {
        name: 'lazy-cinema',
        priority: 25,
        test: (id: string) => id.replace(/\\/g, '/').includes('/command/HallCinemaBar'),
      },
      {
        name: 'tab-waves',
        priority: 20,
        test: (id: string) => {
          const norm = id.replace(/\\/g, '/');
          return (
            norm.includes('/tabs/WavesTab') ||
            norm.includes('/static/shared/qrSvg.tsx') ||
            norm.includes('/static/shared/PortalCutSheetView.tsx') ||
            norm.includes('/node_modules/qrcode-generator/')
          );
        },
      },
      {
        name: 'tab-rma',
        priority: 20,
        test: (id: string) => id.replace(/\\/g, '/').includes('/tabs/RmaLotsTab'),
      },
      {
        name: 'tab-logdrift',
        priority: 20,
        test: (id: string) => id.replace(/\\/g, '/').includes('/tabs/LogDriftTab'),
      },
      {
        name: 'tab-mcp',
        priority: 20,
        test: (id: string) => {
          const norm = id.replace(/\\/g, '/');
          return norm.includes('/tabs/McpCaptainTab') || norm.includes('/src/contracts/mcp.ts');
        },
      },
      {
        name: 'tab-frontier',
        priority: 20,
        test: (id: string) => id.replace(/\\/g, '/').includes('/tabs/FrontierLabTab'),
      },
    ],
  };
}

async function main(): Promise<void> {
  cleanDir(rackWallDist);
  cleanDir(portalDist);

  // 1. Rack Wall Multi-Surface ESM Bundle (GlobalPage + IssuePanel + AdminPage)
  await viteBuild({
    configFile: false,
    root: rackWallRoot,
    base: './',
    logLevel: 'warn',
    esbuild: {
      jsx: 'automatic',
      jsxImportSource: 'preact',
    },
    build: {
      outDir: rackWallDist,
      emptyOutDir: false,
      target: 'es2022',
      assetsInlineLimit: 0,
      cssCodeSplit: false,
      modulePreload: { polyfill: false },
      sourcemap: false,
      rollupOptions: {
        input: path.join(rackWallRoot, 'index.html'),
        output: {
          format: 'es',
          entryFileNames: 'assets/entry-[hash].js',
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
          codeSplitting: buildRackWallCodeSplitting(),
        },
      },
    },
  });

  // 2. Standalone Module Web Worker (`./verify.worker.js`, zero blob:, pure src/core/* only)
  await viteBuild({
    configFile: false,
    root: repoRoot,
    base: './',
    logLevel: 'warn',
    build: {
      outDir: rackWallDist,
      emptyOutDir: false,
      target: 'es2022',
      assetsInlineLimit: 0,
      sourcemap: false,
      lib: {
        entry: path.join(repoRoot, 'static', 'shared', 'verify.worker.ts'),
        formats: ['es'],
        fileName: () => 'verify.worker.js',
      },
      rollupOptions: {
        output: {
          codeSplitting: false,
        },
      },
    },
  });

  // 3. Portal Cut-Sheet ESM Bundle (`portal-ui`)
  await viteBuild({
    configFile: false,
    root: portalRoot,
    base: './',
    logLevel: 'warn',
    esbuild: {
      jsx: 'automatic',
      jsxImportSource: 'preact',
    },
    build: {
      outDir: portalDist,
      emptyOutDir: false,
      target: 'es2022',
      assetsInlineLimit: 0,
      cssCodeSplit: false,
      modulePreload: { polyfill: false },
      sourcemap: false,
      rollupOptions: {
        input: path.join(portalRoot, 'index.html'),
        output: {
          format: 'es',
          entryFileNames: 'assets/portal-[hash].js',
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
        },
      },
    },
  });

  fs.writeFileSync(path.join(rackWallDist, 'icon.svg'), ICON_SVG, 'utf8');
  console.log(
    '[build:ui] Built Vite ESM code-split bundles (`rack-wall/dist`, `verify.worker.js`, `portal-cutsheet/dist`) with external CSS & local IBM Plex woff2.',
  );
}

main().catch((err) => {
  console.error('[build:ui] FAILED:', err);
  process.exit(1);
});
