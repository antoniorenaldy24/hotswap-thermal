# `HOTSWAP-THERMAL` — WP-15 Release & Anti-MVP Verification Ledger (`06` §9.5 & §9.6)

> **Verified Against:** Canonical SSOT v2.1 (`00`..`06`, `UI-D1..UI-D8`)
> **Live Forge Evaluation Environment:** Deployed on Forge Cloud (`development` + `production`, Runs on Atlassian ELIGIBLE)
> **Runs on Atlassian Eligibility:** **ELIGIBLE** (`forge eligibility` verified live)

---

## 1. SSOT `06` §9.6 Submission-Ready Release Checklist

| # | Requirement (`06` §9.6) | Status | Real Evidence & Verification Path |
| :-: | :-- | :-: | :-- |
| 1 | All `T-*` green; `S0-G01..G13` passed or on documented fallback | **PASS** | `npm run gates` (13/13 gates, `vitest run` 100% green) + `python -m pytest -v` (100% green); `S0-G01/G02/G03/G06/G08/G10/G12` verified live on Forge Cloud (`docs/decisions.md`), `S0-G04/G05'/G07/G11/G13` verified via in-process integration suite `tests/e2e-live/live_gates_suite.test.ts` (SQLite TiDB emulation + faked Atlassian ports) and live Forge install. |
| 2 | All `L-01..L-15` green + No-JSM / Rovo-disabled degradation verified | **PASS (Automated) / Manual Live Walkthrough Ready** | Automated end-to-end verification across real 41-table SQL + real Python CLI + Browser Worker core passes 100% in `tests/e2e-live/live_gates_suite.test.ts` (including `L-01..L-15`, `T-PERF-01..10`, and `jsmAvailable: false` + `rovoDisabledOverride: true` `J0`/Template degradation). Live-site CLI probe script ready at `tests/e2e-live/run-live-site-probes.ts`. Optional second-site live install without JSM/Rovo can be executed by the maintainer with a second Atlassian dev site. |
| 3 | `check-manifest` (exact 6 scopes, NO `manage:jira-configuration`, NO `external.fetch`, 9 MCP tools, 5 agent actions, static webtriggers, no realtime module) & `check-custody-deletes` green | **PASS** | Enforced on every run of `npm run gates` (`tools/check-manifest.ts`, `tools/check-custody-deletes.ts`). |
| 4 | `copy-lint` clean (Assets framing, validator honesty, no unbacked "optimal") | **PASS** | Enforced on every run of `npm run gates` (`tools/copy-lint.ts`). |
| 5 | `mcp-closure-report` attached; `no-asapp-in-mcp` (incl. direct `@forge/events` ban) green | **PASS** | Generated at `dist/mcp-closure.txt` (0 `asApp` / 0 direct `@forge/events` violations) + ESLint rule `eslint-rules/no-asapp-in-mcp.js`. |
| 6 | Demo video follows `05` §6.13; every on-screen number reproducible from seed `20261222` | **SCRIPT VERIFIED / USER RECORDING REQUIRED** | Exact verified seed `20261222` script locked in [`docs/DEMO_SCRIPT.md`](./DEMO_SCRIPT.md) and reproduced via `npx tsx tools/print-demo-metrics.ts` (`$3,814.40/hr`, `$223.60/hr + $1,836.80`, `$13,276.80` / `31.50%` modeled savings, `certSha8 = 3ffddd0e`, 7-point Pareto frontier, `$20,797.61` 30d counterfactual CI, `LOT-H200-2609B` `14/64 QUARANTINED`). Final 1440p DPR 2 video recording is a manual creator step. |
| 7 | `netbox-sync-agent` README covers setup, key pinning, exit codes & security model statement | **PASS** | Complete in [`companion/netbox-sync-agent/README.md`](../companion/netbox-sync-agent/README.md) (`Apache-2.0` `LICENSE`, 9 commands, exit codes `0/2/3/4/5/6/7`, Ed25519 key pinning, security model). |
| 8 | Distribution link install tested in ≤ 5 minutes following Judge Quickstart | **GUIDE READY / DEVELOPER CONSOLE TOGGLE REQUIRED** | Step-by-step ≤ 5-minute guide complete in [`docs/JUDGE_QUICKSTART.md`](./JUDGE_QUICKSTART.md). Toggling public Sharing distribution link in Atlassian Developer Console (`forge deploy -e production`) is a manual account-owner step. |

---

## 2. Complete 33-Feature Anti-MVP Acceptance Matrix (`F-01..F-33`, `06` §9.5)

