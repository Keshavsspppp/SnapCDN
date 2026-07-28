import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(here, '../..');
const repoRoot = path.resolve(serverRoot, '..');

// server/.env wins over the shared root .env (dotenv never overwrites a value
// that is already set), so a deployment can override individual keys.
dotenv.config({ path: path.join(serverRoot, '.env'), quiet: true });
dotenv.config({ path: path.join(repoRoot, '.env'), quiet: true });

function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. ` +
        'Copy .env.example to .env at the repo root and fill it in.',
    );
  }
  return value;
}

/**
 * Required, and checked against its expected prefix. Clerk's secret and
 * publishable keys are easy to swap by accident, and doing so fails later with
 * a confusing runtime error rather than at startup.
 */
function prefixed(name, prefix, fallbackValue) {
  const value = process.env[name] || fallbackValue;
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. ` +
        'Get it from https://dashboard.clerk.com -> API Keys and add it to the ' +
        'repo-root .env.',
    );
  }
  if (!value.startsWith(prefix)) {
    throw new Error(
      `Environment variable ${name} should start with "${prefix}" — it looks like ` +
        'the wrong Clerk key was pasted. Check API Keys in the Clerk dashboard.',
    );
  }
  return value;
}

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer, got "${raw}".`);
  }
  return parsed;
}

function list(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

const accountId = required('R2_ACCOUNT_ID');

export const config = Object.freeze({
  env: process.env.NODE_ENV ?? 'development',
  isProduction: process.env.NODE_ENV === 'production',
  port: int('PORT', 8787),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? `http://localhost:${int('PORT', 8080)}`).replace(
    /\/+$/,
    '',
  ),
  corsOrigin: list('CORS_ORIGIN', ['http://localhost:5173']),

  // Where the interface lives, purely so the API root can point a visitor at
  // it. Falls back to the first allowed CORS origin, which is the same thing in
  // every deployment so far.
  appUrl: process.env.APP_URL || list('CORS_ORIGIN', ['http://localhost:5173'])[0],

  mongoUri: required('MONGO_URI'),

  r2: Object.freeze({
    accountId,
    accessKeyId: required('R2_ACCESS_KEY_ID'),
    secretAccessKey: required('R2_SECRET_ACCESS_KEY'),
    bucket: required('R2_BUCKET'),
    endpoint: process.env.R2_ENDPOINT || `https://${accountId}.r2.cloudflarestorage.com`,
  }),

  upload: Object.freeze({
    maxBytes: int('MAX_UPLOAD_BYTES', 10 * 1024 * 1024),
    allowedMimeTypes: list('ALLOWED_MIME_TYPES', [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'image/avif',
    ]),
    // Total bytes of active originals one owner may hold.
    quotaBytes: int('OWNER_QUOTA_BYTES', 500 * 1024 * 1024),
  }),

  // Required: there is no safe default for a signing key, and a generated one
  // would invalidate every issued URL on restart and differ across instances.
  signing: Object.freeze({
    secret: required('URL_SIGNING_SECRET'),
    defaultTtlSeconds: int('SIGNED_URL_TTL_SECONDS', 300),
    maxTtlSeconds: int('SIGNED_URL_MAX_TTL_SECONDS', 7 * 24 * 60 * 60),
  }),

  rateLimit: Object.freeze({
    uploadsPerHour: int('RATE_LIMIT_UPLOADS_PER_HOUR', 20),
    transformsPerHour: int('RATE_LIMIT_TRANSFORMS_PER_HOUR', 200),
  }),

  edge: Object.freeze({
    // Nginx proxy_cache_path, mounted into this container. Empty disables edge
    // purging — correct when running the origin without an edge in front.
    cacheDir: process.env.EDGE_CACHE_DIR || '',
    // Nginx access log, mounted into this container. Empty disables edge-hit
    // ingestion, and the dashboard then only sees origin traffic.
    accessLogPath: process.env.EDGE_ACCESS_LOG || '',
    accessLogPollMs: int('EDGE_ACCESS_LOG_POLL_MS', 5000),
  }),

  analytics: Object.freeze({
    retentionSeconds: int('ANALYTICS_RETENTION_SECONDS', 30 * 24 * 60 * 60),
  }),

  // How many proxy hops to trust for req.ip. Must match reality: too high and a
  // client can spoof X-Forwarded-For to dodge the per-IP rate limits, too low
  // and every request appears to come from the edge. One edge = 1.
  trustProxyHops: Number.parseInt(process.env.TRUST_PROXY_HOPS ?? '1', 10),

  // Required. Ownership is derived from a verified Clerk session, so a missing
  // key is not a degraded mode — it is an unauthenticated API. Failing at boot
  // is the only safe response.
  clerk: Object.freeze({
    // Both are required. Clerk's backend needs the publishable key to resolve
    // the instance, and without it every single request through the middleware
    // throws — including /health. Far better to say so at boot.
    secretKey: prefixed('CLERK_SECRET_KEY', 'sk_'),
    publishableKey: prefixed(
      'CLERK_PUBLISHABLE_KEY',
      'pk_',
      process.env.VITE_CLERK_PUBLISHABLE_KEY,
    ),
  }),
});
