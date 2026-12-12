import { keccak256, toUtf8Bytes, isHexString, AbiCoder, randomBytes, hexlify, concat } from 'ethers';
import { ensureHexPrefix } from '../constants';

export interface DisclosureClaim {
  key: string;
  value: string;
  salt: string; // 0x-prefixed 32-byte hex salt for pre-image dictionary protection (MANDATORY)
  proof?: string[];
  revealed?: boolean;
}

export interface RawDisclosureClaim {
  key: string;
  value: string;
  salt?: string;
  proof?: string[];
  revealed?: boolean;
}

export type DisclosurePayloadInput = (DisclosureClaim | RawDisclosureClaim)[] | Record<string, string>;

export interface MerkleTreeCompat {
  getHexRoot: () => string;
  getHexProof: (leafHash: string, index?: number) => string[];
}

export interface MerkleResult {
  root: string;              // 0x-prefixed 32-byte hex
  leafHashes: string[];      // 0x-prefixed 32-byte hex per leaf
  leaves: DisclosureClaim[]; // Standardized claim leaves with individual salts
  tree: MerkleTreeCompat;    // Lightweight OpenZeppelin-compatible Merkle tree
}

export interface InclusionProof {
  leafIndex: number;
  leafHash: string;
  claim: DisclosureClaim;
  proof: string[];           // 0x-prefixed bytes32 array
}

const abiCoder = AbiCoder.defaultAbiCoder();

function hashSortedPair(a: string, b: string): string {
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();
  return aLower <= bLower
    ? keccak256(concat([aLower, bLower]))
    : keccak256(concat([bLower, aLower]));
}

function buildSortedMerkleLayers(leafHashes: string[]): string[][] {
  const layers: string[][] = [leafHashes.map((h) => ensureHexPrefix(h).toLowerCase())];
  while (layers[layers.length - 1].length > 1) {
    const current = layers[layers.length - 1];
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      if (i + 1 < current.length) {
        next.push(hashSortedPair(current[i], current[i + 1]));
      } else {
        // Odd trailing node promoted unchanged (matches merkletreejs sortPairs: true)
        next.push(current[i]);
      }
    }
    layers.push(next);
  }
  return layers;
}

/**
 * Pure function to compute keccak256 hash for data (string or bytes).
 */
export function keccak256Hash(data: string | Uint8Array): string {
  if (typeof data === 'string') {
    return isHexString(data) ? keccak256(data) : keccak256(toUtf8Bytes(data));
  }
  return keccak256(data);
}

/**
 * Pure function to compute keccak256 hash of a single claim leaf.
 * Uses strict Ethereum ABI encoding: keccak256(abi.encode(key, value, salt)).
 * Enforces mandatory 32-byte (256-bit) salt to prevent dictionary & rainbow table attacks.
 */
export function hashLeaf(key: string, value: string, salt: string): string {
  if (!salt || typeof salt !== 'string') {
    throw new Error('Mandatory salt missing: every disclosure leaf must be salted');
  }
  const formattedSalt = ensureHexPrefix(salt);
  if (!isHexString(formattedSalt, 32)) {
    throw new Error('Invalid salt: must be a 32-byte (256-bit) hex string');
  }
  const encoded = abiCoder.encode(['string', 'string', 'bytes32'], [key, value, formattedSalt]);
  return keccak256(encoded);
}

/**
 * Generates a cryptographically secure 32-byte hex salt for a disclosure claim.
 */
export function generateClaimSalt(): string {
  return hexlify(randomBytes(32));
}

/**
 * Normalizes input payload into an array of DisclosureClaims.
 * Automatically generates cryptographically secure 256-bit salts if not provided.
 */
