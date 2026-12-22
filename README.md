# `HOTSWAP-THERMAL`

**Zero-Egress GPU Hot-Swap Operations, Certified Min-Cost Flow Spares Planning, Signed Custody Ledger & Bidirectional NetBox Sync on Atlassian Forge**

> **Competition:** Atlassian Codegeist 2026 — **Apps for Specialized Industries** (Bonus: **Best App with Atlassian MCP**)
> **Platform Posture:** **Runs on Atlassian ELIGIBLE** (zero external egress) · Pure Deterministic Core · 41-Table TiDB-Legal Forge SQL · `asUser()`-Only MCP · Complementing Jira Assets · **All 33 Features (`F-01..F-33`) Complete**

---

## Why HOTSWAP-THERMAL Exists

When a GPU drops off the PCIe bus (`XID 79`) inside a 1,024-GPU synchronous training cluster, every minute of uncoordinated spares dispatch stalls **$2,406.40/hr** of compute. Worse, AI data-center teams get hit by four silent operational traps simultaneously:

1. **Swapping good GPUs into bad chassis bays** (failing to distinguish `SLOT_HW` from `CARD_HW` or inert `APP_IGNORED` XIDs `13/31/43`).
2. **Greedy FCFS spare allocation** that burns local row spares on low-impact inference nodes while stalling high-impact synchronous training jobs (and ignoring convex cage-depletion scarcity and `LIQUID_CDU` vs `AIR` / VBIOS / NVLink compatibility).
3. **Unverified swap closures and seat-tax friction** where remote-hands technicians lack Jira licenses and tickets close without cryptographic serial-level chain-of-custody verification.
4. **DCIM drift** between Jira tickets, live GPU telemetry, and on-prem NetBox — traditionally solved by exposing internal NetBox endpoints to the cloud (breaking zero-egress security).

`HOTSWAP-THERMAL` solves all four **100% inside Atlassian Forge (`Runs on Atlassian`)**:

- **Zero External Egress (`INV-01`):** `manifest.yml` declares **zero `permissions.external.fetch`** and **only 6 minimal scopes** (no `manage:jira-configuration`). Bidirectional sync with on-prem NetBox operates exclusively via a signed Jira entity-property bridge (`hotswap_dcim` + `hotswap_dcim_patches_01..32`, Ed25519-signed) paired with an open-source Apache-2.0 customer-hosted Python runner (`companion/netbox-sync-agent/`).
- **Mathematically Certified Optimality (`INV-07`, `INV-08`):** Compatibility-constrained Min-Cost Flow (`SSAP` Dijkstra + capped Johnson potentials) outputs an exact-integer **Dual Optimality Certificate** (`L1` reduced-cost non-negativity + `L2` network reconstruction) that any user can **re-verify independently inside an isolated browser Web Worker** and stress-test with live **Tamper Tests** (perturbing dual potentials or swapping assignments). Every savings number is benchmarked against an explicit greedy baseline (*first-come-first-served by fault timestamp + nearest compatible spare*).
- **Cryptographically Signed Custody Ledger (`INV-09`):** Sharded per spare cage (`shardOf(block)`), double-entry balanced (`Σδ = 0`), hash-chained with length-prefixed `LP(channel)` attribution (`PORTAL` vs `NOC_SIMULATED` vs `UI` vs `MCP`), Ed25519 root & EPOCH Merkle seals, prefix-only compaction (`P-PRUNE`), and offline multi-export verification via `netbox-sync-agent verify-chain`.
- **Zero-Seat-Tax Remote Hands (`F-15`):** Unlicensed data-center technicians execute pull/install scans, `LIQUID_CDU` safety checklists, power-on verification, and full DOA retry loops directly inside the free **JSM Portal Request Detail** surface (`portalRequestDetail`).
- **Strict `asUser()`-Only Atlassian MCP (`INV-02`, `F-23`, `F-24`):** All **9 `rovo:mcp` tools** and **5 `rovo:agent` ("Cage Captain") actions** enforce Stage-A `asUser()` Jira permission checks before any SQL query and Stage-B per-cage/wave authorization — statically enforced by custom ESLint rule `no-asapp-in-mcp` (banning `asApp` and direct `@forge/events` imports across the entire MCP transitive closure, exported in `dist/mcp-closure.txt`).
- **Complementing Jira Assets (`INV-13`, `F-32`):** HOTSWAP-THERMAL complements Jira Assets rather than duplicating it — storing only operational custody/fault/plan state in Forge SQL while optionally linking `topo_slot.assets_object_id` and running optional flagged Assets write-back when a workspace is present.

---

## Architecture Overview

