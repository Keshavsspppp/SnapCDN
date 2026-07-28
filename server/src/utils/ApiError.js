/**
 * Error type that the error handler is allowed to surface to clients verbatim.
 * Anything else becomes a generic 500.
 */
export class ApiError extends Error {
  constructor(statusCode, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.expose = true;
    Error.captureStackTrace?.(this, ApiError);
  }

  static badRequest(message, details) {
    return new ApiError(400, 'bad_request', message, details);
  }

  static forbidden(message = 'You do not have access to this asset.') {
    return new ApiError(403, 'forbidden', message);
  }

  static notFound(message = 'Asset not found.') {
    return new ApiError(404, 'not_found', message);
  }

  static payloadTooLarge(message, details) {
    return new ApiError(413, 'payload_too_large', message, details);
  }

  static quotaExceeded(message, details) {
    return new ApiError(413, 'quota_exceeded', message, details);
  }

  static unsupportedMediaType(message, details) {
    return new ApiError(415, 'unsupported_media_type', message, details);
  }

  static storage(message = 'Object storage request failed.') {
    return new ApiError(502, 'storage_error', message);
  }
}
