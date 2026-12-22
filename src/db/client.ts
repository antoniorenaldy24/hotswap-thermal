/**
 * Forge SQL Client Wrapper with Payload Guard, Timing, Budget Tracking & Error Mapping
 * (`02_DATA_STATE_CONCURRENCY.md` §3.4, `06_SECURITY_RESILIENCE_VERIFICATION.md` §7.4, INV-03, INV-04).
 *
 * - Rejects bound-parameter payloads exceeding 900 KiB before sending (`E_INPUT_TOO_LARGE`).
 * - Tracks `statementCount` and cumulative `sqlMs` per invocation for budget classes R / M1 / M2.
 * - Maps `@forge/sql` timeout / rate-limit / SQL budget errors to canonical `HotswapError`.
 * - Enforces `LIMIT` requirement on repository list queries (`queryPaged`).
 */
import { errorCodes, ForgeSQLAPIError, sql as forgeSql, type UpdateQueryResponse } from '@forge/sql';
import { HotswapError } from '../contracts/errors';
import { utf8ToBytes } from '../core/sha256';

export const MAX_SQL_PAYLOAD_BYTES = 900 * 1024; // 900 KiB (`06` §7.4)
export const MAX_MULTIROW_INSERT_BYTES = 512 * 1024; // 512 KiB (`02` §3.4 A4)
export const DEFAULT_INTERACTIVE_DEADLINE_MS = 20_000; // 20 s internal deadline (`06` §7.4)

export type SqlPrimitive = string | number | boolean | null;

export interface SqlDriver {
  query<T extends object>(statement: string, params: readonly SqlPrimitive[]): Promise<T[]>;
  execute(statement: string, params: readonly SqlPrimitive[]): Promise<UpdateQueryResponse>;
  executeDDL(statement: string): Promise<void>;
}

/**
 * Production `@forge/sql` driver (uses `sql.prepare(statement).bindParams(...params).execute()`).
 * Passes identifier `statement` directly to satisfy `hotswap/no-raw-sql-interp` while ensuring
 * callers bind ALL values via `?` placeholders only.
 */
export function createForgeSqlDriver(): SqlDriver {
  return {
    async query<T extends object>(
      statement: string,
      params: readonly SqlPrimitive[],
    ): Promise<T[]> {
      const stmt = forgeSql.prepare<T>(statement);
      if (params.length > 0) {
        stmt.bindParams(...params);
      }
      const res = await stmt.execute();
      return Array.isArray(res.rows) ? (res.rows as T[]) : [];
    },
    async execute(
      statement: string,
      params: readonly SqlPrimitive[],
    ): Promise<UpdateQueryResponse> {
      const stmt = forgeSql.prepare<UpdateQueryResponse>(statement);
      if (params.length > 0) {
        stmt.bindParams(...params);
      }
      const res = await stmt.execute();
      return res.rows;
    },
    async executeDDL(statement: string): Promise<void> {
      await forgeSql.executeDDL(statement);
    },
  };
}

export interface DbClock {
  nowMs(): number;
}

export interface DbClientMetrics {
  statementCount: number;
  sqlMsTotal: number;
  selectCount: number;
  dmlCount: number;
}

export interface DbClientOptions {
  driver?: SqlDriver;
  clock?: DbClock;
  /** Internal invocation deadline in ms (default 20,000 ms for interactive, 600,000 ms for async jobs). */
  deadlineMs?: number;
  /** Optional hook invoked after each statement completes (used by governor & crash-injection tests). */
  onAfterStatement?: (info: { kind: 'SELECT' | 'DML' | 'DDL'; sql: string; ms: number }) => void;
}

export function estimatePayloadBytes(statement: string, params: readonly SqlPrimitive[]): number {
  let total = utf8ToBytes(statement).byteLength;
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p === null) {
      total += 4;
    } else if (typeof p === 'string') {
      total += utf8ToBytes(p).byteLength + 4;
    } else {
      total += String(p).length + 4;
    }
  }
  return total;
}

