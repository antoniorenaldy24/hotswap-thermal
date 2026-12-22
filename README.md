# `HOTSWAP-THERMAL`

**Zero-Egress GPU Hot-Swap Operations, Certified Min-Cost Flow Spares Planning, Signed Custody Ledger & Bidirectional NetBox Sync on Atlassian Forge**

> **Competition:** Atlassian Codegeist 2026 — **Apps for Specialized Industries** (Bonus: **Best App with Atlassian MCP**)
> **Platform Posture:** **Runs on Atlassian ELIGIBLE** (zero external egress) · Pure Deterministic Core (7 Engines) · 45-Table TiDB-Legal Forge SQL (verified on Real TiDB 7.5.1 + Official TLA+ TLC) · 17 Proof-Carrying `asUser()`-Only MCP Tools + Two-Person Rule + Agent ATC · Multi-Surface Jira/JSM/Confluence/Dashboards/Automation/Assets · **All 33 SSOT Features (`F-01..F-33`) + Grand-Prize Elevations (`X1–X9`, `ARM-1..14`) Complete**

---

## Why HOTSWAP-THERMAL Exists

When a GPU drops off the PCIe bus (`XID 79`) inside a 1,024-GPU synchronous training cluster, every minute of uncoordinated spares dispatch stalls **$2,406.40/hr** of compute. Worse, AI data-center teams get hit by four silent operational traps simultaneously:

1. **Swapping good GPUs into bad chassis bays** (failing to distinguish `SLOT_HW` from `CARD_HW` or inert `APP_IGNORED` XIDs `13/31/43`).
2. **Greedy FCFS spare allocation** that burns local row spares on low-impact inference nodes while stalling high-impact synchronous training jobs (and ignoring convex cage-depletion scarcity and `LIQUID_CDU` vs `AIR` / VBIOS / NVLink compatibility).
3. **Unverified swap closures and seat-tax friction** where remote-hands technicians lack Jira licenses and tickets close without cryptographic serial-level chain-of-custody verification.
4. **DCIM drift** between Jira tickets, live GPU telemetry, and on-prem NetBox — traditionally solved by exposing internal NetBox endpoints to the cloud (breaking zero-egress security).

`HOTSWAP-THERMAL` solves all four **100% inside Atlassian Forge (`Runs on Atlassian`)**:

