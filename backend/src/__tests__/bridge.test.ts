process.env.JWT_SECRET = process.env.JWT_SECRET || 'supersecret_change_me_in_prod_test_min_32_chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'csrfsecret_min16chars';
process.env.ZEROVAULT_CONTRACT_ADDRESS =
  process.env.ZEROVAULT_CONTRACT_ADDRESS || '0xd99501e8a7CE41fFb1DdEF4ca288B57Cf9966091';

import { ListingStatus } from '@prisma/client';
import { computeEscrowId } from '@zerovault/shared';

const MERKLE_ROOT = '0x' + '11'.repeat(32);
const KEY_HASH = '0x' + '22'.repeat(32);
const SELLER_WALLET = '0x1111111111111111111111111111111111111111';
const BUYER_WALLET = '0x2222222222222222222222222222222222222222';
const ESCROW_ID = computeEscrowId(SELLER_WALLET, MERKLE_ROOT);

const mockPrisma: any = {
  user: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
  },
  vulnerabilityListing: {
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  escrowTransaction: {
    upsert: jest.fn(),
  },
  syncState: {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
};

jest.mock('../prisma', () => ({
  __esModule: true,
  default: mockPrisma,
}));

jest.mock('../services/payloadWorker', () => ({
  migratePayload: jest.fn().mockResolvedValue(true),
}));

const mockQueryFilter = jest.fn();
const mockOnHandlers: Record<string, (...args: any[]) => void> = {};
const mockRemoveAllListeners = jest.fn().mockResolvedValue(undefined);

jest.mock('ethers', () => {
  const actual = jest.requireActual('ethers');
  return {
    ...actual,
    Contract: jest.fn().mockImplementation(() => ({
      queryFilter: mockQueryFilter,
      on: jest.fn().mockImplementation((event: string, cb: (...args: any[]) => void) => {
        mockOnHandlers[event] = cb;
        return Promise.resolve();
      }),
      removeAllListeners: mockRemoveAllListeners,
    })),
  };
});

import { handleContractEvent, Web3BridgeService } from '../services/bridge';

describe('Web3BridgeService & Event Reconciliation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.keys(mockOnHandlers).forEach((k) => delete mockOnHandlers[k]);
    mockPrisma.vulnerabilityListing.update.mockImplementation(({ where, data }: any) =>
      Promise.resolve({ id: where.id, ...data })
    );
    mockPrisma.escrowTransaction.upsert.mockImplementation(({ create, update }: any) =>
      Promise.resolve({ ...create, ...update })
    );
  });

  it('rejects construction when contractAddress is missing or zero', () => {
    const prevAddr = process.env.ZEROVAULT_CONTRACT_ADDRESS;
    delete process.env.ZEROVAULT_CONTRACT_ADDRESS;
    try {
      expect(
        () => new Web3BridgeService({ contractAddress: '0x0000000000000000000000000000000000000000' })
      ).toThrow(/ZEROVAULT_CONTRACT_ADDRESS/);
    } finally {
      if (prevAddr !== undefined) {
        process.env.ZEROVAULT_CONTRACT_ADDRESS = prevAddr;
      }
    }
  });

  it('handles unhandled event names and missing listings gracefully', async () => {
    expect(await handleContractEvent('UnknownEvent', ESCROW_ID)).toBeNull();

    mockPrisma.vulnerabilityListing.findFirst.mockResolvedValueOnce(null);
    expect(await handleContractEvent('BountyLocked', ESCROW_ID)).toBeNull();
  });

  it('ignores VulnerabilityCommitted on escrowId, keyHash, or askingPrice mismatch', async () => {
    const baseListing = {
      id: 'listing-1',
      seller_id: 'seller-1',
      merkle_root: MERKLE_ROOT,
      escrow_id: ESCROW_ID,
      key_hash: KEY_HASH,
      price_wei: '1000000000000000000',
      status: ListingStatus.CREATED,
      seller: { id: 'seller-1', wallet_address: SELLER_WALLET },
      escrow: null,
    };

    mockPrisma.vulnerabilityListing.findFirst.mockResolvedValue(baseListing);

    // Mismatched escrowId
    expect(
      await handleContractEvent('VulnerabilityCommitted', ESCROW_ID, {
        escrowId: '0x' + '99'.repeat(32),
        sellerAddress: SELLER_WALLET,
        keyHash: KEY_HASH,
        askingPrice: BigInt('1000000000000000000'),
      })
    ).toBeNull();

    // Mismatched keyHash
    expect(
      await handleContractEvent('VulnerabilityCommitted', ESCROW_ID, {
        escrowId: ESCROW_ID,
        sellerAddress: SELLER_WALLET,
        keyHash: '0x' + '33'.repeat(32),
        askingPrice: BigInt('1000000000000000000'),
      })
    ).toBeNull();

    // Underpriced askingPrice
    expect(
      await handleContractEvent('VulnerabilityCommitted', ESCROW_ID, {
        escrowId: ESCROW_ID,
        sellerAddress: SELLER_WALLET,
        keyHash: KEY_HASH,
        askingPrice: BigInt('100'),
      })
    ).toBeNull();
  });

  it('protects terminal and BOUNTY_LOCKED states from downgrades', async () => {
    mockPrisma.vulnerabilityListing.findFirst.mockResolvedValueOnce({
      id: 'listing-settled',
      seller_id: 'seller-1',
      status: ListingStatus.SETTLED,
      escrow: { id: 'e-1', status: ListingStatus.SETTLED },
      seller: { id: 'seller-1', wallet_address: SELLER_WALLET },
    });

    const settledRes = await handleContractEvent('BountyLocked', ESCROW_ID, {});
    expect(settledRes?.listing.status).toBe(ListingStatus.SETTLED);
    expect(mockPrisma.vulnerabilityListing.update).not.toHaveBeenCalled();

    mockPrisma.vulnerabilityListing.findFirst.mockResolvedValueOnce({
      id: 'listing-locked',
      seller_id: 'seller-1',
      status: ListingStatus.BOUNTY_LOCKED,
      escrow: { id: 'e-2', status: ListingStatus.BOUNTY_LOCKED },
      seller: { id: 'seller-1', wallet_address: SELLER_WALLET },
    });

    const lockedRes = await handleContractEvent('VulnerabilityCommitted', ESCROW_ID, {
      escrowId: ESCROW_ID,
      sellerAddress: SELLER_WALLET,
    });
    expect(lockedRes?.listing.status).toBe(ListingStatus.BOUNTY_LOCKED);
    expect(mockPrisma.vulnerabilityListing.update).not.toHaveBeenCalled();
  });

  it('auto-creates buyer record if unknown buyer locks bounty and reconciles events on start()', async () => {
    const providerDestroy = jest.fn();
    const fakeProvider: any = {
      getNetwork: jest.fn().mockResolvedValue({ chainId: 31337n }),
      getCode: jest.fn().mockResolvedValue('0x60806040'),
      getBlockNumber: jest.fn().mockResolvedValue(15),
      destroy: providerDestroy,
    };

    mockPrisma.syncState.findUnique.mockResolvedValueOnce({ id: 'singleton', last_processed_block: 20 });
    mockPrisma.syncState.update.mockResolvedValue({ id: 'singleton', last_processed_block: 15 });
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.user.findFirst.mockResolvedValue(null);
    mockPrisma.user.create.mockResolvedValue({ id: 'auto-buyer-1', wallet_address: BUYER_WALLET });
    mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.vulnerabilityListing.findFirst.mockResolvedValue({
      id: 'listing-open',
      seller_id: 'seller-1',
      vendor_address: null,
      price_wei: '1000000000000000000',
      status: ListingStatus.COMMITTED,
      seller: { id: 'seller-1', wallet_address: SELLER_WALLET },
      escrow: null,
    });

    mockQueryFilter.mockResolvedValue([
      {
        eventName: 'KYCStatusUpdated',
        args: [BUYER_WALLET, true],
      },
      {
        eventName: 'BountyLocked',
        args: [ESCROW_ID, BUYER_WALLET, BigInt('1000000000000000000'), '0x04aabb'],
      },
    ]);

    const bridge = new Web3BridgeService({
      contractAddress: process.env.ZEROVAULT_CONTRACT_ADDRESS,
      provider: fakeProvider,
      retryDelayMs: 100,
      maxRetries: 2,
    });

    try {
      await bridge.start();
      expect(bridge.isListening()).toBe(true);
      // Already listening guard
      await bridge.start();

      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        where: { wallet_address: BUYER_WALLET.toLowerCase() },
        data: { verified_buyer: true },
      });
      expect(mockPrisma.user.create).toHaveBeenCalled();

      // Verify live listener dispatch handles SettlementConfirmed cleanly
      expect(typeof mockOnHandlers['SettlementConfirmed']).toBe('function');
      mockPrisma.vulnerabilityListing.update.mockClear();
      mockOnHandlers['SettlementConfirmed'](ESCROW_ID, KEY_HASH, '0xdeadbeef');
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const poll = () => {
          if (mockPrisma.vulnerabilityListing.update.mock.calls.length > 0) {
            setImmediate(resolve);
          } else if (Date.now() > deadline) {
            reject(new Error('Timed out waiting for SettlementConfirmed handler'));
          } else {
            setTimeout(poll, 5);
          }
        };
        poll();
      });
    } finally {
      bridge.stop();
    }
    expect(bridge.isListening()).toBe(false);
    expect(providerDestroy).toHaveBeenCalled();
  });

  it('halts reconciliation cursor if RPC queryFilter throws and triggers retry when bytecode is missing', async () => {
    const fakeProvider: any = {
      getNetwork: jest.fn().mockResolvedValue({ chainId: 31337n }),
      getCode: jest.fn().mockResolvedValueOnce('0x').mockResolvedValueOnce('0x60806040'),
      getBlockNumber: jest.fn().mockResolvedValue(10),
    };

    const bridge = new Web3BridgeService({
      contractAddress: process.env.ZEROVAULT_CONTRACT_ADDRESS,
      provider: fakeProvider,
      retryDelayMs: 10000,
      maxRetries: 2,
    });

    try {
      await bridge.start();
      expect(bridge.isListening()).toBe(false);
      expect(bridge.getRetryCount()).toBe(1);
      bridge.stop();

      mockPrisma.syncState.findUnique.mockResolvedValueOnce(null);
      mockPrisma.syncState.create.mockResolvedValueOnce({ id: 'singleton', last_processed_block: 0 });
      mockQueryFilter.mockRejectedValueOnce(new Error('RPC range limit exceeded'));

      await bridge.start();
      expect(bridge.isListening()).toBe(true);
      expect(fakeProvider.getCode).toHaveBeenCalledTimes(2);
      // SyncState should NOT be updated past block 0 when chunk query failed
      expect(mockPrisma.syncState.update).not.toHaveBeenCalled();
    } finally {
      bridge.stop();
    }
  });
});
