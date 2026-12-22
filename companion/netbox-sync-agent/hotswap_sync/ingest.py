"""Signed Webtrigger Ingestion: `snapshot push`, `telemetry push`, and `xid tail` (`04` §5.8 & §5.10)."""

from __future__ import annotations

import csv
import io
import re
import secrets
import subprocess
import time
from typing import Any, Callable, Iterable, Mapping, Sequence

import httpx

from .config import AgentConfig
from .crypto import (
    TELEMETRY_TRIGGER_KEY,
    build_webtrigger_headers,
    generate_nonce,
    sha256_hex,
)
from .jcs import canonicalize_json
from .models import CliError, ExitCode

CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
MAX_SNAPSHOT_CHUNK_ROWS = 1500
MAX_SIGNALS_BATCH = 100

# Matches kernel `NVRM: Xid (PCI:0000:7b:00): 79, ...` (with optional syslog host prefix)
XID_LINE_RE = re.compile(
    r"NVRM:\s*Xid\s*\(PCI:([0-9a-fA-F]{4,8}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}(?:\.[0-7])?)\):\s*(\d{1,3})\b"
)
PCI_INPUT_RE = re.compile(r"^(?:pci:)?([0-9a-fA-F]{4,8}):([0-9a-fA-F]{2}):([0-9a-fA-F]{2})(?:\.([0-7]))?$")


def generate_ulid(now_ms: int | None = None) -> str:
    """Generates a valid 26-char Crockford Base32 ULID matching `src/contracts/ids.ts`."""
    ts = int(time.time() * 1000) if now_ms is None else now_ms
    time_chars: list[str] = []
    val = ts
    for _ in range(10):
        time_chars.append(CROCKFORD_BASE32[val & 31])
        val >>= 5
    time_part = "".join(reversed(time_chars))
    rand_part = "".join(CROCKFORD_BASE32[secrets.randbelow(32)] for _ in range(16))
    return time_part + rand_part


def normalize_pci_bus_id(raw: str) -> str | None:
    m = PCI_INPUT_RE.match(raw.strip().lower())
    if not m:
        return None
    dom_raw, bus, dev, fn = m.group(1), m.group(2), m.group(3), m.group(4) or "0"
    dom = dom_raw[-4:] if len(dom_raw) > 4 else dom_raw.zfill(4)
    return f"{dom}:{bus}:{dev}.{fn}"


