"""NetBox + Jira Entity-Property Bridge & MCP Transport Client (`04` §5.8–§5.10, `T-CLI-01..12`, `T-JOB-03`)."""

from __future__ import annotations

import base64
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Sequence

import httpx

from .config import AgentConfig, AgentState
from .crypto import (
    NETBOX_ACK_TRIGGER_KEY,
    build_netbox_bundle_sign_payload,
    build_property_mailbox_ack_envelope,
    build_webtrigger_headers,
    generate_nonce,
    sha256_hex,
    verify_ed25519,
)
from .jcs import canonicalize_json
from .models import (
    AckResultItem,
    AckV1,
    CliError,
    ExitCode,
    HotswapDcimHeaderV1,
    HotswapDcimPatchPartV1,
    NetboxDeltaV1,
    WitnessedHead,
)

HEADER_PROP_KEY = "hotswap_dcim"
MAILBOX_ACK_PROP_KEY = "hotswap_dcim_ack"


def patch_part_prop_key(part_no: int) -> str:
    return f"hotswap_dcim_patches_{part_no:02d}"


class TornReadError(CliError):
    """Raised when `header.bundleSha256` disagrees with concatenated patch parts (torn mid-write read, `T-JOB-03`)."""

    def __init__(self, issue_key: str, expected_sha: str, actual_sha: str) -> None:
        super().__init__(
            ExitCode.TRANSPORT_ERROR,
            f"Torn property bundle read on {issue_key}: expected {expected_sha[:12]}, got {actual_sha[:12]} (retry next poll)",
        )


@dataclass
class PulledIssueBundle:
    issue_key: str
    cage_id: str
    delta_seq: int
    bundle_sha256: str
    key_id: str
    sig: str
    deltas: list[NetboxDeltaV1] = field(default_factory=list)


@dataclass
class ApplyOutcome:
    results: list[AckResultItem] = field(default_factory=list)
    applied_count: int = 0
    idempotent_count: int = 0
    conflict_count: int = 0
    dry_run: bool = True


def _jira_auth_headers(cfg: AgentConfig) -> dict[str, str]:
    if not cfg.jira.site or not cfg.jira.email:
        raise CliError(ExitCode.CONFIG_ERROR, "jira.site and jira.email must be configured")
    token = cfg.resolve_env_secret(cfg.jira.api_token_env, "Jira API token")
    basic = base64.b64encode(f"{cfg.jira.email}:{token}".encode("utf-8")).decode("ascii")
    return {
        "Authorization": f"Basic {basic}",
        "Accept": "application/json",
        "Content-Type": "application/json",
    }


def _netbox_auth_headers(cfg: AgentConfig) -> dict[str, str]:
    if not cfg.netbox.url:
        raise CliError(ExitCode.CONFIG_ERROR, "netbox.url must be configured")
    token = cfg.resolve_env_secret(cfg.netbox.token_env, "NetBox API token")
    return {
        "Authorization": f"Token {token}",
        "Accept": "application/json",
        "Content-Type": "application/json",
    }


def _check_http_auth(resp: httpx.Response, system: str) -> None:
    if resp.status_code in (401, 403):
        raise CliError(ExitCode.AUTH_FAILURE, f"{system} authentication/authorization failed (HTTP {resp.status_code})")
    if resp.status_code >= 500:
        raise CliError(ExitCode.TRANSPORT_ERROR, f"{system} returned server error HTTP {resp.status_code}")


