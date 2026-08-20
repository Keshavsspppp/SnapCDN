import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import { assertValidSignature, signAsset } from '../src/services/signingService.js';
import { parseTransformParams } from '../src/services/transformService.js';

const assetId = randomUUID();
const verify = (query, canonical = '') => {
  try {
    assertValidSignature({ assetId, canonical, query });
    return 200;
  } catch (e) {
    return e.statusCode;
  }
};

describe('signed URLs', () => {
  it('accepts a signature it just issued', () => {
    const { exp, sig } = signAsset({ assetId, canonical: '' });
    assert.equal(verify({ exp: String(exp), sig }), 200);
  });

  it('rejects an altered signature', () => {
    const { exp, sig } = signAsset({ assetId, canonical: '' });
    const altered = sig.slice(0, -1) + (sig.at(-1) === '0' ? '1' : '0');
    assert.equal(verify({ exp: String(exp), sig: altered }), 403);
  });

  it('rejects a signature for different params', () => {
    // The params are inside the payload, so a link for w=300 must not work
    // for w=1200 — otherwise a share link is a free transform endpoint.
    const small = parseTransformParams({ w: '300' }).canonical;
    const large = parseTransformParams({ w: '1200' }).canonical;
    const { exp, sig } = signAsset({ assetId, canonical: small });
    assert.equal(verify({ exp: String(exp), sig }, small), 200);
    assert.equal(verify({ exp: String(exp), sig }, large), 403);
  });

  it('rejects a signature for a different asset', () => {
    const { exp, sig } = signAsset({ assetId: randomUUID(), canonical: '' });
    assert.equal(verify({ exp: String(exp), sig }), 403);
  });

  it('rejects an expired signature', () => {
    const { sig } = signAsset({ assetId, canonical: '' });
    assert.equal(verify({ exp: '1000000000', sig }), 403);
  });

  it('404s when no signature is presented, so private ids cannot be enumerated', () => {
    // A flat 403 would mean 403 = "real and private", 404 = "no such id".
    assert.equal(verify({}), 404);
    assert.equal(verify({ exp: '', sig: '' }), 404);
  });

  it('rejects malformed input without throwing something unhandled', () => {
    const { exp } = signAsset({ assetId, canonical: '' });
    assert.equal(verify({ exp: String(exp), sig: 'not-hex' }), 403);
    assert.equal(verify({ exp: 'abc', sig: 'aa' }), 403);
  });

  it('clamps the requested lifetime', () => {
    assert.throws(() => signAsset({ assetId, ttlSeconds: 0 }), (e) => e.statusCode === 400);
    assert.throws(() => signAsset({ assetId, ttlSeconds: 999999999 }), (e) => e.statusCode === 400);
  });
});
