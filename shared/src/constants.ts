import { AbiCoder, getBytes, isHexString, keccak256, toUtf8Bytes } from 'ethers';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const MIN_BOUNTY_WEI = BigInt('1000000000000000'); // 0.001 ETH (1e15 wei)

/**
 * Canonical ZeroVault v2+ ABI shared across contracts, backend, and frontend.
 */
export const ZEROVAULT_ABI = [
  'function escrows(bytes32) view returns (bytes32 keyHash, bytes32 ipfsHash, address seller, uint48 commitTimestamp, uint48 bountyLockedAt, address vendor, uint48 pauseOffset, uint8 state, uint128 askingPrice, uint128 bountyAmount, bytes buyerPublicKey, bytes encryptedKey)',
  'function getEscrowId(address seller, bytes32 merkleRoot) pure returns (bytes32)',
  'function commitVulnerability(bytes32 merkleRoot, bytes32 keyHash, address vendor, uint256 askingPrice, bytes32 ipfsHash) external returns (bytes32)',
  'function lockBounty(bytes32 escrowId, bytes calldata buyerPublicKey) external payable',
  'function revealAndClaim(bytes32 escrowId, bytes calldata decryptionKey, bytes calldata encryptedKeyForBuyer) external',
  'function triggerDeadMansSwitch(bytes32 escrowId) external',
  'function reclaimBounty(bytes32 escrowId) external',
  'function verifyPartialLeaf(bytes32 merkleRoot, bytes32 leaf, bytes32[] calldata proof) public pure returns (bool)',
  'function isKYCVerified(address) view returns (bool)',
  'function setKYCStatus(address user, bool status) external',
  'function batchSetKYCStatus(address[] calldata users, bool status) external',
  'function pause() external',
  'function unpause() external',
  'function paused() view returns (bool)',
  'function totalPausedTime() view returns (uint256)',
  'function pausedAt() view returns (uint256)',
  'function COMMIT_TIMEOUT() view returns (uint256)',
  'function RECLAIM_TIMEOUT() view returns (uint256)',
  'function getActiveLockElapsed(bytes32) view returns (uint256)',
  'function withdrawRefund() external',
  'function refunds(address) view returns (uint256)',
  'event VulnerabilityCommitted(bytes32 indexed escrowId, bytes32 indexed merkleRoot, address indexed seller, address vendor, bytes32 keyHash, uint256 askingPrice, bytes32 ipfsHash)',
  'event BountyLocked(bytes32 indexed escrowId, address indexed buyer, uint256 amount, bytes buyerPublicKey)',
  'event SettlementConfirmed(bytes32 indexed escrowId, bytes32 keyHash, bytes encryptedKey)',
  'event VaultExpired(bytes32 indexed escrowId)',
  'event BountyReclaimed(bytes32 indexed escrowId)',
  'event KYCStatusUpdated(address indexed user, bool status)',
  'event RefundWithdrawn(address indexed recipient, uint256 amount)',
];

const abiCoder = AbiCoder.defaultAbiCoder();

export function ensureHexPrefix(value: string): string {
  const trimmed = value.trim();
  return /^0x/i.test(trimmed) ? `0x${trimmed.slice(2)}` : `0x${trimmed}`;
}

export function stripHexPrefix(value: string): string {
  const trimmed = value.trim();
  return /^0x/i.test(trimmed) ? trimmed.slice(2) : trimmed;
}

export function normalizeHexKey(key: string): string {
  return stripHexPrefix(key).toLowerCase();
}

/**
 * Computes the keccak256 key commitment matching ZeroVault.sol.
 * 32-byte hex keys are hashed as raw bytes; non-hex keys fall back to UTF-8 bytes.
 */
export function computeKeyHash(key: string): string {
  const cleanKey = normalizeHexKey(key);
  const hex = `0x${cleanKey}`;
  if (isHexString(hex, 32)) {
    return keccak256(getBytes(hex)).toLowerCase();
  }
  return keccak256(toUtf8Bytes(cleanKey)).toLowerCase();
}

/**
 * Verifies a plaintext decryption key against a committed keyHash.
 */
export function verifyKeyHash(decryptionKey: string, expectedKeyHash: string): boolean {
  const cleanKey = normalizeHexKey(decryptionKey);
  const hex = `0x${cleanKey}`;
  const rawByteHash = isHexString(hex, 32) ? keccak256(getBytes(hex)).toLowerCase() : null;
  const utf8Hash = keccak256(toUtf8Bytes(cleanKey)).toLowerCase();
  const normalizedExpected = ensureHexPrefix(expectedKeyHash).toLowerCase();
  return rawByteHash === normalizedExpected || utf8Hash === normalizedExpected;
}

/**
 * Deterministically computes the on-chain escrow ID bound to (seller, merkleRoot),
 * matching `keccak256(abi.encode(seller, merkleRoot))` in ZeroVault.sol.
 */
export function computeEscrowId(sellerAddress: string, merkleRoot: string): string {
  const normalizedSeller = ensureHexPrefix(sellerAddress).toLowerCase();
  const formattedRoot = ensureHexPrefix(merkleRoot).toLowerCase();
  if (!isHexString(normalizedSeller, 20)) {
    throw new Error('Invalid sellerAddress: expected 20-byte hex address');
  }
  if (!isHexString(formattedRoot, 32)) {
    throw new Error('Invalid merkleRoot: expected 32-byte hex string');
  }
  return keccak256(abiCoder.encode(['address', 'bytes32'], [normalizedSeller, formattedRoot])).toLowerCase();
}

/**
 * Formats a Wei decimal string into ETH without requiring full ethers runtime in list views.
 */
export function formatWeiToEth(weiStr?: string | null, fixedDecimals?: number): string {
  if (!weiStr) return fixedDecimals !== undefined ? (0).toFixed(fixedDecimals) : '0';
  try {
    const wei = BigInt(weiStr);
    const divisor = BigInt('1000000000000000000'); // 1e18
    const whole = wei / divisor;
    const remainder = wei % divisor;
    const fracPadded = remainder.toString().padStart(18, '0').replace(/0+$/, '');
    const fullStr = fracPadded ? `${whole.toString()}.${fracPadded}` : whole.toString();

    if (fixedDecimals !== undefined) {
      const num = parseFloat(fullStr);
      if (num > 0 && num < 0.01) {
        return fullStr;
      }
      return num.toFixed(fixedDecimals);
    }
    return fullStr;
  } catch {
    return fixedDecimals !== undefined ? (0).toFixed(fixedDecimals) : '0';
  }
}
