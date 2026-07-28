import { Router } from 'express';

import { serveImage } from '../controllers/imageController.js';
import { transformRateLimit } from '../middleware/rateLimit.js';

export const imageRoutes = Router();

// Deliberately NOT behind requireOwner. This is the CDN surface: public images
// have to load from a plain <img src>, which cannot send an Authorization
// header. Access control happens per asset inside the controller — public
// assets are open, private ones need the owner's session or a signed URL.
//
// Only requests that get past the edge cache reach this, so the limit counts
// work the origin actually performs rather than images delivered.
imageRoutes.get('/:id', transformRateLimit, serveImage);
imageRoutes.head('/:id', transformRateLimit, serveImage);
