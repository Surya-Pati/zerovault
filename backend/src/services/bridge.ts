import { ethers, Contract, JsonRpcProvider } from 'ethers';
import { ListingStatus, Role } from '@prisma/client';
import { ZEROVAULT_ABI, ZERO_ADDRESS, computeEscrowId } from '@zerovault/shared';
import { migratePayload } from './payloadWorker';
import prisma from '../prisma';

export { ZEROVAULT_ABI };

export interface Web3BridgeConfig {
  rpcUrl?: string;
  contractAddress?: string;
  retryDelayMs?: number;
  maxRetries?: number;
  provider?: ethers.Provider;
}

export const EVENT_STATUS_MAP: Record<string, ListingStatus> = {
  VulnerabilityCommitted: ListingStatus.COMMITTED,
  BountyLocked: ListingStatus.BOUNTY_LOCKED,
  SettlementConfirmed: ListingStatus.SETTLED,
  VaultExpired: ListingStatus.EXPIRED,
  BountyReclaimed: ListingStatus.REFUNDED,
};

/**
 * Core event processing logic that updates Prisma database models
 * on smart contract event emissions with front-running and state-machine protection.
 */
export async function handleContractEvent(
  eventName: string,
  escrowOrMerkleId: string,
  extraData?: any,
  statusOverride?: ListingStatus
): Promise<{ listing: any; escrow: any } | null> {
  const status = statusOverride || EVENT_STATUS_MAP[eventName];
  if (!status) {
    console.warn(`[Web3Bridge] Unhandled event name: ${eventName}`);
    return null;
  }

  const normalizedKey = escrowOrMerkleId.toLowerCase();

  try {
    const listing = await prisma.vulnerabilityListing.findFirst({
      where: {
        OR: [
          { escrow_id: normalizedKey },
          ...(extraData?.merkleRoot ? [{ merkle_root: String(extraData.merkleRoot).toLowerCase() }] : []),
          { merkle_root: normalizedKey },
        ],
      },
      include: {
        escrow: true,
        seller: { select: { id: true, wallet_address: true } },
      },
    });

    if (!listing) {
      console.warn(`[Web3Bridge] No VulnerabilityListing found for escrow/root: ${escrowOrMerkleId}`);
      return null;
    }

    // Anti-front-running check on VulnerabilityCommitted
    if (eventName === 'VulnerabilityCommitted') {
      const expectedSeller = listing.seller?.wallet_address?.toLowerCase();
      const emittedSeller = extraData?.sellerAddress ? String(extraData.sellerAddress).toLowerCase() : null;
      if (expectedSeller && emittedSeller && expectedSeller !== emittedSeller) {
        console.warn(
          `[Web3Bridge] Ignoring front-run VulnerabilityCommitted from ${emittedSeller} (expected seller ${expectedSeller}).`
        );
        return null;
      }

      if (expectedSeller && listing.merkle_root && extraData?.escrowId) {
        const expectedEscrowId = computeEscrowId(expectedSeller, listing.merkle_root);
        if (String(extraData.escrowId).toLowerCase() !== expectedEscrowId) {
          console.warn(`[Web3Bridge] Ignoring VulnerabilityCommitted with mismatched escrowId.`);
          return null;
        }
      }

      if (listing.key_hash && extraData?.keyHash) {
        if (String(extraData.keyHash).toLowerCase() !== listing.key_hash.toLowerCase()) {
          console.warn(`[Web3Bridge] Ignoring VulnerabilityCommitted with mismatched keyHash.`);
          return null;
        }
      }

      if (extraData?.askingPrice !== undefined) {
        if (BigInt(extraData.askingPrice) < BigInt(listing.price_wei || '0')) {
          console.warn(`[Web3Bridge] Ignoring VulnerabilityCommitted with askingPrice below listing price_wei.`);
          return null;
        }
      }

      if (listing.vendor_address && extraData?.vendorAddress) {
        if (String(extraData.vendorAddress).toLowerCase() !== listing.vendor_address.toLowerCase()) {
          console.warn(`[Web3Bridge] Ignoring VulnerabilityCommitted with mismatched designated vendorAddress.`);
          return null;
        }
      }
    }

    // Terminal State Protection: Once SETTLED, EXPIRED, or REFUNDED, a listing cannot be downgraded
    const TERMINAL_STATES: ListingStatus[] = [
      ListingStatus.SETTLED,
      ListingStatus.EXPIRED,
      ListingStatus.REFUNDED,
    ];
    if (TERMINAL_STATES.includes(listing.status)) {
      console.log(
        `[Web3Bridge] Listing ${listing.id} is already in terminal state ${listing.status}. Ignoring ${eventName} event.`
      );
      return { listing, escrow: listing.escrow };
    }

    // Monotonic Progression Guard: Do not revert BOUNTY_LOCKED back to COMMITTED
    if (listing.status === ListingStatus.BOUNTY_LOCKED && status === ListingStatus.COMMITTED) {
      console.log(`[Web3Bridge] Listing ${listing.id} is already BOUNTY_LOCKED. Ignoring ${eventName}.`);
      return { listing, escrow: listing.escrow };
    }

    if (eventName === 'BountyLocked') {
      if (extraData?.amount !== undefined) {
        const lockedAmount = BigInt(extraData.amount);
        const requiredAmount = BigInt(listing.price_wei || '0');
        if (lockedAmount < requiredAmount) {
          console.warn(
            `[Web3Bridge] Underpayment detected for ${escrowOrMerkleId}: paid ${lockedAmount.toString()}, required ${requiredAmount.toString()}. Ignoring event.`
          );
          return null;
        }
      }
      if (
        listing.vendor_address &&
        listing.vendor_address.toLowerCase() !== ZERO_ADDRESS &&
        extraData?.buyerAddress &&
        String(extraData.buyerAddress).toLowerCase() !== listing.vendor_address.toLowerCase()
      ) {
        console.warn(`[Web3Bridge] Ignoring BountyLocked from unauthorized buyer ${extraData.buyerAddress}.`);
        return null;
      }
    }

    // Resolve buyer_id ONLY from real buyer address or designated listing vendor (never arbitrary global BUYER lookup)
    let resolvedBuyerId = listing.escrow?.buyer_id || null;
    const rawBuyer = extraData?.buyerAddress || extraData?.buyer || listing.vendor_address;
    const targetBuyerAddress = rawBuyer ? String(rawBuyer).toLowerCase() : null;

    if (!resolvedBuyerId || (eventName === 'BountyLocked' && (extraData?.buyerAddress || extraData?.buyer))) {
      if (targetBuyerAddress && targetBuyerAddress !== ZERO_ADDRESS) {
        let buyerUser: any = null;
        if (prisma.user?.findUnique) {
          buyerUser = await prisma.user
            .findUnique({ where: { wallet_address: targetBuyerAddress } })
            .catch(() => null);
        }
        if (!buyerUser && prisma.user?.findFirst) {
          buyerUser = await prisma.user
            .findFirst({
              where: { wallet_address: { equals: targetBuyerAddress, mode: 'insensitive' } },
            })
            .catch(() => null);
        }

        if (!buyerUser && prisma.user?.create) {
          const profileName = `Buyer-${targetBuyerAddress.slice(2, 6).toUpperCase()}${targetBuyerAddress.slice(-4).toUpperCase()}`;
          buyerUser = await prisma.user
            .create({
              data: {
                wallet_address: targetBuyerAddress,
                role: Role.BUYER,
                profile_name: profileName,
                verified_buyer: true,
              },
            })
            .catch(async () => {
              return await prisma.user
                .create({
                  data: {
                    wallet_address: targetBuyerAddress,
                    role: Role.BUYER,
                    profile_name: `${profileName}-${Math.floor(1000 + Math.random() * 9000)}`,
                    verified_buyer: true,
                  },
                })
                .catch(() => null);
            });
        }
        resolvedBuyerId = buyerUser?.id || null;
      }
    }

    const updatedListing = await prisma.vulnerabilityListing.update({
      where: { id: listing.id },
      data: {
        status,
        ...(extraData?.ipfsHash ? { ipfs_hash: extraData.ipfsHash } : {}),
        ...(eventName === 'BountyLocked' && !listing.vendor_address && targetBuyerAddress
          ? { vendor_address: targetBuyerAddress }
          : {}),
      },
    });

    const defaultContract = process.env.ZEROVAULT_CONTRACT_ADDRESS || ZERO_ADDRESS;

    let updatedEscrow: any = listing.escrow || null;
    if (resolvedBuyerId) {
      updatedEscrow = await prisma.escrowTransaction.upsert({
        where: { listing_id: listing.id },
        update: {
          status,
          ...(resolvedBuyerId && eventName === 'BountyLocked' ? { buyer_id: resolvedBuyerId } : {}),
          ...(status === ListingStatus.BOUNTY_LOCKED ? { bounty_locked_at: new Date() } : {}),
          ...(extraData?.buyerPublicKey ? { buyer_public_key: extraData.buyerPublicKey } : {}),
          ...(extraData?.encryptedKey ? { encrypted_key: extraData.encryptedKey } : {}),
        },
        create: {
          listing_id: listing.id,
          buyer_id: resolvedBuyerId,
          contract_address: defaultContract,
          status,
          ...(status === ListingStatus.BOUNTY_LOCKED ? { bounty_locked_at: new Date() } : {}),
          ...(extraData?.buyerPublicKey ? { buyer_public_key: extraData.buyerPublicKey } : {}),
          ...(extraData?.encryptedKey ? { encrypted_key: extraData.encryptedKey } : {}),
        },
      });
    }

    console.log(
      `[Web3Bridge] Event ${eventName} processed for listing ${listing.id}. Status set to ${status}`
    );

    if (status === ListingStatus.SETTLED) {
      migratePayload(listing.id).catch((err) => {
        console.warn(`[Web3Bridge] Failed to migrate payload for settled listing ${listing.id}:`, err);
      });
    }

    return { listing: updatedListing, escrow: updatedEscrow };
  } catch (error) {
    console.error(`[Web3Bridge] Error processing event ${eventName} for ${escrowOrMerkleId}:`, error);
    throw error;
  }
}

