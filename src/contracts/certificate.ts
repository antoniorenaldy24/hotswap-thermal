import { z } from 'zod';
import { Cost60Schema, Sha256HexSchema } from './ids';
import { SolverInputSchema } from './solver';

/** [from, to, cap, cost60, flow] tuple using safe integers only (INV-08). */
export const CertArcTupleSchema = z.tuple([
  z.number().int().min(0),
  z.number().int().min(0),
  z.number().int().min(0),
  Cost60Schema,
  z.number().int().min(0),
]);
export type CertArcTuple = z.infer<typeof CertArcTupleSchema>;

export const DualCertificateV1Schema = z.object({
  v: z.literal(1),
  units: z.literal('cost60'),
  inputDigest: Sha256HexSchema,
  networkDigest: Sha256HexSchema,
  inputs: SolverInputSchema,
  nodes: z.array(z.string().min(1)),
  arcs: z.array(CertArcTupleSchema),
  potentials: z.array(z.number().int()),
  flowValue: z.number().int().min(0),
  objective60: Cost60Schema,
});
export type DualCertificateV1 = z.infer<typeof DualCertificateV1Schema>;

export const CertificateVerificationResultSchema = z.object({
  verified: z.boolean(),
  maxViolation: z.number().int().min(0),
  residualArcsChecked: z.number().int().min(0),
  conservationOk: z.boolean(),
  objectiveOk: z.boolean(),
  networkOk: z.boolean(),
  certSha256: Sha256HexSchema,
});
export type CertificateVerificationResult = z.infer<typeof CertificateVerificationResultSchema>;
