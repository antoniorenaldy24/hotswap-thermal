import fs from 'node:fs';
import path from 'node:path';

/**
 * Copy lint gate (`05_UI_UX_REALTIME_DEMO.md` v2.2 §6.12, INV-08, INV-11, INV-13, UI-V2-12, T-COPY-01).
 *
 * Scans `static/**`, `prompts/**`, and `src/app/narration/**` for:
 * 1. Banned phrases (case-insensitive)
 * 2. "optimal" adjacency rule: user-facing prose/JSX labels containing "optimal" are permitted ONLY inside
 *    the certificate-status component allow-list (CertificateDrawer, SolvePlanDrawer, WavesTab, IssuePanel,
 *    GuillocheSeal, prompts/**, src/app/narration/**). Internal code identifiers (`--hs-optimal`, `optimalObj60`,
 *    `OPTIMAL`, `optArrows`, comments, imports) are ignored.
 * 3. Required phrases:
 *    - `GREEDY_BASELINE_LABEL` (or its verbatim text) must appear in savings-displaying components.
 *    - `"Complementing Jira Assets"` must appear in `AdminPage.tsx`.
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

export const GREEDY_BASELINE_REQUIRED =
  'Greedy baseline = first-come-first-served + nearest compatible spare';

/** Components allowed to render the user-facing word "optimal" adjacent to certificate status (`05` §6.12). */
export const OPTIMAL_COPY_ALLOWLIST = [
  'CertificateDrawer.tsx',
  'SolvePlanDrawer.tsx',
  'WavesTab.tsx',
  'IssuePanel.tsx',
  'GuillocheSeal.tsx',
] as const;

const SAVINGS_REQUIRED_FILES = [
  'static/rack-wall/src/command/SolvePlanDrawer.tsx',
  'static/rack-wall/src/tabs/WavesTab.tsx',
  'src/app/narration/templates.ts',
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

function isOptimalAllowedFile(relFile: string): boolean {
  const norm = relFile.replace(/\\/g, '/');
  if (norm.startsWith('prompts/') || norm.startsWith('src/app/narration/')) return true;
  const base = path.basename(norm);
  return (OPTIMAL_COPY_ALLOWLIST as readonly string[]).includes(base);
}

/**
 * Extracts user-facing text segments from a line of TSX/TS/MD/HTML so internal identifiers like
 * `optimalObj60`, `plan.optimal`, `var(--hs-optimal)`, `OPTIMAL` enum values, or code comments
 * do not false-positive on the `"optimal"` user-facing copy rule.
 */
function extractUserFacingCopyFromLine(line: string, ext: string): string[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  if (ext === '.md' || ext === '.txt') return [line];
  // Ignore JS/TS comments & import/export statements
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('import ') ||
    trimmed.startsWith('export type ')
  ) {
    return [];
  }
  const segments: string[] = [];
  // 1. JSX text nodes between `>` and `<`
  const jsxTextRe = />([^<>{}]+)</g;
  let m: RegExpExecArray | null;
  while ((m = jsxTextRe.exec(line)) !== null) {
    const txt = (m[1] ?? '').trim();
    if (txt) segments.push(txt);
  }
  // 2. Quoted string literals that look like prose or UI labels (exclude CSS var names, enum tokens, URLs)
  const strRe = /(['"`])((?:\\.|(?!\1).)*)\1/g;
  while ((m = strRe.exec(line)) !== null) {
    const raw = (m[2] ?? '').trim();
    if (!raw) continue;
    if (raw.startsWith('--hs-') || raw.startsWith('var(') || raw.startsWith('hs-')) continue;
    if (/^[A-Z0-9_:-]+$/.test(raw)) continue; // Enum tokens like 'OPTIMAL', 'GREEDY'
    if (raw.includes('data-') || raw.startsWith('btn-') || raw.startsWith('chip-')) continue;
    segments.push(raw);
  }
  return segments;
}

export function lintCopyText(text: string, relFile: string): string[] {
  const violations: string[] = [];
  const norm = relFile.replace(/\\/g, '/');
  const ext = path.extname(norm).toLowerCase();
  const optimalAllowed = isOptimalAllowedFile(norm);
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // Allow explicit "MUST NOT ... <phrase>" rules inside agent system prompts
    if (/^\s*-\s*.*(?:MUST NOT|Never|Do not|ban)/i.test(line)) continue;
    const low = line.toLowerCase();
    for (const phrase of BANNED_PHRASES) {
      if (low.includes(phrase)) {
        violations.push(`${norm}:${i + 1} contains banned phrase "${phrase}"`);
      }
    }

    // §6.12 "optimal" user-facing copy rule (UI-V2-12)
    if (!optimalAllowed && (ext === '.tsx' || ext === '.ts' || ext === '.html' || ext === '.md' || ext === '.txt')) {
      const copySegs = extractUserFacingCopyFromLine(line, ext);
      for (const seg of copySegs) {
        if (/\boptimal\b/i.test(seg)) {
          violations.push(
            `${norm}:${i + 1} uses user-facing word "optimal" outside certificate-status allow-list ("${seg.slice(0, 64)}")`,
          );
        }
      }
    }
  }
  return violations;
}

export function lintRequiredSavingsBaseline(text: string, relFile: string): string[] {
  const hasLabelRef =
    text.includes('GREEDY_BASELINE_LABEL') || text.includes(GREEDY_BASELINE_REQUIRED);
  if (!hasLabelRef) {
    return [
      `${relFile}: savings component MUST include verbatim GREEDY_BASELINE_LABEL ("${GREEDY_BASELINE_REQUIRED}") (§6.12)`,
    ];
  }
  return [];
}

export function auditCopy(repoRoot: string): { ok: boolean; filesChecked: number; violations: string[] } {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) walkFiles(path.join(repoRoot, root), files);
  const violations: string[] = [];
  for (const f of files) {
    const rel = path.relative(repoRoot, f).replace(/\\/g, '/');
    const content = fs.readFileSync(f, 'utf8');
    violations.push(...lintCopyText(content, rel));
    if ((SAVINGS_REQUIRED_FILES as readonly string[]).includes(rel)) {
      violations.push(...lintRequiredSavingsBaseline(content, rel));
    }
    if (rel === 'static/rack-wall/src/surfaces/AdminPage.tsx') {
      if (!content.includes('Complementing Jira Assets')) {
        violations.push(`${rel}: AdminPage About section MUST include "Complementing Jira Assets" (§6.12)`);
      }
    }
  }
  return { ok: violations.length === 0, filesChecked: files.length, violations };
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith('copy-lint')) {
  const res = auditCopy(process.cwd());
  if (!res.ok) {
    for (const v of res.violations) console.error(`[copy-lint] FAIL: ${v}`);
    process.exit(1);
  }
  console.log(`[copy-lint] PASS: ${res.filesChecked} copy files scanned, 0 banned phrases, optimal & baseline rules verified.`);
}
