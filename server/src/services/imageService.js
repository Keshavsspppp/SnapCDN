import { fileTypeFromBuffer } from 'file-type';
import { imageSize } from 'image-size';

import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

// A file that decodes to more pixels than this is refused: it is either broken
// or a decompression bomb, and Stage 2 will run resizes over these buffers.
const MAX_PIXELS = 50_000_000; // 50MP
const MAX_SIDE = 20_000;

/**
 * Validate an upload from its bytes alone, in two passes.
 *
 * 1. Magic bytes decide the type. `Content-Type` and the filename extension are
 *    both attacker-controlled and are never consulted.
 * 2. The header is then actually parsed for dimensions. Pass 1 is a short prefix
 *    match — GIF, for instance, is three bytes — so a text or HTML file with an
 *    image prefix sails through it. Requiring a parseable image header rejects
 *    those, and populates width/height as a side effect.
 *
 * SVG is excluded from the allowlist by design: it has no magic number, and it
 * is an active document format (scripts, external refs) rather than a bitmap.
 *
 * Neither pass is a substitute for `X-Content-Type-Options: nosniff` on
 * delivery, which is what actually stops a browser reinterpreting a crafted
 * image/gif response as HTML. Re-encoding through sharp in Stage 2 closes the
 * gap properly.
 */
export async function inspectImage(buffer) {
  const detected = await fileTypeFromBuffer(buffer);

  if (!detected) {
    throw ApiError.unsupportedMediaType(
      'Could not identify the file type from its contents. Only image uploads are accepted.',
      { allowed: config.upload.allowedMimeTypes },
    );
  }

  if (!config.upload.allowedMimeTypes.includes(detected.mime)) {
    throw ApiError.unsupportedMediaType(`File type ${detected.mime} is not allowed.`, {
      detected: detected.mime,
      allowed: config.upload.allowedMimeTypes,
    });
  }

  const { width, height } = readDimensions(buffer, detected.mime);

  return { mime: detected.mime, ext: detected.ext, width, height };
}

function readDimensions(buffer, mime) {
  let raw;
  try {
    raw = imageSize(buffer);
  } catch {
    throw ApiError.unsupportedMediaType(
      `File claims to be ${mime} but its header could not be parsed as an image.`,
    );
  }

  let { width, height } = raw;
  if (!width || !height || width < 1 || height < 1) {
    throw ApiError.unsupportedMediaType(
      `File claims to be ${mime} but reports no usable dimensions.`,
    );
  }

  // EXIF orientations 5-8 rotate by 90 degrees, so the stored pixel dimensions
  // are transposed relative to how the image is displayed.
  if (typeof raw.orientation === 'number' && raw.orientation >= 5 && raw.orientation <= 8) {
    [width, height] = [height, width];
  }

  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    throw ApiError.payloadTooLarge(
      `Image dimensions ${width}x${height} exceed the limit of ${MAX_SIDE}px per side / ${MAX_PIXELS / 1_000_000}MP total.`,
      { width, height, maxSide: MAX_SIDE, maxPixels: MAX_PIXELS },
    );
  }

  return { width, height };
}
