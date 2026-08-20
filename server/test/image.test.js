import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { inspectImage } from '../src/services/imageService.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const status = async (buf) => {
  try {
    await inspectImage(buf);
    return 200;
  } catch (e) {
    return e.statusCode;
  }
};

describe('inspectImage', () => {
  it('identifies real images by their bytes', async () => {
    assert.deepEqual(await inspectImage(PNG), { mime: 'image/png', ext: 'png', width: 1, height: 1 });
    assert.equal((await inspectImage(GIF)).mime, 'image/gif');
  });

  it('rejects non-images regardless of what they claim to be', async () => {
    assert.equal(await status(Buffer.from('<?php echo 1; ?>')), 415);
    assert.equal(await status(Buffer.alloc(0)), 415);
  });

  it('rejects SVG, which has no magic number and is an active document', async () => {
    assert.equal(await status(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), 415);
  });

  it('rejects a text file wearing a GIF prefix', async () => {
    // file-type matches GIF on three bytes, so the header parse is what
    // actually catches this. Without it a text/HTML polyglot gets stored.
    assert.equal(await status(Buffer.from('GIF-lookalike? no. plain text.')), 415);
  });

  it('rejects a decompression bomb', async () => {
    const bomb = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0x2c, 0x73, 0x63, 0x72, 0x00, 0x00])]);
    assert.equal(await status(bomb), 413);
  });
});
