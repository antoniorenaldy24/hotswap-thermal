/**
 * Confluence Evidence Room & Self-Verifying Proof Card Service (`X3`, `I-DOSSIER-1..2`).
 *
 * - `resolveProofCard`: live data & verification payload for the `hotswap-proof-card` Confluence
 *   macro. NEVER relies on stale embedded proofs (`I-DOSSIER-1`), tracks signing `keyId` history
 *   so proofs signed with retired keys still verify (`I-DOSSIER-2`), and detects superseded waves!
 * - `publishEvidenceDossier`: builds a strictly grounded postmortem or OEM RMA selective-disclosure
 *   dossier gated by `verifyLlmGrounding` (via `generateGroundedNarration`) and publishes it to
 *   Confluence `asUser` with an embedded `<ac:structured-macro ac:name="hotswap-proof-card">`
 *   carrying ONLY immutable IDs (`waveId` / `serial` / `cageId`).
 */
import type { DualCertificateV1 } from '../../contracts/certificate';
import { HotswapError } from '../../contracts/errors';
import type { FactSheetV1 } from '../../contracts/factsheet';
import { verifyDualCertificate } from '../../core/dualCertificate';
import { cost60ToDisplayCents, formatCents } from '../../core/explain';
import type { PrngPort } from '../../core/ulid';
import type { DbClient } from '../../db/client';
import { listSigningKeys } from '../../db/custodyRepo';
import { getWaveById, loadVerifiedWaveCertJson } from '../../db/waveRepo';
import {
  ConfluenceRestClient,
  type AsUserConfluencePort,
} from '../../platform/confluence/confluenceClient';
import type { LlmAdapter } from '../../platform/llm';
import type { RealtimePublisherPort } from '../../platform/realtime';
import {
  proveSerialSelectiveDisclosure,
  type SerialMerkleDisclosureProof,
} from '../custody/merkleProofService';
import { generateGroundedNarration } from '../narration/narrationService';
import { emitUiHint } from '../shared/hintEmitter';

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface LiveProofCardResult {
  kind: 'WAVE_CERTIFICATE' | 'SERIAL_MERKLE_DISCLOSURE';
  fetchedAtMs: number;
  /** `I-DOSSIER-1`: Never cached inside Confluence storage; re-verified live on every read! */
  liveVerified: boolean;
  supersededByWaveId: string | null;
  supersededWarning: string | null;
  waveCard?: {
    waveId: string;
    status: string;
    jiraIssueKey: string | null;
    certSha256: string;
    planDigest: string;
    maxViolation: number;
    residualArcsChecked: number;
    optimalSavingsDisplay: string;
    certificate: DualCertificateV1;
  };
  serialCard?: SerialMerkleDisclosureProof & {
    keyHistory: Array<{
      keyId: string;
      status: string;
      createdAt: number;
      retiredAt: number;
      publicKeySpkiB64Url: string;
    }>;
    lemonEscalationHash: string | null;
  };
}

/**
 * Live resolver backing the Confluence `hotswap-proof-card` macro (`I-DOSSIER-1`, `I-DOSSIER-2`).
 */
