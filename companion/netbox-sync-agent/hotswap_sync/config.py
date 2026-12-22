"""TOML configuration & persistent bounded LRU state store (`04` §5.10).

Secrets are read strictly from environment variables and NEVER persisted in config or logged.
"""

from __future__ import annotations

import json
import os
import tomllib
from collections import OrderedDict
from pathlib import Path
from typing import Any, Literal

import tomli_w
from pydantic import BaseModel, Field

from .models import CliError, ExitCode

DEFAULT_CONFIG_PATH = Path.home() / ".config" / "hotswap" / "netbox-sync.toml"
DEFAULT_STATE_PATH = Path.home() / ".config" / "hotswap" / "state.json"
MAX_APPLIED_DELTA_LRU = 50_000


class JiraConfig(BaseModel):
    site: str = ""
    email: str = ""
    api_token_env: str = "HOTSWAP_JIRA_API_TOKEN"
    jql: str = 'issue.property[hotswap_dcim].ackState = "PENDING"'


class ForgeConfig(BaseModel):
    ingest_url: str = ""
    ack_url: str = ""
    hmac_key_id: str = ""
    hmac_secret_env: str = "HOTSWAP_HMAC_SECRET"
    bridge_pubkeys: dict[str, str] = Field(default_factory=dict)
    custody_pubkeys: dict[str, str] = Field(default_factory=dict)
    mcp_endpoint: str = ""
    mcp_token_env: str = "HOTSWAP_MCP_TOKEN"


class NetboxConfig(BaseModel):
    url: str = ""
    token_env: str = "HOTSWAP_NETBOX_TOKEN"
    target_kind: Literal["MODULE", "INVENTORY_ITEM"] = "MODULE"
    # ARM-13: Admin-configurable slot-name regex + canonical template (e.g. `h1-c2-r12-n03.GPU4` -> `H1.C2.R12.N03.G04`)
    slot_name_regex: str = (
        r"(?i)^(?P<hall>h\d+)[-_](?P<cage>c\d+)[-_](?P<rack>r\d+)[-_](?P<node>n\d+)[.:/]?(?:gpu|g)(?P<gpu>\d+)$"
    )
    slot_name_template: str = "{hall}.{cage}.{rack}.{node}.G{gpu:02d}"


class AgentConfig(BaseModel):
    runner_id: str = "netbox-sync-agent-01"
    transport: Literal["jira-properties", "mcp"] = "jira-properties"
    state_path: str = str(DEFAULT_STATE_PATH)
    jira: JiraConfig = Field(default_factory=JiraConfig)
    forge: ForgeConfig = Field(default_factory=ForgeConfig)
    netbox: NetboxConfig = Field(default_factory=NetboxConfig)

    def resolve_env_secret(self, env_name: str, label: str) -> str:
        val = os.environ.get(env_name, "").strip()
        if not val:
            raise CliError(
                ExitCode.CONFIG_ERROR,
                f"Required secret environment variable {env_name} ({label}) is not set",
            )
        return val


def load_config(path: Path | None = None) -> AgentConfig:
    cfg_path = path or DEFAULT_CONFIG_PATH
    if not cfg_path.exists():
        raise CliError(ExitCode.CONFIG_ERROR, f"Config file not found: {cfg_path}")
    try:
        raw = tomllib.loads(cfg_path.read_text(encoding="utf-8"))
        return AgentConfig.model_validate(raw)
    except CliError:
        raise
    except Exception as exc:
        raise CliError(ExitCode.CONFIG_ERROR, f"Invalid config TOML at {cfg_path}: {exc}") from exc


def save_config(cfg: AgentConfig, path: Path | None = None) -> Path:
    cfg_path = path or DEFAULT_CONFIG_PATH
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    data = cfg.model_dump(mode="json")
    cfg_path.write_text(tomli_w.dumps(data), encoding="utf-8")
    return cfg_path


class WitnessRecord(BaseModel):
    seq: int
    head_hash: str
    sig: str = ""