| Layer | Directory | Responsibility & Invariant |
| :-- | :-- | :-- |
| **Contracts** | [`src/contracts/`](./src/contracts) | Strict Zod v4 contracts (`23` generated JSON Schemas in `docs/schemas/`), closed enums, error taxonomy |
| **Pure Deterministic Core** | [`src/core/`](./src/core) | **100% pure (`INV-05`)**: Engines 1–7 (XID/SMI/DCGM parsers with fixed-anchor sliding windows & `DIAG:SOFTWARE_ENV`, Bad-Bay/Beta-Binomial/Lemon hazard engine, Impact model, MCF solver + Dual Certificate + NISE Certified Pareto Frontier + Counterfactual 30d Oracle + Proactive Pre-Positioning MCF + Cascade generator, RMA/Burn-in/Escalation Pack, Streaming 3-way Drift + NetBox PATCH compiler, Physics-Based Thermal Twin & `<20 ms` CDU pump failure simulator), RFC 8785 JCS, `xoshiro128**`, Merkle, Custody Crypto (v1 + v2 soundness), Seeder |
| **Storage & Concurrency** | [`src/db/`](./src/db), [`migrations/`](./migrations) | 41 TiDB-legal Forge SQL tables (zero FK / recursive CTE / `AUTO_RANDOM`), `P-APPEND`, `P-MOVE`, `P-REAPER`, `P-PRUNE`, `SqlJobGovernor`, `DbClient` payload/limit guards |
| **Platform Adapters** | [`src/platform/`](./src/platform) | `asUser` / `asApp` Jira ports, KVS secrets & Ed25519/HMAC crypto, `@forge/llm` adapter, `@forge/realtime`, `@forge/events` |
| **Application Services** | [`src/app/`](./src/app) | Authz Stage-A/B, Faults, Planning, Waves (J0–J4), Portal Cut-Sheet + DOA Retry, RMA, Drift, Header-Last Bridge, Grounded Narration, Cage Captain Router, Seeder & 1-Click Cleanup |
| **Forge Entrypoints** | [`src/mcp/`](./src/mcp), [`src/resolvers/`](./src/resolvers), [`src/validators/`](./src/validators), [`src/triggers/`](./src/triggers), [`src/workers/`](./src/workers) | 9 `rovo:mcp` handlers, Main & Portal resolvers, `verified-swap-gate` workflow validator, static HMAC Webtriggers, Async Queue Consumer (12 job types), Hourly Reaper, Nightly Detective |
| **Drawing Set Custom UI** | [`static/`](./static) | Preact + Vite ESM strict-CSP UI (`UI-D1..UI-D8`): 2,048-GPU Canvas 2D + SVG Rack Wall (`Hall Tilt` CSS-3D lens, Guilloche Certificate Seal, Isometric Chassis Cutaway), 5 Global Page sheets, Issue Panel, Mobile Portal Cut-Sheet, 6-Step Admin Wizard, isolated `./verify.worker.js` |
| **Companion Python CLI** | [`companion/netbox-sync-agent/`](./companion/netbox-sync-agent) | Apache-2.0 customer-hosted runner: `init`, `pull`, `apply`, `ack`, `snapshot push`, `telemetry push`, `xid tail`, `verify-chain`, `daemon` |

---

## Verified Seed `20261222` Reproducible Metrics (Profile S · `npx tsx tools/print-demo-metrics.ts`)

