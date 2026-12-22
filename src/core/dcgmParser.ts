/**
 * Engine 1 — `dcgmi diag -j` and DCGM field dump parser (`03_CORE_ENGINES.md` §4.1.2 & §4.1.3).
 */
import type { ParsedSignal } from '../contracts/signals';
import { normalizePciBusId, normalizeSerial, sanitizeExcerpt } from './smiParser';
import { classifySignalCode } from './xidTaxonomy';

export interface DcgmDiagTestResult {
  category: string;
  testName: string;
  gpuId: number;
  status: 'Pass' | 'Fail' | 'Skip' | 'Warn';
  info?: string;
  pciBusId?: string;
  gpuUuid?: string;
  serial?: string;
}

export interface DcgmSignalResolutionHints {
  explicitSlotPath?: string;
  nodePath?: string;
  gpuIndex?: number;
}

export interface DcgmDiagReport {
  level: number;
  tests: DcgmDiagTestResult[];
  signals: ParsedSignal[];
  signalHints: DcgmSignalResolutionHints[];
  warnings: string[];
}

export interface DcgmFieldSample {
  entityKey: string;
  timestampMs: number;
  thermalViolation?: number;
  powerViolation?: number;
  /** Default 'ns' (standard DCGM violation counter unit); 'us' and 'ms' also supported. */
  counterUnit?: 'ns' | 'us' | 'ms';
}

export interface DcgmFieldDumpResult {
  signals: ParsedSignal[];
  signalHints: DcgmSignalResolutionHints[];
  samples: DcgmFieldSample[];
  /** Updated fixed-window anchors per entityKey (persist across <60 s polling ticks, ARM-8 H-02). */
  anchors: ReadonlyMap<string, DcgmFieldSample>;
  warnings: string[];
}

const MIN_VIOLATION_WINDOW_MS = 60_000;
const MIN_VIOLATION_RATIO = 0.05;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isDcgmDiagObject(obj: unknown): boolean {
  if (!isRecord(obj)) return false;
  if (isRecord(obj['DCGM GPU Diagnostic'])) return true;
  if (Array.isArray(obj['test_categories'])) return true;
  return false;
}

export function isDcgmFieldDumpObject(obj: unknown): boolean {
  if (!isRecord(obj)) return false;
  return Array.isArray(obj['entities']);
}

function normalizeDiagStatus(raw: unknown): 'Pass' | 'Fail' | 'Skip' | 'Warn' {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'pass' || s === 'passed') return 'Pass';
  if (s === 'fail' || s === 'failed') return 'Fail';
  if (s === 'skip' || s === 'skipped') return 'Skip';
  return 'Warn';
}

function inferDiagLevel(root: Record<string, unknown>, categories: readonly Record<string, unknown>[]): number {
  const explicit = root['level'] ?? root['diag_level'] ?? root['run_level'];
  if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit >= 1 && explicit <= 4) {
    return explicit;
  }
  const catNames = new Set(
    categories.map((c) => (typeof c['category'] === 'string' ? c['category'].toLowerCase() : '')),
  );
  // Official DCGM diag levels: 1=Deployment, 2=Hardware/Integration, 3=Stress/Performance/Memory, 4=Extended
  if (catNames.has('stress') || catNames.has('memory') || catNames.has('performance')) {
    return 3;
  }
  if (catNames.has('hardware') || catNames.has('integration')) {
    return 2;
  }
  return 1;
}

