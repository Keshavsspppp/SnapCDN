import { createHmac, timingSafeEqual } from 'node:crypto';

import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * HMAC-SHA256 over `assetId | canonical params | expiry`.
 *
 * The params are part of the payload on purpose: without them a signed URL for
 * `?w=100` could be edited to `?w=4000` and still verify, turning a share link
 * into a free transform endpoint.
 *
 * The payload uses the *canonical* param string produced by
 * `parseTransformParams`, not the raw query. Two consequences, both wanted:
 * reordering params keeps a link valid, and appending an unrelated param like
 * `?utm_source=` does too — the origin ignores those either way.
 */
function computeSignature({ assetId, canonical, exp }) {
  return createHmac('sha256', config.signing.secret)
    .update(`${assetId}\n${canonical}\n${exp}`)
    .digest('hex');
}

export function signAsset({ assetId, canonical = '', ttlSeconds }) {
  const ttl = clampTtl(ttlSeconds);
  const exp = Math.floor(Date.now() / 1000) + ttl;
  return { exp, sig: computeSignature({ assetId, canonical, exp }), ttlSeconds: ttl };
}

/**
 * Throws unless the request carries a valid, unexpired signature for exactly
 * these params.
 *
 * The status code is deliberately split:
 *
 *   no signature at all  -> 404, identical to an id that does not exist
 *   signature present    -> 403, saying exactly what was wrong
 *
 * A flat 403 would turn this endpoint into an existence oracle: 403 means "this
 * id is real and private", 404 means "no such id", and anyone could enumerate
 * private assets by watching which they got. A caller who presents a signature
 * has already demonstrated knowledge of the id, so telling them *why* it failed
 * leaks nothing further and makes expiry debuggable.
 */
export function assertValidSignature({ assetId, canonical = '', query }) {
  const exp = query?.exp;
  const sig = query?.sig;

  if (typeof exp !== 'string' || typeof sig !== 'string' || !exp || !sig) {
    throw ApiError.notFound();
  }

  if (!/^\d+$/.test(exp)) {
    throw ApiError.forbidden('Malformed signature expiry.');
  }

  // Expiry first: it is the cheaper check and the more useful error.
  if (Number.parseInt(exp, 10) * 1000 <= Date.now()) {
    throw ApiError.forbidden('This signed URL has expired.');
  }

  const expected = computeSignature({ assetId, canonical, exp });
  if (!safeEqualHex(sig, expected)) {
    throw ApiError.forbidden('Invalid signature for this asset or these parameters.');
  }
}

function clampTtl(ttlSeconds) {
  if (ttlSeconds === undefined || ttlSeconds === null || ttlSeconds === '') {
    return config.signing.defaultTtlSeconds;
  }

  const parsed = Number(ttlSeconds);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw ApiError.badRequest('expiresIn must be a positive whole number of seconds.');
  }
  if (parsed > config.signing.maxTtlSeconds) {
    throw ApiError.badRequest(
      `expiresIn may not exceed ${config.signing.maxTtlSeconds} seconds.`,
      { maxTtlSeconds: config.signing.maxTtlSeconds },
    );
  }
  return parsed;
}

/**
 * Constant-time compare. timingSafeEqual throws on length mismatch, which would
 * itself leak, so the length is checked first against a fixed expectation.
 */
function safeEqualHex(candidate, expected) {
  if (typeof candidate !== 'string' || candidate.length !== expected.length) return false;
  if (!/^[0-9a-f]+$/i.test(candidate)) return false;
  return timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(expected, 'hex'));
}
