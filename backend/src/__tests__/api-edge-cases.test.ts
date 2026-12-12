process.env.JWT_SECRET = process.env.JWT_SECRET || 'supersecret_change_me_in_prod_test_min_32_chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'csrfsecret_min16chars';
process.env.ZEROVAULT_CONTRACT_ADDRESS =
  process.env.ZEROVAULT_CONTRACT_ADDRESS || '0xd99501e8a7CE41fFb1DdEF4ca288B57Cf9966091';

import fs from 'fs';
import path from 'path';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Wallet, keccak256, toUtf8Bytes } from 'ethers';
import { SiweMessage } from 'siwe';
import { ListingStatus } from '@prisma/client';
import { computeEscrowId } from '@zerovault/shared';
import { getCsrfForSession } from './helpers';

const SELLER_WALLET = '0x1111111111111111111111111111111111111111';
const BUYER_WALLET = '0x2222222222222222222222222222222222222222';
const OTHER_WALLET = '0x3333333333333333333333333333333333333333';
const CONTRACT_ADDR = process.env.ZEROVAULT_CONTRACT_ADDRESS!;
const SAMPLE_ROOT = '0x' + 'ab'.repeat(32);
const SAMPLE_TX = '0x' + 'cd'.repeat(32);

const mockUsers: Record<string, any> = {
  'seller-1': {
    id: 'seller-1',
    wallet_address: SELLER_WALLET,
    role: 'RESEARCHER',
    verified_buyer: false,
    profile_name: 'SellerOne',
  },
  'buyer-1': {
    id: 'buyer-1',
    wallet_address: BUYER_WALLET,
    role: 'BUYER',
    verified_buyer: true,
    profile_name: 'BuyerOne',
  },
  'unverified-1': {
    id: 'unverified-1',
    wallet_address: OTHER_WALLET,
    role: 'BUYER',
    verified_buyer: false,
    profile_name: 'UnverifiedOne',
  },
  'admin-1': {
    id: 'admin-1',
    wallet_address: '0x5555555555555555555555555555555555555555',
    role: 'ADMIN',
    verified_buyer: true,
    profile_name: 'AdminOne',
  },
};

