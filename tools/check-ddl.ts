import fs from 'node:fs';
import path from 'node:path';
import { expandMigrationSql, splitSqlStatements } from '../migrations/build';
import * as Enums from '../src/contracts/enums';

const ENUM_REGISTRY: Record<string, readonly string[]> = {
  CoolingClass: Enums.COOLING_CLASSES,
  SlotState: Enums.SLOT_STATES,
  BayState: Enums.BAY_STATES,
  DomainKind: Enums.DOMAIN_KINDS,
  SerialState: Enums.SERIAL_STATES,
  LotStatus: Enums.LOT_STATUSES,
  FaultAxis: Enums.FAULT_AXES,
  FaultPolicy: Enums.FAULT_POLICIES,
  ObservedSrc: Enums.OBSERVED_SRCS,
  IngestChannel: Enums.INGEST_CHANNELS,
  MoveKind: Enums.MOVE_KINDS,
  LegEventType: Enums.LEG_EVENT_TYPES,
  CustodyChannel: Enums.CUSTODY_CHANNELS,
  MoveIntentStatus: Enums.MOVE_INTENT_STATUSES,
  CommitState: Enums.COMMIT_STATES,
  SealKind: Enums.SEAL_KINDS,
  SpareCapMode: Enums.SPARE_CAP_MODES,
  WaveStatus: Enums.WAVE_STATUSES,
  AssignKind: Enums.ASSIGN_KINDS,
  ScanState: Enums.SCAN_STATES,
  VerifyEvidence: Enums.VERIFY_EVIDENCES,
  RetryReason: Enums.RETRY_REASONS,
  AssignmentReason: Enums.ASSIGNMENT_REASONS,
  RmaState: Enums.RMA_STATES,
  BurnInVerdict: Enums.BURN_IN_VERDICTS,
  DeltaOrigin: Enums.DELTA_ORIGINS,
  NetboxTargetKind: Enums.NETBOX_TARGET_KINDS,
  AckState: Enums.ACK_STATES,
  DriftVerdict: Enums.DRIFT_VERDICTS,
  JobType: Enums.JOB_TYPES,
  JobStatus: Enums.JOB_STATUSES,
  IntegrityFindingKind: Enums.INTEGRITY_FINDING_KINDS,
  HintType: Enums.HINT_TYPES,
  AgentCallSource: Enums.AGENT_CALL_SOURCES,
  AgentCallVerdict: Enums.AGENT_CALL_VERDICTS,
  DispatchApprovalStatus: Enums.DISPATCH_APPROVAL_STATUSES,
};

export interface DdlAuditResult {
  ok: boolean;
  errors: string[];
  tableCount: number;
  enumTagsChecked: number;
}

