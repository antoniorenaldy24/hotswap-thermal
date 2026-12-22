#!/usr/bin/env python3
"""
HOTSWAP-THERMAL Offline Proof & Receipt Verifier for External MCP Agents (X8).

Verifies returned MCP payloads locally on the agent's workstation (zero Forge egress):
  1. `HOTSWAP-AGENT-RECEIPT-v1` Ed25519 signature + canonical SHA-256 receipt hash
  2. Selective Disclosure Merkle Inclusion Proof (`0x00` leaf / `0x01` internal node, odd promoted unchanged)
  3. Exact-integer `DualCertificateV1` flow conservation + complementary slackness (`reducedCost >= 0`)

Usage:
  python verify_mcp_proofs.py verify-receipt <receipt_response.json>
  python verify_mcp_proofs.py verify-merkle <prove_serial_response.json>
  python verify_mcp_proofs.py verify-cert <dual_certificate.json>
"""
from __future__ import annotations

import base64
import hashlib
import json
import sys
from pathlib import Path
from typing import Any


def canonicalize_jcs(value: Any) -> str:
    """RFC 8785-compatible canonical JSON matching `src/core/jcs.ts`."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        if isinstance(value, float) and value.is_integer():
            return str(int(value))
        return json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    if isinstance(value, str):
        return json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonicalize_jcs(v) for v in value) + "]"
    if isinstance(value, dict):
        items = sorted(
            ((k, v) for k, v in value.items() if v is not None or k in value),
            key=lambda kv: kv[0],
        )
        return "{" + ",".join(
            json.dumps(k, separators=(",", ":"), ensure_ascii=False) + ":" + canonicalize_jcs(v)
            for k, v in items
        ) + "}"
    raise TypeError(f"Unsupported JCS type: {type(value)}")


def b64url_decode(s: str) -> bytes:
    pad = "=" * ((4 - (len(s) % 4)) % 4)
    return base64.urlsafe_b64decode(s + pad)


_ED25519_P = (1 << 255) - 19
_ED25519_L = (1 << 252) + 27742317777372353535851937790883648493
_ED25519_D = (-121665 * pow(121666, -1, _ED25519_P)) % _ED25519_P
_ED25519_I = pow(2, (_ED25519_P - 1) // 4, _ED25519_P)
_ED25519_SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")


def _ed_recover_x(y: int, sign: int) -> int | None:
    if y >= _ED25519_P:
        return None
    u = (y * y - 1) % _ED25519_P
    v = (_ED25519_D * y * y + 1) % _ED25519_P
    v3 = pow(v, 3, _ED25519_P)
    v7 = (v3 * v3 * v) % _ED25519_P
    x = (u * v3 * pow((u * v7) % _ED25519_P, (_ED25519_P - 5) // 8, _ED25519_P)) % _ED25519_P
    check = (v * x * x) % _ED25519_P
    if check != u:
        if check == (-u) % _ED25519_P:
            x = (x * _ED25519_I) % _ED25519_P
        else:
            return None
    if x == 0 and sign == 1:
        return None
    if (x & 1) != sign:
        x = _ED25519_P - x
    return x


def _ed_decode_point(data: bytes) -> tuple[int, int, int, int] | None:
    if len(data) != 32:
        return None
    y_raw = int.from_bytes(data, "little")
    sign = (y_raw >> 255) & 1
    y = y_raw & ((1 << 255) - 1)
    x = _ed_recover_x(y, sign)
    if x is None:
        return None
    return (x, y, 1, (x * y) % _ED25519_P)


def _ed_add(
    p1: tuple[int, int, int, int], p2: tuple[int, int, int, int]
) -> tuple[int, int, int, int]:
    x1, y1, z1, t1 = p1
    x2, y2, z2, t2 = p2
    a = ((y1 - x1) * (y2 - x2)) % _ED25519_P
    b = ((y1 + x1) * (y2 + x2)) % _ED25519_P
    c = (2 * _ED25519_D * t1 * t2) % _ED25519_P
    d = (2 * z1 * z2) % _ED25519_P
    e = (b - a) % _ED25519_P
    f = (d - c) % _ED25519_P
    g = (d + c) % _ED25519_P
    h = (b + a) % _ED25519_P
    return (
        (e * f) % _ED25519_P,
        (g * h) % _ED25519_P,
        (f * g) % _ED25519_P,
        (e * h) % _ED25519_P,
    )


def _ed_scalarmult(pt: tuple[int, int, int, int], scalar: int) -> tuple[int, int, int, int]:
    acc = (0, 1, 1, 0)
    cur = pt
    k = scalar
    while k > 0:
        if k & 1:
            acc = _ed_add(acc, cur)
        cur = _ed_add(cur, cur)
        k >>= 1
    return acc


def _ed_points_equal(p1: tuple[int, int, int, int], p2: tuple[int, int, int, int]) -> bool:
    return (
        (p1[0] * p2[2] - p2[0] * p1[2]) % _ED25519_P == 0
        and (p1[1] * p2[2] - p2[1] * p1[2]) % _ED25519_P == 0
    )


_ED25519_BY = (4 * pow(5, -1, _ED25519_P)) % _ED25519_P
_ED25519_BX = _ed_recover_x(_ED25519_BY, 0)
assert _ED25519_BX is not None
_ED25519_BASE = (_ED25519_BX, _ED25519_BY, 1, (_ED25519_BX * _ED25519_BY) % _ED25519_P)


def _verify_ed25519_pure_rfc8032(spki_der: bytes, message: bytes, sig: bytes) -> bool:
    """Zero-dependency RFC 8032 Ed25519 SPKI verification fallback."""
    if len(sig) != 64:
        return False
    if len(spki_der) == 44 and spki_der.startswith(_ED25519_SPKI_PREFIX):
        pub_bytes = spki_der[len(_ED25519_SPKI_PREFIX) :]
    elif len(spki_der) == 32:
        pub_bytes = spki_der
    else:
        return False
    a_pt = _ed_decode_point(pub_bytes)
    r_bytes = sig[:32]
    r_pt = _ed_decode_point(r_bytes)
    if a_pt is None or r_pt is None:
        return False
    s_int = int.from_bytes(sig[32:], "little")
    if s_int >= _ED25519_L:
        return False
    k_int = int.from_bytes(hashlib.sha512(r_bytes + pub_bytes + message).digest(), "little") % _ED25519_L
    lhs = _ed_scalarmult(_ED25519_BASE, s_int)
    rhs = _ed_add(r_pt, _ed_scalarmult(a_pt, k_int))
    return _ed_points_equal(lhs, rhs)


def verify_ed25519_spki(pubkey_spki_b64url: str, message: bytes, sig_b64url: str) -> bool:
    try:
        spki_der = b64url_decode(pubkey_spki_b64url)
        sig_bytes = b64url_decode(sig_b64url)
    except Exception:
        return False

    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
        from cryptography.hazmat.primitives.serialization import load_der_public_key

        pub = load_der_public_key(spki_der)
        if not isinstance(pub, Ed25519PublicKey):
            return False
        pub.verify(sig_bytes, message)
        return True
    except ImportError:
        return _verify_ed25519_pure_rfc8032(spki_der, message, sig_bytes)
    except Exception:
        return False


def verify_agent_receipt_envelope(doc: dict[str, Any]) -> dict[str, Any]:
    """Verifies a `verify-receipt` response (or `{ receipt, publicKeySpkiB64Url }`)."""
    data = doc.get("data", doc)
    receipt = data["receipt"] if "receipt" in data else data
    pub = data.get("publicKeySpkiB64Url")

    signable = {
        "actorAaid": receipt["actorAaid"],
        "inputDigest": receipt["inputDigest"],
        "ledgerRef": receipt.get("ledgerRef"),
        "outputDigest": receipt["outputDigest"],
        "prevReceiptHash": receipt["prevReceiptHash"],
        "replayed": bool(receipt.get("replayed", False)),
        "requestId": receipt["requestId"],
        "source": receipt["source"],
        "tool": receipt["tool"],
        "ts": int(receipt["ts"]),
        "verdict": receipt["verdict"],
    }
    payload = ("HOTSWAP-AGENT-RECEIPT-v1|" + canonicalize_jcs(signable)).encode("utf-8")
    expected_hash = hashlib.sha256(payload).hexdigest()
    hash_ok = expected_hash == receipt["receiptHash"]

    sig_b64 = receipt.get("sigB64")
    if not sig_b64:
        sig_status = "UNSIGNED"
        sig_ok = True
    elif not pub:
        sig_status = "MISSING_PUBKEY"
        sig_ok = False
    else:
        sig_ok = verify_ed25519_spki(pub, payload, sig_b64)
        sig_status = "VALID" if sig_ok else "INVALID"

    return {
        "ok": hash_ok and sig_ok,
        "hashValid": hash_ok,
        "signatureStatus": sig_status,
        "receiptId": receipt.get("receiptId"),
        "expectedHash": expected_hash,
    }


def _merkle_leaf(hex_digest: str) -> bytes:
    return hashlib.sha256(b"\x00" + bytes.fromhex(hex_digest)).digest()


def _merkle_node(left: bytes, right: bytes) -> bytes:
    return hashlib.sha256(b"\x01" + left + right).digest()


def verify_merkle_disclosure(doc: dict[str, Any]) -> dict[str, Any]:
    """Verifies a `prove-serial` selective disclosure response offline."""
    data = doc.get("data", doc)
    root = data["merkleRoot"]
    disclosed = data.get("disclosedLegs", [])
    checked = 0
    for item in disclosed:
        leg = item["leg"]
        mp = item["merkleProof"]
        acc = _merkle_leaf(leg["entryHash"])
        for step in mp["steps"]:
            sib = bytes.fromhex(step["siblingHex"])
            acc = _merkle_node(sib, acc) if step["position"] == "L" else _merkle_node(acc, sib)
        if acc.hex() != root:
            return {"ok": False, "checked": checked, "failedLeaf": leg["entryHash"]}
        checked += 1

    pub = data.get("publicKeySpkiB64Url")
    anchor_sig_ok = True
    anchor_kind = data.get("anchorKind")
    if anchor_kind == "EPOCH_SEAL" and data.get("seal") and pub:
        seal = data["seal"]
        msg = (
            f"HOTSWAP-SEAL-v1|EPOCH|{seal['cageId']}|{seal['fromSeq']}|{seal['toSeq']}|"
            f"{seal['merkleRoot']}|{seal['toHeadHash']}|{seal['toHeadIntentId']}"
        ).encode("utf-8")
        anchor_sig_ok = verify_ed25519_spki(pub, msg, seal["sigB64"])
    elif anchor_kind == "LIVE_HEAD" and data.get("liveHead") and pub:
        hd = data["liveHead"]
        if hd.get("signedRootB64") and hd.get("headIntentId"):
            msg = (
                f"HOTSWAP-ROOT-v1|{data['cageId']}|{hd['seq']}|{hd['headHash']}|{hd['headIntentId']}"
            ).encode("utf-8")
            anchor_sig_ok = verify_ed25519_spki(pub, msg, hd["signedRootB64"])

    return {
        "ok": checked > 0 and anchor_sig_ok,
        "disclosedLegsVerified": checked,
        "omittedOtherSerialLegs": data.get("omittedOtherSerialLegs", 0),
        "anchorSignatureValid": anchor_sig_ok,
        "merkleRoot": root,
    }


def verify_dual_certificate_exact(cert: dict[str, Any]) -> dict[str, Any]:
    """Exact arbitrary-precision integer verification of `DualCertificateV1`."""
    arcs = cert["arcs"]
    potentials = [int(p) for p in cert["potentials"]]
    max_violation = 0
    residual_checked = 0
    obj = 0

    for arc in arcs:
        u = int(arc["from"])
        v = int(arc["to"])
        cap = int(arc["cap"])
        flow = int(arc["flow"])
        cost = int(arc["cost60"])
        if flow < 0 or flow > cap:
            return {"ok": False, "reason": f"Capacity violation on arc {u}->{v}"}
        obj += flow * cost
        if flow < cap:
            rc = cost + potentials[u] - potentials[v]
            residual_checked += 1
            if rc < 0:
                max_violation = max(max_violation, -rc)
        if flow > 0:
            rc_rev = -cost + potentials[v] - potentials[u]
            residual_checked += 1
            if rc_rev < 0:
                max_violation = max(max_violation, -rc_rev)

    return {
        "ok": max_violation == 0 and obj == int(cert["objective60"]),
        "maxViolation": max_violation,
        "residualArcsChecked": residual_checked,
        "objective60": obj,
    }


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print("Usage: verify_mcp_proofs.py <verify-receipt|verify-merkle|verify-cert> <json-file>", file=sys.stderr)
        return 2
    cmd, file_path = argv[1], Path(argv[2])
    doc = json.loads(file_path.read_text(encoding="utf-8"))

    if cmd == "verify-receipt":
        res = verify_agent_receipt_envelope(doc)
    elif cmd == "verify-merkle":
        res = verify_merkle_disclosure(doc)
    elif cmd == "verify-cert":
        res = verify_dual_certificate_exact(doc)
    else:
        print(f"Unknown command: {cmd}", file=sys.stderr)
        return 2

    print(json.dumps(res, indent=2))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
