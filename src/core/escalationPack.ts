/**
 * Engine 5 — Deterministic Lemon ×2 Vendor Escalation Pack (`03_CORE_ENGINES.md` §4.5, C2-P6, T-RMA-07/08).
 *
 * Produces deterministic Markdown + canonical `bundleJson` + `sha256 = SHA-256(JCS(bundle))`,
 * strictly bounded to `<= 512 KiB`, including `prunedHistory` EPOCH seal references when any
 * lineage leg lies below `pruned_through_seq`.
 */
import type { CustodyLegV1, EpochSealRef } from '../contracts/custody';
import type { BurnInVerdict, LotStatus, RmaState } from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import { formatPpmPercent } from './explain';
import { canonicalizeJson } from './jcs';
import { compareAscii, PURE_HASH_PORT, sha256Hex, type HashPort } from './ports';
import { utf8ToBytes } from './sha256';

export const DEFAULT_RMA_REMEDY = 'advance replacement from a different manufacturing lot, or credit';
export const MAX_ESCALATION_PACK_BYTES = 512 * 1024; // 512 KiB

export interface EscalationGenerationItem {
  generation: number;
  serial: string;
  skuClass: string;
  lotId: string;
  installedAtMs: number | null;
  pulledAtMs: number | null;
  rmaId?: string;
  rmaState?: RmaState;
  oemRmaRef?: string | null;
}

export interface EscalationFaultItem {
  eventId: string;
  serial: string | null;
  slotPath: string;
  signalCode: string;
  observedAtMs: number;
  rawExcerpt: string;
}

export interface EscalationBurnInItem {
  resultId: string;
  serial: string;
  level: number;
  verdict: BurnInVerdict;
  startedAtMs: number;
  finishedAtMs: number;
  summary: string;
}

export interface EscalationChainRootSummary {
  cageId: string;
  seq: number;
  headHash: string;
  verified: boolean;
  rootSignatureStatus: 'VALID' | 'UNSIGNED' | 'INVALID' | 'SKIPPED';
}

export interface EscalationLotSummary {
  skuClass: string;
  lotId: string;
  kFail: number;
  nEff: number;
  pMeanPpm: number;
  pLoPpm: number;
  pHiPpm: number;
  status: LotStatus;
}

export interface EscalationPackInput {
  lineageId: string;
  rootSerial: string;
  lemonLevel: 2 | 3;
  generatedAtMs: number;
  generations: readonly EscalationGenerationItem[];
  faults: readonly EscalationFaultItem[];
  burnInResults: readonly EscalationBurnInItem[];
  custodyLegs: readonly CustodyLegV1[];
  chainRoots: readonly EscalationChainRootSummary[];
  /** Populated when any lineage leg lies below `pruned_through_seq` (`03` §4.5, C2-P6). */
  prunedHistory?: readonly EpochSealRef[];
  lots: readonly EscalationLotSummary[];
  remedy?: string;
}

export interface EscalationPackOutput {
  lineageId: string;
  lemonLevel: 2 | 3;
  sha256: string;
  bundleJson: string;
  markdown: string;
  byteLength: number;
  prunedHistoryCount: number;
}