function hasDupMarkerInUnknown(value: unknown, depth = 0): boolean {
  if (depth > 4 || value === null || value === undefined) return false;
  if (typeof value === 'number') return value === 1062;
  if (typeof value === 'string') {
    const low = value.toLowerCase();
    return (
      low.includes('duplicate entry') ||
      low.includes('er_dup_entry') ||
      low.includes('unique constraint failed') ||
      low.includes('primary key constraint') ||
      low.includes('duplicate primary key') ||
      low === '1062' ||
      /\berrno[:=\s]+1062\b/.test(low) ||
      /\berror\s+1062\b/.test(low)
    );
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (
      rec.errno === 1062 ||
      rec.code === 1062 ||
      rec.code === 'ER_DUP_ENTRY' ||
      rec.code === '1062' ||
      rec.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
      rec.code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
    ) {
      return true;
    }
    for (const k of Object.keys(rec)) {
      if (hasDupMarkerInUnknown(rec[k], depth + 1)) return true;
    }
  }
  return false;
}

export function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof HotswapError) {
    if (err.details?.duplicateKey === true || err.details?.errno === 1062) return true;
  }
  if (err instanceof ForgeSQLAPIError) {
    if (hasDupMarkerInUnknown(err.message) || hasDupMarkerInUnknown(err.context)) {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (hasDupMarkerInUnknown(msg)) return true;
  if ('code' in err && hasDupMarkerInUnknown((err as { code?: unknown }).code)) return true;
  if ('errno' in err && (err as { errno?: unknown }).errno === 1062) return true;
  if ('context' in err && hasDupMarkerInUnknown((err as { context?: unknown }).context)) return true;
  return false;
}

/**
 * Detects TiDB / MySQL retryable concurrency conflicts (`ARM-11` / `AB-13`):
 * - `9007`: TiDB Write conflict (optimistic/pessimistic txn conflict)
 * - `1213`: Deadlock found when trying to get lock
 * - `1205`: Lock wait timeout exceeded
 * - `8002` / `8028`: TiDB retryable transaction / schema change conflict
 */
export function isRetryableTidbConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const checkRec = (v: unknown, depth = 0): boolean => {
    if (depth > 4 || v === null || v === undefined) return false;
    if (typeof v === 'number') return v === 9007 || v === 1213 || v === 1205 || v === 8002 || v === 8028;
    if (typeof v === 'string') {
      const low = v.toLowerCase();
      return (
        low.includes('write conflict') ||
        low.includes('deadlock found') ||
        low.includes('lock wait timeout') ||
        low.includes('try again later') ||
        low.includes('er_lock_deadlock') ||
        low.includes('er_lock_wait_timeout') ||
        /\berrno[:=\s]+(?:9007|1213|1205|8002|8028)\b/.test(low) ||
        /\berror\s+(?:9007|1213|1205|8002|8028)\b/.test(low)
      );
    }
    if (typeof v === 'object') {
      const rec = v as Record<string, unknown>;
      if (
        rec.errno === 9007 ||
        rec.errno === 1213 ||
        rec.errno === 1205 ||
        rec.errno === 8002 ||
        rec.errno === 8028 ||
        rec.code === 'ER_LOCK_DEADLOCK' ||
        rec.code === 'ER_LOCK_WAIT_TIMEOUT' ||
        rec.code === '9007' ||
        rec.code === '1213' ||
        rec.code === '1205'
      ) {
        return true;
      }
      for (const k of Object.keys(rec)) {
        if (checkRec(rec[k], depth + 1)) return true;
      }
    }
    return false;
  };
  if (err instanceof ForgeSQLAPIError) {
    if (checkRec(err.message) || checkRec(err.context)) return true;
  }
  if (err instanceof Error && checkRec(err.message)) return true;
  return checkRec(err);
}

