import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_EPISODE_SEC } from '../shared/adapt-timing.ts';
import { sceneWritingDirection } from '../server/remake/scene-writing.ts';
import { parseScenes, scenePrompt } from '../server/remake/scene-plan.ts';
import { reviewScript } from '../server/remake/script-review.ts';
import { dialogueText } from '../shared/scene-dialogue.ts';

test('scene guidance uses the supplied shooting limit independently of full episode duration', () => {
  for (const n of [8, 15, 30, 90]) {
    const prompt = sceneWritingDirection(n);
    assert.ok(prompt.includes('每段最多 ' + Math.min(n, MAX_EPISODE_SEC) + ' 秒'));
    assert.ok(prompt.includes('全片合计不超过 ' + MAX_EPISODE_SEC + ' 秒'));
  }
  for (const invalid of [NaN, Infinity, 0, -1]) {
    assert.doesNotMatch(sceneWritingDirection(invalid), /NaN|Infinity|每段最多/);
  }
});

test('a generation segment can cover a complete performance, multiple voices and motivated camera changes', () => {
  const instruction = sceneWritingDirection(15);
  for (const phrase of ['一场完整的戏', '多句对白', '说话人', '内心独白', '切换机位', '保留关键选择和收束']) {
    assert.ok(instruction.includes(phrase), phrase);
  }
  assert.doesNotMatch(instruction, /JSON|speakerName|每镜只有一个|逐拍生成|固定镜数/);
});

const cast = ['陶工', '学徒'].map((name, i) => ({
  name, id: 'c' + i, role: name, description: '赶在关窑前完成这件作品', visualPrompt: '深色围裙', voiceStyle: '自然',
}));
const scenes = ['窑前', '作坊'].map((name, i) => ({ name, id: 's' + i, description: '夜里', visualPrompt: '一扇小窗' }));
const first = {
  takeId: 'a', title: '递碗', sceneId: 's0', characterIds: ['c0'], durationSec: 5,
  camera: '侧面近景', visualPrompt: '陶工右手端碗', motionPrompt: '陶工将碗递向画外。',
  lines: [{ speakerName: '陶工', startSec: 1, endSec: 2, text: '拿好。' }],
};
const reverse = {
  ...first, handoff: 'reverse', title: '接碗', characterIds: ['c1'], camera: '反打学徒',
  visualPrompt: '学徒双手抬起', motionPrompt: '学徒接稳，低头看碗。',
  lines: [{ speakerName: '学徒', startSec: 1, endSec: 2, text: '还烫呢。' }],
};
const plan = { adaptedTitle: '交接', logline: '陶工把碗交给学徒。', characters: cast, scenes };
const read = (shots: unknown[], times = [5, 10, 15]) => parseScenes({ ...plan, shots }, times);

test('explicit take groups decide whether to share a render, separately from camera continuity', () => {
  const prompt = scenePrompt([5, 10, 15], '16:9');
  for (const term of ['takeId', 'handoff', 'continue', 'reverse', 'reset']) assert.ok(prompt.includes(term));
  const merged = read([first, reverse], [10]).value!.shots;
  assert.equal(merged.length, 1);
  assert.equal(merged[0].handoff, 'reset');
  assert.deepEqual(merged[0].characterIds, ['c0', 'c1']);
  assert.equal(merged[0].lines[1].startSec, 6);
  assert.match(merged[0].motionPrompt, /换机位.*学徒/);
  const split = read([first, { ...first, takeId: 'b', handoff: 'continue' },
    { ...reverse, takeId: 'c' }]).value!.shots;
  assert.deepEqual(split.map(t => [t.handoff, t.durationSec]), [['reset', 5], ['continue', 5], ['reverse', 5]]);
  // Intermediate durations need not be offered by the model.
  assert.equal(read([first, reverse, reverse], [15]).value!.shots[0].durationSec, 15);
  assert.match(read([first, reverse], [5]).error!, /重新分组/);
});

