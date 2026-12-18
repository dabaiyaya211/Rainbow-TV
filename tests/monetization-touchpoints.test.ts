import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { standaloneApiPrefix } from '../shared/api-prefix.ts';
import { pollJob, ApiError } from '../web/src/api/job-poll.ts';
import { createServer } from './fixtures/server.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenDesignMediaError } from '../server/providers/opendesign.ts';
import { buildOpenDesignOutboundUrl } from '../shared/tracking-config.ts';
import type { ProviderConfig } from '../shared/types.ts';
import {
  classifyNodeError,
  hasConfiguredByokProvider,
  isPaidMultimodalPlan,
  resolveTemplatePlacementId,
} from '../web/src/utils/monetization.ts';

test('OpenDesignMediaError maps 402/403/401 cleanly and never attaches billing to 429/503', () => {
  const err402 = new OpenDesignMediaError('image', 402, 'insufficient credits', 'ws_test');
  assert.equal(new URL(err402.billing!.rechargeUrl).searchParams.get('workspaceId'), 'ws_test');
  assert.equal(err402.billing?.code, 'insufficient_balance');
  assert.equal(err402.authExpired, undefined);

  const err403 = new OpenDesignMediaError('video', 403, 'plan tier required', 'ws_test');
  assert.equal(new URL(err403.billing!.rechargeUrl).searchParams.get('workspaceId'), 'ws_test');
  assert.doesNotMatch(err402.message, /HTTP|insufficient credits/);
  assert.doesNotMatch(err403.message, /HTTP|plan tier required/);
  assert.match(err402.message, /workspace credits/);
  assert.match(err403.message, /workspace plan/);
  assert.equal(err403.billing?.code, 'tier_limit_exceeded');

  const err401 = new OpenDesignMediaError('audio', 401, 'unauthorized');
  assert.equal(err401.billing, undefined);
  assert.equal(err401.authExpired, true);

  const err429 = new OpenDesignMediaError('video', 429, 'rate limited');
  assert.equal(err429.billing, undefined);
  assert.equal(err429.authExpired, undefined);

  const err503 = new OpenDesignMediaError('image', 503, 'service unavailable');
  assert.equal(err503.billing, undefined);
});

test('classifyNodeError classifies billing/auth errors and isolates 429/503', () => {
  assert.equal(
    classifyNodeError({ body: { billing: { code: 'insufficient_balance' } } }),
    'insufficient_balance',
  );
  assert.equal(
    classifyNodeError({ body: { billing: { code: 'tier_limit_exceeded' } } }),
    'tier_limit_exceeded',
  );
  assert.equal(classifyNodeError({ body: { authExpired: true } }), 'auth_expired');
  const stale = { billing: { code: 'insufficient_balance' } };
  assert.equal(classifyNodeError({ status: 429, body: stale }), 'rate_limited');
  assert.equal(classifyNodeError({ status: 500, body: stale }), undefined);
  assert.equal(classifyNodeError(new Error('HTTP 599: insufficient balance')), undefined);
  assert.equal(
    classifyNodeError(new Error('OpenDesign image submit HTTP 402: insufficient balance')),
    'insufficient_balance',
  );
  assert.equal(
    classifyNodeError(new Error('OpenDesign video submit HTTP 403: plan required')),
    'tier_limit_exceeded',
  );
  assert.equal(
    classifyNodeError(new Error('OpenDesign video submit HTTP 429: rate limit')),
    'rate_limited',
  );
  assert.equal(
    classifyNodeError(new Error('OpenDesign image submit HTTP 503: service unavailable')),
    undefined,
  );
});

test('isPaidMultimodalPlan distinguishes Free/Go from Plus+ tiers', () => {
  assert.equal(isPaidMultimodalPlan(undefined), false);
  assert.equal(isPaidMultimodalPlan('free'), false);
  assert.equal(isPaidMultimodalPlan('Go'), false);
  assert.equal(isPaidMultimodalPlan('Go Plus'), true);
  assert.equal(isPaidMultimodalPlan('pro_100'), true);
  assert.equal(isPaidMultimodalPlan('ultra_400'), true);
});

