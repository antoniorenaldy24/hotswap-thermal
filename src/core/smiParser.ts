/**
 * Engine 1 — `nvidia-smi -q` (text & XXE-safe XML) parser + PCI/serial normalizers (`03_CORE_ENGINES.md` §4.1.2).
 * Linear O(total bytes) scanning with zero backtracking regexes; rejects `<!DOCTYPE` and `<!ENTITY`.
 */
import { HotswapError } from '../contracts/errors';
import { PCI_BUS_RE, SERIAL_RE } from '../contracts/ids';
import type { ParsedSignal } from '../contracts/signals';
import { classifySignalCode } from './xidTaxonomy';

const PCI_INPUT_RE = /^(?:pci:)?([0-9a-fA-F]{4,8}):([0-9a-fA-F]{2}):([0-9a-fA-F]{2})(?:\.([0-7]))?$/;

/**
 * Normalizes a PCI bus ID to lowercase 4-hex domain with explicit function (`00000000:1B:00.0` -> `0000:1b:00.0`).
 * Returns `undefined` if input is not a valid PCI bus ID.
 */
export function normalizePciBusId(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase();
  const m = PCI_INPUT_RE.exec(trimmed);
  if (!m) return undefined;
  const domainRaw = m[1]!;
  const domain = domainRaw.length > 4 ? domainRaw.slice(-4) : domainRaw.padStart(4, '0');
  const bus = m[2]!;
  const dev = m[3]!;
  const fn = m[4] ?? '0';
  const normalized = `${domain}:${bus}:${dev}.${fn}`;
  return PCI_BUS_RE.test(normalized) ? normalized : undefined;
}

/**
 * Normalizes GPU serial: trims, uppercases, strips `S/N:` prefix and GS1 `(21)` application identifier.
 */
export function normalizeSerial(raw: string): string | undefined {
  let s = raw.trim().toUpperCase();
  for (let pass = 0; pass < 2; pass++) {
    if (s.startsWith('S/N:')) {
      s = s.slice(4).trim();
    } else if (s.startsWith('(21)')) {
      s = s.slice(4).trim();
    } else {
      break;
    }
  }
  return SERIAL_RE.test(s) ? s : undefined;
}

/** Strips ASCII C0/C1 control characters and truncates to <= 255 characters. */
export function sanitizeExcerpt(raw: string): string {
  let out = '';
  const limit = Math.min(raw.length, 512);
  for (let i = 0; i < limit && out.length < 255; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
      out += raw[i];
    } else if (code === 0x09) {
      out += ' ';
    }
  }
  return out.trim();
}

export interface SmiParsedGpuRecord {
  lineNo: number;
  pciBusId?: string;
  serial?: string;
  gpuUuid?: string;
  hwThermalSlowdown: boolean;
  hwPowerBrake: boolean;
  remapFailureOccurred: boolean;
  remappedCorr?: number;
  remappedUnc?: number;
  remappedPending?: boolean;
}

export interface SmiParseOutput {
  signals: ParsedSignal[];
  gpus: SmiParsedGpuRecord[];
  unparsedLines: number[];
  warnings: string[];
  matchedLineNumbers: Set<number>;
}

const SMI_GPU_HEADER_RE = /^GPU ([0-9A-Fa-f]{4,8}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}(?:\.[0-7])?)$/;

function makeSmiSignal(params: {
  lineNo: number;
  sourceFormat: 'SMI_TEXT' | 'SMI_XML';
  rawExcerpt: string;
  signalCode: string;
  pciBusId?: string;
  gpuUuid?: string;
  serial?: string;
  observedAtMs: number;
  observedSrc: 'ABSOLUTE' | 'INGEST_TIME';
}): ParsedSignal {
  const entry = classifySignalCode(params.signalCode);
  return {
    lineNo: params.lineNo,
    sourceFormat: params.sourceFormat,
    rawExcerpt: sanitizeExcerpt(params.rawExcerpt),
    ...(params.pciBusId ? { pciBusId: params.pciBusId } : {}),
    ...(params.gpuUuid ? { gpuUuid: params.gpuUuid } : {}),
    ...(params.serial ? { serial: params.serial } : {}),
    signalCode: entry.signalCode,
    axis: entry.axis,
    policy: entry.policy,
    observedAtMs: params.observedAtMs,
    observedSrc: params.observedSrc,
    resolution: { status: 'NEEDS_NODE_CONTEXT' },
  };
}

