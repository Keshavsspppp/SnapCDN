import multer from 'multer';

import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Files are held in memory: the 10MB cap keeps that bounded, and the whole
 * buffer is needed anyway to hash and sniff before deciding to store it.
 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.upload.maxBytes,
    files: 1,
    fields: 4,
  },
});

const single = upload.single('file');

export function uploadSingleFile(req, res, next) {
  single(req, res, (error) => {
    if (!error) {
      if (!req.file) {
        return next(ApiError.badRequest('No file uploaded. Send one file in the "file" field.'));
      }
      return next();
    }

    if (error instanceof multer.MulterError) {
      switch (error.code) {
        case 'LIMIT_FILE_SIZE':
          return next(
            ApiError.payloadTooLarge(
              `File is larger than the ${(config.upload.maxBytes / (1024 * 1024)).toFixed(0)}MB limit.`,
              { maxBytes: config.upload.maxBytes },
            ),
          );
        case 'LIMIT_FILE_COUNT':
          return next(ApiError.badRequest('Only one file can be uploaded per request.'));
        case 'LIMIT_UNEXPECTED_FILE':
          return next(ApiError.badRequest('Unexpected file field. Use the field name "file".'));
        default:
          return next(ApiError.badRequest(error.message));
      }
    }

    return next(error);
  });
}
