process.env.JWT_SECRET = process.env.JWT_SECRET || 'supersecret_change_me_in_prod_test_min_32_chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'csrfsecret_min16chars';
process.env.ZEROVAULT_CONTRACT_ADDRESS =
  process.env.ZEROVAULT_CONTRACT_ADDRESS || '0xd99501e8a7CE41fFb1DdEF4ca288B57Cf9966091';

import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Interface, JsonRpcProvider, Wallet, keccak256, toUtf8Bytes } from 'ethers';
import { SiweMessage } from 'siwe';
import { ZEROVAULT_ABI, computeEscrowId } from '@zerovault/shared';
import app from '../app';
import { handleContractEvent, Web3BridgeService } from '../services/bridge';
import { ListingStatus } from '@prisma/client';
import { getCsrfForSession } from './helpers';
import { destroyRpcProviders } from '../services/escrow.service';
import { migratePayload } from '../services/payloadWorker';

const JWT_SECRET = process.env.JWT_SECRET;

const validToken = jwt.sign({ userId: 'user-123', role: 'BUYER' }, JWT_SECRET, { expiresIn: '1h' });
const otherBuyerToken = jwt.sign({ userId: 'buyer-other', role: 'BUYER' }, JWT_SECRET, { expiresIn: '1h' });
const sellerToken = jwt.sign({ userId: 'seller-456', role: 'RESEARCHER' }, JWT_SECRET, { expiresIn: '1h' });
const unverifiedToken = jwt.sign({ userId: 'unverified-789', role: 'BUYER' }, JWT_SECRET, { expiresIn: '1h' });
const adminToken = jwt.sign({ userId: 'admin-001', role: 'ADMIN' }, JWT_SECRET, { expiresIn: '1h' });

const buyerCookie = `session=${validToken}`;
const otherBuyerCookie = `session=${otherBuyerToken}`;
const sellerCookie = `session=${sellerToken}`;
const unverifiedBuyerCookie = `session=${unverifiedToken}`;
const adminCookie = `session=${adminToken}`;

const CONTRACT_ADDRESS = process.env.ZEROVAULT_CONTRACT_ADDRESS!;
const MERKLE_ROOT = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
const UNFUNDED_ROOT = '0x' + 'de'.repeat(32);
const SETTLED_ROOT = '0x' + 'ee'.repeat(32);
const FUND_TX = '0x' + 'aa'.repeat(32);
const SPOOF_TX = '0x' + 'bb'.repeat(32);
const SETTLE_TX = '0x' + 'cc'.repeat(32);
const EXPIRE_TX = '0x' + 'dd'.repeat(32);
const RECLAIM_TX = '0x' + 'ff'.repeat(32);
const DECRYPTION_KEY = 'aes_secret_key_999';
const KEY_HASH = keccak256(toUtf8Bytes(DECRYPTION_KEY)).toLowerCase();

const BUYER_WALLET = '0x2222222222222222222222222222222222222222';
const OTHER_BUYER_WALLET = '0x3333333333333333333333333333333333333333';
const SELLER_WALLET = '0x1111111111111111111111111111111111111111';
const ESCROW_ID = computeEscrowId(SELLER_WALLET, MERKLE_ROOT);

