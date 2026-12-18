import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { computeUsageAnalytics } from '../server/projects/analytics.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { speechVoiceLabel } from '../shared/speech-voices.ts';
import type { ModelDescriptor } from '../shared/types.ts';
import {
  aggregateUsageModels,
  buildUsageModelLookup,
  formatFriendlyModelName,
  formatModelCategoryHint,
} from '../web/src/utils/usageModelDisplay.ts';

test('usage analytics records dominant node modality per model without changing byModel shape', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-usage-mod-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Modality test' });

  await store.addNode(project.id, canvas.id, {
    type: 'video',
    data: {
      model: 'my-opaque-model-v9',
      takeHistory: [
        { id: 't1', createdAt: '2026-01-01T00:00:00.000Z', modelId: 'my-opaque-model-v9', costUsd: 0.12, prompt: '' },
      ],
    },
  });
  await store.addNode(project.id, canvas.id, {
    type: 'image',
    data: {
      model: 'opendesign:nano-banana-3',
      takeHistory: [
        { id: 't2', createdAt: '2026-01-01T00:00:01.000Z', modelId: 'opendesign:nano-banana-3', costUsd: 0.02, prompt: '' },
      ],
    },
  });
  await store.addNode(project.id, canvas.id, {
    type: 'video',
    data: {
      model: '__proto__',
      takeHistory: [
        { id: 't3', createdAt: '2026-01-01T00:00:02.000Z', modelId: '__proto__', costUsd: 0.01, prompt: '' },
      ],
    },
  });

  const summary = await computeUsageAnalytics(store);
  assert.equal(summary.byModelModality?.['my-opaque-model-v9'], 'video');
  assert.equal(summary.byModelModality?.['opendesign:nano-banana-3'], 'image');
  assert.equal(Object.hasOwn(summary.byModelModality ?? {}, '__proto__'), true);
  assert.equal(summary.byModelModality?.['__proto__'], 'video');
  assert.deepEqual(summary.byModel, [
    { modelId: 'my-opaque-model-v9', costUsd: 0.12, count: 1 },
    { modelId: 'opendesign:nano-banana-3', costUsd: 0.02, count: 1 },
    { modelId: '__proto__', costUsd: 0.01, count: 1 },
  ]);
});

