import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

import authRoutes from './auth/auth.routes';
import adminRoutes from './admin/admin.routes';
import listingsRoutes from './listings/listings.routes';

const app = express();

// Respect reverse-proxy X-Forwarded-For headers only when explicitly deployed behind a trusted proxy
if (process.env.TRUST_PROXY === 'true') {
  app.set('trust proxy', 1);
}

app.use((req, _res, next) => {
  console.log(`[API] ${req.method} ${req.url}`);
  next();
});

// ─── Security Headers ───────────────────────────────────────────────
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',')
  : ['http://localhost:3000', 'http://127.0.0.1:3000']
).map((o) => o.trim().replace(/\/+$/, ''));

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        connectSrc: ["'self'", ...ALLOWED_ORIGINS],
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);

// ─── CORS — restrict to known origins ───────────────────────────────
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const normalizedOrigin = origin.replace(/\/+$/, '');
      if (ALLOWED_ORIGINS.includes(normalizedOrigin)) {
        return callback(null, true);
      }
      return callback(new Error('CORS: Origin not allowed'));
    },
    credentials: true,
  })
);

// ─── Body parsing with size limit ───────────────────────────────────
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// ─── Rate Limiting ──────────────────────────────────────────────────
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'production' ? 100 : 5000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'production' ? 10 : 5000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts, please try again later.' },
});

app.use('/api/', generalLimiter);
app.use('/api/auth/verify-siwe', authLimiter);
app.use('/api/auth/nonce', authLimiter);

// ─── Routes ─────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/listings', listingsRoutes);

// ─── Global Error Handler ───────────────────────────────────────────
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err?.message?.includes('CORS')) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }

  const isCsrfError =
    (err as any)?.code === 'EBADCSRFTOKEN' ||
    Boolean(err?.message && err.message.toLowerCase().includes('csrf'));
  if (isCsrfError) {
    return res.status(403).json({ error: 'Invalid or missing CSRF token' });
  }

  console.error('[API Error]:', err.message);
  return res.status(500).json({ error: 'Internal server error' });
});

export default app;