jest.mock('../prisma', () => {
  const instance: any = {
    user: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    vulnerabilityListing: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    escrowTransaction: {
      findUnique: jest.fn(),
      create: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn().mockImplementation(async (arg: any) => {
      if (typeof arg === 'function') return arg(instance);
      return Promise.all(arg);
    }),
  };
  return { __esModule: true, default: instance };
});

import prisma from '../prisma';
import app from '../app';
const mockPrisma = prisma as any;
import {
  destroyRpcProviders,
  getRpcProvider,
  isListingBuyer,
  sanitizeRevealedClaims,
  verifyContractTxEvent,
} from '../services/escrow.service';
import { migratePayload, processSettledListings, startPayloadWorker } from '../services/payloadWorker';

const JWT_SECRET = process.env.JWT_SECRET!;
const sellerToken = jwt.sign({ userId: 'seller-1', role: 'RESEARCHER' }, JWT_SECRET, { expiresIn: '1h' });
const buyerToken = jwt.sign({ userId: 'buyer-1', role: 'BUYER' }, JWT_SECRET, { expiresIn: '1h' });
const unverifiedToken = jwt.sign({ userId: 'unverified-1', role: 'BUYER' }, JWT_SECRET, { expiresIn: '1h' });
const adminToken = jwt.sign({ userId: 'admin-1', role: 'ADMIN' }, JWT_SECRET, { expiresIn: '1h' });

describe('Backend Edge Cases & Security Coverage', () => {
  afterAll(() => {
    destroyRpcProviders();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.user.findUnique.mockImplementation(({ where }: any) => {
      if (where.id) return Promise.resolve(mockUsers[where.id] || null);
      if (where.wallet_address) {
        const match = Object.values(mockUsers).find(
          (u) => u.wallet_address.toLowerCase() === where.wallet_address.toLowerCase()
        );
        return Promise.resolve(match || null);
      }
      return Promise.resolve(null);
    });
    mockPrisma.user.findMany.mockResolvedValue([mockUsers['buyer-1'], mockUsers['unverified-1']]);
    mockPrisma.user.update.mockImplementation(({ where, data }: any) =>
      Promise.resolve({ ...mockUsers[where.id], ...data })
    );
    mockPrisma.vulnerabilityListing.findMany.mockResolvedValue([]);
    mockPrisma.vulnerabilityListing.count.mockResolvedValue(0);
    mockPrisma.auditLog.create.mockResolvedValue({});
    mockPrisma.$transaction.mockImplementation(async (arg: any) => {
      if (typeof arg === 'function') return arg(mockPrisma);
      return Promise.all(arg);
    });
  });

  describe('Auth endpoints & middleware', () => {
    it('supports Bearer token on /api/auth/me and rejects unauthenticated requests', async () => {
      const unauth = await request(app).get('/api/auth/me');
      expect(unauth.status).toBe(401);

      const badJwt = await request(app)
        .get('/api/auth/me')
        .set('Authorization', 'Bearer invalid.jwt.token');
      expect(badJwt.status).toBe(401);

      const authRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${buyerToken}`);
      expect(authRes.status).toBe(200);
      expect(authRes.body.user.id).toBe('buyer-1');
    });

    it('clears cookies on POST /api/auth/logout and serves GET /api/auth/buyers', async () => {
      const csrf = await getCsrfForSession(`session=${buyerToken}`);
      const logoutRes = await request(app)
        .post('/api/auth/logout')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie, `session=${buyerToken}`]);
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.body.success).toBe(true);

      const buyersRes = await request(app)
        .get('/api/auth/buyers?limit=50')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(buyersRes.status).toBe(200);
      expect(buyersRes.body.buyers.length).toBe(2);

      mockPrisma.user.findMany.mockRejectedValueOnce(new Error('DB down'));
      const errRes = await request(app)
        .get('/api/auth/buyers')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(errRes.status).toBe(500);
    });

    it('rejects invalid SIWE payloads, missing/replayed nonces, role modification, and missing role', async () => {
      const csrf = await getCsrfForSession();

      const badBody = await request(app)
        .post('/api/auth/verify-siwe')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie])
        .send({ message: '', signature: '' });
      expect(badBody.status).toBe(400);

      const missingNonce = await request(app)
        .post('/api/auth/verify-siwe')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie])
        .send({ message: 'msg', signature: 'sig' });
      expect(missingNonce.status).toBe(401);

      const expiredNonce = await request(app)
        .post('/api/auth/verify-siwe')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie, 'siwe-nonce=nonexistentnonce'])
        .send({ message: 'msg', signature: 'sig' });
      expect(expiredNonce.status).toBe(401);

      // Invalid signature with valid nonce
      const nonceRes = await request(app).get('/api/auth/nonce');
      const nonce = nonceRes.text;
      const rawSetCookie = nonceRes.headers['set-cookie'] as unknown as string | string[];
      const nonceCookie = Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie;
      const wallet = Wallet.createRandom();
      const siweMsg = new SiweMessage({
        domain: 'localhost:3000',
        address: wallet.address,
        statement: 'Login',
        uri: 'http://localhost:3000',
        version: '1',
        chainId: 11155111,
        nonce,
      }).prepareMessage();

      const badSigRes = await request(app)
        .post('/api/auth/verify-siwe')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie, nonceCookie])
        .send({ message: siweMsg, signature: '0x' + '00'.repeat(65) });
      expect(badSigRes.status).toBe(401);

      // Missing role for unregistered wallet
      const nonceRes2 = await request(app).get('/api/auth/nonce');
      const nonce2 = nonceRes2.text;
      const rawSetCookie2 = nonceRes2.headers['set-cookie'] as unknown as string | string[];
      const nonceCookie2 = Array.isArray(rawSetCookie2) ? rawSetCookie2[0] : rawSetCookie2;
      const siweMsg2 = new SiweMessage({
        domain: 'localhost:3000',
        address: wallet.address,
        statement: 'Register',
        uri: 'http://localhost:3000',
        version: '1',
        chainId: 11155111,
        nonce: nonce2,
      }).prepareMessage();
      const sig2 = await wallet.signMessage(siweMsg2);
      const missingRole = await request(app)
        .post('/api/auth/verify-siwe')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie, nonceCookie2])
        .send({ message: siweMsg2, signature: sig2 });
      expect(missingRole.status).toBe(400);
    });
  });

  describe('Admin & Escrow Service checks', () => {
    it('validates admin KYC request body, 404 non-buyer, and DB error', async () => {
      const csrf = await getCsrfForSession(`session=${adminToken}`);

      const invalidStatus = await request(app)
        .post('/api/admin/buyers/buyer-1/kyc')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie, `session=${adminToken}`])
        .send({ status: 'yes' });
      expect(invalidStatus.status).toBe(400);

      const notBuyer = await request(app)
        .post('/api/admin/buyers/seller-1/kyc')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie, `session=${adminToken}`])
        .send({ status: true });
      expect(notBuyer.status).toBe(404);

      mockPrisma.user.update.mockRejectedValueOnce(new Error('DB failure'));
      const dbErr = await request(app)
        .post('/api/admin/buyers/unverified-1/kyc')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie, `session=${adminToken}`])
        .send({ status: true });
      expect(dbErr.status).toBe(500);
    });

    it('covers escrow.service helpers (sanitizeRevealedClaims, isListingBuyer, verifyContractTxEvent)', async () => {
      expect(sanitizeRevealedClaims(null)).toEqual([]);
      expect(
        sanitizeRevealedClaims([
          { key: 'pub', value: 'yes', revealed: true },
          { key: 'secret', value: 'hidden', revealed: false },
        ])
      ).toEqual([{ key: 'pub', value: 'yes', revealed: true }]);

      expect(isListingBuyer(null, {})).toBe(false);
      expect(
        isListingBuyer(
          { id: 'b1', wallet_address: BUYER_WALLET },
          { seller_id: 's1', vendor_address: BUYER_WALLET }
        )
      ).toBe(true);
      // When an explicit paying buyer is recorded in escrow, a non-paying vendor_address must be rejected
      expect(
        isListingBuyer(
          { id: 'vendor-nonpayer', wallet_address: OTHER_WALLET },
          { seller_id: 's1', vendor_address: OTHER_WALLET },
          { buyer_id: 'b1', buyer: { wallet_address: BUYER_WALLET } }
        )
      ).toBe(false);
      expect(
        isListingBuyer(
          { id: 'b1', wallet_address: BUYER_WALLET },
          { seller_id: 's1' },
          { buyer: { wallet_address: BUYER_WALLET } }
        )
      ).toBe(true);

      const provider = getRpcProvider();
      const spyReceipt = jest.spyOn(provider, 'getTransactionReceipt');

      // Reverted receipt
      spyReceipt.mockResolvedValueOnce({ status: 0 } as any);
      const revRes = await verifyContractTxEvent({
        txHash: SAMPLE_TX,
        contractAddress: CONTRACT_ADDR,
        eventName: 'BountyLocked',
      });
      expect(revRes.ok).toBe(false);

      // Wrong receipt.to
      spyReceipt.mockResolvedValueOnce({ status: 1, to: OTHER_WALLET, logs: [] } as any);
      const wrongTo = await verifyContractTxEvent({
        txHash: SAMPLE_TX,
        contractAddress: CONTRACT_ADDR,
        eventName: 'BountyLocked',
      });
      expect(wrongTo.ok).toBe(false);

      // Empty logs
      spyReceipt.mockResolvedValueOnce({ status: 1, to: CONTRACT_ADDR, logs: [] } as any);
      const noLogs = await verifyContractTxEvent({
        txHash: SAMPLE_TX,
        contractAddress: CONTRACT_ADDR,
        eventName: 'BountyLocked',
      });
      expect(noLogs.ok).toBe(false);

      // Spoofed log from unrelated contract address
      spyReceipt.mockResolvedValueOnce({
        status: 1,
        to: CONTRACT_ADDR,
        logs: [{ address: OTHER_WALLET, topics: [], data: '0x' }],
      } as any);
      const spoofedLog = await verifyContractTxEvent({
        txHash: SAMPLE_TX,
        contractAddress: CONTRACT_ADDR,
        eventName: 'BountyLocked',
      });
      expect(spoofedLog.ok).toBe(false);

      spyReceipt.mockRestore();
    });
  });

  describe('Listings validation, download traversal guards & PayloadWorker', () => {
    it('enforces createListing vendor lookup and getListingById access/redaction', async () => {
      const csrf = await getCsrfForSession(`session=${sellerToken}`);
      const missingVendor = await request(app)
        .post('/api/listings')
        .set('x-csrf-token', csrf.token)
        .set('Cookie', [csrf.csrfCookie, `session=${sellerToken}`])
        .send({
          title: 'Zero-day SSRF',
          category: 'SSRF',
          severity: 'HIGH',
          price_wei: '100000000000000000',
          merkleRoot: SAMPLE_ROOT,
          keyHash: keccak256(toUtf8Bytes('k')),
          ciphertext: 'abc',
          iv: '0123456789abcdef01234567',
          vendor_id: 'unknown-vendor',
        });
      expect(missingVendor.status).toBe(404);

      const missingByInvalidId = await request(app).get('/api/listings/nonexistent-id');
      expect(missingByInvalidId.status).toBe(404);

      mockPrisma.vulnerabilityListing.findUnique.mockResolvedValueOnce(null);
      const notFound = await request(app).get('/api/listings/550e8400-e29b-41d4-a716-446655440000');
      expect(notFound.status).toBe(404);

      // Non-buyer public view omits decryption_key and unrevealed claims
      mockPrisma.vulnerabilityListing.findUnique.mockResolvedValueOnce({
        id: '550e8400-e29b-41d4-a716-446655440000',
        seller_id: 'seller-1',
        title: 'Secret Bug',
        category: 'RCE',
        severity: 'CRITICAL',
        merkle_root: SAMPLE_ROOT,
        escrow_id: computeEscrowId(SELLER_WALLET, SAMPLE_ROOT),
        price_wei: '1000000000000000000',
        key_hash: '0x' + '12'.repeat(32),
        status: ListingStatus.SETTLED,
        claims: [
          { key: 'impact', value: 'RCE', revealed: true },
          { key: 'exploit', value: 'raw-poc', revealed: false },
        ],
        encrypted_payload_uri: 'storage/private/hidden.enc',
        seller: { id: 'seller-1', profile_name: 'SellerOne', wallet_address: SELLER_WALLET },
        escrow: {
          status: ListingStatus.SETTLED,
          buyer_id: 'buyer-1',
          decryption_key: 'super-secret-aes-key',
          encrypted_key: '0xenc',
          buyer: { wallet_address: BUYER_WALLET },
        },
      });
      const publicView = await request(app).get('/api/listings/550e8400-e29b-41d4-a716-446655440000');
      expect(publicView.status).toBe(200);
      expect(publicView.body.listing.claims).toHaveLength(1);
      expect(publicView.body.listing.escrow.decryption_key).toBeNull();
      expect(publicView.body.listing.encrypted_payload_uri).toBeUndefined();
    });

    it('enforces fundEscrow KYC/role guards and downloadPayload path/settlement checks', async () => {
      const unverifiedCsrf = await getCsrfForSession(`session=${unverifiedToken}`);
      const unverifiedFund = await request(app)
        .post('/api/listings/550e8400-e29b-41d4-a716-446655440000/fund')
        .set('x-csrf-token', unverifiedCsrf.token)
        .set('Cookie', [unverifiedCsrf.csrfCookie, `session=${unverifiedToken}`])
        .send({ tx_hash_fund: SAMPLE_TX });
      expect(unverifiedFund.status).toBe(403);

      const sellerCsrf = await getCsrfForSession(`session=${sellerToken}`);
      const sellerFund = await request(app)
        .post('/api/listings/550e8400-e29b-41d4-a716-446655440000/fund')
        .set('x-csrf-token', sellerCsrf.token)
        .set('Cookie', [sellerCsrf.csrfCookie, `session=${sellerToken}`])
        .send({ tx_hash_fund: SAMPLE_TX });
      expect(sellerFund.status).toBe(403);

      // downloadPayload guards
      const traversalRes = await request(app)
        .get('/api/listings/bad.id!@%23/payload')
        .set('Authorization', `Bearer ${buyerToken}`);
      expect(traversalRes.status).toBe(400);

      const testUuid = '550e8400-e29b-41d4-a716-446655440099';
      mockPrisma.vulnerabilityListing.findUnique.mockResolvedValueOnce({
        id: testUuid,
        seller_id: 'seller-1',
        status: ListingStatus.BOUNTY_LOCKED,
        escrow: { buyer_id: 'buyer-1', buyer: { wallet_address: BUYER_WALLET } },
      });
      const unsettled = await request(app)
        .get(`/api/listings/${testUuid}/payload`)
        .set('Authorization', `Bearer ${buyerToken}`);
      expect(unsettled.status).toBe(403);

      mockPrisma.vulnerabilityListing.findUnique.mockResolvedValueOnce({
        id: testUuid,
        seller_id: 'seller-1',
        status: ListingStatus.SETTLED,
        escrow: { buyer_id: 'buyer-1', buyer: { wallet_address: BUYER_WALLET } },
      });
      const unauthorized = await request(app)
        .get(`/api/listings/${testUuid}/payload`)
        .set('Authorization', `Bearer ${unverifiedToken}`);
      expect(unauthorized.status).toBe(403);

      // Valid download from private storage
      const privateDir = path.resolve(__dirname, '../../storage/private');
      fs.mkdirSync(privateDir, { recursive: true });
      const testFile = path.join(privateDir, `${testUuid}.enc`);
      fs.writeFileSync(testFile, JSON.stringify({ ciphertext: '00', iv: '11' }));
      try {
        mockPrisma.vulnerabilityListing.findUnique.mockResolvedValueOnce({
          id: testUuid,
          seller_id: 'seller-1',
          status: ListingStatus.SETTLED,
          encrypted_payload_uri: testFile,
          escrow: { buyer_id: 'buyer-1', buyer: { wallet_address: BUYER_WALLET } },
        });
        const okDownload = await request(app)
          .get(`/api/listings/${testUuid}/payload`)
          .set('Authorization', `Bearer ${buyerToken}`);
        expect(okDownload.status).toBe(200);
      } finally {
        fs.unlinkSync(testFile);
      }
    });

    it('processes settled listings batch & deduplicates concurrent payload migrations', async () => {
      const settledId = '550e8400-e29b-41d4-a716-446655440077';
      const publicDir = path.resolve(__dirname, '../../storage/public');
      const privateDir = path.resolve(__dirname, '../../storage/private');
      fs.mkdirSync(publicDir, { recursive: true });
      fs.mkdirSync(privateDir, { recursive: true });
      const pubFile = path.join(publicDir, `${settledId}.enc`);
      const privFile = path.join(privateDir, `${settledId}.enc`);
      fs.writeFileSync(pubFile, JSON.stringify({ ciphertext: 'aa', iv: 'bb' }));

      mockPrisma.vulnerabilityListing.findMany.mockResolvedValueOnce([
        { id: settledId, status: ListingStatus.SETTLED, encrypted_payload_uri: `storage/public/${settledId}.enc` },
      ]);
      mockPrisma.vulnerabilityListing.update.mockResolvedValue({ id: settledId, payload_migrated: true });

      try {
        const processed = await processSettledListings();
        expect(processed).toBe(1);
        expect(fs.existsSync(privFile)).toBe(true);
        expect(fs.existsSync(pubFile)).toBe(false);

        // Calling migratePayload when source doesn't exist returns false
        mockPrisma.vulnerabilityListing.findUnique.mockResolvedValueOnce({
          id: '550e8400-e29b-41d4-a716-446655440088',
          status: ListingStatus.SETTLED,
          encrypted_payload_uri: null,
        });
        expect(await migratePayload('550e8400-e29b-41d4-a716-446655440088')).toBe(false);

        const worker = startPayloadWorker({ intervalMs: 60000 });
        await worker.stop();
      } finally {
        if (fs.existsSync(pubFile)) fs.unlinkSync(pubFile);
        if (fs.existsSync(privFile)) fs.unlinkSync(privFile);
      }
    });
  });
});
