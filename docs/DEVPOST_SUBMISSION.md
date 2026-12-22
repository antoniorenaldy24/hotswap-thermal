# `HOTSWAP-THERMAL` — Atlassian Codegeist 2026 Devpost Submission

**Tagline:** Zero-egress GPU hot-swap operations, browser-verified Min-Cost Flow spares optimization, Ed25519 custody ledger, and bidirectional NetBox sync — built natively on Atlassian Forge (`Runs on Atlassian`).

**Categories:**
- **Primary Track:** Apps for Specialized Industries (AI Data-Center & GPU Cluster Operations, with multi-vertical Specialized Fleet Lenses across Medical MRI/CT, 5G Telecom RAN, and Offshore Wind)
- **Bonus Prize:** Best App with Atlassian MCP (`rovo:mcp` **17 proof-carrying tools** + Ed25519 Agent ATC + Two-Person Rule + `rovo:agent` Cage Captain + live Claude Code / Cursor harness)

---

## Inspiration

Modern AI factories run thousands of H100/H200/B200 GPUs in tightly coupled InfiniBand/NVLink training domains. A single unrecovered hardware fault (`XID 79` fallen off bus, `XID 48/94/95` ECC/SRAM, or HBM row-remap exhaustion) can stall a 1,024-GPU synchronous training job at **$2,406.40/hr**. Yet day-to-day swap execution still breaks down across four gaps:

1. **Noisy telemetry vs. real slot faults:** Teams accidentally swap expensive replacement GPUs into damaged chassis bays (`Bad-Bay`) or chase software exceptions (`XID 13/31/43`).
2. **Myopic spares dispatch:** First-come-first-served allocation exhausts local row cages on low-priority inference slots, ignores chassis/cooling (`AIR` vs `LIQUID_CDU`) and VBIOS constraints, and leaves teams blind to vendor lot failure clusters.
3. **Custody gaps & seat-tax friction:** Remote-hands technicians on the data-hall floor often do not hold Jira agent licenses, leading to copy-pasted serials, unverified closures, and lost RMA lineage.
4. **Cloud-to-DCIM security deadlock:** Security teams prohibit cloud apps from dialing directly into internal NetBox DCIM instances.

---

## What It Does

`HOTSWAP-THERMAL` brings **all 33 production operational capabilities (`F-01..F-33`)** natively inside Atlassian Jira & Jira Service Management with **zero external egress**:

