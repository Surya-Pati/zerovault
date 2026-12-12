import { Request, Response } from 'express';
import { ListingStatus } from '@prisma/client';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ZERO_ADDRESS, computeEscrowId, verifyKeyHash } from '@zerovault/shared';
import prisma from '../prisma';
import {
  migratePayload,
  ensureStorageDirectories,
  PUBLIC_STORAGE_DIR,
  PRIVATE_STORAGE_DIR,
} from '../services/payloadWorker';
import {
  PUBLIC_USER_SELECT,
  getAuthoritativeContractAddress,
  verifyContractTxEvent,
  sanitizeRevealedClaims,
  isListingBuyer,
} from '../services/escrow.service';
import {
  STORAGE_BASE,
  TX_HASH_REGEX,
  createListingSchema,
  commitListingSchema,
  fundEscrowSchema,
  settleEscrowSchema,
  sanitizeListingId,
  fileExists,
  stripInternalListingFields,
  verifyCommittedEscrowOnChain,
} from './listings.helpers';

// ─── Create Listing ─────────────────────────────────────────────────
export const createListing = async (req: Request, res: Response) => {
  const parseResult = createListingSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'Validation failed',
      details: parseResult.error.flatten().fieldErrors,
    });
  }

  const { title, category, severity, price_wei, vendor_id, claims, ciphertext, iv, keyHash, ipfsHash, merkleRoot } =
    parseResult.data;
  const user = (req as any).user;
  if (!user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    let vendor_address: string | undefined;
    if (vendor_id) {
      const vendorUser = await prisma.user.findUnique({
        where: { id: vendor_id },
        select: { id: true, wallet_address: true },
      });
      if (!vendorUser || !vendorUser.wallet_address) {
        return res.status(404).json({ error: 'Specified buyer/vendor account not found' });
      }
      vendor_address = vendorUser.wallet_address.toLowerCase();
    }

    const escrow_id = user.wallet_address ? computeEscrowId(user.wallet_address, merkleRoot) : undefined;
    const pregeneratedId = crypto.randomUUID();
    const filename = `${pregeneratedId}.enc`;
    const publicUri = `storage/public/${filename}`;

    ensureStorageDirectories();
    const payloadFilePath = path.join(PUBLIC_STORAGE_DIR, filename);
    const storedData = JSON.stringify({ ciphertext, iv });
    await fs.promises.writeFile(payloadFilePath, storedData, 'utf8');

    try {
      const listing = await prisma.vulnerabilityListing.create({
        data: {
          id: pregeneratedId,
          seller_id: user.id,
          title,
          category,
          severity,
          price_wei,
          vendor_address,
          claims: claims || [],
          merkle_root: merkleRoot,
          ...(escrow_id ? { escrow_id } : {}),
          key_hash: keyHash,
          ...(ipfsHash ? { ipfs_hash: ipfsHash } : {}),
          encrypted_payload_uri: publicUri,
          status: ListingStatus.CREATED,
        },
      });

      return res.status(201).json({ success: true, listing: stripInternalListingFields(listing) });
    } catch (dbErr: any) {
      await fs.promises.unlink(payloadFilePath).catch(() => {});
      if (dbErr?.code === 'P2002') {
        return res.status(409).json({ error: 'A listing with this Merkle root already exists' });
      }
      throw dbErr;
    }
  } catch (error) {
    console.error('[Listings] Error creating listing:', error);
    return res.status(500).json({ error: 'Failed to create listing' });
  }
};

// ─── Get All Listings (Public Marketplace Summary) ──────────────────
export const getListings = async (req: Request, res: Response) => {
  try {
    const rawPage = Number(req.query.page ?? 1);
    const rawLimit = Number(req.query.limit ?? 50);
    const page = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage)) : 1;
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 50;
    const skip = (page - 1) * limit;

    const [listings, total] = await Promise.all([
      prisma.vulnerabilityListing.findMany({
        skip,
        take: limit,
        orderBy: { created_at: 'desc' },
        select: {
          id: true,
          title: true,
          category: true,
          severity: true,
          merkle_root: true,
          escrow_id: true,
          price_wei: true,
          status: true,
          vendor_address: true,
          created_at: true,
          seller: { select: PUBLIC_USER_SELECT },
          escrow: {
            select: {
              status: true,
              bounty_locked_at: true,
            },
          },
        },
      }),
      prisma.vulnerabilityListing.count(),
    ]);

    return res.json({
      listings,
      pagination: { page, limit, total },
    });
  } catch {
    return res.status(500).json({ error: 'Failed to fetch listings' });
  }
};

