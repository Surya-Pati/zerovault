import { Request, Response } from 'express';
import { Role } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { generateNonce, SiweMessage } from 'siwe';
import { z } from 'zod';
import { generateCsrfToken, JWT_SECRET } from './auth.middleware';
import prisma from '../prisma';

// ─── Zod Validation Schemas ─────────────────────────────────────────
const verifySiweSchema = z.object({
  message: z.string().min(1, 'SIWE message is required'),
  signature: z.string().min(1, 'Signature is required'),
  role: z.enum([Role.RESEARCHER, Role.BUYER]).optional(),
});

// ─── Pre-parsed Allowed Hosts ───────────────────────────────────────
const RAW_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim())
  : ['http://localhost:3000', 'http://127.0.0.1:3000'];

const ALLOWED_HOSTS = RAW_ORIGINS.map((o) => {
  try {
    return new URL(o).host;
  } catch {
    return o;
  }
});

// ─── Server-Side Single-Use SIWE Nonce Store ────────────────────────
const NONCE_TTL_MS = 5 * 60 * 1000;
const issuedNonces = new Map<string, number>();

function pruneExpiredNonces(now: number): void {
  for (const [nonce, expiresAt] of issuedNonces.entries()) {
    if (expiresAt <= now) {
      issuedNonces.delete(nonce);
    }
  }
}

// ─── Cookie Config ──────────────────────────────────────────────────
const cookieConfig = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict' as const,
  maxAge: 24 * 60 * 60 * 1000, // 24 hours
  path: '/',
};

// ─── CSRF Token ─────────────────────────────────────────────────────
export const getCsrfToken = (req: Request, res: Response) => {
  const token = generateCsrfToken(req, res);
  res.json({ csrfToken: token });
};

// ─── SIWE Nonce ─────────────────────────────────────────────────────
export const getNonce = (_req: Request, res: Response) => {
  const now = Date.now();
  if (issuedNonces.size > 1000) {
    pruneExpiredNonces(now);
  }
  const nonce = generateNonce();
  issuedNonces.set(nonce, now + NONCE_TTL_MS);

  res.cookie('siwe-nonce', nonce, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: NONCE_TTL_MS,
    path: '/',
  });
  res.setHeader('Content-Type', 'text/plain');
  res.send(nonce);
};

// ─── SIWE Verify ────────────────────────────────────────────────────
export const verifySiwe = async (req: Request, res: Response) => {
  const parseResult = verifySiweSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({ error: 'Validation failed' });
  }

  const { message, signature, role } = parseResult.data;
  const storedNonce = req.cookies?.['siwe-nonce'];
  if (!storedNonce) {
    return res.status(401).json({ error: 'Nonce missing or expired. Please try again.' });
  }

  // Atomically consume server-side nonce to prevent replay
  const nonceExpiry = issuedNonces.get(storedNonce);
  issuedNonces.delete(storedNonce);
  res.clearCookie('siwe-nonce');

  if (!nonceExpiry || Date.now() > nonceExpiry) {
    return res.status(401).json({ error: 'Nonce missing, expired, or already used. Please try again.' });
  }

  try {
    const siweMessage = new SiweMessage(message);

    const expectedDomain = ALLOWED_HOSTS.includes(siweMessage.domain)
      ? siweMessage.domain
      : ALLOWED_HOSTS[0] || 'localhost:3000';

    const result = await siweMessage.verify(
      {
        signature,
        nonce: storedNonce,
        domain: expectedDomain,
        time: new Date().toISOString(),
      },
      { suppressExceptions: true }
    );

    if (!result.success) {
      return res.status(401).json({ error: 'Invalid signature' });
    }

    const wallet_address = result.data.address.toLowerCase();

    let user = await prisma.user.findUnique({
      where: { wallet_address },
    });

    if (user) {
      if (role) {
        return res.status(409).json({
          error:
            'Strict Security Enforced: This wallet is already registered. Role modification is not allowed. Please use the Login page.',
        });
      }
    } else {
      if (!role) {
        return res.status(400).json({ error: 'Role is required for new registration (RESEARCHER or BUYER)' });
      }
      const baseProfileName = `${role === 'BUYER' ? 'Buyer' : 'Researcher'}-${wallet_address.slice(2, 6).toUpperCase()}${wallet_address.slice(-4).toUpperCase()}`;
      try {
        user = await prisma.user.create({
          data: {
            wallet_address,
            role,
            profile_name: baseProfileName,
          },
        });
      } catch (createErr: any) {
        if (createErr?.code === 'P2002') {
          const target = Array.isArray(createErr?.meta?.target)
            ? createErr.meta.target
            : typeof createErr?.meta?.target === 'string'
            ? [createErr.meta.target]
            : [];
          if (target.some((t: string) => t.includes('wallet_address'))) {
            const existing = await prisma.user.findUnique({ where: { wallet_address } });
            if (existing) {
              user = existing;
            } else {
              throw createErr;
            }
          } else {
            const randomSuffix = Math.floor(1000 + Math.random() * 9000);
            user = await prisma.user.create({
              data: {
                wallet_address,
                role,
                profile_name: `${baseProfileName}-${randomSuffix}`,
              },
            });
          }
        } else {
          throw createErr;
        }
      }
    }

    const token = jwt.sign({ userId: user.id, role: user.role }, JWT_SECRET, { expiresIn: '24h' });
    res.cookie('session', token, cookieConfig);
    res.cookie('is_logged_in', '1', { ...cookieConfig, httpOnly: false });

    return res.json({
      token,
      user: {
        id: user.id,
        wallet_address: user.wallet_address,
        role: user.role,
        verified_buyer: user.verified_buyer,
      },
    });
  } catch (error) {
    console.error('[Auth] SIWE verification error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// ─── Logout ─────────────────────────────────────────────────────────
export const logout = (_req: Request, res: Response) => {
  const { maxAge: _maxAge, ...clearConfig } = cookieConfig;
  res.clearCookie('session', clearConfig);
  res.clearCookie('is_logged_in', { ...clearConfig, httpOnly: false });
  res.json({ success: true });
};

// ─── Get Current User ───────────────────────────────────────────────
export const getMe = async (req: Request, res: Response) => {
  const user = (req as any).user;
  if (!user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  res.json({
    user: {
      id: user.id,
      email: user.email,
      wallet_address: user.wallet_address,
      role: user.role,
      verified_buyer: user.verified_buyer,
      profile_name: user.profile_name,
    },
  });
};

// ─── Get Buyers ─────────────────────────────────────────────────────
export const getBuyers = async (req: Request, res: Response) => {
  try {
    const rawLimit = Number(req.query.limit ?? 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 100;

    const buyers = await prisma.user.findMany({
      where: { role: 'BUYER' },
      take: limit,
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        profile_name: true,
        wallet_address: true,
        verified_buyer: true,
      },
    });
    res.json({ buyers });
  } catch {
    res.status(500).json({ error: 'Failed to fetch buyers' });
  }
};
