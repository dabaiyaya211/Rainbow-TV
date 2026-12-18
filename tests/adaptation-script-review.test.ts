import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import { reviewScript } from '../server/remake/script-review.ts';
import { loadCreativeSopBundle } from '../server/remake/creative-sop.ts';
import { directShots } from '../server/remake/shot-continuity.ts';
import type { RemakeService } from '../server/remake/service.ts';
import type { AdaptedShotSpec } from '../shared/remake-types.ts';
import type { ModelDescriptor } from '../shared/types.ts';

const shots: AdaptedShotSpec[] = [
  { index: 1, sceneId: 'stage', characterIds: ['c1'], title: '候场', camera: '近景', durationSec: 4,
    visualPrompt: 'She is already playing on stage.', motionPrompt: 'She lifts the bow.', dialogue: '' },
  { index: 2, sceneId: 'stage', characterIds: ['c2'], title: '回应', camera: '特写', durationSec: 3,
    visualPrompt: 'The conductor looks down.', motionPrompt: 'He turns to her.', dialogue: '' },
];
const cut = {
  kind: 'reaction', leadOut: 'Her bow stops just above the string.',
  nextFrame: 'The conductor glances up at her bow.', match: 'Music stand on the left.',
};
const repair = { index: 1, evidence: 'already playing', issue: '第一镜起幅提前呈现了演奏的结果。', patch: {
  visualPrompt: 'She faces the conductor with her bow lowered.', cutToNext: cut,
} };
const options = {
  characters: [{ id: 'c1', name: '弦乐手', description: '首次登台', voiceStyle: '', visualPrompt: '', role: '主角' },
    { id: 'c2', name: '指挥', description: '准备起拍', voiceStyle: '', visualPrompt: '', role: '配角' }],
  scenes: [{ id: 'stage', name: '剧场', description: '开场前', visualPrompt: '' }],
  selectedModel: { id: 'model', capabilities: { durations: [3, 4] } } as ModelDescriptor,
  logline: '弦乐手等指挥的起拍。', userPrompt: '{"customDirection":"只靠眼神交换信号"}', models: ['writer'],
};
const generator = (edits: unknown) => async () => ({ data: { edits }, modelUsed: 'reviewer' });

test('director reads shared SOP, chosen intention and actual shot timings once and patches a grounded cut', async () => {
  const draft = structuredClone(shots);
  let calls = 0;
  let prompt = '';
  const result = await reviewScript({ ...options, shots: draft, async generate(messages) {
    calls++;
    prompt = messages.map(m => m.content).join('\n');
    return generator([repair])();
  } });
  assert.equal(calls, 1);
  const sop = loadCreativeSopBundle();
  assert.ok(prompt.includes(sop.directorSop) && prompt.includes(sop.screenwritingSop));
  assert.match(prompt, /只靠眼神交换信号/);
  assert.match(prompt, /"shootSec":4/);
  assert.match(prompt, /"speechSec":0/);
  assert.equal(result.status, 'revised');
  assert.equal(draft[0].visualPrompt, repair.patch.visualPrompt);
  assert.deepEqual(draft[1], shots[1]);
  const compiled = directShots(draft);
  assert.ok(compiled[1].motionPrompt.includes(cut.nextFrame));
  assert.ok(!compiled[0].motionPrompt.includes(cut.nextFrame));
  assert.equal(draft.length, shots.length);
});

test('unsupported claims, dangling cuts or attempts to recast/reorder a draft cannot partially replace good material', async () => {
  const second = { index: 2, evidence: 'looks down', issue: '姿态矛盾', patch: { visualPrompt: 'Changed.' } };
  for (const invalid of [
    { ...second, evidence: 'fake excerpt' },
    { ...second, index: 20 },
    { ...second, patch: { cutToNext: cut } },
    { ...second, patch: { durationSec: 20 } },
    { ...second, patch: { characterIds: ['c1'] } },
    { ...second, patch: { dialogue: '新增台词。' } },
    { ...second, patch: { motionPrompt: ' ' } },
    { ...second, patch: { camera: 'x'.repeat(257) } },
    repair,
  ]) {
    const draft = structuredClone(shots);
    assert.equal((await reviewScript({ ...options, shots: draft, generate: generator([repair, invalid]) })).status, 'invalid');
    assert.deepEqual(draft, shots);
  }
  const draft = structuredClone(shots);
  const changedCast = { ...repair, patch: { cutToNext: { ...cut, kind: 'action' } } };
  assert.equal((await reviewScript({ ...options, shots: draft, generate: generator([changedCast]) })).status, 'invalid');
  draft[1].sceneId = 'outside';
  assert.equal((await reviewScript({ ...options, shots: draft, generate: generator([repair]) })).status, 'invalid');
  assert.equal((await reviewScript({ ...options, shots: draft, generate: generator([]) })).status, 'passed');
  const unavailable = await reviewScript({ ...options, shots: draft, async generate() { throw new Error('offline'); } });
  assert.equal(unavailable.status, 'unavailable');
  assert.deepEqual(draft[0], shots[0]);
});

