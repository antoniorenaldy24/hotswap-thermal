import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import { noAsAppInMcpRule } from './eslint-rules/no-asapp-in-mcp.js';
import { noRawSqlInterpRule } from './eslint-rules/no-raw-sql-interp.js';
import { noStylePropRule } from './eslint-rules/no-style-prop.js';
import { noSyncDetectiveInResolverRule } from './eslint-rules/no-sync-detective-in-resolver.js';
import { noTamperOutsideSandboxRule } from './eslint-rules/no-tamper-outside-sandbox.js';
import { noUnscopedAsAppRule } from './eslint-rules/no-unscoped-asapp.js';

const hotswapPlugin = {
  rules: {
    'no-asapp-in-mcp': noAsAppInMcpRule,
    'no-raw-sql-interp': noRawSqlInterpRule,
    'no-style-prop': noStylePropRule,
    'no-sync-detective-in-resolver': noSyncDetectiveInResolverRule,
    'no-tamper-outside-sandbox': noTamperOutsideSandboxRule,
    'no-unscoped-asapp': noUnscopedAsAppRule,
  },
};

export default [
  {
    ignores: ['node_modules/**', 'dist/**', 'static/**/dist/**', 'docs/schemas/**', '.dependency-cruiser.cjs'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'tools/**/*.ts', 'migrations/**/*.ts', 'tests/**/*.ts', 'tests/**/*.tsx', 'static/**/*.ts', 'static/**/*.tsx'],
    plugins: {
      hotswap: hotswapPlugin,
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'error',
      'hotswap/no-raw-sql-interp': 'error',
    },
  },
  // UI-V2-02: Zero JSX style prop in Custom UI components (enforced as error)
  {
    files: ['static/**/*.tsx'],
    plugins: {
      hotswap: hotswapPlugin,
    },
    rules: {
      'hotswap/no-style-prop': 'error',
    },
  },
  // INV-01: Zero external fetch anywhere in src/** or static/** (Jira calls use requestJira only inside src/platform/jira/**)
  {
    files: ['src/**/*.ts', 'static/**/*.ts', 'static/**/*.tsx'],
    ignores: ['src/platform/jira/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message: 'INV-01 Zero Egress: fetch() is forbidden; use injected Jira ports or @forge/bridge invoke().',
        },
      ],
    },
  },
  // INV-05: Pure deterministic core — no Date.now, Math.random, or @forge/* imports
  {
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'Date', property: 'now', message: 'INV-05: inject Clock port into src/core/**.' },
        { object: 'Math', property: 'random', message: 'INV-05: inject Prng port into src/core/**.' },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['@forge/*'], message: 'INV-05: src/core/** MUST NOT import @forge/*.' },
            { group: ['node:fs', 'node:net', 'node:http', 'node:https', 'fs', 'net', 'http', 'https'], message: 'INV-05: src/core/** MUST NOT perform IO.' },
          ],
        },
      ],
    },
  },
  // INV-02: Transitive no-asapp-in-mcp enforcement on src/mcp/**
  {
    files: ['src/mcp/**/*.ts'],
    plugins: {
      hotswap: hotswapPlugin,
    },
    rules: {
      'hotswap/no-asapp-in-mcp': 'error',
    },
  },
  // ARM-9 & ARM-10: No synchronous detective sweeps and no unscoped jiraAsApp in resolvers
  {
    files: ['src/resolvers/**/*.ts'],
    plugins: {
      hotswap: hotswapPlugin,
    },
    rules: {
      'hotswap/no-sync-detective-in-resolver': 'error',
      'hotswap/no-unscoped-asapp': 'error',
    },
  },
  // X7 I-THEATER-2: Server-side tamper SQL MUST be strictly scoped to SPC-SANDBOX
  {
    files: ['src/app/tamper/**/*.ts'],
    plugins: {
      hotswap: hotswapPlugin,
    },
    rules: {
      'hotswap/no-tamper-outside-sandbox': 'error',
    },
  },
];
