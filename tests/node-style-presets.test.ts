import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { OFFICIAL_MATERIAL_PRESETS } from '../shared/material-presets.ts';
import {
  addNodeStylePreset,
  appendPresetPromptSnippet,
  clearNodeStylePresets,
  countSelectedPresets,
  getAllSelectedPresetIds,
  getCategoryPresetCounts,
  getCategoryPresetIds,
  hasAnySelectedPreset,
  hasDelimitedPresetSnippet,
  isPresetSelectedInNode,
  normalizeNodeStylePresets,
  removePresetPromptSnippet,
  supportsVisualPresets,
  toggleNodeStylePreset,
} from '../shared/node-presets.ts';
import { validateCanvasNodeInputs } from '../shared/node-validation.ts';
import type { CanvasDocument, CanvasNode, NodeStylePresets } from '../shared/types.ts';

function makeMockProviders(overrides: Partial<ProviderGatewayLike> = {}): ProviderGatewayLike {
  return {
    generateText: async ({ prompt }) => ({ text: prompt, model: 'mock/text', costUsd: 0.001 }),
    generateImage: async () => ({
      outputs: [{ buffer: Buffer.from('png'), mimeType: 'image/png', filename: 'out.png' }],
      model: 'mock/image',
      costUsd: 0.01,
    }),
    generateVideo: async () => ({
      outputs: [{ buffer: Buffer.from('mp4'), mimeType: 'video/mp4', filename: 'out.mp4' }],
      model: 'mock/video',
      costUsd: 0.02,
    }),
    generateAudio: async () => ({
      outputs: [{ buffer: Buffer.from('mp3'), mimeType: 'audio/mpeg', filename: 'out.mp3' }],
      model: 'mock/audio',
      costUsd: 0.001,
    }),
    ...overrides,
  };
}