/**
 * Parses `nvidia-smi -q` text output in strict linear O(total bytes) time.
 */
export function parseSmiTextLines(lines: readonly string[], ingestTimeMs: number): SmiParseOutput {
  const signals: ParsedSignal[] = [];
  const gpus: SmiParsedGpuRecord[] = [];
  const warnings: string[] = [];
  const matchedLineNumbers = new Set<number>();

  let current: SmiParsedGpuRecord | null = null;
  let section: 'ROOT' | 'CLOCKS' | 'REMAP' | 'OTHER' = 'ROOT';
  let sectionIndent = -1;
  let observedAtMs = ingestTimeMs;
  let observedSrc: 'ABSOLUTE' | 'INGEST_TIME' = 'INGEST_TIME';

  const flushGpu = (gpu: SmiParsedGpuRecord) => {
    gpus.push(gpu);
    if (gpu.hwThermalSlowdown) {
      signals.push(
        makeSmiSignal({
          lineNo: gpu.lineNo,
          sourceFormat: 'SMI_TEXT',
          rawExcerpt: `GPU ${gpu.pciBusId ?? 'unknown'}: HW Thermal Slowdown: Active`,
          signalCode: 'SMI:HW_THERMAL_SLOWDOWN',
          pciBusId: gpu.pciBusId,
          gpuUuid: gpu.gpuUuid,
          serial: gpu.serial,
          observedAtMs,
          observedSrc,
        }),
      );
    }
    if (gpu.hwPowerBrake) {
      signals.push(
        makeSmiSignal({
          lineNo: gpu.lineNo,
          sourceFormat: 'SMI_TEXT',
          rawExcerpt: `GPU ${gpu.pciBusId ?? 'unknown'}: HW Power Brake Slowdown: Active`,
          signalCode: 'SMI:HW_POWER_BRAKE',
          pciBusId: gpu.pciBusId,
          gpuUuid: gpu.gpuUuid,
          serial: gpu.serial,
          observedAtMs,
          observedSrc,
        }),
      );
    }
    if (gpu.remapFailureOccurred) {
      signals.push(
        makeSmiSignal({
          lineNo: gpu.lineNo,
          sourceFormat: 'SMI_TEXT',
          rawExcerpt: `GPU ${gpu.pciBusId ?? 'unknown'}: Remapping Failure Occurred: Yes`,
          signalCode: 'SMI:REMAP_FAILURE',
          pciBusId: gpu.pciBusId,
          gpuUuid: gpu.gpuUuid,
          serial: gpu.serial,
          observedAtMs,
          observedSrc,
        }),
      );
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;

    if (trimmed.startsWith('Timestamp') && trimmed.includes(':')) {
      const colonIdx = trimmed.indexOf(':');
      const tsStr = trimmed.slice(colonIdx + 1).trim();
      const parsed = Date.parse(tsStr);
      if (Number.isFinite(parsed)) {
        observedAtMs = parsed;
        observedSrc = 'ABSOLUTE';
        matchedLineNumbers.add(lineNo);
        continue;
      }
    }

    const headerMatch = SMI_GPU_HEADER_RE.exec(trimmed);
    if (headerMatch) {
      if (current) flushGpu(current);
      const pci = normalizePciBusId(headerMatch[1]!);
      current = {
        lineNo,
        pciBusId: pci,
        hwThermalSlowdown: false,
        hwPowerBrake: false,
        remapFailureOccurred: false,
      };
      section = 'ROOT';
      sectionIndent = -1;
      matchedLineNumbers.add(lineNo);
      continue;
    }

    if (!current) continue;

    // Count leading spaces without regex backtracking
    let indent = 0;
    while (indent < rawLine.length && rawLine.charCodeAt(indent) === 0x20) {
      indent++;
    }
    if (indent === 0) {
      // Top-level non-GPU line ends current GPU block
      flushGpu(current);
      current = null;
      section = 'ROOT';
      sectionIndent = -1;
      continue;
    }

    matchedLineNumbers.add(lineNo);

    // Split on first " : " or ":" cleanly
    const sepIdx = rawLine.indexOf(' : ', indent);
    if (sepIdx === -1) {
      // Section header
      const headerName = trimmed.toLowerCase();
      if (headerName === 'clocks event reasons' || headerName === 'clocks throttle reasons') {
        section = 'CLOCKS';
        sectionIndent = indent;
      } else if (headerName === 'remapped rows') {
        section = 'REMAP';
        sectionIndent = indent;
      } else if (indent <= sectionIndent || sectionIndent === -1) {
        section = 'OTHER';
        sectionIndent = indent;
      }
      continue;
    }

    if (sectionIndent !== -1 && indent <= sectionIndent) {
      section = 'ROOT';
      sectionIndent = -1;
    }

    const key = rawLine.slice(indent, sepIdx).trim();
    const val = rawLine.slice(sepIdx + 3).trim();
    const keyLow = key.toLowerCase();
    const valLow = val.toLowerCase();

    if (keyLow === 'serial number') {
      const sn = normalizeSerial(val);
      if (sn) current.serial = sn;
    } else if (keyLow === 'gpu uuid') {
      if (val.length > 0 && valLow !== 'n/a') {
        current.gpuUuid = val.slice(0, 64);
      }
    } else if (section === 'CLOCKS') {
      if (keyLow === 'hw thermal slowdown' && valLow === 'active') {
        current.hwThermalSlowdown = true;
      } else if (keyLow === 'hw power brake slowdown' && valLow === 'active') {
        current.hwPowerBrake = true;
      }
    } else if (section === 'REMAP') {
      if (keyLow === 'remapping failure occurred' && valLow === 'yes') {
        current.remapFailureOccurred = true;
      } else if (keyLow === 'correctable error') {
        const n = Number.parseInt(val, 10);
        if (Number.isFinite(n)) current.remappedCorr = n;
      } else if (keyLow === 'uncorrectable error') {
        const n = Number.parseInt(val, 10);
        if (Number.isFinite(n)) current.remappedUnc = n;
      } else if (keyLow === 'pending') {
        current.remappedPending = valLow === 'yes';
      }
    }
  }

  if (current) flushGpu(current);

  if (gpus.length > 0 && observedSrc === 'INGEST_TIME') {
    warnings.push('SMI text snapshot had no parsable Timestamp; used ingest time.');
  }

  return { signals, gpus, unparsedLines: [], warnings, matchedLineNumbers };
}

interface XmlToken {
  kind: 'OPEN' | 'CLOSE' | 'SELF' | 'TEXT';
  name: string;
  attrs: Record<string, string>;
  text: string;
  lineNo: number;
}

function decodeBasicXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseXmlAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = attrStr.length;
  while (i < len) {
    while (i < len && /\s/.test(attrStr[i]!)) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && /[A-Za-z0-9_:-]/.test(attrStr[i]!)) i++;
    const name = attrStr.slice(nameStart, i);
    while (i < len && /\s/.test(attrStr[i]!)) i++;
    if (attrStr[i] !== '=') {
      i++;
      continue;
    }
    i++;
    while (i < len && /\s/.test(attrStr[i]!)) i++;
    const quote = attrStr[i];
    if (quote !== '"' && quote !== "'") break;
    i++;
    const valStart = i;
    while (i < len && attrStr[i] !== quote) i++;
    const val = decodeBasicXmlEntities(attrStr.slice(valStart, i));
    if (i < len) i++;
    if (name) attrs[name] = val;
  }
  return attrs;
}

