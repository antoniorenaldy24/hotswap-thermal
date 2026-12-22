/**
 * Deterministic Templates for all 4 `@forge/llm` Narration Kinds (`04` §5.7, INV-10).
 * Always used immediately on screen and as fallback when `@forge/llm` is unavailable, rate-limited,
 * or fails grounding validation. Zero banned phrases (checked by `tools/copy-lint.ts`).
 */
import type { FactSheetV1 } from '../../contracts/factsheet';

function formatFactLines(facts: FactSheetV1['facts']): string[] {
  const keys = Object.keys(facts).sort();
  return keys.map((k) => `- ${k}: ${facts[k] === null ? 'none' : String(facts[k])}`);
}

export function renderDeterministicTemplate(facts: FactSheetV1): string {
  const factLines = formatFactLines(facts.facts);
  const refsLine = facts.ids.length > 0 ? facts.ids.join(', ') : 'none';

  switch (facts.kind) {
    case 'WORK_INSTRUCTION': {
      const assignmentCount = facts.counts.assignments ?? 0;
      const lines = [
        '## Summary',
        `${facts.title} — ${assignmentCount} planned replacement assignment(s).`,
        '',
        '## Steps',
        '1. Confirm node drain, ESD ground strap, and cooling isolation checklist before opening the chassis.',
        '2. Scan the pulled GPU serial on the portal cut-sheet to verify expected slot identity.',
        '3. Install the assigned replacement GPU serial and scan the label.',
        '4. Power on the node and confirm GPU visibility in the portal cut-sheet (or report DOA if power-on fails).',
        '',
        '## Safety',
        '- Do not install a replacement into any bay whose state is not OK.',
        '- Never bypass serial scan custody verification.',
        ...(factLines.length > 0 ? ['', '## Facts', ...factLines] : []),
        '',
        '## References',
        `- Identifiers: ${refsLine}`,
      ];
      return lines.join('\n');
    }

    case 'COVER_LETTER': {
      const lines = [
        '## Summary',
        `${facts.title} — Repeat-failure lineage escalation summary compiled from deterministic custody and diagnostic records.`,
        '',
        '## Steps',
        '1. Review the attached lineage timeline, fault excerpts, and burn-in diagnostic records.',
        '2. Verify the signed custody root references and lot reliability posterior.',
        '3. Issue the requested vendor remedy from a different manufacturing lot or provide credit.',
        '',
        '## Safety',
        '- Quarantined lots and bays remain locked until authorized human review.',
        ...(factLines.length > 0 ? ['', '## Facts', ...factLines] : []),
        '',
        '## References',
        `- Identifiers: ${refsLine}`,
      ];
      return lines.join('\n');
    }

    case 'WAVE_SUMMARY': {
      const lines = [
        '## Summary',
        `${facts.title} — Deterministic swap wave summary.`,
        ...(facts.displayStrings.length > 0 ? [`- Key metrics: ${facts.displayStrings.join(' | ')}`] : []),
        '',
        '## Steps',
        '1. Execute each assignment through the JSM portal cut-sheet.',
        '2. Confirm power-on visibility on every replacement GPU so custody transitions to VERIFIED.',
        '3. Resolve the wave ticket once all open assignments are verified.',
        '',
        '## Safety',
        '- Greedy baseline = first-come-first-served + nearest compatible spare.',
        '- Workflow validator enforces ordinary Jira transitions; nightly detective sweep monitors bypass paths.',
        ...(factLines.length > 0 ? ['', '## Facts', ...factLines] : []),
        '',
        '## References',
        `- Identifiers: ${refsLine}`,
      ];
      return lines.join('\n');
    }

    case 'CAPTAIN_PROSE': {
      const lines = [
        '## Summary',
        `${facts.title}`,
        ...(facts.displayStrings.length > 0 ? [`- Metrics: ${facts.displayStrings.join(' | ')}`] : []),
        '',
        '## Steps',
        '1. Review the deterministic tool outputs listed under Facts.',
        '2. Confirm any mutating action explicitly before execution.',
        '',
        '## Safety',
        '- Figures are quoted strictly from deterministic HOTSWAP tool responses.',
        ...(factLines.length > 0 ? ['', '## Facts', ...factLines] : []),
        '',
        '## References',
        `- Identifiers: ${refsLine}`,
      ];
      return lines.join('\n');
    }

    case 'POSTMORTEM_DOSSIER': {
      const lines = [
        '## Summary',
        `${facts.title} — Self-verifying wave postmortem and shift handover dossier.`,
        ...(facts.displayStrings.length > 0 ? [`- Verified metrics: ${facts.displayStrings.join(' | ')}`] : []),
        '',
        '## Steps',
        '1. Open the embedded HOTSWAP Proof Card macro to re-verify the exact-integer dual certificate live in your browser.',
        '2. Inspect the signed custody chain anchor and per-slot verification timestamps.',
        '3. Confirm any remaining follow-up expedite or bad-bay inspection actions before shift handover.',
        '',
        '## Safety',
        '- Proof payloads are never embedded statically; the Confluence macro re-verifies against the live signed ledger.',
        ...(factLines.length > 0 ? ['', '## Facts', ...factLines] : []),
        '',
        '## References',
        `- Identifiers: ${refsLine}`,
      ];
      return lines.join('\n');
    }

    case 'OEM_RMA_DOSSIER': {
      const lines = [
        '## Summary',
        `${facts.title} — Selective disclosure OEM RMA evidence dossier backed by Merkle inclusion proofs.`,
        ...(facts.displayStrings.length > 0 ? [`- Evidence metrics: ${facts.displayStrings.join(' | ')}`] : []),
        '',
        '## Steps',
        '1. Verify each disclosed serial custody leg against the Ed25519-signed EPOCH seal using the Merkle inclusion proof.',
        '2. Review the deterministic burn-in diagnostic verdict and lineage repeat-failure history.',
        '3. Confirm vendor replacement lot isolation or credit resolution.',
        '',
        '## Safety',
        '- Selective disclosure via Merkle inclusion proof reveals only this target serial while omitting unrelated datacenter serials.',
        ...(factLines.length > 0 ? ['', '## Facts', ...factLines] : []),
        '',
        '## References',
        `- Identifiers: ${refsLine}`,
      ];
      return lines.join('\n');
    }
  }
}
