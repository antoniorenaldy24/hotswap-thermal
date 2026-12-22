/**
 * Disclosure Hygiene Gate (`ARM-14`, `C9`, `INV-14`):
 * Verifies Realtime hint contracts (`HintV1Schema`, `AgentAtcHintV1Schema`) remain strictly ID-only,
 * reject undeclared free-text/PII/secret/cost fields, and stay well under the 4 KiB Realtime cap.
 */
import path from 'node:path';
import {
  AgentAtcHintV1Schema,
  HintV1Schema,
  REALTIME_MAX_BYTES,
} from '../src/contracts/hints';

export interface RealtimeHintAuditResult {
  ok: boolean;
  errors: string[];
  checksPassed: number;
}

export function auditRealtimeHintContracts(): RealtimeHintAuditResult {
  const errors: string[] = [];
  let checksPassed = 0;

  // 1. Valid ID-only HintV1 must parse and stay << 4 KiB
  const validHint = {
    v: 1,
    eventId: '01JFX000000000000000000000',
    type: 'THERMAL_ALARM',
    refs: { slotPaths: ['H1.C4.R25.N01.G01'], waveId: '01JFX000000000000000000001' },
    at: 1_766_500_000_000,
  };
  if (!HintV1Schema.safeParse(validHint).success) {
    errors.push('Valid HintV1 failed schema validation');
  } else {
    checksPassed++;
  }
  const validHintBytes = Buffer.byteLength(JSON.stringify(validHint), 'utf8');
  if (validHintBytes > REALTIME_MAX_BYTES) {
    errors.push(`Valid HintV1 exceeded ${REALTIME_MAX_BYTES} bytes`);
  } else {
    checksPassed++;
  }

  // 2. HintV1 MUST reject free-text, secrets, PII, raw logs, or dollar/cost fields (`INV-14`)
  const forbiddenHintPayloads = [
    { ...validHint, rawLog: 'NVRM Xid 79' },
    { ...validHint, email: 'user@corp.com' },
    { ...validHint, secret: 'hmac-key' },
    { ...validHint, refs: { ...validHint.refs, costCents: 1000 } },
    { ...validHint, refs: { ...validHint.refs, message: 'plaintext leak' } },
  ];
  for (const bad of forbiddenHintPayloads) {
    if (HintV1Schema.safeParse(bad).success) {
      errors.push(`HintV1Schema failed to reject forbidden disclosure payload: ${JSON.stringify(bad)}`);
    } else {
      checksPassed++;
    }
  }

  // 3. Valid AgentAtcHintV1 (hashed actorHash8 only, zero plaintext accountId/input!)
  const validAtc = {
    v: 1,
    receiptId: '01JFX000000000000000000010',
    requestId: '01JFX000000000000000000011',
    tool: 'request-dispatch',
    source: 'MCP',
    verdict: 'HOLD_CREATED',
    replayed: false,
    actorHash8: 'a1b2c3d4',
    deniedCages: ['SPC-SEC'],
    receiptSigned: true,
    receiptHash8: 'deadbeef',
    inputDigest: 'a'.repeat(64),
    at: 1_766_500_000_000,
  };
  if (!AgentAtcHintV1Schema.safeParse(validAtc).success) {
    errors.push('Valid AgentAtcHintV1 failed schema validation');
  } else {
    checksPassed++;
  }
  if (Buffer.byteLength(JSON.stringify(validAtc), 'utf8') > REALTIME_MAX_BYTES) {
    errors.push(`Valid AgentAtcHintV1 exceeded ${REALTIME_MAX_BYTES} bytes`);
  } else {
    checksPassed++;
  }

  // 4. AgentAtcHintV1 MUST reject plaintext accountId, rawInput, rawOutput, or unhashed actor
  const forbiddenAtcPayloads = [
    { ...validAtc, accountId: '712020:secret-aaid' },
    { ...validAtc, rawInput: { serial: 'SN-1' } },
    { ...validAtc, rawOutput: { secret: 'x' } },
    { ...validAtc, actorHash8: 'not-8-hex-chars!' },
  ];
  for (const bad of forbiddenAtcPayloads) {
    if (AgentAtcHintV1Schema.safeParse(bad).success) {
      errors.push(`AgentAtcHintV1Schema failed to reject forbidden payload: ${JSON.stringify(bad)}`);
    } else {
      checksPassed++;
    }
  }

  return { ok: errors.length === 0, errors, checksPassed };
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith('check-realtime-hints')) {
  const res = auditRealtimeHintContracts();
  if (!res.ok) {
    for (const e of res.errors) console.error(`[check-realtime-hints] FAIL: ${e}`);
    process.exit(1);
  }
  console.log(
    `[check-realtime-hints] PASS: ${res.checksPassed} disclosure-hygiene checks passed (ID-only, <= ${REALTIME_MAX_BYTES} B, zero PII/raw-input leaks).`,
  );
}