- **Zero External Egress (`INV-01`):** `manifest.yml` declares **zero `permissions.external.fetch`** and **9 least-privilege Atlassian product scopes** (6 Jira/JSM/storage + 3 optional Confluence scopes under `app.compatibility.confluence: optional`, zero `manage:jira-configuration`). Bidirectional sync with on-prem NetBox operates exclusively via a signed Jira entity-property bridge (`hotswap_dcim` + `hotswap_dcim_patches_01..32`, Ed25519-signed) paired with an open-source Apache-2.0 customer-hosted Python runner (`companion/netbox-sync-agent/`).
- **Mathematically Certified Optimality, Complete Pareto Frontier & Proactive Pre-Positioning (`INV-07`, `INV-08`, `X5`, `X6`):** Compatibility-constrained Min-Cost Flow (`SSAP` Dijkstra + capped Johnson potentials) outputs an exact-integer **Dual Optimality Certificate** (`L1` reduced-cost non-negativity + `L2` network reconstruction) verified independently in an isolated browser Web Worker — extended to a complete **NISE lower-convex Pareto frontier**, **30-day CRN Counterfactual Monte Carlo Oracle** (`isEstimate: true`), and **Proactive Inter-Cage Pre-Positioning (`kind: 'PREPOSITION'`)**. Every savings number is benchmarked against an explicit greedy baseline (*first-come-first-served by fault timestamp + nearest compatible spare*).
- **Physics-Based Thermal Twin & `< 20 ms` CDU Pump Failure Simulator (`X2`, `ARM-8`):** First-order thermal mass ODE (`C·dT/dt = P − (T − T_supply)/R_th`), excitation-guarded online RLS `R_th` cold-plate fouling detector (strictly `advisoryOnly: true`, unmonitored GPUs remain `UNKNOWN`), advisory **`THERMAL (H)` Rack Wall lens**, and closed-form 2,048-GPU CDU failure simulation in `~2 ms`.
- **Cryptographically Signed Custody Ledger, Hall Cinema & 10-Attack Tamper Theater (`INV-09`, `ARM-1..6`, `X1`, `X7`):** Sharded per spare cage with `lease_epoch` fencing, double-entry balanced (`Σδ = 0`), hash-chained with `LP(channel)` attribution, Ed25519 root & EPOCH Merkle seals, **Verifier Soundness v2** (`ARM-5`), ledger-proven **Hall Cinema** frame scrubber + 75s Story Mode + Plain/Engineer toggle, and an interactive **10-Attack Tamper Theater** locked to a **100% CI mutation gate** (`10/10` real verifier detections).
- **Zero-Seat-Tax Remote Hands & Multi-Surface Atlassian Nervous System (`F-15`, `X3`, `X4a`, `X4b`, `X9`):** Unlicensed data-center technicians execute pull/install scans and DOA retry loops in the free **JSM Portal Request Detail** (`portalRequestDetail`); Jira/JSM/Confluence/Dashboards connect natively via **`automation:actionProvider`** (6 deterministic actions + 3 rule blueprints + per-rule loop rate limiter), **`dashboards:widget`** (NOC Wallboard + Agent ATC), **`jiraServiceManagement:queuePage`** (Remote-Hands Dispatch Board), **`jira:customField`** (`hotswap-gpu-slot`), pure read-only **`jira:workflowValidator` + `jira:workflowPostFunction` + `avi:jira:updated:issue`** (`ARM-7`), **Confluence Evidence Room** (`hotswap-proof-card` live self-verifying macro + Merkle selective disclosure + retired key history + `confluence:contentAction`), inbound **Jira Assets CMDB AQL topology importer** (`I-NS-2`), and **4 Specialized Industries Lenses (`X9`)**.
- **Strict `asUser()`-Only Proof-Carrying Atlassian MCP (`INV-02`, `X8`):** All **17 `rovo:mcp` tools** and **5 `rovo:agent` ("Cage Captain") actions** enforce Stage-A `asUser()` Jira permission checks before any SQL query and Stage-B per-cage/wave authorization — statically proven across 77 reachable modules in `dist/mcp-closure.txt` (0 violations). Every call writes an **Ed25519 non-repudiable receipt** to `agent_call_ledger`, streams live to **Agent Air-Traffic Control (ATC)** (`hotswap.v1.agents`), and gates physical hardware dispatches behind the **Two-Person Human Approval Rule** (`HOLD -> distinct human approval -> RESERVED`). Includes `companion/mcp-sre-harness/` for live Claude Code / Cursor MCP verification.
- **Complementing Jira Assets (`INV-13`, `F-32`, `X4b`):** HOTSWAP-THERMAL complements Jira Assets rather than duplicating it — importing topology via AQL without overwriting cryptographic custody truth (`I-NS-2`), linking `topo_slot.assets_object_id`, and gracefully hiding Assets UI when JSM Premium is absent.

---

## Architecture Overview

