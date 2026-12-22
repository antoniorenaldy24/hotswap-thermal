"""Typer CLI entrypoint for `netbox-sync-agent` (`04` §5.10, Apache-2.0)."""

from __future__ import annotations

import json
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Optional

import httpx
import typer

from .bridge_client import (
    apply_deltas,
    init_netbox_custom_fields,
    pull_pending_bundles,
    send_signed_ack,
)
from .config import (
    DEFAULT_CONFIG_PATH,
    AgentConfig,
    AgentState,
    load_config,
    save_config,
)
from .crypto import redact_serials
from .ingest import (
    export_rows_from_netbox,
    parse_nvidia_smi_csv,
    push_snapshot_rows,
    run_local_nvidia_smi_query,
    tail_and_push_xid_stream,
)
from .models import AckResultItem, CliError, ExitCode
from .verify_chain import load_export_bundle, verify_stitched_exports

app = typer.Typer(
    name="netbox-sync-agent",
    help="HOTSWAP-THERMAL zero-egress NetBox bridge, signed telemetry pusher, and offline custody chain verifier.",
    add_completion=False,
)
snapshot_app = typer.Typer(help="Push NetBox inventory snapshots to Forge.")
telemetry_app = typer.Typer(help="Push host GPU telemetry snapshots to Forge.")
xid_app = typer.Typer(help="Tail kernel logs for NVRM XID faults and batch-sign to Forge.")

app.add_typer(snapshot_app, name="snapshot")
app.add_typer(telemetry_app, name="telemetry")
app.add_typer(xid_app, name="xid")


def _echo(msg: str, *, verbose: bool = False) -> None:
    typer.echo(redact_serials(msg, verbose=verbose))


def _handle_cli_error(exc: CliError | httpx.HTTPError, *, verbose: bool = False) -> None:
    if isinstance(exc, httpx.HTTPError):
        typer.echo(redact_serials(f"ERROR [TRANSPORT_ERROR]: {exc}", verbose=verbose), err=True)
        raise typer.Exit(code=int(ExitCode.TRANSPORT_ERROR))
    typer.echo(redact_serials(f"ERROR [{exc.code.name}]: {exc.message}", verbose=verbose), err=True)
    raise typer.Exit(code=int(exc.code))


@app.command("init")
def cmd_init(
    config: Path = typer.Option(DEFAULT_CONFIG_PATH, "--config", "-c", help="Path to TOML config file"),
    bridge_pubkey: list[str] = typer.Option(
        [],
        "--bridge-pubkey",
        help="Pin bridge Ed25519 public key as KEY_ID=BASE64URL (repeatable)",
    ),
    custody_pubkey: list[str] = typer.Option(
        [],
        "--custody-pubkey",
        help="Pin custody Ed25519 public key as KEY_ID=BASE64URL (repeatable)",
    ),
    skip_netbox: bool = typer.Option(False, "--skip-netbox", help="Pin keys into config without contacting NetBox"),
    verbose: bool = typer.Option(False, "--verbose", "-v"),
) -> None:
    """Verify NetBox connectivity, create custom fields `hotswap_custody_seq` & `hotswap_ref`, and pin public keys."""
    try:
        cfg = load_config(config) if config.exists() else AgentConfig()
        for entry in bridge_pubkey:
            if "=" not in entry:
                raise CliError(ExitCode.CONFIG_ERROR, f"Invalid --bridge-pubkey format '{entry}', expected KEY_ID=B64")
            kid, b64 = entry.split("=", 1)
            cfg.forge.bridge_pubkeys[kid.strip()] = b64.strip()
        for entry in custody_pubkey:
            if "=" not in entry:
                raise CliError(ExitCode.CONFIG_ERROR, f"Invalid --custody-pubkey format '{entry}', expected KEY_ID=B64")
            kid, b64 = entry.split("=", 1)
            cfg.forge.custody_pubkeys[kid.strip()] = b64.strip()

        if not skip_netbox:
            res = init_netbox_custom_fields(cfg)
            _echo(f"NetBox verified ({res['netbox_url']}); custom fields ensured: {', '.join(res['custom_fields'])}", verbose=verbose)
        saved = save_config(cfg, config)
        _echo(
            f"Saved config to {saved} (bridge keys pinned: {len(cfg.forge.bridge_pubkeys)}, custody keys pinned: {len(cfg.forge.custody_pubkeys)})",
            verbose=verbose,
        )
    except (CliError, httpx.HTTPError) as exc:
        _handle_cli_error(exc, verbose=verbose)


