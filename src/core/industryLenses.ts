/**
 * Multi-Industry Specialized Fleet Lens (`X9`, pure deterministic `INV-05`).
 *
 * Demonstrates that HOTSWAP-THERMAL's exact-integer MCF solver + Ed25519 custody ledger
 * generalizes across all high-value serialized critical-infrastructure verticals without
 * changing a single line of math or custody crypto.
 */
export type IndustryLensId =
  | 'AI_GPU_CLUSTER'
  | 'MEDICAL_MRI_CRYO'
  | 'TELECOM_5G_BASEBAND'
  | 'OFFSHORE_WIND_CONVERTER';

export interface IndustryLensProfile {
  id: IndustryLensId;
  name: string;
  tagline: string;
  unitNoun: string;
  unitNounPlural: string;
  depotNoun: string;
  bayNoun: string;
  skuExamples: string[];
  typicalUnitCostUsd: number;
  downtimeRateUsdPerHr: number;
  expediteFreightUsd: number;
  leadTimeDays: number;
  complianceStandard: string;
  custodyImperative: string;
  badBayEquivalent: string;
}

export const INDUSTRY_LENSES: readonly IndustryLensProfile[] = [
  {
    id: 'AI_GPU_CLUSTER',
    name: 'AI Datacenter GPU Fleet',
    tagline: 'H100 / H200 / B200 NVLink synchronous training clusters',
    unitNoun: 'GPU Module',
    unitNounPlural: 'GPU Modules',
    depotNoun: 'Spare Cage',
    bayNoun: 'SXM / NVLink Bay',
    skuExamples: ['H100-SXM5-80G', 'H200-SXM-141G', 'B200-SXM6-192G'],
    typicalUnitCostUsd: 35_000,
    downtimeRateUsdPerHr: 4_800,
    expediteFreightUsd: 1_850,
    leadTimeDays: 14,
    complianceStandard: 'SOC 2 + OEM RMA Chain-of-Custody',
    custodyImperative: 'Signed double-entry custody eliminates ghost serials & NetBox drift.',
    badBayEquivalent: 'Bad-bay socket quarantine (prevents destroying $35k spares in a bad baseboard)',
  },
  {
    id: 'MEDICAL_MRI_CRYO',
    name: 'Medical MRI / CT Cryo-Head Fleet',
    tagline: 'Hospital 3T MRI cryo-compressors, RF amplifiers & CT tubes',
    unitNoun: 'Cryo / RF Module',
    unitNounPlural: 'Cryo / RF Modules',
    depotNoun: 'Regional Sterile Depot',
    bayNoun: 'Gantry Bay',
    skuExamples: ['MRI-CRYO-4K-HEAD', 'CT-TUBE-140KV-HX', 'RF-AMP-3T-SOLID'],
    typicalUnitCostUsd: 120_000,
    downtimeRateUsdPerHr: 3_200,
    expediteFreightUsd: 4_500,
    leadTimeDays: 21,
    complianceStandard: 'FDA 21 CFR Part 11 / ISO 13485 Traceability',
    custodyImperative: 'Cryptographic serial lineage & Merkle selective disclosure for OEM audits.',
    badBayEquivalent: 'Gantry power-rail quarantine (stops repeat $120k CT tube burnouts)',
  },
  {
    id: 'TELECOM_5G_BASEBAND',
    name: '5G Telecom RAN Baseband & RRU Fleet',
    tagline: 'Carrier cell-site Massive-MIMO radios & optical baseband cards',
    unitNoun: 'Baseband / RRU Unit',
    unitNounPlural: 'Baseband / RRU Units',
    depotNoun: 'Metro Field Depot',
    bayNoun: 'Tower Sector Slot',
    skuExamples: ['RRU-64T64R-N78', 'BBU-5G-DU-100G', 'OPT-QSFP28-ER4'],
    typicalUnitCostUsd: 18_500,
    downtimeRateUsdPerHr: 1_900,
    expediteFreightUsd: 950,
    leadTimeDays: 18,
    complianceStandard: 'FCC E911 SLA & Telecom Carrier Asset Audit',
    custodyImperative: 'Unlicensed field contractors scan swaps via JSM Portal without Jira seats.',
    badBayEquivalent: 'Lightning-damaged tower mount quarantine (blocks repeat radio blowouts)',
  },
  {
    id: 'OFFSHORE_WIND_CONVERTER',
    name: 'Offshore Wind Power Converter Fleet',
    tagline: '15 MW turbine IGBT power stacks & pitch control cabinets',
    unitNoun: 'IGBT Power Stack',
    unitNounPlural: 'IGBT Power Stacks',
    depotNoun: 'Port Staging Warehouse',
    bayNoun: 'Nacelle Converter Cabinet',
    skuExamples: ['IGBT-STACK-15MW-HV', 'PITCH-CTRL-REDUND', 'GEAR-BEARING-SENS'],
    typicalUnitCostUsd: 85_000,
    downtimeRateUsdPerHr: 6_400,
    expediteFreightUsd: 14_000,
    leadTimeDays: 30,
    complianceStandard: 'IEC 61400 / Offshore Safety & Warranty Compliance',
    custodyImperative: 'Pre-positioning solver stages stacks at port depots before weather windows close.',
    badBayEquivalent: 'Harmonic-fault busbar quarantine (prevents repeat vessel dispatches)',
  },
];