export function parseDcgmDiagJson(obj: unknown, ingestTimeMs: number): DcgmDiagReport {
  const warnings: string[] = [];
  const tests: DcgmDiagTestResult[] = [];
  const signals: ParsedSignal[] = [];
  const signalHints: DcgmSignalResolutionHints[] = [];

  if (!isRecord(obj)) {
    return { level: 0, tests, signals, signalHints, warnings: ['Not a valid DCGM diag JSON object'] };
  }

  const root = isRecord(obj['DCGM GPU Diagnostic'])
    ? (obj['DCGM GPU Diagnostic'] as Record<string, unknown>)
    : obj;

  const rawCategories = Array.isArray(root['test_categories']) ? root['test_categories'] : [];
  const categories = rawCategories.filter(isRecord);
  const level = inferDiagLevel(root, categories);

  let observedAtMs = Math.trunc(ingestTimeMs);
  let observedSrc: 'ABSOLUTE' | 'INGEST_TIME' = 'INGEST_TIME';
  const rawTs = root['timestamp'] ?? obj['timestamp'];
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    observedAtMs = Math.trunc(rawTs < 1e12 ? rawTs * 1000 : rawTs);
    observedSrc = 'ABSOLUTE';
  } else if (typeof rawTs === 'string') {
    const p = Date.parse(rawTs);
    if (Number.isFinite(p)) {
      observedAtMs = Math.trunc(p);
      observedSrc = 'ABSOLUTE';
    }
  }

  const rootHost = typeof root['host'] === 'string' ? root['host'] : typeof obj['host'] === 'string' ? obj['host'] : undefined;
  const rootNodePath = typeof root['nodePath'] === 'string' ? root['nodePath'] : typeof obj['nodePath'] === 'string' ? obj['nodePath'] : undefined;

  let lineIdx = 0;
  for (const cat of categories) {
    const categoryName = typeof cat['category'] === 'string' ? cat['category'] : 'Unknown';
    const rawTests = Array.isArray(cat['tests']) ? cat['tests'] : [];
    for (const t of rawTests) {
      if (!isRecord(t)) continue;
      const testName = typeof t['name'] === 'string' ? t['name'] : 'Unknown';
      const results = Array.isArray(t['results']) ? t['results'] : [];
      for (const r of results) {
        if (!isRecord(r)) continue;
        lineIdx++;
        const status = normalizeDiagStatus(r['status']);
        const gpuIdRaw = r['gpu_id'] ?? r['gpuId'] ?? 0;
        const gpuId = typeof gpuIdRaw === 'number' ? gpuIdRaw : Number.parseInt(String(gpuIdRaw), 10) || 0;
        const info = typeof r['info'] === 'string' ? r['info'] : undefined;
        const pciBusId =
          typeof r['pci_bus_id'] === 'string'
            ? normalizePciBusId(r['pci_bus_id'])
            : typeof r['pciBusId'] === 'string'
              ? normalizePciBusId(r['pciBusId'])
              : undefined;
        const gpuUuid =
          typeof r['gpu_uuid'] === 'string'
            ? r['gpu_uuid']
            : typeof r['uuid'] === 'string'
              ? r['uuid']
              : undefined;
        const serial = typeof r['serial'] === 'string' ? normalizeSerial(r['serial']) : undefined;

        tests.push({
          category: categoryName,
          testName,
          gpuId,
          status,
          ...(info ? { info } : {}),
          ...(pciBusId ? { pciBusId } : {}),
          ...(gpuUuid ? { gpuUuid } : {}),
          ...(serial ? { serial } : {}),
        });

        if (status === 'Fail') {
          const infoLow = (info ?? '').toLowerCase();
          const catLow = categoryName.toLowerCase();
          const testLow = testName.toLowerCase();
          // ARM-8 (H-03): Never fabricate XID:95 (SWAP) for non-hardware/software/deployment diag failures.
          const isSoftwareEnvFailure =
            catLow.includes('deployment') ||
            catLow.includes('software') ||
            testLow.includes('software') ||
            testLow.includes('blacklist') ||
            testLow.includes('driver') ||
            testLow.includes('cuda') ||
            testLow.includes('permission') ||
            testLow.includes('infolom') ||
            /\b(driver|cuda|library|libraries|version mismatch|permission|blacklist|persistence mode|environment|process running)\b/.test(
              infoLow,
            );

          let signalCode = 'DIAG:SOFTWARE_ENV';
          if (infoLow.includes('remap')) {
            signalCode = 'SMI:REMAP_FAILURE';
          } else if (infoLow.includes('thermal') || infoLow.includes('overheat')) {
            signalCode = 'DCGM:THERMAL_VIOLATION';
          } else if (infoLow.includes('power')) {
            signalCode = 'DCGM:POWER_VIOLATION';
          } else if (
            !isSoftwareEnvFailure &&
            (testLow.includes('memory') || infoLow.includes('ecc') || infoLow.includes('dbe') || infoLow.includes('sbe'))
          ) {
            signalCode = 'XID:48';
          } else if (!isSoftwareEnvFailure && (infoLow.includes('fallen off the bus') || infoLow.includes('xid 79'))) {
            signalCode = 'XID:79';
          } else if (
            !isSoftwareEnvFailure &&
            (infoLow.includes('uncontained') ||
              infoLow.includes('xid 95') ||
              catLow.includes('hardware') ||
              catLow.includes('stress') ||
              testLow.includes('diagnostic') ||
              testLow.includes('pcie') ||
              testLow.includes('nvlink'))
          ) {
            signalCode = 'XID:95';
          }
          const entry = classifySignalCode(signalCode);
          const recHost = typeof r['host'] === 'string' ? r['host'] : rootHost;
          const recNodePath = typeof r['nodePath'] === 'string' ? r['nodePath'] : rootNodePath;
          const recSlotPath = typeof r['slotPath'] === 'string' ? r['slotPath'] : undefined;
          signals.push({
            lineNo: lineIdx,
            sourceFormat: 'DCGM_DIAG',
            rawExcerpt: sanitizeExcerpt(`dcgmi diag [${categoryName}/${testName}] gpu=${gpuId} Fail${info ? ': ' + info : ''}`),
            ...(recHost ? { host: recHost } : {}),
            ...(pciBusId ? { pciBusId } : {}),
            ...(gpuUuid ? { gpuUuid } : {}),
            ...(serial ? { serial } : {}),
            signalCode: entry.signalCode,
            ...(entry.xidCode !== undefined ? { xidCode: entry.xidCode } : {}),
            axis: entry.axis,
            policy: entry.policy,
            observedAtMs,
            observedSrc,
            resolution: { status: 'NEEDS_NODE_CONTEXT' },
          });
          signalHints.push({
            ...(recSlotPath ? { explicitSlotPath: recSlotPath } : {}),
            ...(recNodePath ? { nodePath: recNodePath } : {}),
            ...(Number.isInteger(gpuId) && gpuId >= 0 ? { gpuIndex: gpuId } : {}),
          });
        }
      }
    }
  }

  return { level, tests, signals, signalHints, warnings };
}