- **World Digest:** `8a0d4ec2f366e542c8a371b79ff2e52f45cf79d2bd6b46b8b2f543972cc1271c` (`2,048` GPUs, `2,204` tracked serials, `9` active faults, `140` available spares)
- **Capacity Offline (`HARD_STALL`):** `$3,814.40/hr` (single 1,024-GPU `J-TRAIN-A` node worked example: `$2,406.40/hr`)
- **Capacity Offline (`CHECKPOINT_RESTART`):** `$223.60/hr + $1,836.80` one-time restart cost (worked example: `$18.80/hr + $1,203.20`)
- **Calibrated Fleet Spare Cover Days:** `H100-SXM5-80G` **`38.8d`** (`74` spares) · `H200-SXM5-141G` **`26.7d`** (`18` spares) · `B200-SXM-LC` **`49.6d`** (`36` spares)
- **Certified Wave Savings vs Greedy Baseline (FCFS + nearest compatible spare):** **$13,276.80 (`31.50%`)** (`173,216,540` vs `252,877,340` cost60), dual certificate verified (`158` residual arcs checked, `maxViolation = 0`, `certSha8 = 3ffddd0e`, `planDigest = 62625910`)
- **Certified Pareto Frontier (`X5`, NISE):** **7 verified extreme points & 6 hull segments** (`$15,447.79` min-cash / `$23,751.93` risk → `$22,110.45` balanced / `$6,758.97` risk → `$58,712.59` zero-scarcity / `$0.00` risk; 100% exact-integer `WeightedDualCertificateV1` verified, `maxViolation = 0`). **30-Day Counterfactual Oracle (1,000 CRN trials, Monte Carlo estimate):** *"Spend `$3,716.16` more today → avoid `$20,797.61` expected 30d downtime/expedite (95% CI `$19,647.39`–`$21,947.83`); stockout risk `63.8%` → `55.1%`."*
- **Physics-Based Thermal Twin (`X2`) & Proactive Pre-Positioning (`X6`):** RLS catches 3 seeded `C4` cold-plate fouling alarms (`+31.6%..+35.6%` `R_th` drift, `z = 7.53..8.01`, advisory-only `I-TWIN-1`); closed-form 2,048-GPU CDU-4 pump failure sim runs in `~2 ms` (`512` B200-LC GPUs, earliest throttle `5.3 s`, `$2,662.40/hr` at risk); proactive MCF pre-positioning moves `38` surplus spares from `SPC-Z` (`14` H200 → `SPC-C`, `24` B200-LC → `SPC-D`) for `$261,040.77` expected shortage reduction (`PrepositionCertificateV1`, `maxViolation = 0`).
- **Golden Bad-Lot (`LOT-H200-2609B`):** `14/64` failures, Beta-Binomial posterior mean `11.1%`, 95% CrI `6.3%–17.0%` (`p_lo = 63,328 ppm > 50,000 ppm` → `QUARANTINED`)

---

## Quick Verification Commands

### 1. Run All 13 Quality, Security, Build, CSP & Test Gates
```bash
npm ci
npm run gates
```
Runs: `typecheck` (backend + UI), `eslint` (incl. `no-asapp-in-mcp` & `no-raw-sql-interp`), `depcruise`, `build:migrations`, `check-manifest`, `check-ddl`, `copy-lint`, `check-custody-deletes`, `mcp-closure-report`, `schemas`, `build:ui`, `check-ui-dist`, and `vitest run` (all Core, SQLite TiDB-emulation DB/Concurrency, App, Entrypoint, UI DOM, Cross-Language TS↔Python Parity, and in-process `L-01..L-15` / `T-PERF-01..10` integration tests with faked Atlassian ports).

### 2. Run Apache-2.0 Companion Python CLI Suite
```bash
cd companion/netbox-sync-agent
python -m pip install -e ".[dev]"
python -m pytest -v
```

### 3. Deploy & Verify Runs on Atlassian Eligibility
```bash
forge lint
forge deploy -e production --non-interactive
forge eligibility -e production
```

---

## Known Limitations (Transparent Engineering Posture)

- **Crash-recovery & contention testing:** Crash-recovery paths (`P-REAPER`, concurrent commit/scan retries) are verified in our in-process SQLite TiDB emulation harness; live high-contention Forge TiDB hardening is ongoing.
- **Realtime hint privacy:** The `@forge/realtime` hint channel carries entity IDs only; all UI payloads are re-fetched under `asUser()` Stage-A/B authorization.
- **DCGM & NetBox import scope:** DCGM thermal/power violation rate detection uses fixed-anchor ≥60 s sliding windows (supporting 10 s / 15 s / 30 s polling intervals), non-hardware `dcgmi diag` failures classify cleanly as `DIAG:SOFTWARE_ENV`, and `netbox-sync-agent snapshot push --from netbox` expects canonical slot naming (`H1.C2.R12.N03.G04`).

---

## Documentation Index

- **[Judge Quickstart (≤ 5 Minutes)](./docs/JUDGE_QUICKSTART.md)** — Zero-context installation and evaluation walkthrough.
- **[3-Minute Demo Choreography](./docs/DEMO_SCRIPT.md)** — Exact beat-by-beat script (`0:00–3:00`) grounded in seed `20261222`.
- **[Devpost Submission Pack](./docs/DEVPOST_SUBMISSION.md)** — Grand Prize Specialized Industries + Best App with Atlassian MCP narrative.
- **[Release & Anti-MVP Checklist](./docs/RELEASE_CHECKLIST.md)** — Full evidence matrix for `F-01..F-33`, `L-01..L-15`, `T-PERF-01..10`, and §9.6 release items.
- **[Companion NetBox Sync Agent README](./companion/netbox-sync-agent/README.md)** — Setup, Ed25519 key pinning, all 9 CLI commands, exit codes (`0/2/3/4/5/6/7`), and security model.
- **[Spike-0 & Architecture Decisions Ledger](./docs/decisions.md)** — Live Forge deployment proofs and locked engineering decisions.
