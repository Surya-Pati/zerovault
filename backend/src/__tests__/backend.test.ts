process.env.JWT_SECRET = process.env.JWT_SECRET || 'supersecret_change_me_in_prod_test_min_32_chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'csrfsecret_min16chars';
process.env.ZEROVAULT_CONTRACT_ADDRESS =
  process.env.ZEROVAULT_CONTRACT_ADDRESS || '0xd99501e8a7CE41fFb1DdEF4ca288B57Cf9966091';

import request from 'supertest';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../auth/auth.middleware';
import { JsonRpcProvider, Interface, keccak256, toUtf8Bytes } from 'ethers';
import { ZEROVAULT_ABI, computeEscrowId } from '@zerovault/shared';
import path from 'path';
import fs from 'fs';
import { getCsrfForSession } from './helpers';
import { destroyRpcProviders } from '../services/escrow.service';
import { migratePayload } from '../services/payloadWorker';

const rawKeyHex = '51817fde805258957d8b68186c708b11ac91c5ddb134e031086afb9063229fea';
const keyHash = keccak256(toUtf8Bytes(rawKeyHex)).toLowerCase();
const merkleRoot = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

const COMMIT_TX_HASH = '0x0000000000000000000000000000000000000000000000000000000000000001';
const FUND_TX_HASH = '0x1111111111111111111111111111111111111111111111111111111111111111';
const SETTLE_TX_HASH = '0x2222222222222222222222222222222222222222222222222222222222222222';

const mockResearcher = {
  id: 'researcher-123',
  wallet_address: '0x1111111111111111111111111111111111111111',
  role: 'RESEARCHER',
  profile_name: 'TestResearcher',
};

const mockBuyer = {
  id: 'buyer-123',
  wallet_address: '0x2222222222222222222222222222222222222222',
  role: 'BUYER',
  verified_buyer: true,
  profile_name: 'TestBuyer',
};

const expectedEscrowId = computeEscrowId(mockResearcher.wallet_address, merkleRoot);

let inMemoryListing: any = null;
let inMemoryEscrow: any = null;