async function syncKycStatusFromEvent(userAddress: string, status: boolean): Promise<void> {
  const normalized = userAddress.toLowerCase();
  const result = await prisma.user.updateMany({
    where: { wallet_address: normalized },
    data: { verified_buyer: status },
  });
  if (result.count > 0) {
    console.log(`[Web3Bridge] Successfully synced KYC status to DB for ${normalized}`);
  } else {
    console.warn(`[Web3Bridge] Received KYC event but user ${normalized} not found in DB`);
  }
}

export class Web3BridgeService {
  private rpcUrl: string;
  private contractAddress: string;
  private retryDelayMs: number;
  private maxRetries: number;
  private injectedProvider: ethers.Provider | null = null;
  private provider: ethers.Provider | null = null;
  private contract: Contract | null = null;
  private listening: boolean = false;
  private retryCount: number = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(config?: Web3BridgeConfig) {
    this.rpcUrl = config?.rpcUrl || process.env.RPC_URL || 'http://127.0.0.1:8545';
    this.contractAddress =
      config?.contractAddress || process.env.ZEROVAULT_CONTRACT_ADDRESS || '';

    if (!this.contractAddress || this.contractAddress === ZERO_ADDRESS) {
      throw new Error('[Web3Bridge] CRITICAL: ZEROVAULT_CONTRACT_ADDRESS is missing or invalid.');
    }

    this.retryDelayMs = config?.retryDelayMs || 5000;
    this.maxRetries = config?.maxRetries ?? Infinity;
    if (config?.provider) {
      this.injectedProvider = config.provider;
      this.provider = config.provider;
    }
  }