// ─── Get Listing By ID ──────────────────────────────────────────────
export const getListingById = async (req: Request, res: Response) => {
  const { id } = req.params;
  const user = (req as any).user;

  try {
    const listing = await prisma.vulnerabilityListing.findUnique({
      where: { id },
      select: {
        id: true,
        seller_id: true,
        title: true,
        category: true,
        severity: true,
        merkle_root: true,
        escrow_id: true,
        price_wei: true,
        status: true,
        ipfs_hash: true,
        key_hash: true,
        vendor_address: true,
        claims: true,
        created_at: true,
        seller: { select: PUBLIC_USER_SELECT },
        escrow: {
          select: {
            id: true,
            buyer_id: true,
            status: true,
            bounty_locked_at: true,
            buyer_public_key: true,
            encrypted_key: true,
            decryption_key: true,
            buyer: { select: { wallet_address: true, profile_name: true } },
          },
        },
      },
    });

    if (!listing) {
      return res.status(404).json({ error: 'Listing not found' });
    }

    const isBuyer = isListingBuyer(user, listing, listing.escrow);
    const isSeller = Boolean(user && listing.seller_id === user.id);
    const isAdmin = Boolean(user && user.role === 'ADMIN');
    const isSettledBuyer = isBuyer && listing.status === ListingStatus.SETTLED;
    const canViewAllClaims = isSeller || isAdmin || isSettledBuyer;

    const sanitizedEscrow = listing.escrow
      ? {
          id: listing.escrow.id,
          buyer_id: listing.escrow.buyer_id,
          status: listing.escrow.status,
          bounty_locked_at: listing.escrow.bounty_locked_at,
          buyer_public_key: listing.escrow.buyer_public_key,
          encrypted_key: listing.escrow.encrypted_key,
          buyer: listing.escrow.buyer,
          decryption_key: isSettledBuyer || isSeller || isAdmin ? listing.escrow.decryption_key : null,
        }
      : null;

    const sanitizedSeller = listing.seller
      ? {
          id: listing.seller.id,
          profile_name: listing.seller.profile_name,
          wallet_address: listing.seller.wallet_address,
        }
      : null;

    const { encrypted_payload_uri: _uri, ...listingWithoutUri } = listing as any;

    const sanitizedListing = {
      ...listingWithoutUri,
      seller: sanitizedSeller,
      escrow: sanitizedEscrow,
      claims: canViewAllClaims ? listing.claims : sanitizeRevealedClaims(listing.claims),
    };

    return res.json({ listing: sanitizedListing });
  } catch {
    return res.status(500).json({ error: 'Failed to retrieve listing' });
  }
};

// ─── Commit Escrow Listing ──────────────────────────────────────────
export const commitListing = async (req: Request, res: Response) => {
  const { id } = req.params;
  const user = (req as any).user;

  const parseResult = commitListingSchema.safeParse(req.body || {});
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'Validation failed',
      details: parseResult.error.flatten().fieldErrors,
    });
  }

  const contractAddr = getAuthoritativeContractAddress();
  if (!contractAddr) {
    return res.status(500).json({ error: 'Server misconfiguration: ZEROVAULT_CONTRACT_ADDRESS not set' });
  }

  try {
    const listing = await prisma.vulnerabilityListing.findUnique({
      where: { id },
      include: { seller: { select: { wallet_address: true } } },
    });
    if (!listing) {
      return res.status(404).json({ error: 'Listing not found' });
    }

    if (listing.seller_id !== user.id && user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Unauthorized: Only the seller or an admin can commit this listing.' });
    }

    if (listing.status === ListingStatus.COMMITTED) {
      return res.json({ success: true, listing: stripInternalListingFields(listing) });
    }

    if (listing.status !== ListingStatus.CREATED) {
      return res.status(400).json({
        error: `Cannot commit listing in status ${listing.status}`,
      });
    }

    const { tx_hash_commit } = parseResult.data;
    const expectedEscrowId =
      listing.escrow_id ||
      (listing.seller?.wallet_address
        ? computeEscrowId(listing.seller.wallet_address, listing.merkle_root)
        : listing.merkle_root);

    const verification = await verifyCommittedEscrowOnChain({
      txHashCommit: tx_hash_commit,
      contractAddress: contractAddr,
      expectedEscrowId,
      listing,
    });

    if (!verification.ok) {
      return res.status(verification.status).json({ error: verification.error });
    }

    const updated = await prisma.vulnerabilityListing.update({
      where: { id },
      data: { status: ListingStatus.COMMITTED },
    });

    console.log(`[Listings] Listing ${id} (${listing.title}) status set to COMMITTED in database.`);
    return res.json({ success: true, listing: stripInternalListingFields(updated) });
  } catch (error) {
    console.error('[Listings] Error committing listing:', error);
    return res.status(500).json({ error: 'Failed to commit listing' });
  }
};

