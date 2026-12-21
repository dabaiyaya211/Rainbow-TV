import assert from 'node:assert/strict';
import { test } from 'node:test';
import { goPricing, goPricingWithMeta, resetGoPricingCache } from '../server/go-pricing.ts';

// RAI-18: the private prism-client SDK that used to load the model price list is removed, so the
// list is always empty (the price page is hidden in Rainbow-TV) and no request is ever made.
test('the model price list is empty and never requested over the network', async (t) => {
  resetGoPricingCache();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return new Response(null, { status: 503 });
  });
  assert.deepEqual(await goPricing(), []);
  for (const environment of ['prod', 'dev', 'off'] as const) {
    const snapshot = await goPricingWithMeta({ environment });
    assert.deepEqual(snapshot.rows, []);
    assert.equal(snapshot.source, 'fallback');
  }
  assert.equal(requests, 0);
});
