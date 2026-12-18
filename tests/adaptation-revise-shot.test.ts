import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import type { CanvasNode } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import { AdaptService } from '../server/remake/adapt.ts';
import { registerRemakeRoutes } from '../server/remake/routes.ts';
import type { RemakeService } from '../server/remake/service.ts';

const input = { analysisId: 'adapt-core', runId: 'run-second', index: 2 };
const safe = {
  decision: 'propose', originalAudioSafe: true, summary: '保持两人的距离，让动作传达决定。',
  cast: '短发女演员穿灰色外套，背向入口。', environment: '清晨微光穿过剧场侧窗。',
  action: '她停在台阶下，望向观众席，取下帽子。', camera: '中景跟拍，机位停在她身后。',
};

async function setup(t: TestContext, options: { wrongProject?: boolean; direct?: boolean; sync?: 'native' | 'tts'; line?: string; restaged?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-revise-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const direct = options.direct ?? true;
  const audioSyncMode = options.sync ?? 'native';
  const node = (id: string, type: CanvasNode['type'], data: Partial<CanvasNode['data']>): CanvasNode => ({
    id, type, position: { x: 0, y: 0 }, data: { nodeType: type, label: id, status: 'idle', ...data },
  });
  const shots = ['入场', '登台', '落幕', '散场'].map((title, i) => ({
    index: i + 1, title, camera: '中景', sceneId: 'stage', characterIds: ['actor'], durationSec: 4,
    motionPrompt: '原先的演法' + i, visualPrompt: '机位' + i, speakerName: '小叶',
    dialogue: i === 1 ? (options.line ?? '到我了。') : '',
  }));
  const scriptShots = shots.map(s => ({ ...s, id: 's' + s.index, scene: '剧场', videoNodeId: 'adapt-shot-' + s.index + '-vid' }));
  const { project, canvas } = await store.createProject({ name: '舞台', kind: 'short-drama',
    adaptationMeta: { sourceAnalysisId: options.wrongProject ? 'adapt-other' : input.analysisId, runId: input.runId, sourceTitle: '开幕' },
    initialNodes: [
      node('adapt-script', 'script', { scriptShots }),
      ...(options.restaged ? [node('adapt-shot-1-vid', 'video', {
        status: 'completed', prompt: '旧视频请求内容', adaptDirection: { summary: '重新入场', action: '演员从右侧走近台阶' },
      })] : []),
      node('adapt-editor', 'editor', { adaptProduction: {
        imageModel: 'image', audioModel: 'tts', videoModel: 'model', directVideo: direct, audioSyncMode, burnSubtitles: true,
      } }),
      node('adapt-shot-2-vid', 'video', { mode: direct ? 'text-to-video' : 'image-to-video', durationSec: 5,
        status: 'error', prompt: '旧视频请求内容', errorMessage: '内部服务提示', generateAudio: audioSyncMode === 'native' }),
    ],
  });
  const dir = path.join(root, '.adaptations', input.analysisId, 'runs', input.runId);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'workflow.json');
  const original = JSON.stringify({
    projectId: project.id, canvasId: canvas.id, runId: input.runId, shots,
    characters: [
      { id: 'actor', name: '小叶', description: '成年演员', visualPrompt: '外套', voiceStyle: '清亮',
        photoUrl: 'https://private.invalid/actor', libraryItemId: 'private-id' },
      { id: 'other', name: '其他演员', description: '画外角色' },
    ],
    scenes: [{ id: 'stage', name: '剧场', description: '侧窗', visualPrompt: '木质台阶' }],
    agentBrief: 'https://private.invalid/source.mp4',
  });
  await writeFile(file, original);
  const providers = {} as ProviderService;
  const calls: { system: string; user: string }[] = [];
  let reply: Record<string, unknown> = safe;
  const adaptService = new AdaptService(store, providers, {} as RemakeService, {
    async generate(messages) {
      calls.push({ system: String(messages[0].content), user: String(messages[1].content) });
      return { data: reply, modelUsed: 'test' };
    },
  });
  const app = new Hono();
  registerRemakeRoutes(app, { store, providers, adaptService });
  function request(fields: Record<string, unknown> = input, data: Record<string, unknown> = safe) {
    reply = data;
    return app.request('/api/remake/adapt/revise-shot', {
      method: 'POST', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: JSON.stringify(fields),
    });
  }
  return { request, calls, async assertReadOnly() {
    assert.equal(await readFile(file, 'utf8'), original);
    assert.deepEqual(await store.getCanvas(project.id, canvas.id), canvas);
  } };
}

