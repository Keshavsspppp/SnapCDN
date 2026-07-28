import { clerkMiddleware, getAuth } from '@clerk/express';

import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

/**
 * Clerk's session middleware, with its failures contained.
 *
 * Left bare, a malformed `Authorization: Bearer <junk>` header makes Clerk's
 * `decodeJwt` throw a SyntaxError before it ever checks a signature, and that
 * escapes as a 500 — the wrong status for what is simply a bad credential, and
 * trivially triggerable by anyone.
 *
 * Any verification failure is downgraded to "no session", which `requireOwner`
 * then turns into a clean 401. That fails closed: an unverifiable token never
 * yields an identity.
 */
export function clerkSession() {
  const middleware = clerkMiddleware({
    secretKey: config.clerk.secretKey,
    publishableKey: config.clerk.publishableKey,
  });

  return (req, res, next) => {
    const proceedAsAnonymous = (reason) => {
      logger.warn(`session verification failed (${reason}); treating as anonymous`);
      next();
    };

    try {
      middleware(req, res, (error) =>
        error ? proceedAsAnonymous(error.message ?? 'unknown') : next(),
      );
    } catch (error) {
      proceedAsAnonymous(error?.message ?? 'threw synchronously');
    }
  };
}

/**
 * Ownership, derived from a verified Clerk session.
 *
 * This replaces an `x-owner-id` request header. That header was written by the
 * caller, so anyone could claim to be any owner: read a private asset, mint a
 * signed URL for one, delete someone's library, or sidestep the per-owner
 * storage quota by inventing a new owner id per upload. Every one of those is
 * closed by this file alone, because `req.ownerId` is the only ownership signal
 * the rest of the application reads.
 *
 * Note there is deliberately no fallback owner. A default would silently turn
 * every unauthenticated request into a valid one — exactly the hole being
 * closed — so an unauthenticated caller gets no identity at all.
 */
export function resolveOwner(req, _res, next) {
  let userId = null;
  try {
    ({ userId } = getAuth(req) ?? {});
  } catch {
    // getAuth throws if the session middleware bailed out above.
    userId = null;
  }
  req.ownerId = userId ?? null;
  next();
}

/** Rejects anything without a signed-in user. */
export function requireOwner(req, _res, next) {
  if (!req.ownerId) {
    return next(
      new ApiError(401, 'unauthenticated', 'Sign in to perform this action.'),
    );
  }
  next();
}
