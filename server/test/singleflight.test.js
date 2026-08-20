import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createSingleflight } from '../src/utils/singleflight.js';
import { isUuid } from '../src/utils/validation.js';

describe('singleflight', () => {
  it('collapses concurrent calls for one key into a single execution', async () => {
    const flight = createSingleflight('test');
    let runs = 0;
    const work = async () => {
      runs += 1;
      await new Promise((r) => setTimeout(r, 40));
      return 'done';
    };

    const results = await Promise.all(Array.from({ length: 12 }, () => flight('k', work)));
    assert.equal(runs, 1);
    assert.ok(results.every((r) => r === 'done'));
    assert.equal(flight.size(), 0);
  });

  it('keeps different keys independent', async () => {
    const flight = createSingleflight('test');
    let runs = 0;
    const work = async () => { runs += 1; };
    await Promise.all([flight('a', work), flight('b', work)]);
    assert.equal(runs, 2);
  });

  it('re-runs once the first call has settled', async () => {
    const flight = createSingleflight('test');
    let runs = 0;
    const work = async () => { runs += 1; };
    await flight('k', work);
    await flight('k', work);
    assert.equal(runs, 2);
  });

  it('propagates rejections and clears the key', async () => {
    const flight = createSingleflight('test');
    await assert.rejects(() => flight('k', async () => { throw new Error('boom'); }));
    assert.equal(flight.size(), 0);
  });
});

describe('isUuid', () => {
  it('accepts real uuids and rejects path tricks', () => {
    assert.ok(isUuid(crypto.randomUUID()));
    for (const bad of ['../../etc/passwd', '', undefined, null, 'not-a-uuid', 123]) {
      assert.equal(isUuid(bad), false, String(bad));
    }
  });
});
