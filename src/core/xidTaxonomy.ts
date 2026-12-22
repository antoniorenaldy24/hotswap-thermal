/**
 * Engine 1 — NVIDIA XID / DCGM / SMI / CDU Signal Taxonomy (`03_CORE_ENGINES.md` §4.1.1, INV-06).
 *
 * Catalog pin (S0-G09): NVIDIA XID Errors Catalog (r550+/r560+ Hopper/Blackwell DCGM 3.3+ revision).
 * Row-remap capacity is SKU-specific and NEVER hard-coded (config.rowRemapRmaThreshold[sku] optional).
 */
import type { FaultAxis, FaultPolicy } from '../contracts/enums';
import type { ExplainSpec } from './explain';

export const TAXONOMY_VERSION = 'XID_TAXONOMY_V1' as const;
export const XID63_ESCALATE_DEFAULT = 3;
export const XID63_WINDOW_MS = 30 * 86_400_000;

export interface SignalTaxonomyEntry {
  readonly signalCode: string;
  readonly displayCode: string;
  readonly xidCode?: number;
  readonly description: string;
  readonly axis: FaultAxis;
  readonly policy: FaultPolicy;
  readonly rmaEligibleEvidence: boolean;
}

const TAXONOMY_ENTRIES: readonly SignalTaxonomyEntry[] = [
  // SLOT_HW
  {
    signalCode: 'XID:79',
    displayCode: 'XID 79',
    xidCode: 79,
    description: 'GPU has fallen off the bus',
    axis: 'SLOT_HW',
    policy: 'OFFLINE',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'DCGM:THERMAL_VIOLATION',
    displayCode: 'DCGM:THERMAL_VIOLATION',
    description: 'Thermal violation over threshold',
    axis: 'SLOT_HW',
    policy: 'WARN',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'DCGM:POWER_VIOLATION',
    displayCode: 'DCGM:POWER_VIOLATION',
    description: 'Power violation over threshold',
    axis: 'SLOT_HW',
    policy: 'WARN',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'SMI:HW_THERMAL_SLOWDOWN',
    displayCode: 'SMI:HW_THERMAL_SLOWDOWN',
    description: 'Clock event reason Active (HW Thermal Slowdown)',
    axis: 'SLOT_HW',
    policy: 'WARN',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'SMI:HW_POWER_BRAKE',
    displayCode: 'SMI:HW_POWER_BRAKE',
    description: 'Clock event reason Active (HW Power Brake Slowdown)',
    axis: 'SLOT_HW',
    policy: 'WARN',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'CDU:FLOW_FAULT',
    displayCode: 'CDU:FLOW_FAULT',
    description: 'Coolant flow alarm',
    axis: 'SLOT_HW',
    policy: 'WARN',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'CDU:LEAK',
    displayCode: 'CDU:LEAK',
    description: 'Coolant leak alarm',
    axis: 'SLOT_HW',
    policy: 'WARN',
    rmaEligibleEvidence: false,
  },

  // CARD_HW
  {
    signalCode: 'XID:48',
    displayCode: 'XID 48',
    xidCode: 48,
    description: 'Double Bit ECC Error',
    axis: 'CARD_HW',
    policy: 'SWAP',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'XID:63',
    displayCode: 'XID 63',
    xidCode: 63,
    description: 'ECC page retirement / row-remapping recording event',
    axis: 'CARD_HW',
    policy: 'RESET_REQUIRED',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'XID:64',
    displayCode: 'XID 64',
    xidCode: 64,
    description: 'ECC page retirement / row-remapper recording failure',
    axis: 'CARD_HW',
    policy: 'SWAP',
    rmaEligibleEvidence: true,
  },
  {
    signalCode: 'XID:94',
    displayCode: 'XID 94',
    xidCode: 94,
    description: 'Contained memory (ECC) error',
    axis: 'CARD_HW',
    policy: 'SWAP',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'XID:95',
    displayCode: 'XID 95',
    xidCode: 95,
    description: 'Uncontained memory (ECC) error',
    axis: 'CARD_HW',
    policy: 'SWAP',
    rmaEligibleEvidence: true,
  },
  {
    signalCode: 'SMI:REMAP_FAILURE',
    displayCode: 'SMI:REMAP_FAILURE',
    description: 'Remapping Failure Occurred: Yes',
    axis: 'CARD_HW',
    policy: 'SWAP',
    rmaEligibleEvidence: true,
  },
  {
    signalCode: 'PORTAL:DOA_POWER_ON',
    displayCode: 'PORTAL:DOA_POWER_ON',
    description: 'Replacement failed power-on (portal DOA report)',
    axis: 'CARD_HW',
    policy: 'RECORD_ONLY',
    rmaEligibleEvidence: true,
  },

  // APP_IGNORED (INV-06: strictly inert)
  {
    signalCode: 'XID:13',
    displayCode: 'XID 13',
    xidCode: 13,
    description: 'Graphics Engine Exception',
    axis: 'APP_IGNORED',
    policy: 'RECORD_ONLY',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'XID:31',
    displayCode: 'XID 31',
    xidCode: 31,
    description: 'GPU memory page fault (MMU)',
    axis: 'APP_IGNORED',
    policy: 'RECORD_ONLY',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'XID:43',
    displayCode: 'XID 43',
    xidCode: 43,
    description: 'GPU stopped processing (reset channel verification)',
    axis: 'APP_IGNORED',
    policy: 'RECORD_ONLY',
    rmaEligibleEvidence: false,
  },
  {
    signalCode: 'DIAG:SOFTWARE_ENV',
    displayCode: 'DIAG:SOFTWARE_ENV',
    description: 'Non-hardware DCGM diagnostic software, driver, or environment failure',
    axis: 'APP_IGNORED',
    policy: 'RECORD_ONLY',
    rmaEligibleEvidence: false,
  },
];

