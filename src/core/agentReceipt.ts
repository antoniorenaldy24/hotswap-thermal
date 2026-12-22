/**
 * Pure Deterministic Agent Receipt Cryptography & Built-In Runbook Catalog (`X8`, INV-05).
 *
 * - Domain: `HOTSWAP-AGENT-RECEIPT-v1`
 * - Zero IO, zero Date.now/Math.random, zero `@forge/*` imports.
 * - Never embeds raw user input — only canonical SHA-256 `inputDigest` and `outputDigest` (`I-MCP-2`).
 */
import type { AgentCallSource, AgentCallVerdict } from '../contracts/enums';
import { canonicalizeJson } from './jcs';
import {
  PURE_HASH_PORT,
  sha256Hex,
  type Ed25519VerifyPort,
  type HashPort,
} from './ports';
import { utf8ToBytes } from './sha256';

export const DOMAIN_AGENT_RECEIPT = 'HOTSWAP-AGENT-RECEIPT-v1';
export const AGENT_RECEIPT_GENESIS_DOMAIN = 'HOTSWAP-AGENT-RECEIPT-GENESIS-v1';

export function computeAgentReceiptGenesisHash(hashPort: HashPort = PURE_HASH_PORT): string {
  return sha256Hex(AGENT_RECEIPT_GENESIS_DOMAIN, hashPort);
}

export interface AgentReceiptSignableFields {
  requestId: string;
  tool: string;
  source: AgentCallSource;
  actorAaid: string;
  verdict: AgentCallVerdict;
  replayed: boolean;
  inputDigest: string;
  outputDigest: string;
  ledgerRef: string | null;
  prevReceiptHash: string;
  ts: number;
}

export interface StoredAgentReceipt extends AgentReceiptSignableFields {
  receiptId: string;
  seq: number;
  receiptHash: string;
  sigB64: string | null;
  sigKeyId: string | null;
}

/**
 * Builds canonical domain-separated payload bytes signed by Ed25519 (`X8`):
 * `HOTSWAP-AGENT-RECEIPT-v1|<JCS({actorAaid,inputDigest,ledgerRef,outputDigest,prevReceiptHash,replayed,requestId,source,tool,ts,verdict})>`
 */
export function buildAgentReceiptSignPayload(fields: AgentReceiptSignableFields): Uint8Array {
  const canonical = canonicalizeJson({
    actorAaid: fields.actorAaid,
    inputDigest: fields.inputDigest,
    ledgerRef: fields.ledgerRef,
    outputDigest: fields.outputDigest,
    prevReceiptHash: fields.prevReceiptHash,
    replayed: fields.replayed,
    requestId: fields.requestId,
    source: fields.source,
    tool: fields.tool,
    ts: fields.ts,
    verdict: fields.verdict,
  });
  return utf8ToBytes(`${DOMAIN_AGENT_RECEIPT}|${canonical}`);
}

export function computeAgentReceiptHash(
  fields: AgentReceiptSignableFields,
  hashPort: HashPort = PURE_HASH_PORT,
): string {
  return sha256Hex(buildAgentReceiptSignPayload(fields), hashPort);
}

export interface VerifySingleReceiptResult {
  valid: boolean;
  hashValid: boolean;
  signatureStatus: 'VALID' | 'UNSIGNED' | 'INVALID';
  reason?: string;
}

export function verifySingleAgentReceipt(params: {
  receipt: StoredAgentReceipt;
  publicKeysById: ReadonlyMap<string, string>;
  verifyPort: Ed25519VerifyPort;
  hashPort?: HashPort;
}): VerifySingleReceiptResult {
  const hashPort = params.hashPort ?? PURE_HASH_PORT;
  const payloadBytes = buildAgentReceiptSignPayload(params.receipt);
  const expectedHash = sha256Hex(payloadBytes, hashPort);
  const hashValid = expectedHash === params.receipt.receiptHash;
  if (!hashValid) {
    return {
      valid: false,
      hashValid: false,
      signatureStatus: params.receipt.sigB64 ? 'INVALID' : 'UNSIGNED',
      reason: `Receipt hash mismatch (expected ${expectedHash.slice(0, 12)}, found ${params.receipt.receiptHash.slice(0, 12)})`,
    };
  }

  if (!params.receipt.sigB64 || !params.receipt.sigKeyId) {
    return {
      valid: true,
      hashValid: true,
      signatureStatus: 'UNSIGNED',
    };
  }

  const pub = params.publicKeysById.get(params.receipt.sigKeyId);
  if (!pub) {
    return {
      valid: false,
      hashValid: true,
      signatureStatus: 'INVALID',
      reason: `Unknown signing key '${params.receipt.sigKeyId}'`,
    };
  }

  const sigOk = params.verifyPort.ed25519Verify(pub, payloadBytes, params.receipt.sigB64);
  if (!sigOk) {
    return {
      valid: false,
      hashValid: true,
      signatureStatus: 'INVALID',
      reason: 'Ed25519 signature verification failed',
    };
  }

  return {
    valid: true,
    hashValid: true,
    signatureStatus: 'VALID',
  };
}