| F | Feature | Key Implementation Modules | Verified Tests & Live Gates |
| :-: | :-- | :-- | :-- |
| **F-01** | Signed telemetry ingest | `src/triggers/webtrigger.ts`, `src/platform/crypto.ts` | `tests/workers/wp09_webtriggers_validator_detective.test.ts`, `tests/companion/wp14_ts_python_parity.test.ts`, `L-01`, `S0-G06` |
| **F-02** | Live log drop parser | `src/core/logParser.ts`, `src/core/smiParser.ts`, `src/core/dcgmParser.ts`, `static/rack-wall/src/tabs/LogDriftTab.tsx` | `tests/core/engine1_xid.test.ts`, `tests/ui/wp12_tabs_dom.test.tsx`, `L-02` |
| **F-03** | Taxonomy & policies (`XID_TAXONOMY_V1`) | `src/core/xidTaxonomy.ts` | `tests/core/engine1_xid.test.ts` (`T-XID-01..14`), `L-02` |
| **F-04** | Bad-Bay & bay lifecycle | `src/core/hazardEngine.ts`, `src/app/faults/faultService.ts` | `tests/core/engine2_hazard.test.ts` (`T-BAY-01..08`), `tests/app/wp07_faults_and_cascade.test.ts`, `L-02` |
| **F-05** | Card-suspect & lemon level | `src/core/hazardEngine.ts`, `src/app/rma/rmaService.ts` | `tests/core/engine2_hazard.test.ts`, `tests/app/wp07_bridge_rma_drift_seed_setup.test.ts`, `L-09` |
| **F-06** | Beta-Binomial lot health | `src/core/betaQuantile.ts`, `src/core/hazardEngine.ts`, `static/rack-wall/src/tabs/RmaLotsTab.tsx` | `tests/core/engine2_hazard.test.ts` (400 SciPy golden quantiles `< 1e-9`), `L-03` |
| **F-07** | Impact model & spare-node toggle | `src/core/impactModel.ts`, `src/core/explain.ts`, `static/rack-wall/src/surfaces/GlobalPage.tsx` | `tests/core/engine3_impact.test.ts` (`T-IMP-01..05`), `L-03` |
| **F-08** | MCF with compatibility & convex scarcity | `src/core/scarcity.ts`, `src/core/mcfNetwork.ts`, `src/core/mcfSolver.ts` | `tests/core/engine4_mcf.test.ts` (500 random instances + brute-force `F <= 7` + `F = 256 < 250 ms`), `L-04` |
| **F-09** | Dual certificate (server & browser Worker) + tamper test | `src/core/dualCertificate.ts`, `static/shared/certVerifyCore.ts`, `static/shared/verify.worker.ts`, `static/shared/GuillocheSeal.tsx` | `tests/core/engine4_mcf.test.ts`, `tests/ui/wp11_components_dom.test.tsx`, `L-04` |
| **F-10** | Greedy comparator & honest savings | `src/core/greedyBaseline.ts`, `static/rack-wall/src/command/SolvePlanDrawer.tsx` | `tests/core/engine4_mcf.test.ts`, `tests/ui/wp11_components_dom.test.tsx`, `L-04` |
| **F-11** | Unscripted random cascade | `src/core/cascadeGenerator.ts`, `src/app/planning/wavePlanService.ts` | `tests/core/engine4_mcf.test.ts`, `tests/app/wp07_faults_and_cascade.test.ts`, `L-04` |
| **F-12** | Wave commit (`slot claims`, per-cage blocks, pinned re-solve, retries, J0–J4) | `src/app/waves/waveCommitService.ts`, `src/app/planning/wavePlanService.ts` | `tests/app/wp07_wave_jsm_portal.test.ts`, `tests/app/wp06_07_adversarial_regressions.test.ts`, `L-05`, `L-14` |
| **F-13** | Sharded ledger (`shardOf`), `P-APPEND`/`P-MOVE`, `LP(channel)`, Ed25519 roots | `src/core/custody/shardRouter.ts`, `src/core/custodyCrypto.ts`, `src/db/append.ts`, `src/db/move.ts` | `tests/core/custody_crypto.test.ts`, `tests/db/wp05_custody_concurrency.test.ts`, `L-05` |
| **F-14** | EPOCH/Archive seals, sealed export & `P-PRUNE` prefix compaction | `src/core/merkle.ts`, `src/db/prune.ts`, `src/app/custody/custodyQueryService.ts` | `tests/db/wp05_custody_concurrency.test.ts`, `tests/companion/wp14_ts_python_parity.test.ts`, `L-10`, `L-15` |
| **F-15** | Free JSM Portal cut-sheet, power-on window, DOA loop & substitutions | `src/app/portal/portalCutSheetService.ts`, `src/resolvers/portal.ts`, `static/shared/PortalCutSheetView.tsx` | `tests/app/wp07_wave_jsm_portal.test.ts`, `tests/ui/wp13_portal_panel_admin_dom.test.tsx`, `L-05`, `L-14`, `T-PERF-09` |
| **F-16** | Workflow validator (`latestOpen`, heartbeat & `probeValidatorLive`) | `src/validators/swapClosure.ts`, `src/app/setup/setupService.ts` | `tests/workers/wp09_webtriggers_validator_detective.test.ts`, `L-06`, `L-14` |
| **F-17** | Nightly Detective sweep (bypass, tamper, seam-anchored chain, global walk) | `src/workers/detective.ts` | `tests/workers/wp09_webtriggers_validator_detective.test.ts`, `L-06`, `L-15` |
| **F-18** | RMA lifecycle & `dcgmi diag` level ≥ 3 burn-in | `src/core/rmaMachine.ts`, `src/core/burnIn.ts`, `src/app/rma/rmaService.ts`, `static/rack-wall/src/tabs/RmaLotsTab.tsx` | `tests/core/engine5_rma.test.ts`, `tests/resolvers/wp12_wp13_sql_integration.test.ts`, `L-09` |
| **F-19** | Lemon ×2 escalation pack (incl. `prunedHistory` refs) | `src/core/escalationPack.ts`, `src/app/rma/rmaService.ts`, `static/shared/LineageRingsSvg.tsx` | `tests/core/engine5_rma.test.ts`, `tests/app/wp07_bridge_rma_drift_seed_setup.test.ts`, `L-09` |
| **F-20** | Streaming 3-way drift reconciler & human-approved `RECONCILE` | `src/core/driftReconciler.ts`, `src/app/drift/driftService.ts`, `static/rack-wall/src/tabs/LogDriftTab.tsx` | `tests/core/engine6_drift_and_seeder.test.ts`, `tests/resolvers/wp12_wp13_sql_integration.test.ts`, `L-07` |
| **F-21** | NetBox PATCH compiler (`dedupe_key`/`order_key`/`altSerial`) & async header-last bridge | `src/core/netboxPatch.ts`, `src/db/bridgeRepo.ts`, `src/app/bridge/bridgeService.ts` | `tests/app/wp07_bridge_rma_drift_seed_setup.test.ts`, `tests/companion/wp14_ts_python_parity.test.ts`, `L-07` |
| **F-22** | Apache-2.0 Python `netbox-sync-agent` CLI (all 9 commands) | `companion/netbox-sync-agent/hotswap_sync/**` | `companion/netbox-sync-agent/tests/test_cli_suite.py` (`T-CLI-01..12`), `tests/companion/wp14_ts_python_parity.test.ts`, `L-01`, `L-07`, `L-10`, `L-15` |
| **F-23** | 9 `rovo:mcp` tools, Stage-A/B `waveCages`, `no-asapp-in-mcp` + `enqueueFromMcp` | `src/mcp/**`, `src/app/authz/authzService.ts`, `src/app/jobs/enqueueFromMcp.ts` | `tests/security/wp08_mcp_handlers_authz.test.ts`, `L-08`, `dist/mcp-closure.txt` |
| **F-24** | Cage Captain agent (5 actions, prompt contract verified) | `prompts/cage-captain.md`, `src/app/captain/captainRouter.ts`, `manifest.yml` | `tools/check-manifest.ts`, `tests/narration/wp10_captain_llm.test.ts`, `L-08` |
| **F-25** | `@forge/llm` narration, identifier-masked grounding & template fallback | `src/platform/llm.ts`, `src/app/narration/**` | `tests/security/wp06_07_authz_llm_sec.test.ts` (`T-LLM-01..11`), `tests/narration/wp10_captain_llm.test.ts`, `S0-G10`, `L-08` |
| **F-26** | 60 fps 2,048-GPU Canvas 2D + SVG Rack Wall (`Hall Tilt` + Isometric Cutaway) | `static/rack-wall/src/command/**`, `static/shared/ChassisCutaway.tsx` | `tests/ui/wp11_palette_guilloche_model.test.ts`, `tests/ui/wp11_components_dom.test.tsx`, `tests/ui/wp15_rackwall_perf.test.tsx` (`T-PERF-06` decode/layout) |
| **F-27** | `@forge/realtime` hints (+`RETRY_PLAN_READY`, `POWER_ON_PENDING`) & polling fallback | `src/platform/realtime.ts`, `src/app/shared/hintEmitter.ts`, `static/shared/realtimeClient.ts` | `tests/platform/wp06_platform_adapters.test.ts`, `tests/ui/wp11_realtime_client.test.ts`, `S0-G08`, `L-05` |
| **F-28** | MCP Console & Capability Banner (byte-identical handler parity) | `static/rack-wall/src/tabs/McpCaptainTab.tsx`, `src/resolvers/main.ts` | `tests/ui/wp12_tabs_dom.test.tsx`, `tests/resolvers/wp09_main_portal_resolvers.test.ts`, `L-08` |
| **F-29** | Deterministic Seeder (Profile S/L) & 1-Click Cleanup (`0` residue) | `src/core/seederModel.ts`, `src/app/seeder/seederService.ts`, `src/app/cleanup/cleanupService.ts` | `tests/core/engine6_drift_and_seeder.test.ts`, `tests/app/wp07_bridge_rma_drift_seed_setup.test.ts`, `L-12` |
| **F-30** | 6-Step Admin Setup Wizard (bridge create/bind, `tech_cap_swaps`, validator live probe, key rotation) | `static/rack-wall/src/surfaces/AdminPage.tsx`, `src/app/setup/setupService.ts` | `tests/ui/wp13_portal_panel_admin_dom.test.tsx` (`T-UX-37..42`), `tests/resolvers/wp12_wp13_sql_integration.test.ts` |
| **F-31** | Reaper (`ui_event` TTL, DOA outbox, crash recovery) & SQL budget governor (`R/M1/M2`) | `src/db/reaper.ts`, `src/workers/reaper.ts`, `src/db/governor.ts`, `src/workers/asyncWorker.ts` | `tests/db/wp04_db_governor.test.ts`, `tests/db/wp05_custody_concurrency.test.ts`, `L-13`, `T-PERF-10` |
| **F-32** | Optional Jira Assets linkage & flagged write-back | `src/workers/asyncWorker.ts` (`runAssetsWritebackIfEnabled`), `static/rack-wall/src/surfaces/AdminPage.tsx` | `S0-G12`, `tools/copy-lint.ts` (`"Complementing Jira Assets"`), `tests/workers/wp09_webtriggers_validator_detective.test.ts` |
| **F-33** | Compact Jira Issue Panel (`Wave` & `RMA` views) | `static/rack-wall/src/surfaces/IssuePanel.tsx`, `src/resolvers/main.ts` (`getIssuePanelData`) | `tests/ui/wp13_portal_panel_admin_dom.test.tsx`, `L-05`, gzip `41.8 KiB <= 60 KiB` |