1. **Pure Deterministic Core (`src/core/**` — 7 Engines):**
   - **Engine 1 (Telemetry & Log Parser):** Parses `dmesg`, `nvidia-smi -q` (text & XXE-safe XML), `dcgmi diag -j` (mapping non-hardware/software diag failures cleanly to `DIAG:SOFTWARE_ENV` without fabricating `XID:95`), and fixed-anchor ≥60 s sliding-window DCGM field dumps (supporting 10 s / 15 s / 30 s polling ticks) with full `XID_TAXONOMY_V1` classification, zero-padded XID normalization, PCI/serial normalization, and linear ReDoS-safe scanning (`< 50 ms / 100 KiB`).
   - **Engine 2 (Hazard Engine):** Distinguishes **Bad-Bay** (`D ≥ 2` distinct serials within 30 days → auto-quarantines bay), **Card-Suspect** (same serial twice), **Lemon Lineage (`×2`/`×3`)**, and **Beta-Binomial Bad-Lot detection** (`α0 = 0.5, β0 = 66.0`, exact Lentz continued-fraction + bisection quantiles verified against 400 SciPy `beta.ppf` fixtures to `< 1e-9`).
   - **Engine 3 (Transparent Capacity Impact Model):** Lets operators toggle **Hard Stall** (`$3,814.40/hr` fleet / `$2,406.40/hr` worked node) vs. **Checkpoint-Restart** (`$223.60/hr + $1,836.80` one-time) with formula-transparent **"How computed"** popovers on every KPI (`INV-15`).
   - **Engine 4 (Certified MCF Spares Planner, Complete Pareto Frontier, Counterfactual 30d Oracle & Proactive Pre-Positioning):** Compatibility-constrained Successive Shortest Augmenting Path solver with calibrated convex cage scarcity pricing (`26.7d–49.6d` cover), per-chassis swap duration, and cage technician caps. Emits an exact-integer **Dual Optimality Certificate** (`L1` reduced-cost non-negativity + `L2` network reconstruction) verified both server-side and independently in an isolated browser Web Worker — beating the documented FCFS + nearest-compatible greedy baseline by **$13,276.80 (`31.50%`)** on seed `20261222` (`certSha8 = 3ffddd0e`), backed by a **7-point NISE Certified Pareto Frontier** (`WeightedDualCertificateV1` on every point & hull segment), **LP Dual + Discrete +1 Procurement Advisor**, **Deterministic 30-Day Counterfactual Monte Carlo Oracle** (`$20,797.61` expected 30d savings, 95% CI `$19,647.39`–`$21,947.83`, stockout risk `63.8% → 55.1%`, explicitly labeled as Monte Carlo estimate), and **Proactive Inter-Cage Pre-Positioning MCF** (`PrepositionCertificateV1`, `maxViolation = 0`, moving `38` surplus spares for `$261,040.77` expected shortage reduction). Includes an unscripted **Random Cascade** generator so judges can enter any seed live.
   - **Engine 5 (Evidence-Gated RMA & Lemon ×2 Escalation Pack):** Tracks multi-generation serial lineages, enforces multi-GPU serial/gpuId-isolated `dcgmi diag` level ≥ 3 + burn-in soak guards before restocking, and builds deterministic vendor **Lemon ×2 Escalation Packs** with reproducible SHA-256 hashes (including pruned history references).
   - **Engine 6 (Streaming 3-Way Drift Reconciler & NetBox PATCH Compiler):** Reconciles Ledger × Telemetry × NetBox in `O(n)` memory across 8 verdicts and compiles idempotent, precondition-guarded PATCH deltas (including `precondition.altSerial` late-ACK anti-wedge protection).
   - **Engine 7 (Physics-Based Thermal Twin & Closed-Form CDU Pump Failure Simulator):** First-order thermal mass ODE (`C·dT/dt = P − (T − T_supply)/R_th`), coolant loop energy balance (`ΔT_loop = ΣP/(ṁ·c_p)`), excitation-guarded online RLS `R_th` fouling detector (strictly advisory-only, feeding hazard multipliers into Proactive Pre-Positioning), and a `< 20 ms` closed-form 2,048-GPU CDU failure simulator (`~2 ms`, earliest throttle `5.3 s`, `$2,662.40/hr` at risk on row `C4`).
2. **Signed Sharded Custody Ledger, Hall Cinema & 10-Attack Tamper Theater (`INV-09`, `45 TiDB-Legal Forge SQL Tables`, `X1`, `X7`):**
   - Double-entry balanced (`Σδ = 0`), sharded by spare cage with monotonic **`lease_epoch` fencing (`ARM-2`)**, hash-chained with length-prefixed `LP(channel)` attribution (`PORTAL` / `NOC_SIMULATED` / `UI` / `MCP`), Ed25519 root & EPOCH Merkle seals, **Verifier Soundness v2 (`ARM-5`)**, complete crash-safe M4+M5 roll-forward (`P-MOVE` + `P-REAPER`), ledger-first RMA (`ARM-6`), and prefix-only compaction (`P-PRUNE`).
   - **Hall Cinema (`X1`):** Frame-by-frame ledger replay scrubber on the 2,048-GPU Rack Wall with per-frame signed-head cryptographic proof badges, **75-second guided Story Mode**, **Plain ↔ Engineer language toggle**, and **1-click Explore Demo Hall**.
   - **10-Attack Interactive Tamper Theater (`X7`):** Lets judges attack the custody ledger, dual certificate, HMAC nonce replay guard, portal scanner, and workflow validator live on `SPC-SANDBOX`, backed by a mandatory **10/10 (100%) CI mutation gate**.