export interface VerifyReceiptChainResult {
  ok: boolean;
  verifiedCount: number;
  issues: Array<{ receiptId: string; seq: number; reason: string }>;
}

/**
 * Verifies an ordered ascending slice of chained `agent_call_ledger` receipts.
 */
export function verifyAgentReceiptChain(params: {
  receipts: readonly StoredAgentReceipt[];
  anchorPrevHash?: string;
  publicKeysById: ReadonlyMap<string, string>;
  verifyPort: Ed25519VerifyPort;
  hashPort?: HashPort;
}): VerifyReceiptChainResult {
  const hashPort = params.hashPort ?? PURE_HASH_PORT;
  const issues: Array<{ receiptId: string; seq: number; reason: string }> = [];
  let expectedPrevHash = params.anchorPrevHash ?? computeAgentReceiptGenesisHash(hashPort);
  let verifiedCount = 0;

  for (let i = 0; i < params.receipts.length; i++) {
    const r = params.receipts[i]!;
    if (i > 0 && r.seq !== params.receipts[i - 1]!.seq + 1) {
      issues.push({
        receiptId: r.receiptId,
        seq: r.seq,
        reason: `Non-contiguous receipt sequence (expected ${params.receipts[i - 1]!.seq + 1}, got ${r.seq})`,
      });
    }
    if (r.prevReceiptHash !== expectedPrevHash) {
      issues.push({
        receiptId: r.receiptId,
        seq: r.seq,
        reason: `Broken receipt chain link (prevReceiptHash mismatch at seq=${r.seq})`,
      });
    }
    const check = verifySingleAgentReceipt({
      receipt: r,
      publicKeysById: params.publicKeysById,
      verifyPort: params.verifyPort,
      hashPort,
    });
    if (!check.valid) {
      issues.push({
        receiptId: r.receiptId,
        seq: r.seq,
        reason: check.reason ?? 'Receipt invalid',
      });
    } else {
      verifiedCount++;
    }
    expectedPrevHash = r.receiptHash;
  }

  return { ok: issues.length === 0, verifiedCount, issues };
}

// --- Built-In Read-Only Runbooks (Honest MCP Resource Emulation via `get-runbook`) ---

export interface HotswapRunbookDoc {
  uri: string;
  title: string;
  version: '1.0';
  summary: string;
  emulationNote: string;
  markdown: string;
  sha256: string;
}

const RUNBOOK_EMULATION_NOTE =
  'Forge rovo:mcp exposes tool actions only (no native MCP Resources/Prompts in manifest schema); get-runbook provides deterministic read-only hotswap:// URI emulation.';

