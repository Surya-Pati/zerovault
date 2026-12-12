import fs from 'fs';
import path from 'path';
import { ListingStatus } from '@prisma/client';
import prisma from '../prisma';

// Configurable storage paths
export const PUBLIC_STORAGE_DIR =
  process.env.PUBLIC_STORAGE_DIR || path.join(__dirname, '../../storage/public');
export const PRIVATE_STORAGE_DIR =
  process.env.PRIVATE_STORAGE_DIR || path.join(__dirname, '../../storage/private');

export interface PayloadWorkerOptions {
  intervalMs?: number;
}

const inFlightMigrations = new Map<string, Promise<boolean>>();

/**
 * Ensures public and private storage directories exist.
 */
export function ensureStorageDirectories(): void {
  if (!fs.existsSync(PUBLIC_STORAGE_DIR)) {
    fs.mkdirSync(PUBLIC_STORAGE_DIR, { recursive: true });
  }
  if (!fs.existsSync(PRIVATE_STORAGE_DIR)) {
    fs.mkdirSync(PRIVATE_STORAGE_DIR, { recursive: true });
  }
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

interface MigratableListing {
  id: string;
  status: ListingStatus;
  encrypted_payload_uri: string | null;
}

async function performMigratePayload(
  listingId: string,
  preloadedListing?: MigratableListing
): Promise<boolean> {
  ensureStorageDirectories();

  const listing =
    preloadedListing ??
    (await prisma.vulnerabilityListing.findUnique({
      where: { id: listingId },
      select: { id: true, status: true, encrypted_payload_uri: true },
    }));

  if (!listing) {
    console.warn(`[PayloadWorker] Listing ${listingId} not found`);
    return false;
  }

  if (listing.status !== ListingStatus.SETTLED) {
    console.log(
      `[PayloadWorker] Listing ${listingId} is not SETTLED (current status: ${listing.status}). Skipping migration.`
    );
    return false;
  }

  let sourcePath: string | null = null;
  let filename = `${listingId}.enc`;

  if (listing.encrypted_payload_uri) {
    const rawUri = listing.encrypted_payload_uri;
    const baseName = path.basename(rawUri);
    filename = baseName;

    if (await fileExists(rawUri)) {
      sourcePath = rawUri;
    } else {
      const candidatePublicPath = path.join(PUBLIC_STORAGE_DIR, baseName);
      if (await fileExists(candidatePublicPath)) {
        sourcePath = candidatePublicPath;
      }
    }
  } else {
    const candidatePublicPath = path.join(PUBLIC_STORAGE_DIR, filename);
    if (await fileExists(candidatePublicPath)) {
      sourcePath = candidatePublicPath;
    }
  }

  if (!sourcePath) {
    const fallbackPath = path.join(PUBLIC_STORAGE_DIR, `${listingId}.enc`);
    if (await fileExists(fallbackPath)) {
      sourcePath = fallbackPath;
      filename = `${listingId}.enc`;
    }
  }

  const targetPath = path.join(PRIVATE_STORAGE_DIR, filename);

  if (!sourcePath) {
    if (await fileExists(targetPath)) {
      return true;
    }
    return false;
  }

  const resolvedSource = path.resolve(sourcePath);
  const resolvedTarget = path.resolve(targetPath);

  if (resolvedSource === resolvedTarget) {
    return true;
  }

  const tempTargetPath = path.join(
    PRIVATE_STORAGE_DIR,
    `.tmp-${filename}-${process.pid}-${Date.now()}`
  );

  try {
    // Atomic write-then-rename prevents partial reads or concurrent truncation
    await fs.promises.copyFile(sourcePath, tempTargetPath);
    await fs.promises.rename(tempTargetPath, targetPath);

    if (await fileExists(sourcePath)) {
      await fs.promises.unlink(sourcePath);
    }

    const relativePrivateUri = path.join('storage/private', filename).replace(/\\/g, '/');
    await prisma.vulnerabilityListing.update({
      where: { id: listingId },
      data: {
        encrypted_payload_uri: relativePrivateUri,
        payload_migrated: true,
      },
    });

    console.log(
      `[PayloadWorker] Successfully migrated payload for listing ${listingId} to ${targetPath} and deleted public copy.`
    );
    return true;
  } catch (err) {
    await fs.promises.unlink(tempTargetPath).catch(() => {});
    console.error(`[PayloadWorker] Error migrating payload for listing ${listingId}:`, err);
    throw err;
  }
}

/**
 * Moves an encrypted payload file from public storage to private storage
 * for a given settled listing with per-listing concurrency deduplication.
 */
export async function migratePayload(
  listingId: string,
  preloadedListing?: MigratableListing
): Promise<boolean> {
  const existing = inFlightMigrations.get(listingId);
  if (existing) {
    return existing;
  }

  const promise = performMigratePayload(listingId, preloadedListing).finally(() => {
    inFlightMigrations.delete(listingId);
  });
  inFlightMigrations.set(listingId, promise);
  return promise;
}

/**
 * Sweeps unmigrated SETTLED listings (bounded batch) and moves public payloads to private storage.
 */
export async function processSettledListings(): Promise<number> {
  ensureStorageDirectories();

  const settledListings = await prisma.vulnerabilityListing.findMany({
    where: {
      status: ListingStatus.SETTLED,
      payload_migrated: false,
    },
    select: {
      id: true,
      status: true,
      encrypted_payload_uri: true,
    },
    take: 50,
  });

  let count = 0;
  for (const listing of settledListings) {
    try {
      const migrated = await migratePayload(listing.id, listing);
      if (migrated) count++;
    } catch (err) {
      console.error(`[PayloadWorker] Failed processing listing ${listing.id}:`, err);
    }
  }

  return count;
}

/**
 * Starts the background payload migration fallback sweep worker.
 */
export function startPayloadWorker(options?: PayloadWorkerOptions) {
  ensureStorageDirectories();

  const intervalMs = options?.intervalMs ?? 30000;
  let activeSweep: Promise<void> | null = null;
  let stopped = false;

  const runSweep = (): Promise<void> => {
    if (stopped) return activeSweep ?? Promise.resolve();
    if (activeSweep) return activeSweep;

    activeSweep = (async () => {
      try {
        await processSettledListings();
      } catch (err) {
        console.error('[PayloadWorker] Sweep error:', err);
      } finally {
        activeSweep = null;
      }
    })();
    return activeSweep;
  };

  console.log(`[PayloadWorker] Starting background payload migration worker (interval: ${intervalMs}ms)...`);
  void runSweep();

  const timer = setInterval(() => {
    void runSweep();
  }, intervalMs);
  timer.unref?.();

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (activeSweep) {
        await activeSweep;
      }
      console.log('[PayloadWorker] Worker stopped.');
    },
  };
}