describe('Node style presets multi-select, counting, and prompt sync (OPEND-7292)', () => {
  it('supports multi-select and toggle/deselect in every category while keeping total and per-tab counts synced', () => {
    let presets: NodeStylePresets | undefined;

    // Select 2 styles in the same category
    const r1 = toggleNodeStylePreset(presets, 'style', 'style-cinematic-neon');
    assert.equal(r1.selected, true);
    presets = r1.presets;
    assert.equal(countSelectedPresets(presets), 1);
    assert.deepEqual(getCategoryPresetIds(presets, 'style'), ['style-cinematic-neon']);
    assert.equal(presets?.styleId, 'style-cinematic-neon');

    const r2 = toggleNodeStylePreset(presets, 'style', 'style-urban-glossy');
    assert.equal(r2.selected, true);
    presets = r2.presets;
    assert.equal(countSelectedPresets(presets), 2);
    assert.deepEqual(getCategoryPresetIds(presets, 'style'), [
      'style-cinematic-neon',
      'style-urban-glossy',
    ]);
    assert.equal(presets?.styleId, 'style-urban-glossy');
    assert.equal(isPresetSelectedInNode(presets, 'style', 'style-cinematic-neon'), true);
    assert.equal(isPresetSelectedInNode(presets, 'style', 'style-urban-glossy'), true);

    // Cross-category selections: 2 palettes + 1 character + 1 rhythm
    presets = toggleNodeStylePreset(presets, 'palette', 'palette-teal-amber').presets;
    presets = toggleNodeStylePreset(presets, 'palette', 'palette-ink-crimson-gold').presets;
    presets = toggleNodeStylePreset(presets, 'character', 'char-linye-detective').presets;
    presets = toggleNodeStylePreset(presets, 'rhythm', 'rhythm-hook-3s').presets;

    const counts = getCategoryPresetCounts(presets);
    assert.deepEqual(counts, {
      character: 1,
      style: 2,
      palette: 2,
      composition: 0,
      rhythm: 1,
      camera: 0,
    });
    assert.equal(
      countSelectedPresets(presets),
      Object.values(counts).reduce((sum, n) => sum + n, 0),
    );
    assert.equal(countSelectedPresets(presets), 6);

    // Toggle off one style preset -> remaining style becomes legacy singular styleId too
    const r3 = toggleNodeStylePreset(presets, 'style', 'style-urban-glossy');
    assert.equal(r3.selected, false);
    presets = r3.presets;
    assert.equal(countSelectedPresets(presets), 5);
    assert.deepEqual(getCategoryPresetIds(presets, 'style'), ['style-cinematic-neon']);
    assert.equal(presets?.styleId, 'style-cinematic-neon');

    // Toggle off last style preset -> both styleId and styleIds cleared
    const r4 = toggleNodeStylePreset(presets, 'style', 'style-cinematic-neon');
    assert.equal(r4.selected, false);
    presets = r4.presets;
    assert.equal(presets?.styleId, undefined);
    assert.equal(presets?.styleIds, undefined);
    assert.equal(countSelectedPresets(presets), 4);

    // Clear a single category ("palette") and then clear all
    presets = clearNodeStylePresets(presets, 'palette');
    assert.equal(countSelectedPresets(presets), 2);
    assert.equal(getCategoryPresetIds(presets, 'palette').length, 0);
    assert.equal(presets?.paletteId, undefined);

    presets = clearNodeStylePresets(presets);
    assert.equal(presets, undefined);
    assert.equal(countSelectedPresets(presets), 0);
    assert.equal(hasAnySelectedPreset(presets), false);
  });

  it('remains backward-compatible with legacy singular preset fields and deduplicates mixed shapes', () => {
    const legacy: NodeStylePresets = {
      styleId: 'style-cinematic-neon',
      paletteId: 'palette-teal-amber',
      characterIds: ['char-linye-detective', 'char-linye-detective', ''],
    };
    assert.equal(countSelectedPresets(legacy), 3);
    assert.equal(isPresetSelectedInNode(legacy, 'style', 'style-cinematic-neon'), true);

    // Adding a second style to legacy presets preserves the legacy style and upgrades cleanly
    const added = addNodeStylePreset(legacy, 'style', 'style-urban-glossy');
    assert.equal(added.added, true);
    assert.deepEqual(getCategoryPresetIds(added.presets, 'style'), [
      'style-cinematic-neon',
      'style-urban-glossy',
    ]);
    assert.equal(countSelectedPresets(added.presets), 4);

    // Adding an already-selected style is idempotent
    const duplicate = addNodeStylePreset(added.presets, 'style', 'style-cinematic-neon');
    assert.equal(duplicate.added, false);
    assert.equal(countSelectedPresets(duplicate.presets), 4);

    // Plural array is authoritative when present so read-modify-write updates to *Ids never resurrect stale *Id
    const staleRemoved: NodeStylePresets = {
      styleId: 'style-urban-glossy',
      styleIds: ['style-cinematic-neon'],
    };
    assert.deepEqual(getCategoryPresetIds(staleRemoved, 'style'), ['style-cinematic-neon']);
    assert.deepEqual(normalizeNodeStylePresets(staleRemoved), {
      styleId: 'style-cinematic-neon',
      styleIds: ['style-cinematic-neon'],
    });
    assert.equal(
      normalizeNodeStylePresets({ styleId: 'style-urban-glossy', styleIds: [] }),
      undefined,
    );
    assert.equal(supportsVisualPresets('image'), true);
    assert.equal(supportsVisualPresets('script'), true);
    assert.equal(supportsVisualPresets('audio'), false);
    assert.equal(supportsVisualPresets('editor'), false);
    assert.equal(supportsVisualPresets('stage3d'), false);
  });

  it('appends and removes comma-containing preset prompt snippets without corrupting substrings, mentions, multiline text, or Chinese punctuation', () => {
    const styleA = OFFICIAL_MATERIAL_PRESETS.find((p) => p.id === 'style-cinematic-neon')!;
    const styleB = OFFICIAL_MATERIAL_PRESETS.find((p) => p.id === 'style-urban-glossy')!;
    const rhythmA = OFFICIAL_MATERIAL_PRESETS.find((p) => p.id === 'rhythm-hook-3s')!;

    let prompt = '雨夜天台对峙开场';
    prompt = appendPresetPromptSnippet(prompt, styleA.promptSnippet);
    prompt = appendPresetPromptSnippet(prompt, styleB.promptSnippet);
    prompt = appendPresetPromptSnippet(prompt, rhythmA.promptSnippet);
    // Re-appending is idempotent
    assert.equal(appendPresetPromptSnippet(prompt, styleA.promptSnippet), prompt);

    // Remove middle snippet (styleB)
    const withoutMiddle = removePresetPromptSnippet(prompt, styleB.promptSnippet);
    assert.equal(withoutMiddle, `雨夜天台对峙开场, ${styleA.promptSnippet}, ${rhythmA.promptSnippet}`);

    // Remove trailing snippet (rhythmA)
    const withoutEnd = removePresetPromptSnippet(withoutMiddle, rhythmA.promptSnippet);
    assert.equal(withoutEnd, `雨夜天台对峙开场, ${styleA.promptSnippet}`);

    // Remove last remaining snippet -> restores exact user prompt
    const restored = removePresetPromptSnippet(withoutEnd, styleA.promptSnippet);
    assert.equal(restored, '雨夜天台对峙开场');

    // Removing leading snippet when no base prompt existed
    const onlyTwo = `${styleA.promptSnippet}, ${styleB.promptSnippet}`;
    assert.equal(removePresetPromptSnippet(onlyTwo, styleA.promptSnippet), styleB.promptSnippet);
    assert.equal(removePresetPromptSnippet(styleB.promptSnippet, styleB.promptSnippet), '');

    // Short custom preset snippets never corrupt surrounding words, mentions, or longer presets
    const withShortWord = appendPresetPromptSnippet('a dark location', 'cat');
    assert.equal(withShortWord, 'a dark location, cat');
    assert.equal(removePresetPromptSnippet(withShortWord, 'cat'), 'a dark location');

    const withCnPrefix = appendPresetPromptSnippet('雨夜天台对峙开场', '雨夜');
    assert.equal(withCnPrefix, '雨夜天台对峙开场, 雨夜');
    assert.equal(removePresetPromptSnippet(withCnPrefix, '雨夜'), '雨夜天台对峙开场');

    assert.equal(
      removePresetPromptSnippet('@[Hero] standing in rain, Hero', 'Hero'),
      '@[Hero] standing in rain',
    );
    assert.equal(
      removePresetPromptSnippet('rain, atmospheric rain mist', 'rain'),
      'atmospheric rain mist',
    );

    // Handles trailing Chinese comma, Chinese comma delimiters, and multiline prompts cleanly
    assert.equal(
      appendPresetPromptSnippet('雨夜天台对峙开场，', styleA.promptSnippet),
      `雨夜天台对峙开场, ${styleA.promptSnippet}`,
    );
    assert.equal(
      removePresetPromptSnippet(`雨夜，${styleA.promptSnippet}，特写`, styleA.promptSnippet),
      '雨夜，特写',
    );
    assert.equal(
      removePresetPromptSnippet(`第一行, ${styleA.promptSnippet}\n第二行`, styleA.promptSnippet),
      '第一行\n第二行',
    );
  });

  it('protects longer overlapping comma-containing preset snippets when appending or removing shorter snippets', () => {
    const longSnippet = 'tall man, red coat';
    const shortSnippet = 'tall man';

    // Adding a shorter snippet must not be skipped just because it appears inside a longer selected snippet.
    assert.equal(
      appendPresetPromptSnippet(longSnippet, shortSnippet, [longSnippet]),
      'tall man, red coat, tall man',
    );
    assert.equal(
      appendPresetPromptSnippet(`${shortSnippet}, ${longSnippet}`, shortSnippet, [longSnippet]),
      'tall man, tall man, red coat',
    );

    // Removing the shorter snippet must never delete the matching prefix inside the longer snippet.
    assert.equal(
      removePresetPromptSnippet('tall man, red coat, tall man', shortSnippet, [longSnippet]),
      longSnippet,
    );
    assert.equal(
      removePresetPromptSnippet(`${shortSnippet}, ${longSnippet}`, shortSnippet, [longSnippet]),
      longSnippet,
    );
    assert.equal(removePresetPromptSnippet(longSnippet, shortSnippet, [longSnippet]), longSnippet);
    assert.equal(
      hasDelimitedPresetSnippet(longSnippet, shortSnippet, [longSnippet]),
      false,
      'Shorter snippet must not be considered present inside a protected longer snippet',
    );
  });

  it('deduplicates overlapping comma-containing user presets in WorkflowExecutor.composePrompt', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-preset-overlap-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const longPreset = await store.createUserMaterial({
      category: 'style',
      name: 'Tall Man Red Coat',
      nameEn: 'Tall Man Red Coat',
      description: 'Long overlapping snippet',
      promptSnippet: 'tall man, red coat',
      tags: ['Custom'],
    });
    const shortPreset = await store.createUserMaterial({
      category: 'style',
      name: 'Tall Man',
      nameEn: 'Tall Man',
      description: 'Short overlapping snippet',
      promptSnippet: 'tall man',
      tags: ['Custom'],
    });
    const { project, canvas } = await store.createProject({ name: 'Overlapping Preset Exec' });
    const makeNode = (id: string, prompt: string): CanvasNode => ({
      id,
      type: 'image',
      position: { x: 0, y: 0 },
      data: {
        label: id,
        nodeType: 'image',
        status: 'idle',
        mode: 'text-to-image',
        model: 'google/nano-banana-3/text-to-image',
        prompt,
        aspectRatio: '9:16',
        presets: {
          styleIds: [longPreset.id, shortPreset.id],
        },
      },
    });
    const longOnlyNode = makeNode('img-overlap-missing', 'tall man, red coat');
    const bothNode = makeNode('img-overlap-present', 'tall man, red coat, tall man');
    await store.updateCanvas(project.id, canvas.id, { nodes: [longOnlyNode, bothNode] });

    const capturedPrompts: Record<string, string> = {};
    let currentRunId = '';
    const executor = new WorkflowExecutor(
      store,
      makeMockProviders({
        generateImage: async ({ prompt }) => {
          capturedPrompts[currentRunId] = prompt;
          return {
            outputs: [{ buffer: Buffer.from('png'), mimeType: 'image/png', filename: 'img.png' }],
            model: 'google/nano-banana-3/text-to-image',
            costUsd: 0.01,
          };
        },
      }),
    );

    currentRunId = longOnlyNode.id;
    const missingRes = await executor.runNode(project.id, canvas.id, longOnlyNode.id);
    assert.equal(missingRes.node.data.status, 'completed');
    assert.equal(
      capturedPrompts[longOnlyNode.id],
      'tall man, red coat\n\ntall man',
      'Shorter preset snippet must still be appended when only present inside a longer selected snippet',
    );

    currentRunId = bothNode.id;
    const presentRes = await executor.runNode(project.id, canvas.id, bothNode.id);
    assert.equal(presentRes.node.data.status, 'completed');
    assert.equal(
      capturedPrompts[bothNode.id],
      'tall man, red coat, tall man',
      'Both overlapping preset snippets must deduplicate when already present',
    );
  });

  it('validates plural-only presets and resolves all multi-selected presets in WorkflowExecutor without duplication (including UI-populated prompts)', async (t) => {
    const styleA = OFFICIAL_MATERIAL_PRESETS.find((p) => p.id === 'style-cinematic-neon')!;
    const styleB = OFFICIAL_MATERIAL_PRESETS.find((p) => p.id === 'style-urban-glossy')!;

    const node: CanvasNode = {
      id: 'img-1',
      type: 'image',
      position: { x: 0, y: 0 },
      data: {
        label: 'Multi-Style Frame',
        nodeType: 'image',
        status: 'idle',
        mode: 'text-to-image',
        model: 'google/nano-banana-3/text-to-image',
        prompt: '',
        aspectRatio: '9:16',
        presets: {
          styleId: styleB.id,
          styleIds: [styleA.id, styleB.id],
        },
      },
    };
    const uiNode: CanvasNode = {
      ...node,
      id: 'img-ui-1',
      data: {
        ...node.data,
        prompt: appendPresetPromptSnippet(
          appendPresetPromptSnippet('雨夜天台对峙开场', styleA.promptSnippet),
          styleB.promptSnippet,
        ),
      },
    };
    const canvasDoc: CanvasDocument = {
      id: 'c-1',
      projectId: 'p-1',
      name: 'Main',
      nodes: [node, uiNode],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };
    assert.equal(validateCanvasNodeInputs(canvasDoc, node), null);
    assert.deepEqual(getAllSelectedPresetIds(node.data.presets), [styleA.id, styleB.id]);

    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-preset-exec-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Multi Preset Exec' });
    await store.updateCanvas(project.id, canvas.id, { nodes: [node, uiNode] });

    const capturedPrompts: Record<string, string> = {};
    let currentRunId = '';
    const executor = new WorkflowExecutor(
      store,
      makeMockProviders({
        generateImage: async ({ prompt }) => {
          capturedPrompts[currentRunId] = prompt;
          return {
            outputs: [{ buffer: Buffer.from('png'), mimeType: 'image/png', filename: 'img.png' }],
            model: 'google/nano-banana-3/text-to-image',
            costUsd: 0.01,
          };
        },
      }),
    );

    currentRunId = 'img-1';
    const res = await executor.runNode(project.id, canvas.id, 'img-1');
    assert.equal(res.node.data.status, 'completed');
    assert.equal(capturedPrompts['img-1'].includes(styleA.promptSnippet), true);
    assert.equal(capturedPrompts['img-1'].includes(styleB.promptSnippet), true);
    assert.equal(
      capturedPrompts['img-1'].split(styleB.promptSnippet).length - 1,
      1,
      'Legacy styleId overlapping with styleIds must not duplicate the prompt snippet',
    );

    currentRunId = 'img-ui-1';
    const uiRes = await executor.runNode(project.id, canvas.id, 'img-ui-1');
    assert.equal(uiRes.node.data.status, 'completed');
    assert.equal(
      capturedPrompts['img-ui-1'].split(styleA.promptSnippet).length - 1,
      1,
      'UI-populated prompt must not duplicate styleA snippet during execution',
    );
    assert.equal(
      capturedPrompts['img-ui-1'].split(styleB.promptSnippet).length - 1,
      1,
      'UI-populated prompt must not duplicate styleB snippet during execution',
    );
  });
});