def verify_and_assemble_patch_bundle(
    *,
    issue_key: str,
    header: HotswapDcimHeaderV1,
    parts: Sequence[HotswapDcimPatchPartV1],
    bridge_pubkeys: Mapping[str, str],
) -> PulledIssueBundle:
    """Verifies part completeness, torn-read SHA-256 integrity (`T-JOB-03`), and Ed25519 signature (`T-CLI-01`)."""
    if header.bundleParts == 0:
        return PulledIssueBundle(
            issue_key=issue_key,
            cage_id=header.cageId,
            delta_seq=header.deltaSeq,
            bundle_sha256=header.bundleSha256,
            key_id="",
            sig="",
            deltas=[],
        )

    if len(parts) != header.bundleParts:
        raise TornReadError(issue_key, header.bundleSha256, f"missing_parts_{len(parts)}_of_{header.bundleParts}")

    ordered_parts = sorted(parts, key=lambda p: p.part)
    all_deltas_wire: list[dict[str, Any]] = []
    all_deltas: list[NetboxDeltaV1] = []
    key_id = ordered_parts[0].keyId
    sig = ordered_parts[0].sig

    for expected_idx, part in enumerate(ordered_parts, start=1):
        if part.part != expected_idx or part.parts != header.bundleParts or part.issueKey != issue_key:
            raise TornReadError(issue_key, header.bundleSha256, f"part_meta_mismatch_{part.part}")
        for d in part.deltas:
            all_deltas.append(d)
            # Preserve exact wire presence (`exclude_unset=True`) so explicit `null` fields (e.g. `altSerial: null`)
            # are retained while omitted optional fields (e.g. `inventory_item`) are NOT synthesized.
            all_deltas_wire.append(d.model_dump(exclude_unset=True))

    # Torn-read check FIRST: if concatenated parts' SHA differs from header.bundleSha256 -> TornReadError (retry)
    actual_sha = sha256_hex(canonicalize_json(all_deltas_wire))
    if actual_sha != header.bundleSha256:
        raise TornReadError(issue_key, header.bundleSha256, actual_sha)

    # Once bundle SHA matches header, any missing/mixed/invalid signature across parts is SIG_INVALID (exit 4)
    for part in ordered_parts:
        if part.keyId != key_id or part.sig != sig:
            raise CliError(ExitCode.SIG_INVALID, f"Inconsistent part signature/keyId on {issue_key} part {part.part}")

    if not key_id or not sig:
        raise CliError(ExitCode.SIG_INVALID, f"Unsigned NetBox patch bundle on {issue_key}")
    pubkey = bridge_pubkeys.get(key_id)
    if not pubkey:
        raise CliError(ExitCode.SIG_INVALID, f"Untrusted bridge signing keyId '{key_id}' on {issue_key}")

    sign_payload = build_netbox_bundle_sign_payload(actual_sha)
    if not verify_ed25519(pubkey, sign_payload, sig):
        raise CliError(ExitCode.SIG_INVALID, f"Invalid Ed25519 signature on NetBox patch bundle ({issue_key})")

    return PulledIssueBundle(
        issue_key=issue_key,
        cage_id=header.cageId,
        delta_seq=header.deltaSeq,
        bundle_sha256=actual_sha,
        key_id=key_id,
        sig=sig,
        deltas=all_deltas,
    )


def _http_request(
    client: httpx.Client,
    method: str,
    url: str,
    *,
    service: str,
    **kwargs: Any,
) -> httpx.Response:
    """Executes an HTTP call and maps any `httpx.HTTPError` cleanly to `ExitCode.TRANSPORT_ERROR` (exit 7)."""
    try:
        return client.request(method, url, **kwargs)
    except httpx.HTTPError as exc:
        raise CliError(ExitCode.TRANSPORT_ERROR, f"{service} transport error ({method} {url}): {exc}") from exc


