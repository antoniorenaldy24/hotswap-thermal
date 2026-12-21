"""Pydantic v2 contracts & CLI exit codes matching `src/contracts/netbox.ts` and `04` §5.10."""

from __future__ import annotations

from enum import IntEnum
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class ExitCode(IntEnum):
    """Normative CLI exit codes (`04_INTEGRATIONS_MCP_AGENT_LLM_NETBOX.md` §5.10)."""

    OK = 0
    CONFIG_ERROR = 2
    AUTH_FAILURE = 3
    SIG_INVALID = 4
    PRECONDITION_CONFLICT = 5
    FORK_ROLLBACK_ALARM = 6
    TRANSPORT_ERROR = 7


class CliError(Exception):
    def __init__(self, code: ExitCode, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class NetboxSelector(BaseModel):
    model_config = ConfigDict(extra="ignore")
    device: str
    module_bay: str | None = None
    inventory_item: str | None = None


class NetboxTarget(BaseModel):
    model_config = ConfigDict(extra="ignore")
    kind: Literal["MODULE", "INVENTORY_ITEM"]
    id: int | None = None
    selector: NetboxSelector


class NetboxPrecondition(BaseModel):
    model_config = ConfigDict(extra="ignore")
    serial: str | None = None
    altSerial: str | None = None


class NetboxPatchCustomFields(BaseModel):
    model_config = ConfigDict(extra="ignore")
    hotswap_custody_seq: int
    hotswap_ref: str


class NetboxPatchBody(BaseModel):
    model_config = ConfigDict(extra="ignore")
    serial: str
    custom_fields: NetboxPatchCustomFields


class NetboxPatchRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    method: Literal["PATCH"]
    path: str
    body: NetboxPatchBody


class NetboxDeltaV1(BaseModel):
    model_config = ConfigDict(extra="ignore")
    v: Literal[1]
    deltaId: str
    cageId: str
    custodySeq: int
    slotPath: str
    origin: str
    target: NetboxTarget
    precondition: NetboxPrecondition
    request: NetboxPatchRequest


class HotswapDcimHeaderV1(BaseModel):
    model_config = ConfigDict(extra="ignore")
    v: Literal[1]
    ackState: Literal["PENDING", "ACKED", "REJECTED", "NONE"]
    deltaSeq: int
    cageId: str
    pendingCount: int
    bundleParts: int = Field(ge=0, le=32)
    bundleSha256: str
    updatedAt: int


class HotswapDcimPatchPartV1(BaseModel):
    model_config = ConfigDict(extra="ignore")
    v: Literal[1]
    part: int = Field(ge=1, le=32)
    parts: int = Field(ge=1, le=32)
    issueKey: str
    cageId: str
    deltas: list[NetboxDeltaV1]
    keyId: str
    sig: str


class AckResultItem(BaseModel):
    deltaId: str
    outcome: Literal["ACKED", "REJECTED"]
    reason: str | None = None
    netboxObjectId: int | None = None
    appliedAt: int

    def to_wire_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "deltaId": self.deltaId,
            "outcome": self.outcome,
            "appliedAt": self.appliedAt,
        }
        if self.reason is not None:
            out["reason"] = self.reason
        if self.netboxObjectId is not None:
            out["netboxObjectId"] = self.netboxObjectId
        return out


class WitnessedHead(BaseModel):
    cageId: str
    seq: int
    headHash: str


class AckV1(BaseModel):
    v: Literal[1] = 1
    runnerId: str
    cageId: str
    results: list[AckResultItem] = Field(max_length=200)
    witnessed: list[WitnessedHead] = Field(default_factory=list)

    def to_wire_dict(self) -> dict[str, Any]:
        return {
            "v": 1,
            "runnerId": self.runnerId,
            "cageId": self.cageId,
            "results": [r.to_wire_dict() for r in self.results],
            "witnessed": [w.model_dump() for w in self.witnessed],
        }


class CustodyLegV1(BaseModel):
    model_config = ConfigDict(extra="ignore")
    cageId: str
    seq: int
    leg: int
    intentId: str
    prevIntentId: str | None = None
    serial: str
    locRef: str
    delta: int
    eventType: str
    channel: str
    serialVersion: int
    actorAaid: str
    issueKey: str | None = None
    waveId: str | None = None
    prevHash: str
    entryHash: str
    commitState: str = "COMMITTED"
    createdAt: int


class CustodySealV1(BaseModel):
    model_config = ConfigDict(extra="ignore")
    sealId: str
    cageId: str | None = None
    kind: Literal["EPOCH", "ARCHIVE_SERIAL"]
    serial: str | None = None
    fromSeq: int = 0
    toSeq: int = 0
    legCount: int
    merkleRoot: str
    toHeadHash: str | None = None
    toHeadIntentId: str | None = None
    epochRefs: list[dict[str, Any]] | None = None
    sigB64: str
    sigKeyId: str
    sealedAt: int
    exportedAt: int = 0
    exportSha256: str | None = None


class ExportedHeadV1(BaseModel):
    model_config = ConfigDict(extra="ignore")
    seq: int
    headHash: str
    headIntentId: str | None = None
    prunedThroughSeq: int = 0
    prunedAnchorHash: str | None = None
    prunedSealId: str | None = None
    signedRootB64: str | None = None
    sigKeyId: str | None = None


class ExportedPublicKey(BaseModel):
    model_config = ConfigDict(extra="ignore")
    keyId: str
    pubkeyB64: str
    purpose: str = "CUSTODY"


class SealedExportBundleV1(BaseModel):
    model_config = ConfigDict(extra="ignore")
    v: Literal[1]
    cageId: str
    exportedAt: int
    head: ExportedHeadV1
    publicKeys: list[ExportedPublicKey] = Field(default_factory=list)
    seals: list[CustodySealV1] = Field(default_factory=list)
    legs: list[CustodyLegV1] = Field(default_factory=list)