const RAW_RUNBOOKS: ReadonlyArray<Omit<HotswapRunbookDoc, 'version' | 'emulationNote' | 'sha256'>> = [
  {
    uri: 'hotswap://runbooks/index',
    title: 'HOTSWAP-THERMAL SRE Runbook Index',
    summary: 'Directory of all deterministic operational runbooks available over hotswap:// URIs.',
    markdown: [
      '# HOTSWAP-THERMAL Deterministic Runbook Index',
      '',
      '- `hotswap://runbooks/certified-swap` — End-to-end certified swap wave planning, two-person approval, and portal scan verification.',
      '- `hotswap://runbooks/xid-triage` — Deterministic NVIDIA XID / DCGM / CDU fault axis classification (Slot vs Card vs App).',
      '- `hotswap://runbooks/rma-dispute` — OEM Lemon x2 escalation pack and Merkle selective-disclosure custody proof workflow.',
      '- `hotswap://runbooks/two-person-approval` — Agents propose soft HOLD, humans approve HOLD -> RESERVED before physical dispatch.',
      '- `hotswap://runbooks/merkle-selective-disclosure` — Offline verification of per-serial Merkle inclusion proofs and Ed25519 receipts.',
    ].join('\n'),
  },
  {
    uri: 'hotswap://runbooks/certified-swap',
    title: 'Certified Swap Wave & Dual Certificate Verification Runbook',
    summary: 'Step-by-step protocol for planning, verifying, approving, and executing a GPU swap wave.',
    markdown: [
      '# Certified Swap Wave Runbook',
      '',
      '1. Triage raw logs via `parse-nvidia-log` (dry-run) or persist via `report-fault`.',
      '2. Solve optimal wave via `plan-wave` and inspect `certificate.{verified, maxViolation, certSha256}`.',
      '3. Inspect cash-vs-risk trade-offs via `pareto-frontier`, 30-day dollar risk via `simulate-counterfactual`, and LP dual shadow stock advice via `explain-plan`.',
      '4. Propose dispatch via `request-dispatch` (or `commit-wave` from MCP/Rovo). This places a time-limited soft `HOLD` (30 min default) and NEVER reserves physical hardware without human sign-off.',
      '5. A distinct human cage captain approves the hold (`HOLD -> RESERVED`), releasing the Remote-Hands Cut-Sheet.',
      '6. Remote hands scan pulled + installed serials and confirm power-on (`VERIFIED`). Closure gate verifies `latestOpen(W) = 0` and intact Ed25519 custody chain.',
    ].join('\n'),
  },
  {
    uri: 'hotswap://runbooks/xid-triage',
    title: 'NVIDIA XID, DCGM & CDU Thermal Fault Triage Runbook',
    summary: 'Deterministic separation of CARD_HW, SLOT_HW, and APP_IGNORED signals.',
    markdown: [
      '# XID / DCGM / Thermal Triage Runbook',
      '',
      '- **APP_IGNORED (`RECORD_ONLY`):** XID 13, 31, 43 and `DIAG:SOFTWARE_ENV` (driver/env mismatch) NEVER change slot hardware state and NEVER recommend a ~$30k hardware swap.',
      '- **SLOT_HW (`OFFLINE` / Bad-Bay Quarantine):** XID 79 (fallen off bus), PCIe link errors, CDU flow/leak faults. Two distinct serials failing SLOT_HW in the same bay within 30 days quarantine the bay (`D >= 2 / 30d`).',
      '- **CARD_HW (`SWAP`):** XID 48 (double-bit ECC), XID 64/94/95, repeated XID 63 row-remap exhaustion, or verified 60s fixed-anchor DCGM thermal/power violation.',
      '- **Thermal Twin (`thermal-whatif`):** Closed-form RC thermal model (`C*dT/dt = P - (T - T_supply)/R_th`) is strictly advisory (`advisoryOnly: true`) and never mutates hardware state.',
    ].join('\n'),
  },
  {
    uri: 'hotswap://runbooks/rma-dispute',
    title: 'OEM RMA Dispute & Selective Disclosure Runbook',
    summary: 'How to prove serial custody to an OEM vendor without exposing other datacenter serials.',
    markdown: [
      '# OEM RMA Dispute & Selective Disclosure Runbook',
      '',
      '1. Call `where-is-serial` to retrieve lot posterior (`k/n`, 95% CrI), RMA lineage generation, and Lemon level.',
      '2. Call `prove-serial` to obtain **Selective Disclosure via Merkle Inclusion Proof**: only the target serial legs, their domain-separated SHA-256 Merkle sibling paths (`0x00` leaf / `0x01` internal node), and the Ed25519-signed EPOCH seal.',
      '3. Share the JSON proof bundle with the OEM vendor. They can verify inclusion offline using `verify_mcp_proofs.py` without seeing any unrelated serials in the cage.',
    ].join('\n'),
  },
  {
    uri: 'hotswap://runbooks/two-person-approval',
    title: 'Two-Person Human Approval Rule (I-MCP-1)',
    summary: 'Safety boundary preventing autonomous external agents from reserving physical $30k+ GPUs.',
    markdown: [
      '# Two-Person Human Approval Rule',
      '',
      '- **Invariant I-MCP-1:** No external agent path (`MCP` / `ROVO`) can transition a GPU to `RESERVED` without a human approval event recorded in `dispatch_approval` and `audit_log`.',
      '- Calling `request-dispatch` or `commit-wave` from MCP creates a time-limited soft `HOLD` (`holdExpiresAt`) and a JSM approval ticket.',
      '- A distinct human approver (`approverAaid != requestedBy`) approves the hold, atomically converting `HOLD -> RESERVED` via compare-and-swap.',
      '- Unapproved holds auto-expire in P-REAPER (`HOLD -> PLANNED` with `HOLD_EXPIRED`) so spares are never stranded.',
    ].join('\n'),
  },
  {
    uri: 'hotswap://runbooks/merkle-selective-disclosure',
    title: 'Offline Verification of Dual Certificates, Merkle Proofs & Agent Receipts',
    summary: 'Exact cryptographic verification formulas for external clients (Claude Code / Cursor / Python verifier).',
    markdown: [
      '# Offline Cryptographic Verification Reference',
      '',
      '- **Dual Certificate (`DualCertificateV1`):** Exact-integer conservation, unit-arc capacity, and complementary slackness `reducedCost >= 0` across all residual arcs (`BigInt` exact above 2^52).',
      '- **Merkle Inclusion Proof:** Leaf = `SHA-256(0x00 || hexToBytes(entryHash))`; Node = `SHA-256(0x01 || L || R)`; odd trailing node promoted unchanged.',
      '- **Agent Receipt (`HOTSWAP-AGENT-RECEIPT-v1`):** `Ed25519.verify(spkiPub, utf8("HOTSWAP-AGENT-RECEIPT-v1|" + JCS(fields)), sigB64)` and `SHA-256(payload) === receiptHash`.',
    ].join('\n'),
  },
];

export const BUILTIN_RUNBOOK_URIS: readonly string[] = RAW_RUNBOOKS.map((r) => r.uri);

export function getBuiltInRunbook(uri: string): HotswapRunbookDoc | null {
  const found = RAW_RUNBOOKS.find((r) => r.uri === uri);
  if (!found) return null;
  return {
    ...found,
    version: '1.0',
    emulationNote: RUNBOOK_EMULATION_NOTE,
    sha256: sha256Hex(found.markdown),
  };
}