function extractForgeSqlDetail(err: ForgeSQLAPIError): string {
  const ctx = err.context;
  if (!ctx || typeof ctx !== 'object') return err.message;
  const rec = ctx as Record<string, unknown>;
  const debug = rec.debug && typeof rec.debug === 'object' ? (rec.debug as Record<string, unknown>) : null;
  const parts: string[] = [err.message];
  const code = debug?.code ?? rec.code;
  const errno = debug?.errno ?? rec.errno;
  const sqlMsg = debug?.sqlMessage ?? debug?.message ?? rec.sqlMessage;
  if (typeof code === 'string' && code.length > 0 && !err.message.includes(code)) {
    parts.push(`code=${code}`);
  }
  if (typeof errno === 'number' && Number.isFinite(errno)) {
    parts.push(`errno=${errno}`);
  }
  if (typeof sqlMsg === 'string' && sqlMsg.length > 0 && !err.message.includes(sqlMsg)) {
    parts.push(sqlMsg.slice(0, 240));
  }
  return parts.join(' | ');
}

/**
 * Maps raw `@forge/sql` and TiDB errors to canonical `HotswapError` codes (`06` §7.4).
 */
export function mapSqlError(err: unknown): HotswapError {
  if (err instanceof HotswapError) return err;

  if (isRetryableTidbConflictError(err)) {
    const detail = err instanceof ForgeSQLAPIError ? extractForgeSqlDetail(err) : err instanceof Error ? err.message : String(err);
    return new HotswapError('E_CONFLICT_BUSY', `TiDB concurrent write/lock conflict (retryable): ${detail}`, {
      tidbConflict: true,
    });
  }

  if (isDuplicateKeyError(err)) {
    const detail = err instanceof ForgeSQLAPIError ? extractForgeSqlDetail(err) : err instanceof Error ? err.message : String(err);
    return new HotswapError('E_CONFLICT_BUSY', `Duplicate key conflict (retryable): ${detail}`, {
      duplicateKey: true,
      errno: 1062,
    });
  }

  if (err instanceof ForgeSQLAPIError) {
    const status = err.responseDetails?.status;
    const detail = extractForgeSqlDetail(err);
    const lowDetail = detail.toLowerCase();
    if (err.code === errorCodes.QUERY_TIMED_OUT || status === 504 || status === 408) {
      return new HotswapError('E_TIMEOUT', `Forge SQL query timed out: ${detail}`);
    }
    if (status === 429) {
      return new HotswapError('E_RATE_LIMITED', `Forge SQL rate limited: ${detail}`);
    }
    if (status === 503 || lowDetail.includes('budget') || lowDetail.includes('quota')) {
      return new HotswapError('E_SQL_BUDGET', `Forge SQL budget exhausted: ${detail}`);
    }
    return new HotswapError('E_INTERNAL', `Forge SQL error (${err.code}): ${detail}`);
  }

  const msg = err instanceof Error ? err.message : String(err);
  const low = msg.toLowerCase();
  if (low.includes('timed out') || low.includes('timeout') || low.includes('query_timed_out')) {
    return new HotswapError('E_TIMEOUT', msg);
  }
  if (low.includes('rate limit') || low.includes('429') || low.includes('too many requests')) {
    return new HotswapError('E_RATE_LIMITED', msg);
  }
  if (low.includes('sql budget') || low.includes('resource quota') || low.includes('503')) {
    return new HotswapError('E_SQL_BUDGET', msg);
  }
  return new HotswapError('E_INTERNAL', `SQL failure: ${msg}`);
}

/** Builds static `(?, ?, ...)` placeholder tuple strings with zero user data interpolation. */
export function buildPlaceholderRow(columnCount: number): string {
  if (!Number.isInteger(columnCount) || columnCount <= 0) {
    throw new HotswapError('E_VALIDATION', `columnCount must be positive integer, got ${columnCount}`);
  }
  return `(${new Array<string>(columnCount).fill('?').join(', ')})`;
}

export function buildInPlaceholders(count: number): string {
  return buildPlaceholderRow(count);
}

