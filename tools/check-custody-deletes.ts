import fs from 'node:fs';
import path from 'node:path';

/**
 * Custody delete gate (`00` INV-09e, `02` §3.4 P-PRUNE, T-CUS-19, T-SEC-23).
 * ONLY `append.ts`, `reaper.ts`, and `prune.ts` may contain `DELETE FROM custody_leg`,
 * and `prune.ts` deletes MUST strictly be prefix-scoped `(cage_id = ? AND seq <= ?)`.
 */
const ALLOWED_BASENAMES = new Set(['append.ts', 'reaper.ts', 'prune.ts']);
const DELETE_CUSTODY_RE = /DELETE\s+FROM\s+custody_leg\b[\s\S]{0,240}/gi;

function walkTs(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkTs(full, out);
    else if (e.name.endsWith('.ts') || e.name.endsWith('.js')) out.push(full);
  }
}

export function auditCustodyDeletesInText(text: string, relFile: string): string[] {
  const violations: string[] = [];
  const base = path.basename(relFile);
  for (const m of text.matchAll(DELETE_CUSTODY_RE)) {
    const snippet = m[0];
    if (!ALLOWED_BASENAMES.has(base)) {
      violations.push(
        `INV-09e violation: '${relFile}' contains forbidden DELETE FROM custody_leg (only append.ts, reaper.ts, prune.ts allowed)`,
      );
      continue;
    }
    if (base === 'prune.ts') {
      const isPrefix = /WHERE\s+cage_id\s*=\s*\?\s+AND\s+seq\s*<=\s*\?/i.test(snippet);
      if (!isPrefix) {
        violations.push(
          `INV-09e violation: prune.ts DELETE FROM custody_leg must strictly use prefix predicate 'WHERE cage_id = ? AND seq <= ?'`,
        );
      }
    }
    if ((base === 'append.ts' || base === 'reaper.ts') && !/commit_state\s*=\s*'PENDING'/i.test(snippet)) {
      violations.push(
        `INV-09e violation: ${base} DELETE FROM custody_leg must restrict to commit_state = 'PENDING'`,
      );
    }
  }
  return violations;
}

export function auditCustodyDeletes(repoRoot: string): { ok: boolean; filesChecked: number; violations: string[] } {
  const files: string[] = [];
  walkTs(path.join(repoRoot, 'src'), files);
  const violations: string[] = [];
  for (const f of files) {
    const rel = path.relative(repoRoot, f).replace(/\\/g, '/');
    violations.push(...auditCustodyDeletesInText(fs.readFileSync(f, 'utf8'), rel));
  }
  return { ok: violations.length === 0, filesChecked: files.length, violations };
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith('check-custody-deletes')) {
  const res = auditCustodyDeletes(process.cwd());
  if (!res.ok) {
    for (const v of res.violations) console.error(`[check-custody-deletes] FAIL: ${v}`);
    process.exit(1);
  }
  console.log(`[check-custody-deletes] PASS: ${res.filesChecked} source files checked, 0 illegal custody_leg deletes.`);
}