export const XID_TAXONOMY_V1: ReadonlyMap<string, SignalTaxonomyEntry> = new Map(
  TAXONOMY_ENTRIES.map((e) => [e.signalCode, e]),
);

export function listTaxonomyEntries(): readonly SignalTaxonomyEntry[] {
  return TAXONOMY_ENTRIES;
}

const XID_SIGNAL_RE = /^XID:0*(\d{1,3})$/;

export function classifySignalCode(rawCode: string): SignalTaxonomyEntry {
  const trimmed = rawCode.trim().toUpperCase();
  const xidMatch = XID_SIGNAL_RE.exec(trimmed);
  // Normalize zero-padded XIDs (e.g. XID:079 -> XID:79) before taxonomy lookup (AB-08)
  const code = xidMatch ? `XID:${Number(xidMatch[1])}` : trimmed;
  const known = XID_TAXONOMY_V1.get(code);
  if (known) {
    return known;
  }

  if (xidMatch) {
    const n = Number(xidMatch[1]);
    return {
      signalCode: `XID:${n}`,
      displayCode: `XID ${n}`,
      xidCode: n,
      description: `Unmapped XID ${n}`,
      axis: 'UNMAPPED',
      policy: 'RECORD_ONLY',
      rmaEligibleEvidence: false,
    };
  }

  return {
    signalCode: code,
    displayCode: code,
    description: `Unmapped signal ${code}`,
    axis: 'UNMAPPED',
    policy: 'RECORD_ONLY',
    rmaEligibleEvidence: false,
  };
}

export function classifyXidCode(xidCode: number): SignalTaxonomyEntry {
  if (!Number.isInteger(xidCode) || xidCode < 0 || xidCode > 999) {
    return classifySignalCode(`XID:${String(xidCode)}`);
  }
  return classifySignalCode(`XID:${xidCode}`);
}

/** INV-06: APP_IGNORED and UNMAPPED signals MUST NOT mutate slot, bay, lot, lineage, RMA, or swap state. */
export function isInertClassification(entry: Pick<SignalTaxonomyEntry, 'axis' | 'policy'>): boolean {
  return entry.axis === 'APP_IGNORED' || entry.axis === 'UNMAPPED';
}

export function formatSignalDisplayCode(signalCode: string): string {
  return classifySignalCode(signalCode).displayCode;
}

export interface HistoricalFaultForXid63 {
  slotPath: string;
  serial: string | null;
  axis: FaultAxis;
  signalCode: string;
  observedAtMs: number;
}

export interface Xid63EscalationInput {
  slotPath: string;
  currentSerial: string | null;
  /** `created_at` of `currentSerial`'s canonical +1 leg into `slot:slotPath` (0 if never installed / unknown). */
  occupantInstalledAtMs: number;
  nowMs: number;
  /** Recent fault events (may include events from prior occupants, other slots, or other signals). */
  events: readonly HistoricalFaultForXid63[];
  hasXid64?: boolean;
  hasRemapFailure?: boolean;
  rowRemapCount?: number;
  /** Optional SKU-specific threshold from config.rowRemapRmaThreshold[sku]; unset by default. */
  skuRowRemapThreshold?: number;
  escalateThreshold?: number;
}

