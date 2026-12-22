import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  AckV1Schema,
  AgentAtcHintV1Schema,
  CommitWaveInputSchema,
  CustodyLegV1Schema,
  CustodySealV1Schema,
  DualCertificateV1Schema,
  ExplainPlanInputSchema,
  FactSheetV1Schema,
  GetRunbookInputSchema,
  HintV1Schema,
  HotswapDcimHeaderV1Schema,
  HotswapDcimPatchPartV1Schema,
  IngestBodyV1Schema,
  LotHealthInputSchema,
  NetboxChangesetInputSchema,
  NetboxDeltaV1Schema,
  ParetoFrontierInputSchema,
  ParseNvidiaLogInputSchema,
  ParseResultSchema,
  PlanWaveInputSchema,
  ProveSerialInputSchema,
  ReportFaultInputSchema,
  RequestDispatchInputSchema,
  ReserveSpareInputSchema,
  ScanOutcomeV1Schema,
  ScanSubmissionV1Schema,
  SimulateCounterfactualInputSchema,
  SolverInputSchema,
  ThermalWhatIfInputSchema,
  VerifyCertificateInputSchema,
  VerifyReceiptInputSchema,
  WhereIsSerialInputSchema,
} from '../src/contracts/index';

/**
 * Contracts-as-code JSON Schema emitter (`00` §8.3: `npm run schemas` -> `docs/schemas/*.json`).
 */
const EXPORTED_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'signal-parse-result.v1': ParseResultSchema,
  'ingest-body.v1': IngestBodyV1Schema,
  'solver-input.v1': SolverInputSchema,
  'dual-certificate.v1': DualCertificateV1Schema,
  'custody-leg.v1': CustodyLegV1Schema,
  'custody-seal.v1': CustodySealV1Schema,
  'netbox-delta.v1': NetboxDeltaV1Schema,
  'hotswap-dcim-header.v1': HotswapDcimHeaderV1Schema,
  'hotswap-dcim-patch-part.v1': HotswapDcimPatchPartV1Schema,
  'netbox-ack.v1': AckV1Schema,
  'hint.v1': HintV1Schema,
  'agent-atc-hint.v1': AgentAtcHintV1Schema,
  'factsheet.v1': FactSheetV1Schema,
  'portal-scan-submission.v1': ScanSubmissionV1Schema,
  'portal-scan-outcome.v1': ScanOutcomeV1Schema,
  'mcp-report-fault.v1': ReportFaultInputSchema,
  'mcp-parse-nvidia-log.v1': ParseNvidiaLogInputSchema,
  'mcp-plan-wave.v1': PlanWaveInputSchema,
  'mcp-commit-wave.v1': CommitWaveInputSchema,
  'mcp-reserve-spare.v1': ReserveSpareInputSchema,
  'mcp-where-is-serial.v1': WhereIsSerialInputSchema,
  'mcp-lot-health.v1': LotHealthInputSchema,
  'mcp-verify-certificate.v1': VerifyCertificateInputSchema,
  'mcp-netbox-changeset.v1': NetboxChangesetInputSchema,
  'mcp-request-dispatch.v1': RequestDispatchInputSchema,
  'mcp-explain-plan.v1': ExplainPlanInputSchema,
  'mcp-pareto-frontier.v1': ParetoFrontierInputSchema,
  'mcp-simulate-counterfactual.v1': SimulateCounterfactualInputSchema,
  'mcp-prove-serial.v1': ProveSerialInputSchema,
  'mcp-verify-receipt.v1': VerifyReceiptInputSchema,
  'mcp-thermal-whatif.v1': ThermalWhatIfInputSchema,
  'mcp-get-runbook.v1': GetRunbookInputSchema,
};

const outDir = path.join(process.cwd(), 'docs', 'schemas');
fs.mkdirSync(outDir, { recursive: true });

let count = 0;
for (const [name, schema] of Object.entries(EXPORTED_SCHEMAS)) {
  const jsonSchema = z.toJSONSchema(schema);
  fs.writeFileSync(path.join(outDir, `${name}.schema.json`), JSON.stringify(jsonSchema, null, 2) + '\n', 'utf8');
  count++;
}
console.log(`[schemas] Generated ${count} JSON Schemas in docs/schemas/`);
