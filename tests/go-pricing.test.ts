import assert from 'node:assert/strict';
import { test } from 'node:test';
import { goPricing, goPricingWithMeta, resetGoPricingCache } from '../server/go-pricing.ts';
import { PRISM_COROUTER_MODELS_RESOURCE_ID } from '../shared/prism-pricing.ts';

function prismLocaleEnvelope(models: unknown[], version = '1.1.0-test') {
  return {
    localeVersion: 'v1',
    resourceId: PRISM_COROUTER_MODELS_RESOURCE_ID,
    environment: 'prod',
    channel: 'default',
    publicationId: '50765685-f48c-4b4a-8364-21ee34a86e7f',
    generation: 1,
    versionId: 'ver_a201c064c4eabb660583742cabc1b829',
    versionRevision: 1,
    version,
    schemaId: '072a3873-7275-46f5-8627-5d96de3b800a',
    schemaVersion: 2,
    defaultLocale: 'en',
    locale: 'en',
    content: { models },
  };
}

const sampleModels = [
  { slug: 'seedance-2-5', name: 'Seedance 2.5', type: 'video', provider: 'ByteDance', icon: '/agents/bytedance.svg', priceSummary: '$6.4–$11.7/1M vid tok' },
  { slug: 'elevenlabs-v3', name: 'ElevenLabs V3', type: 'audio', provider: 'ElevenLabs', icon: 'https://r.open-design.ai/files/el.png', priceSummary: '$0.1 / 1K chars' },
  {
    slug: 'nano-banana-3',
    name: 'Nano Banana 3',
    type: 'image',
    provider: 'Google',
    icon: 'https://r.open-design.ai/files/nb3.png',
    priceSummary: '$0.0336–$0.3402/img',
    minRate: 0.0336,
    imageGenRows: [
      { key: '1K', label: '1K resolution (default)', rate: 0.0336 },
      { key: '2K', label: '2K resolution', rate: 0.0504 },
    ],
  },
  { slug: 'tripo-3-0', name: 'Tripo 3.0', type: '3d', provider: 'Tripo', icon: '/model-icons/tripo.svg', priceSummary: '$0.3 / gen' },
  { slug: 'gpt-6-3-astra', name: 'GPT-6.3 Astra', type: 'llm', provider: 'OpenAI', icon: '/agents/openai.svg', input: 8, output: 40 },
];

test('Rainbow: the online price catalog is gone, so it falls back to the bundled list and never touches the network', async (t) => {
  resetGoPricingCache();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('no network expected'); });
  const snapshot = await goPricingWithMeta({ environment: 'prod' });
  assert.equal(snapshot.source, 'fallback');
  assert.deepEqual(snapshot.rows, []);
  assert.equal(requests, 0);
  assert.deepEqual(await goPricing(), []);
});