jest.mock('@prisma/client', () => {
  const mockClient: any = {
    $transaction: jest.fn().mockImplementation(async (arg: any) => {
      if (typeof arg === 'function') {
        return arg(mockClient);
      }
      return Promise.all(arg);
    }),
    user: {
      findUnique: jest.fn().mockImplementation(({ where }) => {
        if (where.id === 'researcher-123') return Promise.resolve(mockResearcher);
        if (where.id === 'buyer-123') return Promise.resolve(mockBuyer);
        return Promise.resolve(null);
      }),
      findFirst: jest.fn().mockImplementation(() => Promise.resolve(null)),
    },
    vulnerabilityListing: {
      create: jest.fn().mockImplementation(({ data }) => {
        inMemoryListing = {
          id: data.id || 'listing-test-uuid',
          status: 'CREATED',
          created_at: new Date(),
          escrow: null,
          key_hash: keyHash,
          seller: mockResearcher,
          ...data,
        };
        return Promise.resolve(inMemoryListing);
      }),
      findMany: jest.fn().mockImplementation(() => {
        return Promise.resolve(inMemoryListing ? [{ ...inMemoryListing, escrow: inMemoryEscrow }] : []);
      }),
      count: jest.fn().mockImplementation(() => Promise.resolve(inMemoryListing ? 1 : 0)),
      findUnique: jest.fn().mockImplementation(({ where }) => {
        if (inMemoryListing && inMemoryListing.id === where.id) {
          return Promise.resolve({
            ...inMemoryListing,
            escrow: inMemoryEscrow,
            seller: mockResearcher,
          });
        }
        return Promise.resolve(null);
      }),
      update: jest.fn().mockImplementation(({ where, data }) => {
        if (inMemoryListing && inMemoryListing.id === where.id) {
          inMemoryListing = { ...inMemoryListing, ...data };
          return Promise.resolve({
            ...inMemoryListing,
            escrow: inMemoryEscrow,
          });
        }
        return Promise.resolve(null);
      }),
    },
    escrowTransaction: {
      findUnique: jest.fn().mockImplementation(() => Promise.resolve(inMemoryEscrow)),
      create: jest.fn().mockImplementation(({ data }) => {
        inMemoryEscrow = {
          id: 'escrow-test-uuid',
          status: 'BOUNTY_LOCKED',
          bounty_locked_at: new Date(),
          buyer: mockBuyer,
          ...data,
        };
        return Promise.resolve(inMemoryEscrow);
      }),
      update: jest.fn().mockImplementation(({ data }) => {
        inMemoryEscrow = { ...inMemoryEscrow, ...data };
        return Promise.resolve(inMemoryEscrow);
      }),
      upsert: jest.fn().mockImplementation(({ update, create }) => {
        if (inMemoryEscrow) {
          inMemoryEscrow = { ...inMemoryEscrow, ...update };
        } else {
          inMemoryEscrow = { id: 'escrow-test-uuid', buyer: mockBuyer, ...create };
        }
        return Promise.resolve(inMemoryEscrow);
      }),
    },
  };

  return {
    PrismaClient: jest.fn().mockImplementation(() => mockClient),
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

import app from '../app';

describe('ZeroVault Backend Integration Tests', () => {
  let listingId: string;

  const researcherToken = jwt.sign({ userId: 'researcher-123', role: 'RESEARCHER' }, JWT_SECRET, {
    expiresIn: '1h',
  });
  const buyerToken = jwt.sign({ userId: 'buyer-123', role: 'BUYER' }, JWT_SECRET, {
    expiresIn: '1h',
  });

  const researcherCookie = `session=${researcherToken}`;
  const buyerCookie = `session=${buyerToken}`;

  beforeAll(() => {
    const iface = new Interface(ZEROVAULT_ABI);
    const contractAddress =
      process.env.ZEROVAULT_CONTRACT_ADDRESS || '0xd99501e8a7CE41fFb1DdEF4ca288B57Cf9966091';

    jest
      .spyOn(JsonRpcProvider.prototype, 'getTransactionReceipt')
      .mockImplementation(async (hash: string): Promise<any> => {
        if (hash === COMMIT_TX_HASH) {
          const log = iface.encodeEventLog(iface.getEvent('VulnerabilityCommitted')!, [
            expectedEscrowId,
            merkleRoot,
            mockResearcher.wallet_address,
            '0x0000000000000000000000000000000000000000',
            keyHash,
            BigInt('1000000000000000000'),
            '0x' + 'cc'.repeat(32),
          ]);
          return {
            status: 1,
            to: contractAddress,
            logs: [{ ...log, address: contractAddress }],
          };
        }
        if (hash === FUND_TX_HASH) {
          const log = iface.encodeEventLog(iface.getEvent('BountyLocked')!, [
            expectedEscrowId,
            mockBuyer.wallet_address,
            BigInt('1000000000000000000'),
            '0x02' + '11'.repeat(32),
          ]);
          return {
            status: 1,
            to: contractAddress,
            logs: [{ ...log, address: contractAddress }],
          };
        }
        if (hash === SETTLE_TX_HASH) {
          const mockEncryptedKey = '0x' + 'aa'.repeat(93);
          const log = iface.encodeEventLog(iface.getEvent('SettlementConfirmed')!, [
            expectedEscrowId,
            keyHash,
            mockEncryptedKey,
          ]);
          return {
            status: 1,
            to: contractAddress,
            logs: [{ ...log, address: contractAddress }],
          };
        }
        return null;
      });
  });

  afterAll(async () => {
    if (listingId) {
      await migratePayload(listingId).catch(() => {});
      const priv = path.join(__dirname, '../../storage/private', `${listingId}.enc`);
      const pub = path.join(__dirname, '../../storage/public', `${listingId}.enc`);
      if (fs.existsSync(priv)) fs.unlinkSync(priv);
      if (fs.existsSync(pub)) fs.unlinkSync(pub);
    }
    jest.restoreAllMocks();
    destroyRpcProviders();
  });

  it('GET /api/health should return status ok', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /api/auth/csrf-token should return a CSRF token and set cookie', async () => {
    const res = await request(app).get('/api/auth/csrf-token');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('csrfToken');
  });

  it('GET /api/auth/nonce should return SIWE nonce text', async () => {
    const res = await request(app).get('/api/auth/nonce');
    expect(res.status).toBe(200);
    expect(typeof res.text).toBe('string');
    expect(res.text.length).toBeGreaterThan(8);
  });

  it('POST /api/listings should create a new vulnerability listing without leaking file paths', async () => {
    const { token, csrfCookie } = await getCsrfForSession(researcherCookie);

    const res = await request(app)
      .post('/api/listings')
      .set('x-csrf-token', token)
      .set('Cookie', [csrfCookie, researcherCookie])
      .send({
        title: 'Critical Buffer Overflow in Linux Kernel',
        category: 'Kernel',
        severity: 'CRITICAL',
        price_wei: '1000000000000000000',
        claims: [
          { key: 'title', value: 'Critical Buffer Overflow', revealed: true, proof: ['0x' + 'aa'.repeat(32)] },
        ],
        ciphertext: 'base64EncodedCiphertextPayload==',
        iv: '0123456789abcdef01234567',
        keyHash,
        merkleRoot,
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.listing).toHaveProperty('id');
    expect(res.body.listing.merkle_root).toBe(merkleRoot);
    expect(res.body.listing.escrow_id).toBe(expectedEscrowId);
    expect(res.body.listing.encrypted_payload_uri).toBeUndefined();

    listingId = res.body.listing.id;
  });

  it('GET /api/listings should return listings with pagination metadata', async () => {
    const res = await request(app).get('/api/listings?page=1&limit=10');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.listings)).toBe(true);
    expect(res.body.pagination).toBeDefined();
    expect(res.body.pagination.page).toBe(1);
    expect(res.body.pagination.limit).toBe(10);
    expect(res.body.pagination.total).toBeGreaterThanOrEqual(1);
  });

  it('GET /api/listings/:id should return listing details without seller password_hash or email', async () => {
    const res = await request(app).get(`/api/listings/${listingId}`);
    expect(res.status).toBe(200);
    expect(res.body.listing.id).toBe(listingId);
    expect(res.body.listing.status).toBe('CREATED');
    expect(res.body.listing.seller).not.toHaveProperty('password_hash');
    expect(res.body.listing.seller).not.toHaveProperty('email');
    expect(res.body.listing).not.toHaveProperty('encrypted_payload_uri');
  });

  it('POST /api/listings/:id/commit should verify tx_hash_commit and set status to COMMITTED', async () => {
    const { token, csrfCookie } = await getCsrfForSession(researcherCookie);

    const res = await request(app)
      .post(`/api/listings/${listingId}/commit`)
      .set('x-csrf-token', token)
      .set('Cookie', [csrfCookie, researcherCookie])
      .send({ tx_hash_commit: COMMIT_TX_HASH });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.listing.status).toBe('COMMITTED');
  });

  it('POST /api/listings/:id/fund should transition listing status to BOUNTY_LOCKED', async () => {
    const { token, csrfCookie } = await getCsrfForSession(buyerCookie);

    const res = await request(app)
      .post(`/api/listings/${listingId}/fund`)
      .set('x-csrf-token', token)
      .set('Cookie', [csrfCookie, buyerCookie])
      .send({ tx_hash_fund: FUND_TX_HASH });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.listing.status).toBe('BOUNTY_LOCKED');
  });

  it('POST /api/listings/:id/settle should transition listing status to SETTLED', async () => {
    const { token, csrfCookie } = await getCsrfForSession(researcherCookie);

    const res = await request(app)
      .post(`/api/listings/${listingId}/settle`)
      .set('x-csrf-token', token)
      .set('Cookie', [csrfCookie, researcherCookie])
      .send({
        tx_hash_settle: SETTLE_TX_HASH,
        decryptionKey: rawKeyHex,
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.listing.status).toBe('SETTLED');
  });

  it('POST /api/listings/:id/commit should reject downgrading a SETTLED listing', async () => {
    const { token, csrfCookie } = await getCsrfForSession(researcherCookie);

    const res = await request(app)
      .post(`/api/listings/${listingId}/commit`)
      .set('x-csrf-token', token)
      .set('Cookie', [csrfCookie, researcherCookie])
      .send({ tx_hash_commit: COMMIT_TX_HASH });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Cannot commit listing in status SETTLED');
  });

  it('GET /api/listings/:id/payload should allow downloading private payload', async () => {
    const res = await request(app)
      .get(`/api/listings/${listingId}/payload`)
      .set('Cookie', [buyerCookie]);

    expect(res.status).toBe(200);
    expect(res.header['content-type']).toContain('application/octet-stream');
  });
});