export async function resolveProofCard(
  db: DbClient,
  params: {
    waveId?: string;
    serial?: string;
    cageId?: string;
    sealId?: string;
    assertWaveBrowsable?: (waveId: string) => Promise<void>;
    assertCageBrowsable?: (cageId: string) => Promise<void>;
    nowDbMs?: number;
  },
): Promise<LiveProofCardResult> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());

  if (params.waveId) {
    if (params.assertWaveBrowsable) {
      await params.assertWaveBrowsable(params.waveId);
    }
    const wave = await getWaveById(db, params.waveId);
    if (!wave) {
      throw new HotswapError('E_NOT_FOUND', `Wave ${params.waveId} not found`);
    }

    const loaded = await loadVerifiedWaveCertJson(db, params.waveId);
    if (!loaded.ok || !loaded.certJson) {
      throw new HotswapError('E_CERT_INVALID', `Wave certificate unavailable: ${loaded.reason ?? 'missing'}`);
    }
    const cert = JSON.parse(loaded.certJson) as DualCertificateV1;
    const vRes = verifyDualCertificate(cert);

    // I-DOSSIER-1: Check whether a newer wave has superseded this wave on any of its slots
    // Include `w2.created_at` in SELECT DISTINCT list for strict MySQL/TiDB ONLY_FULL_GROUP_BY (errno 3065)
    const newer = await db.query<{ wave_id: string; created_at: number }>(
      "SELECT DISTINCT a2.wave_id, w2.created_at FROM swap_assignment a1 JOIN swap_assignment a2 ON a2.slot_path = a1.slot_path JOIN swap_wave w2 ON w2.wave_id = a2.wave_id WHERE a1.wave_id = ? AND a2.wave_id <> ? AND w2.created_at > ? AND w2.status IN ('PLANNED', 'COMMITTING', 'ACTIVE', 'VERIFIED', 'CLOSED') ORDER BY w2.created_at DESC LIMIT 1",
      [params.waveId, params.waveId, Number(wave.created_at)],
    );
    const supersededByWaveId = newer[0]?.wave_id ? String(newer[0].wave_id) : null;

    const savings60 = Math.max(0, Number(wave.greedy_obj60) - Number(wave.optimal_obj60));
    return {
      kind: 'WAVE_CERTIFICATE',
      fetchedAtMs: nowDb,
      liveVerified: vRes.verified && vRes.maxViolation === 0,
      supersededByWaveId,
      supersededWarning: supersededByWaveId
        ? `Superseded by newer wave ${supersededByWaveId} covering overlapping slots.`
        : null,
      waveCard: {
        waveId: String(wave.wave_id),
        status: wave.status,
        jiraIssueKey: wave.jira_issue_key ? String(wave.jira_issue_key) : null,
        certSha256: String(wave.cert_sha256),
        planDigest: String(wave.plan_digest),
        maxViolation: vRes.maxViolation,
        residualArcsChecked: vRes.residualArcsChecked,
        optimalSavingsDisplay: formatCents(cost60ToDisplayCents(savings60)),
        certificate: cert,
      },
    };
  }

  if (params.serial) {
    const merkle = await proveSerialSelectiveDisclosure(db, {
      serial: params.serial,
      cageId: params.cageId,
      sealId: params.sealId,
      assertCageBrowsable: params.assertCageBrowsable,
    });
    // I-DOSSIER-2: Include full CUSTODY key history (ACTIVE + RETIRED) so historical seals always verify
    const allKeys = await listSigningKeys(db, 'CUSTODY');
    const packRows = await db.query<{ sha256: string }>(
      'SELECT ep.sha256 FROM escalation_pack ep JOIN serial_unit u ON u.lineage_id = ep.lineage_id WHERE u.serial = ? ORDER BY ep.created_at DESC LIMIT 1',
      [params.serial],
    );
    return {
      kind: 'SERIAL_MERKLE_DISCLOSURE',
      fetchedAtMs: nowDb,
      liveVerified: merkle.allProofsVerified,
      supersededByWaveId: null,
      supersededWarning: null,
      serialCard: {
        ...merkle,
        keyHistory: allKeys.map((k) => ({
          keyId: String(k.key_id),
          status: Number(k.retired_at) > 0 ? 'RETIRED' : 'ACTIVE',
          createdAt: Number(k.created_at),
          retiredAt: Number(k.retired_at),
          publicKeySpkiB64Url: String(k.public_key_b64),
        })),
        lemonEscalationHash: packRows[0]?.sha256 ? String(packRows[0].sha256) : null,
      },
    };
  }

  throw new HotswapError('E_VALIDATION', 'resolveProofCard requires either waveId or serial');
}

export interface PublishDossierResult {
  ok: true;
  mode: 'PUBLISHED_CONFLUENCE' | 'DRY_PREVIEW_ONLY';
  pageId: string | null;
  webUiUrl: string | null;
  title: string;
  narrationSource: 'LLM' | 'TEMPLATE_FALLBACK';
  groundingFallbackReason?: string;
  proofDigestSha256: string;
  storageXhtml: string;
  markdown: string;
}

/**
 * Generates a strictly grounded Evidence Dossier (`POSTMORTEM_DOSSIER` or `OEM_RMA_DOSSIER`)
 * and publishes it to Confluence `asUser` with a live self-verifying `hotswap-proof-card` macro (`X3`).
 */
