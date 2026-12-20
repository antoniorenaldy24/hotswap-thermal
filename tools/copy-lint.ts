import fs from 'node:fs';
import path from 'node:path';

/**
 * Copy lint gate (`05_UI_UX_REALTIME_DEMO.md` §6.12, INV-11, INV-13, T-COPY-01).
 * Scans `static/**`, `prompts/**`, and `src/app/narration/**` for banned phrases.
 */
export const BANNED_PHRASES = [
  'avoid the assets bill',
  'replace assets',
  'assets cost',
  'blocks jsm approvals',
  'cleared by app',
  'auto-cleared',
  'guaranteed uptime',
  'offline mode',
  'camera scan',
] as const;

const SCAN_ROOTS = ['static', 'prompts', path.join('src', 'app', 'narration')];
const SCAN_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.md', '.html', '.txt', '.json']);

function walkFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (SCAN_EXTS.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
}

export function lintCopyText(text: string, relFile: string): string[] {
  const violations: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // Allow explicit "MUST NOT ... <phrase>" rules inside agent system prompts
    if (/^\s*-\s*.*(?:MUST NOT|Never|Do not|ban)/i.test(line)) continue;
    const low = line.toLowerCase();
    for (const phrase of BANNED_PHRASES) {
      if (low.includes(phrase)) {
        violations.push(`${relFile}:${i + 1} contains banned phrase "${phrase}"`);
      }
    }
  }
  return violations;
}

export function auditCopy(repoRoot: string): { ok: boolean; filesChecked: number; violations: string[] } {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) walkFiles(path.join(repoRoot, root), files);
  const violations: string[] = [];
  for (const f of files) {
    const rel = path.relative(repoRoot, f).replace(/\\/g, '/');
    violations.push(...lintCopyText(fs.readFileSync(f, 'utf8'), rel));
  }
  return { ok: violations.length === 0, filesChecked: files.length, violations };
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith('copy-lint')) {
  const res = auditCopy(process.cwd());
  if (!res.ok) {
    for (const v of res.violations) console.error(`[copy-lint] FAIL: ${v}`);
    process.exit(1);
  }
  console.log(`[copy-lint] PASS: ${res.filesChecked} copy files scanned, 0 banned phrases.`);
}
