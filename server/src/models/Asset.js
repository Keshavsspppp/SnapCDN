import mongoose from 'mongoose';

const assetSchema = new mongoose.Schema(
  {
    assetId: { type: String, required: true, unique: true },
    ownerId: { type: String, required: true },
    originalKey: { type: String, required: true },
    // sha256 of the file bytes — dedupe key and ETag source.
    contentHash: { type: String, required: true },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true, min: 0 },
    // Uploads must parse, so these are always set in practice; nullable so
    // records imported by other means are still valid.
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    isPrivate: { type: Boolean, default: false },
    status: { type: String, enum: ['active', 'deleted'], default: 'active' },
    deletedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

// Dedupe lookup, and the guard against two concurrent uploads of the same
// bytes. Partial so soft-deleted rows never block a re-upload.
assetSchema.index(
  { ownerId: 1, contentHash: 1 },
  { unique: true, partialFilterExpression: { status: 'active' } },
);

// Owner listings, newest first (used by the dashboard in a later stage).
assetSchema.index({ ownerId: 1, status: 1, createdAt: -1 });

assetSchema.methods.toPublicJSON = function toPublicJSON(publicBaseUrl) {
  return {
    assetId: this.assetId,
    url: `${publicBaseUrl}/img/${this.assetId}`,
    mimeType: this.mimeType,
    sizeBytes: this.sizeBytes,
    width: this.width,
    height: this.height,
    isPrivate: this.isPrivate,
    status: this.status,
    createdAt: this.createdAt,
  };
};

export const Asset = mongoose.model('Asset', assetSchema);