def init_netbox_custom_fields(
    cfg: AgentConfig,
    *,
    http_client: httpx.Client | None = None,
) -> dict[str, Any]:
    """Verifies NetBox API connectivity and idempotently ensures custom fields `hotswap_custody_seq` & `hotswap_ref`."""
    headers = _netbox_auth_headers(cfg)
    base = cfg.netbox.url.rstrip("/")
    owned = http_client is None
    client = http_client or httpx.Client(timeout=20.0)
    try:
        try:
            status_resp = client.get(f"{base}/api/status/", headers=headers)
        except httpx.HTTPError as exc:
            raise CliError(ExitCode.TRANSPORT_ERROR, f"NetBox unreachable: {exc}") from exc
        _check_http_auth(status_resp, "NetBox")
        if status_resp.status_code >= 400:
            raise CliError(ExitCode.TRANSPORT_ERROR, f"NetBox status probe failed: HTTP {status_resp.status_code}")

        required_fields = [
            {
                "name": "hotswap_custody_seq",
                "label": "HOTSWAP Custody Seq",
                "type": "integer",
                "object_types": ["dcim.module", "dcim.inventoryitem"],
            },
            {
                "name": "hotswap_ref",
                "label": "HOTSWAP Ref",
                "type": "text",
                "object_types": ["dcim.module", "dcim.inventoryitem"],
            },
        ]
        ensured: list[str] = []
        for field_spec in required_fields:
            check = _http_request(
                client,
                "GET",
                f"{base}/api/extras/custom-fields/",
                service="NetBox",
                params={"name": field_spec["name"]},
                headers=headers,
            )
            _check_http_auth(check, "NetBox")
            body = check.json() if check.status_code == 200 else {}
            if int(body.get("count", 0)) == 0:
                create = _http_request(
                    client,
                    "POST",
                    f"{base}/api/extras/custom-fields/",
                    service="NetBox",
                    json=field_spec,
                    headers=headers,
                )
                _check_http_auth(create, "NetBox")
                if create.status_code not in (200, 201):
                    raise CliError(
                        ExitCode.TRANSPORT_ERROR,
                        f"Failed creating NetBox custom field {field_spec['name']}: HTTP {create.status_code}",
                    )
            ensured.append(field_spec["name"])
        return {"ok": True, "netbox_url": base, "custom_fields": ensured}
    finally:
        if owned:
            client.close()


def pull_pending_bundles(
    cfg: AgentConfig,
    state: AgentState,
    *,
    cage_filter: str | None = None,
    http_client: httpx.Client | None = None,
) -> list[PulledIssueBundle]:
    """Pulls pending signed NetBox delta bundles from Jira entity properties (`04` §5.9) or MCP `netbox-changeset`."""
    if cfg.transport == "mcp":
        return _pull_via_mcp(cfg, state, cage_filter=cage_filter, http_client=http_client)

    headers = _jira_auth_headers(cfg)
    site = cfg.jira.site.rstrip("/")
    owned = http_client is None
    client = http_client or httpx.Client(timeout=30.0)
    try:
        # Bounded JQL search (`S0-G12`: POST /rest/api/3/search/jql)
        try:
            search_resp = client.post(
                f"{site}/rest/api/3/search/jql",
                headers=headers,
                json={"jql": cfg.jira.jql, "maxResults": 100, "fields": ["summary"]},
            )
        except httpx.HTTPError as exc:
            raise CliError(ExitCode.TRANSPORT_ERROR, f"Jira JQL search failed: {exc}") from exc
        _check_http_auth(search_resp, "Jira")
        if search_resp.status_code >= 400:
            raise CliError(ExitCode.TRANSPORT_ERROR, f"Jira search error HTTP {search_resp.status_code}")

        issues = search_resp.json().get("issues") or []
        bundles: list[PulledIssueBundle] = []

        for issue in issues:
            issue_key = str(issue.get("key") or "")
            if not issue_key:
                continue
            hdr_resp = _http_request(
                client,
                "GET",
                f"{site}/rest/api/3/issue/{issue_key}/properties/{HEADER_PROP_KEY}",
                service="Jira",
                headers=headers,
            )
            _check_http_auth(hdr_resp, "Jira")
            if hdr_resp.status_code == 404:
                continue
            if hdr_resp.status_code >= 400:
                raise CliError(ExitCode.TRANSPORT_ERROR, f"Failed reading {HEADER_PROP_KEY} on {issue_key}")

            raw_hdr = hdr_resp.json().get("value")
            header = HotswapDcimHeaderV1.model_validate(raw_hdr)
            if cage_filter and header.cageId != cage_filter:
                continue

            parts: list[HotswapDcimPatchPartV1] = []
            for p_no in range(1, header.bundleParts + 1):
                pk = patch_part_prop_key(p_no)
                p_resp = _http_request(
                    client,
                    "GET",
                    f"{site}/rest/api/3/issue/{issue_key}/properties/{pk}",
                    service="Jira",
                    headers=headers,
                )
                _check_http_auth(p_resp, "Jira")
                if p_resp.status_code == 404:
                    raise TornReadError(issue_key, header.bundleSha256, f"missing_part_{p_no}")
                if p_resp.status_code >= 400:
                    raise CliError(ExitCode.TRANSPORT_ERROR, f"Failed reading {pk} on {issue_key}")
                parts.append(HotswapDcimPatchPartV1.model_validate(p_resp.json().get("value")))

            bundle = verify_and_assemble_patch_bundle(
                issue_key=issue_key,
                header=header,
                parts=parts,
                bridge_pubkeys=cfg.forge.bridge_pubkeys,
            )
            # Note: `header.deltaSeq` is per-issue max custody_seq (NOT cage-wide ledger head),
            # so older pending wave issues legitimately have deltaSeq < cage head seq.
            bundles.append(bundle)

        return bundles
    finally:
        if owned:
            client.close()