test('hasConfiguredByokProvider ignores OpenDesign account and local-video providers', () => {
  const onlyCloudAndLocal: ProviderConfig[] = [
    { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true },
    { id: 'local-minimax-h3', kind: 'local-video', name: 'Local H3', enabled: true },
    { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: false },
  ];
  assert.equal(hasConfiguredByokProvider(onlyCloudAndLocal), false);

  const withByok: ProviderConfig[] = [
    ...onlyCloudAndLocal.slice(0, 2),
    { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: true },
  ];
  assert.equal(hasConfiguredByokProvider(withByok), true);
});

test('resolveTemplatePlacementId and buildOpenDesignOutboundUrl propagate template attribution and recommended plan', () => {
  const placementId = resolveTemplatePlacementId({
    sourceTemplateId: 'tpl-comic-changan-16x9',
    tags: [],
  });
  assert.equal(placementId, 'tpl-comic-changan-16x9');

  const attributed = buildOpenDesignOutboundUrl({
    target: 'billing_plan',
    hookId: 'node_403_upgrade',
    placementId,
    recommendedPlan: 'plus',
    telemetryEnabled: true,
  });
  const parsed = new URL(attributed.url);
  assert.equal(parsed.searchParams.get('od_placement_id'), 'tpl-comic-changan-16x9');
  assert.equal(parsed.searchParams.get('plan'), 'plus');
  assert.equal(parsed.searchParams.get('hook_id'), 'node_403_upgrade');

  const optedOut = buildOpenDesignOutboundUrl({
    target: 'billing_plan',
    hookId: 'node_403_upgrade',
    placementId,
    recommendedPlan: 'plus',
    telemetryEnabled: false,
  });
  assert.equal(optedOut.url.includes('od_placement_id'), false);
  assert.equal(optedOut.url.includes('plan='), false);
});

test('media API and saved canvas agree after billing, login and transient failures on retry', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-media-errors-'));
  const server = await createServer({
    projectsDir: path.join(root, 'projects'),
    configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'),
    enableWatcher: false,
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const { project, canvas } = await server.store.createProject({ name: 'Media errors' });
  (server.executor as unknown as { providers: { validateMediaBindings?: () => Promise<void> } }).providers.validateMediaBindings = async () => {};
  let status = 402;
  for (const [type, method] of [
    ['image', 'generateImage'], ['video', 'generateVideo'], ['audio', 'generateAudio'],
  ] as const) {
    server.providers[method] = async () => { throw new OpenDesignMediaError(type, status, 'mock'); };
    const { node } = await server.store.addNode(project.id, canvas.id, {
      type, position: { x: 0, y: 0 }, data: { label: type, prompt: 'test', model: 'opendesign:mock' },
    });
    for (const [code, expected] of [
      [402, 'insufficient_balance'], [403, 'tier_limit_exceeded'], [401, 'auth_expired'],
      [429, 'rate_limited'], [500, undefined],
    ] as const) {
      status = code;
      await assert.rejects(pollJob(
        async (url, init) => {
          const res = await server.app.request(standaloneApiPrefix + url, init);
          assert.equal(res.status, init.method === 'POST' ? 202 : 200);
          return res.json();
        },
        `/projects/${project.id}/canvases/${canvas.id}/nodes/${node.id}/run`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      ), (error: unknown) => {
        assert.ok(error instanceof ApiError);
        const body = error.body as { billing?: { code: string }; authExpired?: boolean } | undefined;
        assert.equal(error.status, code);
        assert.equal(classifyNodeError(error), expected);
        if (code === 429) assert.equal(body?.billing, undefined);
        else assert.equal(body?.billing?.code ?? (body?.authExpired ? 'auth_expired' : undefined), expected);
        return true;
      });
      const saved = await server.store.getCanvas(project.id, canvas.id);
      assert.equal(saved.nodes.find(n => n.id === node.id)?.data.errorCode, expected);
    }
  }
});
