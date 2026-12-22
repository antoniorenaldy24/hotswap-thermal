# `HOTSWAP-THERMAL` — Atlassian Codegeist 2026 Devpost Submission

**Tagline:** Zero-egress GPU hot-swap operations, browser-verified Min-Cost Flow spares optimization, Ed25519 custody ledger, and bidirectional NetBox sync — built natively on Atlassian Forge (`Runs on Atlassian`).

**Categories:**
- **Primary Track:** Apps for Specialized Industries (AI Data-Center & GPU Cluster Operations)
- **Bonus Prize:** Best App with Atlassian MCP (`rovo:mcp` 9 tools + `rovo:agent` Cage Captain)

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
2. **Signed Sharded Custody Ledger (`INV-09`, 41 TiDB-Legal Forge SQL Tables):**
   - Double-entry balanced (`Σδ = 0`), sharded by spare cage, hash-chained with length-prefixed `LP(channel)` attribution (`PORTAL` / `NOC_SIMULATED` / `UI` / `MCP`), Ed25519 root & EPOCH Merkle seals, crash-safe `P-MOVE` + `P-REAPER` roll-forward/rollback, and prefix-only compaction (`P-PRUNE`).
3. **Free JSM Portal Cut-Sheet + Full DOA Retry Loop (`F-15`):**
   - Unlicensed remote-hands technicians open their JSM request on mobile (`≥ 320 px`, `≥ 44 px` touch targets), complete `LIQUID_CDU` safety checklists, scan old/new GPUs, confirm power-on (`✓ Powered on — GPU visible`), or trigger a live **DOA retry loop** (`DOA_PULL` → `OPEN_BENCH` RMA → certified `retry_plan` → `reserve-spare` → `attempt+1 VERIFIED`).
4. **Closure Integrity Gate (`F-16`, `F-17`):**
   - `jira:workflowValidator` (`verified-swap-gate`) blocks ticket closure while any latest slot attempt is unverified and verifies the custody chain before allowing closure (with zero `manage:jira-configuration` scope and a self-cleaning `"Verify validator live"` admin probe). Nightly **Detective Sweep** catches bulk-transition or automation bypasses via bounded JQL, checks seam-anchored chains and global serial walk continuity, and repairs property tamper automatically.
5. **Strict `asUser()`-Only Atlassian MCP (`F-23`, `F-24`, `F-28`):**
   - **9 `rovo:mcp` tools** (`report-fault`, `parse-nvidia-log`, `plan-wave`, `commit-wave`, `reserve-spare`, `where-is-serial`, `lot-health`, `verify-certificate`, `netbox-changeset`) and **5 `rovo:agent` ("Cage Captain") actions**, all strictly `asUser()`-only with Stage-A before SQL and Stage-B per-cage/wave authorization — statically proven via custom ESLint rule `no-asapp-in-mcp` and `dist/mcp-closure.txt`. Includes an in-app **MCP Console** invoking the exact same handlers for byte-identical `data` parity plus **@forge/llm** grounded narration with identifier-masked hallucination guards.
6. **Zero-Egress Bidirectional NetBox Sync (`F-21`, `F-22`):**
   - Signed Jira entity-property bridge (header-last atomic publication) paired with our open-source Apache-2.0 Python CLI (`companion/netbox-sync-agent/`) featuring Ed25519 verification, HMAC-SHA256 webtrigger ingestion/ACKs, F-S0-04 property-mailbox fallback, witnessed fork/rollback alarms (exit 6), and stitched multi-export `verify-chain` across `P-PRUNE` seams.
7. **Precision "Drawing Set" Custom UI (`UI-D1..UI-D8`):**
   - Engineering-drawing aesthetic: opaque surfaces, 1 px hairlines, quiet achromatic graphite for healthy GPUs so real faults command attention, zero idle motion, 60 fps 2,048-GPU Canvas 2D + SVG Rack Wall with a `0 KB` CSS-3D **Hall Tilt** lens, shared isometric 8-GPU chassis schematic, and a deterministic **Guilloche Certificate Seal** driven by real Web Worker verification progress — under 100% strict Forge CSP (external `.css` only, jitless Zod v4, zero `unsafe-inline` / `new Function` / `blob:` workers).

---

## How We Built It & Verified It

- **Zero MVP Cuts:** Built incrementally across 16 Work Packages (`WP-00..WP-15`), each independently audited by clean-slate specification validators against a 7-document canonical SSOT.
- **Runs on Atlassian Eligible:** Verified live with `forge lint`, `forge deploy -e production`, and `forge eligibility -e production` with exact 6 scopes and zero outbound fetch permissions.
- **Complementing Jira Assets:** Integrates cleanly with existing Jira Assets workspaces (`topo_slot.assets_object_id` + optional flagged write-back) while gracefully hiding Assets links when absent.
- **End-to-End Automated Verification:** 13 automated quality/security/CSP gates (`npm run gates`), Python `pytest` suite (`T-CLI-01..12`), cross-language Node.js ↔ Python Ed25519/HMAC/JCS/Merkle/P-PRUNE parity suite, and full `L-01..L-15` + `T-PERF-01..10` + No-JSM/Rovo-Disabled degradation verification.

---

## Challenges & What We Learned

- **Strict Forge Custom UI CSP:** Eliminated all inline `<style>` tags, CSS-in-JS, and Zod v4 JIT `new Function` compilation (`z.config({ jitless: true })` hoisted as the very first ESM side-effect import), verified by automated cold-start `Proxy(Function)` traps and `check-ui-dist`.
- **Interactive SQL Budget Governance (`Class M1 ≤ 24 statements`):** Engineered batched tuple-`IN` locking, cold-cage single-statement lease init, and lean inline DOA retry solves so even worst-case portal mutations with 32-part bridge publication stay strictly within `≤ 24` SQL statements.
- **Cross-Language Cryptographic Parity:** Caught and eliminated a real JSON wire-serialization mismatch (`altSerial: null` vs omitted optional keys) between TypeScript `netboxPatch.ts` and Python Pydantic (`exclude_unset=True`) using real zero-mock cross-language tests.

---

## Try It in ≤ 5 Minutes

Follow [`docs/JUDGE_QUICKSTART.md`](./JUDGE_QUICKSTART.md): install via the distribution link → **Admin Setup Steps 1, 3, 6 (Seed `20261222`)** → open **HOTSWAP-THERMAL** → **SOLVE → Re-verify in browser → Tamper test → Commit → Scan → Cleanup**.