export interface IndustryImpactProjection {
  lens: IndustryLensProfile;
  fleetUnits: number;
  monthlyFaultRatePct: number;
  projectedMonthlyFaults: number;
  baselineAnnualDowntimeUsd: number;
  optimizedAnnualSavingsUsd: number;
  avoidedBadBayDestructionUsd: number;
  totalAnnualValueUsd: number;
  assumptionsNote: string;
}

/**
 * Deterministic cross-vertical ROI estimator projecting HOTSWAP's verified percentage
 * improvements onto any Specialized Industries fleet (`X9`).
 */
export function computeIndustryImpactProjection(params: {
  lensId: IndustryLensId;
  fleetUnits: number;
  monthlyFaultRatePct?: number;
  /** Verified optimal-vs-greedy improvement percentage from MCF wave solver (default 17%). */
  solverSavingsPct?: number;
}): IndustryImpactProjection {
  const lens = INDUSTRY_LENSES.find((l) => l.id === params.lensId) ?? INDUSTRY_LENSES[0]!;
  const fleetUnits = Math.max(10, Math.min(100_000, Math.round(params.fleetUnits)));
  const monthlyFaultRatePct = Math.max(0.1, Math.min(10, params.monthlyFaultRatePct ?? 1.5));
  const solverSavingsPct = Math.max(1, Math.min(50, params.solverSavingsPct ?? 17));

  const projectedMonthlyFaults = Math.round(((fleetUnits * monthlyFaultRatePct) / 100) * 10) / 10;
  const annualFaults = projectedMonthlyFaults * 12;
  // Average 6h outage per unoptimized fault under sparse stock
  const baselineAnnualDowntimeUsd = Math.round(annualFaults * 6 * lens.downtimeRateUsdPerHr);
  const optimizedAnnualSavingsUsd = Math.round(baselineAnnualDowntimeUsd * (solverSavingsPct / 100));
  // Bad-bay quarantine avoids ~3% repeat unit destruction
  const avoidedBadBayDestructionUsd = Math.round(annualFaults * 0.03 * lens.typicalUnitCostUsd);

  return {
    lens,
    fleetUnits,
    monthlyFaultRatePct,
    projectedMonthlyFaults,
    baselineAnnualDowntimeUsd,
    optimizedAnnualSavingsUsd,
    avoidedBadBayDestructionUsd,
    totalAnnualValueUsd: optimizedAnnualSavingsUsd + avoidedBadBayDestructionUsd,
    assumptionsNote: `Deterministic estimate using ${solverSavingsPct}% MCF scarcity-optimization lift and 3% bad-bay repeat-destruction avoidance; configure site-specific rates in Admin.`,
  };
}