def _pull_via_mcp(
    cfg: AgentConfig,
    state: AgentState,
    *,
    cage_filter: str | None = None,
    http_client: httpx.Client | None = None,
) -> list[PulledIssueBundle]:
    """Pulls `netbox-changeset` via MCP streamable-HTTP endpoint with identical Ed25519 verification."""
    if not cfg.forge.mcp_endpoint:
        raise CliError(ExitCode.CONFIG_ERROR, "forge.mcp_endpoint required for mcp transport")
    token = cfg.resolve_env_secret(cfg.forge.mcp_token_env, "MCP OAuth token")
    since_seq = state.cursors.get(cage_filter, 0) if cage_filter else 0
    owned = http_client is None
    client = http_client or httpx.Client(timeout=30.0)
    try:
        rpc_body = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "netbox-changeset",
                "arguments": {
                    **({"cageId": cage_filter} if cage_filter else {}),
                    "sinceSeq": since_seq,
                },
            },
        }
        resp = _http_request(
            client,
            "POST",
            cfg.forge.mcp_endpoint,
            service="MCP",
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            json=rpc_body,
        )
        _check_http_auth(resp, "MCP")
        if resp.status_code >= 400:
            raise CliError(ExitCode.TRANSPORT_ERROR, f"MCP endpoint HTTP {resp.status_code}")

        envelope = resp.json().get("result", resp.json())
        data = envelope.get("data", envelope)
        raw_deltas = data.get("deltas") or []
        bundle_sig = data.get("bundleSig") or {}
        key_id = str(bundle_sig.get("keyId") or "")
        sig_b64 = str(bundle_sig.get("sigB64") or "")
        canonical_sha = str(bundle_sig.get("canonicalSha256") or "")

        recomputed_sha = sha256_hex(canonicalize_json(raw_deltas))
        if recomputed_sha != canonical_sha:
            raise CliError(ExitCode.SIG_INVALID, "MCP netbox-changeset canonicalSha256 mismatch")

        pubkey = cfg.forge.bridge_pubkeys.get(key_id)
        if not pubkey or not verify_ed25519(pubkey, build_netbox_bundle_sign_payload(canonical_sha), sig_b64):
            raise CliError(ExitCode.SIG_INVALID, f"Invalid Ed25519 signature on MCP netbox-changeset (keyId={key_id})")

        deltas = [NetboxDeltaV1.model_validate(d) for d in raw_deltas]
        for head_item in data.get("perCageHead") or []:
            cid = str(head_item["cageId"])
            seq = int(head_item["seq"])
            h_hash = str(head_item["headHash"]) if head_item.get("headHash") else None
            state.check_and_record_witness(cid, seq, h_hash)

        cage_id = cage_filter or (deltas[0].cageId if deltas else "ALL")
        max_seq = max((d.custodySeq for d in deltas), default=since_seq)
        return [
            PulledIssueBundle(
                issue_key="MCP",
                cage_id=cage_id,
                delta_seq=max_seq,
                bundle_sha256=canonical_sha,
                key_id=key_id,
                sig=sig_b64,
                deltas=deltas,
            )
        ]
    finally:
        if owned:
            client.close()