| Layer | Directory | Responsibility & Invariant |
| :-- | :-- | :-- |
| **Contracts** | [`src/contracts/`](./src/contracts) | Strict Zod v4 contracts (`32` generated JSON Schemas in `docs/schemas/`), closed enums, error taxonomy |
| **Pure Deterministic Core** | [`src/core/`](./src/core) | **100% pure (`INV-05`)**: Engines 1–7 (XID/SMI/DCGM parsers with fixed-anchor sliding windows & `DIAG:SOFTWARE_ENV`, Bad-Bay/Beta-Binomial/Lemon hazard engine, Impact model, MCF solver + Dual Certificate + NISE Certified Pareto Frontier + Counterfactual 30d Oracle + Proactive Pre-Positioning MCF + Cascade generator, RMA/Burn-in/Escalation Pack, Streaming 3-way Drift + NetBox PATCH compiler, Physics-Based Thermal Twin & `<20 ms` CDU pump failure simulator), RFC 8785 JCS, `xoshiro128**`, Merkle, Custody Crypto (v1 + v2 soundness), Pure Ledger Projection Rebuilder, Specialized Industry Lenses, Seeder |
| **Storage, Concurrency & Formal Specs** | [`src/db/`](./src/db), [`migrations/`](./migrations), [`formal/`](./formal) | **45 TiDB-legal Forge SQL tables** (`41 V001 + 2 V002 + 2 V003`, zero FK / recursive CTE / `AUTO_RANDOM`), `lease_epoch`-fenced `P-APPEND`/`P-MOVE`/`P-REAPER` (complete M4+M5 roll-forward), `P-PRUNE`, `SqlJobGovernor`, `DbClient` payload/limit guards, **TLA+ TLC verified spec** (`formal/HotswapCustody.tla`: `25,033` states, `0` deadlocks, `0` errors), and live **Real TiDB 7.5.1 CI lane** (`tools/run-tidb-lane.ts`) |
| **Platform Adapters** | [`src/platform/`](./src/platform) | `asUser` / `asApp` Jira & Confluence v2 ports, KVS secrets & Ed25519/HMAC crypto, `@forge/llm` adapter, `@forge/realtime`, `@forge/events` |
| **Application Services** | [`src/app/`](./src/app) | Authz Stage-A/B, Faults, Planning & Pre-Positioning, Waves (J0–J4), Portal Cut-Sheet + DOA Retry, Ledger-First RMA, Drift, Header-Last Bridge, Grounded Narration, Cage Captain Router, Hall Cinema Timeline, Thermal Twin Rollups, Confluence Evidence Room, Automation Rule Pack, Assets CMDB Importer, Two-Person Dispatch Approval, 10-Attack Tamper Sandbox, Deterministic Seeder & Partial-Safe Cleanup |
| **Forge Entrypoints** | [`src/mcp/`](./src/mcp), [`src/resolvers/`](./src/resolvers), [`src/validators/`](./src/validators), [`src/triggers/`](./src/triggers), [`src/workers/`](./src/workers) | **17 proof-carrying `rovo:mcp` handlers**, 6 `automation:actionProvider` actions, Main & Portal resolvers, pure read-only `verified-swap-gate` workflow validator + `close-wave-postfunc` + `avi:jira:updated:issue` backstop, static HMAC Webtriggers (incl. idempotent `SNAPSHOT_CHUNK` & `THERMAL_SAMPLES`), Async Queue Consumer (14 job types), Hourly Reaper, Nightly & Weekly Detective |
| **Carbon Sheet Custom UI** | [`static/`](./static) | Preact + Vite ESM strict-CSP UI (`UI-D1..UI-D8`, `78.8 KiB` initial global gzip): 2,048-GPU Canvas 2D + SVG Rack Wall (`Hall Tilt`, `Thermal (H)` lens, **Hall Cinema** frame replay + 75s Story Mode, Plain/Engineer toggle, 1-click Demo Hall), **6 Global Page sheets** (incl. **Frontier Lab** & **Agent ATC**), Issue Panel (+ Publish Dossier), Mobile Portal Cut-Sheet, Admin Wizard (+ Automation Pack & Assets AQL), Confluence **Live Proof Card Macro** & Postmortem Action, **NOC Dashboard Widget**, **JSM Dispatch Board Queue Page**, isolated `./verify.worker.js` |
| **Companion Tools** | [`companion/netbox-sync-agent/`](./companion/netbox-sync-agent), [`companion/mcp-sre-harness/`](./companion/mcp-sre-harness) | Apache-2.0 NetBox runner (incl. `ARM-13` regex slot-name mapping & `chunkSha`, `pytest` 10/10) + Claude Code / Cursor live MCP verification harness |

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

### 1. Run All 14 Quality, Security, Build, CSP, Mutation & Test Gates
```bash
npm ci
npm run gates
```
Runs: `typecheck` (backend + UI), `eslint` (incl. `no-asapp-in-mcp`, `no-raw-sql-interp`, `no-sync-detective-in-resolver`, `no-unscoped-asapp`, `no-tamper-outside-sandbox`), `depcruise`, `build:migrations`, `check-manifest`, `check-ddl`, `copy-lint`, `check-custody-deletes`, `check-realtime-hints`, `mcp-closure-report`, `schemas`, `build:ui`, `check-ui-dist`, and `vitest run` (**38 test files, 214 tests**, including the mandatory **10/10 Tamper Mutation Gate** `I-THEATER-1`, deterministic fault-injection simulation, Cross-Language TS↔Python Parity, and full `L-01..L-15` / `T-PERF-01..10` integration suites).