test('dialogue compression preserves the speaker, silent beats, and the booked seconds', async () => {
  const draft = structuredClone(shots);
  draft[1].dialogue = '外面又开始下雨了那我们是不是现在就该出发了';
  draft[1].speakerName = '指挥';
  const edit = { index: 2, evidence: '开始下雨', issue: '说不完', patch: { dialogue: '下雨了，现在走？' } };
  assert.equal((await reviewScript({ ...options, shots: draft, generate: generator([edit]) })).status, 'revised');
  assert.equal(draft[1].dialogue, edit.patch.dialogue);
  assert.equal(draft[1].speakerName, '指挥');
  assert.equal(draft[1].durationSec, 3);
  assert.deepEqual(draft[0], shots[0]);
});

test('director receives full-source focus without overriding the user and review survives saving and compiling', async t => {
  const { AdaptService } = await import('../server/remake/adapt.ts');
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const providers = { listModels: async () => [options.selectedModel] } as unknown as ProviderService;
  const remake = { capabilities: async () => ({}) } as unknown as RemakeService;
  let reviews = 0;
  let reviewedPrompt = '';
  const service = new AdaptService(store, providers, remake, {
    async generate() {
      return { modelUsed: 'writer', data: { characters: options.characters, scenes: options.scenes, shots,
        beats: [{ summary: options.logline, keyLine: '预备。' }] } };
    },
    async review(messages) {
      reviews++;
      reviewedPrompt = String(messages[1].content);
      return generator([repair])();
    },
  });
  const { analysis } = await service.analyzeReference({ storyText: '音乐会开场，弦乐手等指挥的起拍。' });
  const customDirection = '改写为无声的对视。';
  analysis.evidence = {
    version: 3, ranges: [{ startSec: 0, endSec: 245 }], adaptationFocus: '从初次彩排选材',
    sourceDurationSec: 245, frameCount: 60, captionCount: 0, audioSent: false, reviewCount: 0,
  };
  await writeFile(path.join(root, '.adaptations', analysis.id, 'analysis.json'), JSON.stringify(analysis));
  const draft = await service.draftScript({ analysisId: analysis.id, shotCount: 'auto', customDirection,
    useCustomOnly: true, videoModel: options.selectedModel!.id });
  assert.equal(reviews, 1);
  assert.match(reviewedPrompt, /从初次彩排选材/);
  assert.match(reviewedPrompt, /改写为无声的对视/);
  assert.match(reviewedPrompt, /预备。/);
  assert.equal(draft.initialReview, 'revised');
  assert.equal(draft.shots[0].visualPrompt, repair.patch.visualPrompt);
  assert.equal(draft.shots.length, 2);
  const workflow = await service.buildWorkflow({ analysisId: analysis.id, draft });
  assert.ok(workflow.shots[1].motionPrompt.includes(cut.nextFrame));
  assert.equal(reviews, 1);
});

test('only a conflict grounded in both the proposed title and an original shot can change the title', async () => {
  const adaptedTitle = '弦乐手拒绝举弓';
  const correction = {
    claim: '拒绝举弓', index: 1, evidence: 'She lifts the bow.',
    issue: '片名称拒绝，第一镜明确举弓。', replacement: '弦乐手举弓待发',
  };
  const run = (titleCorrection: unknown, title?: string, userPrompt = options.userPrompt) =>
    reviewScript({ ...options, adaptedTitle: title, userPrompt, shots: structuredClone(shots),
      async generate() { return { modelUsed: 'reviewer', data: { edits: [], titleCorrection } }; } });
  const result = await run(correction, adaptedTitle);
  assert.equal(result.status, 'revised');
  assert.equal(result.adaptedTitle, correction.replacement);
  assert.equal((await run(correction)).status, 'invalid');
  assert.equal((await run(correction, adaptedTitle, JSON.stringify({ customDirection: '定名《' + adaptedTitle + '》' }))).status, 'invalid');
  for (const change of [
    { claim: '陌生人' }, { evidence: '候场' }, { evidence: 'fabricated evidence' }, { index: 2 },
    { replacement: adaptedTitle }, { replacement: '' }, { issue: '' },
  ]) assert.equal((await run({ ...correction, ...change }, adaptedTitle)).status, 'invalid');
  const good = await reviewScript({ ...options, adaptedTitle: '聚光灯亮起之前', shots, generate: generator([]) });
  assert.deepEqual(good, { status: 'passed' });
});

test('an ignored or unresolved dialogue overrun cannot be reported as passed', async () => {
  const draft = structuredClone(shots);
  draft[1].dialogue = '我想你一定会同意我们再完整演奏一遍的吧';
  const original = structuredClone(draft);
  let prompt = '';
  const result = await reviewScript({ ...options, shots: draft, async generate(messages) {
    prompt = String(messages[1].content);
    return generator([])();
  } });
  assert.match(prompt, /"overrunShots":\[2\]/);
  assert.equal(result.status, 'invalid');
  const edit = { index: 2, evidence: '一定会同意', issue: '台词超时', patch: { dialogue: draft[1].dialogue } };
  assert.equal((await reviewScript({ ...options, shots: draft, generate: generator([edit]) })).status, 'invalid');
  assert.deepEqual(draft, original);
});
