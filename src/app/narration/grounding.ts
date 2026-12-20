/**
 * Identifier-Masked Numeric Grounding Verifier for `@forge/llm` Narration (`04` §5.7 M11-P1, INV-10, T-LLM-01..11).
 *
 * Any failure causes deterministic fallback to `TEMPLATE_FALLBACK`.
 * Enforces strictly in order:
 * 0. Length <= 6,000 chars, zero banned phrases (`05` §6.12), zero URLs.
 * 1. Strip `LIST_MARKER` and `HEADING` per line, recording ordered list item count `nItems`.
 * 2. Verify every `ID_RES` match (serial, slot path, issue key, ULID, PCI bus id, XID) belongs to `facts.ids` (normalized), then mask each matched span with `' '`.
 * 3. Verify every `STEP_REF` (`step N`) satisfies `1 <= N <= nItems`, then mask matched spans with `' '`.
 * 4. Verify every remaining `NUM` match, normalized (strip `$`, `€`, thousands commas, trailing `[.,:]`), belongs to `norm(facts.displayStrings) U norm(facts.numbers) U norm(facts.counts)`.
 */
import type { FactSheetV1 } from '../../contracts/factsheet';
import { findBannedCopyPhrases } from '../../core/copyPolicy';

export const MAX_NARRATION_CHARS = 6000;