### 2. Run Real TiDB 7.5.1 Live Concurrency Lane & Official TLA+ Model Check (`ARM-1`)
```bash
docker run -d --name hotswap-tidb -p 127.0.0.1:4000:4000 pingcap/tidb:v7.5.1
npm run verify:tidb
```
Executes all 9 production protocol probes directly against real `8.0.11-TiDB-v7.5.1` (all 45 tables, strict DDL truncation, true 6-way concurrent cage contention, `lease_epoch` reaper fencing, crash-after-A5 complete M4+M5 roll-forward, `client_request_id` canonical payload digest binding, Two-Person Rule & Merkle proofs). Formal specification [`formal/HotswapCustody.tla`](./formal/HotswapCustody.tla) is verified by official TLA+ TLC (`25,033` states generated, `9,289` distinct states, `0` deadlocks, `0` errors across all 6 safety invariants and `WaveLiveness`).

### 3. Run Apache-2.0 Companion Python CLI Suite
```bash
cd companion/netbox-sync-agent
python -m pip install -e ".[dev]"
python -m pytest -v
```

### 4. Deploy & Verify Runs on Atlassian Eligibility
```bash
forge lint
forge deploy -e production --approve MAJOR_VERSION_RULE --non-interactive
forge eligibility -e production
```

---

## Engineering Verification & Transparent Scope Boundaries

- **Real TiDB & Formal Concurrency Verification (`ARM-1..4`):** Crash-recovery, `lease_epoch` fencing, complete M4+M5 roll-forward, and 6-way multi-connection cage contention are verified directly against real **`8.0.11-TiDB-v7.5.1`** (`npm run verify:tidb`, 9/9 probes) AND model-checked exhaustively by official **TLA+ TLC** (`formal/HotswapCustody.tla`, 0 errors).
- **Realtime Hint Disclosure Hygiene (`ARM-14`):** Both `@forge/realtime` channels (`hotswap.v1.fleet` and `hotswap.v1.agents`) carry entity IDs and hashed actor prefixes only (`<= 4 KiB`, enforced by `check-realtime-hints`); all UI data is re-fetched under `asUser()` Stage-A/B authorization.
- **Advisory Physics & Statistical Estimation Honesty (`I-TWIN-1..2`, `I-FRONT-2`):** The Thermal Twin is strictly `advisoryOnly: true` (never mutates hardware slot state; unmonitored GPUs remain `UNKNOWN`), and the 30-day Counterfactual Oracle is explicitly badged `Estimate · 95% CI` (`isEstimate: true`).
- **Configurable NetBox Slot Mapping (`ARM-13`):** `netbox-sync-agent snapshot push --from netbox` supports explicit `hotswap_slot_path` custom fields as well as admin-configurable `slot_name_regex` / `slot_name_template` mapping (defaulting `h1-c2-r12-n03.GPU4 -> H1.C2.R12.N03.G04`) with idempotent `(snapshotId, chunkNo, chunkSha)` chunk logging.

---

## Documentation Index

- **[Judge Quickstart (≤ 5 Minutes)](./docs/JUDGE_QUICKSTART.md)** — Zero-context installation and evaluation walkthrough.
- **[3-Minute Demo Choreography](./docs/DEMO_SCRIPT.md)** — Exact beat-by-beat script (`0:00–3:00`) grounded in seed `20261222`.
- **[Devpost Submission Pack](./docs/DEVPOST_SUBMISSION.md)** — Grand Prize Specialized Industries + Best App with Atlassian MCP narrative.
- **[Release & Anti-MVP Checklist](./docs/RELEASE_CHECKLIST.md)** — Full evidence matrix for `F-01..F-33`, `L-01..L-15`, `T-PERF-01..10`, and §9.6 release items.
- **[Companion NetBox Sync Agent README](./companion/netbox-sync-agent/README.md)** — Setup, Ed25519 key pinning, all 9 CLI commands, exit codes (`0/2/3/4/5/6/7`), and security model.
- **[Spike-0 & Architecture Decisions Ledger](./docs/decisions.md)** — Live Forge deployment proofs and locked engineering decisions.