class AgentState:
    """Per-cage cursors, witnessed roots (fork/rollback guard), and bounded 50k applied delta LRU."""

    def __init__(
        self,
        path: Path,
        *,
        cursors: dict[str, int] | None = None,
        witnessed: dict[str, WitnessRecord] | None = None,
        applied_deltas: OrderedDict[str, int] | None = None,
        pending_acks: list[dict[str, Any]] | None = None,
        max_lru: int = MAX_APPLIED_DELTA_LRU,
    ) -> None:
        self.path = path
        self.cursors: dict[str, int] = dict(cursors or {})
        self.witnessed: dict[str, WitnessRecord] = dict(witnessed or {})
        self.applied_deltas: OrderedDict[str, int] = OrderedDict(applied_deltas or {})
        self.pending_acks: list[dict[str, Any]] = list(pending_acks or [])
        self.max_lru = max_lru
        self._trim_lru()

    @classmethod
    def load(cls, path: Path, *, max_lru: int = MAX_APPLIED_DELTA_LRU) -> AgentState:
        if not path.exists():
            return cls(path, max_lru=max_lru)
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            witnessed = {
                k: WitnessRecord.model_validate(v)
                for k, v in (raw.get("witnessed") or {}).items()
            }
            applied: OrderedDict[str, int] = OrderedDict()
            for item in raw.get("applied_deltas") or []:
                if isinstance(item, list) and len(item) == 2:
                    applied[str(item[0])] = int(item[1])
                elif isinstance(item, str):
                    applied[item] = 1
            return cls(
                path,
                cursors={str(k): int(v) for k, v in (raw.get("cursors") or {}).items()},
                witnessed=witnessed,
                applied_deltas=applied,
                pending_acks=list(raw.get("pending_acks") or []),
                max_lru=max_lru,
            )
        except Exception as exc:
            raise CliError(ExitCode.CONFIG_ERROR, f"Corrupt state file {path}: {exc}") from exc

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "v": 1,
            "cursors": self.cursors,
            "witnessed": {k: v.model_dump() for k, v in self.witnessed.items()},
            "applied_deltas": [[k, v] for k, v in self.applied_deltas.items()],
            "pending_acks": self.pending_acks,
        }
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        tmp.replace(self.path)

    def _trim_lru(self) -> None:
        while len(self.applied_deltas) > self.max_lru:
            self.applied_deltas.popitem(last=False)

    def mark_delta_applied(self, delta_id: str, applied_at_ms: int) -> None:
        if delta_id in self.applied_deltas:
            self.applied_deltas.move_to_end(delta_id)
        self.applied_deltas[delta_id] = applied_at_ms
        self._trim_lru()

    def has_applied_delta(self, delta_id: str) -> bool:
        return delta_id in self.applied_deltas

    def check_and_record_witness(
        self,
        cage_id: str,
        seq: int,
        head_hash: str | None = None,
        sig: str = "",
    ) -> None:
        """Enforces strict witness monotonicity (`04` §5.10, exit 6 on fork or rollback).

        Works both with full `(seq, head_hash)` witnesses AND seq-only `perCageHead` witnesses from MCP.
        """
        prev = self.witnessed.get(cage_id)
        if prev is not None:
            if seq < prev.seq:
                raise CliError(
                    ExitCode.FORK_ROLLBACK_ALARM,
                    f"Rollback detected on cage {cage_id}: observed seq {seq} < witnessed seq {prev.seq}",
                )
            if seq == prev.seq and head_hash and prev.head_hash and head_hash != prev.head_hash:
                raise CliError(
                    ExitCode.FORK_ROLLBACK_ALARM,
                    f"Fork detected on cage {cage_id} at seq {seq}: hash {head_hash[:12]} != witnessed {prev.head_hash[:12]}",
                )
        effective_hash = (
            head_hash
            if head_hash
            else (prev.head_hash if prev is not None and seq == prev.seq else "")
        )
        effective_sig = sig if sig else (prev.sig if prev is not None and seq == prev.seq else "")
        self.witnessed[cage_id] = WitnessRecord(seq=seq, head_hash=effective_hash, sig=effective_sig)
        if seq > self.cursors.get(cage_id, 0):
            self.cursors[cage_id] = seq
