import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

/**
 * R2 speaks S3, with two caveats worth encoding here:
 *  - region must be "auto"
 *  - the SDK's default flexible-checksum headers trip R2 up on some routes, so
 *    only send/verify them when an operation actually requires it.
 */
const client = new S3Client({
  region: 'auto',
  endpoint: config.r2.endpoint,
  credentials: {
    accessKeyId: config.r2.accessKeyId,
    secretAccessKey: config.r2.secretAccessKey,
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

const Bucket = config.r2.bucket;

export async function putObject({ key, body, contentType, metadata = {} }) {
  try {
    await client.send(
      new PutObjectCommand({
        Bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: body.length,
        Metadata: metadata,
      }),
    );
  } catch (error) {
    logger.error(`r2 put failed for ${key}`, error);
    throw ApiError.storage('Failed to store the file.');
  }
}

/**
 * Returns a Node readable stream plus the metadata needed for response headers.
 * The caller owns the stream and must destroy it if it stops reading.
 */
export async function getObjectStream(key) {
  try {
    const result = await client.send(new GetObjectCommand({ Bucket, Key: key }));
    return {
      stream: result.Body,
      contentType: result.ContentType,
      contentLength: result.ContentLength,
    };
  } catch (error) {
    if (error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) {
      throw ApiError.notFound('The stored file is missing.');
    }
    logger.error(`r2 get failed for ${key}`, error);
    throw ApiError.storage('Failed to read the file.');
  }
}

/**
 * Read a whole object into memory. Only for inputs to a transform — sharp needs
 * the complete buffer, and originals are capped at 10MB on upload. Delivery
 * still streams; see `getObjectStream`.
 */
export async function getObjectBuffer(key) {
  try {
    const result = await client.send(new GetObjectCommand({ Bucket, Key: key }));
    return Buffer.from(await result.Body.transformToByteArray());
  } catch (error) {
    if (error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) {
      throw ApiError.notFound('The stored file is missing.');
    }
    logger.error(`r2 get failed for ${key}`, error);
    throw ApiError.storage('Failed to read the file.');
  }
}

export async function deleteObject(key) {
  try {
    await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
  } catch (error) {
    logger.error(`r2 delete failed for ${key}`, error);
    throw ApiError.storage('Failed to delete the file.');
  }
}

/** Fire-and-forget cleanup for orphaned objects. Never throws. */
export async function deleteObjectQuietly(key) {
  try {
    await deleteObject(key);
  } catch {
    logger.warn(`orphaned object left in bucket: ${key}`);
  }
}

/**
 * Delete many keys with bounded concurrency. Individual deletes rather than
 * S3's batch DeleteObjects: the batch call needs a body checksum and the win
 * is irrelevant at the handful-of-variants-per-asset scale this runs at.
 * Never throws — returns how many failed so the caller can log it.
 */
export async function deleteObjectsQuietly(keys, concurrency = 8) {
  let failed = 0;
  const queue = [...keys];

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0) {
      const key = queue.pop();
      try {
        await deleteObject(key);
      } catch {
        failed += 1;
        logger.warn(`orphaned object left in bucket: ${key}`);
      }
    }
  });

  await Promise.all(workers);
  return { deleted: keys.length - failed, failed };
}

export function buildPublicUrl(assetId) {
  return `${config.publicBaseUrl}/img/${assetId}`;
}