export async function publishEvidenceDossier(
  deps: {
    db: DbClient;
    confluence?: AsUserConfluencePort | null;
    llm: LlmAdapter | null;
    realtime?: RealtimePublisherPort;
    prng?: PrngPort;
  },
  params: {
    kind: 'POSTMORTEM_DOSSIER' | 'OEM_RMA_DOSSIER';
    spaceId?: string;
    waveId?: string;
    serial?: string;
    cageId?: string;
    actorAaid: string;
    dryPreviewOnly?: boolean;
    nowDbMs?: number;
  },
): Promise<PublishDossierResult> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());

  const card = await resolveProofCard(db, {
    waveId: params.waveId,
    serial: params.serial,
    cageId: params.cageId,
    nowDbMs: nowDb,
  });

  let factSheet: FactSheetV1;
  let title: string;
  let macroParamsXml: string;
  let proofDigestSha256: string;

  if (card.kind === 'WAVE_CERTIFICATE' && card.waveCard) {
    const wc = card.waveCard;
    title = `HOTSWAP Postmortem & Shift Handover — ${wc.jiraIssueKey ?? wc.waveId}`;
    proofDigestSha256 = wc.certSha256;
    factSheet = {
      v: 1,
      kind: 'POSTMORTEM_DOSSIER',
      title,
      displayStrings: [wc.optimalSavingsDisplay],
      numbers: [wc.maxViolation, wc.residualArcsChecked],
      counts: { assignments: wc.certificate.inputs.faults.length },
      ids: [
        wc.waveId,
        ...(wc.jiraIssueKey ? [wc.jiraIssueKey] : []),
        wc.certSha256.slice(0, 16),
        wc.planDigest.slice(0, 16),
      ],
      facts: {
        waveId: wc.waveId,
        waveStatus: wc.status,
        certSha256: wc.certSha256,
        maxViolation: wc.maxViolation,
        residualArcsChecked: wc.residualArcsChecked,
        liveVerified: card.liveVerified,
        supersededByWaveId: card.supersededByWaveId,
      },
    };
    // I-DOSSIER-1: Embed ONLY immutable waveId — NEVER stale proof bytes!
    macroParamsXml = `<ac:parameter ac:name="waveId">${escapeXml(wc.waveId)}</ac:parameter>`;
  } else if (card.kind === 'SERIAL_MERKLE_DISCLOSURE' && card.serialCard) {
    const sc = card.serialCard;
    title = `HOTSWAP OEM RMA Evidence Dossier — ${sc.serial}`;
    proofDigestSha256 = sc.merkleRoot;
    factSheet = {
      v: 1,
      kind: 'OEM_RMA_DOSSIER',
      title,
      displayStrings: [`${sc.disclosedLegCount}/${sc.totalCageLegsInRange}`],
      numbers: [sc.disclosedLegCount, sc.omittedOtherSerialLegs, sc.totalCageLegsInRange],
      counts: {},
      ids: [
        sc.serial,
        sc.cageId,
        sc.merkleRoot.slice(0, 16),
        ...(sc.seal?.sigKeyId ? [sc.seal.sigKeyId] : []),
        ...(sc.lemonEscalationHash ? [sc.lemonEscalationHash.slice(0, 16)] : []),
      ],
      facts: {
        serial: sc.serial,
        cageId: sc.cageId,
        disclosureMode: sc.disclosureMode,
        anchorKind: sc.anchorKind,
        anchorSignatureStatus: sc.anchorSignatureStatus,
        disclosedLegCount: sc.disclosedLegCount,
        omittedOtherSerialLegs: sc.omittedOtherSerialLegs,
        merkleRoot: sc.merkleRoot,
        lemonEscalationHash: sc.lemonEscalationHash,
      },
    };
    macroParamsXml = [
      `<ac:parameter ac:name="serial">${escapeXml(sc.serial)}</ac:parameter>`,
      `<ac:parameter ac:name="cageId">${escapeXml(sc.cageId)}</ac:parameter>`,
    ].join('');
  } else {
    throw new HotswapError('E_VALIDATION', 'Unable to resolve proof card target');
  }

  // Grounded LLM narrative (strictly gated by `verifyLlmGrounding`; falls back deterministically on ungrounded numbers!)
  const narration = await generateGroundedNarration(db, deps.llm, factSheet);

  const storageXhtml = [
    `<p><strong>${escapeXml(title)}</strong></p>`,
    `<ac:structured-macro ac:name="hotswap-proof-card" ac:schema-version="1">${macroParamsXml}</ac:structured-macro>`,
    `<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">markdown</ac:parameter><ac:plain-text-body><![CDATA[${narration.markdown}]]></ac:plain-text-body></ac:structured-macro>`,
  ].join('\n');

  if (params.dryPreviewOnly || !deps.confluence || !params.spaceId) {
    return {
      ok: true,
      mode: 'DRY_PREVIEW_ONLY',
      pageId: null,
      webUiUrl: null,
      title,
      narrationSource: narration.source,
      ...(narration.fallbackReason ? { groundingFallbackReason: narration.fallbackReason } : {}),
      proofDigestSha256,
      storageXhtml,
      markdown: narration.markdown,
    };
  }

  const client = new ConfluenceRestClient(deps.confluence);
  const created = await client.createPage({
    spaceId: params.spaceId,
    title,
    storageXhtml,
  });
  if (!created.ok) {
    throw new HotswapError(
      'E_INTERNAL',
      `Confluence dossier publish failed (HTTP ${created.status}): ${created.error ?? 'unknown'}`,
    );
  }

  await emitUiHint(
    db,
    deps.realtime,
    'DOSSIER_PUBLISHED',
    { ...(params.waveId ? { waveId: params.waveId } : {}), ...(params.serial ? { serial: params.serial } : {}) },
    { nowDbMs: nowDb, prng: deps.prng },
  );

  return {
    ok: true,
    mode: 'PUBLISHED_CONFLUENCE',
    pageId: created.pageId ?? null,
    webUiUrl: created.webUiUrl ?? null,
    title,
    narrationSource: narration.source,
    ...(narration.fallbackReason ? { groundingFallbackReason: narration.fallbackReason } : {}),
    proofDigestSha256,
    storageXhtml,
    markdown: narration.markdown,
  };
}
