/**
 * Engine 4 — Exact-Integer Dual Certificate Builder & L1/L2 Verifier (`03_CORE_ENGINES.md` §4.4.5, INV-08).
 *
 * Shared verbatim between server functions and browser Web Workers (`static/shared/verifierWorker.ts`).
 * Re-derives the MCF network from `cert.inputs` (Level 2) and verifies exact integer feasibility,
 * flow conservation, objective equality, and non-negative reduced costs on EVERY residual arc (Level 1).
 */
import type {
  CertArcTuple,
  CertificateVerificationResult,
  DualCertificateV1,
} from '../contracts/certificate';
import { canonicalizeJson } from './jcs';
import { buildMcfNetwork, type BuiltMcfNetwork } from './mcfNetwork';
import { PURE_HASH_PORT, sha256Hex, type HashPort } from './ports';

export function buildDualCertificate(
  network: BuiltMcfNetwork,
  flowPerArc: readonly number[],
  potentials: readonly number[],
  flowValue: number,
  objective60: number,
): DualCertificateV1 {
  const arcs: CertArcTuple[] = new Array<CertArcTuple>(network.arcs.length);
  for (let i = 0; i < network.arcs.length; i++) {
    const a = network.arcs[i]!;
    arcs[i] = [a.from, a.to, a.cap, a.cost, flowPerArc[i]!];
  }
  return {
    v: 1,
    units: 'cost60',
    inputDigest: network.inputDigest,
    networkDigest: network.networkDigest,
    inputs: network.normalizedInput,
    nodes: network.nodes.slice(),
    arcs,
    potentials: potentials.slice(),
    flowValue,
    objective60,
  };
}

/**
 * Verifies a `DualCertificateV1` at Level 1 (exact-integer primal feasibility + dual optimality)
 * and Level 2 (`buildMcfNetwork(cert.inputs)` exact structural + digest reproduction).
 *
 * Never throws on tampered certificates; instead returns `verified: false` with exact diagnostics.
 */