export function buildMultiRowPlaceholders(rowCount: number, columnCount: number): string {
  if (!Number.isInteger(rowCount) || rowCount <= 0) {
    throw new HotswapError('E_VALIDATION', `rowCount must be positive integer, got ${rowCount}`);
  }
  const one = buildPlaceholderRow(columnCount);
  return new Array<string>(rowCount).fill(one).join(', ');
}

export class DbClient {
  private readonly driver: SqlDriver;
  private readonly clock: DbClock;
  private readonly startedAtMs: number;
  private readonly deadlineMs: number;
  private readonly onAfterStatement?: DbClientOptions['onAfterStatement'];

  private _statementCount = 0;
  private _sqlMsTotal = 0;
  private _selectCount = 0;
  private _dmlCount = 0;

  constructor(options: DbClientOptions = {}) {
    this.driver = options.driver ?? createForgeSqlDriver();
    this.clock = options.clock ?? { nowMs: () => Date.now() };
    this.startedAtMs = this.clock.nowMs();
    this.deadlineMs = options.deadlineMs ?? DEFAULT_INTERACTIVE_DEADLINE_MS;
    this.onAfterStatement = options.onAfterStatement;
  }

  getMetrics(): DbClientMetrics {
    return {
      statementCount: this._statementCount,
      sqlMsTotal: this._sqlMsTotal,
      selectCount: this._selectCount,
      dmlCount: this._dmlCount,
    };
  }

  resetMetrics(): void {
    this._statementCount = 0;
    this._sqlMsTotal = 0;
    this._selectCount = 0;
    this._dmlCount = 0;
  }

  private assertGuards(statement: string, params: readonly SqlPrimitive[]): void {
    const elapsed = this.clock.nowMs() - this.startedAtMs;
    if (elapsed > this.deadlineMs) {
      throw new HotswapError(
        'E_TIMEOUT',
        `Invocation exceeded internal SQL deadline (${elapsed} ms > ${this.deadlineMs} ms)`,
      );
    }
    const bytes = estimatePayloadBytes(statement, params);
    if (bytes > MAX_SQL_PAYLOAD_BYTES) {
      throw new HotswapError(
        'E_INPUT_TOO_LARGE',
        `SQL statement payload ${bytes} bytes exceeds 900 KiB guard (${MAX_SQL_PAYLOAD_BYTES} bytes)`,
      );
    }
  }

  /** Executes a SELECT query (caller MUST include LIMIT on unbounded scans; validated via `queryLimit`). */
  async query<T extends object>(
    statement: string,
    params: readonly SqlPrimitive[] = [],
  ): Promise<T[]> {
    this.assertGuards(statement, params);
    const t0 = this.clock.nowMs();
    try {
      const rows = await this.driver.query<T>(statement, params);
      const ms = Math.max(0, this.clock.nowMs() - t0);
      this._statementCount++;
      this._selectCount++;
      this._sqlMsTotal += ms;
      this.onAfterStatement?.({ kind: 'SELECT', sql: statement, ms });
      return rows;
    } catch (err) {
      throw mapSqlError(err);
    }
  }

  /** Guarded SELECT enforcing explicit positive `LIMIT` (`06` §7.4). */
  async queryLimited<T extends object>(
    statementWithLimitPlaceholder: string,
    paramsBeforeLimit: readonly SqlPrimitive[],
    limit: number,
  ): Promise<T[]> {
    if (!Number.isInteger(limit) || limit <= 0 || limit > 10_000) {
      throw new HotswapError('E_VALIDATION', `SQL SELECT LIMIT must be integer in 1..10000, got ${limit}`);
    }
    const trimmed = statementWithLimitPlaceholder.trim();
    if (!/\bLIMIT\s+\?\s*$/i.test(trimmed)) {
      throw new HotswapError('E_VALIDATION', 'queryLimited requires SQL ending with LIMIT ?');
    }
    // Forge SQL (TiDB proxy) rejects bound `?` placeholders in `LIMIT ?` with SQL_EXECUTION_ERROR.
    // `limit` is strictly validated above as an integer in 1..10000, so emitting an integer literal
    // is injection-proof and compatible with both TiDB and SQLite.
    const safeStatement = trimmed.replace(/\bLIMIT\s+\?\s*$/i, `LIMIT ${limit}`);
    return this.query<T>(safeStatement, paramsBeforeLimit);
  }

