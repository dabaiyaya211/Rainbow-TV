import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import { AdaptService } from '../server/remake/adapt.ts';
import { validSelection, rangeDuration } from '../server/remake/episode-agent.ts';
import { actionGroups } from '../server/remake/action-evidence.ts';
import { registerRemakeRoutes } from '../server/remake/routes.ts';
import type { RemakeService } from '../server/remake/service.ts';
import { MAX_EPISODE_SEC, runtimeSec } from '../shared/adapt-timing.ts';

test('a long source allows late and discontinuous selections, with a separate inspection budget', () => {
  const source = { startSec: 0, endSec: 3600 };
  const select = (pairs: number[][], action = 'select') => validSelection({
    action, reason: '保留前因和结尾', ranges: pairs.map(([startSec, endSec]) => ({ startSec, endSec })),
  }, source);
  const selected = select([[1250, 1260], [3550, 3600]])!;
  assert.equal(rangeDuration(selected.ranges), MAX_EPISODE_SEC);
  assert.ok(select([[1240, 1260], [3550, 3600]], 'inspect'));
  assert.equal(select([[1240, 1260], [3550, 3600]]), undefined);
  assert.equal(select([[3595, 3601]]), undefined);
  assert.equal(select([[8, 12], [10, 14]]), undefined);
  assert.equal(select([]), undefined);
  const frames = actionGroups(new Uint8Array(80 * 48 * 8 * 60)).flatMap(g => g.frames);
  assert.equal(frames[0], 0);
  assert.equal(frames.at(-1), 479);
  assert.ok(frames.every((n, i) => i === 0 || n > frames[i - 1]));
});

test('automatic writing revises an overrun, preserves the ending, and all 20 shots survive save and build', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-episode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const providers = { listModels: async () => [] } as unknown as ProviderService;
  const remake = { capabilities: async () => ({}) } as RemakeService;
  let calls = 0;
  const service = new AdaptService(store, providers, remake, {
    async generate(messages) {
      const n = ++calls;
      if (n === 3) assert.match(String(messages.at(-1)?.content), /60 秒/);
      const sequence = Array.from({ length: 20 }, (_, i) => ({
        title: '镜头' + (i + 1), summary: '事件' + i, durationSec: n === 2 ? 4 : 3,
        stage: i === 19 ? 'resolution' : 'setup',
      }));
      return { modelUsed: 'mock', data: n === 1 ? { beats: sequence } : { shots: sequence } };
    },
  });
  const { analysis } = await service.analyzeReference({ storyText: '一封信跨过许多年，终于回到家乡。' });
  assert.equal(analysis.beats.length, 20);
  const draft = await service.draftScript({ analysisId: analysis.id, shotCount: 'auto' });
  assert.equal(calls, 3);
  assert.equal(runtimeSec(draft.shots), 60);
  assert.equal(draft.shots.at(-1)?.title, '镜头20');
  const app = new Hono();
  registerRemakeRoutes(app, { store, providers });
  const patch = await app.request('/api/remake/adapt/' + analysis.id + '/draft', {
    method: 'PATCH', headers: { host: '127.0.0.1', 'Content-Type': 'application/json' }, body: JSON.stringify(draft),
  });
  assert.equal(patch.status, 200);
  const body = { analysisId: analysis.id, draft, shotCount: draft.shots.length };
  const build = () => app.request('/api/remake/adapt/build-workflow', {
    method: 'POST', headers: { host: '127.0.0.1', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  draft.shots[0].durationSec = 4;
  assert.equal((await build()).status, 422);
  draft.shots[0].durationSec = 3;
  const response = await build();
  const result = await response.json() as { workflow: { shots: unknown[] }; error?: string };
  assert.equal(response.status, 201, result.error);
  assert.equal(result.workflow.shots.length, 20);
});