@app.command("pull")
def cmd_pull(
    config: Path = typer.Option(DEFAULT_CONFIG_PATH, "--config", "-c"),
    cage: Optional[str] = typer.Option(None, "--cage", help="Filter to a single cage ID"),
    json_out: bool = typer.Option(False, "--json", help="Print plan summary as JSON"),
    verbose: bool = typer.Option(False, "--verbose", "-v"),
) -> None:
    """Query pending Jira bridge properties (or MCP netbox-changeset), verify Ed25519 signatures, and print plan."""
    try:
        cfg = load_config(config)
        state = AgentState.load(Path(cfg.state_path))
        bundles = pull_pending_bundles(cfg, state, cage_filter=cage)
        if cfg.transport == "mcp":
            state.save()
        if json_out:
            out = [
                {
                    "issueKey": b.issue_key,
                    "cageId": b.cage_id,
                    "deltaSeq": b.delta_seq,
                    "bundleSha256": b.bundle_sha256,
                    "deltaCount": len(b.deltas),
                }
                for b in bundles
            ]
            typer.echo(json.dumps(out, indent=2))
            return
        total = sum(len(b.deltas) for b in bundles)
        _echo(f"Verified {len(bundles)} signed bundle(s) ({total} delta(s)).", verbose=verbose)
        for b in bundles:
            _echo(
                f"  {b.issue_key} [{b.cage_id}] seq={b.delta_seq} key={b.key_id} deltas={len(b.deltas)} sha={b.bundle_sha256[:12]}",
                verbose=verbose,
            )
    except (CliError, httpx.HTTPError) as exc:
        _handle_cli_error(exc, verbose=verbose)


@app.command("apply")
def cmd_apply(
    config: Path = typer.Option(DEFAULT_CONFIG_PATH, "--config", "-c"),
    cage: Optional[str] = typer.Option(None, "--cage"),
    execute: bool = typer.Option(
        False,
        "--execute/--dry-run",
        help="Execute NetBox PATCH writes (default: --dry-run)",
    ),
    verbose: bool = typer.Option(False, "--verbose", "-v"),
) -> None:
    """Apply verified deltas to NetBox (`--dry-run` default; `--execute` persists PATCH + queues ACK results in state)."""
    try:
        cfg = load_config(config)
        state = AgentState.load(Path(cfg.state_path))
        bundles = pull_pending_bundles(cfg, state, cage_filter=cage)
        if cfg.transport == "mcp":
            state.save()
        all_deltas = [d for b in bundles for d in b.deltas]
        outcome = apply_deltas(cfg, state, all_deltas, execute=execute)
        if execute and outcome.results:
            for b in bundles:
                b_ids = {d.deltaId for d in b.deltas}
                b_res = [r.to_wire_dict() for r in outcome.results if r.deltaId in b_ids]
                if b_res:
                    state.pending_acks.append(
                        {"issueKey": b.issue_key, "cageId": b.cage_id, "results": b_res}
                    )
            state.save()
        mode = "EXECUTE" if execute else "DRY-RUN"
        _echo(
            f"[{mode}] applied={outcome.applied_count} idempotent={outcome.idempotent_count} conflicts={outcome.conflict_count}",
            verbose=verbose,
        )
        if outcome.conflict_count > 0:
            raise typer.Exit(code=int(ExitCode.PRECONDITION_CONFLICT))
    except (CliError, httpx.HTTPError) as exc:
        _handle_cli_error(exc, verbose=verbose)


@app.command("ack")
def cmd_ack(
    config: Path = typer.Option(DEFAULT_CONFIG_PATH, "--config", "-c"),
    mailbox: bool = typer.Option(False, "--mailbox", help="Use F-S0-04 Jira property mailbox fallback"),
    mailbox_issue: Optional[str] = typer.Option(None, "--mailbox-issue", help="Override Jira bridge issue key for mailbox ACK"),
    verbose: bool = typer.Option(False, "--verbose", "-v"),
) -> None:
    """Send signed HMAC ACKs for applied/rejected deltas to `netbox-ack-wt` (or F-S0-04 property mailbox)."""
    try:
        cfg = load_config(config)
        state = AgentState.load(Path(cfg.state_path))
        if not state.pending_acks:
            _echo("No pending ACK batches queued in state.", verbose=verbose)
            return
        remaining: list[dict] = []
        sent_total = 0
        for batch in state.pending_acks:
            items = [AckResultItem.model_validate(r) for r in batch.get("results") or []]
            send_signed_ack(
                cfg,
                state,
                cage_id=str(batch.get("cageId") or "SPC-Z"),
                results=items,
                mailbox_issue_key=mailbox_issue or batch.get("issueKey"),
                use_mailbox=mailbox,
            )
            sent_total += len(items)
        state.pending_acks = remaining
        state.save()
        _echo(f"Signed ACK sent for {sent_total} delta result(s).", verbose=verbose)
    except (CliError, httpx.HTTPError) as exc:
        _handle_cli_error(exc, verbose=verbose)


