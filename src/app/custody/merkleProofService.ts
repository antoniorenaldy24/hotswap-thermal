/**
 * Selective Disclosure via Merkle Inclusion Proof Service (`X8` `prove-serial`, `X3` OEM Dossier).
 *
 * Reveals ONLY the target serial's custody legs and their O(log N) Merkle sibling hashes against
 * the cage's Ed25519-signed EPOCH seal (or current live Merkle root + signed head if unsealed),
 * allowing an external agent or OEM vendor to verify membership offline without seeing any other serial.
 *
 * Honestly described as "Selective Disclosure via Merkle Inclusion Proof" (never "Zero-Knowledge").
 * Zero `asApp` imports (`INV-02` safe).
 */
import type { CustodyLegV1, CustodySealV1 } from '../../contracts/custody';
import { HotswapError } from '../../contracts/errors';
import { parseCageFromLastCustodyRef } from '../../core/custody/shardRouter';
import { buildEpochSealSignPayload, buildRootSignPayload } from '../../core/custodyCrypto';
import {
  computeMerkleRoot,
  generateMerkleProof,
  verifyMerkleProof,
  type MerkleProof,
} from '../../core/merkle';
import type { DbClient } from '../../db/client';
import {
  getCageLedgerHead,
  getCustodySeal,
  listAllCanonicalLegsForCage,
  listSigningKeys,
} from '../../db/custodyRepo';
import { getSerialUnit } from '../../db/inventoryRepo';
import { getSlotByPath } from '../../db/topoRepo';
import { verifyEd25519 } from '../../platform/crypto';

export interface SerialMerkleDisclosureProof {
  disclosureMode: 'SELECTIVE_DISCLOSURE_MERKLE_INCLUSION';
  honestyNote: string;
  serial: string;
  cageId: string;
  anchorKind: 'EPOCH_SEAL' | 'LIVE_HEAD';
  merkleRoot: string;
  totalCageLegsInRange: number;
  disclosedLegCount: number;
  omittedOtherSerialLegs: number;
  seal?: CustodySealV1;
  liveHead?: {
    seq: number;
    headHash: string;
    headIntentId: string | null;
    signedRootB64: string | null;
    sigKeyId: string | null;
  };
  publicKeySpkiB64Url: string | null;
  anchorSignatureStatus: 'VALID' | 'UNSIGNED' | 'INVALID';
  disclosedLegs: Array<{
    leg: CustodyLegV1;
    merkleProof: MerkleProof;
    verifiedLocally: boolean;
  }>;
  allProofsVerified: boolean;
}