export function verifyDualCertificate(
  cert: DualCertificateV1,
  hashPort: HashPort = PURE_HASH_PORT,
): CertificateVerificationResult {
  let certSha256: string;
  let canonicalOk = true;
  try {
    certSha256 = sha256Hex(canonicalizeJson(cert), hashPort);
  } catch {
    certSha256 = '0'.repeat(64);
    canonicalOk = false;
  }

  let integersOk =
    canonicalOk &&
    cert.v === 1 &&
    cert.units === 'cost60' &&
    Array.isArray(cert.nodes) &&
    cert.nodes.length >= 2 &&
    cert.nodes[0] === 'SRC' &&
    cert.nodes[cert.nodes.length - 1] === 'SNK' &&
    Array.isArray(cert.potentials) &&
    cert.potentials.length === cert.nodes.length &&
    Array.isArray(cert.arcs) &&
    Number.isSafeInteger(cert.flowValue) &&
    cert.flowValue >= 0 &&
    Number.isSafeInteger(cert.objective60);

  const V = Array.isArray(cert.nodes) ? cert.nodes.length : 0;
  const src = 0;
  const snk = V - 1;

  if (integersOk) {
    for (let v = 0; v < V; v++) {
      if (!Number.isSafeInteger(cert.potentials[v])) {
        integersOk = false;
        break;
      }
    }
  }

  let conservationOk = integersOk;
  let objectiveOk = integersOk;
  let residualArcsChecked = 0;
  let maxViolationBig = 0n;

  if (integersOk) {
    const balance = new Array<bigint>(V).fill(0n);
    let computedObjBig = 0n;

    for (let i = 0; i < cert.arcs.length; i++) {
      const tup = cert.arcs[i];
      if (!Array.isArray(tup) || tup.length !== 5) {
        integersOk = false;
        conservationOk = false;
        objectiveOk = false;
        break;
      }
      const [a, b, cap, cost, flow] = tup;
      if (
        !Number.isSafeInteger(a) ||
        !Number.isSafeInteger(b) ||
        !Number.isSafeInteger(cap) ||
        !Number.isSafeInteger(cost) ||
        !Number.isSafeInteger(flow) ||
        a < 0 ||
        a >= V ||
        b < 0 ||
        b >= V ||
        cap < 0 ||
        cost < 0 ||
        flow < 0 ||
        flow > cap
      ) {
        integersOk = false;
        conservationOk = false;
        objectiveOk = false;
        break;
      }

      if (flow > 0) {
        const fBig = BigInt(flow);
        balance[a] = balance[a]! - fBig;
        balance[b] = balance[b]! + fBig;
        computedObjBig += BigInt(cost) * fBig;
      }

      // All SRC outgoing arcs MUST be saturated (flow === cap)
      if (a === src && flow !== cap) {
        conservationOk = false;
      }

      // Complementary slackness / non-negative reduced cost on every residual arc.
      // Exact integer fast-path when |cost|, |ua|, |ub| < 2^50 (sum bounded < 3*2^50 < 2^52 < MAX_SAFE_INTEGER),
      // falling back to BigInt for larger safe integers (`03` §4.4.5, INV-08).
      const uaNum = cert.potentials[a]!;
      const ubNum = cert.potentials[b]!;
      const SAFE_LIM = 1_125_899_906_842_624; // 2^50
      if (cost < SAFE_LIM && uaNum > -SAFE_LIM && uaNum < SAFE_LIM && ubNum > -SAFE_LIM && ubNum < SAFE_LIM) {
        if (flow < cap) {
          residualArcsChecked++;
          const rcFwd = cost + uaNum - ubNum;
          if (rcFwd < 0) {
            const v = BigInt(-rcFwd);
            if (v > maxViolationBig) maxViolationBig = v;
          }
        }
        if (flow > 0) {
          residualArcsChecked++;
          const rcRev = -cost + ubNum - uaNum;
          if (rcRev < 0) {
            const v = BigInt(-rcRev);
            if (v > maxViolationBig) maxViolationBig = v;
          }
        }
      } else {
        const ua = BigInt(uaNum);
        const ub = BigInt(ubNum);
        const cBig = BigInt(cost);

        if (flow < cap) {
          residualArcsChecked++;
          const rcFwd = cBig + ua - ub;
          if (rcFwd < 0n && -rcFwd > maxViolationBig) {
            maxViolationBig = -rcFwd;
          }
        }
        if (flow > 0) {
          residualArcsChecked++;
          const rcRev = -cBig + ub - ua;
          if (rcRev < 0n && -rcRev > maxViolationBig) {
            maxViolationBig = -rcRev;
          }
        }
      }
    }

    if (integersOk) {
      const flowBig = BigInt(cert.flowValue);
      if (balance[src] !== -flowBig || balance[snk] !== flowBig) {
        conservationOk = false;
      }
      for (let v = 1; v < snk; v++) {
        if (balance[v] !== 0n) {
          conservationOk = false;
          break;
        }
      }
      objectiveOk = computedObjBig === BigInt(cert.objective60);
    }
  }

  // Level 2: Re-derive network from cert.inputs and verify exact match
  let networkOk = false;
  try {
    const rebuilt = buildMcfNetwork(cert.inputs, hashPort);
    if (
      rebuilt.inputDigest === cert.inputDigest &&
      rebuilt.networkDigest === cert.networkDigest &&
      rebuilt.eligibleFaults.length === cert.flowValue &&
      rebuilt.nodes.length === cert.nodes.length &&
      rebuilt.arcs.length === cert.arcs.length
    ) {
      let allMatch = true;
      for (let i = 0; i < rebuilt.nodes.length; i++) {
        if (rebuilt.nodes[i] !== cert.nodes[i]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        for (let i = 0; i < rebuilt.arcs.length; i++) {
          const rArc = rebuilt.arcs[i]!;
          const cArc = cert.arcs[i]!;
          if (
            rArc.from !== cArc[0] ||
            rArc.to !== cArc[1] ||
            rArc.cap !== cArc[2] ||
            rArc.cost !== cArc[3]
          ) {
            allMatch = false;
            break;
          }
        }
      }
      networkOk = allMatch;
    }
  } catch {
    networkOk = false;
  }

  const maxViolation =
    maxViolationBig > BigInt(Number.MAX_SAFE_INTEGER)
      ? Number.MAX_SAFE_INTEGER
      : Number(maxViolationBig);

  const verified =
    integersOk &&
    conservationOk &&
    objectiveOk &&
    networkOk &&
    maxViolation === 0;

  return {
    verified,
    maxViolation,
    residualArcsChecked,
    conservationOk,
    objectiveOk,
    networkOk,
    certSha256,
  };
}