def _post_signed_ingest(
    client: httpx.Client,
    cfg: AgentConfig,
    secret: str,
    payload: Mapping[str, Any],
    *,
    now_sec_fn: Callable[[], int],
    max_attempts: int = 5,
    base_backoff_sec: float = 2.0,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> str:
    if not cfg.forge.ingest_url:
        raise CliError(ExitCode.CONFIG_ERROR, "forge.ingest_url must be configured")
    if not cfg.forge.hmac_key_id:
        raise CliError(ExitCode.CONFIG_ERROR, "forge.hmac_key_id must be configured")
    raw_body = canonicalize_json(payload)
    for attempt in range(max_attempts):
        headers = build_webtrigger_headers(
            secret,
            key_id=cfg.forge.hmac_key_id,
            timestamp_sec=now_sec_fn(),
            nonce=generate_nonce(),
            trigger_key=TELEMETRY_TRIGGER_KEY,
            raw_body=raw_body,
        )
        try:
            resp = client.post(cfg.forge.ingest_url, headers=headers, content=raw_body.encode("utf-8"))
        except httpx.HTTPError as exc:
            if attempt == max_attempts - 1:
                raise CliError(ExitCode.TRANSPORT_ERROR, f"Ingest webtrigger unreachable: {exc}") from exc
            sleep_fn(min(300.0, base_backoff_sec * (2**attempt)))
            continue

        if resp.status_code in (200, 202, 204):
            return "accepted"
        if resp.status_code == 409:
            return "duplicate"
        if resp.status_code in (401, 403):
            raise CliError(ExitCode.AUTH_FAILURE, f"Ingest webtrigger auth failed (HTTP {resp.status_code})")
        if resp.status_code in (429, 503):
            if attempt == max_attempts - 1:
                raise CliError(ExitCode.TRANSPORT_ERROR, f"Ingest webtrigger busy (HTTP {resp.status_code})")
            sleep_fn(min(300.0, base_backoff_sec * (2**attempt)))
            continue
        raise CliError(ExitCode.TRANSPORT_ERROR, f"Ingest webtrigger rejected payload (HTTP {resp.status_code})")
    raise CliError(ExitCode.TRANSPORT_ERROR, "Ingest webtrigger retries exhausted")


def push_snapshot_rows(
    cfg: AgentConfig,
    *,
    kind: str,
    rows: Sequence[Mapping[str, Any]],
    coverage: Sequence[str] | None = None,
    chunk_size: int = MAX_SNAPSHOT_CHUNK_ROWS,
    snapshot_id: str | None = None,
    http_client: httpx.Client | None = None,
    now_sec_fn: Callable[[], int] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """Uploads `SNAPSHOT_BEGIN` -> `SNAPSHOT_CHUNK` (<= 1500/chunk) -> `SNAPSHOT_COMMIT` with canonical contentSha."""
    secret = cfg.resolve_env_secret(cfg.forge.hmac_secret_env, "Forge HMAC secret")
    now_sec = now_sec_fn or (lambda: int(time.time()))
    snap_id = snapshot_id or generate_ulid()
    effective_chunk_size = max(1, min(MAX_SNAPSHOT_CHUNK_ROWS, chunk_size))

    # Canonical ASCII sort by slotPath matching `src/triggers/webtrigger.ts:407-420`
    canonical_rows: list[dict[str, Any]] = sorted(
        [
            {
                "slotPath": str(r["slotPath"]),
                "serial": str(r["serial"]) if r.get("serial") else None,
                "extId": int(r["extId"]) if r.get("extId") is not None else None,
                "extSelector": str(r["extSelector"]) if r.get("extSelector") else None,
            }
            for r in rows
        ],
        key=lambda x: x["slotPath"],
    )

    if not canonical_rows:
        raise CliError(
            ExitCode.CONFIG_ERROR,
            "Cannot push an empty snapshot (at least 1 row is required by Forge SnapshotChunkV1Schema)",
        )
    chunks = [
        canonical_rows[i : i + effective_chunk_size]
        for i in range(0, len(canonical_rows), effective_chunk_size)
    ]
    expected_chunks = len(chunks)
    content_sha = sha256_hex(canonicalize_json(canonical_rows))

    owned = http_client is None
    client = http_client or httpx.Client(timeout=30.0)
    try:
        begin_body: dict[str, Any] = {
            "type": "SNAPSHOT_BEGIN",
            "v": 1,
            "kind": kind,
            "snapshotId": snap_id,
            "expectedChunks": max(1, expected_chunks),
        }
        if coverage is not None:
            begin_body["coverage"] = list(coverage)
        _post_signed_ingest(client, cfg, secret, begin_body, now_sec_fn=now_sec, sleep_fn=sleep_fn)

        for idx, chunk in enumerate(chunks, start=1):
            chunk_body = {
                "type": "SNAPSHOT_CHUNK",
                "v": 1,
                "snapshotId": snap_id,
                "chunkNo": idx,
                "chunkSha": sha256_hex(canonicalize_json(chunk)),
                "rows": chunk,
            }
            _post_signed_ingest(client, cfg, secret, chunk_body, now_sec_fn=now_sec, sleep_fn=sleep_fn)

        commit_body = {
            "type": "SNAPSHOT_COMMIT",
            "v": 1,
            "snapshotId": snap_id,
            "contentSha": content_sha,
        }
        _post_signed_ingest(client, cfg, secret, commit_body, now_sec_fn=now_sec, sleep_fn=sleep_fn)
        return {
            "ok": True,
            "snapshotId": snap_id,
            "kind": kind,
            "chunks": len(chunks),
            "rows": len(canonical_rows),
            "contentSha": content_sha,
        }
    finally:
        if owned:
            client.close()


def map_netbox_slot_name(
    device: str,
    bay: str,
    *,
    custom_slot_path: str | None = None,
    slot_name_regex: str | None = None,
    slot_name_template: str | None = None,
) -> str:
    """Maps NetBox device + bay names to canonical HOTSWAP SlotPath (`ARM-13`).

    Supports explicit `hotswap_slot_path` custom field first, then admin-configurable
    regex + format template (default maps `h1-c2-r12-n03` + `GPU4` -> `H1.C2.R12.N03.G04`).
    """
    if custom_slot_path and str(custom_slot_path).strip():
        return str(custom_slot_path).strip()
    combined = f"{device}.{bay}" if device and bay else (device or bay)
    if not combined:
        return ""
    if slot_name_regex and slot_name_template:
        m = re.match(slot_name_regex, combined.strip())
        if m:
            groups: dict[str, Any] = {}
            for k, v in m.groupdict().items():
                if v is None:
                    continue
                if k == "gpu" and v.isdigit():
                    groups[k] = int(v)
                else:
                    groups[k] = v.upper()
            try:
                return slot_name_template.format(**groups)
            except (KeyError, ValueError):
                pass
    return combined


def export_rows_from_netbox(
    cfg: AgentConfig,
    *,
    http_client: httpx.Client | None = None,
) -> list[dict[str, Any]]:
    """Exports GPU modules or inventory items from NetBox into canonical snapshot rows."""
    if not cfg.netbox.url:
        raise CliError(ExitCode.CONFIG_ERROR, "netbox.url must be configured")
    token = cfg.resolve_env_secret(cfg.netbox.token_env, "NetBox API token")
    headers = {"Authorization": f"Token {token}", "Accept": "application/json"}
    endpoint = "modules" if cfg.netbox.target_kind == "MODULE" else "inventory-items"
    url: str | None = f"{cfg.netbox.url.rstrip('/')}/api/dcim/{endpoint}/?limit=200"
    owned = http_client is None
    client = http_client or httpx.Client(timeout=30.0)
    rows: list[dict[str, Any]] = []
    try:
        while url:
            try:
                resp = client.get(url, headers=headers)
            except httpx.HTTPError as exc:
                raise CliError(ExitCode.TRANSPORT_ERROR, f"NetBox export transport error: {exc}") from exc
            if resp.status_code in (401, 403):
                raise CliError(ExitCode.AUTH_FAILURE, f"NetBox export auth failed (HTTP {resp.status_code})")
            if resp.status_code >= 400:
                raise CliError(ExitCode.TRANSPORT_ERROR, f"NetBox export failed (HTTP {resp.status_code})")
            data = resp.json()
            for item in data.get("results") or []:
                cf = item.get("custom_fields") or {}
                device = (item.get("device") or {}).get("name") or ""
                bay = (item.get("module_bay") or {}).get("name") or item.get("name") or ""
                slot_path = map_netbox_slot_name(
                    device,
                    bay,
                    custom_slot_path=cf.get("hotswap_slot_path"),
                    slot_name_regex=cfg.netbox.slot_name_regex,
                    slot_name_template=cfg.netbox.slot_name_template,
                )
                if not slot_path:
                    continue
                rows.append(
                    {
                        "slotPath": str(slot_path),
                        "serial": str(item["serial"]).strip() if item.get("serial") else None,
                        "extId": int(item["id"]) if item.get("id") is not None else None,
                        "extSelector": f"{device}:{bay}" if device else None,
                    }
                )
            url = data.get("next")
        return rows
    finally:
        if owned:
            client.close()


def parse_nvidia_smi_csv(
    csv_text: str,
    *,
    host: str,
    pci_to_slot: Mapping[str, str],
) -> list[dict[str, Any]]:
    """Parses `nvidia-smi --query-gpu=pci.bus_id,serial,uuid --format=csv,noheader` lines into TELEMETRY rows."""
    rows: list[dict[str, Any]] = []
    reader = csv.reader(io.StringIO(csv_text))
    for idx, cols in enumerate(reader):
        if len(cols) < 2:
            continue
        pci = normalize_pci_bus_id(cols[0])
        serial = cols[1].strip().upper() if cols[1].strip() and cols[1].strip() != "[N/A]" else None
        slot_path = pci_to_slot.get(pci or "") or pci_to_slot.get(f"{host}|{pci or ''}") or pci_to_slot.get(str(idx))
        if not slot_path:
            continue
        rows.append(
            {
                "slotPath": slot_path,
                "serial": serial,
                "extId": None,
                "extSelector": f"{host}:{pci}" if pci else host,
            }
        )
    return rows


def run_local_nvidia_smi_query() -> str:
    try:
        proc = subprocess.run(
            ["nvidia-smi", "--query-gpu=pci.bus_id,serial,uuid", "--format=csv,noheader"],
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
        return proc.stdout
    except Exception as exc:
        raise CliError(ExitCode.TRANSPORT_ERROR, f"Failed running nvidia-smi locally: {exc}") from exc


def parse_xid_line(line: str, *, host: str | None = None, now_ms: int | None = None) -> dict[str, Any] | None:
    """Matches kernel `NVRM: Xid (PCI:...): <code...>` and returns a `SignalV1` event dict."""
    m = XID_LINE_RE.search(line)
    if not m:
        return None
    pci = normalize_pci_bus_id(m.group(1))
    xid_code = int(m.group(2))
    ts_ms = int(time.time() * 1000) if now_ms is None else now_ms
    event: dict[str, Any] = {
        "xidCode": xid_code,
        "signalCode": f"XID:{xid_code}",
        "observedAt": ts_ms,
        "rawExcerpt": line.strip()[:255],
    }
    if pci:
        event["pciBusId"] = pci
    if host:
        event["host"] = host
    return event


def tail_and_push_xid_stream(
    cfg: AgentConfig,
    lines: Iterable[str],
    *,
    host: str | None = None,
    batch_max: int = MAX_SIGNALS_BATCH,
    flush_interval_sec: float = 5.0,
    http_client: httpx.Client | None = None,
    now_monotonic_fn: Callable[[], float] = time.monotonic,
    now_sec_fn: Callable[[], int] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict[str, int]:
    """Consumes kernel log lines, batches `NVRM: Xid` events every `flush_interval_sec` or `batch_max` (100), and signs/POSTs."""
    secret = cfg.resolve_env_secret(cfg.forge.hmac_secret_env, "Forge HMAC secret")
    now_sec = now_sec_fn or (lambda: int(time.time()))
    owned = http_client is None
    client = http_client or httpx.Client(timeout=30.0)
    buffer: list[dict[str, Any]] = []
    batches_sent = 0
    events_sent = 0
    last_flush = now_monotonic_fn()

    def _flush() -> None:
        nonlocal batches_sent, events_sent, last_flush
        if not buffer:
            return
        body = {"type": "SIGNALS", "v": 1, "events": list(buffer)}
        _post_signed_ingest(client, cfg, secret, body, now_sec_fn=now_sec, sleep_fn=sleep_fn)
        batches_sent += 1
        events_sent += len(buffer)
        buffer.clear()
        last_flush = now_monotonic_fn()

    try:
        for raw_line in lines:
            ev = parse_xid_line(raw_line, host=host, now_ms=now_sec() * 1000)
            if ev is not None:
                buffer.append(ev)
            now_m = now_monotonic_fn()
            if len(buffer) >= batch_max or (buffer and (now_m - last_flush) >= flush_interval_sec):
                _flush()
        _flush()
        return {"batches_sent": batches_sent, "events_sent": events_sent}
    finally:
        if owned:
            client.close()
