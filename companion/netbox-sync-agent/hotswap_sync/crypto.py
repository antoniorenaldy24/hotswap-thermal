"""Cryptographic primitives mirroring `src/core/custodyCrypto.ts`, `src/core/merkle.ts`, and `src/platform/crypto.ts`.

All hashes, length-prefixed encodings (`LP(x)`), domain-separated Merkle roots, Ed25519 SPKI verification
via PyNaCl, and Webtrigger HMAC-SHA256 signatures are byte-for-byte identical to the Forge TypeScript core.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
import struct
from typing import Any, Mapping, Sequence

from nacl.exceptions import BadSignatureError
from nacl.signing import VerifyKey

from .jcs import canonicalize_json

DOMAIN_LEG = "HOTSWAP-LEG-v1"
DOMAIN_GENESIS = "HOTSWAP-GENESIS-v1"
DOMAIN_ROOT = "HOTSWAP-ROOT-v1"
DOMAIN_SEAL = "HOTSWAP-SEAL-v1"
DOMAIN_NETBOX_BUNDLE = "HOTSWAP-NETBOX-BUNDLE-v1"
WEBTRIGGER_HMAC_DOMAIN = "HOTSWAP-WT-v1"

TELEMETRY_TRIGGER_KEY = "telemetry-ingest-wt"
NETBOX_ACK_TRIGGER_KEY = "netbox-ack-wt"

# Fixed ASN.1 SubjectPublicKeyInfo (SPKI) DER prefix for Ed25519 (OID 1.3.101.112)
ED25519_SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")

LEAF_PREFIX = b"\x00"
NODE_PREFIX = b"\x01"

_SERIAL_LOG_RE = re.compile(
    r"\b(?:(?:SN|DEMO|GPU|NV|S/N:)[A-Z0-9_-]{3,}|\d{10,16})\b",
    re.IGNORECASE,
)


def to_base64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def from_base64url(text: str) -> bytes:
    cleaned = text.strip()
    pad = "=" * ((4 - (len(cleaned) % 4)) % 4)
    return base64.urlsafe_b64decode(cleaned + pad)


def sha256_bytes(data: bytes | str) -> bytes:
    raw = data.encode("utf-8") if isinstance(data, str) else data
    return hashlib.sha256(raw).digest()


def sha256_hex(data: bytes | str) -> str:
    raw = data.encode("utf-8") if isinstance(data, str) else data
    return hashlib.sha256(raw).hexdigest()


def encode_length_prefixed_fields(fields: Sequence[str]) -> bytes:
    """`LP(x)`: 4-byte unsigned big-endian byte length followed by UTF-8 bytes of `x`."""
    chunks: list[bytes] = []
    for field in fields:
        enc = field.encode("utf-8")
        chunks.append(struct.pack(">I", len(enc)))
        chunks.append(enc)
    return b"".join(chunks)


def compute_leg_entry_hash(leg: Mapping[str, Any]) -> str:
    """Computes canonical `entry_hash` (`02` §3.5, B8: `LP(channel)` hashed)."""
    payload = encode_length_prefixed_fields(
        [
            DOMAIN_LEG,
            str(leg["cageId"]),
            str(int(leg["seq"])),
            str(int(leg["leg"])),
            str(leg["intentId"]),
            str(leg["serial"]),
            str(leg["locRef"]),
            str(int(leg["delta"])),
            str(leg["eventType"]),
            str(leg["channel"]),
            str(int(leg["serialVersion"])),
            str(leg["actorAaid"]),
            "" if leg.get("issueKey") is None else str(leg["issueKey"]),
            "" if leg.get("waveId") is None else str(leg["waveId"]),
            str(int(leg["createdAt"])),
            str(leg["prevHash"]),
        ]
    )
    return sha256_hex(payload)


def compute_genesis_head_hash(cage_id: str) -> str:
    return sha256_hex(f"{DOMAIN_GENESIS}|{cage_id}")


def build_root_sign_payload(cage_id: str, seq: int, head_hash: str, head_intent_id: str) -> bytes:
    return f"{DOMAIN_ROOT}|{cage_id}|{seq}|{head_hash}|{head_intent_id}".encode("utf-8")


def build_epoch_seal_sign_payload(
    cage_id: str,
    from_seq: int,
    to_seq: int,
    merkle_root: str,
    to_head_hash: str,
    to_head_intent_id: str,
) -> bytes:
    return (
        f"{DOMAIN_SEAL}|EPOCH|{cage_id}|{from_seq}|{to_seq}|{merkle_root}|{to_head_hash}|{to_head_intent_id}"
    ).encode("utf-8")


def build_archive_seal_sign_payload(
    serial: str,
    merkle_root: str,
    lineage_digest: str,
    epoch_refs: Sequence[Mapping[str, Any]],
) -> bytes:
    sorted_refs = sorted(
        epoch_refs,
        key=lambda r: (str(r["cageId"]), int(r["prunedThroughSeq"]), str(r["sealId"])),
    )
    refs_hash = sha256_hex(canonicalize_json(sorted_refs))
    return f"{DOMAIN_SEAL}|ARCHIVE_SERIAL|{serial}|{merkle_root}|{lineage_digest}|{refs_hash}".encode("utf-8")


def build_netbox_bundle_sign_payload(canonical_sha256: str) -> bytes:
    return f"{DOMAIN_NETBOX_BUNDLE}|{canonical_sha256}".encode("utf-8")


def compute_merkle_root(leaf_hashes: Sequence[str]) -> str:
    """Domain-separated binary Merkle root matching `src/core/merkle.ts` byte-for-byte.

    - Leaf: `SHA-256(0x00 || hexToBytes(h))`
    - Internal: `SHA-256(0x01 || L32 || R32)`
    - Odd trailing node promoted unchanged.
    """
    if not leaf_hashes:
        return sha256_hex(LEAF_PREFIX)

    level = [sha256_bytes(LEAF_PREFIX + bytes.fromhex(h)) for h in leaf_hashes]
    while len(level) > 1:
        nxt: list[bytes] = []
        for i in range(0, len(level), 2):
            if i + 1 < len(level):
                nxt.append(sha256_bytes(NODE_PREFIX + level[i] + level[i + 1]))
            else:
                nxt.append(level[i])
        level = nxt
    return level[0].hex()


def extract_ed25519_raw_pubkey(pubkey_b64url: str) -> bytes:
    """Extracts 32-byte raw Ed25519 public key from SPKI DER base64url (44 bytes) or raw 32-byte base64url."""
    raw = from_base64url(pubkey_b64url)
    if len(raw) == 44 and raw.startswith(ED25519_SPKI_PREFIX):
        return raw[12:]
    if len(raw) == 32:
        return raw
    raise ValueError(f"Invalid Ed25519 public key length/header ({len(raw)} bytes)")


def verify_ed25519(pubkey_b64url: str, message: bytes | str, sig_b64url: str) -> bool:
    """Verifies an Ed25519 base64url signature against an SPKI DER base64url (or raw 32B) public key via PyNaCl."""
    try:
        raw_pub = extract_ed25519_raw_pubkey(pubkey_b64url)
        sig = from_base64url(sig_b64url)
        if len(sig) != 64:
            return False
        payload = message.encode("utf-8") if isinstance(message, str) else message
        VerifyKey(raw_pub).verify(payload, sig)
        return True
    except (ValueError, BadSignatureError, Exception):
        return False


def generate_nonce(byte_len: int = 24) -> str:
    """Generates a cryptographically secure 16–32 byte base64url nonce."""
    if not (16 <= byte_len <= 32):
        raise ValueError("Nonce byte_len must be between 16 and 32")
    return to_base64url(secrets.token_bytes(byte_len))


def compute_webtrigger_signature(
    secret: str,
    *,
    key_id: str,
    timestamp_sec: int | str,
    nonce: str,
    trigger_key: str,
    raw_body: str,
) -> str:
    """Computes `v1=<hex>` HMAC-SHA256 matching `src/platform/crypto.ts:computeWebtriggerSignature`."""
    body_sha = sha256_hex(raw_body)
    canonical = "\n".join(
        [
            WEBTRIGGER_HMAC_DOMAIN,
            key_id,
            str(timestamp_sec),
            nonce,
            trigger_key,
            body_sha,
        ]
    )
    digest = hmac.new(secret.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"v1={digest}"


def build_webtrigger_headers(
    secret: str,
    *,
    key_id: str,
    timestamp_sec: int,
    nonce: str,
    trigger_key: str,
    raw_body: str,
) -> dict[str, str]:
    sig = compute_webtrigger_signature(
        secret,
        key_id=key_id,
        timestamp_sec=timestamp_sec,
        nonce=nonce,
        trigger_key=trigger_key,
        raw_body=raw_body,
    )
    return {
        "Content-Type": "application/json",
        "X-Hotswap-Key-Id": key_id,
        "X-Hotswap-Timestamp": str(timestamp_sec),
        "X-Hotswap-Nonce": nonce,
        "X-Hotswap-Signature": sig,
    }


def build_property_mailbox_ack_envelope(
    secret: str,
    *,
    key_id: str,
    timestamp_sec: int,
    nonce: str,
    ack_obj: Mapping[str, Any],
) -> dict[str, Any]:
    """Builds the F-S0-04 `hotswap_dcim_ack` property mailbox envelope matching `src/workers/jobs/propertyMailbox.ts`."""
    raw_body = canonicalize_json(ack_obj)
    sig = compute_webtrigger_signature(
        secret,
        key_id=key_id,
        timestamp_sec=timestamp_sec,
        nonce=nonce,
        trigger_key=NETBOX_ACK_TRIGGER_KEY,
        raw_body=raw_body,
    )
    return {
        "keyId": key_id,
        "timestamp": timestamp_sec,
        "nonce": nonce,
        "signature": sig,
        "rawBody": raw_body,
        "ack": dict(ack_obj),
    }


def redact_serials(text: str, *, verbose: bool = False) -> str:
    """Redacts GPU serial numbers in CLI logs unless `--verbose` is set (`04` §5.10 Security)."""
    if verbose:
        return text
    return _SERIAL_LOG_RE.sub("[REDACTED-SERIAL]", text)