// ─── Fund Escrow ────────────────────────────────────────────────────
export const fundEscrow = async (req: Request, res: Response) => {
  const { id } = req.params;
  const user = (req as any).user;

  if (user.role !== 'BUYER' && user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Only buyers or administrators can fund escrows' });
  }
  if (user.role === 'BUYER' && !user.verified_buyer) {
    return res.status(403).json({ error: 'Only admin-verified buyers can fund escrows' });
  }

  const parseResult = fundEscrowSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'Validation failed',
      details: parseResult.error.flatten().fieldErrors,
    });
  }

  const { tx_hash_fund } = parseResult.data;
  const contractAddr = getAuthoritativeContractAddress();
  if (!contractAddr) {
    return res.status(500).json({ error: 'Server misconfiguration: ZEROVAULT_CONTRACT_ADDRESS not set' });
  }

  try {
    const listing = await prisma.vulnerabilityListing.findUnique({
      where: { id },
      include: {
        escrow: true,
        seller: { select: { wallet_address: true } },
      },
    });
    if (!listing) {
      return res.status(404).json({ error: 'Listing not found' });
    }

    if (listing.seller_id === user.id) {
      return res.status(403).json({ error: 'Cannot fund your own listing' });
    }

    const canBackfillBridgeLocked =
      listing.status === ListingStatus.BOUNTY_LOCKED &&
      listing.escrow?.buyer_id === user.id &&
      !listing.escrow?.tx_hash_fund;

    if (
      listing.status !== ListingStatus.CREATED &&
      listing.status !== ListingStatus.COMMITTED &&
      !canBackfillBridgeLocked
    ) {
      if (
        listing.status === ListingStatus.BOUNTY_LOCKED &&
        listing.escrow?.buyer_id === user.id &&
        listing.escrow?.tx_hash_fund === tx_hash_fund
      ) {
        return res.json({
          success: true,
          listing: stripInternalListingFields(listing),
          escrow: listing.escrow,
        });
      }
      return res.status(400).json({
        error: `Cannot fund listing in status ${listing.status}`,
      });
    }

    const expectedEscrowId =
      listing.escrow_id ||
      (listing.seller?.wallet_address
        ? computeEscrowId(listing.seller.wallet_address, listing.merkle_root)
        : listing.merkle_root);

    const verification = await verifyContractTxEvent({
      txHash: tx_hash_fund,
      contractAddress: contractAddr,
      eventName: 'BountyLocked',
      expectedEscrowId,
      expectedMerkleRoot: listing.merkle_root,
    });

    if (!verification.ok) {
      return res.status(verification.status).json({ error: verification.error });
    }

    const paidAmount = BigInt(verification.parsedArgs.amount ?? 0);
    if (paidAmount < BigInt(listing.price_wei)) {
      return res.status(400).json({
        error: `Underpayment: Required ${listing.price_wei} WEI but transaction only locked ${paidAmount.toString()} WEI`,
      });
    }

    const emittedBuyer =
      verification.parsedArgs.buyer &&
      typeof verification.parsedArgs.buyer === 'string' &&
      verification.parsedArgs.buyer.toLowerCase() !== ZERO_ADDRESS
        ? verification.parsedArgs.buyer.toLowerCase()
        : null;

    if (emittedBuyer && user.wallet_address && emittedBuyer !== user.wallet_address.toLowerCase()) {
      return res.status(403).json({
        error: 'Transaction buyer address does not match authenticated wallet',
      });
    }

    if (
      listing.vendor_address &&
      listing.vendor_address.toLowerCase() !== ZERO_ADDRESS &&
      user.wallet_address &&
      listing.vendor_address.toLowerCase() !== user.wallet_address.toLowerCase()
    ) {
      return res.status(403).json({ error: 'Only the designated buyer/vendor can fund this listing' });
    }

    const capturedBuyerPublicKey =
      verification.parsedArgs.buyerPublicKey &&
      typeof verification.parsedArgs.buyerPublicKey === 'string' &&
      verification.parsedArgs.buyerPublicKey !== '0x'
        ? verification.parsedArgs.buyerPublicKey
        : null;

    const buyerWallet = (user.wallet_address || emittedBuyer || '').toLowerCase() || null;

    const [updatedListing, escrow] = await prisma.$transaction([
      prisma.vulnerabilityListing.update({
        where: { id },
        data: {
          status: ListingStatus.BOUNTY_LOCKED,
          ...(!listing.vendor_address && buyerWallet ? { vendor_address: buyerWallet } : {}),
        },
      }),
      prisma.escrowTransaction.upsert({
        where: { listing_id: id },
        update: {
          tx_hash_fund,
          buyer_id: user.id,
          status: ListingStatus.BOUNTY_LOCKED,
          bounty_locked_at: new Date(),
          contract_address: contractAddr,
          ...(capturedBuyerPublicKey ? { buyer_public_key: capturedBuyerPublicKey } : {}),
        },
        create: {
          listing_id: id,
          buyer_id: user.id,
          contract_address: contractAddr,
          tx_hash_fund,
          status: ListingStatus.BOUNTY_LOCKED,
          bounty_locked_at: new Date(),
          ...(capturedBuyerPublicKey ? { buyer_public_key: capturedBuyerPublicKey } : {}),
        },
      }),
    ]);

    return res.json({ success: true, listing: stripInternalListingFields(updatedListing), escrow });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ error: 'Transaction hash has already been used for an escrow' });
    }
    console.error('[Listings] Error funding escrow:', error);
    return res.status(500).json({ error: 'Failed to fund escrow' });
  }
};