  /** Executes an INSERT/UPDATE/DELETE returning exact `affectedRows` (verified in S0-G02). */
  async execute(
    statement: string,
    params: readonly SqlPrimitive[] = [],
  ): Promise<UpdateQueryResponse> {
    this.assertGuards(statement, params);
    const t0 = this.clock.nowMs();
    try {
      const res = await this.driver.execute(statement, params);
      const ms = Math.max(0, this.clock.nowMs() - t0);
      this._statementCount++;
      this._dmlCount++;
      this._sqlMsTotal += ms;
      this.onAfterStatement?.({ kind: 'DML', sql: statement, ms });
      return res;
    } catch (err) {
      throw mapSqlError(err);
    }
  }

  async executeDDL(statement: string): Promise<void> {
    this.assertGuards(statement, []);
    const t0 = this.clock.nowMs();
    try {
      await this.driver.executeDDL(statement);
      const ms = Math.max(0, this.clock.nowMs() - t0);
      this._statementCount++;
      this._sqlMsTotal += ms;
      this.onAfterStatement?.({ kind: 'DDL', sql: statement, ms });
    } catch (err) {
      throw mapSqlError(err);
    }
  }

  /**
   * Database authoritative UTC epoch ms (`02` §3.4 `:nowDb`, verified live in S0-G02).
   */
  async nowDbMs(): Promise<number> {
    const rows = await this.query<{ nowDb: number | string }>(
      'SELECT CAST(UNIX_TIMESTAMP(NOW(3))*1000 AS SIGNED) AS nowDb',
    );
    const raw = rows[0]?.nowDb;
    const val = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isSafeInteger(val) || val <= 0) {
      throw new HotswapError('E_INTERNAL', `Invalid DB NOW(3) timestamp: ${String(raw)}`);
    }
    return val;
  }
}

/**
 * Splits a batch of multi-row value tuples into chunks each staying strictly <= `maxBytes`
 * (default 512 KiB per `02` §3.4 A4 & `S0-G02`).
 */
export function chunkMultiRowInsert<T>(
  baseSqlPrefix: string,
  items: readonly T[],
  toParams: (item: T) => SqlPrimitive[],
  maxBytes = MAX_MULTIROW_INSERT_BYTES,
  maxRowsPerChunk = 500,
): Array<{ items: T[]; params: SqlPrimitive[] }> {
  if (items.length === 0) return [];
  const baseBytes = utf8ToBytes(baseSqlPrefix).byteLength + 64;
  const chunks: Array<{ items: T[]; params: SqlPrimitive[] }> = [];

  let curItems: T[] = [];
  let curParams: SqlPrimitive[] = [];
  let curBytes = baseBytes;

  for (const item of items) {
    const rowParams = toParams(item);
    const rowBytes = estimatePayloadBytes('', rowParams) + rowParams.length * 3 + 4;
    if (baseBytes + rowBytes > maxBytes) {
      throw new HotswapError('E_INPUT_TOO_LARGE', `Single SQL row exceeds chunk budget (${rowBytes} bytes)`);
    }
    if (
      curItems.length > 0 &&
      (curBytes + rowBytes > maxBytes || curItems.length >= maxRowsPerChunk)
    ) {
      chunks.push({ items: curItems, params: curParams });
      curItems = [];
      curParams = [];
      curBytes = baseBytes;
    }
    curItems.push(item);
    curParams.push(...rowParams);
    curBytes += rowBytes;
  }

  if (curItems.length > 0) {
    chunks.push({ items: curItems, params: curParams });
  }
  return chunks;
}
