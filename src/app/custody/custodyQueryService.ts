/**
 * Custody Query (`where-is-serial`), Epoch Sealing & Sealed Export Service
 * (`02` §3.5, `04` §5.2 `where-is-serial`, INV-09).
 */
import type { CustodyLegV1, CustodySealV1, EpochSealRef } from '../../contracts/custody';
import { HotswapError } from '../../contracts/errors';
import {
  prepareEpochSeal,
  verifyCageChain,
} from '../../core/custodyCrypto';
import { formatPpmPercent } from '../../core/explain';
import { evaluateBadBay, BAD_BAY_WINDOW_MS } from '../../core/hazardEngine';
import { canonicalizeJson } from '../../core/jcs';
import { compareAscii, sha256Hex } from '../../core/ports';
import { generateUlid, type PrngPort } from '../../core/ulid';
import { parseCageFromLastCustodyRef } from '../../core/custody/shardRouter';
import type { DbClient } from '../../db/client';
import {
  getCageLedgerHead,
  getCustodySeal,
  insertCustodySeal,
  listAllCanonicalLegsForCage,
  listCanonicalLegsForSerial,
  listSigningKeys,
  markSealExported,
} from '../../db/custodyRepo';
import { listSlotHwEventsInWindow } from '../../db/faultRepo';
import { getLotHealth, getSerialUnit } from '../../db/inventoryRepo';
import { listLineageRmaCasesInWindow } from '../../db/rmaRepo';
import { getSlotByPath } from '../../db/topoRepo';
import { createCryptoPrngPort, verifyEd25519 } from '../../platform/crypto';
import type { KvsSignerPort } from '../../platform/kvs';

export interface WhereIsSerialOutput {
  serial: string;
  state: string;
  location: string;
  sku: string;
  lot: {
    id: string;
    status: string;
    kOverN: string;
    ci95: string;
  };
  lineage: {
    id: string;
    generation: number;
    lemonLevel: number;
    rmaCases: Array<{ rmaId: string; state: string; openedAt: number; oemRmaRef: string | null }>;
  };
  bay?: {
    slotPath: string;
    bayState: string;
    headline?: string;
  };
  legs: Array<CustodyLegV1 | { marker: 'history sealed (exported)'; cageId: string; throughSeq: number; sealId: string }>;
  chain: {
    verifiedLegs: number;
    headSeq: number;
    signature: 'VALID' | 'UNSIGNED' | 'INVALID';
    keyId: string | null;
    pruned?: EpochSealRef[];
  };
}

/**
 * Traces GPU serial custody, lot health, RMA lineage, bay context, and verifies its current/last shard chain
 * (`04` §5.2 `where-is-serial`). Stage-B enforces cage browsability before returning data.
 */
