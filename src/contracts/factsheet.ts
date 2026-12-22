import { z } from 'zod';

/**
 * Facts-only input passed to `@forge/llm` (`04_INTEGRATIONS_MCP_AGENT_LLM_NETBOX.md` §5.7, INV-10, M11-P2).
 * Strict schema guarantees zero raw log text, zero emails, and zero secrets ever cross TB-5.
 */
export const FactSheetKindSchema = z.enum([
  'WORK_INSTRUCTION',
  'COVER_LETTER',
  'CAPTAIN_PROSE',
  'WAVE_SUMMARY',
  'POSTMORTEM_DOSSIER',
  'OEM_RMA_DOSSIER',
]);
export type FactSheetKind = z.infer<typeof FactSheetKindSchema>;

export const FactSheetV1Schema = z
  .object({
    v: z.literal(1),
    kind: FactSheetKindSchema,
    title: z.string().min(1).max(200),
    /** Pre-formatted display strings (e.g. "$2,406.40/hr", "6.1%", "14/64"). */
    displayStrings: z.array(z.string().min(1).max(64)),
    /** Exact numeric literals permitted in generated prose. */
    numbers: z.array(z.number().finite()),
    /** Legitimate counts (assignments, slots, faults, verified — M11-P2). */
    counts: z.object({
      assignments: z.number().int().min(0).optional(),
      slots: z.number().int().min(0).optional(),
      faults: z.number().int().min(0).optional(),
      verified: z.number().int().min(0).optional(),
      blockedBays: z.number().int().min(0).optional(),
    }),
    /** Whitelisted identifiers (serials, slot paths, issue keys, ULIDs, PCI bus IDs, XIDs). */
    ids: z.array(z.string().min(1).max(160)),
    /** Structured deterministic bullet facts (no URLs, no raw dmesg). */
    facts: z.record(z.string(), z.union([z.string().max(400), z.number().finite(), z.boolean(), z.null()])),
  })
  .strict();

export type FactSheetV1 = z.infer<typeof FactSheetV1Schema>;
