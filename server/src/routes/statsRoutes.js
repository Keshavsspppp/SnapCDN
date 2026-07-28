import { Router } from 'express';

import { getStatsHandler } from '../controllers/statsController.js';
import { requireOwner } from '../middleware/owner.js';

export const statsRoutes = Router();

// Aggregate traffic for the whole deployment — not something to hand out to
// anonymous callers.
statsRoutes.get('/', requireOwner, getStatsHandler);
