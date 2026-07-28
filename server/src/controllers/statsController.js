import { WINDOWS, getStats } from '../services/analyticsService.js';
import { ApiError } from '../utils/ApiError.js';

/** GET /api/stats?window=1h|24h|7d|30d */
export async function getStatsHandler(req, res) {
  const requested = req.query.window;

  if (requested !== undefined && !(requested in WINDOWS)) {
    throw ApiError.badRequest(
      `Unknown window "${requested}". Valid values: ${Object.keys(WINDOWS).join(', ')}.`,
      { allowed: Object.keys(WINDOWS) },
    );
  }

  // Scoped to the signed-in user — see getStats.
  const stats = await getStats(requested ?? '24h', req.ownerId);

  // Always fresh: a cached dashboard defeats the point of watching it live.
  res.set('Cache-Control', 'no-store');
  res.status(200).json(stats);
}