// ─── Expire Escrow (Dead Man's Switch) ──────────────────────────────
export const expireEscrow = async (req: Request, res: Response) => {
  const { id } = req.params;
  const user = (req as any).user;

  const tx_hash_expire = req.body?.tx_hash_expire;
  if (!tx_hash_expire || !TX_HASH_REGEX.test(tx_hash_expire)) {
    return res.status(400).json({ error: 'Valid tx_hash_expire is required' });
  }

  const contractAddr = getAuthoritativeContractAddress();
  if (!contractAddr) {
    return res.status(500).json({ error: 'Server misconfiguration: ZEROVAULT_CONTRACT_ADDRESS not set' });
  }

  try {
    const listing = await prisma.vulnerabilityListing.findUnique({
      where: { id },
      include: { seller: { select: { wallet_address: true } } },
    });
    if (!listing) return res.status(404).json({ error: 'Listing not found' });
    if (listing.seller_id !== user.id && user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only the seller can expire the listing' });
    }
    if (listing.status !== ListingStatus.CREATED && listing.status !== ListingStatus.COMMITTED) {
      return res.status(400).json({ error: `Cannot expire listing in status ${listing.status}` });
    }

    const expectedEscrowId =
      listing.escrow_id ||
      (listing.seller?.wallet_address
        ? computeEscrowId(listing.seller.wallet_address, listing.merkle_root)
        : listing.merkle_root);

    const verification = await verifyContractTxEvent({
      txHash: tx_hash_expire,
      contractAddress: contractAddr,
      eventName: 'VaultExpired',
      expectedEscrowId,
      expectedMerkleRoot: listing.merkle_root,
    });

    if (!verification.ok) {
      return res.status(verification.status).json({ error: verification.error });
    }

    const updatedListing = await prisma.$transaction(async (tx) => {
      const updated = await tx.vulnerabilityListing.update({
        where: { id },
        data: { status: ListingStatus.EXPIRED },
      });
      await tx.escrowTransaction.updateMany({
        where: { listing_id: id },
        data: { status: ListingStatus.EXPIRED },
      });
      return updated;
    });

    return res.json({ success: true, listing: stripInternalListingFields(updatedListing) });
  } catch (error: any) {
    console.error('[Listings] Expire escrow error:', error.message);
    return res.status(500).json({ error: 'Failed to expire escrow' });
  }
};

