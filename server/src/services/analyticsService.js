import { Asset } from '../models/Asset.js';
import { RequestLog } from '../models/RequestLog.js';
import { Variant } from '../models/Variant.js';
import { logger } from '../utils/logger.js';

const HIT_RESULTS = ['EDGE_HIT', 'ORIGIN_HIT'];

export const WINDOWS = Object.freeze({
  '1h': { ms: 60 * 60 * 1000, unit: 'minute', binSize: 5, label: 'Last hour' },
  '24h': { ms: 24 * 60 * 60 * 1000, unit: 'hour', binSize: 1, label: 'Last 24 hours' },
  '7d': { ms: 7 * 24 * 60 * 60 * 1000, unit: 'hour', binSize: 6, label: 'Last 7 days' },
  '30d': { ms: 30 * 24 * 60 * 60 * 1000, unit: 'day', binSize: 1, label: 'Last 30 days' },
});

/**
 * Fire-and-forget. Analytics must never add latency to, or fail, a delivery —
 * a dropped row is not worth a failed image.
 */
export function recordRequest(entry) {
  RequestLog.create(entry).catch((error) =>
    logger.warn(`failed to record request log for ${entry.assetId}`, error?.message ?? error),
  );
}

/**
 * Dashboard figures for one owner.
 *
 * `ownerId` is mandatory. Request logs record an assetId but not an owner —
 * edge-hit rows are recovered from Nginx's access log, which has no idea who
 * owns anything — so scoping means resolving the owner's assets first and
 * filtering on those. Without it every signed-in user would see every other
 * user's traffic volumes, storage, and asset ids.
 *
 * Assets of every status are included, not just active ones, so deleting an
 * asset does not silently rewrite last week's numbers.
 */
export async function getStats(windowKey = '24h', ownerId) {
  if (!ownerId) throw new Error('getStats requires an ownerId');

  const window = WINDOWS[windowKey] ?? WINDOWS['24h'];
  const since = new Date(Date.now() - window.ms);

  // Indexed on { ownerId, status, createdAt }. A very large library would want
  // an ownerId denormalised onto RequestLog instead of this $in.
  const ownedAssetIds = await Asset.distinct('assetId', { ownerId });

  // One round trip for everything derived from the log, then storage totals in
  // parallel — those come from different collections.
  const [logFacets, storage] = await Promise.all([
    RequestLog.aggregate([
      { $match: { timestamp: { $gte: since }, assetId: { $in: ownedAssetIds } } },
      {
        $facet: {
          byResult: [
            {
              $group: {
                _id: '$cacheResult',
                requests: { $sum: 1 },
                bytes: { $sum: '$bytesServed' },
                avgLatencyMs: { $avg: '$latencyMs' },
              },
            },
          ],
          topAssets: [
            {
              $group: {
                _id: '$assetId',
                requests: { $sum: 1 },
                bytes: { $sum: '$bytesServed' },
                hits: { $sum: { $cond: [{ $in: ['$cacheResult', HIT_RESULTS] }, 1, 0] } },
                avgLatencyMs: { $avg: '$latencyMs' },
              },
            },
            { $sort: { requests: -1 } },
            { $limit: 10 },
          ],
          series: [
            {
              $group: {
                _id: {
                  $dateTrunc: { date: '$timestamp', unit: window.unit, binSize: window.binSize },
                },
                requests: { $sum: 1 },
                hits: { $sum: { $cond: [{ $in: ['$cacheResult', HIT_RESULTS] }, 1, 0] } },
                edgeHits: { $sum: { $cond: [{ $eq: ['$cacheResult', 'EDGE_HIT'] }, 1, 0] } },
                bytes: { $sum: '$bytesServed' },
                savedBytes: {
                  $sum: {
                    $cond: [{ $in: ['$cacheResult', HIT_RESULTS] }, '$bytesServed', 0],
                  },
                },
              },
            },
            { $sort: { _id: 1 } },
          ],
        },
      },
    ]),
    getStorageBreakdown(ownerId, ownedAssetIds),
  ]);

  const facets = logFacets[0] ?? { byResult: [], topAssets: [], series: [] };
  const byResult = indexByResult(facets.byResult);

  const totalRequests = sum(Object.values(byResult).map((r) => r.requests));
  const cacheHits = byResult.EDGE_HIT.requests + byResult.ORIGIN_HIT.requests;

  return {
    window: { key: windowKey in WINDOWS ? windowKey : '24h', label: window.label, since },
    generatedAt: new Date(),

    summary: {
      totalRequests,
      cacheHits,
      misses: byResult.MISS.requests,
      // Guard the empty case rather than emitting NaN into the UI.
      hitRatio: totalRequests > 0 ? cacheHits / totalRequests : 0,
      edgeHits: byResult.EDGE_HIT.requests,
      originHits: byResult.ORIGIN_HIT.requests,
      bytesServed: sum(Object.values(byResult).map((r) => r.bytes)),
      // Bytes delivered without a transform running. The saving is the sharp
      // work avoided, not the transfer — the bytes still went over the wire.
      bytesSaved: byResult.EDGE_HIT.bytes + byResult.ORIGIN_HIT.bytes,
      transformsRun: byResult.MISS.requests,
    },

    latency: {
      edgeHitMs: round(byResult.EDGE_HIT.avgLatencyMs),
      originHitMs: round(byResult.ORIGIN_HIT.avgLatencyMs),
      missMs: round(byResult.MISS.avgLatencyMs),
      hitMs: weightedAvg(
        [byResult.EDGE_HIT, byResult.ORIGIN_HIT].map((r) => [r.avgLatencyMs, r.requests]),
      ),
    },

    storage,

    topAssets: await decorateTopAssets(facets.topAssets),

    series: facets.series.map((point) => ({
      t: point._id,
      requests: point.requests,
      hits: point.hits,
      edgeHits: point.edgeHits,
      misses: point.requests - point.hits,
      hitRatio: point.requests > 0 ? point.hits / point.requests : 0,
      bytes: point.bytes,
      savedBytes: point.savedBytes,
    })),
  };
}

