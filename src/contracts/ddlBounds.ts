/**
 * DDL-Derived Column Byte-Length & ASCII Validators (`ARM-11` / `C8`).
 * Mirrors exact TiDB `VARCHAR`/`CHAR` byte-length and `CHARACTER SET ascii` limits from
 * `migrations/v001_init.sql` + `migrations/v002_elevation.sql` so inputs fail loudly with
 * `E_VALIDATION` before hitting TiDB truncation/charset errors (`1406` / `1366`).
 */
import { HotswapError } from './errors';

export interface DdlColumnRule {
  readonly maxBytes: number;
  readonly asciiOnly: boolean;
}

export const DDL_COLUMN_BOUNDS = {
  'ID': { maxBytes: 26, asciiOnly: true },
  'KEY': { maxBytes: 64, asciiOnly: true },
  'PATH': { maxBytes: 160, asciiOnly: true },
  'LOC': { maxBytes: 200, asciiOnly: true },
  'H64': { maxBytes: 64, asciiOnly: true },
  'AAID': { maxBytes: 128, asciiOnly: true },
  'DEMO': { maxBytes: 32, asciiOnly: true },
  'issue_key': { maxBytes: 32, asciiOnly: false },
  'project_key': { maxBytes: 16, asciiOnly: false },
  'client_request_id': { maxBytes: 64, asciiOnly: true },
  'lot_id': { maxBytes: 48, asciiOnly: true },
  'gpu_uuid': { maxBytes: 64, asciiOnly: true },
  'hostname': { maxBytes: 253, asciiOnly: true },
  'pci_bus_id': { maxBytes: 16, asciiOnly: true },
  'sig_b64': { maxBytes: 128, asciiOnly: true },
  'public_key_b64': { maxBytes: 64, asciiOnly: true },
  'ledger_ref': { maxBytes: 64, asciiOnly: true },
  'bay_reason': { maxBytes: 255, asciiOnly: false },
  'decision_reason': { maxBytes: 512, asciiOnly: false },
  'override_reason': { maxBytes: 512, asciiOnly: false },
} as const satisfies Record<string, DdlColumnRule>;

export type DdlColumnKey = keyof typeof DDL_COLUMN_BOUNDS;

function utf8ByteLen(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

export function isPrintableAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

export function assertDdlColumnValue(column: DdlColumnKey, value: string, fieldName: string = column): string {
  const rule = DDL_COLUMN_BOUNDS[column];
  if (rule.asciiOnly && !isPrintableAscii(value)) {
    throw new HotswapError(
      'E_VALIDATION',
      `Field '${fieldName}' must contain printable ASCII characters only (TiDB ascii_bin constraint)`,
      { field: fieldName, column },
    );
  }
  const byteLen = utf8ByteLen(value);
  if (byteLen > rule.maxBytes) {
    throw new HotswapError(
      'E_VALIDATION',
      `Field '${fieldName}' exceeds TiDB column byte limit (${byteLen} > ${rule.maxBytes} bytes)`,
      { field: fieldName, column, byteLen, maxBytes: rule.maxBytes },
    );
  }
  return value;
}