/**
 * Hand-written linear non-validating XML tokenizer for `nvidia-smi -q -x` (`03_CORE_ENGINES.md` §4.1.2).
 * Strictly rejects `<!DOCTYPE` and `<!ENTITY` (XXE-safe, T-XID-09).
 */
function tokenizeSmiXml(xml: string): XmlToken[] {
  // Reject DOCTYPE / ENTITY anywhere in input (case-insensitive)
  const upper = xml.toUpperCase();
  if (upper.includes('<!DOCTYPE') || upper.includes('<!ENTITY')) {
    throw new HotswapError('E_VALIDATION', 'XML DOCTYPE and ENTITY declarations are forbidden (XXE protection)');
  }

  const tokens: XmlToken[] = [];
  let i = 0;
  let lineNo = 1;
  const n = xml.length;

  const advanceLines = (start: number, end: number) => {
    for (let k = start; k < end; k++) {
      if (xml.charCodeAt(k) === 0x0a) lineNo++;
    }
  };

  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      const text = xml.slice(i);
      if (text.trim().length > 0) {
        tokens.push({ kind: 'TEXT', name: '', attrs: {}, text: decodeBasicXmlEntities(text), lineNo });
      }
      break;
    }

    if (lt > i) {
      const text = xml.slice(i, lt);
      if (text.trim().length > 0) {
        tokens.push({ kind: 'TEXT', name: '', attrs: {}, text: decodeBasicXmlEntities(text), lineNo });
      }
      advanceLines(i, lt);
    }

    // Comment <!-- ... -->
    if (xml.startsWith('<!--', lt)) {
      const endComment = xml.indexOf('-->', lt + 4);
      if (endComment === -1) {
        throw new HotswapError('E_VALIDATION', 'Unterminated XML comment');
      }
      advanceLines(lt, endComment + 3);
      i = endComment + 3;
      continue;
    }

    // Processing instruction <? ... ?>
    if (xml.startsWith('<?', lt)) {
      const endPi = xml.indexOf('?>', lt + 2);
      if (endPi === -1) {
        throw new HotswapError('E_VALIDATION', 'Unterminated XML processing instruction');
      }
      advanceLines(lt, endPi + 2);
      i = endPi + 2;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (xml.startsWith('<![CDATA[', lt)) {
      const endCdata = xml.indexOf(']]>', lt + 9);
      if (endCdata === -1) {
        throw new HotswapError('E_VALIDATION', 'Unterminated XML CDATA');
      }
      tokens.push({ kind: 'TEXT', name: '', attrs: {}, text: xml.slice(lt + 9, endCdata), lineNo });
      advanceLines(lt, endCdata + 3);
      i = endCdata + 3;
      continue;
    }

    const gt = xml.indexOf('>', lt + 1);
    if (gt === -1) {
      throw new HotswapError('E_VALIDATION', 'Unterminated XML tag');
    }

    const tagLine = lineNo;
    const inner = xml.slice(lt + 1, gt).trim();
    advanceLines(lt, gt + 1);
    i = gt + 1;

    if (inner.length === 0) continue;

    if (inner.startsWith('/')) {
      const closeName = inner.slice(1).trim();
      tokens.push({ kind: 'CLOSE', name: closeName, attrs: {}, text: '', lineNo: tagLine });
    } else {
      const isSelf = inner.endsWith('/');
      const body = isSelf ? inner.slice(0, -1).trim() : inner;
      let sp = 0;
      while (sp < body.length && !/\s/.test(body[sp]!)) sp++;
      const name = body.slice(0, sp);
      const attrs = sp < body.length ? parseXmlAttributes(body.slice(sp)) : {};
      tokens.push({ kind: isSelf ? 'SELF' : 'OPEN', name, attrs, text: '', lineNo: tagLine });
    }
  }

  return tokens;
}