// ─── Reclaim Escrow ─────────────────────────────────────────────────
export const reclaimEscrow = async (req: Request, res: Response) => {
  const { id } = req.params;
  const user = (req as any).user;

  const tx_hash_reclaim = req.body?.tx_hash_reclaim;
  if (!tx_hash_reclaim || !TX_HASH_REGEX.test(tx_hash_reclaim)) {
    return res.status(400).json({ error: 'Valid tx_hash_reclaim is required' });
  }

  const contractAddr = getAuthoritativeContractAddress();
  if (!contractAddr) {
    return res.status(500).json({ error: 'Server misconfiguration: ZEROVAULT_CONTRACT_ADDRESS not set' });
  }

  try {
    const listing = await prisma.vulnerabilityListing.findUnique({
      where: { id },
      include: {
        escrow: { include: { buyer: { select: { wallet_address: true } } } },
        seller: { select: { wallet_address: true } },
      },
    });
    if (!listing) return res.status(404).json({ error: 'Listing not found' });

    const isBuyer = isListingBuyer(user, listing, listing.escrow);
    if (!isBuyer && user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only the buyer/vendor or an administrator can reclaim the bounty' });
    }

    if (listing.status !== ListingStatus.BOUNTY_LOCKED) {
      return res.status(400).json({ error: `Cannot reclaim listing in status ${listing.status}` });
    }

    const expectedEscrowId =
      listing.escrow_id ||
      (listing.seller?.wallet_address
        ? computeEscrowId(listing.seller.wallet_address, listing.merkle_root)
        : listing.merkle_root);

    const verification = await verifyContractTxEvent({
      txHash: tx_hash_reclaim,
      contractAddress: contractAddr,
      eventName: 'BountyReclaimed',
      expectedEscrowId,
      expectedMerkleRoot: listing.merkle_root,
    });

    if (!verification.ok) {
      return res.status(verification.status).json({ error: verification.error });
    }

    const [updatedListing] = await prisma.$transaction([
      prisma.vulnerabilityListing.update({
        where: { id },
        data: { status: ListingStatus.REFUNDED },
      }),
      prisma.escrowTransaction.upsert({
        where: { listing_id: id },
        update: { status: ListingStatus.REFUNDED },
        create: {
          listing_id: id,
          buyer_id: listing.escrow?.buyer_id || user.id,
          contract_address: contractAddr,
          status: ListingStatus.REFUNDED,
        },
      }),
    ]);

    return res.json({ success: true, listing: stripInternalListingFields(updatedListing) });
  } catch (error: any) {
    console.error('[Listings] Reclaim escrow error:', error.message);
    return res.status(500).json({ error: 'Failed to reclaim escrow' });
  }
};

// ─── Settle Escrow ──────────────────────────────────────────────────
export const settleEscrow = async (req: Request, res: Response) => {
  const { id } = req.params;
  const user = (req as any).user;

  const parseResult = settleEscrowSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'Validation failed',
      details: parseResult.error.flatten().fieldErrors,
    });
  }

  const { tx_hash_settle, decryptionKey, encryptedKey } = parseResult.data;
  const contractAddr = getAuthoritativeContractAddress();
  if (!contractAddr) {
    return res.status(500).json({ error: 'Server misconfiguration: ZEROVAULT_CONTRACT_ADDRESS not set' });
  }

  try {
    const listing = await prisma.vulnerabilityListing.findUnique({
      where: { id },
      include: {
        escrow: true,
        seller: { select: { wallet_address: true } },
      },
    });
    if (!listing) {
      return res.status(404).json({ error: 'Listing not found' });
    }

    if (listing.seller_id !== user.id) {
      return res.status(403).json({ error: 'Only the listing seller can settle' });
    }

    if (listing.key_hash && !verifyKeyHash(decryptionKey, listing.key_hash)) {
      return res.status(400).json({ error: 'Decryption key does not match committed key hash' });
    }

    const canBackfillSettled =
      listing.status === ListingStatus.SETTLED &&
      Boolean(listing.escrow) &&
      (!listing.escrow?.tx_hash_settle ||
        !listing.escrow?.decryption_key ||
        listing.escrow.tx_hash_settle === tx_hash_settle);

    if (
      canBackfillSettled &&
      listing.escrow?.tx_hash_settle === tx_hash_settle &&
      listing.escrow?.decryption_key
    ) {
      return res.json({
        success: true,
        listing: stripInternalListingFields(listing),
        decryptionKey: listing.escrow.decryption_key,
      });
    }

    if (!listing.escrow || (listing.status !== ListingStatus.BOUNTY_LOCKED && !canBackfillSettled)) {
      return res.status(400).json({ error: 'Cannot settle: escrow must be in BOUNTY_LOCKED state.' });
    }

    const expectedEscrowId =
      listing.escrow_id ||
      (listing.seller?.wallet_address
        ? computeEscrowId(listing.seller.wallet_address, listing.merkle_root)
        : listing.merkle_root);

    const verification = await verifyContractTxEvent({
      txHash: tx_hash_settle,
      contractAddress: contractAddr,
      eventName: 'SettlementConfirmed',
      expectedEscrowId,
      expectedMerkleRoot: listing.merkle_root,
    });

    if (!verification.ok) {
      return res.status(verification.status).json({ error: verification.error });
    }

    const emittedEncryptedKey =
      verification.parsedArgs.encryptedKey && typeof verification.parsedArgs.encryptedKey === 'string'
        ? verification.parsedArgs.encryptedKey
        : encryptedKey;

    const [updatedListing] = await prisma.$transaction([
      prisma.vulnerabilityListing.update({
        where: { id },
        data: { status: ListingStatus.SETTLED },
      }),
      prisma.escrowTransaction.update({
        where: { listing_id: id },
        data: {
          tx_hash_settle,
          decryption_key: decryptionKey,
          ...(emittedEncryptedKey ? { encrypted_key: emittedEncryptedKey } : {}),
          status: ListingStatus.SETTLED,
        },
      }),
    ]);

    migratePayload(id).catch((err) =>
      console.error('[Listings] Immediate payload migration error:', err)
    );

    return res.json({ success: true, listing: stripInternalListingFields(updatedListing), decryptionKey });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ error: 'Settlement transaction hash already recorded' });
    }
    console.error('[Listings] Error settling escrow:', error);
    return res.status(500).json({ error: 'Failed to settle escrow' });
  }
};

