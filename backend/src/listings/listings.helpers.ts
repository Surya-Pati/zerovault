import fs from 'fs';
import path from 'path';
import { Contract } from 'ethers';
import { z } from 'zod';
import { MIN_BOUNTY_WEI, ZERO_ADDRESS, ZEROVAULT_ABI } from '@zerovault/shared';
import { PUBLIC_STORAGE_DIR } from '../services/payloadWorker';
import { getRpcProvider, verifyContractTxEvent } from '../services/escrow.service';

export const STORAGE_BASE = path.resolve(path.join(PUBLIC_STORAGE_DIR, '..'));
export const TX_HASH_REGEX = /^0x[a-fA-F0-9]{64}$/;

export const createListingSchema = z.object({
  title: z.string().min(1, 'Title is required').max(200).trim(),
  category: z.string().min(1, 'Category is required').max(100).trim(),
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'], {
    message: 'Severity must be LOW, MEDIUM, HIGH, or CRITICAL',
  }),
  price_wei: z
    .string()
    .min(1, 'Price is required')
    .regex(/^\d+$/, 'price_wei must be a numeric string')
    .refine(
      (val) => {
        try {
          return BigInt(val) >= MIN_BOUNTY_WEI;
        } catch {
          return false;
        }
      },
      { message: 'Asking price must be at least 0.001 ETH (1e15 wei)' }
    ),
  vendor_id: z.string().optional(),
  claims: z.any().optional(),
  ciphertext: z.string().min(1, 'Ciphertext is required'),
  iv: z.string().regex(/^(0x)?[a-fA-F0-9]{24}$/, 'IV must be a 12-byte hex string (24 characters)'),
  keyHash: z
    .string()
    .regex(TX_HASH_REGEX, 'keyHash must be a 32-byte hex hash (0x + 64 characters)')
    .transform((val) => val.toLowerCase()),
  ipfsHash: z
    .string()
    .regex(TX_HASH_REGEX, 'ipfsHash must be a 32-byte hex hash')
    .transform((val) => val.toLowerCase())
    .optional(),
  merkleRoot: z
    .string()
    .regex(TX_HASH_REGEX, 'merkleRoot must be a 32-byte hex hash (0x + 64 characters)')
    .transform((val) => val.toLowerCase()),
});

export const commitListingSchema = z.object({
  tx_hash_commit: z
    .string()
    .regex(TX_HASH_REGEX, 'Invalid tx_hash_commit transaction hash format')
    .optional(),
});

export const fundEscrowSchema = z.object({
  tx_hash_fund: z
    .string()
    .min(1, 'tx_hash_fund is required')
    .regex(TX_HASH_REGEX, 'Invalid transaction hash format'),
});

export const settleEscrowSchema = z.object({
  tx_hash_settle: z
    .string()
    .min(1, 'tx_hash_settle is required')
    .regex(TX_HASH_REGEX, 'Invalid transaction hash format'),
  decryptionKey: z.string().min(1, 'decryptionKey is required'),
  encryptedKey: z.string().optional(),
});

export function sanitizeListingId(id: string): string {
  if (!/^[a-zA-Z0-9\-_]+$/.test(id)) {
    throw new Error('Invalid listing ID format');
  }
  return id;
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export function stripInternalListingFields<T extends Record<string, any>>(
  listing: T
): Omit<T, 'encrypted_payload_uri'> {
  const { encrypted_payload_uri: _uri, ...safe } = listing;
  return safe;
}

export async function verifyCommittedEscrowOnChain(params: {
  txHashCommit?: string;
  contractAddress: string;
  expectedEscrowId: string;
  listing: {
    merkle_root: string;
    key_hash?: string | null;
    price_wei: string;
    vendor_address?: string | null;
    seller?: { wallet_address?: string | null } | null;
  };
}): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const { txHashCommit, contractAddress, expectedEscrowId, listing } = params;
  const expectedSeller = listing.seller?.wallet_address?.toLowerCase() || null;

  if (txHashCommit) {
    const verification = await verifyContractTxEvent({
      txHash: txHashCommit,
      contractAddress,
      eventName: 'VulnerabilityCommitted',
      expectedEscrowId,
      expectedMerkleRoot: listing.merkle_root,
    });
    if (!verification.ok) {
      return verification;
    }

    const args = verification.parsedArgs;
    const emittedSeller = args.seller ? String(args.seller).toLowerCase() : null;
    if (expectedSeller && emittedSeller && emittedSeller !== expectedSeller) {
      return { ok: false, status: 403, error: 'Committed escrow seller does not match listing researcher' };
    }
    if (listing.key_hash && args.keyHash && String(args.keyHash).toLowerCase() !== listing.key_hash.toLowerCase()) {
      return { ok: false, status: 400, error: 'Committed keyHash does not match listing keyHash' };
    }
    if (args.askingPrice !== undefined && BigInt(args.askingPrice) < BigInt(listing.price_wei)) {
      return { ok: false, status: 400, error: 'Committed askingPrice is below listing price_wei' };
    }
    if (
      listing.vendor_address &&
      listing.vendor_address.toLowerCase() !== ZERO_ADDRESS &&
      args.vendor &&
      String(args.vendor).toLowerCase() !== listing.vendor_address.toLowerCase()
    ) {
      return { ok: false, status: 400, error: 'Committed vendor does not match designated buyer' };
    }
    return { ok: true };
  }

  try {
    const contract = new Contract(contractAddress, ZEROVAULT_ABI, getRpcProvider());
    const escrow = await contract.escrows(expectedEscrowId);
    const state = Number(escrow?.state ?? 0);
    if (state < 1) {
      return { ok: false, status: 400, error: 'On-chain escrow has not been committed yet' };
    }
    const onChainSeller = escrow.seller ? String(escrow.seller).toLowerCase() : null;
    if (expectedSeller && onChainSeller !== expectedSeller) {
      return { ok: false, status: 403, error: 'On-chain escrow seller does not match listing researcher' };
    }
    if (listing.key_hash && String(escrow.keyHash || '').toLowerCase() !== listing.key_hash.toLowerCase()) {
      return { ok: false, status: 400, error: 'On-chain escrow keyHash does not match listing keyHash' };
    }
    if (escrow.askingPrice !== undefined && BigInt(escrow.askingPrice) < BigInt(listing.price_wei)) {
      return { ok: false, status: 400, error: 'On-chain escrow askingPrice is below listing price_wei' };
    }
    if (
      listing.vendor_address &&
      listing.vendor_address.toLowerCase() !== ZERO_ADDRESS &&
      String(escrow.vendor || '').toLowerCase() !== listing.vendor_address.toLowerCase()
    ) {
      return { ok: false, status: 400, error: 'On-chain escrow vendor does not match designated buyer' };
    }
    return { ok: true };
  } catch {
    return { ok: false, status: 400, error: 'Failed to verify commitment state on-chain; provide tx_hash_commit' };
  }
}
