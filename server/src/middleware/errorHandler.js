import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

export function notFoundHandler(req, _res, next) {
  next(ApiError.notFound(`No route for ${req.method} ${req.path}.`));
}

// eslint-disable-next-line no-unused-vars -- Express identifies error handlers by arity.
export function errorHandler(error, req, res, _next) {
  // The response is already streaming; nothing useful can be sent now.
  if (res.headersSent) {
    logger.error(`error after headers sent on ${req.method} ${req.path}`, error);
    return res.destroy();
  }

  // Never let a shared cache hold an error.
  //
  // A private asset returns 404 to anyone without a signature, and the edge
  // cache key does not include the caller. Letting Nginx store that 404 meant a
  // single anonymous probe poisoned the entry and the owner's own authenticated
  // request was served the cached miss. Authorization outcomes are per-caller,
  // so error responses are per-caller too.
  res.set('Cache-Control', 'no-store');

  if (error instanceof ApiError) {
    if (error.statusCode >= 500) logger.error(`${req.method} ${req.path}`, error);
    return res.status(error.statusCode).json({
      error: { code: error.code, message: error.message, ...(error.details && { details: error.details }) },
    });
  }

  if (error?.name === 'ValidationError') {
    return res.status(400).json({ error: { code: 'validation_error', message: error.message } });
  }

  logger.error(`unhandled error on ${req.method} ${req.path}`, error);
  return res.status(500).json({
    error: { code: 'internal_error', message: 'Something went wrong.' },
  });
}