function unitScalePerMs(unit: 'ns' | 'us' | 'ms'): number {
  if (unit === 'ms') return 1;
  if (unit === 'us') return 1_000;
  return 1_000_000;
}

/**
 * Parses DCGM field dump `{ entities: [{ gpuId, uuid, fields: { DCGM_FI_DEV_THERMAL_VIOLATION, DCGM_FI_DEV_POWER_VIOLATION } }] }`.
 * Emits `DCGM:THERMAL_VIOLATION` / `DCGM:POWER_VIOLATION` iff Δviolation / Δtime >= 0.05 and Δtime >= 60 s (`03` §4.1.3).
 */
export function parseDcgmFieldDumpJson(
  obj: unknown,
  ingestTimeMs: number,
  previousSamples?: ReadonlyMap<string, DcgmFieldSample>,
): DcgmFieldDumpResult {
  const signals: ParsedSignal[] = [];
  const signalHints: DcgmSignalResolutionHints[] = [];
  const samples: DcgmFieldSample[] = [];
  const warnings: string[] = [];

  if (!isRecord(obj) || !Array.isArray(obj['entities'])) {
    return { signals, signalHints, samples, anchors: new Map(), warnings: ['Not a valid DCGM field dump'] };
  }

  const defaultUnit: 'ns' | 'us' | 'ms' =
    obj['counterUnit'] === 'ms' || obj['counterUnit'] === 'us' || obj['counterUnit'] === 'ns'
      ? obj['counterUnit']
      : 'ns';

  // Fixed-anchor window state per entityKey (`ARM-8 H-02`):
  // Keep anchor pinned until `observedAtMs - anchor.timestampMs >= MIN_VIOLATION_WINDOW_MS (60 s)`
  // so 10 s / 15 s / 30 s DCGM polling accumulates across the window instead of resetting every tick.
  const anchorByEntity = new Map<string, DcgmFieldSample>();
  if (previousSamples) {
    for (const [k, v] of previousSamples) {
      anchorByEntity.set(k, v);
    }
  }

  const rawEntities = obj['entities'] as unknown[];
  for (let i = 0; i < rawEntities.length; i++) {
    const ent = rawEntities[i];
    if (!isRecord(ent)) continue;
    const fields = isRecord(ent['fields']) ? (ent['fields'] as Record<string, unknown>) : {};
    const gpuUuid = typeof ent['uuid'] === 'string' ? ent['uuid'] : undefined;
    const serial = typeof ent['serial'] === 'string' ? normalizeSerial(ent['serial']) : undefined;
    const pciBusRaw = typeof ent['pciBusId'] === 'string' ? ent['pciBusId'] : typeof ent['pci_bus_id'] === 'string' ? ent['pci_bus_id'] : undefined;
    const pciBusId = pciBusRaw ? normalizePciBusId(pciBusRaw) : undefined;
    const host =
      typeof ent['host'] === 'string'
        ? ent['host']
        : typeof obj['host'] === 'string'
          ? obj['host']
          : undefined;
    const nodePath = typeof ent['nodePath'] === 'string' ? ent['nodePath'] : undefined;
    const slotPath = typeof ent['slotPath'] === 'string' ? ent['slotPath'] : undefined;
    const gpuIdRaw = ent['gpuId'] ?? ent['gpu_id'];
    const gpuIndexNum =
      typeof gpuIdRaw === 'number' && Number.isInteger(gpuIdRaw) && gpuIdRaw >= 0
        ? gpuIdRaw
        : typeof gpuIdRaw === 'string' && /^\d+$/.test(gpuIdRaw)
          ? Number.parseInt(gpuIdRaw, 10)
          : undefined;
    const gpuId = gpuIdRaw !== undefined ? String(gpuIdRaw) : String(i);
    const entityKey = gpuUuid ?? serial ?? `${host ?? nodePath ?? ''}|${pciBusId ?? gpuId}`;

    let observedAtMs = Math.trunc(ingestTimeMs);
    let observedSrc: 'ABSOLUTE' | 'INGEST_TIME' = 'INGEST_TIME';
    const tsRaw =
      ent['observedAtMs'] ??
      ent['timestampMs'] ??
      ent['timestamp_ms'] ??
      ent['observedAt'] ??
      obj['timestampMs'] ??
      obj['timestamp_ms'];
    if (typeof tsRaw === 'number' && Number.isFinite(tsRaw)) {
      observedAtMs = Math.trunc(tsRaw < 1e12 ? tsRaw * 1000 : tsRaw);
      observedSrc = 'ABSOLUTE';
    } else if (typeof tsRaw === 'string') {
      const p = Date.parse(tsRaw);
      if (Number.isFinite(p)) {
        observedAtMs = Math.trunc(p);
        observedSrc = 'ABSOLUTE';
      }
    }

    const thermalRaw = fields['DCGM_FI_DEV_THERMAL_VIOLATION'] ?? fields['240'];
    const powerRaw = fields['DCGM_FI_DEV_POWER_VIOLATION'] ?? fields['241'];
    const thermalViolation = typeof thermalRaw === 'number' && Number.isFinite(thermalRaw) ? thermalRaw : undefined;
    const powerViolation = typeof powerRaw === 'number' && Number.isFinite(powerRaw) ? powerRaw : undefined;
    const unit: 'ns' | 'us' | 'ms' =
      ent['counterUnit'] === 'ms' || ent['counterUnit'] === 'us' || ent['counterUnit'] === 'ns'
        ? ent['counterUnit']
        : defaultUnit;

    const anchor = anchorByEntity.get(entityKey);
    const curSample: DcgmFieldSample = {
      entityKey,
      timestampMs: observedAtMs,
      ...(thermalViolation !== undefined ? { thermalViolation } : {}),
      ...(powerViolation !== undefined ? { powerViolation } : {}),
      counterUnit: unit,
    };
    samples.push(curSample);

    if (!anchor) {
      anchorByEntity.set(entityKey, curSample);
      continue;
    }

    const elapsedMs = observedAtMs - anchor.timestampMs;
    const thermalReset =
      thermalViolation !== undefined &&
      anchor.thermalViolation !== undefined &&
      thermalViolation < anchor.thermalViolation;
    const powerReset =
      powerViolation !== undefined &&
      anchor.powerViolation !== undefined &&
      powerViolation < anchor.powerViolation;

    // Out-of-order sample or counter reset (GPU reset/reboot) re-anchors cleanly
    if (elapsedMs < 0 || thermalReset || powerReset) {
      anchorByEntity.set(entityKey, curSample);
      continue;
    }

    // Hold anchor fixed until >= 60 s have elapsed (`ARM-8 H-02`)
    if (elapsedMs >= MIN_VIOLATION_WINDOW_MS) {
      const denom = elapsedMs * unitScalePerMs(unit);
      const resHints: DcgmSignalResolutionHints = {
        ...(slotPath ? { explicitSlotPath: slotPath } : {}),
        ...(nodePath ? { nodePath } : {}),
        ...(gpuIndexNum !== undefined ? { gpuIndex: gpuIndexNum } : {}),
      };
      if (thermalViolation !== undefined && anchor.thermalViolation !== undefined) {
        const delta = thermalViolation - anchor.thermalViolation;
        if (delta >= 0 && delta / denom >= MIN_VIOLATION_RATIO) {
          const entry = classifySignalCode('DCGM:THERMAL_VIOLATION');
          signals.push({
            lineNo: i + 1,
            sourceFormat: 'DCGM_FIELDS',
            rawExcerpt: sanitizeExcerpt(
              `DCGM_FI_DEV_THERMAL_VIOLATION ratio=${((delta / denom) * 100).toFixed(2)}% over ${Math.round(elapsedMs / 1000)}s`,
            ),
            ...(host ? { host } : {}),
            ...(pciBusId ? { pciBusId } : {}),
            ...(gpuUuid ? { gpuUuid } : {}),
            ...(serial ? { serial } : {}),
            signalCode: entry.signalCode,
            axis: entry.axis,
            policy: entry.policy,
            observedAtMs,
            observedSrc,
            resolution: { status: 'NEEDS_NODE_CONTEXT' },
          });
          signalHints.push(resHints);
        }
      }
      if (powerViolation !== undefined && anchor.powerViolation !== undefined) {
        const delta = powerViolation - anchor.powerViolation;
        if (delta >= 0 && delta / denom >= MIN_VIOLATION_RATIO) {
          const entry = classifySignalCode('DCGM:POWER_VIOLATION');
          signals.push({
            lineNo: i + 1,
            sourceFormat: 'DCGM_FIELDS',
            rawExcerpt: sanitizeExcerpt(
              `DCGM_FI_DEV_POWER_VIOLATION ratio=${((delta / denom) * 100).toFixed(2)}% over ${Math.round(elapsedMs / 1000)}s`,
            ),
            ...(host ? { host } : {}),
            ...(pciBusId ? { pciBusId } : {}),
            ...(gpuUuid ? { gpuUuid } : {}),
            ...(serial ? { serial } : {}),
            signalCode: entry.signalCode,
            axis: entry.axis,
            policy: entry.policy,
            observedAtMs,
            observedSrc,
            resolution: { status: 'NEEDS_NODE_CONTEXT' },
          });
          signalHints.push(resHints);
        }
      }
      // Slide window anchor forward only AFTER evaluating a complete >= 60 s window
      anchorByEntity.set(entityKey, curSample);
    }
  }

  return { signals, signalHints, samples, anchors: anchorByEntity, warnings };
}
