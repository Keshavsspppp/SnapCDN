import { open, stat } from 'node:fs/promises';

import { config } from '../config/env.js';
import { RequestLog } from '../models/RequestLog.js';
import { logger } from '../utils/logger.js';
import { isUuid } from '../utils/validation.js';
import { parseTransformParams } from './transformService.js';

/**
 * Ingests EDGE_HIT rows from the Nginx access log.
 *
 * The origin cannot log these itself: an edge hit is answered by Nginx from
 * disk and never reaches this process. That is the entire point of the cache,
 * and it means the most common request is the one the application is blindest
 * to. Tailing the edge's own log is what closes that gap.
 *
 * Only `cache=HIT` lines are ingested. Everything else already reached Express
 * and was logged there, so this stays strictly non-overlapping — no request is
 * counted twice.
 *
 * Matches the `edge` log_format in edge/nginx.conf:
 *   $time_iso8601 $remote_addr $request_method "$request_uri" status=…
 *   cache=… upstream=… bytes=… rt=… urt=…
 */
const LINE =
  /^(\S+) (\S+) (\S+) "([^"]*)" status=(\d+) cache=(\S+) upstream=(\S+) bytes=(\d+) rt=([\d.]+)/;

let timer = null;
let offset = 0;
let running = false;

export function startEdgeLogIngester() {
  const path = config.edge.accessLogPath;

  if (!path) {
    logger.info('edge log ingestion disabled (EDGE_ACCESS_LOG not set) — EDGE_HIT rows will not appear');
    return;
  }

  // Start from the end of the existing file: backfilling history on every boot
  // would double-count whatever is already in Mongo.
  stat(path)
    .then((s) => {
      offset = s.size;
      logger.info(`edge log ingestion started at ${path} (offset ${offset})`);
    })
    .catch(() => {
      offset = 0;
      logger.warn(`edge log ${path} not readable yet; will retry`);
    });

  timer = setInterval(() => {
    void tick(path);
  }, config.edge.accessLogPollMs);
  timer.unref();
}

export function stopEdgeLogIngester() {
  if (timer) clearInterval(timer);
  timer = null;
}

async function tick(path) {
  // Polls overlap if a batch is slow; skipping is correct because the offset
  // has not advanced and the next tick picks up the same bytes.
  if (running) return;
  running = true;

  try {
    const info = await stat(path);

    // Truncated or rotated underneath us.
    if (info.size < offset) {
      logger.info('edge log rotated; resuming from the start');
      offset = 0;
    }
    if (info.size === offset) return;

    const handle = await open(path, 'r');
    let chunk;
    try {
      const length = info.size - offset;
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      chunk = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }

    // Only advance past whole lines; a partial trailing line is re-read next tick.
    const lastNewline = chunk.lastIndexOf('\n');
    if (lastNewline === -1) return;

    offset += Buffer.byteLength(chunk.slice(0, lastNewline + 1), 'utf8');

    const rows = chunk
      .slice(0, lastNewline)
      .split('\n')
      .map(parseLine)
      .filter(Boolean);

    if (rows.length > 0) {
      await RequestLog.insertMany(rows, { ordered: false });
      logger.info(`ingested ${rows.length} edge hit(s) from the access log`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      logger.warn(`edge log ingestion failed: ${error?.message ?? error}`);
    }
  } finally {
    running = false;
  }
}

function parseLine(line) {
  const match = LINE.exec(line.trim());
  if (!match) return null;

  const [, servedAt, , method, requestUri, status, cacheResult, , bytes, rt] = match;

  // Only what Nginx served itself, and only successful deliveries.
  if (cacheResult !== 'HIT') return null;
  if (method !== 'GET' && method !== 'HEAD') return null;
  if (status !== '200' && status !== '304') return null;

  const [pathname, search = ''] = requestUri.split('?');
  if (!pathname.startsWith('/img/')) return null;

  const assetId = pathname.slice('/img/'.length);
  if (!isUuid(assetId)) return null;

  return {
    assetId,
    transformHash: hashFromSearch(search),
    cacheResult: 'EDGE_HIT',
    bytesServed: Number.parseInt(bytes, 10) || 0,
    // Nginx reports seconds; the rest of the system is in milliseconds.
    latencyMs: Math.round(Number.parseFloat(rt) * 1000),
    // When Nginx served it, not when this poll happened to read the line —
    // otherwise every row in a batch lands at the same instant, up to a poll
    // interval late.
    timestamp: parseTimestamp(servedAt),
  };
}

function parseTimestamp(value) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/**
 * Re-derives the transform hash from the raw query using the same parser the
 * delivery path uses, so edge rows join cleanly against variant rows.
 */
function hashFromSearch(search) {
  if (!search) return null;
  try {
    const query = Object.fromEntries(new URLSearchParams(search));
    return parseTransformParams(query)?.hash ?? null;
  } catch {
    // A request Nginx cached but the origin would reject: not worth failing on.
    return null;
  }
}