export async function proveSerialSelectiveDisclosure(
  db: DbClient,
  params: {
    serial: string;
    cageId?: string;
    sealId?: string;
    assertCageBrowsable?: (cageId: string) => Promise<void>;
  },
): Promise<SerialMerkleDisclosureProof> {
  const unit = await getSerialUnit(db, params.serial);
  if (!unit) {
    throw new HotswapError('E_NOT_FOUND', `Serial ${params.serial} not found`);
  }

  let cageId = params.cageId;
  if (!cageId) {
    if (unit.location_ref.startsWith('slot:')) {
      const slot = await getSlotByPath(db, unit.location_ref.slice(5));
      if (slot) cageId = String(slot.home_cage_id);
    } else {
      const m = /^(?:cage|bench|burnin|unknown):([^:]+)|^resv:([^:]+):/.exec(String(unit.location_ref));
      cageId = m?.[1] ?? m?.[2] ?? parseCageFromLastCustodyRef(unit.last_custody_ref);
    }
  }
  if (!cageId) {
    throw new HotswapError('E_NOT_FOUND', `Could not resolve custody cage shard for serial ${params.serial}`);
  }

  if (params.assertCageBrowsable) {
    await params.assertCageBrowsable(cageId);
  }

  const head = await getCageLedgerHead(db, cageId);
  if (!head) {
    throw new HotswapError('E_NOT_FOUND', `Cage ledger head missing for ${cageId}`);
  }

  const signingKeys = await listSigningKeys(db, 'CUSTODY');
  const pubKeyMap = new Map(signingKeys.map((k) => [String(k.key_id), String(k.public_key_b64)]));

  // Choose explicit EPOCH seal if requested, else latest EPOCH seal covering retained legs, else live head
  let seal: CustodySealV1 | null = null;
  if (params.sealId) {
    seal = await getCustodySeal(db, params.sealId);
    if (!seal || seal.cageId !== cageId || seal.kind !== 'EPOCH') {
      throw new HotswapError('E_NOT_FOUND', `EPOCH seal ${params.sealId} not found for cage ${cageId}`);
    }
  } else {
    const latestSealRows = await db.query<{ seal_id: string }>(
      "SELECT seal_id FROM custody_seal WHERE cage_id = ? AND kind = 'EPOCH' AND to_seq > ? ORDER BY to_seq DESC LIMIT 1",
      [cageId, head.pruned_through_seq],
    );
    if (latestSealRows[0]?.seal_id) {
      seal = await getCustodySeal(db, String(latestSealRows[0].seal_id));
    }
  }

  const fromSeqExclusive = seal ? Math.max(seal.fromSeq, head.pruned_through_seq) : head.pruned_through_seq;
  const toSeqInclusive = seal ? seal.toSeq : head.seq;
  const { legs: allLegs } = await listAllCanonicalLegsForCage(db, cageId, fromSeqExclusive, toSeqInclusive);

  const leafHashes = allLegs.map((l) => l.entryHash);
  const computedRoot = computeMerkleRoot(leafHashes);

  const anchorKind: 'EPOCH_SEAL' | 'LIVE_HEAD' = seal && computedRoot === seal.merkleRoot ? 'EPOCH_SEAL' : 'LIVE_HEAD';
  const effectiveRoot = anchorKind === 'EPOCH_SEAL' && seal ? seal.merkleRoot : computedRoot;

  let publicKeySpkiB64Url: string | null = null;
  let anchorSignatureStatus: 'VALID' | 'UNSIGNED' | 'INVALID' = 'UNSIGNED';

  if (anchorKind === 'EPOCH_SEAL' && seal) {
    publicKeySpkiB64Url = pubKeyMap.get(seal.sigKeyId) ?? null;
    if (publicKeySpkiB64Url && seal.toHeadHash && seal.toHeadIntentId) {
      const msg = buildEpochSealSignPayload({
        cageId: seal.cageId,
        fromSeq: seal.fromSeq,
        toSeq: seal.toSeq,
        merkleRoot: seal.merkleRoot,
        toHeadHash: seal.toHeadHash,
        toHeadIntentId: seal.toHeadIntentId,
      });
      anchorSignatureStatus = verifyEd25519(publicKeySpkiB64Url, msg, seal.sigB64) ? 'VALID' : 'INVALID';
    } else {
      anchorSignatureStatus = 'INVALID';
    }
  } else if (head.signed_root_b64 && head.sig_key_id && head.head_intent_id) {
    publicKeySpkiB64Url = pubKeyMap.get(head.sig_key_id) ?? null;
    if (publicKeySpkiB64Url) {
      const msg = buildRootSignPayload({
        cageId: head.cage_id,
        seq: head.seq,
        headHash: head.head_hash,
        headIntentId: head.head_intent_id,
      });
      anchorSignatureStatus = verifyEd25519(publicKeySpkiB64Url, msg, head.signed_root_b64) ? 'VALID' : 'INVALID';
    } else {
      anchorSignatureStatus = 'INVALID';
    }
  }

  const disclosedLegs: SerialMerkleDisclosureProof['disclosedLegs'] = [];
  for (let idx = 0; idx < allLegs.length; idx++) {
    const leg = allLegs[idx]!;
    if (leg.serial !== params.serial) continue;
    const proof = generateMerkleProof(leafHashes, idx);
    const verifiedLocally = verifyMerkleProof(leg.entryHash, proof.steps, effectiveRoot);
    disclosedLegs.push({ leg, merkleProof: proof, verifiedLocally });
  }

  return {
    disclosureMode: 'SELECTIVE_DISCLOSURE_MERKLE_INCLUSION',
    honestyNote:
      'Selective disclosure via domain-separated SHA-256 Merkle inclusion proofs (0x00 leaf / 0x01 node); reveals only this serial while omitting all unrelated datacenter serials. Not a zero-knowledge proof.',
    serial: params.serial,
    cageId,
    anchorKind,
    merkleRoot: effectiveRoot,
    totalCageLegsInRange: allLegs.length,
    disclosedLegCount: disclosedLegs.length,
    omittedOtherSerialLegs: Math.max(0, allLegs.length - disclosedLegs.length),
    ...(anchorKind === 'EPOCH_SEAL' && seal
      ? { seal }
      : {
          liveHead: {
            seq: head.seq,
            headHash: head.head_hash,
            headIntentId: head.head_intent_id,
            signedRootB64: head.signed_root_b64,
            sigKeyId: head.sig_key_id,
          },
        }),
    publicKeySpkiB64Url,
    anchorSignatureStatus,
    disclosedLegs,
    allProofsVerified:
      disclosedLegs.length > 0 &&
      disclosedLegs.every((d) => d.verifiedLocally) &&
      anchorSignatureStatus !== 'INVALID',
  };
}
