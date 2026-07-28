import { randomUUID } from 'node:crypto';

import { config } from '../config/env.js';
import { Asset } from '../models/Asset.js';
import { ApiError } from '../utils/ApiError.js';
import { sha256 } from '../utils/hash.js';
import { logger } from '../utils/logger.js';
import { purgeAssetFromEdge } from './edgeCacheService.js';
import { inspectImage } from './imageService.js';
import { purgeVariantsForAsset } from './variantService.js';
import {
  deleteObject,
  deleteObjectQuietly,
  getObjectStream,
  putObject,
} from './storageService.js';

const DUPLICATE_KEY = 11000;

/**
 * Validate -> hash -> dedupe -> upload -> record.
 *
 * Returns `{ asset, deduped }`; when `deduped` is true nothing was written to
 * R2 and the caller gets the pre-existing record back.
 */
export async function createAsset({ ownerId, buffer, isPrivate = false }) {
  if (!buffer?.length) {
    throw ApiError.badRequest('The uploaded file is empty.');
  }

  // multer already enforces this; re-check so the service is safe to call
  // from anywhere (scripts, future ingest workers).
  if (buffer.length > config.upload.maxBytes) {
    throw ApiError.payloadTooLarge(
      `File is larger than the ${formatBytes(config.upload.maxBytes)} limit.`,
      { maxBytes: config.upload.maxBytes, sizeBytes: buffer.length },
    );
  }

  const { mime, ext, width, height } = await inspectImage(buffer);
  const contentHash = sha256(buffer);

  const existing = await Asset.findOne({ ownerId, contentHash, status: 'active' });
  if (existing) {
    logger.info(`dedupe hit for owner=${ownerId} hash=${contentHash.slice(0, 12)}`);
    return { asset: await reconcileVisibility(existing, Boolean(isPrivate)), deduped: true };
  }

  // After the dedupe check: re-uploading bytes you already hold costs nothing,
  // so it should not be refused for being over quota.
  await assertWithinQuota(ownerId, buffer.length);

  const assetId = randomUUID();
  const originalKey = `originals/${assetId}.${ext}`;

  await putObject({
    key: originalKey,
    body: buffer,
    contentType: mime,
    metadata: { 'asset-id': assetId, 'owner-id': ownerId, 'content-hash': contentHash },
  });

  try {
    const asset = await Asset.create({
      assetId,
      ownerId,
      originalKey,
      contentHash,
      mimeType: mime,
      sizeBytes: buffer.length,
      width,
      height,
      isPrivate: Boolean(isPrivate),
      status: 'active',
    });
    return { asset, deduped: false };
  } catch (error) {
    // Two concurrent uploads of identical bytes: the unique index rejects the
    // loser. Drop the object we just wrote and return the winner's record.
    if (error?.code === DUPLICATE_KEY) {
      await deleteObjectQuietly(originalKey);
      const winner = await Asset.findOne({ ownerId, contentHash, status: 'active' });
      if (winner) return { asset: winner, deduped: true };
    }
    await deleteObjectQuietly(originalKey);
    throw error;
  }
}

/**
 * Dedupe matches on bytes alone, which used to mean a private upload silently
 * returned an existing *public* asset — the caller asked for privacy, got a
 * publicly fetchable URL, and nothing said so.
 *
 * Visibility now only ever tightens:
 *
 *   existing public  + upload private -> asset becomes private, caches purged
 *   existing private + upload public  -> stays private
 *
 * Escalating retroactively does revoke anonymous access to a URL that already
 * worked, but the same owner just asked for exactly that, and the alternative
 * is honouring the less safe of the two requests. The purge is not optional:
 * copies cached while the asset was public would otherwise keep being served
 * to anyone, since `public, max-age=31536000` is already out there.
 */
async function reconcileVisibility(asset, wantsPrivate) {
  if (asset.isPrivate || !wantsPrivate) return asset;

  asset.isPrivate = true;
  await asset.save();

  const purge = await purgeEverything(asset.assetId);
  logger.info(
    `asset ${asset.assetId} escalated to private on dedupe; purged ` +
      `${purge.variants?.count ?? 0} variant(s), ${purge.edge?.purged ?? 0} edge entrie(s)`,
  );

  return asset;
}

/**
 * Bytes held by an owner's active originals, and the headroom left.
 *
 * Variants are excluded: they are derived, the owner does not choose their
 * size, and counting them would let a stranger's transform requests consume
 * someone else's quota.
 */
