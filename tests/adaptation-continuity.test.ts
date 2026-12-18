import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import { registerRemakeRoutes } from '../server/remake/routes.ts';
import { cutToNextSchema, directShots } from '../server/remake/shot-continuity.ts';
import type { AdaptDraft, AdaptedShotSpec } from '../shared/remake-types.ts';

const cut = {
  kind: 'action' as const,
  leadOut: 'She hears the latch and reaches towards the door.',
  nextFrame: 'Her left hand is just above the handle.',
  match: 'The key stays in her right hand.',
};

function shot(index: number, sceneId = 'room', actor = 'c1'): AdaptedShotSpec {
  return {
    index, sceneId, characterIds: [actor], durationSec: 5, camera: 'medium',
    title: '镜头' + index, visualPrompt: 'Doorway ' + index, motionPrompt: 'Move ' + index,
    dialogue: index === 1 ? '谁？' : '',
  };
}

test('separate the outgoing gesture, incoming pose and reaction without leaking the next scene', () => {
  const reaction = {
    kind: 'reaction' as const, leadOut: 'She knocks twice.',
    nextFrame: 'The listener pauses mid-step.', match: 'The door stays screen left.',
  };
  const draft = [
    { ...shot(1), cutToNext: cut }, { ...shot(2), cutToNext: reaction }, shot(3, 'room', 'c2'),
  ];
  const [a, b, c] = directShots(draft);
  assert.ok(a.motionPrompt.includes(cut.leadOut));
  assert.ok(!a.visualPrompt.includes(cut.leadOut));
  assert.ok(!a.motionPrompt.includes(cut.nextFrame));
  assert.equal(a.visualPrompt, draft[0].visualPrompt);
  assert.ok(!b.visualPrompt.includes(reaction.match));
  for (const text of [a.motionPrompt, b.visualPrompt, b.motionPrompt]) {
    assert.ok(text.includes(cut.match));
  }
  assert.ok(b.visualPrompt.includes(cut.nextFrame));
  assert.ok(b.motionPrompt.includes(cut.nextFrame));
  assert.ok(b.motionPrompt.includes(reaction.leadOut));
  assert.ok(b.motionPrompt.endsWith(reaction.match));
  assert.ok(!b.visualPrompt.includes(reaction.nextFrame));
  assert.ok(c.visualPrompt.includes(reaction.nextFrame));
  assert.ok(!c.motionPrompt.includes(cut.match));
  assert.equal(draft[1].motionPrompt, 'Move 2');
  assert.deepEqual(directShots(draft), [a, b, c]);
});

test('ignore incomplete model cues, orphaned cuts, changed casts, scene breaks and legacy drafts', () => {
  assert.equal(cutToNextSchema.safeParse({ ...cut, nextFrame: '  ' }).success, false);
  assert.equal(cutToNextSchema.safeParse({ ...cut, leadOut: 'x'.repeat(321) }).success, false);
  assert.equal(cutToNextSchema.safeParse(null).success, false);
  assert.deepEqual(directShots([shot(1), shot(2)]), [shot(1), shot(2)]);
  const first = { ...shot(1), cutToNext: cut };
  assert.deepEqual(directShots([first]), [shot(1)]);
  for (const next of [shot(2, 'street'), shot(2, 'room', 'c2')]) {
    assert.deepEqual(directShots([first, next]), [shot(1), next]);
  }
});

test('save and build through the web API, preserving the prompts on actual script, image and video nodes', async t => {
  const analysisId = 'adapt-' + randomUUID();
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-cut-'));
  const folder = path.join(root, '.adaptations', analysisId);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'analysis.json'), JSON.stringify({ id: analysisId, suggestions: [], relationships: [], viralFormula: {}, characters: [], sourceTitle: "test" }));
  const store = new ProjectStore(root);
  const app = new Hono();
  registerRemakeRoutes(app, { store, providers: { listModels: async () => [] } as unknown as ProviderService });
  const draft: AdaptDraft = {
    analysisId, adaptedTitle: '来客', logline: '敲门', modelUsed: 'mock', genreTag: '剧情',
    aspectRatio: '16:9', visualStyle: '真人', recommendedKind: 'short-drama', recommendedVideoModel: 'mock',
    characters: [{ id: 'c1', name: '林', role: '主角', description: '', visualPrompt: 'portrait', voiceStyle: '' }],
    scenes: [{ id: 'room', name: '室内', description: '', visualPrompt: 'room' }],
    shots: [{ ...shot(1), cutToNext: cut }, shot(2)],
  };
  const request = (route: string, method: string, body: unknown) => app.request('/api/remake/adapt/' + route, {
    method, headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const save = await request(analysisId + '/draft', 'PATCH', draft);
  assert.equal(save.status, 200);
  const saved = await save.json() as { draft: AdaptDraft };
  assert.deepEqual(saved.draft.shots, draft.shots);
  const build = await request('build-workflow', 'POST', { analysisId, draft: saved.draft });
  assert.equal(build.status, 201);
  const { workflow } = await build.json() as { workflow: { projectId: string; canvasId: string } };
  const { nodes } = await store.getCanvas(workflow.projectId, workflow.canvasId);
  const data = (id: string) => nodes.find(n => n.id === id)!.data;
  const script = data('adapt-script').scriptShots!;
  assert.equal(data('adapt-shot-1-img').prompt, draft.shots[0].visualPrompt);
  assert.ok(data('adapt-shot-1-vid').prompt!.includes(cut.leadOut));
  assert.ok(data('adapt-shot-2-img').prompt!.includes(cut.nextFrame));
  assert.ok(data('adapt-shot-2-vid').prompt!.includes(cut.match));
  assert.equal(data('adapt-shot-2-img').prompt, script[1].visualPrompt);
  assert.equal(script[0].dialogue, '谁？');
  assert.equal(data('adapt-shot-1-vid').durationSec, 5);
});
