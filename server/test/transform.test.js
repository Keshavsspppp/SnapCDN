import assert from 'node:assert/strict';
import { randomFillSync } from 'node:crypto';
import { describe, it } from 'node:test';

import sharp from 'sharp';

import { parseTransformParams, runTransform } from '../src/services/transformService.js';

const status = (fn) => {
  try {
    fn();
    return 200;
  } catch (e) {
    return e.statusCode;
  }
};

describe('parseTransformParams', () => {
  it('returns null when nothing was asked for', () => {
    assert.equal(parseTransformParams({}), null);
    assert.equal(parseTransformParams({ w: '', h: '  ' }), null);
  });

  it('ignores unknown params so analytics tags do not fragment the cache', () => {
    assert.equal(parseTransformParams({ utm_source: 'x' }), null);
    assert.equal(
      parseTransformParams({ w: '300', utm_source: 'x' }).hash,
      parseTransformParams({ w: '300' }).hash,
    );
  });

  it('canonicalises so param order does not change the cache key', () => {
    const a = parseTransformParams({ w: '300', h: '200', format: 'WebP', q: '80' });
    const b = parseTransformParams({ q: '80', format: 'webp', h: '200', w: '300' });
    assert.equal(a.canonical, b.canonical);
    assert.equal(a.hash, b.hash);
    assert.equal(a.format, 'webp');
    assert.match(a.hash, /^[0-9a-f]{16}$/);
  });

  it('gives different params different keys', () => {
    assert.notEqual(parseTransformParams({ w: '300' }).hash, parseTransformParams({ w: '301' }).hash);
  });

  it('rejects malformed and out-of-range values', () => {
    for (const q of [{ w: '0' }, { w: '4001' }, { w: '-5' }, { w: 'abc' }, { w: '800px' }, { w: '100.5' }, { h: '99999' }, { w: ['1', '2'] }]) {
      assert.equal(status(() => parseTransformParams(q)), 400, JSON.stringify(q));
    }
  });

  it('rejects formats outside the allowlist', () => {
    assert.equal(status(() => parseTransformParams({ format: 'gif' })), 400);
    assert.equal(status(() => parseTransformParams({ format: 'bmp' })), 400);
  });

  it('rejects quality without a format, since it would silently do nothing', () => {
    assert.equal(status(() => parseTransformParams({ q: '80' })), 400);
    assert.equal(parseTransformParams({ q: '80', format: 'jpeg' }).quality, 80);
  });

  it('accepts the boundaries', () => {
    assert.equal(parseTransformParams({ w: '4000' }).width, 4000);
    assert.equal(parseTransformParams({ q: '1', format: 'jpeg' }).quality, 1);
    assert.equal(parseTransformParams({ q: '100', format: 'jpeg' }).quality, 100);
  });
});

// Noise, not flat colour: a solid image compresses to nothing and the quality
// assertions below would pass on byte-identical output.
const source = await sharp(randomFillSync(Buffer.alloc(800 * 600 * 3)), {
  raw: { width: 800, height: 600, channels: 3 },
})
  .png()
  .toBuffer();

describe('runTransform', () => {

  it('preserves aspect ratio', async () => {
    const out = await runTransform(source, parseTransformParams({ w: '200' }), 'image/png');
    assert.deepEqual([out.width, out.height], [200, 150]);
  });

  it('keeps the source format when none is requested', async () => {
    const out = await runTransform(source, parseTransformParams({ w: '200' }), 'image/png');
    assert.equal(out.mimeType, 'image/png');
  });

  it('fits inside the box without cropping', async () => {
    const out = await runTransform(source, parseTransformParams({ w: '400', h: '100' }), 'image/png');
    assert.ok(out.width <= 400 && out.height <= 100);
  });

  it('never upscales past the original', async () => {
    const out = await runTransform(source, parseTransformParams({ w: '4000' }), 'image/png');
    assert.equal(out.width, 800);
  });

  it('converts format', async () => {
    const out = await runTransform(source, parseTransformParams({ format: 'webp', q: '80' }), 'image/png');
    assert.equal(out.mimeType, 'image/webp');
    assert.equal(out.buffer.subarray(8, 12).toString(), 'WEBP');
  });

  it('honours quality', async () => {
    const hi = await runTransform(source, parseTransformParams({ format: 'jpeg', q: '95' }), 'image/png');
    const lo = await runTransform(source, parseTransformParams({ format: 'jpeg', q: '10' }), 'image/png');
    assert.ok(hi.buffer.length > lo.buffer.length);
  });

  it('rejects input sharp cannot decode', async () => {
    await assert.rejects(
      () => runTransform(Buffer.from('not an image'), parseTransformParams({ w: '100' }), 'image/png'),
      (e) => e.statusCode === 422,
    );
  });
});
