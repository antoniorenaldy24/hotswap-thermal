import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { CustodyLegV1 } from '../../src/contracts/custody';
import { HotswapError } from '../../src/contracts/errors';
import { parseDcgmDiagJson, parseDcgmFieldDumpJson } from '../../src/core/dcgmParser';
import {
  attributeSlotOccupantAtTime,
  computeFaultDedupeHash,
  inferSyslogTimestampUtc,
  parseNvidiaLog,
  type ResolutionContext,
} from '../../src/core/logParser';
import { createXoshiro128StarStar } from '../../src/core/prng';
import { normalizePciBusId, normalizeSerial } from '../../src/core/smiParser';
import {
  classifySignalCode,
  classifyXidCode,
  evaluateXid63Escalation,
  isInertClassification,
  listTaxonomyEntries,
  XID_TAXONOMY_V1,
} from '../../src/core/xidTaxonomy';

const INGEST_MS = Date.UTC(2026, 0, 2, 12, 0, 0); // 2026-01-02T12:00:00Z

describe('Engine 1 — NVIDIA XID/DCGM/SMI Parser & Classifier (T-XID-01..14)', () => {
  it('T-XID-01: pins every canonical XID_TAXONOMY_V1 row including PORTAL:DOA_POWER_ON and DIAG:SOFTWARE_ENV', () => {
    const entries = listTaxonomyEntries();
    expect(entries.length).toBe(18);

    const expected: Array<[string, string, string]> = [
      ['XID:79', 'SLOT_HW', 'OFFLINE'],
      ['DCGM:THERMAL_VIOLATION', 'SLOT_HW', 'WARN'],
      ['DCGM:POWER_VIOLATION', 'SLOT_HW', 'WARN'],
      ['SMI:HW_THERMAL_SLOWDOWN', 'SLOT_HW', 'WARN'],
      ['SMI:HW_POWER_BRAKE', 'SLOT_HW', 'WARN'],
      ['CDU:FLOW_FAULT', 'SLOT_HW', 'WARN'],
      ['CDU:LEAK', 'SLOT_HW', 'WARN'],
      ['XID:48', 'CARD_HW', 'SWAP'],
      ['XID:63', 'CARD_HW', 'RESET_REQUIRED'],
      ['XID:64', 'CARD_HW', 'SWAP'],
      ['XID:94', 'CARD_HW', 'SWAP'],
      ['XID:95', 'CARD_HW', 'SWAP'],
      ['SMI:REMAP_FAILURE', 'CARD_HW', 'SWAP'],
      ['PORTAL:DOA_POWER_ON', 'CARD_HW', 'RECORD_ONLY'],
      ['XID:13', 'APP_IGNORED', 'RECORD_ONLY'],
      ['XID:31', 'APP_IGNORED', 'RECORD_ONLY'],
      ['XID:43', 'APP_IGNORED', 'RECORD_ONLY'],
      ['DIAG:SOFTWARE_ENV', 'APP_IGNORED', 'RECORD_ONLY'],
    ];

    for (const [code, axis, policy] of expected) {
      const entry = XID_TAXONOMY_V1.get(code);
      expect(entry, `Missing taxonomy entry ${code}`).toBeDefined();
      expect(entry!.axis).toBe(axis);
      expect(entry!.policy).toBe(policy);
    }

    // Parse canonical JSON containing PORTAL:DOA_POWER_ON
    const res = parseNvidiaLog(
      JSON.stringify({
        slotPath: 'H1.C2.R12.N03.G04',
        signalCode: 'PORTAL:DOA_POWER_ON',
        serial: 'DEMO-H100-00101',
        observedAt: Math.floor(INGEST_MS / 1000),
      }),
      { ingestTimeMs: INGEST_MS },
    );
    expect(res.signals.length).toBe(1);
    expect(res.signals[0]!.axis).toBe('CARD_HW');
    expect(res.signals[0]!.policy).toBe('RECORD_ONLY');
    expect(res.signals[0]!.resolution.status).toBe('RESOLVED');
  });

  it('T-XID-02: XID 13/31/43 produce zero state mutations across 1,000 random sequences (INV-06)', () => {
    const prng = createXoshiro128StarStar(133143);
    const appCodes = [13, 31, 43] as const;

    for (let seq = 0; seq < 1000; seq++) {
      let slotState = 'HEALTHY';
      let bayState = 'OK';
      let rmaCount = 0;
      const len = 1 + prng.nextInt(5);
      for (let j = 0; j < len; j++) {
        const code = appCodes[prng.nextInt(3)]!;
        const entry = classifyXidCode(code);
        expect(entry.axis).toBe('APP_IGNORED');
        expect(entry.policy).toBe('RECORD_ONLY');
        expect(isInertClassification(entry)).toBe(true);
        if (!isInertClassification(entry)) {
          slotState = 'FAULTED';
          bayState = 'QUARANTINED';
          rmaCount++;
        }
      }
      expect(slotState).toBe('HEALTHY');
      expect(bayState).toBe('OK');
      expect(rmaCount).toBe(0);
    }
  });

  it('T-XID-03: unknown XID codes map to UNMAPPED / RECORD_ONLY and are inert', () => {
    const u1 = classifyXidCode(119);
    expect(u1.axis).toBe('UNMAPPED');
    expect(u1.policy).toBe('RECORD_ONLY');
    expect(u1.description).toBe('Unmapped XID 119');
    expect(isInertClassification(u1)).toBe(true);

    const u2 = classifySignalCode('VENDOR:EXOTIC_FOO');
    expect(u2.axis).toBe('UNMAPPED');
    expect(u2.policy).toBe('RECORD_ONLY');
  });

  it('T-XID-04: normalizes 8-hex PCI bus IDs, missing functions, S/N: prefix and GS1 (21) AI', () => {
    expect(normalizePciBusId('00000000:1B:00.0')).toBe('0000:1b:00.0');
    expect(normalizePciBusId('PCI:0000:3B:00')).toBe('0000:3b:00.0');
    expect(normalizePciBusId('0000:af:00.7')).toBe('0000:af:00.7');
    expect(normalizePciBusId('not-a-pci-bus')).toBeUndefined();

    expect(normalizeSerial('  s/n: demo-h100-00412  ')).toBe('DEMO-H100-00412');
    expect(normalizeSerial('(21)demo-h200-09931')).toBe('DEMO-H200-09931');
    expect(normalizeSerial('S/N: (21)DEMO-B200-00001')).toBe('DEMO-B200-00001');
  });

  it('T-XID-05: infers syslog year across Dec 31 -> Jan 2 year boundary and Feb 29 leap year', () => {
    // Dec 31 syslog line ingested on Jan 2, 2026 -> must resolve to Dec 31, 2025!
    const dec31 = inferSyslogTimestampUtc('Dec', 31, 23, 55, 10, Date.UTC(2026, 0, 2, 1, 0, 0));
    expect(dec31).toBe(Date.UTC(2025, 11, 31, 23, 55, 10));

    // Jan 1 syslog line ingested on Jan 2, 2026 -> resolves to Jan 1, 2026
    const jan1 = inferSyslogTimestampUtc('Jan', 1, 8, 0, 0, Date.UTC(2026, 0, 2, 1, 0, 0));
    expect(jan1).toBe(Date.UTC(2026, 0, 1, 8, 0, 0));

    // Feb 29 ingested in 2026 -> resolves to most recent leap year 2024
    const leap = inferSyslogTimestampUtc('Feb', 29, 10, 0, 0, Date.UTC(2026, 2, 1, 0, 0, 0));
    expect(leap).toBe(Date.UTC(2024, 1, 29, 10, 0, 0));

    // Verify inside parseNvidiaLog
    const line = 'Dec 31 23:55:10 h1-r12-n03 kernel: NVRM: Xid (PCI:00000000:7B:00.0): 79, pid=0, GPU has fallen off the bus.';
    const res = parseNvidiaLog(line, { ingestTimeMs: Date.UTC(2026, 0, 2, 1, 0, 0) });
    expect(res.signals[0]!.observedAtMs).toBe(Date.UTC(2025, 11, 31, 23, 55, 10));
    expect(res.signals[0]!.observedSrc).toBe('ABSOLUTE');
    expect(res.signals[0]!.pciBusId).toBe('0000:7b:00.0');
    expect(res.signals[0]!.host).toBe('h1-r12-n03');
  });

  it('T-XID-06: handles journal ISO, relative boot with/without bootTimeMs hint', () => {
    const isoLine =
      '2026-01-02T11:30:00Z h1-r12-n03 kernel: NVRM: Xid (PCI:0000:1b:00.0): 48, Double Bit ECC Error';
    const rIso = parseNvidiaLog(isoLine, { ingestTimeMs: INGEST_MS });
    expect(rIso.signals[0]!.observedSrc).toBe('ABSOLUTE');
    expect(rIso.signals[0]!.observedAtMs).toBe(Date.UTC(2026, 0, 2, 11, 30, 0));

    const relLine = '[ 12345.500] NVRM: Xid (PCI:0000:1b:00.0): 95, Uncontained ECC';
    const bootMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const rWithBoot = parseNvidiaLog(relLine, { ingestTimeMs: INGEST_MS, bootTimeMs: bootMs });
    expect(rWithBoot.signals[0]!.observedSrc).toBe('RELATIVE_BOOT');
    expect(rWithBoot.signals[0]!.observedAtMs).toBe(bootMs + 12_345_500);

    const rNoBoot = parseNvidiaLog(relLine, { ingestTimeMs: INGEST_MS });
    expect(rNoBoot.signals[0]!.observedSrc).toBe('INGEST_TIME');
    expect(rNoBoot.signals[0]!.observedAtMs).toBe(INGEST_MS);
    expect(rNoBoot.warnings.length).toBeGreaterThan(0);
  });

  it('T-XID-07: parses nvidia-smi -q text (Clocks Event/Throttle Reasons & Remapped Rows)', () => {
    const smiText = [
      'Timestamp                           : Fri Jan  2 11:45:00 2026 UTC',
      'GPU 00000000:3B:00.0',
      '    Serial Number                   : S/N: DEMO-H200-00123',
      '    GPU UUID                        : GPU-11111111-2222-3333-4444-555555555555',
      '    Clocks Event Reasons',
      '        HW Thermal Slowdown         : Active',
      '        HW Power Brake Slowdown     : Not Active',
      '    Remapped Rows',
      '        Correctable Error           : 12',
      '        Uncorrectable Error         : 4',
      '        Pending                     : No',
      '        Remapping Failure Occurred  : Yes',
    ].join('\n');

    const res = parseNvidiaLog(smiText, { ingestTimeMs: INGEST_MS });
    expect(res.signals.map((s) => s.signalCode)).toEqual([
      'SMI:HW_THERMAL_SLOWDOWN',
      'SMI:REMAP_FAILURE',
    ]);
    expect(res.signals[0]!.serial).toBe('DEMO-H200-00123');
    expect(res.signals[0]!.pciBusId).toBe('0000:3b:00.0');

    // Regression: top-level (indent 0) non-GPU line MUST close the previous GPU block
    const smiWithTopLevelBreak = [
      'GPU 00000000:3B:00.0',
      '    Serial Number                   : DEMO-H200-00123',
      '    Clocks Event Reasons',
      '        HW Thermal Slowdown         : Not Active',
      'Fabric Summary',
      '        HW Thermal Slowdown         : Active',
    ].join('\n');
    const rClosed = parseNvidiaLog(smiWithTopLevelBreak, { ingestTimeMs: INGEST_MS });
    expect(rClosed.signals).toEqual([]);
  });

  it('T-XID-08: parses nvidia-smi -q -x XML, dcgmi diag -j, and DCGM field dump thresholds', () => {
    const xml = `<?xml version="1.0" ?>
<nvidia_smi_log>
  <timestamp>2026-01-02T11:50:00Z</timestamp>
  <gpu id="00000000:5B:00.0">
    <serial>(21)DEMO-B200-00042</serial>
    <uuid>GPU-aaaa-bbbb</uuid>
    <clocks_throttle_reasons>
      <clocks_throttle_reason_hw_power_brake_slowdown>Active</clocks_throttle_reason_hw_power_brake_slowdown>
    </clocks_throttle_reasons>
    <remapped_rows>
      <remapping_failure_occurred>Yes</remapping_failure_occurred>
    </remapped_rows>
  </gpu>
</nvidia_smi_log>`;
    const rXml = parseNvidiaLog(xml, { ingestTimeMs: INGEST_MS });
    expect(rXml.signals.map((s) => s.signalCode)).toEqual(['SMI:HW_POWER_BRAKE', 'SMI:REMAP_FAILURE']);
    expect(rXml.signals[0]!.serial).toBe('DEMO-B200-00042');
    expect(rXml.signals[0]!.pciBusId).toBe('0000:5b:00.0');

    // dcgmi diag -j with fractional seconds timestamp -> must produce integer ms + Step-3 gpuId resolution
    const diagObj = {
      'DCGM GPU Diagnostic': {
        level: 3,
        timestamp: 1766400000.1234,
        host: 'h1-r12-n03',
        test_categories: [
          {
            category: 'Memory',
            tests: [
              {
                name: 'Memory',
                results: [
                  { gpu_id: 3, status: 'Fail', info: 'Row remap failure detected', serial: 'DEMO-H200-00777' },
                ],
              },
            ],
          },
        ],
      },
    };
    const diag = parseDcgmDiagJson(diagObj, INGEST_MS);
    expect(diag.level).toBe(3);
    expect(diag.signals[0]!.signalCode).toBe('SMI:REMAP_FAILURE');
    expect(Number.isInteger(diag.signals[0]!.observedAtMs)).toBe(true);

    // DCGM field dump: >= 5% over >= 60 s triggers; < 60 s OR < 5% does not; Step-3 host+gpuId resolves!
    const t0 = INGEST_MS - 120_000;
    const dumpObj = {
      counterUnit: 'ns',
      entities: [
        {
          gpuId: 3,
          host: 'h1-r12-n03',
          uuid: 'GPU-1',
          timestampMs: t0,
          fields: { DCGM_FI_DEV_THERMAL_VIOLATION: 1_000_000_000, DCGM_FI_DEV_POWER_VIOLATION: 0 },
        },
        // 30 s later (< 60 s window) with 50% violation -> MUST NOT emit!
        {
          gpuId: 3,
          host: 'h1-r12-n03',
          uuid: 'GPU-1',
          timestampMs: t0 + 30_000,
          fields: { DCGM_FI_DEV_THERMAL_VIOLATION: 16_000_000_000, DCGM_FI_DEV_POWER_VIOLATION: 0 },
        },
        // 120 s after the 30s sample, thermal delta = 8 s (6.67% >= 5% -> emit!), power delta = 2 s (1.67% < 5% -> ignore!)
        {
          gpuId: 3,
          host: 'h1-r12-n03',
          uuid: 'GPU-1',
          timestampMs: t0 + 150_000,
          fields: { DCGM_FI_DEV_THERMAL_VIOLATION: 24_000_000_000, DCGM_FI_DEV_POWER_VIOLATION: 2_000_000_000 },
        },
      ],
    };
    const dump = parseDcgmFieldDumpJson(dumpObj, INGEST_MS);
    expect(dump.signals.length).toBe(1);
    expect(dump.signals[0]!.signalCode).toBe('DCGM:THERMAL_VIOLATION');

    const dumpResolved = parseNvidiaLog(JSON.stringify(dumpObj), {
      ingestTimeMs: INGEST_MS,
      resolutionContext: {
        hostAlias: new Map([['h1-r12-n03', 'H1.C2.R12.N03']]),
        nodeGpuIndexMap: new Map([['H1.C2.R12.N03|3', 'H1.C2.R12.N03.G04']]),
      },
    });
    expect(dumpResolved.signals[0]!.resolution.status).toBe('RESOLVED');
    expect(dumpResolved.signals[0]!.resolution.slotPath).toBe('H1.C2.R12.N03.G04');
  });

  it('T-XID-09: strictly rejects XML containing <!DOCTYPE or <!ENTITY (XXE protection)', () => {
    const xxeDoctype = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><nvidia_smi_log><gpu id="0000:1b:00.0"><serial>&xxe;</serial></gpu></nvidia_smi_log>`;
    expect(() => parseNvidiaLog(xxeDoctype, { ingestTimeMs: INGEST_MS })).toThrow(HotswapError);
    try {
      parseNvidiaLog(xxeDoctype, { ingestTimeMs: INGEST_MS });
    } catch (e) {
      expect((e as HotswapError).code).toBe('E_VALIDATION');
    }

    const xxeEntity = `<nvidia_smi_log><!entity boom "x"></nvidia_smi_log>`;
    expect(() => parseNvidiaLog(xxeEntity, { ingestTimeMs: INGEST_MS })).toThrow(HotswapError);
  });

  it('T-XID-10: ReDoS fuzz 10,000 adversarial strings and 100 KiB payload < 50 ms + size caps', () => {
    const prng = createXoshiro128StarStar(777);
    const templates = [
      () => 'NVRM: Xid (PCI:' + '0'.repeat(60) + '): 79, ' + 'A'.repeat(200),
      () => '    ' + ' '.repeat(40) + 'Key' + ':'.repeat(30) + ' Val',
      () => '[' + ' '.repeat(30) + '9'.repeat(30) + '] NVRM: Xid (' + ':'.repeat(25) + ')',
      () => 'Dec 31 23:59:59 ' + 'h'.repeat(100) + ' kernel: ' + 'x'.repeat(100),
    ];

    // 10,000 adversarial strings (parsed individually / batched)
    const tFuzzStart = performance.now();
    for (let i = 0; i < 10_000; i++) {
      const s = templates[prng.nextInt(templates.length)]!();
      parseNvidiaLog(s, { ingestTimeMs: INGEST_MS });
    }
    const fuzzElapsed = performance.now() - tFuzzStart;
    expect(fuzzElapsed).toBeLessThan(2_000);

    // 100 KiB adversarial single payload MUST parse in < 50 ms
    const line = 'NVRM: Xid (PCI:00000000:1b:00.0): 79, ' + 'X'.repeat(60) + '\n';
    const count = Math.floor((100 * 1024) / line.length);
    const big100k = line.repeat(count);
    const t0 = performance.now();
    const parsed = parseNvidiaLog(big100k, { ingestTimeMs: INGEST_MS });
    const elapsedMs = performance.now() - t0;
    expect(parsed.signals.length).toBe(count);
    expect(elapsedMs).toBeLessThan(50);

    // > 256 KiB rejected with E_INPUT_TOO_LARGE
    expect(() => parseNvidiaLog('A'.repeat(262_145), { ingestTimeMs: INGEST_MS })).toThrow(HotswapError);
    // > 5,000 lines rejected with E_INPUT_TOO_LARGE
    expect(() => parseNvidiaLog('\n'.repeat(5_001), { ingestTimeMs: INGEST_MS })).toThrow(HotswapError);
  });

  it('T-XID-11: dedupe hash is deterministic within 5-min bucket and distinct across buckets/signals', () => {
    const h1 = computeFaultDedupeHash({
      slotPath: 'H1.C2.R12.N03.G04',
      serial: 'DEMO-H100-00100',
      signalCode: 'XID:79',
      observedAtMs: 600_000,
    });
    const h2 = computeFaultDedupeHash({
      slotPath: 'H1.C2.R12.N03.G04',
      serial: 'DEMO-H100-00100',
      signalCode: 'XID:79',
      observedAtMs: 899_999, // same 300s bucket (bucket 2)
    });
    const h3 = computeFaultDedupeHash({
      slotPath: 'H1.C2.R12.N03.G04',
      serial: 'DEMO-H100-00100',
      signalCode: 'XID:79',
      observedAtMs: 900_000, // next 300s bucket (bucket 3)
    });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
  });

  it('T-XID-12: resolves slot paths via host_alias + node_pci_map and reports UNKNOWN_HOST / UNKNOWN_BUS', () => {
    const ctx: ResolutionContext = {
      hostAlias: new Map([['h1-r12-n03', 'H1.C2.R12.N03']]),
      nodePciMap: new Map([
        ['H1.C2.R12.N03|0000:7b:00.0', 'H1.C2.R12.N03.G04'],
        ['H1.C1.R01.N01|0000:7b:00.0', 'H1.C1.R01.N01.G04'],
      ]),
      // defaultNodePath MUST NOT override explicit signal.host or mask UNKNOWN_HOST!
      defaultNodePath: 'H1.C1.R01.N01',
    };

    const ok = parseNvidiaLog(
      '2026-01-02T11:00:00Z h1-r12-n03 kernel: NVRM: Xid (PCI:00000000:7B:00.0): 79, fallen off bus',
      { ingestTimeMs: INGEST_MS, resolutionContext: ctx },
    );
    expect(ok.signals[0]!.resolution).toEqual({
      status: 'RESOLVED',
      slotPath: 'H1.C2.R12.N03.G04',
      unattributedReason: 'UNAVAILABLE',
    });

    const badHost = parseNvidiaLog(
      '2026-01-02T11:00:00Z rogue-host kernel: NVRM: Xid (PCI:0000:7b:00.0): 79, fallen off bus',
      { ingestTimeMs: INGEST_MS, resolutionContext: ctx },
    );
    expect(badHost.signals[0]!.resolution.status).toBe('UNKNOWN_HOST');

    // Without host in line, defaultNodePath IS used cleanly
    const noHost = parseNvidiaLog('[ 100.0] NVRM: Xid (PCI:0000:7b:00.0): 79, fallen off bus', {
      ingestTimeMs: INGEST_MS,
      resolutionContext: ctx,
    });
    expect(noHost.signals[0]!.resolution.slotPath).toBe('H1.C1.R01.N01.G04');

    const badBus = parseNvidiaLog(
      '2026-01-02T11:00:00Z h1-r12-n03 kernel: NVRM: Xid (PCI:0000:99:00.0): 79, fallen off bus',
      { ingestTimeMs: INGEST_MS, resolutionContext: ctx },
    );
    expect(badBus.signals[0]!.resolution.status).toBe('UNKNOWN_BUS');
  });

  it('T-XID-13: in-block occupant attribution handles lexicographic tie-break, EMPTY, orphan PENDING, and HISTORY_PRUNED', () => {
    const slotPath = 'H1.C2.R12.N03.G04';
    const slotLoc = `slot:${slotPath}`;
    const mkLeg = (
      seq: number,
      leg: number,
      intentId: string,
      serial: string,
      delta: -1 | 1,
      createdAt: number,
    ): Pick<CustodyLegV1, 'seq' | 'leg' | 'serial' | 'locRef' | 'delta' | 'intentId' | 'createdAt'> => ({
      seq,
      leg,
      intentId,
      serial,
      locRef: slotLoc,
      delta,
      createdAt,
    });

    // In-block SWAP at seq=5: old serial "ZZZ-OLD" (-1) pulled, new serial "AAA-NEW" (+1) installed
    // Even though "AAA-NEW" < "ZZZ-OLD" lexicographically, +1 leg MUST win!
    const swapLegs = [
      mkLeg(5, 0, 'INTENT-5', 'ZZZ-OLD', -1, 1000),
      mkLeg(5, 2, 'INTENT-5', 'AAA-NEW', 1, 1000),
      // Non-canonical orphan straggler at seq=5 (must be dropped by visibility rule!)
      mkLeg(5, 2, 'INTENT-ORPHAN', 'ROGUE-SN', 1, 1000),
      // Pull-only block at seq=6 -> slot becomes EMPTY at t=2000
      mkLeg(6, 0, 'INTENT-6', 'AAA-NEW', -1, 2000),
    ];
    const canonical = new Map([
      [5, 'INTENT-5'],
      [6, 'INTENT-6'],
    ]);

    const atSwap = attributeSlotOccupantAtTime({
      slotPath,
      observedAtMs: 1500,
      legs: swapLegs,
      headSeq: 6,
      prunedThroughSeq: 0,
      canonicalIntentBySeq: canonical,
    });
    expect(atSwap).toEqual({ serial: 'AAA-NEW', matchedSeq: 5 });

    const afterPull = attributeSlotOccupantAtTime({
      slotPath,
      observedAtMs: 2500,
      legs: swapLegs,
      headSeq: 6,
      prunedThroughSeq: 0,
      canonicalIntentBySeq: canonical,
    });
    expect(afterPull).toEqual({ unattributedReason: 'EMPTY_SLOT', matchedSeq: 6 });

    // Before pruned seam when prunedThroughSeq > 0 -> HISTORY_PRUNED
    const pruned = attributeSlotOccupantAtTime({
      slotPath,
      observedAtMs: 500,
      legs: swapLegs,
      headSeq: 6,
      prunedThroughSeq: 4,
      canonicalIntentBySeq: canonical,
    });
    expect(pruned).toEqual({ unattributedReason: 'HISTORY_PRUNED' });
  });

  it('T-XID-14: occupancy-scoped XID:63 escalation ignores pre-install unattributed events and prior serials', () => {
    const slotPath = 'H1.C3.R19.N05.G02';
    const now = INGEST_MS;
    const installedAt = now - 5 * 86_400_000;

    const events = [
      // Prior serial's XID:63 (must NOT count for SN-NEW)
      { slotPath, serial: 'SN-OLD', axis: 'CARD_HW' as const, signalCode: 'XID:63', observedAtMs: now - 10 * 86_400_000 },
      // Pre-install unattributed XID:63 (must NOT count because observedAt < installedAt)
      { slotPath, serial: null, axis: 'CARD_HW' as const, signalCode: 'XID:63', observedAtMs: now - 8 * 86_400_000 },
      // Current occupant events (1 attributed + 1 post-install unattributed = 2 < 3 -> stays RESET_REQUIRED)
      { slotPath, serial: 'SN-NEW', axis: 'CARD_HW' as const, signalCode: 'XID:63', observedAtMs: now - 3 * 86_400_000 },
      { slotPath, serial: null, axis: 'CARD_HW' as const, signalCode: 'XID:63', observedAtMs: now - 1 * 86_400_000 },
    ];

    const r2 = evaluateXid63Escalation({
      slotPath,
      currentSerial: 'SN-NEW',
      occupantInstalledAtMs: installedAt,
      nowMs: now,
      events,
    });
    expect(r2.totalCount).toBe(2);
    expect(r2.effectivePolicy).toBe('RESET_REQUIRED');
    expect(r2.escalated).toBe(false);

    // 3rd occupancy-scoped XID:63 -> escalates to SWAP
    const r3 = evaluateXid63Escalation({
      slotPath,
      currentSerial: 'SN-NEW',
      occupantInstalledAtMs: installedAt,
      nowMs: now,
      events: [
        ...events,
        { slotPath, serial: 'SN-NEW', axis: 'CARD_HW', signalCode: 'XID:63', observedAtMs: now - 1000 },
      ],
    });
    expect(r3.totalCount).toBe(3);
    expect(r3.effectivePolicy).toBe('SWAP');
    expect(r3.escalated).toBe(true);

    // Even with count=1, XID:64 or SMI:REMAP_FAILURE escalates immediately; rowRemapCount=600 alone does NOT escalate unless SKU threshold is configured
    const rNoHardcode = evaluateXid63Escalation({
      slotPath,
      currentSerial: 'SN-NEW',
      occupantInstalledAtMs: installedAt,
      nowMs: now,
      events: events.slice(2, 3),
      rowRemapCount: 600,
    });
    expect(rNoHardcode.escalated).toBe(false);

    const rWithConfig = evaluateXid63Escalation({
      slotPath,
      currentSerial: 'SN-NEW',
      occupantInstalledAtMs: installedAt,
      nowMs: now,
      events: events.slice(2, 3),
      rowRemapCount: 600,
      skuRowRemapThreshold: 512,
    });
    expect(rWithConfig.escalated).toBe(true);

    // Historical XID:64 (>30d ago) on the current card MUST still escalate XID:63 to SWAP
    const rHistoric64 = evaluateXid63Escalation({
      slotPath,
      currentSerial: 'SN-NEW',
      occupantInstalledAtMs: now - 60 * 86_400_000,
      nowMs: now,
      events: [
        { slotPath, serial: 'SN-NEW', axis: 'CARD_HW', signalCode: 'XID:64', observedAtMs: now - 45 * 86_400_000 },
        { slotPath, serial: 'SN-NEW', axis: 'CARD_HW', signalCode: 'XID:63', observedAtMs: now - 1000 },
      ],
    });
    expect(rHistoric64.escalated).toBe(true);
    expect(rHistoric64.effectivePolicy).toBe('SWAP');
  });
});