3. **Free JSM Portal Cut-Sheet + Full DOA Retry Loop (`F-15`):**
   - Unlicensed remote-hands technicians open their JSM request on mobile (`≥ 320 px`, `≥ 44 px` touch targets), complete `LIQUID_CDU` safety checklists, scan old/new GPUs, confirm power-on (`✓ Powered on — GPU visible`), or trigger a live **DOA retry loop** (`DOA_PULL` → `OPEN_BENCH` RMA → certified `retry_plan` → `reserve-spare` → `attempt+1 VERIFIED`).
4. **Closure Integrity Gate & Atlassian Multi-Surface Nervous System (`F-16`, `F-17`, `ARM-7`, `X3`, `X4a`, `X4b`):**
   - Pure read-only `jira:workflowValidator` (`verified-swap-gate`) blocks ticket closure until every latest slot attempt is verified with an intact custody chain, paired with **`jira:workflowPostFunction`** (`close-wave-postfunc`) + **`avi:jira:updated:issue`** backstop (`ARM-7`) for idempotent post-transition closure. Async governed **Detective Sweep** (`nightly` + `weekly`, 26h freshness heartbeat, `ARM-9`) catches bulk-transition bypasses and reconciles projections from ledger.
   - **Confluence Evidence Room (`X3`):** Optional `app.compatibility.confluence` adds a live self-verifying **`hotswap-proof-card` macro** (never stale embedded JSON; detects superseded waves and keeps retired Ed25519 key history for Selective Disclosure via Merkle Inclusion Proof) plus `confluence:contentAction` & 1-click **"Publish evidence dossier"** in Jira Issue Panel.
   - **Multi-Surface Mastery (`X4a`/`X4b`):** Exposes 6 deterministic actions via **`automation:actionProvider`** (with 3 ready-to-import rule blueprints & per-rule loop rate limiter), a live **`dashboards:widget`** NOC Wallboard + Agent ATC feed, **`jiraServiceManagement:queuePage`** Remote-Hands Dispatch Board, JQL-searchable **`jira:customField`** (`hotswap-gpu-slot`), and optional inbound **Jira Assets CMDB AQL topology importer** (`I-NS-2`).
5. **Strict `asUser()`-Only Proof-Carrying Atlassian MCP, Agent ATC & Two-Person Rule (`F-23`, `F-24`, `F-28`, `X8`):**
   - **17 proof-carrying `rovo:mcp` tools** (`report-fault`, `parse-nvidia-log`, `plan-wave`, `commit-wave`, `reserve-spare`, `where-is-serial`, `lot-health`, `verify-certificate`, `netbox-changeset`, `request-dispatch`, `explain-plan`, `pareto-frontier`, `simulate-counterfactual`, `prove-serial`, `verify-receipt`, `thermal-whatif`, `get-runbook`) and **5 `rovo:agent` ("Cage Captain") actions**, all strictly `asUser()`-only across 77 verified modules (`dist/mcp-closure.txt`, 0 violations).
   - Every invocation emits a signed **Ed25519 non-repudiable receipt** (`agent_call_ledger`) streamed live to **Agent Air-Traffic Control (ATC)** (`hotswap.v1.agents`), while physical hardware dispatch mutations enforce the **Two-Person Human Approval Rule** (`HOLD -> distinct human approval -> RESERVED`). Ships with `companion/mcp-sre-harness/` for live Claude Code / Cursor MCP verification.
6. **Zero-Egress Bidirectional NetBox Sync (`F-21`, `F-22`, `ARM-13`):**
   - Signed Jira entity-property bridge (header-last atomic publication) paired with our open-source Apache-2.0 Python CLI (`companion/netbox-sync-agent/`) featuring Ed25519 verification, HMAC-SHA256 webtrigger ingestion/ACKs, configurable `slot_name_regex`/`slot_name_template` mapping, idempotent `(snapshotId, chunkNo, chunkSha)` chunking, F-S0-04 property-mailbox fallback, witnessed fork/rollback alarms (exit 6), and stitched multi-export `verify-chain` across `P-PRUNE` seams.
