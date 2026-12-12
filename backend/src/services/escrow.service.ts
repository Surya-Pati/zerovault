import { Interface, JsonRpcProvider, TransactionReceipt } from 'ethers';
import { ZEROVAULT_ABI, ZERO_ADDRESS, ensureHexPrefix } from '@zerovault/shared';

export const zeroVaultIface = new Interface(ZEROVAULT_ABI);

export const AUTH_USER_SELECT = {
  id: true,
  email: true,
  wallet_address: true,
  role: true,
  verified_buyer: true,
  profile_name: true,
} as const;

export const PUBLIC_USER_SELECT = {
  id: true,
  profile_name: true,
  wallet_address: true,
} as const;

const providerCache = new Map<string, JsonRpcProvider>();

export function getRpcProvider(rpcUrl?: string): JsonRpcProvider {
  const url = rpcUrl || process.env.RPC_URL || 'http://127.0.0.1:8545';
  let provider = providerCache.get(url);
  if (!provider) {
    provider = new JsonRpcProvider(url);
    providerCache.set(url, provider);
  }
  return provider;
}

export function destroyRpcProviders(): void {
  for (const provider of providerCache.values()) {
    try {
      provider.destroy();
    } catch {
      // Ignore cleanup errors
    }
  }
  providerCache.clear();
}

export function getAuthoritativeContractAddress(): string | null {
  return process.env.ZEROVAULT_CONTRACT_ADDRESS || null;
}

export interface VerifyEventOptions {
  txHash: string;
  contractAddress: string;
  eventName:
    | 'VulnerabilityCommitted'
    | 'BountyLocked'
    | 'SettlementConfirmed'
    | 'VaultExpired'
    | 'BountyReclaimed';
  expectedEscrowId?: string | null;
  expectedMerkleRoot?: string | null;
}

export interface VerifiedEventResult {
  ok: true;
  receipt: TransactionReceipt;
  parsedArgs: Record<string, any>;
}

export interface VerifiedEventError {
  ok: false;
  status: number;
  error: string;
}

/**
 * Verifies an on-chain transaction receipt and matching ZeroVault event log
 * against the authoritative ZeroVault contract address.
 */
export async function verifyContractTxEvent(
  opts: VerifyEventOptions
): Promise<VerifiedEventResult | VerifiedEventError> {
  const { txHash, contractAddress, eventName, expectedEscrowId, expectedMerkleRoot } = opts;
  const provider = getRpcProvider();
  const isTest = process.env.NODE_ENV === 'test';
  const backoffs = isTest ? [0] : [0, 250, 500];

  let receipt: TransactionReceipt | null = null;
  for (let i = 0; i < backoffs.length; i++) {
    if (backoffs[i] > 0) {
      await new Promise((r) => setTimeout(r, backoffs[i]));
    }
    receipt = await provider.getTransactionReceipt(txHash).catch(() => null);
    if (receipt) break;
  }

  if (!receipt || receipt.status === 0) {
    return { ok: false, status: 400, error: 'Transaction failed or not found on-chain.' };
  }

  if (!receipt.to || receipt.to.toLowerCase() !== contractAddress.toLowerCase()) {
    return { ok: false, status: 400, error: 'Transaction was not sent to the ZeroVault contract.' };
  }

  if (!receipt.logs || receipt.logs.length === 0) {
    return { ok: false, status: 400, error: 'Transaction did not emit any events.' };
  }

  const normalizedContract = contractAddress.toLowerCase();
  const normExpectedEscrowId = expectedEscrowId ? ensureHexPrefix(expectedEscrowId).toLowerCase() : null;
  const normExpectedRoot = expectedMerkleRoot ? ensureHexPrefix(expectedMerkleRoot).toLowerCase() : null;

  for (const log of receipt.logs) {
    // Reject spoofed logs emitted by unrelated contracts in the same transaction
    if (log.address && log.address.toLowerCase() !== normalizedContract) {
      continue;
    }

    try {
      const parsed = zeroVaultIface.parseLog(log);
      if (!parsed || parsed.name !== eventName) continue;

      const emittedEscrowId = parsed.args.escrowId ? String(parsed.args.escrowId).toLowerCase() : null;
      const emittedRoot = parsed.args.merkleRoot ? String(parsed.args.merkleRoot).toLowerCase() : null;

      const matchesEscrow = normExpectedEscrowId && emittedEscrowId === normExpectedEscrowId;
      const matchesRoot =
        !normExpectedEscrowId &&
        normExpectedRoot &&
        (eventName === 'VulnerabilityCommitted'
          ? emittedRoot === normExpectedRoot
          : emittedEscrowId === normExpectedRoot);
      if (!matchesEscrow && !matchesRoot) continue;

      return {
        ok: true,
        receipt,
        parsedArgs: parsed.args,
      };
    } catch {
      // Ignore logs belonging to other events
    }
  }

  return {
    ok: false,
    status: 400,
    error: `Transaction did not emit ${eventName} for this listing.`,
  };
}

/**
 * Strips unrevealed claims from listing payloads for unauthorized viewers.
 */
export function sanitizeRevealedClaims(claims: unknown): any[] {
  if (!Array.isArray(claims)) return [];
  return claims
    .filter(
      (c: any) =>
        c &&
        (c.revealed === true ||
          c.is_revealed === true ||
          c.public === true ||
          (Array.isArray(c.proof) && c.proof.length > 0))
    )
    .map((c: any) => ({
      key: c.key,
      value: c.value,
      revealed: true,
      ...(c.proof ? { proof: c.proof } : {}),
      ...(c.salt ? { salt: c.salt } : {}),
    }));
}

/**
 * Determines whether the authenticated user is the purchasing/designated buyer for a listing.
 */
export function isListingBuyer(
  user: { id?: string; wallet_address?: string | null } | null | undefined,
  listing: { seller_id?: string; vendor_address?: string | null },
  escrow?: { buyer_id?: string | null; buyer?: { wallet_address?: string | null } | null } | null
): boolean {
  if (!user) return false;
  if (listing.seller_id && user.id && listing.seller_id === user.id) return false;

  const userWallet = user.wallet_address?.toLowerCase();

  // Once an escrow has an explicit paying buyer recorded, do not grant buyer access via listing.vendor_address
  if (escrow?.buyer_id || escrow?.buyer?.wallet_address) {
    if (escrow.buyer_id && user.id && escrow.buyer_id === user.id) {
      return true;
    }
    if (userWallet && escrow.buyer?.wallet_address && escrow.buyer.wallet_address.toLowerCase() === userWallet) {
      return true;
    }
    return false;
  }

  if (!userWallet) return false;

  if (
    listing.vendor_address &&
    listing.vendor_address.toLowerCase() !== ZERO_ADDRESS &&
    listing.vendor_address.toLowerCase() === userWallet
  ) {
    return true;
  }

  return false;
}
