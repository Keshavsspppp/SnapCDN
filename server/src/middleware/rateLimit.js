import rateLimit from 'express-rate-limit';

import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

const ONE_HOUR = 60 * 60 * 1000;

/**
 * Per-IP limits on the two endpoints that cost real money: uploads (R2 writes,
 * storage) and transforms (CPU, then more storage).
 *
 * Keyed on `req.ip`, which is only trustworthy because `trust proxy` is set to
 * an exact hop count — see app.js. With a permissive setting a client could put
 * whatever it liked in X-Forwarded-For and get a fresh bucket per request.
 *
 * The store is in-process memory, so limits are per instance: two API replicas
 * mean roughly double the effective allowance. A shared store (the
 * `rate-limit-redis` adapter) is the fix, and swapping it is a one-line change
 * here.
 */
function build({ name, limit, message }) {
  return rateLimit({
    windowMs: ONE_HOUR,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // Route errors through the normal envelope instead of express-rate-limit's
    // plain-text default, so clients get the same shape as every other error.
    handler: (req, _res, next) => {
      logger.warn(`rate limit hit: ${name} ip=${req.ip} ${req.method} ${req.path}`);
      next(new ApiError(429, 'rate_limited', message, { limit, windowSeconds: ONE_HOUR / 1000 }));
    },
  });
}

export const uploadRateLimit = build({
  name: 'uploads',
  limit: config.rateLimit.uploadsPerHour,
  message: `Too many uploads. The limit is ${config.rateLimit.uploadsPerHour} per hour.`,
});

/**
 * Only requests that actually reach the origin are counted. Anything the edge
 * serves from cache never gets here, which is the right shape: the limit tracks
 * work done, not bytes delivered.
 */
export const transformRateLimit = build({
  name: 'transforms',
  limit: config.rateLimit.transformsPerHour,
  message: `Too many image requests. The limit is ${config.rateLimit.transformsPerHour} per hour.`,
});
