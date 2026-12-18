import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentMessage } from '../shared/types.ts';
import { AgentSettingsConflict, resolveTurnDecisions } from '../server/agents/turn-decisions.ts';

function user(content: string, id = 'current', provider?: string): AgentMessage {
  return {
    id, role: 'user', content, createdAt: '2026-01-01',
    explicitSettings: provider ? { requiredProviderId: provider } : undefined,
  };
}

const first = user('这部片的图片和视频只用我的 AtlasCloud Key。第一镜和整条旁白都定了，保留原片。', 'first');
function turn(text: string, history: AgentMessage[] = [first], provider?: string) {
  return resolveTurnDecisions(history, user(text, 'current', provider), { agentId: 'codex', modelId: 'default', mode: 'auto' }, []);
}

test('the selected-shot request keeps the image and video source and three confirmed objects', () => {
  const result = turn('把这个镜头改成从第一帧就下雨，视频用 @HappyWan，其他不变。重新合成一版 MP4。');
  assert.deepEqual(result.requiredProviderIds, { image: 'atlascloud', video: 'atlascloud' });
  assert.deepEqual(result.decisions.map(d => d.key), [
    'imageProvider', 'videoProvider', 'preserve:第一镜', 'preserve:旁白', 'preserve:原片',
  ]);
  assert.ok(result.decisions.every(d => d.messageId === 'first'));
  assert.deepEqual(result.prior, []);
});

test('prior keeps commentary and final answers even after a decision-only prompt', () => {
  const question = user('先做两个版本', 'question');
  const commentary: AgentMessage = { ...user('正在检查素材', 'working'), role: 'assistant', phase: 'commentary' };
  const final: AgentMessage = { ...user('两版已保存，建议改用 OpenDesign。', 'final'), role: 'assistant', phase: 'final_answer' };
  const confirmation: AgentMessage = { ...final, id: 'confirmation', content: '视频改用 OpenDesign。' };
  const result = turn('继续第二版', [
    question, commentary,
    { ...user('hidden', 'reason'), role: 'reasoning' },
    { ...user('result', 'tool'), role: 'tool' },
    { ...user('  ', 'empty'), role: 'assistant' },
    final, first, confirmation,
  ]);
  assert.deepEqual(result.prior, [question, commentary, final, confirmation]);
  assert.deepEqual(result.requiredProviderIds, { image: 'atlascloud', video: 'atlascloud' });
  assert.ok(result.decisions.every(d => d.messageId === first.id));
});

test('a negated billing source cannot silently survive, or apply a correction to unrelated media', () => {
  assert.throws(() => turn('这次视频不用 AtlasCloud。'), AgentSettingsConflict);
  assert.throws(() => turn('视频不要用 AtlasCloud。', []), AgentSettingsConflict);
  assert.deepEqual(turn('视频不要用 AtlasCloud，改用 fal。', []).requiredProviderIds, { video: 'fal' });
  assert.throws(() => turn('视频别用 AtlasCloud。', [], 'atlascloud'), AgentSettingsConflict);
  const correction = user('图片不用 AtlasCloud，改用 OpenDesign。', 'change');
  const expected = { image: 'opendesign-account', video: 'atlascloud' };
  assert.deepEqual(turn(correction.content).requiredProviderIds, expected);
  const next = turn('继续', [first, correction]);
  assert.deepEqual(next.requiredProviderIds, expected);
  assert.equal(next.decisions.find(d => d.key === 'imageProvider')?.messageId, correction.id);
  assert.equal(next.decisions.find(d => d.key === 'videoProvider')?.messageId, first.id);
});

test('temporary corrections and GUI selections mask only this turn; incompatible current choices stop', () => {
  const once = user('本轮视频不要用 AtlasCloud，换成 fal.ai。', 'override');
  assert.deepEqual(turn(once.content).requiredProviderIds, { image: 'atlascloud', video: 'fal' });
  assert.deepEqual(turn('继续', [first, once, user('视频改动', 'gui', 'wavespeed')]).requiredProviderIds,
    { image: 'atlascloud', video: 'atlascloud' });
  const chosen = turn('本轮视频不用 AtlasCloud。', [first], 'wavespeed');
  assert.deepEqual(chosen.requiredProviderIds, { image: 'wavespeed', video: 'wavespeed', audio: 'wavespeed' });
  assert.ok(chosen.decisions.every(d => !d.key.endsWith('Provider')));
  assert.throws(() => turn('视频只用 OpenDesign。', [first], 'atlascloud'), AgentSettingsConflict);
  assert.throws(() => turn('视频只用 OpenDesign。视频只用 fal。'), AgentSettingsConflict);
  assert.deepEqual(turn('图片只用未知平台。', [], 'my-provider').requiredProviderIds,
    { image: 'my-provider', video: 'my-provider', audio: 'my-provider' });
});

test('historical corrections, partial cancellations and user confirmations replace only matching facts', () => {
  const old = user('确认 服装：红色大衣。确认 发型：短发。视频只用 fal。视频只用 WaveSpeedAI。', 'old');
  const update = user('确认 服装：蓝色大衣。取消确认 发型。取消图片来源限制。重做第一镜。', 'update');
  const result = turn('继续', [first, old, update]);
  assert.deepEqual(result.requiredProviderIds, { video: 'wavespeed' });
  assert.deepEqual(result.decisions.map(d => d.key).sort(), ['preserve:原片', 'preserve:旁白', 'user:服装', 'videoProvider']);
  assert.deepEqual(result.decisions.find(d => d.key === 'user:服装'), { key: 'user:服装', value: '蓝色大衣', messageId: 'update' });
});

test('questions, conditions, quoted and fenced examples, prose and assistant output never become confirmed decisions', () => {
  const messages = [
    '如果有额度，视频改用 OpenDesign。', '图片改用 OpenDesign，可以吗？', '“视频改用 OpenDesign。保留旁白。”',
    '> 视频改用 OpenDesign。', '```xml\n视频改用 OpenDesign。\n保留旁白。\n```', '`视频改用 OpenDesign`',
    '保留那些你认为最能表达情感的细节再尝试一版。', '如果旁白不变，保留第一镜。', 'If the price drops, switch to fal.',
  ];
  const assistant: AgentMessage = { ...user('视频改用 OpenDesign。保留原片。'), role: 'assistant' };
  const result = turn('继续', [...messages.map((text, i) => user(text, String(i))), assistant]);
  assert.deepEqual(result.decisions, []);
  assert.deepEqual(result.requiredProviderIds, {});
});

test('a one-turn exception does not overwrite a permanent choice made in the same request', () => {
  const message = user('图片和视频只用 AtlasCloud。这次视频只用 OpenDesign。');
  assert.deepEqual(turn(message.content, []).requiredProviderIds, { image: 'atlascloud', video: 'opendesign-account' });
  assert.deepEqual(turn('下一幕', [message]).requiredProviderIds, { image: 'atlascloud', video: 'atlascloud' });
  assert.throws(() => turn('本轮视频只用 OpenDesign。这次视频只用 fal.ai。'), AgentSettingsConflict);
  assert.deepEqual(turn('继续', [first, user('视频不再使用 AtlasCloud。')]).requiredProviderIds, { image: 'atlascloud' });
});