@snapshot_app.command("push")
def cmd_snapshot_push(
    config: Path = typer.Option(DEFAULT_CONFIG_PATH, "--config", "-c"),
    from_source: str = typer.Option("netbox", "--from", help="Snapshot source (netbox)"),
    verbose: bool = typer.Option(False, "--verbose", "-v"),
) -> None:
    """Export NetBox modules/inventory items and push a signed chunked NETBOX snapshot."""
    try:
        if from_source != "netbox":
            raise CliError(ExitCode.CONFIG_ERROR, f"Unsupported snapshot source '{from_source}', expected 'netbox'")
        cfg = load_config(config)
        rows = export_rows_from_netbox(cfg)
        res = push_snapshot_rows(cfg, kind="NETBOX", rows=rows)
        _echo(
            f"NETBOX snapshot {res['snapshotId']} committed: rows={res['rows']} chunks={res['chunks']} sha={res['contentSha'][:12]}",
            verbose=verbose,
        )
    except (CliError, httpx.HTTPError) as exc:
        _handle_cli_error(exc, verbose=verbose)


@telemetry_app.command("push")
def cmd_telemetry_push(
    config: Path = typer.Option(DEFAULT_CONFIG_PATH, "--config", "-c"),
    host: str = typer.Option(socket.gethostname(), "--host", help="Host name recorded in coverage[]"),
    slot_map: Path = typer.Option(..., "--slot-map", help="JSON mapping PCI bus ID or GPU index -> canonical slot_path"),
    input_file: Optional[Path] = typer.Option(None, "--input-file", help="Read nvidia-smi CSV from file instead of executing nvidia-smi"),
    verbose: bool = typer.Option(False, "--verbose", "-v"),
) -> None:
    """Push a signed TELEMETRY snapshot from local `nvidia-smi` (or CSV file) with host coverage."""
    try:
        cfg = load_config(config)
        if not slot_map.exists():
            raise CliError(ExitCode.CONFIG_ERROR, f"Slot map file not found: {slot_map}")
        mapping = json.loads(slot_map.read_text(encoding="utf-8"))
        csv_text = input_file.read_text(encoding="utf-8") if input_file else run_local_nvidia_smi_query()
        rows = parse_nvidia_smi_csv(csv_text, host=host, pci_to_slot=mapping)
        res = push_snapshot_rows(cfg, kind="TELEMETRY", rows=rows, coverage=[host])
        _echo(
            f"TELEMETRY snapshot {res['snapshotId']} committed for host {host}: rows={res['rows']} sha={res['contentSha'][:12]}",
            verbose=verbose,
        )
    except (CliError, httpx.HTTPError) as exc:
        _handle_cli_error(exc, verbose=verbose)