export function normalizePayload(input: DisclosurePayloadInput): DisclosureClaim[] {
  if (Array.isArray(input)) {
    return input.map((item) => {
      const formattedSalt = item.salt && typeof item.salt === 'string' ? ensureHexPrefix(item.salt) : '';
      const hasValidSalt = Boolean(formattedSalt && isHexString(formattedSalt, 32));
      return {
        key: item.key.trim(),
        value: item.value.trim(),
        salt: hasValidSalt ? formattedSalt : generateClaimSalt(),
        ...(Array.isArray(item.proof) ? { proof: [...item.proof] } : {}),
        ...(item.revealed !== undefined ? { revealed: item.revealed } : {}),
      };
    });
  }
  return Object.entries(input).map(([key, value]) => ({
    key: key.trim(),
    value: value.trim(),
    salt: generateClaimSalt(),
  }));
}

/**
 * Pure function to construct a Merkle tree from a seller's disclosure payload.
 * Root output is bytes32 hex string compatible with Solidity / OpenZeppelin MerkleProof.
 */
export function createMerkleTree(payloadInput: DisclosurePayloadInput): MerkleResult {
  const leaves = normalizePayload(payloadInput);
  if (leaves.length === 0) {
    throw new Error('Payload cannot be empty');
  }

  const leafHashes = leaves.map((claim) => hashLeaf(claim.key, claim.value, claim.salt));
  const layers = buildSortedMerkleLayers(leafHashes);
  const root = layers[layers.length - 1][0];

  const getHexProof = (leafHash: string, index?: number): string[] => {
    let idx = index !== undefined ? index : layers[0].indexOf(ensureHexPrefix(leafHash).toLowerCase());
    if (idx < 0 || idx >= layers[0].length) {
      return [];
    }
    const proof: string[] = [];
    for (let layerIdx = 0; layerIdx < layers.length - 1; layerIdx++) {
      const layer = layers[layerIdx];
      const isRightNode = idx % 2 === 1;
      const pairIdx = isRightNode ? idx - 1 : idx + 1;
      if (pairIdx < layer.length) {
        proof.push(layer[pairIdx]);
      }
      idx = Math.floor(idx / 2);
    }
    return proof;
  };

  return {
    root,
    leafHashes,
    leaves,
    tree: {
      getHexRoot: () => root,
      getHexProof,
    },
  };
}

/**
 * Pure function to extract an inclusion proof for a chosen leaf index.
 * Only reveals the specific claim and its corresponding salt — does NOT reveal all salts upfront.
 */
export function getInclusionProof(merkleResult: MerkleResult, leafIndex: number): InclusionProof {
  if (leafIndex < 0 || leafIndex >= merkleResult.leaves.length) {
    throw new Error(`Invalid leafIndex ${leafIndex}. Valid range: 0 to ${merkleResult.leaves.length - 1}`);
  }

  const rawClaim = merkleResult.leaves[leafIndex];
  const leafHash = merkleResult.leafHashes[leafIndex];
  const proof = merkleResult.tree.getHexProof(leafHash, leafIndex);

  return {
    leafIndex,
    leafHash,
    claim: {
      key: rawClaim.key,
      value: rawClaim.value,
      salt: rawClaim.salt,
    },
    proof,
  };
}

/**
 * Pure function to verify a Merkle inclusion proof against a root.
 * Compatible with OpenZeppelin MerkleProof.verify().
 */
export function verifyProof(root: string, leafHash: string, proof: string[]): boolean {
  if (!root || !leafHash || !Array.isArray(proof)) {
    return false;
  }
  const normalizedRoot = ensureHexPrefix(root).toLowerCase();
  let computed = ensureHexPrefix(leafHash).toLowerCase();
  if (!isHexString(normalizedRoot, 32) || !isHexString(computed, 32)) {
    return false;
  }
  for (const element of proof) {
    if (typeof element !== 'string') return false;
    const normalizedEl = ensureHexPrefix(element).toLowerCase();
    if (!isHexString(normalizedEl, 32)) return false;
    computed = hashSortedPair(computed, normalizedEl);
  }
  return computed === normalizedRoot;
}
