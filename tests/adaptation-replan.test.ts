import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import type { AdaptDraft } from '../shared/remake-types.ts';
import type { ModelDescriptor } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import { AdaptService } from '../server/remake/adapt.ts';
import { replanDraft } from '../server/remake/replan.ts';
import { registerRemakeRoutes } from '../server/remake/routes.ts';
import { RemakeService } from '../server/remake/service.ts';
import { RemakeError } from '../server/remake/url-ingest.ts';

const video = {
  id: 'short-video', modality: 'video', supportedModes: ['text-to-video'],
  supportsAudioOutput: true, capabilities: { durations: [2, 3, 5] },
} as ModelDescriptor;

function draft(): AdaptDraft {
  return {
    adaptedTitle: '夜班', logline: '交班前，两人发现门已锁。', analysisId: 'private-analysis', runId: 'private-run',
    genreTag: '剧情', aspectRatio: '9:16', recommendedKind: 'short-drama', recommendedVideoModel: 'long-video',
    modelUsed: 'first-writer', initialReview: 'unavailable', initialReviewReason: 'timeout', visualStyle: '真人',
    characters: ['小雨', '阿平'].map((name, i) => ({
      id: 'actor-' + i, name, visualPrompt: '雨衣', role: '员工', voiceStyle: '年轻', description: '值晚班',
      photoUrl: '/api/remake/private-portrait.png', libraryItemId: 'private-cast',
    })),
    scenes: [{ id: 'hall', name: '大厅', description: '门内', visualPrompt: '空荡大厅' }],
    shots: [{
      index: 1, title: '交班', sceneId: 'hall', characterIds: ['actor-0', 'actor-1'], durationSec: 20,
      camera: '跟拍', visualPrompt: '两人走近门口', motionPrompt: '小雨拧门把，阿平转身找钥匙。',
      lines: [
        { startSec: 0, endSec: 2, speakerName: '小雨', text: '旧台词。' },
        { startSec: 6, endSec: 9, speakerName: '阿平', text: '等一下。' },
      ],
      dialogue: '小雨：锁了，小心！\n阿平：等一下。\n阿平：我来。',
    }],
  };
}

function plan() {
  const shot = {
    title: '交班', sceneId: 'hall', characterIds: ['actor-0', 'actor-1'], durationSec: 2, camera: '中景',
    visualPrompt: '小雨站在门前', motionPrompt: '小雨拧门把。',
  };
  return [
    { ...shot, takeId: 'a', handoff: 'reset', lines: [{ speakerName: '小雨', text: '锁了，', startSec: 0, endSec: 1 }] },
    { ...shot, takeId: 'b', handoff: 'continue', lines: [{ speakerName: '小雨', text: '小心！', startSec: 0, endSec: 1 }] },
    { ...shot, takeId: 'c', handoff: 'reverse', durationSec: 3, lines: [
      { speakerName: '阿平', text: '等一下。我来。', startSec: 0, endSec: 2 },
    ] },
  ];
}

test('replan splits long takes at real model durations, keeps the edited script and protects photo bindings', async () => {
  const source = draft();
  const snapshot = structuredClone(source);
  const result = await replanDraft(source, video, async (messages, models) => {
    assert.deepEqual(models, ['writer']);
    assert.match(String(messages[0].content), /2\/3\/5/);
    assert.match(String(messages[1].content), /锁了，小心！/);
    assert.doesNotMatch(JSON.stringify(messages), /旧台词|private-|photoUrl|libraryItemId/);
    return { data: { shots: plan(), characters: [], scenes: [], adaptedTitle: '错误片名' }, modelUsed: 'writer' };
  }, ['writer']);
  assert.deepEqual(source, snapshot);
  assert.equal(result.adaptedTitle, source.adaptedTitle);
  assert.deepEqual(result.scenes, source.scenes);
  assert.deepEqual(result.characters, source.characters);
  assert.notEqual(result.characters, source.characters);
  assert.deepEqual(result.shots.map(s => s.index), [1, 2, 3]);
  assert.deepEqual(result.shots.map(s => s.durationSec), [2, 2, 3]);
  assert.deepEqual(result.shots.map(s => s.handoff), ['reset', 'continue', 'reverse']);
  assert.deepEqual(result.shots.map(s => s.dialogue), ['小雨：锁了，', '小雨：小心！', '阿平：等一下。我来。']);
  assert.equal(result.modelUsed, 'writer');
  assert.equal(result.recommendedVideoModel, video.id);
  assert.ok(!('initialReview' in result || 'initialReviewReason' in result));
});

