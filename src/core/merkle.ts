/**
 * Domain-Separated Binary Merkle Tree (`02_DATA_STATE_CONCURRENCY.md` §3.5, T-CUS-05).
 *
 * - Leaves: `SHA-256(0x00 || leaf32)` where `leaf32` is the 32-byte digest decoded from lowercase hex.
 * - Internal nodes: `SHA-256(0x01 || L32 || R32)`.
 * - Odd trailing node is promoted UNCHANGED (never duplicated).
 */
import { PURE_HASH_PORT, type HashPort } from './ports';
import { bytesToHex, hexToBytes } from './sha256';

const LEAF_PREFIX = 0x00;
const NODE_PREFIX = 0x01;

function hashLeaf(entryHashHex: string, hashPort: HashPort): Uint8Array {
  const raw = hexToBytes(entryHashHex);
  const buf = new Uint8Array(1 + raw.length);
  buf[0] = LEAF_PREFIX;
  buf.set(raw, 1);
  return hashPort.sha256(buf);
}

function hashNode(left: Uint8Array, right: Uint8Array, hashPort: HashPort): Uint8Array {
  const buf = new Uint8Array(1 + left.length + right.length);
  buf[0] = NODE_PREFIX;
  buf.set(left, 1);
  buf.set(right, 1 + left.length);
  return hashPort.sha256(buf);
}

export interface MerkleProofStep {
  position: 'L' | 'R';
  siblingHex: string;
}

export interface MerkleProof {
  leafIndex: number;
  leafHashHex: string;
  steps: MerkleProofStep[];
  rootHex: string;
}

/**
 * Computes the Merkle root over an ordered array of lowercase-hex SHA-256 leaf hashes.
 * Returns `SHA-256(0x00)` if `leafHashes` is empty.
 */
export function computeMerkleRoot(
  leafHashes: readonly string[],
  hashPort: HashPort = PURE_HASH_PORT,
): string {
  if (leafHashes.length === 0) {
    return bytesToHex(hashPort.sha256(new Uint8Array([LEAF_PREFIX])));
  }

  let level = leafHashes.map((h) => hashLeaf(h, hashPort));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) {
        next.push(hashNode(level[i]!, level[i + 1]!, hashPort));
      } else {
        // Odd node promoted unchanged (`02` §3.5)
        next.push(level[i]!);
      }
    }
    level = next;
  }
  return bytesToHex(level[0]!);
}

export function generateMerkleProof(
  leafHashes: readonly string[],
  leafIndex: number,
  hashPort: HashPort = PURE_HASH_PORT,
): MerkleProof {
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= leafHashes.length) {
    throw new RangeError(`leafIndex ${leafIndex} out of bounds for ${leafHashes.length} leaves`);
  }

  let level = leafHashes.map((h) => hashLeaf(h, hashPort));
  let idx = leafIndex;
  const steps: MerkleProofStep[] = [];

  while (level.length > 1) {
    const isRight = (idx & 1) === 1;
    const siblingIdx = isRight ? idx - 1 : idx + 1;
    if (siblingIdx < level.length) {
      steps.push({
        position: isRight ? 'L' : 'R',
        siblingHex: bytesToHex(level[siblingIdx]!),
      });
    }
    // If siblingIdx === level.length, odd node promoted unchanged -> no proof step needed

    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) {
        next.push(hashNode(level[i]!, level[i + 1]!, hashPort));
      } else {
        next.push(level[i]!);
      }
    }
    level = next;
    idx = idx >>> 1;
  }

  return {
    leafIndex,
    leafHashHex: leafHashes[leafIndex]!,
    steps,
    rootHex: bytesToHex(level[0]!),
  };
}

export function verifyMerkleProof(
  leafHashHex: string,
  steps: readonly MerkleProofStep[],
  expectedRootHex: string,
  hashPort: HashPort = PURE_HASH_PORT,
): boolean {
  let acc = hashLeaf(leafHashHex, hashPort);
  for (const step of steps) {
    const sib = hexToBytes(step.siblingHex);
    acc = step.position === 'L' ? hashNode(sib, acc, hashPort) : hashNode(acc, sib, hashPort);
  }
  return bytesToHex(acc) === expectedRootHex;
}