test('time jumps, independent openings and location changes split a group and reset the start state', () => {
  for (const change of [{ timeJump: true }, { sceneId: 's1' }, { handoff: 'reset' }]) {
    const result = read([first, { ...first, handoff: 'continue', ...change }]).value!.shots;
    assert.deepEqual(result.map(t => t.handoff), ['reset', 'reset']);
  }
  const unnumbered = { ...first, takeId: undefined };
  assert.equal(read([unnumbered, { ...unnumbered, handoff: 'continue' }]).value!.shots.length, 2);
  assert.equal(read([first, { ...first, handoff: 'wrong' }]).value, undefined);
});

const turns = [
  { speakerName: '陶工', startSec: 0, endSec: 1.8, text: '我刚出窑的时候试过了。' },
  { speakerName: '学徒', startSec: 2, endSec: 4, text: '现在还是不能直接拿啊。' },
];
const timed = { ...first, index: 1, durationSec: 4, lines: turns, dialogue: dialogueText(turns), characterIds: ['c0', 'c1'] };
const review = {
  ...plan, models: ['test'], shots: [timed],
  userPrompt: JSON.stringify({ referenceAnalysis: { beats: [
    { index: 1, summary: '交出物品', camera: '原片机位' }, { index: 2, summary: '接收者反应', keyLine: '太烫' },
  ] } }),
};

test('one director review uses actual dialogue windows, covers both ends of the story and omits duplicate lines', async () => {
  assert.ok(read([timed], [4]).value);
  let calls = 0;
  const result = await reviewScript({ ...review, async generate(messages, _, limit) {
    calls++;
    assert.equal(limit, 8192);
    const prompt = String(messages[1].content);
    assert.ok(prompt.includes('交出物品') && prompt.includes('太烫') && !prompt.includes('原片机位'));
    assert.equal(prompt.split(turns[0].text).length, 2);
    assert.match(prompt, /"overrunShots":\[\]/);
    assert.doesNotMatch(prompt, /"speechSec"/);
    return { modelUsed: 'test', data: { edits: [], titleCorrection: null } };
  } });
  assert.equal(calls, 1);
  assert.deepEqual(result, { status: 'passed' });
  const draft = structuredClone(review);
  const edit = { index: 1, evidence: '陶工', issue: '缺少回应', patch: { motionPrompt: '陶工递出碗，学徒收手。' } };
  const run = (patch: unknown) => reviewScript({ ...draft, generate: async () => ({
    modelUsed: 'test', data: { edits: [{ ...edit, patch }] },
  }) });
  assert.equal((await run({ dialogue: '改掉全部对白' })).status, 'invalid');
  assert.equal((await run(edit.patch)).status, 'revised');
  assert.deepEqual(draft.shots[0].lines, turns);
  assert.equal(draft.shots[0].dialogue, dialogueText(turns));
  assert.equal(draft.shots[0].motionPrompt, edit.patch.motionPrompt);
});

test('director failures keep only their bounded reason and leave the screenplay unchanged', async () => {
  for (const [message, reason] of [
    ['模型输出未完成，请重试。', 'truncated'], ['The operation timed out', 'timeout'],
    ['AI returned malformed JSON.', 'malformed'], ['provider rejected request', 'provider'],
  ]) {
    const draft = structuredClone(review);
    const result = await reviewScript({ ...draft, generate: async () => {
      throw Object.assign(new Error('private text — ' + message), { code: 'ADAPT_LLM_FAILED' });
    } });
    assert.deepEqual(result, { status: 'unavailable', reason });
    assert.deepEqual(draft, review);
  }
});

test('a multi-shot timed script leaves room for full edits in one review', async () => {
  let calls = 0;
  const result = await reviewScript({
    ...review, shots: [1, 2, 3, 4].map(index => ({ ...timed, index })),
    async generate(_, __, limit) {
      calls++;
      assert.equal(limit, 16384);
      return { modelUsed: 'test', data: { edits: [] } };
    },
  });
  assert.equal(result.status, 'passed');
  assert.equal(calls, 1);
});
