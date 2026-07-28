import mongoose from 'mongoose';

/**
 * A derived rendition of an Asset. Everything here is regenerable from the
 * original plus the transform params, so variants are hard-deleted rather than
 * soft-deleted — there is nothing to preserve.
 */
const variantSchema = new mongoose.Schema(
  {
    assetId: { type: String, required: true },
    // Short hash of the normalized transform params. Also the ETag.
    transformHash: { type: String, required: true },
    storageKey: { type: String, required: true },
    // Needed to serve the response; the params are not recoverable from the hash.
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true, min: 0 },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    // Counts cache hits only, so it stays 0 for a variant that was created but
    // never served again.
    hitCount: { type: Number, default: 0 },
    lastAccessedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

// The cache lookup, and the guard against two processes creating the same
// variant at once.
variantSchema.index({ assetId: 1, transformHash: 1 }, { unique: true });

// Supports deleting an asset's variants, and future LRU eviction sweeps.
variantSchema.index({ assetId: 1 });
variantSchema.index({ lastAccessedAt: 1 });

export const Variant = mongoose.model('Variant', variantSchema);