  public isListening(): boolean {
    return this.listening;
  }

  public getRetryCount(): number {
    return this.retryCount;
  }

  public async start(): Promise<void> {
    if (this.listening) {
      console.log('[Web3Bridge] Service is already listening.');
      return;
    }

    try {
      if (!this.provider) {
        if (this.injectedProvider && !(this.injectedProvider as { destroyed?: boolean }).destroyed) {
          this.provider = this.injectedProvider;
        } else {
          const isLocal = this.rpcUrl.includes('127.0.0.1') || this.rpcUrl.includes('localhost');
          const pollingInterval = Number(process.env.RPC_POLLING_INTERVAL_MS || (isLocal ? 1000 : 12000));
          this.provider = new JsonRpcProvider(this.rpcUrl, undefined, {
            polling: true,
            pollingInterval,
          });
        }
      }

      await this.provider.getNetwork();

      const code = await this.provider.getCode(this.contractAddress);
      if (!code || code === '0x' || code === '0x0') {
        console.warn(
          `[Web3Bridge] No contract bytecode found at ${this.contractAddress}. Waiting for deployment/reconciliation.`
        );
        this.handleConnectionFailure();
        return;
      }

      this.contract = new Contract(this.contractAddress, ZEROVAULT_ABI, this.provider);

      await this.reconcileEvents();

      this.attachListeners();
      this.listening = true;
      this.retryCount = 0;
      console.log(`[Web3Bridge] Service connected to ${this.rpcUrl} for contract ${this.contractAddress}`);
    } catch (error) {
      console.error('[Web3Bridge] Failed to connect to RPC or contract:', error);
      this.handleConnectionFailure();
    }
  }

