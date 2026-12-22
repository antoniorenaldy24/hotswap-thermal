# `HOTSWAP-THERMAL` — Judge Quickstart (≤ 5 Minutes to Seeded 2,048-GPU Rack Wall)

> **Target Time:** ≤ 5 minutes from distribution link install to a live, interactive 2,048-GPU data hall with certified min-cost flow planning, browser-verified dual optimality certificates, signed Ed25519 custody ledger, and mobile remote-hands cut-sheet.
> **Zero External Egress:** `HOTSWAP-THERMAL` is **Runs on Atlassian ELIGIBLE** — zero outbound calls, zero external database, zero SaaS dependencies required to evaluate.

---

## Prerequisites

- An Atlassian Cloud site with **Jira** (Jira Service Management optional — if JSM is absent, waves automatically fall back to standard Jira issues and remote-hands swaps run via the in-app NOC simulator with zero integrity loss).
- Jira administrator permission on the evaluation site for the 1-time 3-step setup below.

---

## Step-by-Step Evaluation (≤ 5 Minutes)

### 1. Install the App (~30 seconds)
1. Open the HOTSWAP-THERMAL Forge distribution link (or deploy from source via `forge deploy && forge install`).
2. Select your Jira / Jira Service Management site and approve the **6 minimal permissions**:
   - `storage:app`
   - `read:jira-work`, `write:jira-work`, `read:jira-user`
   - `read:servicedesk-request`, `write:servicedesk-request`
   - *(Notice: NO `manage:jira-configuration` scope and NO `external.fetch` egress permissions.)*

### 2. Configure & Seed the Deterministic 2,048-GPU Data Hall (~90 seconds)
1. In Jira, open **Apps → HOTSWAP-THERMAL** and click **Open setup** (or open **Jira Settings → Apps → HOTSWAP-THERMAL Setup**).
2. **Quick Start — Ops Project:** Pick your existing Jira / JSM project from the dropdown (or enter its project key). `HOTSWAP-THERMAL` validates the project exists and automatically binds its JSM Service Desk ID.
3. *(Optional for live zero-seat portal demo)* Add your unlicensed test customer account under **JSM Project → Customers**, then search their email in the Quick Start **Remote-hands portal customer** box and click **Authorize** (assigns their AAID to every demo cage).
4. Click **Set up demo hall** — automatically saves your project, creates Custody & Bridge Ed25519 keys + Runner HMAC secret, probes capabilities, and seeds deterministic seed `20261222` (2,048 GPUs, 5 spare cages, Hero Bad-Bay `H1.C2.R12.N03.G04`, Hero Lemon Lineage `L-0007`, Golden Bad-Lot `LOT-H200-2609B`) in ~60–90 seconds.

### 3. Explore the 2,048-GPU Command Center (~2 minutes)
Open **Apps → HOTSWAP-THERMAL** (Global Page):

1. **Sheet 1/5 — Command (`2,048-GPU Rack Wall`):**
   - Click inside the stage and press `t` to toggle the read-only **Hall Tilt** lens (`0 KB` CSS 3D + `DOMMatrix` parabolic arcs).
   - Flip **Spare Nodes** (`No spare nodes (Hard Stall)` ↔ `Available (Checkpoint-Restart)`) in the Architectural KPI Ledger to inspect live, formula-transparent **Capacity Offline** (`INV-15` **"How computed"** popovers on every KPI).
   - Click **Plan swaps** (or press `S`) → toggle **Greedy | Certified | Both** arrows to compare our certified compatibility-constrained Min-Cost Flow plan against the documented FCFS + nearest-compatible greedy baseline.
   - Open the **Certificate Drawer** → click **Re-verify in browser** (runs exact-integer L1 + L2 reduced-cost verification in an isolated Web Worker, driving the deterministic Guilloche security seal). Click **Tamper test** (perturb potential or swap assignments) to watch the seal fracture red at the violating residual-arc bucket, then click **Reset**.
   - Type any custom seed in **Cascade** (e.g., `20269999`) to inject an unscripted random fault burst and re-solve with a freshly verified certificate.
2. **Sheet 4/5 — Log Drop & Drift:**
   - Click sample button **"dmesg: XID 79 + XID 13"** → **Parse** → **Commit to fleet**.
   - Watch **Hero Bad-Bay `H1.C2.R12.N03.G04`** quarantine automatically on its 2nd distinct serial within 30 days (45° magenta hatch + exact Bad-Bay headline), while app-class `XID 13` is explicitly recorded as `APP_IGNORED` with zero hardware state mutation.
3. **Sheet 2/5 — Waves & Portal Cut-Sheet:**
   - Click **Commit Wave** to atomically reserve spares (per-cage custody blocks) and create the JSM request (or standard Jira issue if JSM is absent).
   - Open the created request as an **unlicensed JSM Portal customer** (zero Jira seat license needed) or use the in-app **Remote-Hands Simulator** (`channel = NOC_SIMULATED`, cryptographically hashed into every custody leg) to scan pulled/installed serials, confirm power-on (`✓ Powered on — GPU visible`), or exercise the full **DOA retry loop** (`Power-on pending` → `Failed power-on`).
4. **Sheet 3/5 — RMA & Lots:**
   - Inspect the Beta-Binomial **Lot Health Forest Plot** showing `LOT-H200-2609B` (`14/64`, 95% CrI `6.3%–17.0%`, `QUARANTINED` vs `θ = 5.0%`), and the evidence-gated RMA board (no drag-and-drop; every state transition requires burn-in/OEM evidence).
   - Inspect **Lineage `L-0007`** (`LineageRingsSvg` + deterministic `LEMON ×2` Escalation Pack with reproducible SHA-256).
5. **Sheet 5/5 — MCP & Captain:**
   - Test all **9 `rovo:mcp` tools** directly via the live **MCP Console** (invoking the exact `asUser()`-only handler closure with live jitless-Zod validation and authz timing trace) or connect an external MCP client using the copyable setup snippet.
   - Ask **Cage Captain** (in-app `@forge/llm` + deterministic fallback) a question such as *"Where is serial DEMO-H200-90008?"* or *"Commit wave …"* (mutating tools always present an explicit confirmation card).

### 4. Optional: Attach the Closure Gate Workflow Validator (~30 seconds)
Because `HOTSWAP-THERMAL` requests **zero `manage:jira-configuration` scope** by design, attaching the workflow validator is a 1-click admin step:
1. Return to **Admin Setup → Step 5 (Workflow Validator)**.
2. Click the deep link to open your project's workflow editor and add **HOTSWAP Verified Swap Gate** (`verified-swap-gate`) to your `Done` transition.
3. Click **Verify validator live** — the app runs a self-cleaning probe issue to confirm `ATTACHED` live (even without attaching it, the nightly **Detective Sweep** catches any unverified Done transitions via bounded JQL and logs `VALIDATOR_BYPASS` findings).

### 5. Clean Up When Done (~15 seconds)
1. Return to **Admin Setup** (Quick Start or Step 6).
2. Click **Clean up demo** — removes **100%** of `demo_batch_id`-tagged rows across all 31 tagged tables (using audited prefix-only compaction for `custody_leg`) and cleans up demo Jira issues, leaving zero residue.