7. **Precision "Carbon Sheet v2.2" Multi-Surface Custom UI (`UI-D1..UI-D8`, `X1–X9`):**
   - Engineering-drawing aesthetic: opaque surfaces, 1 px hairlines, quiet graphite for healthy GPUs so real faults and advisory **`Thermal (H)`** fouling anomalies pop immediately, zero idle motion, 60 fps 2,048-GPU Canvas 2D + SVG Rack Wall (`78.8 KiB` initial global gzipped!), `0 KB` CSS-3D **Hall Tilt** lens, **Hall Cinema** replay, **Frontier Lab** (Thermal + CDU What-If, Pareto SVG, 10-Attack Tamper Theater, Confluence Evidence Room, and 4 Specialized Industry Lenses), and deterministic **Guilloche Certificate Seal** — under 100% strict Forge CSP (external `.css` only, jitless Zod v4, zero `unsafe-inline` / `new Function` / `blob:` workers).

---

## How We Built It & Verified It

- **Zero MVP Cuts & Triple Proof Regime (`ARM-1`):** Built across 16 Work Packages (`WP-00..WP-15`) + 4 Grand-Prize Elevation Batches (`E1–E4`), verified directly on live **`8.0.11-TiDB-v7.5.1`** (`npm run verify:tidb`, 9/9 concurrency/fencing/roll-forward probes), exhaustively model-checked with official **TLA+ TLC** (`formal/HotswapCustody.tla`: `25,033` states generated, `9,289` distinct states, `0` deadlocks, `0` errors), and locked to a **10/10 (100%) Tamper Mutation Gate**.
- **Runs on Atlassian Eligible:** Verified live with `forge lint`, `forge deploy -e production --approve MAJOR_VERSION_RULE`, and `forge eligibility -e production` with 9 least-privilege Atlassian product scopes (6 Jira/JSM/storage + 3 optional Confluence) and **zero outbound fetch permissions**.
- **Complementing Jira Assets:** Integrates cleanly with existing Jira Assets workspaces (inbound AQL topology import + `topo_slot.assets_object_id` linking, never overwriting custody truth) while gracefully hiding Assets UI when absent.
- **End-to-End Automated Verification:** **14 automated quality/security/CSP/hygiene gates (`npm run gates`)** passing **38 test files / 214 Vitest tests**, Python `pytest` suite (**10/10** incl. ARM-13 slot mapping & `chunkSha`), cross-language Node.js ↔ Python Ed25519/HMAC/JCS/Merkle/P-PRUNE parity suite, and full `L-01..L-15` + `T-PERF-01..10` + No-JSM/Rovo-Disabled degradation verification.

---

## Challenges & What We Learned

- **Strict Forge Custom UI CSP:** Eliminated all inline `<style>` tags, CSS-in-JS, and Zod v4 JIT `new Function` compilation (`z.config({ jitless: true })` hoisted as the very first ESM side-effect import), verified by automated cold-start `Proxy(Function)` traps and `check-ui-dist`.
- **Interactive SQL Budget Governance (`Class M1 ≤ 24 statements`):** Engineered batched tuple-`IN` locking, cold-cage single-statement lease init, and lean inline DOA retry solves so even worst-case portal mutations with 32-part bridge publication stay strictly within `≤ 24` SQL statements.
- **Cross-Language Cryptographic Parity:** Caught and eliminated a real JSON wire-serialization mismatch (`altSerial: null` vs omitted optional keys) between TypeScript `netboxPatch.ts` and Python Pydantic (`exclude_unset=True`) using real zero-mock cross-language tests.

---

## Try It in ≤ 5 Minutes

Follow [`docs/JUDGE_QUICKSTART.md`](./JUDGE_QUICKSTART.md): install via the distribution link → **Admin Setup Steps 1, 3, 6 (Seed `20261222`)** → open **HOTSWAP-THERMAL** → **SOLVE → Re-verify in browser → Tamper test → Commit → Scan → Cleanup**.