export async function whereIsSerial(
  db: DbClient,
  params: {
    serial: string;
    assertCageBrowsable?: (cageId: string) => Promise<void>;
    nowDbMs?: number;
  },
): Promise<WhereIsSerialOutput> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const unit = await getSerialUnit(db, params.serial);
  if (!unit) {
    throw new HotswapError('E_NOT_FOUND', `Serial ${params.serial} not found`);
  }

  // Determine current or last cage for Stage-B authz (`04` §5.2)
  let currentCageId: string | undefined;
  let installedSlotPath: string | undefined;
  if (unit.location_ref.startsWith('slot:')) {
    installedSlotPath = unit.location_ref.slice(5);
    const slot = await getSlotByPath(db, installedSlotPath);
    if (slot) currentCageId = String(slot.home_cage_id);
  } else {
    const locMatch = /^(?:cage|bench|burnin|unknown):([^:]+)|^resv:([^:]+):/.exec(String(unit.location_ref));
    currentCageId = locMatch?.[1] ?? locMatch?.[2] ?? parseCageFromLastCustodyRef(unit.last_custody_ref);
  }

  if (params.assertCageBrowsable && currentCageId) {
    await params.assertCageBrowsable(currentCageId);
  }

  const [lotRow, lineageRows, rmaRows, allSerialLegs, signingKeys] = await Promise.all([
    getLotHealth(db, String(unit.sku_class), String(unit.lot_id)),
    db.query<{ lemon_level: number }>('SELECT lemon_level FROM lineage WHERE lineage_id = ? LIMIT 1', [
      unit.lineage_id,
    ]),
    listLineageRmaCasesInWindow(db, String(unit.lineage_id), 0, 50),
    listCanonicalLegsForSerial(db, String(unit.serial), 100),
    listSigningKeys(db, 'CUSTODY'),
  ]);

  const pubKeyMap = new Map(signingKeys.map((k) => [String(k.key_id), String(k.public_key_b64)]));

  // Verify the serial's current/last shard chain (seam-anchored if pruned)
  let headSeq = 0;
  let verifiedLegs = 0;
  let sigStatus: 'VALID' | 'UNSIGNED' | 'INVALID' = 'UNSIGNED';
  let sigKeyId: string | null = null;
  const prunedRefs: EpochSealRef[] = [];

  if (currentCageId) {
    const head = await getCageLedgerHead(db, currentCageId);
    if (head) {
      headSeq = Number(head.seq);
      sigKeyId = head.sig_key_id;
      const { legs: cageLegs } = await listAllCanonicalLegsForCage(db, currentCageId, head.pruned_through_seq, head.seq);
      const anchorSeal = head.pruned_seal_id ? await getCustodySeal(db, head.pruned_seal_id) : null;
      const verifyRes = verifyCageChain({
        head: {
          cageId: head.cage_id,
          seq: head.seq,
          headHash: head.head_hash,
          headIntentId: head.head_intent_id,
          prunedThroughSeq: head.pruned_through_seq,
          prunedAnchorHash: head.pruned_anchor_hash,
          prunedSealId: head.pruned_seal_id,
          signedRootB64: head.signed_root_b64,
          sigKeyId: head.sig_key_id,
        },
        legs: cageLegs,
        prunedSeal: anchorSeal,
        publicKeysById: pubKeyMap,
        verifyPort: { ed25519Verify: verifyEd25519 },
      });
      verifiedLegs = verifyRes.ok ? verifyRes.legsVerified : 0;
      if (!verifyRes.ok) {
        sigStatus = 'INVALID';
      } else {
        sigStatus =
          verifyRes.rootSignatureStatus === 'VALID'
            ? 'VALID'
            : verifyRes.rootSignatureStatus === 'INVALID'
              ? 'INVALID'
              : 'UNSIGNED';
      }

      if (head.pruned_through_seq > 0 && head.pruned_seal_id) {
        prunedRefs.push({
          cageId: head.cage_id,
          prunedThroughSeq: head.pruned_through_seq,
          sealId: head.pruned_seal_id,
        });
      }
    }
  }

  // Last <= 10 legs, prepending pruned marker if history was pruned (`04` §5.2)
  const lastTen: WhereIsSerialOutput['legs'] = allSerialLegs.slice(-10);
  if (prunedRefs.length > 0 && lastTen.length < 10) {
    lastTen.unshift({
      marker: 'history sealed (exported)',
      cageId: prunedRefs[0]!.cageId,
      throughSeq: prunedRefs[0]!.prunedThroughSeq,
      sealId: prunedRefs[0]!.sealId,
    });
  }

  let bay: WhereIsSerialOutput['bay'];
  if (installedSlotPath) {
    const slot = await getSlotByPath(db, installedSlotPath);
    if (slot) {
      const t0 = Math.max(nowDb - BAD_BAY_WINDOW_MS, Number(slot.bay_cleared_at));
      const slotEvs = await listSlotHwEventsInWindow(db, installedSlotPath, t0, nowDb);
      const bayEval = evaluateBadBay({
        slotPath: installedSlotPath,
        cooling: slot.cooling_class,
        currentBayState: slot.bay_state,
        bayClearedAtMs: Number(slot.bay_cleared_at),
        nowMs: nowDb,
        events: slotEvs.map((e) => ({
          serial: e.serial ? String(e.serial) : null,
          axis: e.fault_axis,
          signalCode: String(e.signal_code),
          observedAtMs: Number(e.observed_at),
        })),
      });
      bay = {
        slotPath: installedSlotPath,
        bayState: slot.bay_state,
        ...(bayEval.headline ? { headline: bayEval.headline } : {}),
      };
    }
  }

  return {
    serial: String(unit.serial),
    state: unit.state,
    location: String(unit.location_ref),
    sku: String(unit.sku_class),
    lot: {
      id: String(unit.lot_id),
      status: lotRow?.status ?? 'INSUFFICIENT_N',
      kOverN: `${lotRow?.k_fail ?? 0}/${lotRow?.n_eff ?? 0}`,
      ci95: lotRow
        ? `${formatPpmPercent(Number(lotRow.p_lo_ppm))}–${formatPpmPercent(Number(lotRow.p_hi_ppm))}`
        : 'n/a',
    },
    lineage: {
      id: String(unit.lineage_id),
      generation: Number(unit.generation),
      lemonLevel: Number(lineageRows[0]?.lemon_level ?? 0),
      rmaCases: rmaRows.map((r) => ({
        rmaId: String(r.rma_id),
        state: r.state,
        openedAt: Number(r.opened_at),
        oemRmaRef: r.oem_rma_ref ? String(r.oem_rma_ref) : null,
      })),
    },
    ...(bay ? { bay } : {}),
    legs: lastTen,
    chain: {
      verifiedLegs,
      headSeq,
      signature: sigStatus,
      keyId: sigKeyId,
      ...(prunedRefs.length > 0 ? { pruned: prunedRefs } : {}),
    },
  };
}

/**
 * Creates and persists a signed `EPOCH` seal covering `(lastSealedTo, head.seq]` for a cage (`02` §3.5 C2-P2).
 */
