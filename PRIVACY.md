# Privacy Policy & Terms of Use — HOTSWAP-THERMAL

**Effective Date:** December 22, 2026  
**Publisher:** Renaldy Antonio  
**Support Contact:** https://github.com/antoniorenaldy24/hotswap-thermal/issues  
**App ID:** `204477de-4a5b-4473-a50e-e91d2c799570`

---

## 1. Zero External Egress ("Runs on Atlassian")

**HOTSWAP-THERMAL** runs 100% natively on Atlassian Forge.

- **No external servers or third-party data egress:** The Forge app manifest declares zero external fetch permissions and makes zero outbound network calls outside Atlassian Cloud.
- **Data residency inside your Atlassian tenant:** All operational records (GPU slot topology, swap plans, dual optimality certificates, Ed25519 custody ledger entries, and optional demo seed data) are stored exclusively in Atlassian **Forge SQL** and **Forge KVS** within your Atlassian site.
- **Atlassian-hosted AI:** Cage Captain explanations use Atlassian-hosted **Forge LLM** (`@forge/llm`) strictly over grounded, deterministic tool results without sending raw logs or customer data outside Atlassian.

## 2. Personal Data Declaration

- **Stores personal data:** **No.**
- HOTSWAP-THERMAL operates on datacenter hardware metadata (slot paths, GPU serial numbers, SKU/lot identifiers, cooling telemetry, and Jira issue keys).
- User permission checks (`asUser`) use Atlassian Account IDs (AAIDs) transiently via Atlassian platform APIs solely to enforce Jira project permissions (`BROWSE_PROJECTS`, `EDIT_ISSUES`, `ADMINISTER`) and record audit attribution for approval/custody actions inside your site's Forge SQL database.

## 3. Data Retention & Deletion

- Site administrators can remove all generated demo data at any time from **HOTSWAP-THERMAL Setup → Clean up demo**.
- Uninstalling HOTSWAP-THERMAL from your Atlassian site removes access to the app, and Forge-managed storage is governed by Atlassian Cloud's standard Forge app data lifecycle and retention policies.

## 4. Terms of Use

- HOTSWAP-THERMAL is provided **"as is"** without warranty of any kind, for operational evaluation and hackathon demonstration purposes (Atlassian Codegeist 2026).
- Simulated demo halls, serial numbers, barcode scans, and modeled cost savings are provided for testing and evaluation; operators remain responsible for verifying physical datacenter safety procedures before performing live hardware maintenance.
- Source code and issue tracking are maintained publicly at https://github.com/antoniorenaldy24/hotswap-thermal.
