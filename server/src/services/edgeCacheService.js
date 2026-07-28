import { open, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';

// The KEY line sits just past the binary header, well inside the first KB.
const HEADER_SCAN_BYTES = 2048;
const KEY_LINE = /\nKEY: (.+)\n/;

/**
 * Purge every edge-cached response for an asset.
 *
 * Open-source Nginx has no purge directive — `proxy_cache_purge` is commercial
 * and `ngx_cache_purge` is not in the official image — so this deletes the cache
 * files directly. Each file begins with a binary header followed by a plaintext
 * `KEY: <cache key>` line, which is exactly the key Nginx computed from
 * `$scheme$request_method$host$uri$is_args$args`.
 *
 * Scanning for that key rather than hashing a URL to its filename is the whole
 * point: the cache key contains the raw query string, so one variant can occupy
 * several entries (`?w=300&format=webp` and `?format=webp&w=300` differ to
 * Nginx, and `?utm_source=` adds more). Reconstructing every permutation is
 * impossible; matching on `/img/<assetId>` catches all of them plus the
 * untransformed original.
 *
 * Cost is a walk of the cache directory, which is acceptable for an operation
 * this rare. Deleting a file Nginx is mid-way through serving is safe: the open
 * descriptor stays valid and the entry is simply re-fetched next time.
 */
export async function purgeAssetFromEdge(assetId) {
  const root = config.edge.cacheDir;

  if (!root) {
    return { supported: false, reason: 'EDGE_CACHE_DIR is not set', purged: 0 };
  }

  try {
    await stat(root);
  } catch {
    return { supported: false, reason: `cache directory ${root} is not reachable`, purged: 0 };
  }

  const needle = `/img/${assetId}`;
  let scanned = 0;
  let purged = 0;
  const failures = [];

  for await (const file of walk(root)) {
    scanned += 1;
    try {
      const key = await readCacheKey(file);
      if (!key || !key.includes(needle)) continue;
      await unlink(file);
      purged += 1;
    } catch (error) {
      // A file evicted by Nginx mid-scan is expected, not a failure.
      if (error?.code === 'ENOENT') continue;
      failures.push(path.basename(file));
      logger.warn(`edge purge could not remove ${file}: ${error?.message ?? error}`);
    }
  }

  logger.info(`edge purge for ${assetId}: removed ${purged} of ${scanned} cached entries`);
  return { supported: true, purged, scanned, failures };
}

async function* walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else if (entry.isFile()) {
      yield full;
    }
  }
}

/** Reads only the header region — cached bodies are whole images. */
async function readCacheKey(file) {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }

  try {
    const buffer = Buffer.allocUnsafe(HEADER_SCAN_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_SCAN_BYTES, 0);
    // latin1 keeps the binary prefix from throwing off byte offsets.
    const head = buffer.subarray(0, bytesRead).toString('latin1');
    return KEY_LINE.exec(head)?.[1] ?? null;
  } finally {
    await handle.close();
  }
}