test('usage model display strips provider prefixes, classifies modern multimodal models accurately, and merges duplicates', () => {
  const runtimeModels: ModelDescriptor[] = [
    {
      id: 'opendesign:doubao-seedance-2-5-260628',
      name: 'Seedance 2.5',
      displayName: 'Seedance 2.5',
      providerId: 'opendesign-account',
      providerKind: 'opendesign-account',
      modality: 'video',
      categories: ['VIDEO'],
      description: '',
      costTier: 'standard',
    },
    {
      id: 'opendesign:nano-banana-3',
      name: 'Nano Banana 3',
      displayName: 'Nano Banana 3',
      providerId: 'opendesign-account',
      providerKind: 'opendesign-account',
      modality: 'image',
      categories: ['IMAGE'],
      description: '',
      costTier: 'standard',
    },
    {
      id: 'opendesign:deepseek-v4.1-flash',
      name: 'deepseek-v4.1-flash',
      displayName: 'deepseek-v4.1-flash',
      providerId: 'opendesign-account',
      providerKind: 'opendesign-account',
      modality: 'text',
      categories: ['LLM'],
      description: '',
      costTier: 'standard',
    },
    {
      id: 'opendesign:happywan',
      name: 'happywan',
      displayName: 'happywan',
      providerId: 'opendesign-account',
      providerKind: 'opendesign-account',
      modality: 'video',
      categories: ['VIDEO'],
      description: '',
      costTier: 'standard',
    },
  ];
  const lookup = buildUsageModelLookup(runtimeModels);

  assert.equal(formatFriendlyModelName('opendesign:nano-banana-3', lookup, true), 'Nano Banana 3');
  assert.equal(formatFriendlyModelName('opendesign:deepseek-v4.1-flash', lookup, true), 'DeepSeek V4.1 Flash');
  assert.equal(formatFriendlyModelName('opendesign:happywan', lookup, true), 'HappyWan');
  assert.equal(formatFriendlyModelName('imagen-4/text-to-image', lookup, true), 'Imagen 4');
  assert.equal(formatFriendlyModelName('opendesign:elevenlabs-v3', lookup, true), 'ElevenLabs V3');
  assert.equal(formatFriendlyModelName('custom', lookup, true), '自定义模型');

  assert.equal(formatModelCategoryHint('Seedance 2.5', true, lookup), '图生视频');
  assert.equal(formatModelCategoryHint('opendesign:doubao-seedance-2-5-260628', true, lookup), '图生视频');
  assert.equal(formatModelCategoryHint('opendesign:nano-banana-3', true, lookup), '文生图');
  assert.equal(formatModelCategoryHint('imagen-4/text-to-image', true, lookup), '文生图');
  assert.equal(formatModelCategoryHint('GPT Image 2.5 Flare', true, lookup), '文生图');
  assert.equal(formatModelCategoryHint('Magi 2', true, lookup), '图生视频');
  assert.equal(formatModelCategoryHint('opendesign:happywan', true, lookup), '图生视频');
  assert.equal(formatModelCategoryHint('opendesign:elevenlabs-v3', true, lookup), '音频与配音');
  assert.equal(formatModelCategoryHint('opendesign:elevenlabs-sound-v3', true, lookup), '音效生成');
  assert.equal(formatModelCategoryHint('opendesign:elevenlabs-music-v2', true, lookup), '音乐生成');
  assert.equal(formatModelCategoryHint('opendesign:byteplus-tts-2', true, lookup), '语音配音');
  // `audio` must not trigger the `udio` music matcher.
  assert.equal(formatModelCategoryHint('alibaba/qwen-audio-3.1-tts-flash/text-to-speech', true, lookup), '语音配音');
  // Ground-truth modality from backend overrides heuristic for opaque model IDs.
  assert.equal(formatModelCategoryHint('my-opaque-model-v9', true, lookup, 'video'), '视频生成');
  assert.equal(formatModelCategoryHint('my-opaque-model-v9', false, lookup, 'image'), 'Image');

  const curatedOnlyLookup = buildUsageModelLookup([]);
  const happywanRows = aggregateUsageModels(
    [
      { modelId: 'happywan', costUsd: 0.2, count: 1 },
      { modelId: 'opendesign:happywan', costUsd: 0.1, count: 1 },
      { modelId: 'alibaba/happywan/image-to-video', costUsd: 0.3, count: 2 },
      { modelId: 'happywan-extend', costUsd: 0.4, count: 1 },
      { modelId: 'alibaba/happywan/video-extend', costUsd: 0.5, count: 1 },
    ],
    undefined,
    curatedOnlyLookup,
    true,
  );
  assert.equal(happywanRows.length, 2);
  assert.deepEqual(
    happywanRows.map((r) => [r.friendlyName, r.categoryHint, r.count, r.costUsd]),
    [
      ['HappyWan', '视频续写', 2, 0.9],
      ['HappyWan', '图生视频', 4, 0.6],
    ],
  );

  // Runtime colon-prefixed IDs must merge with equivalent curated endpoints (same canonical task)
  // while keeping distinct task endpoints separate.
  const mixedRuntimeRows = aggregateUsageModels(
    [
      { modelId: 'opendesign:happywan', costUsd: 0.25, count: 2 },
      { modelId: 'alibaba/happywan/image-to-video', costUsd: 0.35, count: 3 },
      { modelId: 'alibaba/happywan/video-extend', costUsd: 0.4, count: 1 },
      { modelId: 'opendesign:doubao-seedance-2-5-260628', costUsd: 1.5, count: 4 },
      { modelId: 'bytedance/seedance-2.5/image-to-video', costUsd: 2.5, count: 6 },
    ],
    {
      'opendesign:happywan': 'video',
      'alibaba/happywan/image-to-video': 'video',
      'alibaba/happywan/video-extend': 'video',
      'opendesign:doubao-seedance-2-5-260628': 'video',
      'bytedance/seedance-2.5/image-to-video': 'video',
    },
    lookup,
    true,
  );
  assert.deepEqual(
    mixedRuntimeRows.map((r) => [r.friendlyName, r.categoryHint, r.count, r.costUsd]),
    [
      ['Seedance 2.5', '图生视频', 10, 4],
      ['HappyWan', '图生视频', 5, 0.6],
      ['HappyWan', '视频续写', 1, 0.4],
    ],
  );

  const aggregated = aggregateUsageModels(
    [
      { modelId: 'deepseek-v4.1-flash', costUsd: 0.0004, count: 2, settledCostUsd: 0.0004 },
      { modelId: 'DeepSeek V4.1 Flash', costUsd: 0.0006, count: 3, unknownCostCount: 1 },
      { modelId: 'opendesign:doubao-seedance-2-5-260628', costUsd: 1.5, count: 4 },
      { modelId: 'Seedance 2.5', costUsd: 2.5, count: 6 },
      { modelId: 'alibaba/happywan/image-to-video', costUsd: 0.5, count: 2 },
      { modelId: 'alibaba/happywan/video-extend', costUsd: 0.4, count: 1 },
      { modelId: 'vendor/family/fast', costUsd: 0.2, count: 1 },
      { modelId: 'vendor/family/pro', costUsd: 0.3, count: 1 },
      { modelId: 'qwen3:latest', costUsd: 0.05, count: 2 },
      { modelId: 'llama3:latest', costUsd: 0.04, count: 1 },
    ],
    {
      'deepseek-v4.1-flash': 'text',
      'DeepSeek V4.1 Flash': 'text',
      'opendesign:doubao-seedance-2-5-260628': 'video',
      'Seedance 2.5': 'video',
      'alibaba/happywan/image-to-video': 'video',
      'alibaba/happywan/video-extend': 'video',
      'vendor/family/fast': 'text',
      'vendor/family/pro': 'text',
      'qwen3:latest': 'text',
      'llama3:latest': 'text',
    },
    lookup,
    true,
  );

  assert.equal(aggregated.length, 8);
  assert.equal(aggregated[0].friendlyName, 'Seedance 2.5');
  assert.equal(aggregated[0].categoryHint, '图生视频');
  assert.equal(aggregated[0].count, 10);
  assert.equal(aggregated[0].costUsd, 4);

  const byNameAndHint = new Map(aggregated.map((row) => [`${row.friendlyName}::${row.categoryHint}`, row]));
  assert.equal(byNameAndHint.get('HappyWan::图生视频')?.costUsd, 0.5);
  assert.equal(byNameAndHint.get('HappyWan::视频续写')?.costUsd, 0.4);
  assert.equal(byNameAndHint.get('Family Fast::文本与编排')?.costUsd, 0.2);
  assert.equal(byNameAndHint.get('Family Pro::文本与编排')?.costUsd, 0.3);
  assert.equal(byNameAndHint.get('qwen3:latest::文本与编排')?.costUsd, 0.05);
  assert.equal(byNameAndHint.get('llama3:latest::文本与编排')?.costUsd, 0.04);

  const deepseekRow = byNameAndHint.get('DeepSeek V4.1 Flash::文本与编排');
  assert.ok(deepseekRow);
  assert.equal(deepseekRow.count, 5);
  assert.equal(deepseekRow.costUsd, 0.001);
  assert.equal(deepseekRow.settledCostUsd, 0.0004);
  assert.equal(deepseekRow.unknownCostCount, 1);
});

test('speechVoiceLabel maps known ElevenLabs preset voice IDs to readable names and ignores prototype keys', () => {
  assert.equal(speechVoiceLabel('21m00Tcm4TlvDq8ikWAM', true), 'Rachel (女声)');
  assert.equal(speechVoiceLabel('21m00Tcm4TlvDq8ikWAM', false), 'Rachel');
  assert.equal(speechVoiceLabel('pFZP5JQG7iQjIQuC4Bku', true), 'Lily (女声)');
  assert.equal(speechVoiceLabel('zh_female_shuangkuaisisi_uranus_bigtts', true), '中文女声 · shuangkuaisisi');
  assert.equal(speechVoiceLabel('customVeryLongUnknownVoiceId1234', true), 'custom…1234');
  assert.equal(speechVoiceLabel('constructor', false), 'constructor');
  assert.equal(speechVoiceLabel('__proto__', false), '__proto__');
});
