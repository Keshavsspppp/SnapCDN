import sharp from 'sharp';

import { ApiError } from '../utils/ApiError.js';
import { sha256 } from '../utils/hash.js';

const MAX_DIMENSION = 4000;
const ALLOWED_FORMATS = ['jpeg', 'png', 'webp', 'avif'];

const FORMAT_MIME = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
};

// Reverse map for "no format requested" — the output keeps the input's format,
// so the extension comes from the asset's stored mime type.
const MIME_EXT = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};

/**
 * Parse and validate `?w=&h=&format=&q=` into a canonical transform.
 *
 * Returns `null` when no transform params are present, which means "serve the
 * original". Throws 400 on anything malformed rather than silently ignoring it
 * — a typo'd `?w=800px` should not quietly bill you for the full-size image.
 *
 * Unrecognised query params are ignored on purpose: analytics tags like
 * `?utm_source=` must not fragment the cache or 400 a legitimate request.
 */
export function parseTransformParams(query = {}) {
  const width = intParam(query.w, 'w', 1, MAX_DIMENSION);
  const height = intParam(query.h, 'h', 1, MAX_DIMENSION);
  const quality = intParam(query.q, 'q', 1, 100);
  const format = formatParam(query.format);

  if (width === null && height === null && quality === null && format === null) {
    return null;
  }

  if (quality !== null && format === null) {
    throw ApiError.badRequest(
      'Quality (q) only applies when a format is requested. Add format=jpeg|png|webp|avif.',
      { allowed: ALLOWED_FORMATS },
    );
  }

  // Canonical form: only the params actually supplied, keys sorted, values
  // normalized. Two URLs that differ only in param order share a cache entry.
  const canonical = Object.entries({ format, h: height, q: quality, w: width })
    .filter(([, value]) => value !== null)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');

  return {
    width,
    height,
    quality,
    format,
    canonical,
    // 16 hex chars ≈ 64 bits. These are cache keys scoped to a single assetId,
    // not security tokens, so this is far past collision-safe.
    hash: sha256(canonical).slice(0, 16),
  };
}

/**
 * Run the transform. Returns the encoded buffer plus what it actually produced,
 * which can differ from what was asked for (see `withoutEnlargement`).
 */
export async function runTransform(inputBuffer, transform, sourceMimeType) {
  const format = transform.format ?? MIME_EXT[sourceMimeType] ?? 'jpeg';

  try {
    // failOn:'error' tolerates the warnings that plenty of real-world JPEGs
    // produce while still refusing genuinely corrupt input.
    let pipeline = sharp(inputBuffer, { failOn: 'error' });

    // Apply EXIF orientation before resizing. Without this a phone photo tagged
    // orientation 6 is resized against its unrotated pixel dimensions and comes
    // out both sideways and the wrong shape.
    pipeline = pipeline.rotate();

    if (transform.width || transform.height) {
      pipeline = pipeline.resize({
        width: transform.width ?? undefined,
        height: transform.height ?? undefined,
        // Contain within the box, preserve aspect ratio, never crop.
        fit: 'inside',
        // Upscaling burns CPU and bytes to produce a blurrier image.
        withoutEnlargement: true,
      });
    }

    if (transform.format) {
      pipeline = pipeline.toFormat(
        transform.format,
        transform.quality === null ? {} : { quality: transform.quality },
      );
    }

    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });

    return {
      buffer: data,
      width: info.width,
      height: info.height,
      format,
      mimeType: FORMAT_MIME[format] ?? sourceMimeType,
      ext: format,
    };
  } catch (error) {
    throw new ApiError(
      422,
      'transform_failed',
      'The image could not be transformed.',
      { reason: error?.message },
    );
  }
}

export const TRANSFORM_LIMITS = Object.freeze({
  maxDimension: MAX_DIMENSION,
  formats: ALLOWED_FORMATS,
  quality: { min: 1, max: 100 },
});

function intParam(raw, name, min, max) {
  if (raw === undefined) return null;

  // `?w=1&w=2` arrives as an array. Ambiguous, so refuse it.
  if (typeof raw !== 'string') {
    throw ApiError.badRequest(`Parameter "${name}" was given more than once.`);
  }

  const value = raw.trim();
  // Treat `?w=` as absent — an empty field in a form should not be an error.
  if (value === '') return null;

  if (!/^\d+$/.test(value)) {
    throw ApiError.badRequest(
      `Parameter "${name}" must be a whole number between ${min} and ${max}, got "${raw}".`,
    );
  }

  const parsed = Number.parseInt(value, 10);
  if (parsed < min || parsed > max) {
    throw ApiError.badRequest(
      `Parameter "${name}" must be between ${min} and ${max}, got ${parsed}.`,
      { min, max },
    );
  }

  return parsed;
}

function formatParam(raw) {
  if (raw === undefined) return null;

  if (typeof raw !== 'string') {
    throw ApiError.badRequest('Parameter "format" was given more than once.');
  }

  const value = raw.trim().toLowerCase();
  if (value === '') return null;

  if (!ALLOWED_FORMATS.includes(value)) {
    throw ApiError.badRequest(
      `Parameter "format" must be one of ${ALLOWED_FORMATS.join(', ')}, got "${raw}".`,
      { allowed: ALLOWED_FORMATS },
    );
  }

  return value;
}