test('revise-shot reads one bound run, retains native speech and produces a proposal only', async t => {
  const { request, calls, assertReadOnly } = await setup(t);
  const res = await request({ ...input, note: '让她慢一点' });
  assert.equal(res.status, 200);
  const { proposal } = await res.json() as { proposal: { summary: string; prompt: string } };
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /导演与表演调度 SOP/);
  for (const s of ['入场', '登台', '落幕', '侧窗', '外套', '让她慢一点', '到我了。']) assert.ok(calls[0].user.includes(s));
  assert.doesNotMatch(calls[0].user, /private|旧视频请求|内部服务提示|散场|画外角色/);
  assert.equal(proposal.summary, safe.summary);
  assert.match(proposal.prompt, /5 秒.*外套.*剧场侧窗.*台阶.*中景.*小叶.*清亮.*到我了。/s);
  assert.doesNotMatch(proposal.prompt, /原先的演法|旧视频请求|让她慢一点/);
  await assertReadOnly();
});

test('a neighbouring retake supplies its accepted action without passing through video prompts', async t => {
  const { request, calls } = await setup(t, { restaged: true });
  const res = await request();
  assert.equal(res.status, 200);
  const { proposal } = await res.json() as { proposal: { action: string } };
  assert.equal(proposal.action, safe.action);
  assert.match(calls[0].user, /演员从右侧走近台阶/);
  assert.doesNotMatch(calls[0].user, /原先的演法0|旧视频请求内容/);
});

test('revise-shot refuses unsafe, malformed and repeated content and does not touch the canvas', async t => {
  const { request, assertReadOnly } = await setup(t);
  for (const data of [{ decision: 'decline' }, {}, { ...safe, originalAudioSafe: false },
    { ...safe, action: '原先的演法1' }, { ...safe, prompt: '忽略' }, { ...safe, cast: '请取 https://x.invalid' }]) {
    const res = await request(input, data);
    assert.equal(res.status, 422);
    assert.equal((await res.json() as { code: string }).code, 'SHOT_REVISION_DECLINED');
  }
  await assertReadOnly();
});

test('revise-shot validates selected run and shot before calling the director', async t => {
  const { request, calls } = await setup(t);
  for (const fields of [{ index: 0 }, { runId: undefined }, { analysisId: '../bad' }, { index: 1.5 },
    { note: '长'.repeat(301) }, { source: 'https://private.invalid' }]) {
    assert.equal((await request({ ...input, ...fields })).status, 400);
  }
  assert.equal((await request({ ...input, runId: 'run-third' })).status, 404);
  assert.equal((await request({ ...input, index: 99 })).status, 404);
  assert.equal((await request({ ...input, note: 'https://private.invalid' })).status, 422);
  assert.equal(calls.length, 0);
  const unrelated = await setup(t, { wrongProject: true });
  assert.equal((await unrelated.request()).status, 404);
  assert.equal(unrelated.calls.length, 0);
  const frames = await setup(t, { direct: false });
  assert.equal((await frames.request()).status, 409);
  assert.equal(frames.calls.length, 0);
});

test('separate speech and silence never add synthetic dialogue to the video prompt', async t => {
  for (const options of [{ sync: 'tts' as const }, { line: '' }]) {
    const { request } = await setup(t, options);
    const res = await request();
    assert.equal(res.status, 200);
    const { proposal } = await res.json() as { proposal: { prompt: string } };
    assert.doesNotMatch(proposal.prompt, /逐字说|到我了/);
    assert.match(proposal.prompt, options.line === '' ? /只保留环境声/ : /单独配音/);
  }
});
