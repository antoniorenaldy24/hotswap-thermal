/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'contracts-zod-only',
      comment: 'SSOT 00 §8.2: src/contracts may import zod and other src/contracts files only.',
      severity: 'error',
      from: { path: '^src/contracts/' },
      to: {
        pathNot: ['^src/contracts/', '^node_modules/zod/'],
      },
    },
    {
      name: 'core-pure-no-forge-or-io',
      comment: 'SSOT 00 §8.2 / INV-05: src/core may import contracts and core only (no @forge/*, db, platform, Node fs/net).',
      severity: 'error',
      from: { path: '^src/core/' },
      to: {
        pathNot: ['^src/contracts/', '^src/core/'],
      },
    },
    {
      name: 'db-no-upper-layers',
      comment: 'SSOT 00 §8.2: src/db may not import platform/jira, app, mcp, or resolvers.',
      severity: 'error',
      from: { path: '^src/db/' },
      to: {
        path: '^src/(platform/jira|app|mcp|resolvers|validators|triggers|workers)/',
      },
    },
    {
      name: 'platform-no-db-or-app',
      comment: 'SSOT 00 §8.2: src/platform may not import db, app, mcp, or resolvers.',
      severity: 'error',
      from: { path: '^src/platform/' },
      to: {
        path: '^src/(db|app|mcp|resolvers|validators|triggers|workers)/',
      },
    },
    {
      name: 'app-no-asapp-port-import-or-entry-layers',
      comment: 'SSOT 00 §8.2: src/app receives Jira ports via injection; MUST NOT import asAppPort.ts, mcp, or resolvers.',
      severity: 'error',
      from: { path: '^src/app/' },
      to: {
        path: '^(src/platform/jira/asAppPort\\.ts|src/mcp/|src/resolvers/|src/validators/|src/triggers/|src/workers/)',
      },
    },
    {
      name: 'mcp-never-imports-asapp-port',
      comment: 'SSOT 00 §8.2 / INV-02: src/mcp MUST NOT reach asAppPort.ts.',
      severity: 'error',
      from: { path: '^src/mcp/' },
      to: {
        path: '^src/platform/jira/asAppPort\\.ts',
      },
    },
    {
      name: 'backend-no-static-imports',
      comment: 'SSOT 00 §8.2: backend layers MUST NOT import static UI.',
      severity: 'error',
      from: { path: '^src/' },
      to: { path: '^static/' },
    },
    {
      name: 'static-no-db-platform-app',
      comment: 'SSOT 00 §8.2: static/** may import shared, contracts, and core only.',
      severity: 'error',
      from: { path: '^static/' },
      to: { path: '^src/(db|platform|app|mcp|resolvers|validators|triggers|workers)/' },
    },
    {
      name: 'no-circular-dependencies',
      comment: 'Keep architecture strictly acyclic.',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '^static/[^/]+/dist/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
  },
};
