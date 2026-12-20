import fs from 'node:fs';
import path from 'node:path';
import { parse as parseTs } from '@typescript-eslint/parser';

/**
 * Custom ESLint rule: `hotswap/no-asapp-in-mcp` (`04` §5.5, INV-02, H4-P2).
 *
 * Computes the transitive static import/re-export closure `C` starting from any
 * root file in `src/mcp/**` (or configured rootPrefix for tests) and fails on:
 *   (a) MemberExpression property `.asApp`
 *   (b) ImportSpecifier / ExportSpecifier `asApp`
 *   (c) Computed member access evaluating to `"asApp"`
 *   (d) ANY computed member access on an identifier bound to `@forge/api`
 *   (e) Dynamic `import()` or `require()` with a non-literal argument
 *   (f) Importing `src/platform/jira/asAppPort(.ts|.js)`
 *   (g) Direct `@forge/events` import anywhere in `C` except audited `src/app/jobs/enqueueFromMcp.ts`
 */

const ALLOWED_EVENTS_LEAF = path.normalize('src/app/jobs/enqueueFromMcp.ts');
const FORBIDDEN_ASAPP_PORT = path.normalize('src/platform/jira/asAppPort.ts');

function normalizeSlashes(p) {
  return p.replace(/\\/g, '/');
}

