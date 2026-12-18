import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import type { ModelDescriptor } from '../shared/types.ts';
import { preferredAdaptImageModel } from '../shared/adapt-production.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { OpenDesignMediaError } from '../server/providers/opendesign.ts';
import type { ImageGenerationRequest, ProviderService } from '../server/providers/store.ts';
import { portraitError } from '../server/remake/portrait-error.ts';
import { registerRemakeRoutes } from '../server/remake/routes.ts';

test('cast selection excludes disabled, edit-only and incompatible output profiles', () => {
  const models = [
    { id: 'opendesign:nano-banana-3', available: false },
    { id: 'opendesign:gpt-image-2.6-flare', supportedModes: ['image-to-image'] },
    { id: 'only-square', capabilities: { imageProfiles: [{ aspectRatio: '1:1', resolution: '1K' }] } },
    { id: 'can-pose', supportedModes: ['t2i'] },
  ] as ModelDescriptor[];
  assert.equal(preferredAdaptImageModel(models, '3:4'), 'can-pose');
  assert.equal(preferredAdaptImageModel(models.slice(0, 3), '3:4'), '');
  assert.equal(preferredAdaptImageModel(models, '1:1'), 'only-square');
});

test('cast failures are localized without exposing provider response bodies', () => {
  const cases: [Error, string][] = [
    [new OpenDesignMediaError('image', 400, 'unknown or unavailable model'), 'MODEL'],
    [new OpenDesignMediaError('image', 400, 'unpublished output profile for model'), 'PROFILE'],
    [new OpenDesignMediaError('image', 400, 'invalid_request'), 'INPUT'],
    [new OpenDesignMediaError('image', 401, 'expired'), 'AUTH'],
    [new OpenDesignMediaError('image', 402, 'insufficient_balance'), 'BALANCE'],
    [new OpenDesignMediaError('image', 403, 'tier_model_not_entitled'), 'ACCESS'],
    [new OpenDesignMediaError('image', 403, 'content_policy_violation'), 'CONTENT'],
    [new OpenDesignMediaError('image', 429, 'concurrency_limit'), 'BUSY'],
    [new OpenDesignMediaError('image', 503, 'not available'), 'PROVIDER'],
    [new Error('OpenDesign task failed: {"code":"provider_error"} (task_id=test1234)'), 'TASK'],
    [new Error('OpenDesign media generation timed out'), 'TIMEOUT'],
    [new Error('Failed to download generated media (403)'), 'DOWNLOAD'],
    [new Error('fetch failed'), 'NETWORK'],
    [new Error('unexpected'), 'FAILED'],
  ];
  for (const [cause, category] of cases) {
    cause.message += ' https://example.invalid/private Bearer sk-SECRET';
    const result = portraitError(cause);
    assert.equal(result.code, 'PORTRAIT_' + category);
    assert.match(result.message, /\p{Script=Han}/u);
    assert.doesNotMatch(result.message, /private|sk-|task_id|Bearer|https:|HTTP|provider_error/);
  }
});

test('cast API submits once and keeps the real failure category for the studio', async () => {
  const requests: ImageGenerationRequest[] = [];
  const providers = {
    async generateImage(req: ImageGenerationRequest) {
      requests.push(req);
      throw new Error('OpenDesign task failed: {"code":"provider_error","private":"SECRET"} (task_id=sample123)');
    },
    async listModels() { return []; },
  } as unknown as ProviderService;
  const app = new Hono();
  registerRemakeRoutes(app, { providers, store: new ProjectStore() });
  const post = (imageModel?: string) => app.request('/api/remake/cast/generate', {
    method: 'POST', headers: { host: 'localhost:3000', 'content-type': 'application/json' },
    body: JSON.stringify({ name: '测试', description: '一位青年画家', aspectRatio: '3:4', imageModel }),
  });
  const unavailable = await post();
  assert.equal(unavailable.status, 422);
  assert.equal((await unavailable.json()).code, 'PORTRAIT_MODEL');
  assert.equal(requests.length, 0);
  const response = await post('opendesign:gpt-image-2');
  assert.equal(response.status, 502);
  const data = await response.json();
  assert.equal(data.code, 'PORTRAIT_TASK');
  assert.match(data.error, /重试/);
  assert.doesNotMatch(JSON.stringify(data), /SECRET|task_id/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'opendesign:gpt-image-2');
  assert.equal(requests[0].mode, 'text-to-image');
  assert.equal(requests[0].aspectRatio, '3:4');
});
