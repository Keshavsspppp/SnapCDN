import { pipeline } from 'node:stream/promises';

import { recordRequest } from '../services/analyticsService.js';
import { getActiveAsset, openAssetStream } from '../services/assetService.js';
import { assertValidSignature } from '../services/signingService.js';
import { parseTransformParams } from '../services/transformService.js';
import { openVariantStream, recordHit, resolveVariant } from '../services/variantService.js';
import { ApiError } from '../utils/ApiError.js';
import { isUuid } from '../utils/validation.js';

const ONE_YEAR = 60 * 60 * 24 * 365;

/**
 * GET /img/:id[?w=&h=&format=&q=]
 *
 * With no transform params the original is streamed straight through from R2.
 * With them, a cached variant is served, or one is generated on first request.
 */
export async function serveImage(req, res) {
  // Captured before any work so latency includes validation, the DB lookup and
  // any transform, not just the write.
  req.startedAt = process.hrtime.bigint();

  const { id } = req.params;
  if (!isUuid(id)) throw ApiError.notFound();

  // Validate params before the DB lookup: a malformed request is a 400
  // whether or not the asset exists.
  const transform = parseTransformParams(req.query);

  const asset = await getActiveAsset(id);

  if (asset.isPrivate) {
    // The signed-in owner keeps direct access; everyone else needs a signed URL
    // scoped to exactly these params. req.ownerId is null when anonymous, and
    // an asset's ownerId is never null, so anonymous always takes the signature
    // path rather than accidentally matching.
    if (!req.ownerId || asset.ownerId !== req.ownerId) {
      assertValidSignature({
        assetId: asset.assetId,
        canonical: transform?.canonical ?? '',
        query: req.query,
      });
    }
  }

  return transform
    ? serveVariant(req, res, asset, transform)
    : serveOriginal(req, res, asset);
}

/**
 * Records the delivery once the response is actually finished, so latency
 * covers the real time to serve and bytes reflect what was sent. Attached
 * rather than awaited: analytics must never delay or fail an image.
 *
 * The clock starts at request entry, not here — by the time a variant is
 * resolved the transform has already happened, and timing from this point would
 * report a cold sharp encode as taking a millisecond.
 */
function trackDelivery(req, res, { assetId, transformHash, cacheResult }) {
  const startedAt = req.startedAt ?? process.hrtime.bigint();

  res.on('finish', () => {
    if (res.statusCode !== 200 && res.statusCode !== 304) return;

    // A HEAD still advertises Content-Length but sends no body, so counting
    // that header as bandwidth overstates bytes delivered. The row is still
    // worth keeping — it reached the origin, so it belongs in the hit ratio and
    // the latency figures — just with nothing transferred.
    const bytesServed =
      req.method === 'HEAD' ? 0 : Number(res.getHeader('Content-Length')) || 0;

    recordRequest({
      assetId,
      transformHash,
      cacheResult,
      bytesServed,
      latencyMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
      timestamp: new Date(),
    });
  });
}

async function serveOriginal(req, res, asset) {
  // No transform was requested, so nothing was computed — an original is
  // always served from stored bytes.
  trackDelivery(req, res, {
    assetId: asset.assetId,
    transformHash: null,
    cacheResult: 'ORIGIN_HIT',
  });

  const etag = `"${asset.contentHash}"`;
  setCommonHeaders(res, asset, { contentType: asset.mimeType, etag });

  if (matchesEtag(req.get('if-none-match'), etag)) {
    return res.status(304).end();
  }

  // Answer HEAD from the record — no reason to spend an R2 GET on a body
  // that will be discarded.
  if (req.method === 'HEAD') {
    res.set('Content-Length', String(asset.sizeBytes));
    return res.status(200).end();
  }

  const { stream, contentLength } = await openAssetStream(asset);
  res.set('Content-Length', String(contentLength ?? asset.sizeBytes));
  return pipeToResponse(stream, res);
}

async function serveVariant(req, res, asset, transform) {
  const { variant, buffer, cache } = await resolveVariant({ asset, transform });

  // `cache` is HIT when the variant already existed, MISS when sharp just ran.
  trackDelivery(req, res, {
    assetId: asset.assetId,
    transformHash: transform.hash,
    cacheResult: cache === 'HIT' ? 'ORIGIN_HIT' : 'MISS',
  });

  // The transform hash identifies the bytes: originals are immutable, so the
  // same asset and params always encode to the same output.
  const etag = `"${variant.transformHash}"`;
  setCommonHeaders(res, asset, { contentType: variant.mimeType, etag });
  res.set('X-Cache', cache);

  if (cache === 'HIT') recordHit(variant);

  if (matchesEtag(req.get('if-none-match'), etag)) {
    return res.status(304).end();
  }

  res.set('Content-Length', String(variant.sizeBytes));

  if (req.method === 'HEAD') {
    return res.status(200).end();
  }

  // On a MISS the encoded bytes are already in hand — serving them directly
  // saves reading back what was just written.
  if (buffer) {
    return res.status(200).end(buffer);
  }

  const { stream } = await openVariantStream(variant);
  return pipeToResponse(stream, res);
}

function setCommonHeaders(res, asset, { contentType, etag }) {
  res.set({
    'Content-Type': contentType,
    ETag: etag,
    // Bytes at a given URL never change, so public responses are immutable.
    'Cache-Control': asset.isPrivate
      ? 'private, no-store'
      : `public, max-age=${ONE_YEAR}, immutable`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline',
  });
  // The response depends on who is asking, via the Clerk session token or
  // cookie. Belt-and-braces: private assets are also `no-store`, so no shared
  // cache should be holding them in the first place.
  if (asset.isPrivate) res.vary('Authorization, Cookie');
}

async function pipeToResponse(stream, res) {
  try {
    await pipeline(stream, res);
  } catch (error) {
    // A client that navigates away mid-download is normal, not an error.
    if (isClientDisconnect(error)) {
      stream.destroy();
      return;
    }
    throw error;
  }
}

function matchesEtag(header, etag) {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header
    .split(',')
    .map((value) => value.trim().replace(/^W\//, ''))
    .includes(etag);
}

function isClientDisconnect(error) {
  return ['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE'].includes(error?.code);
}