const LIST_MARKER = /^\s{0,3}(?:\d{1,2}[.)]|[-*+])\s+/;
const ORDERED_MARKER = /^\s{0,3}(\d{1,2})[.)]\s+/;
const HEADING = /^\s{0,3}#{1,6}\s+/;
// Block http(s), ftp, mailto, javascript, data, file, vbscript, www., and protocol-relative //host.tld URLs
const URL_RE =
  /(?:(?:https?|ftp|mailto|javascript|data|file|vbscript):\S*|\bwww\.\S+|(?:^|[\s([{"'<])\/\/(?:localhost|[a-z0-9][a-z0-9.-]*\.[a-z]{2,})(?:\/\S*)?)/i;

// Ordered from most specific to least specific so compound tokens are matched cleanly before generic serials
const DOMAIN_PREFIX_RE = /^(?:DEMO|SN|GPU|LOT|RMA|SPC)-/i;
const ID_RES: readonly RegExp[] = [
  /\b[A-Z][A-Z0-9]{0,7}(?:\.[A-Z][A-Z0-9]{0,7}){4}\b/gi, // SLOT_PATH_RE (case-insensitive to block lowercase bypass)
  /\b[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]\b/gi, // PCI_BUS_RE (4-hex & 8-hex)
  /\b01[0-9A-HJKMNP-TV-Z]{24}\b/gi, // ULID (Crockford base32 starting with 01)
  /\bXID[ :]?\d{1,3}\b/gi, // XID code references
  /\b(?:DEMO|SN|GPU|LOT|RMA|SPC)-[A-Z0-9_-]{1,60}\b/gi, // Domain serials / lots / cages (MUST precede ISSUE_KEY_RE so DEMO-H100-00123 isn't split into H100-00123)
  /(?<![A-Za-z0-9-])[A-Za-z][A-Za-z0-9]{1,9}-\d{1,8}(?![A-Za-z0-9-])/g, // ISSUE_KEY_RE (case-insensitive to block lowercase bypass like ops-8, B11)
  /(?<![A-Za-z0-9-])[A-Za-z0-9]{3,12}-[A-Za-z0-9]{2,16}(?:-[A-Za-z0-9]{2,16})*(?![A-Za-z0-9-])/g, // General hyphenated serial / SKU identifiers (case-insensitive for digit-bearing serials, B11)
];

const STEP_REF = /\bstep\s+(\d{1,2})\b/gi;
// Captures signed numbers (`-$1,203`, `−$1,203`, `-500`, `-.5`) without treating range hyphens (`6.1%-19.0%`) as negative signs
const NUM =
  /(?<![\p{L}\p{N}_.%])(?:\d{1,2}:\d{2}(?::\d{2})?|[-−]?[$€]?\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|[-−]?[$€]?(?:\d+(?:\.\d+)?|\.\d+)%?)|(?<![\p{L}\p{N}_.])(?:\d{1,2}:\d{2}(?::\d{2})?|[$€]?\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|[$€]?(?:\d+(?:\.\d+)?|\.\d+)%?)/gu;

export interface GroundingVerificationResult {
  ok: boolean;
  reasons: string[];
  orderedListItems: number;
  ungroundedIds: string[];
  ungroundedNumbers: string[];
  bannedPhrases: string[];
}

function normalizeIdToken(raw: string): string {
  const trimmed = raw.trim();
  const xidMatch = trimmed.match(/^XID[ :]?(\d{1,3})$/i);
  if (xidMatch) return `XID:${Number.parseInt(xidMatch[1]!, 10)}`;
  if (/^[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/i.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    // Normalize 8-hex zero-padded PCI domain (`0000xxxx:...` -> `xxxx:...`) matching smiParser
    return lower.length === 16 && lower.startsWith('0000') ? lower.slice(4) : lower;
  }
  return trimmed.toUpperCase();
}

function normalizeNumberToken(raw: string): string {
  let s = raw.trim().replace(/^−/, '-');
  // Preserve leading minus sign while stripping currency prefix (`-$1,203` -> `-1203`), commas, and trailing punct
  s = s.replace(/^(-?)[$€]/, '$1').replace(/,/g, '').replace(/[.,:]+$/, '');
  const hasPercent = s.endsWith('%');
  const core = hasPercent ? s.slice(0, -1) : s;
  // Canonicalize numeric formatting (e.g. "-2406.40" -> "-2406.4", "-.5" -> "-0.5", keeping sign intact!)
  if (/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(core)) {
    const num = Number(core);
    if (Number.isFinite(num)) {
      // Avoid "-0"
      const canonical = Object.is(num, -0) ? '0' : String(num);
      return hasPercent ? `${canonical}%` : canonical;
    }
  }
  return s;
}

function buildAllowedIdSet(facts: FactSheetV1): Set<string> {
  const set = new Set<string>();
  const addId = (s: string) => {
    const norm = normalizeIdToken(s);
    set.add(norm);
    // If an ID is XID:79 also allow bare XID 79 form via normalizeIdToken
    const m = s.match(/XID:(\d{1,3})/i);
    if (m) set.add(`XID:${Number.parseInt(m[1]!, 10)}`);
  };

  for (const id of facts.ids) addId(id);
  for (const val of Object.values(facts.facts)) {
    if (typeof val === 'string') {
      // Extract any ID tokens explicitly present inside structured facts too
      for (const re of ID_RES) {
        re.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = re.exec(val)) !== null) {
          addId(match[0]);
        }
      }
    }
  }
  return set;
}

function buildAllowedNumberSet(facts: FactSheetV1): Set<string> {
  const set = new Set<string>();
  const addRaw = (raw: string) => {
    const norm = normalizeNumberToken(raw);
    set.add(norm);
    // Also strip trailing % if display string has e.g. "6.1%" so "6.1" or "6.1%" both match
    if (norm.endsWith('%')) {
      set.add(norm.slice(0, -1));
    }
  };

  for (const ds of facts.displayStrings) {
    addRaw(ds);
    // Also extract embedded NUM tokens inside display strings like "$2,406.40/hr", "14/64", "$1,203"
    NUM.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = NUM.exec(ds)) !== null) {
      addRaw(m[0]);
    }
  }
  for (const n of facts.numbers) {
    addRaw(String(n));
  }
  for (const v of Object.values(facts.counts)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      addRaw(String(v));
    }
  }
  return set;
}

function maskRange(chars: string[], start: number, len: number): void {
  for (let i = start; i < start + len && i < chars.length; i++) {
    chars[i] = ' ';
  }
}

/**
 * Verifies LLM-generated prose against `FactSheetV1` using the exact §5.7 algorithm (`T-LLM-01..11`).
 */
export function verifyLlmGrounding(text: string, facts: FactSheetV1): GroundingVerificationResult {
  const reasons: string[] = [];
  const ungroundedIds: string[] = [];
  const ungroundedNumbers: string[] = [];

  if (text.trim().length === 0) {
    return {
      ok: false,
      reasons: ['Empty prose'],
      orderedListItems: 0,
      ungroundedIds: [],
      ungroundedNumbers: [],
      bannedPhrases: [],
    };
  }

  if (text.length > MAX_NARRATION_CHARS) {
    reasons.push(`Prose exceeds ${MAX_NARRATION_CHARS} chars (${text.length})`);
  }

  const bannedPhrases = findBannedCopyPhrases(text);
  if (bannedPhrases.length > 0) {
    reasons.push(`Contains banned phrase(s): ${bannedPhrases.join(', ')}`);
  }

  if (URL_RE.test(text)) {
    reasons.push('Contains forbidden URL');
  }

  // Step 1: Strip HEADING *or* LIST_MARKER per line (never chain both on one line so `## 99. Foo` cannot hide `99.`)
  const rawLines = text.split(/\r?\n/);
  let nItems = 0;
  const strippedLines: string[] = [];
  for (const line of rawLines) {
    if (HEADING.test(line)) {
      strippedLines.push(line.replace(HEADING, ''));
    } else {
      if (ORDERED_MARKER.test(line)) {
        nItems++;
      }
      strippedLines.push(line.replace(LIST_MARKER, ''));
    }
  }

  const workingChars = Array.from(strippedLines.join('\n'));
  const allowedIds = buildAllowedIdSet(facts);

  // Step 2: Verify every ID_RES match ∈ facts.ids (normalized), then mask matched spans with ' '
  for (let reIdx = 0; reIdx < ID_RES.length; reIdx++) {
    const re = ID_RES[reIdx]!;
    const isGenericFallbackRe = reIdx === ID_RES.length - 1;
    const snapshot = workingChars.join('');
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(snapshot)) !== null) {
      const token = m[0];
      const norm = normalizeIdToken(token);
      if (!allowedIds.has(norm)) {
        // Ignore pure English hyphenated words with no digits (and plain number-unit compounds like `365-day`
        // whose number is verified in Step 4) ONLY on the generic fallback regex;
        // domain-prefixed identifiers (`SPC-Z`, `LOT-AB`) and specific patterns (`ops-8`, `OPS-1234`) MUST always be grounded!
        const isPlainNumberUnit = /^\d+-[a-z]+$/i.test(token);
        if (!isGenericFallbackRe || (!isPlainNumberUnit && (/\d/.test(token) || DOMAIN_PREFIX_RE.test(token)))) {
          ungroundedIds.push(token);
        }
      } else {
        maskRange(workingChars, m.index, token.length);
      }
    }
  }
  if (ungroundedIds.length > 0) {
    reasons.push(`Ungrounded identifier(s): ${ungroundedIds.join(', ')}`);
  }

  // Step 3: Verify every STEP_REF n satisfies 1 <= n <= nItems, then mask matched spans with ' '
  {
    const snapshot = workingChars.join('');
    STEP_REF.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = STEP_REF.exec(snapshot)) !== null) {
      const n = Number.parseInt(m[1] ?? '0', 10);
      if (n >= 1 && n <= nItems) {
        maskRange(workingChars, m.index, m[0].length);
      } else {
        ungroundedNumbers.push(m[0]);
      }
    }
  }

  // Step 4: Verify every remaining NUM match ∈ norm(displayStrings) U norm(numbers) U norm(counts)
  const allowedNums = buildAllowedNumberSet(facts);
  {
    const snapshot = workingChars.join('');
    NUM.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = NUM.exec(snapshot)) !== null) {
      const token = m[0];
      const norm = normalizeNumberToken(token);
      if (!allowedNums.has(norm)) {
        ungroundedNumbers.push(token);
      }
    }
  }
  if (ungroundedNumbers.length > 0) {
    reasons.push(`Ungrounded number(s): ${ungroundedNumbers.join(', ')}`);
  }

  return {
    ok: reasons.length === 0,
    reasons,
    orderedListItems: nItems,
    ungroundedIds,
    ungroundedNumbers,
    bannedPhrases,
  };
}