export interface Xid63EscalationResult {
  effectivePolicy: 'RESET_REQUIRED' | 'SWAP';
  escalated: boolean;
  serialXid63Count: number;
  unattributedOccupantXid63Count: number;
  totalCount: number;
  reasons: string[];
}

/**
 * Occupancy-scoped XID:63 escalation (`03_CORE_ENGINES.md` §4.1.1, L12, T-XID-14).
 * Never carries counts across card replacements and never mixes serial/slot namespaces.
 */
export function evaluateXid63Escalation(input: Xid63EscalationInput): Xid63EscalationResult {
  const threshold = input.escalateThreshold ?? XID63_ESCALATE_DEFAULT;
  const t30d = input.nowMs - XID63_WINDOW_MS;
  const unattributedFloor = Math.max(t30d, input.occupantInstalledAtMs);

  let serialXid63Count = 0;
  let unattributedOccupantXid63Count = 0;
  let sawXid64 = Boolean(input.hasXid64);
  let sawRemapFailure = Boolean(input.hasRemapFailure);

  for (const ev of input.events) {
    if (ev.observedAtMs > input.nowMs) continue;

    if (input.currentSerial !== null && ev.serial === input.currentSerial) {
      if (ev.signalCode === 'XID:63' && ev.observedAtMs >= t30d) serialXid63Count++;
      // Historical XID:64 / remap failure on the current card escalates regardless of 30d window
      if (ev.signalCode === 'XID:64') sawXid64 = true;
      if (ev.signalCode === 'SMI:REMAP_FAILURE') sawRemapFailure = true;
    } else if (
      ev.slotPath === input.slotPath &&
      ev.axis === 'CARD_HW' &&
      ev.serial === null &&
      ev.observedAtMs >= input.occupantInstalledAtMs
    ) {
      if (ev.signalCode === 'XID:63' && ev.observedAtMs >= unattributedFloor) unattributedOccupantXid63Count++;
      if (ev.signalCode === 'XID:64') sawXid64 = true;
      if (ev.signalCode === 'SMI:REMAP_FAILURE') sawRemapFailure = true;
    }
  }

  const totalCount = serialXid63Count + unattributedOccupantXid63Count;
  const reasons: string[] = [];

  if (totalCount >= threshold) {
    reasons.push(`occupancy-scoped XID:63 count ${totalCount} >= ${threshold} within 30d`);
  }
  if (sawXid64) {
    reasons.push('XID:64 row-remapper recording failure present');
  }
  if (sawRemapFailure) {
    reasons.push('SMI:REMAP_FAILURE flag active');
  }
  if (
    input.skuRowRemapThreshold !== undefined &&
    input.rowRemapCount !== undefined &&
    input.rowRemapCount >= input.skuRowRemapThreshold
  ) {
    reasons.push(`row remap count ${input.rowRemapCount} >= configured SKU threshold ${input.skuRowRemapThreshold}`);
  }

  const escalated = reasons.length > 0;
  return {
    effectivePolicy: escalated ? 'SWAP' : 'RESET_REQUIRED',
    escalated,
    serialXid63Count,
    unattributedOccupantXid63Count,
    totalCount,
    reasons,
  };
}

export function explainSignalClassification(entry: SignalTaxonomyEntry): ExplainSpec {
  return {
    metricId: 'signal_classification',
    title: `Signal Classification (${entry.displayCode})`,
    displayValue: `${entry.axis} · ${entry.policy}`,
    formula: 'Lookup signalCode in XID_TAXONOMY_V1; unknown codes map to UNMAPPED / RECORD_ONLY',
    inputs: [
      { label: 'Signal Code', value: entry.signalCode },
      { label: 'Taxonomy Version', value: TAXONOMY_VERSION },
      { label: 'Catalog Description', value: entry.description },
    ],
    intermediates: [
      { label: 'Fault Axis', value: entry.axis },
      { label: 'Policy', value: entry.policy },
      { label: 'RMA-Eligible Evidence', value: entry.rmaEligibleEvidence ? 'Yes' : 'No' },
    ],
    assumptions: [
      'APP_IGNORED (XID 13/31/43) and UNMAPPED signals are strictly inert and never mutate slot, bay, lot, lineage, RMA, or swap state (INV-06).',
    ],
  };
}