def _normalize_nb_serial(val: Any) -> str | None:
    if val is None:
        return None
    s = str(val).strip()
    return s if s else None


def _resolve_netbox_target(
    client: httpx.Client,
    base_url: str,
    headers: Mapping[str, str],
    delta: NetboxDeltaV1,
) -> tuple[int, str, str | None] | None:
    """Fetches current NetBox object `(object_id, patch_path, current_serial)` by ID or selector."""
    is_module = delta.target.kind == "MODULE"
    endpoint = "modules" if is_module else "inventory-items"

    if delta.target.id is not None:
        path = f"/api/dcim/{endpoint}/{delta.target.id}/"
        resp = _http_request(client, "GET", f"{base_url}{path}", service="NetBox", headers=headers)
        _check_http_auth(resp, "NetBox")
        if resp.status_code == 200:
            obj = resp.json()
            return (int(obj["id"]), path, _normalize_nb_serial(obj.get("serial")))
        if resp.status_code != 404:
            raise CliError(ExitCode.TRANSPORT_ERROR, f"NetBox GET {path} failed: HTTP {resp.status_code}")

    params: dict[str, str] = {"device": delta.target.selector.device}
    if is_module and delta.target.selector.module_bay:
        params["module_bay"] = delta.target.selector.module_bay
    elif not is_module and delta.target.selector.inventory_item:
        params["name"] = delta.target.selector.inventory_item

    resp = _http_request(
        client,
        "GET",
        f"{base_url}/api/dcim/{endpoint}/",
        service="NetBox",
        params=params,
        headers=headers,
    )
    _check_http_auth(resp, "NetBox")
    if resp.status_code >= 400:
        raise CliError(ExitCode.TRANSPORT_ERROR, f"NetBox selector GET failed: HTTP {resp.status_code}")

    results = resp.json().get("results") or []
    if not results:
        return None
    obj = results[0]
    obj_id = int(obj["id"])
    return (obj_id, f"/api/dcim/{endpoint}/{obj_id}/", _normalize_nb_serial(obj.get("serial")))


