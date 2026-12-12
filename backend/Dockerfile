# Production Dockerfile for ZeroVault Backend (build context: monorepo root)
FROM node:22-alpine AS builder

RUN corepack enable && corepack prepare pnpm@11.24.0 --activate

WORKDIR /app

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY shared/package.json ./shared/
COPY backend/package.json ./backend/
COPY contracts/package.json ./contracts/
COPY frontend/package.json ./frontend/

RUN pnpm install --frozen-lockfile --filter @zerovault/shared --filter backend...

COPY shared ./shared
COPY backend/tsconfig.json ./backend/
COPY backend/prisma ./backend/prisma/
COPY backend/src ./backend/src/

RUN pnpm --filter @zerovault/shared build
RUN pnpm --filter backend build
RUN pnpm --filter backend --prod deploy /app/deploy
RUN mkdir -p /app/deploy/prisma && cp -r /app/backend/prisma/* /app/deploy/prisma/ && \
    /app/node_modules/.bin/prisma generate --schema=/app/deploy/prisma/schema.prisma

# ---------------------------------------------
# Runner stage
# ---------------------------------------------
FROM node:22-alpine AS runner

RUN apk add --no-cache openssl

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 zerovault

COPY --from=builder --chown=zerovault:nodejs /app/deploy ./
COPY --from=builder --chown=zerovault:nodejs /app/backend/dist ./dist

RUN mkdir -p storage/public storage/private && \
    chown -R zerovault:nodejs /app/storage

USER zerovault

EXPOSE 3001

CMD ["node", "dist/index.js"]
