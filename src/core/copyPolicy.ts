/**
 * Pure Copy Policy & Banned-Phrase Checker (`05_UI_UX_REALTIME_DEMO.md` §6.12, INV-10/11/13).
 * Lives in `src/core` so `src/app/narration/grounding.ts` enforces the exact list without
 * embedding banned literals inside copy-linted `src/app/narration/**`.
 */

export const BANNED_COPY_PHRASES = [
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

export function findBannedCopyPhrases(text: string): string[] {
  const low = text.toLowerCase();
  const hits: string[] = [];
  for (const phrase of BANNED_COPY_PHRASES) {
    if (low.includes(phrase)) hits.push(phrase);
  }
  return hits;
}