// Mock Prisma Client (jest.mock is hoisted, so avoid referencing outer non-function consts before init)
jest.mock('@prisma/client', () => {
  const { AbiCoder, keccak256: k256, toUtf8Bytes: utf8 } = require('ethers');
  const mockRoot = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
  const mockSellerWallet = '0x1111111111111111111111111111111111111111';
  const hoistedEscrowId = k256(
    AbiCoder.defaultAbiCoder().encode(['address', 'bytes32'], [mockSellerWallet, mockRoot])
  ).toLowerCase();

  const mockUser = {
    id: 'user-123',
    wallet_address: '0x2222222222222222222222222222222222222222',
    role: 'BUYER',
    verified_buyer: true,
    profile_name: 'BuyerOne',
  };

  const mockOtherBuyer = {
    id: 'buyer-other',
    wallet_address: '0x3333333333333333333333333333333333333333',
    role: 'BUYER',
    verified_buyer: true,
    profile_name: 'BuyerTwo',
  };

  const mockSeller = {
    id: 'seller-456',
    wallet_address: mockSellerWallet,
    role: 'RESEARCHER',
    verified_buyer: true,
    profile_name: 'SellerOne',
  };

  const mockUnverifiedUser = {
    id: 'unverified-789',
    wallet_address: '0x4444444444444444444444444444444444444444',
    role: 'BUYER',
    verified_buyer: false,
    profile_name: 'UnverifiedBuyer',
  };

  const mockAdmin = {
    id: 'admin-001',
    wallet_address: '0x5555555555555555555555555555555555555555',
    role: 'ADMIN',
    verified_buyer: true,
    profile_name: 'ProtocolAdmin',
  };

  const mockCommittedListing = {
    id: 'listing-committed',
    seller_id: 'seller-456',
    title: 'Committed Listing',
    category: 'RCE',
    severity: 'CRITICAL',
    merkle_root: mockRoot,
    escrow_id: hoistedEscrowId,
    price_wei: '1000000000000000000',
    key_hash: k256(utf8('aes_secret_key_999')).toLowerCase(),
    status: 'COMMITTED',
    created_at: new Date(),
    seller: mockSeller,
    escrow: null,
  };

  const mockLockedListing = {
    id: 'listing-locked',
    seller_id: 'seller-456',
    title: 'Locked Listing',
    category: 'RCE',
    severity: 'CRITICAL',
    merkle_root: mockRoot,
    escrow_id: hoistedEscrowId,
    price_wei: '1000000000000000000',
    key_hash: k256(utf8('aes_secret_key_999')).toLowerCase(),
    vendor_address: '0x2222222222222222222222222222222222222222',
    status: 'BOUNTY_LOCKED',
    created_at: new Date(),
    seller: mockSeller,
    escrow: {
      id: 'escrow-123',
      listing_id: 'listing-locked',
      buyer_id: 'user-123',
      contract_address: '0xd99501e8a7CE41fFb1DdEF4ca288B57Cf9966091',
      tx_hash_fund: '0x' + 'aa'.repeat(32),
      status: 'BOUNTY_LOCKED',
      bounty_locked_at: new Date(),
      buyer: mockUser,
    },
  };

  const mockSettledListing = {
    id: 'listing-settled',
    seller_id: 'seller-456',
    title: 'Settled Listing',
    category: 'LPE',
    severity: 'HIGH',
    merkle_root: '0x' + 'ee'.repeat(32),
    status: 'SETTLED',
    created_at: new Date(),
    seller: mockSeller,
    escrow: {
      id: 'escrow-settled',
      listing_id: 'listing-settled',
      buyer_id: 'user-123',
      status: 'SETTLED',
    },
  };

  const client: any = {
    $transaction: jest.fn().mockImplementation(async (arg: any) => {
      if (typeof arg === 'function') return arg(client);
      return Promise.all(arg);
    }),
    user: {
      findUnique: jest.fn().mockImplementation(({ where }) => {
        if (where.id === 'user-123') return Promise.resolve(mockUser);
        if (where.id === 'buyer-other') return Promise.resolve(mockOtherBuyer);
        if (where.id === 'seller-456') return Promise.resolve(mockSeller);
        if (where.id === 'unverified-789') return Promise.resolve(mockUnverifiedUser);
        if (where.id === 'admin-001') return Promise.resolve(mockAdmin);
        if (where.wallet_address === mockUser.wallet_address) return Promise.resolve(mockUser);
        return Promise.resolve(null);
      }),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([mockUser, mockUnverifiedUser]),
      create: jest.fn().mockImplementation(({ data }) =>
        Promise.resolve({ id: 'new-user-id', verified_buyer: false, ...data })
      ),
      update: jest.fn().mockImplementation(({ where, data }) =>
        Promise.resolve({ ...mockUnverifiedUser, id: where.id, ...data })
      ),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
    },
    vulnerabilityListing: {
      findUnique: jest.fn().mockImplementation(({ where }) => {
        if (where.id === 'listing-committed') return Promise.resolve(mockCommittedListing);
        if (where.id === 'listing-locked') return Promise.resolve(mockLockedListing);
        if (where.id === 'listing-settled') return Promise.resolve(mockSettledListing);
        return Promise.resolve(null);
      }),
      findFirst: jest.fn().mockImplementation(({ where }) => {
        const matchKey = (val: string) =>
          val === mockCommittedListing.merkle_root ||
          val === hoistedEscrowId ||
          val === mockSettledListing.merkle_root;
        if (
          (where.id && where.id === 'listing-committed') ||
          (where.merkle_root && matchKey(where.merkle_root)) ||
          (where.OR &&
            where.OR.some(
              (o: any) =>
                (o.escrow_id && matchKey(o.escrow_id)) ||
                (o.merkle_root && matchKey(o.merkle_root))
            ))
        ) {
          return Promise.resolve(mockCommittedListing);
        }
        return Promise.resolve(null);
      }),
      update: jest.fn().mockImplementation(({ where, data }) => {
        const base =
          where.id === 'listing-locked' ? mockLockedListing : mockCommittedListing;
        return Promise.resolve({ ...base, ...data });
      }),
    },
    escrowTransaction: {
      upsert: jest.fn().mockImplementation(({ update, create }) => {
        return Promise.resolve({
          id: 'escrow-123',
          listing_id: create?.listing_id || 'listing-committed',
          ...create,
          ...update,
        });
      }),
      update: jest.fn().mockImplementation(({ data }) => {
        return Promise.resolve({ ...mockLockedListing.escrow, ...data });
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };

  return {
    PrismaClient: jest.fn().mockImplementation(() => client),
    Role: {
      RESEARCHER: 'RESEARCHER',
      BUYER: 'BUYER',
      ADMIN: 'ADMIN',
    },
    ListingStatus: {
      CREATED: 'CREATED',
      COMMITTED: 'COMMITTED',
      BOUNTY_LOCKED: 'BOUNTY_LOCKED',
      SETTLED: 'SETTLED',
      EXPIRED: 'EXPIRED',
      REFUNDED: 'REFUNDED',
    },
  };
});

describe('Module 4: Hardened Listings, Auth, Admin & Web3 Bridge Security Tests', () => {
  beforeAll(() => {
    const iface = new Interface(ZEROVAULT_ABI);
    jest
      .spyOn(JsonRpcProvider.prototype, 'getTransactionReceipt')
      .mockImplementation(async (hash: string): Promise<any> => {
        if (hash === FUND_TX) {
          const log = iface.encodeEventLog(iface.getEvent('BountyLocked')!, [
            ESCROW_ID,
            BUYER_WALLET,
            BigInt('1000000000000000000'),
            '0x02' + '11'.repeat(32),
          ]);
          return {
            status: 1,
            to: CONTRACT_ADDRESS,
            logs: [{ ...log, address: CONTRACT_ADDRESS }],
          };
        }
        if (hash === SPOOF_TX) {
          // Spoofed log emitted by an attacker contract address
          const log = iface.encodeEventLog(iface.getEvent('BountyLocked')!, [
            ESCROW_ID,
            OTHER_BUYER_WALLET,
            BigInt('1000000000000000000'),
            '0x02' + '11'.repeat(32),
          ]);
          return {
            status: 1,
            to: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
            logs: [{ ...log, address: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }],
          };
        }
        if (hash === SETTLE_TX) {
          const log = iface.encodeEventLog(iface.getEvent('SettlementConfirmed')!, [
            ESCROW_ID,
            KEY_HASH,
            '0x' + 'aa'.repeat(93),
          ]);
          return {
            status: 1,
            to: CONTRACT_ADDRESS,
            logs: [{ ...log, address: CONTRACT_ADDRESS }],
          };
        }
        if (hash === EXPIRE_TX) {
          const log = iface.encodeEventLog(iface.getEvent('VaultExpired')!, [ESCROW_ID]);
          return {
            status: 1,
            to: CONTRACT_ADDRESS,
            logs: [{ ...log, address: CONTRACT_ADDRESS }],
          };
        }
        if (hash === RECLAIM_TX) {
          const log = iface.encodeEventLog(iface.getEvent('BountyReclaimed')!, [ESCROW_ID]);
          return {
            status: 1,
            to: CONTRACT_ADDRESS,
            logs: [{ ...log, address: CONTRACT_ADDRESS }],
          };
        }
        return null;
      });
  });

  afterAll(() => {
    jest.restoreAllMocks();
    destroyRpcProviders();
  });

  describe('Retired /api/escrow/* routes', () => {
    it('returns 404 for deprecated /api/escrow/fund', async () => {
      const res = await request(app).post('/api/escrow/fund').send({});
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/listings/:id/fund Security Guards', () => {
    it('returns 401 if unauthenticated', async () => {
      const res = await request(app)
        .post('/api/listings/listing-committed/fund')
        .send({ tx_hash_fund: FUND_TX });
      expect(res.status).toBe(401);
    });

    it('returns 403 when CSRF token is missing', async () => {
      const res = await request(app)
        .post('/api/listings/listing-committed/fund')
        .set('Cookie', [buyerCookie])
        .send({ tx_hash_fund: FUND_TX });
      expect(res.status).toBe(403);
    });

    it('returns 403 when unverified buyer attempts to fund escrow', async () => {
      const { token, csrfCookie } = await getCsrfForSession(unverifiedBuyerCookie);
      const res = await request(app)
        .post('/api/listings/listing-committed/fund')
        .set('x-csrf-token', token)
        .set('Cookie', [csrfCookie, unverifiedBuyerCookie])
        .send({ tx_hash_fund: FUND_TX });
      expect(res.status).toBe(403);
      expect(res.body.error).toContain('verified buyers');
    });

    it('returns 403 when researcher/seller attempts to fund listing', async () => {
      const { token, csrfCookie } = await getCsrfForSession(sellerCookie);
      const res = await request(app)
        .post('/api/listings/listing-committed/fund')
        .set('x-csrf-token', token)
        .set('Cookie', [csrfCookie, sellerCookie])
        .send({ tx_hash_fund: FUND_TX });
      expect(res.status).toBe(403);
    });

    it('rejects transactions sent to an unauthorized/spoofed contract address', async () => {
      const { token, csrfCookie } = await getCsrfForSession(otherBuyerCookie);
      const res = await request(app)
        .post('/api/listings/listing-committed/fund')
        .set('x-csrf-token', token)
        .set('Cookie', [csrfCookie, otherBuyerCookie])
        .send({ tx_hash_fund: SPOOF_TX });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('ZeroVault contract');
    });

    it('rejects tx_hash_fund replay by another buyer whose wallet does not match emitted buyer', async () => {
      const { token, csrfCookie } = await getCsrfForSession(otherBuyerCookie);
      const res = await request(app)
        .post('/api/listings/listing-committed/fund')
        .set('x-csrf-token', token)
        .set('Cookie', [csrfCookie, otherBuyerCookie])
        .send({ tx_hash_fund: FUND_TX });
      expect(res.status).toBe(403);
      expect(res.body.error).toContain('does not match authenticated wallet');
    });

    it('funds committed listing on valid receipt matching buyer wallet', async () => {
      const { token, csrfCookie } = await getCsrfForSession(buyerCookie);
      const res = await request(app)
        .post('/api/listings/listing-committed/fund')
        .set('x-csrf-token', token)
        .set('Cookie', [csrfCookie, buyerCookie])
        .send({ tx_hash_fund: FUND_TX });
      expect(res.status).toBe(200);
      expect(res.body.listing.status).toBe(ListingStatus.BOUNTY_LOCKED);
    });
  });

  describe('POST /api/listings/:id/settle, /expire & /reclaim', () => {
    it('rejects settle when listing is not BOUNTY_LOCKED', async () => {
      const { token, csrfCookie } = await getCsrfForSession(sellerCookie);
      const res = await request(app)
        .post('/api/listings/listing-committed/settle')
        .set('x-csrf-token', token)
        .set('Cookie', [csrfCookie, sellerCookie])
        .send({ tx_hash_settle: SETTLE_TX, decryptionKey: DECRYPTION_KEY });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('BOUNTY_LOCKED');
    });

    it('rejects settle when decryptionKey does not match committed keyHash', async () => {
      const { token, csrfCookie } = await getCsrfForSession(sellerCookie);
      const res = await request(app)
        .post('/api/listings/listing-locked/settle')
        .set('x-csrf-token', token)
        .set('Cookie', [csrfCookie, sellerCookie])
        .send({ tx_hash_settle: SETTLE_TX, decryptionKey: 'wrong_key' });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('does not match committed key hash');
    });

    it('allows seller to expire committed listing and buyer to reclaim locked listing', async () => {
      const sellerCsrf = await getCsrfForSession(sellerCookie);
      const expireRes = await request(app)
        .post('/api/listings/listing-committed/expire')
        .set('x-csrf-token', sellerCsrf.token)
        .set('Cookie', [sellerCsrf.csrfCookie, sellerCookie])
        .send({ tx_hash_expire: EXPIRE_TX });
      expect(expireRes.status).toBe(200);
      expect(expireRes.body.listing.status).toBe(ListingStatus.EXPIRED);

      const buyerCsrf = await getCsrfForSession(buyerCookie);
      const reclaimRes = await request(app)
        .post('/api/listings/listing-locked/reclaim')
        .set('x-csrf-token', buyerCsrf.token)
        .set('Cookie', [buyerCsrf.csrfCookie, buyerCookie])
        .send({ tx_hash_reclaim: RECLAIM_TX });
      expect(reclaimRes.status).toBe(200);
      expect(reclaimRes.body.listing.status).toBe(ListingStatus.REFUNDED);
    });

    it('blocks non-buyer from reclaiming a locked bounty', async () => {
      const otherCsrf = await getCsrfForSession(otherBuyerCookie);
      const res = await request(app)
        .post('/api/listings/listing-locked/reclaim')
        .set('x-csrf-token', otherCsrf.token)
        .set('Cookie', [otherCsrf.csrfCookie, otherBuyerCookie])
        .send({ tx_hash_reclaim: RECLAIM_TX });
      expect(res.status).toBe(403);
    });
  });

  describe('SIWE Auth Single-Use Nonce Replay Protection & Admin KYC Audit', () => {
    it('allows single SIWE verification and rejects replay of the same signed nonce', async () => {
      const wallet = Wallet.createRandom();
      const nonceRes = await request(app).get('/api/auth/nonce');
      expect(nonceRes.status).toBe(200);
      const nonce = nonceRes.text;
      const rawCookies = nonceRes.headers['set-cookie'];
      const nonceCookie = (Array.isArray(rawCookies) ? rawCookies : [rawCookies]).find((c: string) =>
        c.startsWith('siwe-nonce=')
      )!;

      const msg = new SiweMessage({
        domain: 'localhost:3000',
        address: wallet.address,
        statement: 'Sign in to ZeroVault',
        uri: 'http://localhost:3000',
        version: '1',
        chainId: 11155111,
        nonce,
      }).prepareMessage();
      const signature = await wallet.signMessage(msg);

      const csrf = await getCsrfForSession();
      const firstVerify = await request(app)
        .post('/api/auth/verify-siwe')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie, nonceCookie])
        .send({ message: msg, signature, role: 'BUYER' });
      expect(firstVerify.status).toBe(200);
      expect(firstVerify.body.user.wallet_address).toBe(wallet.address.toLowerCase());

      // Replaying the same nonce cookie + signature must be rejected
      const replayRes = await request(app)
        .post('/api/auth/verify-siwe')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie, nonceCookie])
        .send({ message: msg, signature, role: 'BUYER' });
      expect(replayRes.status).toBe(401);
    });

    it('updates buyer KYC status and logs audit trail when called by ADMIN', async () => {
      const { token, csrfCookie } = await getCsrfForSession(adminCookie);
      const res = await request(app)
        .post('/api/admin/buyers/unverified-789/kyc')
        .set('x-csrf-token', token)
        .set('Cookie', [csrfCookie, adminCookie])
        .send({ status: true });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.buyer.verified_buyer).toBe(true);
    });

    it('rejects non-ADMIN on /api/admin/buyers/:id/kyc', async () => {
      const { token, csrfCookie } = await getCsrfForSession(buyerCookie);
      const res = await request(app)
        .post('/api/admin/buyers/unverified-789/kyc')
        .set('x-csrf-token', token)
        .set('Cookie', [csrfCookie, buyerCookie])
        .send({ status: true });
      expect(res.status).toBe(403);
    });
  });

  describe('Web3 Bridge Service & Event Handler Tests', () => {
    it('ignores front-run VulnerabilityCommitted events from mismatched sellers', async () => {
      const attackerAddress = '0x9999999999999999999999999999999999999999';
      const result = await handleContractEvent('VulnerabilityCommitted', ESCROW_ID, {
        escrowId: computeEscrowId(attackerAddress, MERKLE_ROOT),
        merkleRoot: MERKLE_ROOT,
        sellerAddress: attackerAddress,
        keyHash: KEY_HASH,
      });
      expect(result).toBeNull();
    });

    it('should process BountyLocked event and set status to BOUNTY_LOCKED', async () => {
      const result = await handleContractEvent('BountyLocked', ESCROW_ID, {
        amount: BigInt('1000000000000000000'),
        buyerAddress: BUYER_WALLET,
      });

      expect(result).toBeDefined();
      expect(result?.listing.status).toBe(ListingStatus.BOUNTY_LOCKED);
      expect(result?.escrow.status).toBe(ListingStatus.BOUNTY_LOCKED);
    });

    it('should process SettlementConfirmed event and set status to SETTLED', async () => {
      const result = await handleContractEvent('SettlementConfirmed', ESCROW_ID, {
        keyHash: KEY_HASH,
        encryptedKey: '0x' + 'aa'.repeat(93),
      });
      await migratePayload('listing-committed').catch(() => {});

      expect(result).toBeDefined();
      expect(result?.listing.status).toBe(ListingStatus.SETTLED);
      expect(result?.escrow).toBeNull();
    });

    it('should process VaultExpired event and set status to EXPIRED without fabricating a buyer escrow', async () => {
      const result = await handleContractEvent('VaultExpired', ESCROW_ID);

      expect(result).toBeDefined();
      expect(result?.listing.status).toBe(ListingStatus.EXPIRED);
      expect(result?.escrow).toBeNull();
    });

    it('should process BountyReclaimed event and set status to REFUNDED', async () => {
      const result = await handleContractEvent('BountyReclaimed', ESCROW_ID);

      expect(result).toBeDefined();
      expect(result?.listing.status).toBe(ListingStatus.REFUNDED);
      expect(result?.escrow).toBeNull();
    });

    it('should handle connection failure and increment retry count in Web3BridgeService', () => {
      const bridge = new Web3BridgeService({
        rpcUrl: 'http://invalid-rpc-address:9999',
        contractAddress: '0x1234567890123456789012345678901234567890',
        retryDelayMs: 10,
        maxRetries: 3,
      });

      expect(bridge.isListening()).toBe(false);
      expect(bridge.getRetryCount()).toBe(0);

      bridge.handleConnectionFailure();
      expect(bridge.getRetryCount()).toBe(1);

      bridge.stop();
      expect(bridge.isListening()).toBe(false);
    });
  });
});
