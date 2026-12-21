# `netbox-sync-agent` — HOTSWAP-THERMAL Companion CLI (Apache-2.0)

Zero-egress companion runner for **HOTSWAP-THERMAL** on Atlassian Forge.

Because HOTSWAP-THERMAL runs with **zero outbound network egress** (`permissions.external.fetch` is empty — **Runs on Atlassian** eligible), `netbox-sync-agent` runs inside your datacenter network, pulls Ed25519-signed NetBox patch bundles from Jira entity properties (`hotswap_dcim` / `hotswap_dcim_patches_01..32`) or the `netbox-changeset` MCP tool, applies precondition-checked PATCHes to NetBox, posts HMAC-signed ACKs back to Forge static webtriggers, pushes NetBox/telemetry snapshots and XID logs, and performs offline stitched verification of sealed custody exports.

## Installation

Requires **Python ≥ 3.11**.

```bash
cd companion/netbox-sync-agent
pip install -e .
```

Dependencies: `httpx`, `pynacl`, `pydantic`, `typer`, `tomli-w`. Zero telemetry, zero phone-home.

## Configuration & Key Pinning (`~/.config/hotswap/netbox-sync.toml`)

All secrets are supplied **exclusively via environment variables** and are never written to TOML or logs:

```bash
export HOTSWAP_JIRA_API_TOKEN="<atlassian-api-token>"
export HOTSWAP_NETBOX_TOKEN="<netbox-api-token>"
export HOTSWAP_HMAC_SECRET="<one-time-hmac-secret-from-admin-step-3>"
```

Pin the Ed25519 public keys shown in **Jira → Apps → HOTSWAP-THERMAL Setup (Step 3)** and provision NetBox custom fields (`hotswap_custody_seq`, `hotswap_ref`):

```bash
netbox-sync-agent init \
  --bridge-pubkey brg-01=<SPKI_BASE64URL_PUBKEY> \
  --custody-pubkey cus-01=<SPKI_BASE64URL_PUBKEY>
```

Example `~/.config/hotswap/netbox-sync.toml`:

```toml
runner_id = "netbox-sync-agent-01"
transport = "jira-properties" # or "mcp"
state_path = "~/.config/hotswap/state.json"

[jira]
site = "https://your-site.atlassian.net"
email = "ops-bot@example.com"
api_token_env = "HOTSWAP_JIRA_API_TOKEN"
jql = 'issue.property[hotswap_dcim].ackState = "PENDING"'

[forge]
ingest_url = "https://<install-id>.webtrigger.atlassian.app/<telemetry-path>"
ack_url = "https://<install-id>.webtrigger.atlassian.app/<ack-path>"
hmac_key_id = "hmac-01"
hmac_secret_env = "HOTSWAP_HMAC_SECRET"

[forge.bridge_pubkeys]
brg-01 = "<SPKI_BASE64URL_PUBKEY>"

[forge.custody_pubkeys]
cus-01 = "<SPKI_BASE64URL_PUBKEY>"

[netbox]
url = "https://netbox.internal"
token_env = "HOTSWAP_NETBOX_TOKEN"
target_kind = "MODULE" # or "INVENTORY_ITEM"
```

## Commands

| Command | Description |
| :-- | :-- |
| `netbox-sync-agent init` | Verifies NetBox connectivity, creates `hotswap_custody_seq` & `hotswap_ref` custom fields, and pins public keys. |
| `netbox-sync-agent pull [--cage SPC-A]` | Queries `issue.property[hotswap_dcim].ackState = "PENDING"`, verifies torn-read SHA-256 & Ed25519 signature, checks witness monotonicity, and prints the plan. |
| `netbox-sync-agent apply [--execute]` | Defaults to `--dry-run`. Checks `current.serial ∈ {precondition.serial, precondition.altSerial}` (B5 anti-wedge guard) and skips already-converged targets idempotently before PATCHing NetBox. |
| `netbox-sync-agent ack [--mailbox]` | Signs `AckV1` with HMAC-SHA256 (`HOTSWAP-WT-v1`) and POSTs to `netbox-ack-wt` (exponential backoff on 503 `busy`), or writes `hotswap_dcim_ack` for F-S0-04 property mailbox fallback. |
| `netbox-sync-agent snapshot push --from netbox` | Exports NetBox modules/inventory items and pushes chunked `SNAPSHOT_BEGIN`/`CHUNK`/`COMMIT` with canonical `contentSha`. |
| `netbox-sync-agent telemetry push --slot-map map.json` | Runs `nvidia-smi --query-gpu=pci.bus_id,serial,uuid --format=csv,noheader` (or `--input-file`) and pushes a `TELEMETRY` snapshot with host coverage. |
| `netbox-sync-agent xid tail` | Follows `journalctl -k -f` (or `--input-file`), matches `NVRM: Xid`, and batch-signs `SIGNALS` every 5 s or 100 events. |
| `netbox-sync-agent verify-chain --export a.json [--export b.json ...]` | Offline verification of single or stitched sealed custody exports: hashes `LP(channel)` per leg, checks double-entry `Σδ = 0`, verifies every `EPOCH` Merkle root & Ed25519 signature, enforces seam continuity (`seal_k.toHeadHash == first_leg(k+1).prevHash`), and checks witness monotonicity. |
| `netbox-sync-agent daemon --interval 30` | Loops `pull → apply --execute → ack` continuously. |

## Exit Codes

| Code | Meaning |
| :-: | :-- |
| `0` | Success (`OK`) |
| `2` | Configuration or input file error |
| `3` | Authentication / authorization failure (Jira, NetBox, MCP, or Webtrigger HMAC) |
| `4` | Signature invalid, unsigned bundle, Merkle mismatch, or stitched custody seam break |
| `5` | NetBox precondition conflict(s) detected (`PRECONDITION_FAILED`) |
| `6` | Custody fork or rollback alarm (witness monotonicity violated) |
| `7` | Transport / network / torn-read / backpressure error |

## Security Model

1. **Zero Secret Persistence:** Jira API tokens, NetBox API tokens, and Forge Webtrigger HMAC secrets are loaded strictly from environment variables and never logged or written to disk.
2. **Serial Redaction by Default:** GPU serial numbers are redacted in CLI output unless `--verbose` is explicitly passed.
3. **Pinned Ed25519 Trust:** Unsigned bundles, unknown `keyId`s, torn multi-part Jira properties (`bundleSha256` mismatch), or tampered payloads are rejected before any NetBox GET/PATCH occurs.
4. **Anti-Replay & Witness Monotonicity:** Every outbound webtrigger call carries a fresh 24-byte base64url nonce and current Unix timestamp (`±300 s` skew enforced server-side). Local state retains the highest witnessed `(seq, head_hash, sig)` per cage and aborts with exit code `6` on any rollback or fork, alongside a bounded 50,000-entry applied delta LRU.