export function parseSmiXml(xml: string, ingestTimeMs: number): SmiParseOutput {
  const tokens = tokenizeSmiXml(xml);
  const signals: ParsedSignal[] = [];
  const gpus: SmiParsedGpuRecord[] = [];
  const warnings: string[] = [];

  let observedAtMs = ingestTimeMs;
  let observedSrc: 'ABSOLUTE' | 'INGEST_TIME' = 'INGEST_TIME';

  const stack: string[] = [];
  let currentGpu: SmiParsedGpuRecord | null = null;
  let textBuf = '';

  const flushGpu = (gpu: SmiParsedGpuRecord) => {
    gpus.push(gpu);
    if (gpu.hwThermalSlowdown) {
      signals.push(
        makeSmiSignal({
          lineNo: gpu.lineNo,
          sourceFormat: 'SMI_XML',
          rawExcerpt: `<gpu id="${gpu.pciBusId ?? 'unknown'}"> hw_thermal_slowdown=Active`,
          signalCode: 'SMI:HW_THERMAL_SLOWDOWN',
          pciBusId: gpu.pciBusId,
          gpuUuid: gpu.gpuUuid,
          serial: gpu.serial,
          observedAtMs,
          observedSrc,
        }),
      );
    }
    if (gpu.hwPowerBrake) {
      signals.push(
        makeSmiSignal({
          lineNo: gpu.lineNo,
          sourceFormat: 'SMI_XML',
          rawExcerpt: `<gpu id="${gpu.pciBusId ?? 'unknown'}"> hw_power_brake_slowdown=Active`,
          signalCode: 'SMI:HW_POWER_BRAKE',
          pciBusId: gpu.pciBusId,
          gpuUuid: gpu.gpuUuid,
          serial: gpu.serial,
          observedAtMs,
          observedSrc,
        }),
      );
    }
    if (gpu.remapFailureOccurred) {
      signals.push(
        makeSmiSignal({
          lineNo: gpu.lineNo,
          sourceFormat: 'SMI_XML',
          rawExcerpt: `<gpu id="${gpu.pciBusId ?? 'unknown'}"> remapping_failure_occurred=Yes`,
          signalCode: 'SMI:REMAP_FAILURE',
          pciBusId: gpu.pciBusId,
          gpuUuid: gpu.gpuUuid,
          serial: gpu.serial,
          observedAtMs,
          observedSrc,
        }),
      );
    }
  };

  for (const tok of tokens) {
    if (tok.kind === 'OPEN') {
      stack.push(tok.name);
      textBuf = '';
      if (tok.name === 'gpu') {
        const idAttr = tok.attrs['id'] ?? '';
        currentGpu = {
          lineNo: tok.lineNo,
          pciBusId: normalizePciBusId(idAttr),
          hwThermalSlowdown: false,
          hwPowerBrake: false,
          remapFailureOccurred: false,
        };
      }
    } else if (tok.kind === 'TEXT') {
      textBuf += tok.text;
    } else if (tok.kind === 'CLOSE') {
      const val = textBuf.trim();
      const valLow = val.toLowerCase();
      const tag = tok.name;
      const parent = stack.length >= 2 ? stack[stack.length - 2] : '';

      if (tag === 'timestamp' && parent === 'nvidia_smi_log') {
        const parsed = Date.parse(val);
        if (Number.isFinite(parsed)) {
          observedAtMs = parsed;
          observedSrc = 'ABSOLUTE';
        }
      } else if (currentGpu) {
        if (tag === 'serial' && parent === 'gpu') {
          const sn = normalizeSerial(val);
          if (sn) currentGpu.serial = sn;
        } else if (tag === 'uuid' && parent === 'gpu') {
          if (val.length > 0 && valLow !== 'n/a') currentGpu.gpuUuid = val.slice(0, 64);
        } else if (tag === 'pci_bus_id' && !currentGpu.pciBusId) {
          currentGpu.pciBusId = normalizePciBusId(val);
        } else if (
          (tag === 'clocks_event_reason_hw_thermal_slowdown' ||
            tag === 'clocks_throttle_reason_hw_thermal_slowdown') &&
          valLow === 'active'
        ) {
          currentGpu.hwThermalSlowdown = true;
        } else if (
          (tag === 'clocks_event_reason_hw_power_brake_slowdown' ||
            tag === 'clocks_throttle_reason_hw_power_brake_slowdown') &&
          valLow === 'active'
        ) {
          currentGpu.hwPowerBrake = true;
        } else if (tag === 'remapping_failure_occurred' && (valLow === 'yes' || valLow === 'true')) {
          currentGpu.remapFailureOccurred = true;
        } else if (tag === 'remapped_row_corr') {
          const n = Number.parseInt(val, 10);
          if (Number.isFinite(n)) currentGpu.remappedCorr = n;
        } else if (tag === 'remapped_row_unc') {
          const n = Number.parseInt(val, 10);
          if (Number.isFinite(n)) currentGpu.remappedUnc = n;
        } else if (tag === 'remapped_row_pending') {
          currentGpu.remappedPending = valLow === 'yes' || valLow === 'true';
        } else if (tag === 'gpu') {
          flushGpu(currentGpu);
          currentGpu = null;
        }
      }

      if (stack.length > 0 && stack[stack.length - 1] === tag) {
        stack.pop();
      }
      textBuf = '';
    }
  }

  if (gpus.length > 0 && observedSrc === 'INGEST_TIME') {
    warnings.push('SMI XML snapshot had no parsable <timestamp>; used ingest time.');
  }

  return { signals, gpus, unparsedLines: [], warnings, matchedLineNumbers: new Set() };
}