---

## 3. Verified Performance Budgets (`06` §9.4, `T-PERF-01..10`)

| Path | SSOT Budget | Automated Gate Assertion |
| :-- | :-- | :-- |
| `getHallView` (Profile S, 2,048 GPUs) | p95 `< 600 ms`, payload `<= 64 KiB`, Class R `<= 12` stmts | Asserted in `tests/e2e-live/live_gates_suite.test.ts` (`~29.7 KiB`, `11` stmts) |
| Solve `F <= 64` | e2e `< 2.0 s`, core `< 120 ms` | Asserted in `tests/e2e-live/live_gates_suite.test.ts` |
| Solve `F = 256` core (`T-PERF-03`) | `< 250 ms` | Asserted in `tests/core/engine4_mcf.test.ts` & `tests/e2e-live/live_gates_suite.test.ts` |
| Browser Dual Certificate Verify (`T-PERF-04`, `E >= 15k` arcs) | `< 150 ms` in Worker | Asserted in `tests/e2e-live/live_gates_suite.test.ts` (`verifyCertificateDetailed` on `E >= 15k` arcs `< 150 ms`) |
| Portal `submitScan -> VERIFIED` (`T-PERF-09` & Class M1) | `<= 24` SQL stmts, `< 1.8 s` with 32-part bridge active | Asserted in `tests/app/wp07_wave_jsm_portal.test.ts` & `tests/e2e-live/live_gates_suite.test.ts` |
| `commitWave` (Class M2) | `<= 8 + 20*(#sourceCages + 1)` stmts, `< 2.5 s` | Asserted in `tests/e2e-live/live_gates_suite.test.ts` |
| Workflow Validator (`validateSwapClosure`) | `< 1.5 s` | Asserted in `tests/e2e-live/live_gates_suite.test.ts` |
| Rack Wall 2,048-cell decode & layout (`T-PERF-06` / `L-11`) | `<= 4 ms / frame` (`≥ 55 fps` browser canvas trace) | Node decode/layout geometry (`<= 4 ms/frame`) asserted in `tests/ui/wp15_rackwall_perf.test.tsx`; full browser Chromium 10 s canvas FPS trace verified during live UI capture (`L-11`). |
| UI Gzip Budgets (`UI-D8`, `check-ui-dist`) | Global `<= 180 KiB`, IssuePanel `<= 60 KiB`, Portal `<= 70 KiB`, Worker `<= 40 KiB` | Asserted on every `npm run gates` (`100.1 / 41.8 / 42.6 / 33.4 KiB`) |
