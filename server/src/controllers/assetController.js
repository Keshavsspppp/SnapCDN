import { config } from '../config/env.js';
import {
  createAsset,
  getOwnedAsset,
  getOwnerUsage,
  purgeAsset,
  softDeleteAsset,
} from '../services/assetService.js';
import { signAsset } from '../services/signingService.js';
import { parseTransformParams } from '../services/transformService.js';
import { ApiError } from '../utils/ApiError.js';
import { isUuid } from '../utils/validation.js';

/** POST /api/assets */
export async function uploadAsset(req, res) {
  const { asset, deduped } = await createAsset({
    ownerId: req.ownerId,
    buffer: req.file.buffer,
    isPrivate: parseBoolean(req.body?.isPrivate),
  });

  const body = asset.toPublicJSON(config.publicBaseUrl);
  res.status(deduped ? 200 : 201).json({ ...body, deduped });
}

/** DELETE /api/assets/:id */
export async function deleteAsset(req, res) {
  const id = requireUuid(req.params.id);

  const { asset, purge } = await softDeleteAsset({ assetId: id, ownerId: req.ownerId });

  res.status(200).json({
    assetId: asset.assetId,
    status: asset.status,
    deletedAt: asset.deletedAt,
    purged: summarizePurge(purge),
  });
}

/** POST /api/assets/:id/purge */
export async function purgeAssetVariants(req, res) {
  const id = requireUuid(req.params.id);

  const { asset, purge } = await purgeAsset({ assetId: id, ownerId: req.ownerId });

  res.status(200).json({
    assetId: asset.assetId,
    status: asset.status,
    purged: summarizePurge(purge),
  });
}

/**
 * POST /api/assets/:id/sign
 *
 * Body: optional `w`, `h`, `format`, `q` transform params plus `expiresIn`
 * seconds. The signature covers the params, so one signed URL authorises
 * exactly one rendition.
 */
export async function signAssetUrl(req, res) {
  const id = requireUuid(req.params.id);
  const asset = await getOwnedAsset(id, req.ownerId);

  // Signing a public asset is a no-op that looks like protection: delivery only
  // checks signatures on private assets, so the link would work signed or not.
  // It also fragments the edge cache, because `sig` is part of the cache key
  // and every issued link mints another entry for identical bytes.
  if (!asset.isPrivate) {
    throw ApiError.badRequest(
      'This asset is public, so a signed URL would not protect it. Upload with ' +
        'isPrivate=true to use signed URLs.',
      { assetId: asset.assetId, isPrivate: false },
    );
  }

  // Same parser the delivery path uses, so the canonical form signed here is
  // byte-identical to the one verified there.
  const transform = parseTransformParams(pickTransformFields(req.body ?? {}));
  const canonical = transform?.canonical ?? '';

  const { exp, sig, ttlSeconds } = signAsset({
    assetId: asset.assetId,
    canonical,
    ttlSeconds: req.body?.expiresIn,
  });

  const query = new URLSearchParams();
  if (transform) {
    if (transform.width !== null) query.set('w', String(transform.width));
    if (transform.height !== null) query.set('h', String(transform.height));
    if (transform.format !== null) query.set('format', transform.format);
    if (transform.quality !== null) query.set('q', String(transform.quality));
  }
  query.set('exp', String(exp));
  query.set('sig', sig);

  res.status(200).json({
    assetId: asset.assetId,
    url: `${config.publicBaseUrl}/img/${asset.assetId}?${query}`,
    expiresAt: new Date(exp * 1000).toISOString(),
    expiresIn: ttlSeconds,
    isPrivate: asset.isPrivate,
    params: canonical || null,
  });
}

/** GET /api/assets/usage */
export async function getUsage(req, res) {
  res.status(200).json(await getOwnerUsage(req.ownerId));
}

function requireUuid(id) {
  if (!isUuid(id)) throw ApiError.notFound();
  return id;
}

/**
 * Only the four transform keys are forwarded to the parser. Passing the whole
 * body would let `exp` or `sig` in it be treated as input.
 */
function pickTransformFields(body) {
  const out = {};
  for (const key of ['w', 'h', 'format', 'q']) {
    if (body[key] !== undefined && body[key] !== null) out[key] = String(body[key]);
  }
  return out;
}

function summarizePurge(purge) {
  return {
    variants: purge?.variants?.count ?? 0,
    edgeEntries: purge?.edge?.purged ?? 0,
    // False when the origin runs without a mounted edge cache directory.
    edgeSupported: purge?.edge?.supported ?? false,
  };
}

function parseBoolean(value) {
  if (typeof value === 'boolean') return value;
  return typeof value === 'string' && ['true', '1', 'yes', 'on'].includes(value.toLowerCase());
}