export async function getOwnerUsage(ownerId) {
  const [row] = await Asset.aggregate([
    { $match: { ownerId, status: 'active' } },
    { $group: { _id: null, usedBytes: { $sum: '$sizeBytes' }, assetCount: { $sum: 1 } } },
  ]);

  const usedBytes = row?.usedBytes ?? 0;
  return {
    usedBytes,
    assetCount: row?.assetCount ?? 0,
    quotaBytes: config.upload.quotaBytes,
    remainingBytes: Math.max(config.upload.quotaBytes - usedBytes, 0),
  };
}

/**
 * Two uploads racing can both pass this and land slightly over quota. The
 * alternative is a transaction around the whole upload, which is a poor trade
 * for an overshoot bounded by one file.
 */
async function assertWithinQuota(ownerId, incomingBytes) {
  const usage = await getOwnerUsage(ownerId);

  if (usage.usedBytes + incomingBytes > usage.quotaBytes) {
    throw ApiError.quotaExceeded(
      `Storage quota exceeded. ${formatBytes(usage.quotaBytes)} allowed, ` +
        `${formatBytes(usage.usedBytes)} already used.`,
      {
        quotaBytes: usage.quotaBytes,
        usedBytes: usage.usedBytes,
        remainingBytes: usage.remainingBytes,
        incomingBytes,
      },
    );
  }
}

/** Look up an active asset. Authorization is the caller's job. */
export async function getActiveAsset(assetId) {
  const asset = await Asset.findOne({ assetId, status: 'active' });
  if (!asset) throw ApiError.notFound();
  return asset;
}

/** Look up an asset the requester owns, for management operations. */
export async function getOwnedAsset(assetId, ownerId) {
  const asset = await Asset.findOne({ assetId, status: 'active' });
  if (!asset) throw ApiError.notFound();
  if (asset.ownerId !== ownerId) throw ApiError.forbidden();
  return asset;
}

export async function openAssetStream(asset) {
  return getObjectStream(asset.originalKey);
}

/**
 * Soft-delete, then drop the object from R2.
 *
 * Order matters: the record is flipped first so delivery stops immediately. If
 * the R2 delete then fails the object is orphaned, which is recoverable (a
 * reaper can sweep by key), whereas the reverse leaves a live record pointing
 * at a missing file.
 */
export async function softDeleteAsset({ assetId, ownerId }) {
  const asset = await Asset.findOne({ assetId });
  if (!asset || asset.status === 'deleted') throw ApiError.notFound();
  if (asset.ownerId !== ownerId) throw ApiError.forbidden();

  asset.status = 'deleted';
  asset.deletedAt = new Date();
  await asset.save();

  // Derived renditions and every cached copy go too, otherwise they outlive the
  // asset — the edge would keep serving a deleted image for its full year of
  // max-age.
  const purge = await purgeEverything(assetId);

  try {
    await deleteObject(asset.originalKey);
  } catch (error) {
    logger.error(
      `asset ${assetId} soft-deleted but its object remains at ${asset.originalKey}`,
      error,
    );
  }

  return { asset, purge };
}

/**
 * Drop every derived copy of an asset — variants in R2 and Mongo, plus anything
 * the edge is holding — while leaving the asset itself active.
 *
 * Useful on its own after changing transform settings, and the exact work a
 * delete needs to do as well.
 */
export async function purgeAsset({ assetId, ownerId }) {
  const asset = await getOwnedAsset(assetId, ownerId);
  const purge = await purgeEverything(assetId);
  return { asset, purge };
}

/**
 * Neither step is allowed to abort the caller: a delete that half-succeeded
 * because the edge was unreachable is worse than one that logs and moves on.
 * Both leave recoverable orphans rather than dangling references.
 */
async function purgeEverything(assetId) {
  const result = { variants: null, edge: null };

  try {
    result.variants = await purgeVariantsForAsset(assetId);
    if (result.variants.count > 0) {
      logger.info(`purged ${result.variants.count} variant(s) of ${assetId}`);
    }
  } catch (error) {
    logger.error(`failed to purge variants of ${assetId}`, error);
    result.variants = { count: 0, error: error?.message ?? 'failed' };
  }

  try {
    result.edge = await purgeAssetFromEdge(assetId);
  } catch (error) {
    logger.error(`failed to purge ${assetId} from the edge cache`, error);
    result.edge = { supported: true, purged: 0, error: error?.message ?? 'failed' };
  }

  return result;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  const mb = bytes / (1024 * 1024);
  // Whole numbers for the common round limits, one decimal below 10MB so a
  // small quota does not render as "0MB".
  return `${mb >= 10 || Number.isInteger(mb) ? Math.round(mb) : mb.toFixed(1)}MB`;
}
