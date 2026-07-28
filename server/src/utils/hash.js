import { createHash } from 'node:crypto';

/** Hex-encoded sha256 of a buffer. Doubles as the dedupe key and the ETag. */
export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