@xid_app.command("tail")
def cmd_xid_tail(
    config: Path = typer.Option(DEFAULT_CONFIG_PATH, "--config", "-c"),
    host: str = typer.Option(socket.gethostname(), "--host"),
    input_file: Optional[Path] = typer.Option(None, "--input-file", help="Read kernel log from file instead of journalctl -k -f"),
    flush_sec: float = typer.Option(5.0, "--flush-sec", help="Flush interval seconds (default 5)"),
    batch_max: int = typer.Option(100, "--batch-max", help="Max events per batch (default 100)"),
    verbose: bool = typer.Option(False, "--verbose", "-v"),
) -> None:
    """Follow `journalctl -k -f` (or file), match `NVRM: Xid`, and batch-sign `SIGNALS` to `telemetry-ingest-wt`."""
    try:
        cfg = load_config(config)
        if input_file is not None:
            if not input_file.exists():
                raise CliError(ExitCode.CONFIG_ERROR, f"Input log file not found: {input_file}")
            with input_file.open("r", encoding="utf-8", errors="replace") as fh:
                res = tail_and_push_xid_stream(
                    cfg,
                    fh,
                    host=host,
                    batch_max=batch_max,
                    flush_interval_sec=flush_sec,
                )
        else:
            proc = subprocess.Popen(
                ["journalctl", "-k", "-f", "--no-pager"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            assert proc.stdout is not None
            try:
                res = tail_and_push_xid_stream(
                    cfg,
                    proc.stdout,
                    host=host,
                    batch_max=batch_max,
                    flush_interval_sec=flush_sec,
                )
            finally:
                proc.terminate()
        _echo(f"XID tail completed: batches={res['batches_sent']} events={res['events_sent']}", verbose=verbose)
    except (CliError, httpx.HTTPError) as exc:
        _handle_cli_error(exc, verbose=verbose)


@app.command("verify-chain")
def cmd_verify_chain(
    export: list[Path] = typer.Option(..., "--export", help="Sealed custody export JSON file (repeatable for stitched verification)"),
    pubkey: list[str] = typer.Option([], "--pubkey", help="Pinned Ed25519 custody public key KEY_ID=BASE64URL (repeatable)"),
    state_path: Optional[Path] = typer.Option(None, "--state-path", help="Optional witness state file for fork/rollback detection (exit 6)"),
    allow_unsigned: bool = typer.Option(False, "--allow-unsigned", help="Explicitly permit UNSIGNED outage heads even when --pubkey is pinned"),
    verbose: bool = typer.Option(False, "--verbose", "-v"),
) -> None:
    """Offline verification of one or more stitched sealed custody exports (`C2-P6`, `T-CLI-11`)."""
    try:
        pinned: dict[str, str] = {}
        for entry in pubkey:
            if "=" not in entry:
                raise CliError(ExitCode.CONFIG_ERROR, f"Invalid --pubkey '{entry}', expected KEY_ID=BASE64URL")
            kid, b64 = entry.split("=", 1)
            pinned[kid.strip()] = b64.strip()
        bundles = [load_export_bundle(p) for p in export]
        state = AgentState.load(state_path) if state_path else None
        summary = verify_stitched_exports(
            bundles,
            pinned_pubkeys=pinned if pinned else None,
            state=state,
            allow_unsigned=allow_unsigned,
        )
        _echo(
            f"CHAIN VALID [{summary.cage_id}]: exports={summary.exports_verified} blocks={summary.blocks_verified} "
            f"legs={summary.legs_verified} seals={summary.seals_verified} seams={summary.seams_verified} "
            f"head=#{summary.head_seq} ({summary.head_hash[:12]}) root_sig={summary.root_signature_status}",
            verbose=verbose,
        )
    except (CliError, httpx.HTTPError) as exc:
        _handle_cli_error(exc, verbose=verbose)


@app.command("daemon")
def cmd_daemon(
    config: Path = typer.Option(DEFAULT_CONFIG_PATH, "--config", "-c"),
    interval_sec: float = typer.Option(30.0, "--interval", help="Poll interval in seconds"),
    iterations: int = typer.Option(0, "--iterations", help="Number of cycles to run (0 = infinite)"),
    cage: Optional[str] = typer.Option(None, "--cage"),
    mailbox: bool = typer.Option(False, "--mailbox"),
    verbose: bool = typer.Option(False, "--verbose", "-v"),
) -> None:
    """Loop `pull -> apply --execute -> ack` every N seconds."""
    try:
        cfg = load_config(config)
        cycle = 0
        while iterations == 0 or cycle < iterations:
            cycle += 1
            state = AgentState.load(Path(cfg.state_path))
            bundles = pull_pending_bundles(cfg, state, cage_filter=cage)
            if cfg.transport == "mcp":
                state.save()
            for b in bundles:
                if not b.deltas:
                    continue
                outcome = apply_deltas(cfg, state, b.deltas, execute=True)
                send_signed_ack(
                    cfg,
                    state,
                    cage_id=b.cage_id,
                    results=outcome.results,
                    mailbox_issue_key=b.issue_key if b.issue_key != "MCP" else None,
                    use_mailbox=mailbox,
                )
                _echo(
                    f"Cycle {cycle} [{b.issue_key}/{b.cage_id}]: applied={outcome.applied_count} idempotent={outcome.idempotent_count} conflicts={outcome.conflict_count}",
                    verbose=verbose,
                )
            if iterations == 0 or cycle < iterations:
                time.sleep(interval_sec)
    except (CliError, httpx.HTTPError) as exc:
        _handle_cli_error(exc, verbose=verbose)


def main() -> None:
    app()


if __name__ == "__main__":
    main()
