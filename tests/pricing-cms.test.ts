import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getOpenTvPricingConfig, resetPricingCmsCache } from '../server/pricing-cms.ts';
import { resetGoPricingCache } from '../server/go-pricing.ts';
import { DEFAULT_REPEAT_TIERS, desktopPricingResourceSchema } from '../shared/prism-pricing.ts';

test('Prism cannot lower the AMR checkout minimum or discard valid custom limits', () => {
  assert.equal(desktopPricingResourceSchema.parse({ minCustomUsd: 5 }).minCustomUsd, 10);
  assert.equal(desktopPricingResourceSchema.parse({ minCustomUsd: 15 }).minCustomUsd, 15);
});

function envelope(
  resourceId: string,
  environment: 'prod' | 'dev',
  locale: string,
  schemaVersion: number,
  version: string,
  content: unknown,
) {
  return {
    localeVersion: 'v1',
    resourceId,
    environment,
    channel: 'default',
    publicationId: '50765685-f48c-4b4a-8364-21ee34a86e7f',
    generation: 1,
    versionId: 'ver_a201c064c4eabb660583742cabc1b829',
    versionRevision: 1,
    version,
    schemaId: '072a3873-7275-46f5-8627-5d96de3b800a',
    schemaVersion,
    defaultLocale: 'en',
    locale,
    content,
  };
}

const sampleModels = [
  { slug: 'seedance-2-5', name: 'Seedance 2.5', type: 'video', provider: 'ByteDance', priceSummary: '$6.4/1M vid tok' },
  { slug: 'elevenlabs-v3', name: 'ElevenLabs V3', type: 'audio', provider: 'ElevenLabs', priceSummary: '$0.1 / 1K chars' },
  {
    slug: 'nano-banana-3',
    name: 'Nano Banana 3',
    type: 'image',
    provider: 'Google',
    priceSummary: '$0.04/img',
    imageGenRows: [{ key: '1K', label: '1K resolution (default)', rate: 0.04 }],
  },
  { slug: 'tripo-3-0', name: 'Tripo 3.0', type: '3d', provider: 'Tripo', priceSummary: '$0.3 / gen' },
  { slug: 'gpt-6-3-astra', name: 'GPT-6.3 Astra', type: 'llm', provider: 'OpenAI', input: 8, output: 40 },
];

// RAI-18: the private prism-client SDK that used to load remote pricing is removed. The bundled
// defaults are the only source, and nothing is ever requested over the network.
test('pricing config comes only from the bundled defaults and makes no network request', async (t) => {
  resetPricingCmsCache();
  resetGoPricingCache();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return new Response(null, { status: 503 });
  });
  for (const [environment, locale] of [['prod', 'ja-JP'], ['dev', 'en-US'], ['off', 'ko-KR']] as const) {
    resetPricingCmsCache();
    const config = await getOpenTvPricingConfig({ environment, locale });
    assert.equal(config.source, 'fallback', environment);
    assert.deepEqual(config.repeatTiers, DEFAULT_REPEAT_TIERS);
  }
  assert.equal(requests, 0);
});
