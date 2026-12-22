"""Wave P1 CLI Hardening Tests (AGY-C B2 daemon loop + AGY-C B3 verify-chain unsigned fail-closed)."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from nacl.signing import SigningKey
from typer.testing import CliRunner

from hotswap_sync.cli import app
from hotswap_sync.config import AgentConfig, AgentState
from hotswap_sync.crypto import (
    ED25519_SPKI_PREFIX,
    build_root_sign_payload,
    compute_genesis_head_hash,
    compute_leg_entry_hash,
    to_base64url,
)
from hotswap_sync.models import (
    CliError,
    CustodyLegV1,
    ExitCode,
    ExportedHeadV1,
    ExportedPublicKey,
    SealedExportBundleV1,
)
from hotswap_sync.verify_chain import verify_stitched_exports


def _gen_ed25519_pair() -> tuple[SigningKey, str]:
    sk = SigningKey.generate()
    spki = ED25519_SPKI_PREFIX + bytes(sk.verify_key)
    return sk, to_base64url(spki)


def _sign_b64(sk: SigningKey, payload: bytes) -> str:
    return to_base64url(sk.sign(payload).signature)


def _make_bundle(*, signed: bool) -> tuple[SealedExportBundleV1, str, str]:
    sk, pub_b64 = _gen_ed25519_pair()
    cage_id = "SPC-A"
    intent_id = "01HSWP1TESTINTENT000000001"
    prev_hash = compute_genesis_head_hash(cage_id)
    leg0_dict = {
        "cageId": cage_id,
        "seq": 1,
        "leg": 0,
        "intentId": intent_id,
        "prevIntentId": None,
        "serial": "DEMO-H200-00001",
        "locRef": "external:genesis",
        "delta": -1,
        "eventType": "GENESIS",
        "channel": "UI",
        "serialVersion": 1,
        "actorAaid": "acc-admin",
        "issueKey": None,
        "waveId": None,
        "prevHash": prev_hash,
        "createdAt": 1_797_700_000_000,
    }
    hash0 = compute_leg_entry_hash(leg0_dict)
    leg0 = CustodyLegV1(**leg0_dict, entryHash=hash0)

    leg1_dict = {
        "cageId": cage_id,
        "seq": 1,
        "leg": 1,
        "intentId": intent_id,
        "prevIntentId": None,
        "serial": "DEMO-H200-00001",
        "locRef": "cage:SPC-A",
        "delta": 1,
        "eventType": "GENESIS",
        "channel": "UI",
        "serialVersion": 1,
        "actorAaid": "acc-admin",
        "issueKey": None,
        "waveId": None,
        "prevHash": hash0,
        "createdAt": 1_797_700_000_000,
    }
    entry_hash = compute_leg_entry_hash(leg1_dict)
    leg1 = CustodyLegV1(**leg1_dict, entryHash=entry_hash)

    key_id = "cus-p1-test"
    sig_b64 = (
        _sign_b64(sk, build_root_sign_payload(cage_id, 1, entry_hash, intent_id))
        if signed
        else None
    )
    bundle = SealedExportBundleV1(
        v=1,
        cageId=cage_id,
        exportedAt=1_797_700_000_000,
        head=ExportedHeadV1(
            seq=1,
            headHash=entry_hash,
            headIntentId=intent_id,
            signedRootB64=sig_b64,
            sigKeyId=key_id if signed else None,
            prunedThroughSeq=0,
            prunedAnchorHash=None,
            prunedSealId=None,
        ),
        publicKeys=[ExportedPublicKey(keyId=key_id, purpose="CUSTODY", pubkeyB64=pub_b64)],
        seals=[],
        legs=[leg0, leg1],
    )
    return bundle, key_id, pub_b64


def test_p1_daemon_runs_apply_and_ack_for_jira_properties_transport(tmp_path: Path) -> None:
    """AGY-C B2: daemon --iterations 1 MUST execute apply_deltas and send_signed_ack on jira-properties."""
    cfg_path = tmp_path / "config.yaml"
    cfg_path.write_text("transport: jira-properties\n", encoding="utf-8")
    state_file = tmp_path / "state.json"

    fake_cfg = AgentConfig(
        transport="jira-properties",
        state_path=str(state_file),
    )
    fake_bundle = SimpleNamespace(issue_key="OPS-10", cage_id="SPC-A", deltas=[{"deltaId": "d1"}])
    fake_outcome = SimpleNamespace(
        results=[{"deltaId": "d1", "status": "ACKED"}],
        applied_count=1,
        idempotent_count=0,
        conflict_count=0,
    )

    runner = CliRunner()
    with (
        patch("hotswap_sync.cli.load_config", return_value=fake_cfg),
        patch("hotswap_sync.cli.pull_pending_bundles", return_value=[fake_bundle]) as m_pull,
        patch("hotswap_sync.cli.apply_deltas", return_value=fake_outcome) as m_apply,
        patch("hotswap_sync.cli.send_signed_ack") as m_ack,
    ):
        result = runner.invoke(app, ["daemon", "--config", str(cfg_path), "--iterations", "1", "--interval", "0"])

    assert result.exit_code == 0, result.output
    assert m_pull.call_count == 1
    assert m_apply.call_count == 1
    assert m_ack.call_count == 1


def test_p1_verify_chain_rejects_unsigned_when_pubkey_pinned_and_never_writes_unsigned_witness(tmp_path: Path) -> None:
    """AGY-C B3: pinned --pubkey rejects UNSIGNED head with SIG_INVALID unless --allow-unsigned, and never saves unsigned witness."""
    unsigned_bundle, key_id, pub_b64 = _make_bundle(signed=False)
    state_path = tmp_path / "witness.json"
    state = AgentState.load(state_path)

    # 1. Fail closed when pinned pubkeys are provided and allow_unsigned is False
    with pytest.raises(CliError) as exc_info:
        verify_stitched_exports(
            [unsigned_bundle],
            pinned_pubkeys={key_id: pub_b64},
            state=state,
        )
    assert exc_info.value.code == ExitCode.SIG_INVALID
    assert not state_path.exists()

    # 2. With allow_unsigned=True, verification succeeds with UNSIGNED status, but witness state STILL refuses to persist unsigned head
    summary = verify_stitched_exports(
        [unsigned_bundle],
        pinned_pubkeys={key_id: pub_b64},
        state=state,
        allow_unsigned=True,
    )
    assert summary.root_signature_status == "UNSIGNED"
    assert not state_path.exists()

    # 3. Signed bundle verifies VALID and persists witness state cleanly
    signed_bundle, s_kid, s_pub = _make_bundle(signed=True)
    ok_summary = verify_stitched_exports(
        [signed_bundle],
        pinned_pubkeys={s_kid: s_pub},
        state=state,
    )
    assert ok_summary.root_signature_status == "VALID"
    assert state_path.exists()
    persisted = json.loads(state_path.read_text(encoding="utf-8"))
    assert persisted["witnessed"]["SPC-A"]["seq"] == 1
