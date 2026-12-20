import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  COMPAT_MASK,
  FactSheetV1Schema,
  HintV1Schema,
  LocationRefSchema,
  McpEnqueueParamsSchemas,
  PlanWaveInputSchema,
  ReportFaultInputSchema,
  ScanSubmissionV1Schema,
  SlotPathSchema,
  UlidSchema,
  isCompatBitsSatisfied,
} from '../src/contracts/index';
import { generateUlid } from '../src/core/ulid';
import { auditDdlSql } from '../tools/check-ddl';
import { auditManifest } from '../tools/check-manifest';
import { auditCopy, lintCopyText } from '../tools/copy-lint';
import { auditCustodyDeletes, auditCustodyDeletesInText } from '../tools/check-custody-deletes';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore JS rule module
import { computeMcpClosure } from '../eslint-rules/no-asapp-in-mcp.js';

const REPO_ROOT = process.cwd();

describe('WP-00 Contracts & Pure ULID', () => {
  it('generates deterministic Crockford Base32 ULIDs with injected ports (INV-05)', () => {
    const mkPrng = () => {
      let n = 1;
      return { nextU32: () => (n = (Math.imul(n, 1664525) + 1013904223) >>> 0) };
    };
    const a = generateUlid({ nowMs: () => 1766400000000 }, mkPrng());
    const b = generateUlid({ nowMs: () => 1766400000000 }, mkPrng());
    expect(a).toBe(b);
    expect(UlidSchema.safeParse(a).success).toBe(true);
    const later = generateUlid({ nowMs: () => 1766400000001 }, mkPrng());
    expect(later > a).toBe(true);
  });

  it('validates canonical slot paths, location_refs, and 52-bit compat bits', () => {
    expect(SlotPathSchema.safeParse('H1.C2.R12.N03.G04').success).toBe(true);
    expect(SlotPathSchema.safeParse('h1.c2.r12.n03.g04').success).toBe(false);
    expect(LocationRefSchema.safeParse('slot:H1.C2.R12.N03.G04').success).toBe(true);
    expect(LocationRefSchema.safeParse('resv:SPC-Z:01JFX000000000000000000000').success).toBe(true);
    expect(LocationRefSchema.safeParse('transit:SPC-A>SPC-Z').success).toBe(true);
    expect(LocationRefSchema.safeParse('external:archive').success).toBe(true);
    expect(LocationRefSchema.safeParse('bogus:foo').success).toBe(false);

    const req = COMPAT_MASK.NVLINK_GEN4 | COMPAT_MASK.SXM5_HGX_REV_A | COMPAT_MASK.AIR_HEATSINK_STANDARD;
    const unitOk = req | COMPAT_MASK.POWER_700W;
    const unitBad = COMPAT_MASK.NVLINK_GEN4 | COMPAT_MASK.LIQUID_DIRECT_COLDPLATE_V1;
    expect(isCompatBitsSatisfied(unitOk, req)).toBe(true);
    expect(isCompatBitsSatisfied(unitBad, req)).toBe(false);
  });

  it('enforces strict ID-only HintV1, FactSheetV1, and enqueueFromMcp payloads (INV-14, T-SEC-21)', () => {
    const validHint = {
      v: 1,
      eventId: '01JFX000000000000000000000',
      type: 'RETRY_PLAN_READY',
      refs: { slotPaths: ['H1.C2.R12.N03.G04'] },
      at: 1766400000000,
    };
    expect(HintV1Schema.safeParse(validHint).success).toBe(true);
    // Rejects cost/free-text leaks
    expect(HintV1Schema.safeParse({ ...validHint, message: 'leak' }).success).toBe(false);
    expect(HintV1Schema.safeParse({ ...validHint, refs: { costCents: 100 } }).success).toBe(false);

    // T-SEC-21: enqueueFromMcp rejects client-supplied accountIds or free text
    expect(
      McpEnqueueParamsSchemas.SYNC_PORTAL_PARTICIPANTS.safeParse({
        waveId: '01JFX000000000000000000000',
      }).success,
    ).toBe(true);
    expect(
      McpEnqueueParamsSchemas.SYNC_PORTAL_PARTICIPANTS.safeParse({
        waveId: '01JFX000000000000000000000',
        accountIds: ['attacker-aaid'],
      }).success,
    ).toBe(false);

    // FactSheetV1 rejects undeclared rawLog field
    expect(
      FactSheetV1Schema.safeParse({
        v: 1,
        kind: 'WORK_INSTRUCTION',
        title: 'Wave OPS-1',
        displayStrings: ['$2,406.40/hr'],
        numbers: [120],
        counts: { assignments: 4 },
        ids: ['H1.C2.R12.N03.G04'],
        facts: { bayState: 'OK' },
        rawLog: 'NVRM: Xid ...',
      }).success,
    ).toBe(false);
  });

  it('enforces refined cross-field guards on MCP & portal inputs', () => {
    expect(ReportFaultInputSchema.safeParse({ observedAt: 1766400000 }).success).toBe(false);
    expect(ReportFaultInputSchema.safeParse({ observedAt: 1766400000, xidCode: 79 }).success).toBe(true);
    expect(PlanWaveInputSchema.safeParse({ waveId: '01JFX000000000000000000000' }).success).toBe(false);
    expect(
      PlanWaveInputSchema.safeParse({
        waveId: '01JFX000000000000000000000',
        slotPath: 'H1.C2.R12.N03.G04',
      }).success,
    ).toBe(true);
    expect(ScanSubmissionV1Schema.safeParse({ slotPath: 'H1.C2.R12.N03.G04', clientRequestId: 'req-1' }).success).toBe(false);
    expect(
      ScanSubmissionV1Schema.safeParse({
        slotPath: 'H1.C2.R12.N03.G04',
        installedSerial: 'DEMO-H100-00123',
        clientRequestId: 'req-1',
      }).success,
    ).toBe(true);
  });
});

