"""Batch E3 ARM-13 Python companion tests: NetBox slot-name mapping & SNAPSHOT_CHUNK chunkSha."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from hotswap_sync.config import AgentConfig, ForgeConfig, JiraConfig, NetboxConfig
from hotswap_sync.crypto import sha256_hex
from hotswap_sync.ingest import (
    export_rows_from_netbox,
    map_netbox_slot_name,
    push_snapshot_rows,
)
from hotswap_sync.jcs import canonicalize_json


def test_map_netbox_slot_name_default_and_overrides() -> None:
    cfg = NetboxConfig()
    # Default regex maps h1-c2-r12-n03 + GPU4 -> H1.C2.R12.N03.G04
    assert (
        map_netbox_slot_name(
            "h1-c2-r12-n03",
            "GPU4",
            slot_name_regex=cfg.slot_name_regex,
            slot_name_template=cfg.slot_name_template,
        )
        == "H1.C2.R12.N03.G04"
    )
    # Explicit NetBox custom field `hotswap_slot_path` always takes precedence
    assert (
        map_netbox_slot_name(
            "arbitrary-hostname",
            "slot-9",
            custom_slot_path="H2.C1.R03.N02.G07",
            slot_name_regex=cfg.slot_name_regex,
            slot_name_template=cfg.slot_name_template,
        )
        == "H2.C1.R03.N02.G07"
    )
    # Admin-configurable custom regex + template
    assert (
        map_netbox_slot_name(
            "dc3_rowA_rk09_srv11",
            "acc2",
            slot_name_regex=r"^dc(?P<hall>\d+)_row(?P<row>[A-Za-z0-9]+)_rk(?P<rack>\d+)_srv(?P<node>\d+)\.acc(?P<gpu>\d+)$",
            slot_name_template="H{hall}.{row}.R{rack}.N{node}.G{gpu:02d}",
        )
        == "H3.A.R09.N11.G02"
    )


def test_export_rows_from_netbox_uses_slot_mapping(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOTSWAP_NETBOX_TOKEN", "nb-test-token")
    cfg = AgentConfig(
        forge=ForgeConfig(ingest_url="https://wt.example/ingest", hmac_key_id="hk-1"),
        jira=JiraConfig(),
        netbox=NetboxConfig(url="https://netbox.local"),
    )

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "next": None,
                "results": [
                    {
                        "id": 101,
                        "serial": "SN-H200-0101",
                        "device": {"name": "h1-c1-r04-n02"},
                        "module_bay": {"name": "GPU3"},
                        "custom_fields": {},
                    },
                    {
                        "id": 102,
                        "serial": "SN-H200-0102",
                        "device": {"name": "legacy-host"},
                        "module_bay": {"name": "bay0"},
                        "custom_fields": {"hotswap_slot_path": "H1.C1.R04.N02.G04"},
                    },
                ],
            },
        )

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        rows = export_rows_from_netbox(cfg, http_client=client)

    assert len(rows) == 2
    assert rows[0]["slotPath"] == "H1.C1.R04.N02.G03"
    assert rows[0]["serial"] == "SN-H200-0101"
    assert rows[1]["slotPath"] == "H1.C1.R04.N02.G04"
    assert rows[1]["serial"] == "SN-H200-0102"


def test_push_snapshot_rows_emits_canonical_chunk_sha(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOTSWAP_HMAC_SECRET", "test-secret-arm13")
    cfg = AgentConfig(
        forge=ForgeConfig(
            ingest_url="https://wt.example/ingest",
            hmac_key_id="hk-arm13",
            hmac_secret_env="HOTSWAP_HMAC_SECRET",
        ),
        jira=JiraConfig(),
        netbox=NetboxConfig(),
    )

    sent_bodies: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent_bodies.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(202, json={"ok": True})

    rows = [
        {"slotPath": "H1.C1.R01.N01.G02", "serial": "SN-2", "extId": 2, "extSelector": None},
        {"slotPath": "H1.C1.R01.N01.G01", "serial": "SN-1", "extId": 1, "extSelector": None},
        {"slotPath": "H1.C1.R01.N01.G03", "serial": "SN-3", "extId": 3, "extSelector": None},
    ]
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        res = push_snapshot_rows(
            cfg,
            kind="NETBOX",
            rows=rows,
            chunk_size=2,
            http_client=client,
            now_sec_fn=lambda: 1_766_900_000,
        )

    assert res["ok"] is True
    assert res["chunks"] == 2
    chunk_msgs = [m for m in sent_bodies if m["type"] == "SNAPSHOT_CHUNK"]
    assert len(chunk_msgs) == 2
    for ch in chunk_msgs:
        expected_sha = sha256_hex(canonicalize_json(ch["rows"]))
        assert ch["chunkSha"] == expected_sha
        assert len(ch["chunkSha"]) == 64