export function auditDdlSql(rawSql: string): DdlAuditResult {
  const errors: string[] = [];
  const expanded = expandMigrationSql(rawSql);
  const stmts = splitSqlStatements(expanded);

  // 1. TiDB / Forge SQL forbidden constructs (INV-03, T-DB-01..03)
  const forbidden: Array<[RegExp, string]> = [
    [/\bFOREIGN\s+KEY\b/i, 'FOREIGN KEY is unsupported in Forge SQL (TiDB)'],
    [/\bREFERENCES\b/i, 'REFERENCES constraint is unsupported in Forge SQL'],
    [/\bWITH\s+RECURSIVE\b/i, 'WITH RECURSIVE is unsupported in Forge SQL'],
    [/\bAUTO_RANDOM\b/i, 'AUTO_RANDOM 64-bit IDs corrupt JS JSON (> 2^53-1); use ULID CHAR(26)'],
    [/\bAUTO_INCREMENT\b/i, 'AUTO_INCREMENT entity IDs violate INV-03; use ULID CHAR(26)'],
  ];
  for (const [re, msg] of forbidden) {
    if (re.test(expanded)) errors.push(msg);
  }

  // 2. Unexpanded macro leak check
  for (const leak of [/\bH64\b/, /\bAAID\b/, /\bDEMO\b/, /\bTXT\(\d+\)/]) {
    if (leak.test(expanded)) {
      errors.push(`Unexpanded DDL macro matching ${String(leak)} found in expanded SQL`);
    }
  }

  // 3. Exact 41 unique tables
  const tableNames: string[] = [];
  for (const stmt of stmts) {
    const m = stmt.match(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)/i);
    if (!m) {
      errors.push(`Non-CREATE TABLE statement in v001_init.sql: ${stmt.slice(0, 60)}`);
    } else {
      tableNames.push(m[1]!);
    }
  }
  const unique = new Set(tableNames);
  if (tableNames.length !== 41 || unique.size !== 41) {
    errors.push(`Expected 41 unique tables in v001_init.sql, found ${tableNames.length} (${unique.size} unique)`);
  }

  // 4. T-DB-27: spare_cage has tech_cap_swaps and NO swap_min / hands_avail_min
  const spareCageStmt = stmts.find((s) => /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+spare_cage\b/i.test(s));
  if (!spareCageStmt) {
    errors.push('Missing spare_cage table');
  } else {
    if (!/\btech_cap_swaps\b/.test(spareCageStmt)) errors.push('T-DB-27: spare_cage missing tech_cap_swaps');
    if (/\bswap_min\b/.test(spareCageStmt)) errors.push('T-DB-27: spare_cage MUST NOT have swap_min');
    if (/\bhands_avail_min\b/.test(spareCageStmt)) errors.push('T-DB-27: spare_cage MUST NOT have hands_avail_min');
  }

  // 5. Required Stage-3 indexes & columns
  const requiredInExpanded: Array<[string, RegExp]> = [
    ['custody_leg.idx_loc_time', /KEY\s+idx_loc_time\s*\(\s*loc_ref\s*,\s*created_at\s*\)/i],
    ['swap_assignment.idx_slot_state', /KEY\s+idx_slot_state\s*\(\s*slot_path\s*,\s*scan_state\s*\)/i],
    ['topo_slot.claim_wave_id', /\bclaim_wave_id\b/i],
    ['netbox_delta.uk_dedupe', /UNIQUE\s+KEY\s+uk_dedupe\s*\(\s*dedupe_key\s*\)/i],
    ['job.uk_coalesce', /UNIQUE\s+KEY\s+uk_coalesce\s*\(\s*job_type\s*,\s*coalesce_key\s*,\s*queued_marker\s*\)/i],
    ['integrity_finding.open_marker', /\bopen_marker\b/i],
    ['retry_plan table', /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+retry_plan\b/i],
  ];
  for (const [label, re] of requiredInExpanded) {
    if (!re.test(expanded)) errors.push(`Missing required schema element: ${label}`);
  }

  // 6. T-DB-29: DDL enum annotations match `src/contracts/enums.ts` 1:1
  let enumTagsChecked = 0;
  for (const match of rawSql.matchAll(/--\s*ENUM:([A-Za-z0-9_]+):([A-Z0-9_|]+)/g)) {
    const name = match[1]!;
    const ddlMembers = match[2]!.split('|');
    const contractMembers = ENUM_REGISTRY[name];
    if (!contractMembers) {
      errors.push(`T-DB-29: Unknown enum annotation '${name}' in DDL`);
      continue;
    }
    enumTagsChecked++;
    const same =
      ddlMembers.length === contractMembers.length &&
      ddlMembers.every((v, i) => v === contractMembers[i]);
    if (!same) {
      errors.push(
        `T-DB-29: Enum '${name}' mismatch between DDL [${ddlMembers.join('|')}] and src/contracts/enums.ts [${contractMembers.join('|')}]`,
      );
    }
  }
  if (enumTagsChecked < 20) {
    errors.push(`T-DB-29: Expected >= 20 ENUM annotations in DDL, found ${enumTagsChecked}`);
  }

  return { ok: errors.length === 0, errors, tableCount: unique.size, enumTagsChecked };
}

export function auditV002DdlSql(rawSql: string): DdlAuditResult {
  const errors: string[] = [];
  const expanded = expandMigrationSql(rawSql);
  const stmts = splitSqlStatements(expanded);

  const forbidden: Array<[RegExp, string]> = [
    [/\bFOREIGN\s+KEY\b/i, 'V002: FOREIGN KEY is unsupported in Forge SQL (TiDB)'],
    [/\bREFERENCES\b/i, 'V002: REFERENCES constraint is unsupported in Forge SQL'],
    [/\bWITH\s+RECURSIVE\b/i, 'V002: WITH RECURSIVE is unsupported in Forge SQL'],
    [/\bAUTO_RANDOM\b/i, 'V002: AUTO_RANDOM 64-bit IDs corrupt JS JSON (> 2^53-1)'],
    [/\bAUTO_INCREMENT\b/i, 'V002: AUTO_INCREMENT entity IDs violate INV-03'],
  ];
  for (const [re, msg] of forbidden) {
    if (re.test(expanded)) errors.push(msg);
  }
  for (const leak of [/\bH64\b/, /\bAAID\b/, /\bDEMO\b/, /\bTXT\(\d+\)/]) {
    if (leak.test(expanded)) {
      errors.push(`V002: Unexpanded DDL macro matching ${String(leak)}`);
    }
  }

  let tableCount = 0;
  for (const stmt of stmts) {
    if (/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+[a-z0-9_]+/i.test(stmt)) {
      tableCount++;
    } else if (!/^ALTER\s+TABLE\s+[a-z0-9_]+\s+ADD\s+COLUMN\s+/i.test(stmt)) {
      errors.push(`V002: Unsupported DDL statement: ${stmt.slice(0, 60)}`);
    }
  }

  const requiredV002: Array<[string, RegExp]> = [
    ['cage_ledger_head.lease_epoch', /ALTER\s+TABLE\s+cage_ledger_head\s+ADD\s+COLUMN\s+lease_epoch\b/i],
    ['swap_wave.commit_lease_epoch', /ALTER\s+TABLE\s+swap_wave\s+ADD\s+COLUMN\s+commit_lease_epoch\b/i],
    ['agent_call_ledger table', /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+agent_call_ledger\b/i],
    ['dispatch_approval table', /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+dispatch_approval\b/i],
  ];
  for (const [label, re] of requiredV002) {
    if (!re.test(expanded)) errors.push(`V002: Missing required schema element: ${label}`);
  }

  let enumTagsChecked = 0;
  for (const match of rawSql.matchAll(/--\s*ENUM:([A-Za-z0-9_]+):([A-Z0-9_|]+)/g)) {
    const name = match[1]!;
    const ddlMembers = match[2]!.split('|');
    const contractMembers = ENUM_REGISTRY[name];
    if (!contractMembers) {
      errors.push(`V002 T-DB-29: Unknown enum annotation '${name}' in DDL`);
      continue;
    }
    enumTagsChecked++;
    const same =
      ddlMembers.length === contractMembers.length &&
      ddlMembers.every((v, i) => v === contractMembers[i]);
    if (!same) {
      errors.push(
        `V002 T-DB-29: Enum '${name}' mismatch between DDL [${ddlMembers.join('|')}] and src/contracts/enums.ts [${contractMembers.join('|')}]`,
      );
    }
  }

  return { ok: errors.length === 0, errors, tableCount, enumTagsChecked };
}