export async function createEpochSealForCage(
  db: DbClient,
  signer: KvsSignerPort,
  params: {
    cageId: string;
    prng?: PrngPort;
    demoBatchId?: string | null;
    nowDbMs?: number;
  },
): Promise<CustodySealV1 | null> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = params.prng ?? createCryptoPrngPort();
  const head = await getCageLedgerHead(db, params.cageId);
  if (!head || head.seq === 0) return null;

  const prevSealRows = await db.query<{ max_to: number }>(
    "SELECT COALESCE(MAX(to_seq), 0) AS max_to FROM custody_seal WHERE cage_id = ? AND kind = 'EPOCH'",
    [params.cageId],
  );
  const lastSealedTo = Math.max(Number(prevSealRows[0]?.max_to ?? 0), head.pruned_through_seq);
  if (lastSealedTo >= head.seq) return null;

  const { legs } = await listAllCanonicalLegsForCage(db, params.cageId, lastSealedTo, head.seq);
  if (legs.length === 0) return null;

  // `prepareEpochSeal` and `P-PRUNE` G1 treat `fromSeq` as exclusive lower bound `(fromSeq, toSeq]` (`02` §3.5)
  const fromSeq = lastSealedTo;
  const toSeq = head.seq;
  const prepared = prepareEpochSeal({
    cageId: params.cageId,
    fromSeq,
    toSeq,
    legs,
  });

  const signed = await signer.signCustodySealPayload(prepared.signPayload);
  if (!signed) {
    throw new HotswapError('E_NOT_CONFIGURED', 'Custody Ed25519 signing key not configured in KVS');
  }

  const seal: CustodySealV1 = {
    sealId: generateUlid({ nowMs: () => nowDb }, prng),
    cageId: params.cageId,
    kind: 'EPOCH',
    serial: null,
    fromSeq,
    toSeq,
    legCount: prepared.legCount,
    merkleRoot: prepared.merkleRoot,
    toHeadHash: prepared.toHeadHash,
    toHeadIntentId: prepared.toHeadIntentId,
    epochRefs: null,
    sigB64: signed.signatureB64,
    sigKeyId: signed.keyId,
    sealedAt: nowDb,
    exportedAt: 0,
    exportSha256: null,
  };

  await insertCustodySeal(db, seal, params.demoBatchId ?? null);
  return seal;
}

/**
 * Produces a downloadable sealed custody export bundle for offline `netbox-sync-agent verify-chain`
 * and marks covered `EPOCH` seals as exported (`exported_at`, `export_sha256`, `02` §3.5).
 */
export async function exportSealedCustodyBundle(
  db: DbClient,
  params: { cageId: string; fromSeq?: number; nowDbMs?: number },
): Promise<{
  exportSha256: string;
  bundleJson: string;
  sealsMarked: string[];
}> {
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const head = await getCageLedgerHead(db, params.cageId);
  if (!head) throw new HotswapError('E_NOT_FOUND', `Cage ledger head ${params.cageId} not found`);

  const startAfter = Math.max(params.fromSeq ? params.fromSeq - 1 : 0, head.pruned_through_seq);
  const [legsRes, sealRows, pubKeys] = await Promise.all([
    listAllCanonicalLegsForCage(db, params.cageId, startAfter, head.seq),
    db.queryLimited<{ seal_id: string }>(
      "SELECT seal_id FROM custody_seal WHERE cage_id = ? AND kind = 'EPOCH' AND to_seq > ? ORDER BY from_seq ASC LIMIT ?",
      [params.cageId, startAfter],
      500,
    ),
    listSigningKeys(db, 'CUSTODY'),
  ]);
  const legs = legsRes.legs;

  const seals: CustodySealV1[] = [];
  for (const r of sealRows) {
    const s = await getCustodySeal(db, String(r.seal_id));
    if (s) seals.push(s);
  }

  const bundleObj = {
    v: 1,
    cageId: params.cageId,
    exportedAt: nowDb,
    head: {
      seq: head.seq,
      headHash: head.head_hash,
      headIntentId: head.head_intent_id,
      prunedThroughSeq: head.pruned_through_seq,
      prunedAnchorHash: head.pruned_anchor_hash,
      prunedSealId: head.pruned_seal_id,
      signedRootB64: head.signed_root_b64,
      sigKeyId: head.sig_key_id,
    },
    publicKeys: pubKeys
      .map((k) => ({ keyId: String(k.key_id), pubkeyB64: String(k.public_key_b64), purpose: String(k.purpose) }))
      .sort((a, b) => compareAscii(a.keyId, b.keyId)),
    seals,
    legs,
  };

  const bundleJson = canonicalizeJson(bundleObj);
  const exportSha256 = sha256Hex(bundleJson);

  const sealsMarked: string[] = [];
  for (const s of seals) {
    await markSealExported(db, s.sealId, exportSha256, nowDb);
    sealsMarked.push(s.sealId);
  }

  return { exportSha256, bundleJson, sealsMarked };
}