  private async dispatchParsedEvent(eventName: string, args: readonly any[]): Promise<void> {
    if (eventName === 'KYCStatusUpdated') {
      const userAddress = args[0];
      const status = Boolean(args[1]);
      if (userAddress) {
        await syncKycStatusFromEvent(String(userAddress), status);
      }
      return;
    }

    const escrowId = args[0] ? String(args[0]) : null;
    if (!escrowId) return;

    let extraData: any = undefined;
    if (eventName === 'VulnerabilityCommitted') {
      extraData = {
        escrowId,
        merkleRoot: args[1],
        sellerAddress: args[2],
        vendorAddress: args[3],
        keyHash: args[4],
        askingPrice: args[5],
        ipfsHash: args[6],
      };
    } else if (eventName === 'BountyLocked') {
      extraData = {
        buyerAddress: args[1],
        amount: args[2],
        buyerPublicKey: args[3],
      };
    } else if (eventName === 'SettlementConfirmed') {
      extraData = {
        keyHash: args[1],
        encryptedKey: args[2],
      };
    }

    await handleContractEvent(eventName, escrowId, extraData);
  }

  private async reconcileEvents(): Promise<void> {
    if (!this.contract || !this.provider) return;

    try {
      const currentBlock = await this.provider.getBlockNumber();

      let syncState = await prisma.syncState.findUnique({ where: { id: 'singleton' } });
      if (!syncState) {
        syncState = await prisma.syncState.create({
          data: { id: 'singleton', last_processed_block: 0 },
        });
      }

      let lastProcessedBlock = syncState.last_processed_block;
      if (currentBlock < lastProcessedBlock) {
        console.warn(
          `[Web3Bridge] Chain reset detected! currentBlock (${currentBlock}) < lastProcessedBlock (${lastProcessedBlock}). Resetting sync cursor to 0.`
        );
        lastProcessedBlock = 0;
        await prisma.syncState.update({
          where: { id: 'singleton' },
          data: { last_processed_block: 0 },
        });
      }

      const CHUNK_SIZE = Number(process.env.BRIDGE_CHUNK_SIZE || 8);
      let startBlock = lastProcessedBlock + 1;

      const MAX_LOOKBACK_BLOCKS = Number(process.env.MAX_LOOKBACK_BLOCKS || 5000);
      if (currentBlock - startBlock > MAX_LOOKBACK_BLOCKS) {
        console.log(
          `[Web3Bridge] Server was offline for ${currentBlock - startBlock} blocks. Reconciling last ${MAX_LOOKBACK_BLOCKS} blocks.`
        );
        startBlock = Math.max(startBlock, currentBlock - MAX_LOOKBACK_BLOCKS);
      }

      if (startBlock > currentBlock) {
        console.log('[Web3Bridge] Already up to date.');
        return;
      }

      console.log(`[Web3Bridge] Catching up from block ${startBlock} to ${currentBlock} in chunks of ${CHUNK_SIZE}...`);

      let chunksSinceFlush = 0;
      let lastSuccessfulBlock = lastProcessedBlock;

      while (startBlock <= currentBlock) {
        const endBlock = Math.min(startBlock + CHUNK_SIZE - 1, currentBlock);

        try {
          const events = await this.contract.queryFilter('*', startBlock, endBlock);
          if (events.length > 0) {
            console.log(
              `[Web3Bridge] Reconciliation found ${events.length} events between ${startBlock}-${endBlock}`
            );
          }

          for (const event of events) {
            try {
              const log = event as any;
              const eventName = log.fragment?.name || log.eventName || log.name;
              if (!eventName || !log.args) continue;
              await this.dispatchParsedEvent(eventName, log.args);
            } catch {
              // Event already processed or irrelevant
            }
          }

          lastSuccessfulBlock = endBlock;
          chunksSinceFlush++;
          if (events.length > 0 || chunksSinceFlush >= 20 || endBlock === currentBlock) {
            await prisma.syncState.update({
              where: { id: 'singleton' },
              data: { last_processed_block: lastSuccessfulBlock },
            });
            chunksSinceFlush = 0;
          }
        } catch (queryErr) {
          // Do NOT advance sync cursor past failed chunks — abort catchup so next cycle retries them
          console.warn(
            `[Web3Bridge] Failed to query events between ${startBlock}-${endBlock}; halting reconciliation cursor at ${lastSuccessfulBlock}:`,
            queryErr
          );
          break;
        }

        startBlock = endBlock + 1;
      }

      console.log(`[Web3Bridge] Event reconciliation finished at block ${lastSuccessfulBlock}.`);
    } catch (err) {
      console.error('[Web3Bridge] Reconciliation failed (non-fatal, real-time listeners still active):', err);
    }
  }