export function buildEscalationPack(
  input: EscalationPackInput,
  hashPort: HashPort = PURE_HASH_PORT,
): EscalationPackOutput {
  const remedy = input.remedy?.trim() || DEFAULT_RMA_REMEDY;

  const generations = input.generations
    .slice()
    .sort((a, b) => a.generation - b.generation || compareAscii(a.serial, b.serial));

  const faults = input.faults
    .slice()
    .sort((a, b) => a.observedAtMs - b.observedAtMs || compareAscii(a.eventId, b.eventId));

  const burnInResults = input.burnInResults
    .slice()
    .sort((a, b) => a.finishedAtMs - b.finishedAtMs || compareAscii(a.resultId, b.resultId));

  const custodyLegs = input.custodyLegs
    .slice()
    .sort(
      (a, b) =>
        compareAscii(a.serial, b.serial) ||
        a.serialVersion - b.serialVersion ||
        a.seq - b.seq ||
        a.leg - b.leg,
    );

  const chainRoots = input.chainRoots
    .slice()
    .sort((a, b) => compareAscii(a.cageId, b.cageId) || a.seq - b.seq);

  const prunedHistory = (input.prunedHistory ?? [])
    .slice()
    .sort(
      (a, b) =>
        compareAscii(a.cageId, b.cageId) ||
        a.prunedThroughSeq - b.prunedThroughSeq ||
        compareAscii(a.sealId, b.sealId),
    );

  const lots = input.lots
    .slice()
    .sort((a, b) => compareAscii(a.skuClass, b.skuClass) || compareAscii(a.lotId, b.lotId));

  const bundle = {
    v: 1 as const,
    lineageId: input.lineageId,
    rootSerial: input.rootSerial,
    lemonLevel: input.lemonLevel,
    generatedAtMs: input.generatedAtMs,
    requestedRemedy: remedy,
    generations,
    faults,
    burnInResults,
    custodyLegs: custodyLegs.map((l) => ({
      cageId: l.cageId,
      seq: l.seq,
      leg: l.leg,
      intentId: l.intentId,
      serial: l.serial,
      locRef: l.locRef,
      delta: l.delta,
      eventType: l.eventType,
      channel: l.channel,
      serialVersion: l.serialVersion,
      entryHash: l.entryHash,
      createdAt: l.createdAt,
    })),
    chainRoots,
    ...(prunedHistory.length > 0 ? { prunedHistory } : {}),
    lots,
  };

  const bundleJson = canonicalizeJson(bundle);
  const sha256 = sha256Hex(bundleJson, hashPort);

  const lines: string[] = [
    `# Vendor Lemon ×${input.lemonLevel} Escalation Pack — Lineage \`${input.lineageId}\``,
    '',
    `- **Root Serial:** \`${input.rootSerial}\``,
    `- **Lemon Level:** LEMON ×${input.lemonLevel}`,
    `- **Requested Remedy:** ${remedy}`,
    `- **Evidence Bundle SHA-256:** \`${sha256}\``,
    '',
    '## 1. Lineage Timeline',
    '| Gen | Serial | SKU | Lot | Installed (UTC ms) | Pulled (UTC ms) | RMA State | OEM Ref |',
    '| :-: | :-- | :-- | :-- | --: | --: | :-- | :-- |',
  ];

  for (const g of generations) {
    lines.push(
      `| ${g.generation} | \`${g.serial}\` | ${g.skuClass} | \`${g.lotId}\` | ${g.installedAtMs ?? '—'} | ${g.pulledAtMs ?? '—'} | ${g.rmaState ?? '—'} | ${g.oemRmaRef ?? '—'} |`,
    );
  }

  lines.push('', '## 2. Fault Evidence');
  if (faults.length === 0) {
    lines.push('_No fault events recorded._');
  } else {
    for (const f of faults) {
      lines.push(
        `- \`${f.signalCode}\` on \`${f.slotPath}\` (serial \`${f.serial ?? 'unattributed'}\`, at ${f.observedAtMs}): \`${f.rawExcerpt}\``,
      );
    }
  }

  lines.push('', '## 3. Bench & Burn-In Results');
  if (burnInResults.length === 0) {
    lines.push('_No bench or burn-in results recorded._');
  } else {
    for (const b of burnInResults) {
      lines.push(
        `- \`${b.serial}\` level ${b.level} → **${b.verdict}** (${b.startedAtMs}..${b.finishedAtMs}): ${b.summary}`,
      );
    }
  }

  lines.push('', '## 4. Custody Chain Verification & Signed Roots');
  for (const r of chainRoots) {
    lines.push(
      `- Shard \`${r.cageId}\` seq=${r.seq} head=\`${r.headHash.slice(0, 16)}…\` verified=${r.verified ? 'YES' : 'NO'} sig=${r.rootSignatureStatus}`,
    );
  }
  lines.push(`- Retained lineage custody legs included: **${custodyLegs.length}**`);

  if (prunedHistory.length > 0) {
    lines.push('', '### Pruned History EPOCH Seal Anchors');
    for (const ref of prunedHistory) {
      lines.push(
        `- Shard \`${ref.cageId}\` pruned through seq=${ref.prunedThroughSeq} (seal \`${ref.sealId}\`)`,
      );
    }
  }

  lines.push('', '## 5. Manufacturing Lot Health Posteriors');
  if (lots.length === 0) {
    lines.push('_No lot posterior rows._');
  } else {
    for (const lot of lots) {
      lines.push(
        `- \`${lot.lotId}\` (${lot.skuClass}): **${lot.status}** — ${lot.kFail}/${lot.nEff} early failures (mean ${formatPpmPercent(lot.pMeanPpm)}, 95% CrI ${formatPpmPercent(lot.pLoPpm)}–${formatPpmPercent(lot.pHiPpm)})`,
      );
    }
  }

  const markdown = lines.join('\n');
  const byteLength = utf8ToBytes(bundleJson).byteLength;

  if (byteLength > MAX_ESCALATION_PACK_BYTES) {
    throw new HotswapError(
      'E_INPUT_TOO_LARGE',
      `Escalation pack bundle size ${byteLength} bytes exceeds 512 KiB cap`,
    );
  }

  return {
    lineageId: input.lineageId,
    lemonLevel: input.lemonLevel,
    sha256,
    bundleJson,
    markdown,
    byteLength,
    prunedHistoryCount: prunedHistory.length,
  };
}
