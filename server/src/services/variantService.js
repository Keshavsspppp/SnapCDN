import { Variant } from '../models/Variant.js';
import { logger } from '../utils/logger.js';
import { createSingleflight } from '../utils/singleflight.js';
import {
  deleteObjectsQuietly,
  getObjectBuffer,
  getObjectStream,
  putObject,
} from './storageService.js';
import { runTransform } from './transformService.js';

const DUPLICATE_KEY = 11000;

const singleflight = createSingleflight('transform');

/**
 * Resolve a variant, generating it if this is the first request for it.
 *
 * Returns `{ variant, buffer, cache }`. On a MISS the freshly encoded `buffer`
 * comes back with the record so the caller can serve it directly instead of
 * immediately reading back what it just wrote to R2.
 */
export async function resolveVariant({ asset, transform }) {
  const cached = await Variant.findOne({
    assetId: asset.assetId,
    transformHash: transform.hash,
  });

  if (cached) {
    return { variant: cached, buffer: null, cache: 'HIT' };
  }

  // Every concurrent request for this key waits on one transform.
  const key = `${asset.assetId}:${transform.hash}`;
  const { variant, buffer } = await singleflight(key, () =>
    generateVariant({ asset, transform }),
  );

  return { variant, buffer, cache: 'MISS' };
}

async function generateVariant({ asset, transform }) {
  // Re-check inside the flight: a request that queued behind a just-finished
  // transform would otherwise redo all the work.
  const raced = await Variant.findOne({
    assetId: asset.assetId,
    transformHash: transform.hash,
  });
  if (raced) return { variant: raced, buffer: null };

  const original = await getObjectBuffer(asset.originalKey);
  const result = await runTransform(original, transform, asset.mimeType);

  const storageKey = `variants/${asset.assetId}/${transform.hash}.${result.ext}`;

  await putObject({
    key: storageKey,
    body: result.buffer,
    contentType: result.mimeType,
    metadata: {
      'asset-id': asset.assetId,
      'transform-hash': transform.hash,
      // The hash is one-way; keep the inputs around for debugging and for any
      // future re-encode sweep.
      'transform-params': transform.canonical,
    },
  });

  logger.info(
    `transformed ${asset.assetId} [${transform.canonical}] -> ` +
      `${result.width}x${result.height} ${result.mimeType} ${result.buffer.length}B`,
  );

  try {
    const variant = await Variant.create({
      assetId: asset.assetId,
      transformHash: transform.hash,
      storageKey,
      mimeType: result.mimeType,
      sizeBytes: result.buffer.length,
      width: result.width,
      height: result.height,
      hitCount: 0,
      lastAccessedAt: new Date(),
    });
    return { variant, buffer: result.buffer };
  } catch (error) {
    // Another process won. The storage key is deterministic, so both wrote
    // identical bytes to the same place — nothing to clean up.
    if (error?.code === DUPLICATE_KEY) {
      const winner = await Variant.findOne({
        assetId: asset.assetId,
        transformHash: transform.hash,
      });
      if (winner) return { variant: winner, buffer: result.buffer };
    }
    throw error;
  }
}

export async function openVariantStream(variant) {
  return getObjectStream(variant.storageKey);
}

/**
 * Record a cache hit. Deliberately not awaited by the caller: it must not add
 * latency to the response, and losing a count is harmless.
 */
export function recordHit(variant) {
  Variant.updateOne(
    { _id: variant._id },
    { $inc: { hitCount: 1 }, $set: { lastAccessedAt: new Date() } },
  )
    .exec()
    .catch((error) => logger.warn(`failed to record hit for ${variant.storageKey}`, error));
}

/** Drop every variant of an asset, from R2 and from Mongo. */
export async function purgeVariantsForAsset(assetId) {
  const variants = await Variant.find({ assetId }, { storageKey: 1 });
  if (variants.length === 0) return { count: 0 };

  const outcome = await deleteObjectsQuietly(variants.map((v) => v.storageKey));

  // Records go regardless: variants are derived data, so a stale row pointing
  // at a deleted asset is worse than an orphaned object in the bucket.
  await Variant.deleteMany({ assetId });

  return { count: variants.length, ...outcome };
}