function resolveLocalModule(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const dir = path.dirname(fromFile);
  const raw = path.resolve(dir, spec);
  const stripped = raw.replace(/\.(js|mjs|cjs|ts|mts|cts)$/, '');
  const candidates = [
    raw,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.js`,
    `${stripped}.mjs`,
    path.join(raw, 'index.ts'),
    path.join(raw, 'index.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return path.resolve(c);
    }
  }
  return null;
}

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item.type === 'string') walkAst(item, visitor);
      }
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visitor);
    }
  }
}

function evalStaticString(node, constMap) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((q) => q.value.cooked ?? '').join('');
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const l = evalStaticString(node.left, constMap);
    const r = evalStaticString(node.right, constMap);
    if (l !== null && r !== null) return l + r;
  }
  if (node.type === 'Identifier' && constMap.has(node.name)) {
    return constMap.get(node.name);
  }
  return null;
}

export function analyzeFile(filePath, repoRoot) {
  const code = fs.readFileSync(filePath, 'utf8');
  const ast = parseTs(code, {
    loc: true,
    range: true,
    ecmaVersion: 'latest',
    sourceType: 'module',
  });

  const relFile = normalizeSlashes(path.relative(repoRoot, filePath));
  const imports = [];
  const violations = [];
  const forgeApiBindings = new Set();
  const constStrings = new Map();

  // Pass 1: collect top-level / simple const string bindings & @forge/api bindings
  walkAst(ast, (node) => {
    if (
      node.type === 'VariableDeclarator' &&
      node.id?.type === 'Identifier' &&
      node.init
    ) {
      const s = evalStaticString(node.init, constStrings);
      if (s !== null) constStrings.set(node.id.name, s);
    }
    if (node.type === 'ImportDeclaration' && typeof node.source?.value === 'string') {
      const src = node.source.value;
      imports.push(src);

      if (src === '@forge/api') {
        for (const spec of node.specifiers) {
          forgeApiBindings.add(spec.local.name);
        }
      }
      if (src === '@forge/events' && path.normalize(relFile) !== ALLOWED_EVENTS_LEAF) {
        violations.push(
          `(g) Direct '@forge/events' import forbidden in MCP closure (must go through ${normalizeSlashes(ALLOWED_EVENTS_LEAF)})`,
        );
      }
      for (const spec of node.specifiers) {
        if (spec.type === 'ImportSpecifier') {
          const importedName = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value;
          if (importedName === 'asApp') {
            violations.push(`(b) ImportSpecifier 'asApp' from '${src}'`);
          }
        }
      }
      const resolved = resolveLocalModule(filePath, src);
      if (resolved && path.normalize(path.relative(repoRoot, resolved)) === FORBIDDEN_ASAPP_PORT) {
        violations.push(`(f) Direct import of forbidden '${normalizeSlashes(FORBIDDEN_ASAPP_PORT)}'`);
      }
    }
    if (
      (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
      node.source &&
      typeof node.source.value === 'string'
    ) {
      const src = node.source.value;
      imports.push(src);
      if (node.type === 'ExportNamedDeclaration' && Array.isArray(node.specifiers)) {
        for (const spec of node.specifiers) {
          const localName = spec.local?.name ?? spec.local?.value;
          const exportedName = spec.exported?.name ?? spec.exported?.value;
          if (localName === 'asApp' || exportedName === 'asApp') {
            violations.push(`(b) Re-export specifier 'asApp' from '${src}'`);
          }
        }
      }
      const resolved = resolveLocalModule(filePath, src);
      if (resolved && path.normalize(path.relative(repoRoot, resolved)) === FORBIDDEN_ASAPP_PORT) {
        violations.push(`(f) Re-export of forbidden '${normalizeSlashes(FORBIDDEN_ASAPP_PORT)}'`);
      }
    }
  });

  // Pass 2: check MemberExpressions, dynamic import(), require()
  walkAst(ast, (node) => {
    if (node.type === 'MemberExpression') {
      if (!node.computed && node.property.type === 'Identifier' && node.property.name === 'asApp') {
        violations.push('(a) MemberExpression property .asApp');
      }
      if (node.computed) {
        const keyStr = evalStaticString(node.property, constStrings);
        if (keyStr === 'asApp') {
          violations.push('(c) Computed member access evaluating to "asApp"');
        }
        if (node.object.type === 'Identifier' && forgeApiBindings.has(node.object.name)) {
          violations.push(`(d) Computed member access on '@forge/api' binding '${node.object.name}'`);
        }
      }
    }
    if (node.type === 'ImportExpression') {
      const lit = evalStaticString(node.source, constStrings);
      if (lit === null) {
        violations.push('(e) Dynamic import() with non-literal argument');
      } else {
        imports.push(lit);
        const resolved = resolveLocalModule(filePath, lit);
        if (resolved && path.normalize(path.relative(repoRoot, resolved)) === FORBIDDEN_ASAPP_PORT) {
          violations.push(`(f) Dynamic import of forbidden '${normalizeSlashes(FORBIDDEN_ASAPP_PORT)}'`);
        }
      }
    }
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      node.callee.name === 'require'
    ) {
      const arg = node.arguments[0];
      const lit = evalStaticString(arg, constStrings);
      if (lit === null) {
        violations.push('(e) Dynamic require() with non-literal argument');
      } else {
        imports.push(lit);
        if (lit === '@forge/events' && path.normalize(relFile) !== ALLOWED_EVENTS_LEAF) {
          violations.push("(g) Direct require('@forge/events') forbidden in MCP closure");
        }
        const resolved = resolveLocalModule(filePath, lit);
        if (resolved && path.normalize(path.relative(repoRoot, resolved)) === FORBIDDEN_ASAPP_PORT) {
          violations.push(`(f) require() of forbidden '${normalizeSlashes(FORBIDDEN_ASAPP_PORT)}'`);
        }
      }
    }
  });

  return { imports, violations };
}

export function computeMcpClosure(rootFile, repoRoot) {
  const visited = new Map(); // absPath -> chain[]
  const allViolations = [];
  const rootAbs = path.resolve(rootFile);
  const stack = [{ file: rootAbs, chain: [normalizeSlashes(path.relative(repoRoot, rootAbs))] }];

  while (stack.length > 0) {
    const { file, chain } = stack.pop();
    if (visited.has(file)) continue;
    visited.set(file, chain);

    const { imports, violations } = analyzeFile(file, repoRoot);
    for (const v of violations) {
      allViolations.push({ file: normalizeSlashes(path.relative(repoRoot, file)), chain, reason: v });
    }
    for (const spec of imports) {
      const next = resolveLocalModule(file, spec);
      if (next && !visited.has(next)) {
        stack.push({
          file: next,
          chain: [...chain, normalizeSlashes(path.relative(repoRoot, next))],
        });
      }
    }
  }

  return {
    files: [...visited.keys()].map((f) => normalizeSlashes(path.relative(repoRoot, f))).sort(),
    violations: allViolations,
  };
}

export const noAsAppInMcpRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow transitive reachability to asApp, asAppPort, or direct @forge/events from src/mcp/**',
    },
    schema: [
      {
        type: 'object',
        properties: {
          rootPrefix: { type: 'string' },
          repoRoot: { type: 'string' },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const opts = context.options[0] ?? {};
    const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : context.cwd;
    const rootPrefix = normalizeSlashes(opts.rootPrefix ?? 'src/mcp/');
    const filename = context.filename;
    if (!filename || filename === '<input>') return {};
    const rel = normalizeSlashes(path.relative(repoRoot, path.resolve(filename)));
    if (!rel.startsWith(rootPrefix)) return {};

    return {
      Program(node) {
        const { violations } = computeMcpClosure(filename, repoRoot);
        for (const v of violations) {
          context.report({
            node,
            message: `[no-asapp-in-mcp] ${v.reason} at ${v.file} (chain: ${v.chain.join(' -> ')})`,
          });
        }
      },
    };
  },
};
