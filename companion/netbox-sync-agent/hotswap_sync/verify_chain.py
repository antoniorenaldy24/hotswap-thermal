"""Offline single & stitched multi-export custody chain verifier (`02` §3.5, `04` §5.10, C2-P6, T-CLI-11).

Verifies:
- `LP(channel)` included in every recomputed leg `entryHash` (`B8`)
- Double-entry conservation (`Σδ = 0` per block and per serial)
- Strict sequential `(seq, leg)`, `prevHash`, and `prevIntentId`
- Every `EPOCH` seal's domain-separated Merkle root & Ed25519 signature
- Seam continuity across stitched exports (`seal_k.toHeadHash == first_leg(k+1).prevHash` and `toHeadIntentId`) -> exit 4 on gap/mismatch
- Witness monotonicity against local `AgentState` -> exit 6 on fork/rollback alarm
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

from .config import AgentState
from .crypto import (
    build_epoch_seal_sign_payload,
    build_root_sign_payload,
    compute_genesis_head_hash,
    compute_leg_entry_hash,
    compute_merkle_root,
    verify_ed25519,
)
from .models import (
    CliError,
    CustodyLegV1,
    CustodySealV1,
    ExitCode,
    SealedExportBundleV1,
)


@dataclass
class VerifyChainSummary:
    cage_id: str
    exports_verified: int
    blocks_verified: int
    legs_verified: int
    seals_verified: int
    seams_verified: int
    head_seq: int
    head_hash: str
    root_signature_status: str
    warnings: list[str] = field(default_factory=list)


def load_export_bundle(path: Path) -> SealedExportBundleV1:
    """Loads either a direct `SealedExportBundleV1` JSON or an `exportCustodyBundle` `{bundleJson}` wrapper."""
    if not path.exists():
        raise CliError(ExitCode.CONFIG_ERROR, f"Export file not found: {path}")
    try:
        raw: Any = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and isinstance(raw.get("bundleJson"), str):
            raw = json.loads(raw["bundleJson"])
        return SealedExportBundleV1.model_validate(raw)
    except CliError:
        raise
    except Exception as exc:
        raise CliError(ExitCode.CONFIG_ERROR, f"Invalid custody export JSON at {path}: {exc}") from exc


def _verify_epoch_seal(
    seal: CustodySealV1,
    all_legs_by_seq: Mapping[int, list[CustodyLegV1]],
    pubkeys: Mapping[str, str],
    *,
    require_legs_present: bool,
) -> None:
    if seal.kind != "EPOCH":
        return
    if not seal.cageId or not seal.toHeadHash or not seal.toHeadIntentId:
        raise CliError(ExitCode.SIG_INVALID, f"EPOCH seal {seal.sealId} missing required anchor fields")
    pub = pubkeys.get(seal.sigKeyId)
    if not pub:
        raise CliError(
            ExitCode.SIG_INVALID,
            f"EPOCH seal {seal.sealId} signed by untrusted/unknown keyId {seal.sigKeyId}",
        )
    msg = build_epoch_seal_sign_payload(
        cage_id=seal.cageId,
        from_seq=seal.fromSeq,
        to_seq=seal.toSeq,
        merkle_root=seal.merkleRoot,
        to_head_hash=seal.toHeadHash,
        to_head_intent_id=seal.toHeadIntentId,
    )
    if not verify_ed25519(pub, msg, seal.sigB64):
        raise CliError(ExitCode.SIG_INVALID, f"Invalid Ed25519 signature on EPOCH seal {seal.sealId}")

    covered_legs: list[CustodyLegV1] = []
    missing_seqs: list[int] = []
    for seq in range(seal.fromSeq + 1, seal.toSeq + 1):
        blk = all_legs_by_seq.get(seq)
        if not blk:
            missing_seqs.append(seq)
        else:
            covered_legs.extend(blk)

    if missing_seqs:
        if require_legs_present:
            raise CliError(
                ExitCode.SIG_INVALID,
                f"EPOCH seal {seal.sealId} ({seal.fromSeq}, {seal.toSeq}] missing blocks {missing_seqs[:5]}",
            )
        return

    covered_legs.sort(key=lambda l: (l.seq, l.leg))
    if len(covered_legs) != seal.legCount:
        raise CliError(
            ExitCode.SIG_INVALID,
            f"EPOCH seal {seal.sealId} legCount mismatch: expected {seal.legCount}, found {len(covered_legs)}",
        )
    computed_root = compute_merkle_root([l.entryHash for l in covered_legs])
    if computed_root != seal.merkleRoot:
        raise CliError(
            ExitCode.SIG_INVALID,
            f"EPOCH seal {seal.sealId} Merkle root mismatch: computed {computed_root}, seal has {seal.merkleRoot}",
        )
    last_leg = covered_legs[-1]
    if last_leg.entryHash != seal.toHeadHash or last_leg.intentId != seal.toHeadIntentId:
        raise CliError(
            ExitCode.SIG_INVALID,
            f"EPOCH seal {seal.sealId} terminal head mismatch against leg seq={last_leg.seq}",
        )


def _verify_block_sequence(
    cage_id: str,
    legs: Sequence[CustodyLegV1],
    start_seq: int,
    end_seq: int,
    initial_hash: str,
    initial_prev_intent: str | None,
) -> tuple[str, str | None, int, int, dict[int, list[CustodyLegV1]]]:
    by_seq: dict[int, list[CustodyLegV1]] = {}
    for leg in sorted(legs, key=lambda l: (l.seq, l.leg)):
        by_seq.setdefault(leg.seq, []).append(leg)

    running_hash = initial_hash
    last_intent = initial_prev_intent
    legs_verified = 0
    blocks_verified = 0

    for seq in range(start_seq, end_seq + 1):
        block = by_seq.get(seq)
        if not block:
            raise CliError(ExitCode.SIG_INVALID, f"Chain break on cage {cage_id}: missing block seq={seq}")

        first = block[0]
        if first.prevIntentId != last_intent:
            raise CliError(
                ExitCode.SIG_INVALID,
                f"Seam/intent break at seq={seq}: expected prevIntentId={last_intent}, got {first.prevIntentId}",
            )

        block_intent = first.intentId
        block_delta = 0
        serial_delta: dict[str, int] = {}

        for expected_idx, leg in enumerate(block):
            if leg.cageId != cage_id:
                raise CliError(ExitCode.SIG_INVALID, f"Wrong cageId {leg.cageId} inside {cage_id} export")
            if leg.leg != expected_idx:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"Non-contiguous leg index at seq={seq}: expected {expected_idx}, got {leg.leg}",
                )
            if leg.intentId != block_intent:
                raise CliError(ExitCode.SIG_INVALID, f"Mixed intentId inside block seq={seq}")
            if leg.prevHash != running_hash:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"prevHash mismatch at seq={seq} leg={leg.leg}: expected {running_hash[:12]}, got {leg.prevHash[:12]}",
                )
            recomputed = compute_leg_entry_hash(leg.model_dump())
            if recomputed != leg.entryHash:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"entryHash mismatch at seq={seq} leg={leg.leg} (possible field or LP(channel) tamper)",
                )
            block_delta += leg.delta
            serial_delta[leg.serial] = serial_delta.get(leg.serial, 0) + leg.delta
            running_hash = leg.entryHash
            legs_verified += 1

        if block_delta != 0:
            raise CliError(ExitCode.SIG_INVALID, f"Double-entry violation at seq={seq}: Σδ={block_delta}")
        for sn, ssum in serial_delta.items():
            if ssum != 0:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"Double-entry violation at seq={seq} for serial: Σδ={ssum}",
                )

        last_intent = block_intent
        blocks_verified += 1

    return running_hash, last_intent, blocks_verified, legs_verified, by_seq


def verify_stitched_exports(
    bundles: Sequence[SealedExportBundleV1],
    *,
    pinned_pubkeys: Mapping[str, str] | None = None,
    state: AgentState | None = None,
    allow_unsigned: bool = False,
) -> VerifyChainSummary:
    """Verifies one or more stitched sealed custody exports for a single cage (`C2-P6`, `T-CLI-11`)."""
    if not bundles:
        raise CliError(ExitCode.CONFIG_ERROR, "At least one custody export file is required")

    cage_ids = {b.cageId for b in bundles}
    if len(cage_ids) != 1:
        raise CliError(
            ExitCode.SIG_INVALID,
            f"Stitched verify-chain requires exports for a single cage; found {sorted(cage_ids)}",
        )
    cage_id = next(iter(cage_ids))

    # Build trusted public key dictionary: if pinned keys are provided, trust ONLY pinned keys!
    if pinned_pubkeys:
        pubkeys: dict[str, str] = dict(pinned_pubkeys)
    else:
        pubkeys = {}
        for b in bundles:
            for pk in b.publicKeys:
                if pk.keyId in pubkeys and pubkeys[pk.keyId] != pk.pubkeyB64:
                    raise CliError(
                        ExitCode.SIG_INVALID,
                        f"Conflicting public key material for keyId {pk.keyId} across stitched exports",
                    )
                pubkeys[pk.keyId] = pk.pubkeyB64

    # Sort exports chronologically by starting seq (lowest leg seq or prunedThroughSeq+1), then head.seq
    def _sort_key(b: SealedExportBundleV1) -> tuple[int, int]:
        min_leg_seq = min((l.seq for l in b.legs), default=b.head.prunedThroughSeq + 1)
        return (min_leg_seq, b.head.seq)

    ordered = sorted(bundles, key=_sort_key)

    # Index all EPOCH seals across all exports by sealId and by toSeq, rejecting conflicting definitions
    seals_by_id: dict[str, CustodySealV1] = {}
    seals_by_to_seq: dict[int, CustodySealV1] = {}
    for b in ordered:
        for s in b.seals:
            if s.kind == "EPOCH":
                existing_id = seals_by_id.get(s.sealId)
                if existing_id is not None and (
                    existing_id.fromSeq != s.fromSeq
                    or existing_id.toSeq != s.toSeq
                    or existing_id.merkleRoot != s.merkleRoot
                    or existing_id.toHeadHash != s.toHeadHash
                    or existing_id.toHeadIntentId != s.toHeadIntentId
                    or existing_id.sigB64 != s.sigB64
                    or existing_id.sigKeyId != s.sigKeyId
                ):
                    raise CliError(
                        ExitCode.SIG_INVALID,
                        f"Conflicting EPOCH seal definition for sealId={s.sealId} across stitched exports",
                    )
                existing_to = seals_by_to_seq.get(s.toSeq)
                if existing_to is not None and (
                    existing_to.toHeadHash != s.toHeadHash
                    or existing_to.toHeadIntentId != s.toHeadIntentId
                    or (existing_to.fromSeq == s.fromSeq and existing_to.merkleRoot != s.merkleRoot)
                ):
                    raise CliError(
                        ExitCode.SIG_INVALID,
                        f"Conflicting EPOCH seal at toSeq={s.toSeq} across stitched exports",
                    )
                seals_by_id[s.sealId] = s
                seals_by_to_seq[s.toSeq] = s

    total_blocks = 0
    total_legs = 0
    total_seals_verified = 0
    total_seams_verified = 0
    verified_seal_ids: set[str] = set()
    all_legs_by_seq: dict[int, list[CustodyLegV1]] = {}
    prev_bundle_end_seq: int | None = None
    prev_bundle_end_hash: str | None = None
    prev_bundle_end_intent: str | None = None
    root_sig_status = "UNSIGNED"
    warnings: list[str] = []

    for idx, bundle in enumerate(ordered):
        head = bundle.head
        start_seq = head.prunedThroughSeq + 1

        if idx == 0:
            if head.prunedThroughSeq > 0:
                anchor_seal = (
                    seals_by_id.get(head.prunedSealId) if head.prunedSealId else None
                ) or seals_by_to_seq.get(head.prunedThroughSeq)
                if anchor_seal is None:
                    raise CliError(
                        ExitCode.SIG_INVALID,
                        f"Export starts after prune (seq>{head.prunedThroughSeq}) without matching EPOCH anchor seal",
                    )
                if (
                    anchor_seal.toSeq != head.prunedThroughSeq
                    or anchor_seal.toHeadHash != head.prunedAnchorHash
                    or not anchor_seal.toHeadIntentId
                ):
                    raise CliError(
                        ExitCode.SIG_INVALID,
                        f"Prune anchor mismatch against EPOCH seal {anchor_seal.sealId}",
                    )
                _verify_epoch_seal(anchor_seal, all_legs_by_seq, pubkeys, require_legs_present=False)
                if anchor_seal.sealId not in verified_seal_ids:
                    verified_seal_ids.add(anchor_seal.sealId)
                    total_seals_verified += 1
                running_hash = anchor_seal.toHeadHash
                expected_prev_intent = anchor_seal.toHeadIntentId
            else:
                running_hash = compute_genesis_head_hash(cage_id)
                expected_prev_intent = None
        else:
            # Stitched export k+1: MUST link with ZERO unverified block gap!
            assert prev_bundle_end_seq is not None and prev_bundle_end_hash is not None
            first_leg = min(bundle.legs, key=lambda l: (l.seq, l.leg), default=None)
            if first_leg is None:
                raise CliError(ExitCode.SIG_INVALID, f"Stitched export #{idx + 1} contains no legs")

            # Strict gap check: next export MUST start at or before prev_bundle_end_seq + 1 (no missing middle exports!)
            if first_leg.seq > prev_bundle_end_seq + 1:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"Seam gap between stitched exports: prior ended at seq={prev_bundle_end_seq}, next starts at seq={first_leg.seq} (missing blocks {prev_bundle_end_seq + 1}..{first_leg.seq - 1})",
                )

            seam_seq = head.prunedThroughSeq if head.prunedThroughSeq > 0 else first_leg.seq - 1
            if seam_seq > prev_bundle_end_seq:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"Seam gap between stitched exports: seam seq={seam_seq} > prior verified seq={prev_bundle_end_seq}",
                )

            seam_seal = (
                seals_by_id.get(head.prunedSealId) if head.prunedSealId else None
            ) or seals_by_to_seq.get(seam_seq)
            if seam_seal is None:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"Stitched export seam at seq={seam_seq} requires a signed EPOCH seal",
                )
            # Every leg covered by `seam_seal` MUST already have been verified in prior exports
            _verify_epoch_seal(seam_seal, all_legs_by_seq, pubkeys, require_legs_present=True)
            if seam_seal.sealId not in verified_seal_ids:
                verified_seal_ids.add(seam_seal.sealId)
                total_seals_verified += 1

            # Assert exact cryptographic seam continuity: seal_k.toHeadHash == first_leg(k+1).prevHash
            if first_leg.seq != seam_seal.toSeq + 1:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"Seam sequence break: seal {seam_seal.sealId} ends at seq={seam_seal.toSeq}, next export starts at seq={first_leg.seq}",
                )
            if first_leg.prevHash != seam_seal.toHeadHash:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"Seam hash mismatch at seq={first_leg.seq}: first leg prevHash != seal {seam_seal.sealId} toHeadHash",
                )
            if first_leg.prevIntentId != seam_seal.toHeadIntentId:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"Seam intent mismatch at seq={first_leg.seq}: first leg prevIntentId != seal {seam_seal.sealId} toHeadIntentId",
                )
            if head.prunedThroughSeq > 0 and head.prunedAnchorHash != seam_seal.toHeadHash:
                raise CliError(
                    ExitCode.SIG_INVALID,
                    f"Export #{idx + 1} prunedAnchorHash disagrees with stitched EPOCH seal {seam_seal.sealId}",
                )

            running_hash = seam_seal.toHeadHash
            expected_prev_intent = seam_seal.toHeadIntentId
            start_seq = first_leg.seq
            total_seams_verified += 1

        if head.seq >= start_seq:
            end_hash, end_intent, _blks, _lgs, by_seq = _verify_block_sequence(
                cage_id,
                bundle.legs,
                start_seq,
                head.seq,
                running_hash,
                expected_prev_intent,
            )
            for seq_no, seq_legs in by_seq.items():
                existing_legs = all_legs_by_seq.get(seq_no)
                if existing_legs is not None:
                    # Overlapping block across exports: MUST be byte-for-byte identical, else FORK_ROLLBACK_ALARM (exit 6)!
                    if len(existing_legs) != len(seq_legs) or any(
                        e_leg.leg != n_leg.leg or e_leg.entryHash != n_leg.entryHash
                        for e_leg, n_leg in zip(existing_legs, seq_legs)
                    ):
                        raise CliError(
                            ExitCode.FORK_ROLLBACK_ALARM,
                            f"Fork detected on overlapping block seq={seq_no} across stitched exports for cage {cage_id}",
                        )
                else:
                    all_legs_by_seq[seq_no] = seq_legs
                    total_blocks += 1
                    total_legs += len(seq_legs)
        else:
            end_hash = running_hash
            end_intent = expected_prev_intent

        if end_hash != head.headHash:
            raise CliError(
                ExitCode.SIG_INVALID,
                f"Export #{idx + 1} headHash mismatch: computed {end_hash[:12]}, head has {head.headHash[:12]}",
            )
        if head.seq > 0 and end_intent != head.headIntentId:
            raise CliError(
                ExitCode.SIG_INVALID,
                f"Export #{idx + 1} headIntentId mismatch: expected {end_intent}, head has {head.headIntentId}",
            )

        # Verify Ed25519 root signature on this export's head
        if head.seq > 0:
            if head.signedRootB64 and head.sigKeyId:
                pub = pubkeys.get(head.sigKeyId)
                root_msg = build_root_sign_payload(cage_id, head.seq, head.headHash, head.headIntentId or "")
                if not pub or not verify_ed25519(pub, root_msg, head.signedRootB64):
                    raise CliError(
                        ExitCode.SIG_INVALID,
                        f"Invalid Ed25519 root signature on cage {cage_id} seq={head.seq} (keyId={head.sigKeyId})",
                    )
                root_sig_status = "VALID"
            else:
                if pinned_pubkeys and not allow_unsigned:
                    raise CliError(
                        ExitCode.SIG_INVALID,
                        f"Refusing UNSIGNED root head on cage {cage_id} seq={head.seq} while --pubkey is pinned (pass --allow-unsigned to permit outage mode)",
                    )
                root_sig_status = "UNSIGNED"
                warnings.append(f"Export #{idx + 1} head seq={head.seq} is UNSIGNED")

        # Verify every EPOCH seal shipped inside this export (including full Merkle root over covered legs!)
        for seal in bundle.seals:
            if seal.kind == "EPOCH" and seal.sealId not in verified_seal_ids:
                require_legs = seal.fromSeq >= head.prunedThroughSeq and seal.toSeq <= head.seq
                _verify_epoch_seal(seal, all_legs_by_seq, pubkeys, require_legs_present=require_legs)
                verified_seal_ids.add(seal.sealId)
                total_seals_verified += 1

        prev_bundle_end_seq = head.seq
        prev_bundle_end_hash = head.headHash
        prev_bundle_end_intent = head.headIntentId

    final_head = ordered[-1].head
    if state is not None and root_sig_status == "VALID" and final_head.signedRootB64:
        state.check_and_record_witness(
            cage_id,
            final_head.seq,
            final_head.headHash,
            final_head.signedRootB64,
        )
        state.save()

    return VerifyChainSummary(
        cage_id=cage_id,
        exports_verified=len(ordered),
        blocks_verified=total_blocks,
        legs_verified=total_legs,
        seals_verified=total_seals_verified,
        seams_verified=total_seams_verified,
        head_seq=final_head.seq,
        head_hash=final_head.headHash,
        root_signature_status=root_sig_status,
        warnings=warnings,
    )