export function auditV003DdlSql(rawSql: string): DdlAuditResult {
  const errors: string[] = [];
  const expanded = expandMigrationSql(rawSql);
  const stmts = splitSqlStatements(expanded);

  const forbidden: Array<[RegExp, string]> = [
    [/\bFOREIGN\s+KEY\b/i, 'V003: FOREIGN KEY is unsupported in Forge SQL (TiDB)'],
    [/\bREFERENCES\b/i, 'V003: REFERENCES constraint is unsupported in Forge SQL'],
    [/\bWITH\s+RECURSIVE\b/i, 'V003: WITH RECURSIVE is unsupported in Forge SQL'],
    [/\bAUTO_RANDOM\b/i, 'V003: AUTO_RANDOM 64-bit IDs corrupt JS JSON (> 2^53-1)'],
    [/\bAUTO_INCREMENT\b/i, 'V003: AUTO_INCREMENT entity IDs violate INV-03'],
  ];
  for (const [re, msg] of forbidden) {
    if (re.test(expanded)) errors.push(msg);
  }
  for (const leak of [/\bH64\b/, /\bAAID\b/, /\bDEMO\b/, /\bTXT\(\d+\)/]) {
    if (leak.test(expanded)) {
      errors.push(`V003: Unexpanded DDL macro matching ${String(leak)}`);
    }
  }

  let tableCount = 0;
  for (const stmt of stmts) {
    if (/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+[a-z0-9_]+/i.test(stmt)) {
      tableCount++;
    } else if (!/^ALTER\s+TABLE\s+[a-z0-9_]+\s+ADD\s+COLUMN\s+/i.test(stmt)) {
      errors.push(`V003: Unsupported DDL statement: ${stmt.slice(0, 60)}`);
    }
  }

  const requiredV003: Array<[string, RegExp]> = [
    ['rma_case.pending_target_state', /ALTER\s+TABLE\s+rma_case\s+ADD\s+COLUMN\s+pending_target_state\b/i],
    ['thermal_rollup table', /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+thermal_rollup\b/i],
    ['snapshot_chunk_log table', /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+snapshot_chunk_log\b/i],
  ];
  for (const [label, re] of requiredV003) {
    if (!re.test(expanded)) errors.push(`V003: Missing required schema element: ${label}`);
  }

  return { ok: errors.length === 0, errors, tableCount, enumTagsChecked: 0 };
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith('check-ddl')) {
  const ddlPath = path.join(process.cwd(), 'migrations', 'v001_init.sql');
  const res = auditDdlSql(fs.readFileSync(ddlPath, 'utf8'));
  const v002Path = path.join(process.cwd(), 'migrations', 'v002_elevation.sql');
  const resV002 = fs.existsSync(v002Path)
    ? auditV002DdlSql(fs.readFileSync(v002Path, 'utf8'))
    : { ok: true, errors: [], tableCount: 0, enumTagsChecked: 0 };
  const v003Path = path.join(process.cwd(), 'migrations', 'v003_batch_e3.sql');
  const resV003 = fs.existsSync(v003Path)
    ? auditV003DdlSql(fs.readFileSync(v003Path, 'utf8'))
    : { ok: true, errors: [], tableCount: 0, enumTagsChecked: 0 };

  if (!res.ok || !resV002.ok || !resV003.ok) {
    for (const e of [...res.errors, ...resV002.errors, ...resV003.errors]) console.error(`[check-ddl] FAIL: ${e}`);
    process.exit(1);
  }
  console.log(
    `[check-ddl] PASS: ${res.tableCount} V001 + ${resV002.tableCount} V002 + ${resV003.tableCount} V003 TiDB-legal tables, ${res.enumTagsChecked + resV002.enumTagsChecked + resV003.enumTagsChecked} enum annotations match src/contracts/enums.ts.`,
  );
}
