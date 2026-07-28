import { Router } from 'express';

import {
  deleteAsset,
  getUsage,
  purgeAssetVariants,
  signAssetUrl,
  uploadAsset,
} from '../controllers/assetController.js';
import { requireOwner } from '../middleware/owner.js';
import { uploadRateLimit } from '../middleware/rateLimit.js';
import { uploadSingleFile } from '../middleware/upload.js';

export const assetRoutes = Router();

// Every route here mutates or discloses something owned, so all of them require
// a signed-in user. Applied at the router rather than per-route so a new
// endpoint is authenticated by default instead of by remembering.
assetRoutes.use(requireOwner);

// Auth and rate limit both run before multer: an unauthenticated or throttled
// caller is rejected without first buffering 10MB of their upload into memory.
assetRoutes.post('/', uploadRateLimit, uploadSingleFile, uploadAsset);

assetRoutes.get('/usage', getUsage);

assetRoutes.post('/:id/purge', purgeAssetVariants);
assetRoutes.post('/:id/sign', signAssetUrl);
assetRoutes.delete('/:id', deleteAsset);
