"""Comprehensive WP-14 test suite (`T-CLI-01..12`, `T-JOB-03`, exit codes 0/2/3/4/5/6/7, security & LRU)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from nacl.signing import SigningKey
from typer.testing import CliRunner

from hotswap_sync.bridge_client import (
    TornReadError,
    apply_deltas,
    init_netbox_custom_fields,
    pull_pending_bundles,
    send_signed_ack,
    verify_and_assemble_patch_bundle,
)
from hotswap_sync.cli import app
from hotswap_sync.config import AgentConfig, AgentState, ForgeConfig, JiraConfig, NetboxConfig
from hotswap_sync.crypto import (
    ED25519_SPKI_PREFIX,
    build_epoch_seal_sign_payload,
    build_netbox_bundle_sign_payload,
    build_root_sign_payload,
    compute_genesis_head_hash,
    compute_leg_entry_hash,
    compute_merkle_root,
    redact_serials,
    sha256_hex,
    to_base64url,
)
from hotswap_sync.ingest import (
    parse_nvidia_smi_csv,
    push_snapshot_rows,
    tail_and_push_xid_stream,
)
from hotswap_sync.jcs import canonicalize_json
from hotswap_sync.models import (
    AckResultItem,
    CliError,
    ExitCode,
    HotswapDcimHeaderV1,
    HotswapDcimPatchPartV1,
    NetboxDeltaV1,
    SealedExportBundleV1,
)
from hotswap_sync.verify_chain import verify_stitched_exports


def _gen_ed25519_pair() -> tuple[SigningKey, str]:
    sk = SigningKey.generate()
    spki = ED25519_SPKI_PREFIX + bytes(sk.verify_key)
    return sk, to_base64url(spki)


def _sign_b64(sk: SigningKey, payload: bytes) -> str:
    return to_base64url(sk.sign(payload).signature)


def _sample_delta(
    delta_id: str = "01J000000000000000000DLT01",
    seq: int = 5,
    pre_serial: str | None = "SN-H100-OLD01",
    alt_serial: str | None = None,
    new_serial: str = "SN-H100-NEW02",
    target_id: int | None = 42,
) -> NetboxDeltaV1:
    return NetboxDeltaV1.model_validate(
        {
            "v": 1,
            "deltaId": delta_id,
            "cageId": "SPC-A",
            "custodySeq": seq,
            "slotPath": "H1.C1.R01.N01.G01",
            "origin": "CUSTODY",
            "target": {
                "kind": "MODULE",
                "id": target_id,
                "selector": {"device": "H1.C1.R01.N01", "module_bay": "GPU1"},
            },
            "precondition": {
                "serial": pre_serial,
                **({"altSerial": alt_serial} if alt_serial is not None else {}),
            },
            "request": {
                "method": "PATCH",
                "path": f"/api/dcim/modules/{target_id or 0}/",
                "body": {
                    "serial": new_serial,
                    "custom_fields": {
                        "hotswap_custody_seq": seq,
                        "hotswap_ref": f"SPC-A:{seq}",
                    },
                },
            },
        }
    )


def _make_signed_bridge_parts(
    sk: SigningKey,
    key_id: str,
    issue_key: str,
    deltas: list[NetboxDeltaV1],
    *,
    split_parts: int = 1,
) -> tuple[HotswapDcimHeaderV1, list[HotswapDcimPatchPartV1]]:
    wire_deltas = []
    for d in deltas:
        raw = d.model_dump()
        if raw["precondition"].get("altSerial") is None:
            raw["precondition"].pop("altSerial", None)
        if raw["target"]["selector"].get("inventory_item") is None:
            raw["target"]["selector"].pop("inventory_item", None)
        wire_deltas.append(raw)
    bundle_sha = sha256_hex(canonicalize_json(wire_deltas))
    sig = _sign_b64(sk, build_netbox_bundle_sign_payload(bundle_sha))
    chunks: list[list[NetboxDeltaV1]] = []
    per = max(1, (len(deltas) + split_parts - 1) // split_parts)
    for i in range(0, len(deltas), per):
        chunks.append(deltas[i : i + per])
    parts = [
        HotswapDcimPatchPartV1(
            v=1,
            part=idx,
            parts=len(chunks),
            issueKey=issue_key,
            cageId="SPC-A",
            deltas=ch,
            keyId=key_id,
            sig=sig,
        )
        for idx, ch in enumerate(chunks, start=1)
    ]
    header = HotswapDcimHeaderV1(
        v=1,
        ackState="PENDING",
        deltaSeq=max((d.custodySeq for d in deltas), default=0),
        cageId="SPC-A",
        pendingCount=len(deltas),
        bundleParts=len(parts),
        bundleSha256=bundle_sha,
        updatedAt=1_766_400_000_000,
    )
    return header, parts


def _build_chain_blocks(
    sk: SigningKey,
    key_id: str,
    cage_id: str,
    start_seq: int,
    count: int,
    initial_hash: str,
    initial_prev_intent: str | None,
    channel: str = "PORTAL",
) -> tuple[list[dict[str, Any]], str, str]:
    legs: list[dict[str, Any]] = []
    running_hash = initial_hash
    prev_intent = initial_prev_intent
    for offset in range(count):
        seq = start_seq + offset
        intent_id = f"01J0000000000000000INT{seq:04d}"
        serial = f"SN-H100-{seq:05d}"
        pairs = [(f"cage:{cage_id}", -1), (f"resv:{cage_id}:W1", 1)]
        for leg_idx, (loc_ref, delta) in enumerate(pairs):
            leg: dict[str, Any] = {
                "cageId": cage_id,
                "seq": seq,
                "leg": leg_idx,
                "intentId": intent_id,
                "prevIntentId": prev_intent if leg_idx == 0 else None,
                "serial": serial,
                "locRef": loc_ref,
                "delta": delta,
                "eventType": "RESERVE",
                "channel": channel,
                "serialVersion": seq,
                "actorAaid": "aaid-tech-1",
                "issueKey": "ITO-100",
                "waveId": "01J000000000000000000WAV01",
                "createdAt": 1_766_400_000_000 + seq * 1000,
                "prevHash": running_hash,
                "commitState": "COMMITTED",
            }
            leg["entryHash"] = compute_leg_entry_hash(leg)
            running_hash = leg["entryHash"]
            legs.append(leg)
        prev_intent = intent_id
    assert prev_intent is not None
    return legs, running_hash, prev_intent


def test_t_cli_01_and_t_job_03_signature_and_torn_read() -> None:
    sk, pub_b64 = _gen_ed25519_pair()
    d1 = _sample_delta("01J000000000000000000DLT01", seq=1)
    d2 = _sample_delta("01J000000000000000000DLT02", seq=2)
    header, parts = _make_signed_bridge_parts(sk, "brg-01", "ITO-90", [d1, d2], split_parts=2)

    # Valid multi-part signed bundle passes
    pulled = verify_and_assemble_patch_bundle(
        issue_key="ITO-90",
        header=header,
        parts=parts,
        bridge_pubkeys={"brg-01": pub_b64},
    )
    assert len(pulled.deltas) == 2

    # T-JOB-03: Torn read (header SHA disagrees with parts or missing part) raises TornReadError (exit 7)
    bad_header = header.model_copy(update={"bundleSha256": "0" * 64})
    with pytest.raises(TornReadError) as exc_torn:
        verify_and_assemble_patch_bundle(
            issue_key="ITO-90",
            header=bad_header,
            parts=parts,
            bridge_pubkeys={"brg-01": pub_b64},
        )
    assert exc_torn.value.code == ExitCode.TRANSPORT_ERROR

    # T-CLI-01: Invalid signature or untrusted keyId raises ExitCode.SIG_INVALID (exit 4)
    tampered_part = parts[0].model_copy(update={"sig": "A" * 86})
    with pytest.raises(CliError) as exc_sig:
        verify_and_assemble_patch_bundle(
            issue_key="ITO-90",
            header=header,
            parts=[tampered_part, parts[1]],
            bridge_pubkeys={"brg-01": pub_b64},
        )
    assert exc_sig.value.code == ExitCode.SIG_INVALID

    with pytest.raises(CliError) as exc_key:
        verify_and_assemble_patch_bundle(
            issue_key="ITO-90",
            header=header,
            parts=parts,
            bridge_pubkeys={"other-key": pub_b64},
        )
    assert exc_key.value.code == ExitCode.SIG_INVALID


def test_t_cli_02_03_12_apply_precondition_idempotent_and_alt_serial(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("TEST_NB_TOKEN", "nb-secret-token")
    cfg = AgentConfig(
        state_path=str(tmp_path / "state.json"),
        netbox=NetboxConfig(url="https://netbox.local", token_env="TEST_NB_TOKEN", target_kind="MODULE"),
    )
    state = AgentState.load(tmp_path / "state.json")

    nb_modules: dict[int, dict[str, Any]] = {
        42: {"id": 42, "serial": "SN-H100-ALT99"},  # Matches B5 altSerial!
        43: {"id": 43, "serial": "SN-H100-DONE1"},  # Already converged -> idempotent!
        44: {"id": 44, "serial": "SN-H100-WRONG"},  # Precondition conflict!
    }
    patch_calls: list[int] = []

    def nb_handler(req: httpx.Request) -> httpx.Response:
        for mid, obj in nb_modules.items():
            if req.url.path == f"/api/dcim/modules/{mid}/":
                if req.method == "GET":
                    return httpx.Response(200, json=obj)
                if req.method == "PATCH":
                    patch_calls.append(mid)
                    body = json.loads(req.content.decode("utf-8"))
                    obj["serial"] = body["serial"]
                    return httpx.Response(200, json=obj)
        return httpx.Response(404, json={})

    client = httpx.Client(transport=httpx.MockTransport(nb_handler))

    d_alt = _sample_delta(
        "01J000000000000000000DLT10",
        seq=10,
        pre_serial="SN-H100-OLD01",
        alt_serial="SN-H100-ALT99",
        new_serial="SN-H100-FINAL1",
        target_id=42,
    )
    d_idem = _sample_delta(
        "01J000000000000000000DLT11",
        seq=11,
        pre_serial="SN-H100-PREV1",
        new_serial="SN-H100-DONE1",
        target_id=43,
    )
    d_conflict = _sample_delta(
        "01J000000000000000000DLT12",
        seq=12,
        pre_serial="SN-H100-EXPECTED",
        new_serial="SN-H100-FINAL3",
        target_id=44,
    )

    # Dry run does zero PATCHes
    dry = apply_deltas(cfg, state, [d_alt, d_idem, d_conflict], execute=False, http_client=client)
    assert patch_calls == []
    assert dry.applied_count == 1
    assert dry.idempotent_count == 1
    assert dry.conflict_count == 1

    # Execute patches ONLY module 42 (via B5 altSerial), skips 43 idempotently, rejects 44 PRECONDITION_FAILED
    res = apply_deltas(cfg, state, [d_alt, d_idem, d_conflict], execute=True, http_client=client)
    assert patch_calls == [42]
    assert nb_modules[42]["serial"] == "SN-H100-FINAL1"
    by_id = {r.deltaId: r for r in res.results}
    assert by_id[d_alt.deltaId].outcome == "ACKED"
    assert by_id[d_idem.deltaId].outcome == "ACKED"
    assert by_id[d_conflict.deltaId].outcome == "REJECTED"
    assert by_id[d_conflict.deltaId].reason == "PRECONDITION_FAILED"

    # Re-apply d_alt is now idempotent (zero new PATCHes!)
    res2 = apply_deltas(cfg, state, [d_alt], execute=True, http_client=client)
    assert patch_calls == [42]
    assert res2.idempotent_count == 1
    assert state.has_applied_delta(d_alt.deltaId)


def test_t_cli_04_to_10_init_ack_backoff_mailbox_snapshots_xid_tail_and_lru(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("TEST_NB_TOKEN", "nb-secret")
    monkeypatch.setenv("TEST_HMAC_SECRET", "hmac-super-secret-32b")
    monkeypatch.setenv("TEST_JIRA_TOKEN", "jira-secret")

    cfg = AgentConfig(
        state_path=str(tmp_path / "state.json"),
        jira=JiraConfig(site="https://example.atlassian.net", email="ops@example.com", api_token_env="TEST_JIRA_TOKEN"),
        forge=ForgeConfig(
            ingest_url="https://wt.example/ingest",
            ack_url="https://wt.example/ack",
            hmac_key_id="hmac-01",
            hmac_secret_env="TEST_HMAC_SECRET",
        ),
        netbox=NetboxConfig(url="https://netbox.local", token_env="TEST_NB_TOKEN"),
    )

    # 1. `init` creates custom fields idempotently
    created_cf: list[str] = []

    def init_handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/api/status/":
            return httpx.Response(200, json={"netbox-version": "4.0"})
        if req.url.path == "/api/extras/custom-fields/" and req.method == "GET":
            return httpx.Response(200, json={"count": 0, "results": []})
        if req.url.path == "/api/extras/custom-fields/" and req.method == "POST":
            body = json.loads(req.content.decode("utf-8"))
            created_cf.append(body["name"])
            return httpx.Response(201, json=body)
        return httpx.Response(404)

    init_res = init_netbox_custom_fields(cfg, http_client=httpx.Client(transport=httpx.MockTransport(init_handler)))
    assert init_res["custom_fields"] == ["hotswap_custody_seq", "hotswap_ref"]
    assert created_cf == ["hotswap_custody_seq", "hotswap_ref"]

    # 2. ACK retries with exponential backoff on 503 busy -> succeeds on 3rd try
    state = AgentState.load(tmp_path / "state.json", max_lru=3)
    for i in range(5):
        state.mark_delta_applied(f"D{i}", i)
    assert list(state.applied_deltas.keys()) == ["D2", "D3", "D4"]  # Bounded LRU enforced!

    sleeps: list[float] = []
    ack_attempts = 0
    mailbox_puts: list[dict[str, Any]] = []

    def ack_handler(req: httpx.Request) -> httpx.Response:
        nonlocal ack_attempts
        if str(req.url) == "https://wt.example/ack":
            ack_attempts += 1
            if ack_attempts < 3:
                return httpx.Response(503, json={"status": "retry_later"})
            return httpx.Response(200, json={"status": "acked"})
        if req.method == "PUT" and "hotswap_dcim_ack" in req.url.path:
            mailbox_puts.append(json.loads(req.content.decode("utf-8")))
            return httpx.Response(204)
        return httpx.Response(404)

    ack_client = httpx.Client(transport=httpx.MockTransport(ack_handler))
    ack_item = AckResultItem(deltaId="01J000000000000000000DLT01", outcome="ACKED", appliedAt=1_766_400_000_000)
    ack_out = send_signed_ack(
        cfg,
        state,
        cage_id="SPC-A",
        results=[ack_item],
        http_client=ack_client,
        base_backoff_sec=2.0,
        sleep_fn=sleeps.append,
        now_sec_fn=lambda: 1_766_400_000,
    )
    assert ack_out["ok"] is True
    assert ack_attempts == 3
    assert sleeps == [2.0, 4.0]

    # Property mailbox fallback (F-S0-04)
    send_signed_ack(
        cfg,
        state,
        cage_id="SPC-A",
        results=[ack_item],
        mailbox_issue_key="ITO-90",
        use_mailbox=True,
        http_client=ack_client,
        now_sec_fn=lambda: 1_766_400_000,
    )
    assert len(mailbox_puts) == 1
    assert mailbox_puts[0]["signature"].startswith("v1=")

    # 3. Snapshot chunking + Telemetry nvidia-smi CSV + XID tail batching
    posted_ingest: list[dict[str, Any]] = []

    def ingest_handler(req: httpx.Request) -> httpx.Response:
        assert req.headers["X-Hotswap-Key-Id"] == "hmac-01"
        assert req.headers["X-Hotswap-Signature"].startswith("v1=")
        posted_ingest.append(json.loads(req.content.decode("utf-8")))
        return httpx.Response(202, json={"status": "accepted"})

    ingest_client = httpx.Client(transport=httpx.MockTransport(ingest_handler))
    csv_rows = parse_nvidia_smi_csv(
        "00000000:7B:00.0, SN-H100-7777, GPU-aaa\n00000000:1B:00.0, SN-H100-1111, GPU-bbb\n",
        host="node-03",
        pci_to_slot={"0000:7b:00.0": "H1.C2.R12.N03.G04", "0000:1b:00.0": "H1.C2.R12.N03.G01"},
    )
    snap_res = push_snapshot_rows(
        cfg,
        kind="TELEMETRY",
        rows=csv_rows,
        coverage=["node-03"],
        chunk_size=1,
        http_client=ingest_client,
        now_sec_fn=lambda: 1_766_400_000,
    )
    assert snap_res["chunks"] == 2
    assert [p["type"] for p in posted_ingest] == ["SNAPSHOT_BEGIN", "SNAPSHOT_CHUNK", "SNAPSHOT_CHUNK", "SNAPSHOT_COMMIT"]

    posted_ingest.clear()
    lines = [
        "[184221.402] NVRM: Xid (PCI:0000:7b:00): 79, GPU has fallen off the bus.",
        "unrelated kernel line ignored",
        "[184222.100] NVRM: Xid (PCI:0000:7b:00): 64, Failed to remap page.",
        "[184223.200] NVRM: Xid (PCI:0000:1b:00): 13, Graphics Exception",
    ]
    xid_res = tail_and_push_xid_stream(
        cfg,
        lines,
        host="node-03",
        batch_max=2,
        http_client=ingest_client,
        now_sec_fn=lambda: 1_766_400_000,
    )
    assert xid_res == {"batches_sent": 2, "events_sent": 3}
    assert posted_ingest[0]["events"][0]["xidCode"] == 79
    assert posted_ingest[0]["events"][0]["pciBusId"] == "0000:7b:00.0"

    # 4. Serial redaction default vs --verbose
    assert "[REDACTED-SERIAL]" in redact_serials("Applied SN-H100-99991 to bay", verbose=False)
    assert "SN-H100-99991" in redact_serials("Applied SN-H100-99991 to bay", verbose=True)


def test_t_cli_11_stitched_verify_chain_seam_tamper_and_fork_alarm(tmp_path: Path) -> None:
    sk, pub_b64 = _gen_ed25519_pair()
    cage = "SPC-A"
    genesis = compute_genesis_head_hash(cage)

    # Export 1: blocks 1..3 + EPOCH seal 1
    legs1, h3, i3 = _build_chain_blocks(sk, "cus-01", cage, 1, 3, genesis, None, channel="PORTAL")
    m1 = compute_merkle_root([l["entryHash"] for l in legs1])
    seal1_sig = _sign_b64(sk, build_epoch_seal_sign_payload(cage, 0, 3, m1, h3, i3))
    root1_sig = _sign_b64(sk, build_root_sign_payload(cage, 3, h3, i3))
    seal1 = {
        "sealId": "01J00000000000000000SEAL01",
        "cageId": cage,
        "kind": "EPOCH",
        "fromSeq": 0,
        "toSeq": 3,
        "legCount": len(legs1),
        "merkleRoot": m1,
        "toHeadHash": h3,
        "toHeadIntentId": i3,
        "sigB64": seal1_sig,
        "sigKeyId": "cus-01",
        "sealedAt": 1_766_400_100_000,
    }
    exp1 = SealedExportBundleV1.model_validate(
        {
            "v": 1,
            "cageId": cage,
            "exportedAt": 1_766_400_100_000,
            "head": {
                "seq": 3,
                "headHash": h3,
                "headIntentId": i3,
                "prunedThroughSeq": 0,
                "signedRootB64": root1_sig,
                "sigKeyId": "cus-01",
            },
            "publicKeys": [{"keyId": "cus-01", "pubkeyB64": pub_b64}],
            "seals": [seal1],
            "legs": legs1,
        }
    )

    # Export 2 (post-prune at seq 3): blocks 4..5 + EPOCH seal 2
    legs2, h5, i5 = _build_chain_blocks(sk, "cus-01", cage, 4, 2, h3, i3, channel="NOC_SIMULATED")
    m2 = compute_merkle_root([l["entryHash"] for l in legs2])
    seal2_sig = _sign_b64(sk, build_epoch_seal_sign_payload(cage, 3, 5, m2, h5, i5))
    root2_sig = _sign_b64(sk, build_root_sign_payload(cage, 5, h5, i5))
    seal2 = {
        "sealId": "01J00000000000000000SEAL02",
        "cageId": cage,
        "kind": "EPOCH",
        "fromSeq": 3,
        "toSeq": 5,
        "legCount": len(legs2),
        "merkleRoot": m2,
        "toHeadHash": h5,
        "toHeadIntentId": i5,
        "sigB64": seal2_sig,
        "sigKeyId": "cus-01",
        "sealedAt": 1_766_400_200_000,
    }
    exp2 = SealedExportBundleV1.model_validate(
        {
            "v": 1,
            "cageId": cage,
            "exportedAt": 1_766_400_200_000,
            "head": {
                "seq": 5,
                "headHash": h5,
                "headIntentId": i5,
                "prunedThroughSeq": 3,
                "prunedAnchorHash": h3,
                "prunedSealId": seal1["sealId"],
                "signedRootB64": root2_sig,
                "sigKeyId": "cus-01",
            },
            "publicKeys": [{"keyId": "cus-01", "pubkeyB64": pub_b64}],
            "seals": [seal2],
            "legs": legs2,
        }
    )

    state = AgentState.load(tmp_path / "witness.json")
    summary = verify_stitched_exports([exp2, exp1], pinned_pubkeys={"cus-01": pub_b64}, state=state)
    assert summary.exports_verified == 2
    assert summary.blocks_verified == 5
    assert summary.seams_verified == 1
    assert summary.seals_verified == 2
    assert summary.head_seq == 5
    assert summary.root_signature_status == "VALID"

    # Tamper LP(channel) on a single leg -> exit 4 (SIG_INVALID)
    tampered_legs2 = [l.model_copy() for l in exp2.legs]
    tampered_legs2[0] = tampered_legs2[0].model_copy(update={"channel": "PORTAL"})
    exp2_bad_chan = exp2.model_copy(update={"legs": tampered_legs2})
    with pytest.raises(CliError) as exc_ch:
        verify_stitched_exports([exp1, exp2_bad_chan], pinned_pubkeys={"cus-01": pub_b64})
    assert exc_ch.value.code == ExitCode.SIG_INVALID

    # Seam mismatch (prevHash altered on first leg of export 2) -> exit 4
    broken_seam_legs = [l.model_copy() for l in exp2.legs]
    broken_seam_legs[0] = broken_seam_legs[0].model_copy(update={"prevHash": "f" * 64})
    exp2_bad_seam = exp2.model_copy(update={"legs": broken_seam_legs})
    with pytest.raises(CliError) as exc_seam:
        verify_stitched_exports([exp1, exp2_bad_seam], pinned_pubkeys={"cus-01": pub_b64})
    assert exc_seam.value.code == ExitCode.SIG_INVALID

    # Witness rollback alarm (re-verifying older seq=3 after witnessing seq=5) -> exit 6!
    with pytest.raises(CliError) as exc_fork:
        verify_stitched_exports([exp1], pinned_pubkeys={"cus-01": pub_b64}, state=state)
    assert exc_fork.value.code == ExitCode.FORK_ROLLBACK_ALARM

    # Typer CLI invocation end-to-end exit code check (0 on stitched valid, 4 on seam tamper, 6 on rollback)
    f1 = tmp_path / "a.json"
    f2 = tmp_path / "b.json"
    f2_bad = tmp_path / "b_bad.json"
    f1.write_text(exp1.model_dump_json(), encoding="utf-8")
    f2.write_text(exp2.model_dump_json(), encoding="utf-8")
    f2_bad.write_text(exp2_bad_seam.model_dump_json(), encoding="utf-8")

    runner = CliRunner()
    cli_state = tmp_path / "cli_state.json"
    r_ok = runner.invoke(
        app,
        ["verify-chain", "--export", str(f1), "--export", str(f2), "--pubkey", f"cus-01={pub_b64}", "--state-path", str(cli_state)],
    )
    assert r_ok.exit_code == 0, r_ok.output
    assert "CHAIN VALID" in r_ok.output

    r_bad = runner.invoke(app, ["verify-chain", "--export", str(f1), "--export", str(f2_bad), "--pubkey", f"cus-01={pub_b64}"])
    assert r_bad.exit_code == int(ExitCode.SIG_INVALID)

    r_rollback = runner.invoke(
        app,
        ["verify-chain", "--export", str(f1), "--pubkey", f"cus-01={pub_b64}", "--state-path", str(cli_state)],
    )
    assert r_rollback.exit_code == int(ExitCode.FORK_ROLLBACK_ALARM)


def test_round1_adversarial_regressions_b1_to_b4_and_m1_m2(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Regressions for Round-1 audit findings B1 (gap & overlapping fork), B2 (multi-issue & MCP witness),
    B3 (ConnectError -> exit 7), B4 (`apply --dry-run`), M1 (empty snapshot guard), M2 (numeric serial redaction).
    """
    sk_cus, pub_cus = _gen_ed25519_pair()
    cage = "SPC-REG"
    g_hash = compute_genesis_head_hash(cage)

    def _mk_seal(seal_id: str, f_seq: int, t_seq: int, legs: list[dict[str, Any]], end_h: str, end_i: str):
        mr = compute_merkle_root([l["entryHash"] for l in legs])
        sig = _sign_b64(sk_cus, build_epoch_seal_sign_payload(cage, f_seq, t_seq, mr, end_h, end_i))
        return {"sealId": seal_id, "cageId": cage, "kind": "EPOCH", "fromSeq": f_seq, "toSeq": t_seq, "legCount": len(legs), "merkleRoot": mr, "toHeadHash": end_h, "toHeadIntentId": end_i, "sigB64": sig, "sigKeyId": "cus-reg", "sealedAt": 2000}

    legs_1_3, h3, i3 = _build_chain_blocks(sk_cus, "cus-reg", cage, 1, 3, g_hash, None)
    legs_4_6, h6, i6 = _build_chain_blocks(sk_cus, "cus-reg", cage, 4, 3, h3, i3)
    legs_7_9, h9, i9 = _build_chain_blocks(sk_cus, "cus-reg", cage, 7, 3, h6, i6)

    s1 = _mk_seal("01J0000000000000000SEAL001", 0, 3, legs_1_3, h3, i3)
    s2 = _mk_seal("01J0000000000000000SEAL002", 3, 6, legs_4_6, h6, i6)
    s3 = _mk_seal("01J0000000000000000SEAL003", 6, 9, legs_7_9, h9, i9)

    exp1 = SealedExportBundleV1.model_validate({
        "v": 1, "cageId": cage, "exportedAt": 3000,
        "head": {"seq": 3, "headHash": h3, "headIntentId": i3, "prunedThroughSeq": 0, "signedRootB64": _sign_b64(sk_cus, build_root_sign_payload(cage, 3, h3, i3)), "sigKeyId": "cus-reg"},
        "legs": legs_1_3,
        "seals": [s1],
        "publicKeys": [{"keyId": "cus-reg", "pubkeyB64": pub_cus}],
    })
    # B1a (P1): Missing middle export (blocks 4..6 absent!) MUST FAIL with exit 4 (SIG_INVALID)
    exp3_gap = SealedExportBundleV1.model_validate({
        "v": 1, "cageId": cage, "exportedAt": 4000,
        "head": {"seq": 9, "headHash": h9, "headIntentId": i9, "prunedThroughSeq": 6, "prunedAnchorHash": h6, "prunedSealId": s2["sealId"], "signedRootB64": _sign_b64(sk_cus, build_root_sign_payload(cage, 9, h9, i9)), "sigKeyId": "cus-reg"},
        "legs": legs_7_9,
        "seals": [s2, s3],
        "publicKeys": [{"keyId": "cus-reg", "pubkeyB64": pub_cus}],
    })
    with pytest.raises(CliError) as exc_gap:
        verify_stitched_exports([exp1, exp3_gap], pinned_pubkeys={"cus-reg": pub_cus})
    assert exc_gap.value.code == ExitCode.SIG_INVALID

    # B1b (P2): Overlapping cryptographic fork (exp_a has 1..5 branch A; exp_b starts at 4 on forked branch B) -> exit 6 (FORK_ROLLBACK_ALARM)!
    legs_4_5_a, h5a, i5a = _build_chain_blocks(sk_cus, "cus-reg", cage, 4, 2, h3, i3, channel="UI")
    exp_a = SealedExportBundleV1.model_validate({
        "v": 1, "cageId": cage, "exportedAt": 3500,
        "head": {"seq": 5, "headHash": h5a, "headIntentId": i5a, "prunedThroughSeq": 0, "signedRootB64": _sign_b64(sk_cus, build_root_sign_payload(cage, 5, h5a, i5a)), "sigKeyId": "cus-reg"},
        "legs": legs_1_3 + legs_4_5_a,
        "seals": [s1],
        "publicKeys": [{"keyId": "cus-reg", "pubkeyB64": pub_cus}],
    })
    legs_4_5_b, h5b, i5b = _build_chain_blocks(sk_cus, "cus-reg", cage, 4, 2, h3, i3, channel="PORTAL")
    exp_b_fork = SealedExportBundleV1.model_validate({
        "v": 1, "cageId": cage, "exportedAt": 3600,
        "head": {"seq": 5, "headHash": h5b, "headIntentId": i5b, "prunedThroughSeq": 3, "prunedAnchorHash": h3, "prunedSealId": s1["sealId"], "signedRootB64": _sign_b64(sk_cus, build_root_sign_payload(cage, 5, h5b, i5b)), "sigKeyId": "cus-reg"},
        "legs": legs_4_5_b,
        "seals": [s1],
        "publicKeys": [{"keyId": "cus-reg", "pubkeyB64": pub_cus}],
    })
    with pytest.raises(CliError) as exc_ov:
        verify_stitched_exports([exp_a, exp_b_fork], pinned_pubkeys={"cus-reg": pub_cus})
    assert exc_ov.value.code == ExitCode.FORK_ROLLBACK_ALARM

    # B2a (P4): jira-properties pull MUST NOT false-positive exit 6 when older pending wave has deltaSeq < witnessed cage head
    sk_brg, pub_brg = _gen_ed25519_pair()
    monkeypatch.setenv("REG_JIRA_TOK", "jt")
    monkeypatch.setenv("REG_MCP_TOK", "mt")
    monkeypatch.setenv("REG_NB_TOK", "nt")
    monkeypatch.setenv("REG_HMAC", "hs")
    d_old = _sample_delta(delta_id="01J000000000000000000DLT05", seq=5)
    d_wire = [d_old.model_dump(exclude_unset=True)]
    b_sha = sha256_hex(canonicalize_json(d_wire))
    b_sig = _sign_b64(sk_brg, build_netbox_bundle_sign_payload(b_sha))
    hdr_old = HotswapDcimHeaderV1(v=1, ackState="PENDING", deltaSeq=5, cageId="SPC-A", pendingCount=1, bundleParts=1, bundleSha256=b_sha, updatedAt=1000)
    part_old = HotswapDcimPatchPartV1(v=1, part=1, parts=1, issueKey="ITO-55", cageId="SPC-A", deltas=[d_old], keyId="brg-1", sig=b_sig)

    def _jira_old(req: httpx.Request) -> httpx.Response:
        if req.url.path.endswith("/search/jql"):
            return httpx.Response(200, json={"issues": [{"key": "ITO-55"}]})
        if req.url.path.endswith("/properties/hotswap_dcim"):
            return httpx.Response(200, json={"value": hdr_old.model_dump()})
        if req.url.path.endswith("/properties/hotswap_dcim_patches_01"):
            return httpx.Response(200, json={"value": part_old.model_dump(exclude_unset=True)})
        return httpx.Response(404)

    state_p4 = AgentState(tmp_path / "p4_state.json")
    state_p4.check_and_record_witness("SPC-A", 10, "a" * 64)
    cfg_jira = AgentConfig(
        transport="jira-properties",
        jira=JiraConfig(site="https://example.atlassian.net", email="bot@example.com", api_token_env="REG_JIRA_TOK"),
        forge=ForgeConfig(bridge_pubkeys={"brg-1": pub_brg}, hmac_key_id="h1", hmac_secret_env="REG_HMAC", ingest_url="https://wt/ingest"),
        netbox=NetboxConfig(url="https://nb.local", token_env="REG_NB_TOK"),
    )
    with httpx.Client(transport=httpx.MockTransport(_jira_old)) as cli:
        pulled = pull_pending_bundles(cfg_jira, state_p4, http_client=cli)
    assert len(pulled) == 1 and pulled[0].delta_seq == 5

    # B2b: MCP pull MUST enforce rollback exit 6 on `perCageHead` even WITHOUT `headHash`
    def _mcp_rollback(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={
            "result": {
                "data": {
                    "deltas": d_wire,
                    "bundleSig": {"keyId": "brg-1", "sigB64": b_sig, "canonicalSha256": b_sha},
                    "perCageHead": [{"cageId": "SPC-A", "seq": 8}],
                }
            }
        })

    cfg_mcp = AgentConfig(
        transport="mcp",
        forge=ForgeConfig(mcp_endpoint="https://mcp.local/rpc", mcp_token_env="REG_MCP_TOK", bridge_pubkeys={"brg-1": pub_brg}),
    )
    with httpx.Client(transport=httpx.MockTransport(_mcp_rollback)) as cli:
        with pytest.raises(CliError) as exc_mcp_rb:
            pull_pending_bundles(cfg_mcp, state_p4, http_client=cli)
    assert exc_mcp_rb.value.code == ExitCode.FORK_ROLLBACK_ALARM

    # B3 (P5): `httpx.ConnectError` maps cleanly to `ExitCode.TRANSPORT_ERROR` (exit 7)
    def _raise_conn(req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    with httpx.Client(transport=httpx.MockTransport(_raise_conn)) as cli:
        with pytest.raises(CliError) as exc_conn:
            apply_deltas(cfg_jira, state_p4, [d_old], execute=False, http_client=cli)
    assert exc_conn.value.code == ExitCode.TRANSPORT_ERROR

    # B4 (P3): `netbox-sync-agent apply --dry-run` is accepted by CLI parser (exits CONFIG_ERROR on missing cfg, NOT usage error for unknown flag)
    runner = CliRunner()
    r_dry = runner.invoke(app, ["apply", "--dry-run", "--config", str(tmp_path / "missing.toml")])
    assert r_dry.exit_code == int(ExitCode.CONFIG_ERROR)
    assert "No such option" not in r_dry.output

    # M1 (P6): Empty snapshot rejected cleanly with CONFIG_ERROR (exit 2) before sending dangling SNAPSHOT_BEGIN
    with pytest.raises(CliError) as exc_empty:
        push_snapshot_rows(cfg_jira, kind="NETBOX", rows=[])
    assert exc_empty.value.code == ExitCode.CONFIG_ERROR

    # M2 (P7): 13-digit numeric NVIDIA serial redacted when verbose=False and preserved when verbose=True
    assert "[REDACTED-SERIAL]" in redact_serials("GPU 1652324001234 failed", verbose=False)
    assert "1652324001234" not in redact_serials("GPU 1652324001234 failed", verbose=False)
    assert "1652324001234" in redact_serials("GPU 1652324001234 failed", verbose=True)