  private attachListeners(): void {
    if (!this.contract) return;

    this.contract
      .on(
        'VulnerabilityCommitted',
        (escrowId, merkleRoot, seller, vendor, keyHash, askingPrice, ipfsHash) => {
          this.dispatchParsedEvent('VulnerabilityCommitted', [
            escrowId,
            merkleRoot,
            seller,
            vendor,
            keyHash,
            askingPrice,
            ipfsHash,
          ]).catch((err) => console.error('[Web3Bridge] VulnerabilityCommitted handler error:', err));
        }
      )
      .catch(console.error);

    this.contract
      .on('BountyLocked', (escrowId, buyer, amount, buyerPublicKey) => {
        this.dispatchParsedEvent('BountyLocked', [escrowId, buyer, amount, buyerPublicKey]).catch((err) =>
          console.error('[Web3Bridge] BountyLocked handler error:', err)
        );
      })
      .catch(console.error);

    this.contract
      .on('SettlementConfirmed', (escrowId, keyHash, encryptedKey) => {
        this.dispatchParsedEvent('SettlementConfirmed', [escrowId, keyHash, encryptedKey]).catch((err) =>
          console.error('[Web3Bridge] SettlementConfirmed handler error:', err)
        );
      })
      .catch(console.error);

    this.contract
      .on('VaultExpired', (escrowId) => {
        this.dispatchParsedEvent('VaultExpired', [escrowId]).catch((err) =>
          console.error('[Web3Bridge] VaultExpired handler error:', err)
        );
      })
      .catch(console.error);

    this.contract
      .on('BountyReclaimed', (escrowId) => {
        this.dispatchParsedEvent('BountyReclaimed', [escrowId]).catch((err) =>
          console.error('[Web3Bridge] BountyReclaimed handler error:', err)
        );
      })
      .catch(console.error);

    this.contract
      .on('KYCStatusUpdated', (userAddress, status) => {
        this.dispatchParsedEvent('KYCStatusUpdated', [userAddress, status]).catch((err) =>
          console.error('[Web3Bridge] KYCStatusUpdated handler error:', err)
        );
      })
      .catch(console.error);
  }

  public handleConnectionFailure(): void {
    this.listening = false;
    if (this.contract) {
      this.contract.removeAllListeners().catch(console.error);
      this.contract = null;
    }

    if (this.retryCount < this.maxRetries) {
      this.retryCount++;
      const delay = Math.min(this.retryDelayMs * Math.pow(1.5, this.retryCount - 1), 60000);
      console.log(
        `[Web3Bridge] Retrying connection attempt ${this.retryCount}/${this.maxRetries} in ${delay}ms...`
      );

      this.reconnectTimer = setTimeout(() => {
        this.start().catch((err) => {
          console.error('[Web3Bridge] Reconnection attempt failed:', err);
        });
      }, delay);
    } else {
      console.error('[Web3Bridge] Maximum reconnection retries reached. Service stopped.');
    }
  }

  /**
   * Stops event listening and cleans up timers, listeners, and RPC provider.
   */
  public stop(): void {
    this.listening = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.contract) {
      this.contract.removeAllListeners().catch(console.error);
      this.contract = null;
    }
    if (this.provider && typeof (this.provider as any).destroy === 'function') {
      try {
        (this.provider as any).destroy();
      } catch {
        // Ignore provider destroy errors
      }
    }
    this.provider = null;
    console.log('[Web3Bridge] Service stopped.');
  }
}
