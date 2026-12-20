import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore JS rule module has no .d.ts
import { computeMcpClosure } from '../eslint-rules/no-asapp-in-mcp.js';

interface ClosureResult {
  files: string[];
  violations: Array<{ file: string; chain: string[]; reason: string }>;
}

const repoRoot = process.cwd();
const mcpDir = path.join(repoRoot, 'src', 'mcp');
const roots = fs.existsSync(mcpDir)
  ? fs
      .readdirSync(mcpDir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => path.join(mcpDir, f))
  : [];

const allFiles = new Set<string>();
const allViolations: Array<{ file: string; chain: string[]; reason: string }> = [];

for (const root of roots) {
  const res = computeMcpClosure(root, repoRoot) as ClosureResult;
  for (const f of res.files) allFiles.add(f);
  allViolations.push(...res.violations);
}

fs.mkdirSync(path.join(repoRoot, 'dist'), { recursive: true });
const outPath = path.join(repoRoot, 'dist', 'mcp-closure.txt');
const lines = [
  '# HOTSWAP-THERMAL MCP Transitive Import Closure (INV-02)',
  `# Roots: ${roots.map((r) => path.relative(repoRoot, r).replace(/\\/g, '/')).join(', ')}`,
  `# Total reachable local modules: ${allFiles.size}`,
  `# Violations: ${allViolations.length}`,
  '',
  ...[...allFiles].sort(),
];
fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');

if (allViolations.length > 0) {
  for (const v of allViolations) {
    console.error(`[mcp-closure-report] FAIL: ${v.reason} at ${v.file} (${v.chain.join(' -> ')})`);
  }
  process.exit(1);
}
console.log(`[mcp-closure-report] PASS: ${allFiles.size} reachable modules written to dist/mcp-closure.txt (0 violations).`);