/**
 * Originals are filtered by owner directly; variants have no owner of their
 * own, so they are matched against that owner's asset ids.
 */
async function getStorageBreakdown(ownerId, ownedAssetIds) {
  const [originals, variants] = await Promise.all([
    Asset.aggregate([
      { $match: { ownerId, status: 'active' } },
      { $group: { _id: null, bytes: { $sum: '$sizeBytes' }, count: { $sum: 1 } } },
    ]),
    Variant.aggregate([
      { $match: { assetId: { $in: ownedAssetIds } } },
      { $group: { _id: null, bytes: { $sum: '$sizeBytes' }, count: { $sum: 1 } } },
    ]),
  ]);

  const originalBytes = originals[0]?.bytes ?? 0;
  const variantBytes = variants[0]?.bytes ?? 0;

  return {
    originalBytes,
    originalCount: originals[0]?.count ?? 0,
    variantBytes,
    variantCount: variants[0]?.count ?? 0,
    totalBytes: originalBytes + variantBytes,
  };
}

/** Attach the metadata the table needs; the log rows only carry ids. */
async function decorateTopAssets(rows) {
  if (rows.length === 0) return [];

  const assets = await Asset.find(
    { assetId: { $in: rows.map((r) => r._id) } },
    { assetId: 1, mimeType: 1, sizeBytes: 1, width: 1, height: 1, status: 1, isPrivate: 1, _id: 0 },
  ).lean();

  const byId = new Map(assets.map((a) => [a.assetId, a]));

  return rows.map((row) => {
    const asset = byId.get(row._id);
    return {
      assetId: row._id,
      requests: row.requests,
      hits: row.hits,
      hitRatio: row.requests > 0 ? row.hits / row.requests : 0,
      bytes: row.bytes,
      avgLatencyMs: round(row.avgLatencyMs),
      // Null when the asset has since been deleted; the log rows outlive it.
      mimeType: asset?.mimeType ?? null,
      width: asset?.width ?? null,
      height: asset?.height ?? null,
      sizeBytes: asset?.sizeBytes ?? null,
      isPrivate: asset?.isPrivate ?? false,
      deleted: !asset,
    };
  });
}

function indexByResult(rows) {
  const empty = { requests: 0, bytes: 0, avgLatencyMs: 0 };
  const out = { EDGE_HIT: { ...empty }, ORIGIN_HIT: { ...empty }, MISS: { ...empty } };
  for (const row of rows) {
    if (out[row._id]) {
      out[row._id] = {
        requests: row.requests,
        bytes: row.bytes,
        avgLatencyMs: row.avgLatencyMs ?? 0,
      };
    }
  }
  return out;
}

const sum = (values) => values.reduce((a, b) => a + (b ?? 0), 0);
const round = (value) => (value ? Math.round(value * 10) / 10 : 0);

function weightedAvg(pairs) {
  const totalWeight = sum(pairs.map(([, w]) => w));
  if (totalWeight === 0) return 0;
  return round(sum(pairs.map(([v, w]) => (v ?? 0) * w)) / totalWeight);
}
