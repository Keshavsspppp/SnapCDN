import mongoose from 'mongoose';

import { config } from '../config/env.js';

/**
 * One row per delivered image.
 *
 * `cacheResult` records how much work the request cost:
 *   EDGE_HIT    Nginx answered from disk. Never reached this process — these
 *               rows are ingested from the edge access log, not written here.
 *   ORIGIN_HIT  Express served stored bytes: an existing variant, or an
 *               untransformed original. One R2 read, no sharp.
 *   MISS        sharp actually ran. The expensive path.
 */
const requestLogSchema = new mongoose.Schema(
  {
    assetId: { type: String, required: true },
    // Null for originals and for edge hits whose params could not be parsed.
    transformHash: { type: String, default: null },
    cacheResult: {
      type: String,
      enum: ['EDGE_HIT', 'ORIGIN_HIT', 'MISS'],
      required: true,
    },
    bytesServed: { type: Number, default: 0, min: 0 },
    latencyMs: { type: Number, default: 0, min: 0 },
    timestamp: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

// Every dashboard query is "recent rows, grouped by something".
requestLogSchema.index({ timestamp: -1 });
requestLogSchema.index({ assetId: 1, timestamp: -1 });

// A TTL index rather than a capped collection: retention that means something
// ("the last 30 days") beats a fixed byte ceiling, and it leaves the collection
// ordinary — capped collections cannot be sharded and resist deletes.
requestLogSchema.index({ timestamp: 1 }, { expireAfterSeconds: config.analytics.retentionSeconds });

export const RequestLog = mongoose.model('RequestLog', requestLogSchema);