def apply_deltas(
    cfg: AgentConfig,
    state: AgentState,
    deltas: Sequence[NetboxDeltaV1],
    *,
    execute: bool = False,
    http_client: httpx.Client | None = None,
    now_ms_fn: Callable[[], int] | None = None,
) -> ApplyOutcome:
    """Applies verified NetBox deltas (`04` §5.10, `T-CLI-02`, `T-CLI-03`, `T-CLI-12` `precondition.altSerial`).

    - Defaults to dry-run (`execute=False`).
    - Idempotent: if current NetBox serial already equals `new_serial` -> `ACKED` with zero PATCH.
    - Accepts `current_serial in {precondition.serial, precondition.altSerial}` (B5 anti-wedge guard).
    - Otherwise marks `REJECTED: PRECONDITION_FAILED` without mutating NetBox.
    """
    now_ms = now_ms_fn or (lambda: int(time.time() * 1000))
    headers = _netbox_auth_headers(cfg)
    base = cfg.netbox.url.rstrip("/")
    owned = http_client is None
    client = http_client or httpx.Client(timeout=30.0)
    outcome = ApplyOutcome(dry_run=not execute)

    try:
        for delta in deltas:
            ts = now_ms()
            desired_serial = _normalize_nb_serial(delta.request.body.serial)
            resolved = _resolve_netbox_target(client, base, headers, delta)
            if resolved is None:
                outcome.conflict_count += 1
                outcome.results.append(
                    AckResultItem(
                        deltaId=delta.deltaId,
                        outcome="REJECTED",
                        reason="TARGET_NOT_FOUND",
                        appliedAt=ts,
                    )
                )
                continue

            obj_id, patch_path, current_serial = resolved

            # Idempotent re-apply check: already converged to desired serial (no PATCH needed)
            if current_serial == desired_serial:
                outcome.idempotent_count += 1
                if execute:
                    state.mark_delta_applied(delta.deltaId, ts)
                outcome.results.append(
                    AckResultItem(
                        deltaId=delta.deltaId,
                        outcome="ACKED",
                        netboxObjectId=obj_id,
                        appliedAt=ts,
                    )
                )
                continue

            # Precondition check including B5 `altSerial` anti-wedge guard (`T-CLI-12`)
            allowed_preconditions: set[str | None] = {_normalize_nb_serial(delta.precondition.serial)}
            if delta.precondition.altSerial is not None:
                allowed_preconditions.add(_normalize_nb_serial(delta.precondition.altSerial))

            if current_serial not in allowed_preconditions:
                outcome.conflict_count += 1
                outcome.results.append(
                    AckResultItem(
                        deltaId=delta.deltaId,
                        outcome="REJECTED",
                        reason="PRECONDITION_FAILED",
                        netboxObjectId=obj_id,
                        appliedAt=ts,
                    )
                )
                continue

            if not execute:
                outcome.applied_count += 1
                outcome.results.append(
                    AckResultItem(
                        deltaId=delta.deltaId,
                        outcome="ACKED",
                        netboxObjectId=obj_id,
                        appliedAt=ts,
                    )
                )
                continue

            patch_resp = _http_request(
                client,
                "PATCH",
                f"{base}{patch_path}",
                service="NetBox",
                headers=headers,
                json=delta.request.body.model_dump(),
            )
            _check_http_auth(patch_resp, "NetBox")
            if patch_resp.status_code not in (200, 201):
                raise CliError(
                    ExitCode.TRANSPORT_ERROR,
                    f"NetBox PATCH {patch_path} failed: HTTP {patch_resp.status_code}",
                )

            state.mark_delta_applied(delta.deltaId, ts)
            outcome.applied_count += 1
            outcome.results.append(
                AckResultItem(
                    deltaId=delta.deltaId,
                    outcome="ACKED",
                    netboxObjectId=obj_id,
                    appliedAt=ts,
                )
            )

        if execute:
            state.save()
        return outcome
    finally:
        if owned:
            client.close()