describe('WP-00/WP-01 Security, DDL, Manifest & Copy Gates', () => {
  it('passes check-manifest, check-ddl, copy-lint, and check-custody-deletes on the repo', () => {
    const manifest = auditManifest(REPO_ROOT);
    expect(manifest.errors).toEqual([]);
    expect(manifest.ok).toBe(true);

    const rawSql = fs.readFileSync(path.join(REPO_ROOT, 'migrations', 'v001_init.sql'), 'utf8');
    const ddl = auditDdlSql(rawSql);
    expect(ddl.errors).toEqual([]);
    expect(ddl.tableCount).toBe(41);

    const copy = auditCopy(REPO_ROOT);
    expect(copy.violations).toEqual([]);

    const deletes = auditCustodyDeletes(REPO_ROOT);
    expect(deletes.violations).toEqual([]);
  });

  it('rejects forbidden SQL constructs and enum drift (T-DB-01..03, T-DB-27, T-DB-29)', () => {
    const rawSql = fs.readFileSync(path.join(REPO_ROOT, 'migrations', 'v001_init.sql'), 'utf8');
    expect(auditDdlSql(rawSql + '\n-- bad\nCREATE TABLE x (id BIGINT AUTO_RANDOM PRIMARY KEY, FOREIGN KEY (id) REFERENCES y(id));').ok).toBe(false);
    expect(auditDdlSql(rawSql.replace('tech_cap_swaps SMALLINT', 'swap_min SMALLINT')).ok).toBe(false);
    expect(auditDdlSql(rawSql.replace('OK|QUARANTINED|INSPECTION', 'OK|BROKEN')).ok).toBe(false);
  });

  it('rejects non-prefix or unauthorized DELETE FROM custody_leg (T-CUS-19, T-SEC-23)', () => {
    expect(auditCustodyDeletesInText("sql.prepare('DELETE FROM custody_leg WHERE serial = ?')", 'src/db/other.ts').length).toBeGreaterThan(0);
    expect(auditCustodyDeletesInText("sql.prepare('DELETE FROM custody_leg WHERE serial = ?')", 'src/db/prune.ts').length).toBeGreaterThan(0);
    expect(auditCustodyDeletesInText("sql.prepare('DELETE FROM custody_leg WHERE cage_id = ? AND seq <= ? LIMIT 5000')", 'src/db/prune.ts')).toEqual([]);
  });

  it('rejects banned copy phrases (T-COPY-01)', () => {
    expect(lintCopyText('Switch now to avoid the Assets bill!', 'static/test.tsx').length).toBe(1);
    expect(lintCopyText('Validator blocks JSM approvals automatically.', 'static/test.tsx').length).toBe(1);
  });

  it('catches all adversarial asApp & @forge/events bypasses in MCP closure (T-SEC-10..16, T-SEC-21)', () => {
    // 1. Real src/mcp/handlers.ts has 0 violations
    const realRes = computeMcpClosure(path.join(REPO_ROOT, 'src', 'mcp', 'handlers.ts'), REPO_ROOT) as {
      violations: unknown[];
    };
    expect(realRes.violations).toEqual([]);

    // 2. Adversarial fixtures
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-mcp-sec-'));
    try {
      const cases: Array<[string, Record<string, string>]> = [
        ['direct-member', { 'src/mcp/a.ts': "import api from '@forge/api'; export const f = () => api.asApp();" }],
        ['named-import', { 'src/mcp/a.ts': "import { asApp } from '@forge/api'; export const f = asApp;" }],
        ['computed-concat', { 'src/mcp/a.ts': "const x: Record<string, unknown> = {}; export const f = x['as' + 'App'];" }],
        ['computed-forge-api', { 'src/mcp/a.ts': "import api from '@forge/api'; export const f = (k: string) => api[k];" }],
        ['dynamic-import', { 'src/mcp/a.ts': 'export const f = (p: string) => import(p);' }],
        [
          'transitive-asapp-port',
          {
            'src/platform/jira/asAppPort.ts': 'export const x = 1;',
            'src/app/helper.ts': "import { x } from '../platform/jira/asAppPort'; export const h = x;",
            'src/mcp/a.ts': "import { h } from '../app/helper'; export const f = h;",
          },
        ],
        [
          'direct-events-import',
          {
            'src/mcp/a.ts': "import { Queue } from '@forge/events'; export const q = new Queue({ key: 'x' });",
          },
        ],
      ];

      for (const [name, files] of cases) {
        const caseDir = path.join(tmp, name);
        for (const [rel, content] of Object.entries(files)) {
          const full = path.join(caseDir, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, content, 'utf8');
        }
        const res = computeMcpClosure(path.join(caseDir, 'src', 'mcp', 'a.ts'), caseDir) as {
          violations: unknown[];
        };
        expect(res.violations.length, `Expected violation for adversarial case '${name}'`).toBeGreaterThan(0);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
