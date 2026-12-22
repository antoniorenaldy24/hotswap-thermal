# HOTSWAP-THERMAL External Agent MCP Harness (Claude Code / Cursor)

Zero-egress external agent verification harness for **Codegeist 2026 — Best App with Atlassian MCP**.

## Architecture (Runs on Atlassian ELIGIBLE)
- All 17 HOTSWAP tools run natively inside Atlassian Forge (`rovo:mcp`) under `asUser()` RBAC with **zero outbound egress**.
- External agents (Claude Code, Cursor, VS Code Copilot) connect directly to Atlassian's hosted Rovo MCP endpoint (`https://mcp.atlassian.com/v1/sse`) configured in [`.mcp.json`](./.mcp.json).
- Every tool response returns:
  1. A locally verifiable `proof` block (`DUAL_CERTIFICATE`, `MERKLE_INCLUSION`, `POSTERIOR_PARAMS`, `PARETO_FRONTIER`, `COUNTERFACTUAL_SEED`, `THERMAL_PHYSICS`, `RUNBOOK_DIGEST`).
  2. A chained Ed25519-signed `HOTSWAP-AGENT-RECEIPT-v1` receipt stored in `agent_call_ledger` and streamed live to the **Agent Air-Traffic Control (ATC)** channel (`hotswap.v1.agents`).
- Calling `commit-wave` or `request-dispatch` from an external agent enforces the **Two-Person Human Approval Rule (`I-MCP-1`)**: it places a time-limited soft `HOLD` and opens a JSM approval ticket — zero physical `$30k+` GPUs move to `RESERVED` until a distinct human cage captain approves.

## Scripted Live SRE Scenario
1. **Find incidents via Atlassian built-in JQL MCP tool**, then fetch `hotswap://runbooks/certified-swap` via `get-runbook`.
2. **Plan & verify mathematically:** call `plan-wave`, `pareto-frontier`, `simulate-counterfactual`, and `explain-plan` (LP dual shadow stock advice).
3. **Propose physical dispatch safely:** call `request-dispatch` (or `commit-wave`) → receives `HOLD_PENDING_APPROVAL` + `approvalId` + signed `HOTSWAP-AGENT-RECEIPT-v1`. Watch the live call & RBAC allow/deny badges appear in Jira's **Agent ATC** feed in `< 1 s`.
4. **Verify proofs locally (zero egress, zero external Python dependencies — built-in pure-Python RFC 8032 Ed25519 SPKI verifier with optional `cryptography` fast path):**
   ```bash
   python companion/mcp-sre-harness/verify_mcp_proofs.py verify-receipt receipt.json
   python companion/mcp-sre-harness/verify_mcp_proofs.py verify-merkle prove_serial.json
   python companion/mcp-sre-harness/verify_mcp_proofs.py verify-cert dual_certificate.json
   ```
5. **Human sign-off:** distinct cage captain approves the hold in Jira UI → atomic CAS transitions `HOLD -> RESERVED`.