// ─── Download Payload ───────────────────────────────────────────────
export const downloadPayload = async (req: Request, res: Response) => {
  const user = (req as any).user;
  const listingId = req.params.id;

  try {
    sanitizeListingId(listingId);
  } catch {
    return res.status(400).json({ error: 'Invalid listing ID' });
  }

  try {
    const listing = await prisma.vulnerabilityListing.findUnique({
      where: { id: listingId },
      select: {
        id: true,
        seller_id: true,
        status: true,
        vendor_address: true,
        encrypted_payload_uri: true,
        escrow: {
          select: {
            buyer_id: true,
            buyer: { select: { wallet_address: true } },
          },
        },
      },
    });

    if (!listing) {
      return res.status(404).json({ error: 'Listing not found' });
    }

    if (listing.status !== ListingStatus.SETTLED) {
      return res.status(403).json({
        error: 'Payload is only accessible after settlement is complete',
      });
    }

    const isSeller = listing.seller_id === user.id;
    const isPurchasingBuyer = isListingBuyer(user, listing, listing.escrow);
    const isAdmin = user.role === 'ADMIN';

    if (!isPurchasingBuyer && !isSeller && !isAdmin) {
      return res.status(403).json({
        error: 'Only the purchasing buyer or listing seller can download the payload',
      });
    }

    const filename = `${listingId}.enc`;
    let payloadFilePath: string | null = null;
    const safeStoragePrefix = STORAGE_BASE.endsWith(path.sep) ? STORAGE_BASE : `${STORAGE_BASE}${path.sep}`;

    // Prefer private storage first: migratePayload atomically writes here before unlinking public storage.
    const privateCandidate = path.join(PRIVATE_STORAGE_DIR, filename);
    if (await fileExists(privateCandidate)) {
      payloadFilePath = path.resolve(privateCandidate);
    }

    if (!payloadFilePath && listing.encrypted_payload_uri && (await fileExists(listing.encrypted_payload_uri))) {
      const resolved = path.resolve(listing.encrypted_payload_uri);
      if (resolved.startsWith(safeStoragePrefix)) {
        payloadFilePath = resolved;
      }
    }

    if (!payloadFilePath) {
      const publicCandidate = path.join(PUBLIC_STORAGE_DIR, filename);
      if (await fileExists(publicCandidate)) {
        payloadFilePath = path.resolve(publicCandidate);
      }
    }

    if (!payloadFilePath || !(await fileExists(payloadFilePath))) {
      return res.status(404).json({ error: 'Payload file not found' });
    }

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.sendFile(payloadFilePath);
  } catch {
    console.error('[Listings] Error retrieving payload');
    return res.status(500).json({ error: 'Internal server error' });
  }
};