test('invalid timing is sent back once, then only an intact, shootable plan is accepted', async () => {
  let calls = 0;
  const result = await replanDraft(draft(), video, async messages => {
    const shots = plan();
    if (++calls === 1) shots[0].durationSec = 4;
    else assert.match(String(messages.at(-1)?.content), /4秒|时长/);
    return { data: { shots }, modelUsed: 'writer' };
  }, ['writer']);
  assert.equal(calls, 2);
  assert.equal(result.shots.length, 3);
});

test('reject dialogue loss, speaker changes, reordering, scene substitution and overrun without mutating the draft', async () => {
  for (const mutate of [
    (s: ReturnType<typeof plan>) => { s[0].lines = []; },
    (s: ReturnType<typeof plan>) => { s[0].lines[0].speakerName = '阿平'; },
    (s: ReturnType<typeof plan>) => { s.reverse(); },
    (s: ReturnType<typeof plan>) => { s[1].sceneId = 'new-scene'; },
    (s: ReturnType<typeof plan>) => { s[2].lines[0].text = '等一下，我来。'; },
    (s: ReturnType<typeof plan>) => {
      for (let i = 0; i < 11; i++) s.push({ ...s[2], takeId: 'end' + i, lines: [], durationSec: 5 });
    },
  ]) {
    const source = draft(), snapshot = structuredClone(source);
    let calls = 0;
    await assert.rejects(replanDraft(source, video, async () => {
      calls++;
      const shots = plan();
      mutate(shots);
      return { data: { shots }, modelUsed: 'writer' };
    }, ['writer']), e => e instanceof RemakeError && e.code === 'SCENE_PLAN_INVALID' && e.message.includes('原稿未变'));
    assert.equal(calls, 2);
    assert.deepEqual(source, snapshot);
  }
});

test('unsupported models and private media in free text never reach the writer', async () => {
  let calls = 0;
  const generate = async () => { calls++; throw new Error('unexpected'); };
  await assert.rejects(replanDraft(draft(), { ...video, supportsAudioOutput: false }, generate, ['writer']), /原声/);
  const source = draft();
  source.shots[0].visualPrompt = 'file:///private/photo.jpg';
  await assert.rejects(replanDraft(source, video, generate, ['writer']), /文件路径/);
  assert.equal(calls, 0);
});

test('POST /adapt/replan saves a new reviewed run without forwarding cast or source images', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'otv-replan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = draft();
  const { analysisId, runId } = source;
  const dir = path.join(root, '.adaptations', analysisId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'analysis.json'), JSON.stringify({
    id: analysisId, suggestions: [], contactSheetUrl: 'data:image/jpeg;base64,cHJpdmF0ZQ==',
  }));
  const store = new ProjectStore(root);
  const providers = { listModels: async () => [video] } as unknown as ProviderService;
  const remakeService = new RemakeService(store, providers);
  const requests: string[] = [];
  const adaptService = new AdaptService(store, providers, remakeService, {
    async generate(messages) {
      requests.push(JSON.stringify(messages));
      return { data: { shots: plan() }, modelUsed: 'writer' };
    },
    async review(messages) {
      requests.push(JSON.stringify(messages));
      return { data: { edits: [] }, modelUsed: 'reviewer' };
    },
  });
  const app = new Hono();
  registerRemakeRoutes(app, { store, providers, adaptService, remakeService });
  const saved = await adaptService.saveDraft(analysisId, source);
  const original = path.join(dir, 'runs', runId!, 'draft.json');
  const before = await readFile(original, 'utf8');
  const response = await app.request('/api/remake/adapt/replan', {
    method: 'POST', headers: { host: '127.0.0.1', 'content-type': 'application/json' },
    body: JSON.stringify({ analysisId, runId, draft: saved, videoModel: video.id }),
  });
  assert.equal(response.status, 201);
  const { draft: next } = await response.json() as { draft: AdaptDraft };
  assert.notEqual(next.runId, runId);
  assert.equal(next.initialReview, 'passed');
  assert.equal(next.initialReviewReason, undefined);
  assert.deepEqual(next.characters, saved.characters);
  assert.deepEqual((await adaptService.getSession(analysisId, next.runId)).draft, next);
  assert.equal(await readFile(original, 'utf8'), before);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests.join(''), /data:image|image_url|photoUrl|libraryItemId|private-|contactSheetUrl/);
});