def send_signed_ack(
    cfg: AgentConfig,
    state: AgentState,
    *,
    cage_id: str,
    results: Sequence[AckResultItem],
    mailbox_issue_key: str | None = None,
    use_mailbox: bool = False,
    http_client: httpx.Client | None = None,
    max_attempts: int = 6,
    base_backoff_sec: float = 2.0,
    max_backoff_sec: float = 300.0,
    sleep_fn: Callable[[float], None] = time.sleep,
    now_sec_fn: Callable[[], int] | None = None,
) -> dict[str, Any]:
    """POSTs signed `AckV1` to `netbox-ack-wt` with exponential backoff on 503/`busy`, or F-S0-04 property mailbox."""
    if not cfg.forge.hmac_key_id:
        raise CliError(ExitCode.CONFIG_ERROR, "forge.hmac_key_id must be configured")
    secret = cfg.resolve_env_secret(cfg.forge.hmac_secret_env, "Forge HMAC secret")
    now_sec = now_sec_fn or (lambda: int(time.time()))

    witnessed_list = [
        WitnessedHead(cageId=cid, seq=rec.seq, headHash=rec.head_hash)
        for cid, rec in sorted(state.witnessed.items())
        if len(rec.head_hash) == 64
    ]

    # Chunk ACK results at <= 200 per request (`AckV1Schema` max 200)
    chunks = [list(results[i : i + 200]) for i in range(0, max(1, len(results)), 200)] if results else [[]]
    owned = http_client is None
    client = http_client or httpx.Client(timeout=30.0)
    sent_batches = 0

    try:
        for chunk in chunks:
            ack_obj = AckV1(
                runnerId=cfg.runner_id,
                cageId=cage_id,
                results=chunk,
                witnessed=witnessed_list,
            )
            ack_wire = ack_obj.to_wire_dict()

            if use_mailbox or not cfg.forge.ack_url:
                if not mailbox_issue_key:
                    raise CliError(
                        ExitCode.CONFIG_ERROR,
                        "forge.ack_url is unset and no --mailbox-issue key was provided for F-S0-04 fallback",
                    )
                ts = now_sec()
                nonce = generate_nonce()
                envelope = build_property_mailbox_ack_envelope(
                    secret,
                    key_id=cfg.forge.hmac_key_id,
                    timestamp_sec=ts,
                    nonce=nonce,
                    ack_obj=ack_wire,
                )
                j_headers = _jira_auth_headers(cfg)
                site = cfg.jira.site.rstrip("/")
                resp = _http_request(
                    client,
                    "PUT",
                    f"{site}/rest/api/3/issue/{mailbox_issue_key}/properties/{MAILBOX_ACK_PROP_KEY}",
                    service="Jira",
                    headers=j_headers,
                    json=envelope,
                )
                _check_http_auth(resp, "Jira")
                if resp.status_code not in (200, 201, 204):
                    raise CliError(
                        ExitCode.TRANSPORT_ERROR,
                        f"Property mailbox ACK PUT failed on {mailbox_issue_key}: HTTP {resp.status_code}",
                    )
                sent_batches += 1
                continue

            raw_body = canonicalize_json(ack_wire)
            for attempt in range(max_attempts):
                ts = now_sec()
                nonce = generate_nonce()
                wt_headers = build_webtrigger_headers(
                    secret,
                    key_id=cfg.forge.hmac_key_id,
                    timestamp_sec=ts,
                    nonce=nonce,
                    trigger_key=NETBOX_ACK_TRIGGER_KEY,
                    raw_body=raw_body,
                )
                try:
                    resp = client.post(cfg.forge.ack_url, headers=wt_headers, content=raw_body.encode("utf-8"))
                except httpx.HTTPError as exc:
                    if attempt == max_attempts - 1:
                        raise CliError(ExitCode.TRANSPORT_ERROR, f"ACK webtrigger network error: {exc}") from exc
                    sleep_fn(min(max_backoff_sec, base_backoff_sec * (2**attempt)))
                    continue

                if resp.status_code in (200, 202, 204):
                    sent_batches += 1
                    break
                if resp.status_code == 409:
                    # Static `duplicate` — already processed idempotently
                    sent_batches += 1
                    break
                if resp.status_code in (401, 403):
                    raise CliError(ExitCode.AUTH_FAILURE, f"ACK webtrigger rejected HMAC auth (HTTP {resp.status_code})")
                if resp.status_code in (429, 503):
                    if attempt == max_attempts - 1:
                        raise CliError(
                            ExitCode.TRANSPORT_ERROR,
                            f"ACK webtrigger still busy after {max_attempts} attempts (HTTP {resp.status_code})",
                        )
                    sleep_fn(min(max_backoff_sec, base_backoff_sec * (2**attempt)))
                    continue
                raise CliError(ExitCode.TRANSPORT_ERROR, f"ACK webtrigger returned HTTP {resp.status_code}")

        return {"ok": True, "batches": sent_batches, "results_sent": len(results)}
    finally:
        if owned:
            client.close()
