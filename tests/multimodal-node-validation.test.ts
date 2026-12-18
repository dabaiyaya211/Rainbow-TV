import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { reconcileEdgesForNodeMode, resolveConnectionPlan } from '../shared/canvas-ports.ts';
import { findCuratedModel } from '../shared/model-presets.ts';
import {
  applyNodeOverrides,
  audioEditorPrompt,
  audioGenerationPrompt,
  normalizeAudioMode,
  normalizeImageMode,
  normalizeVideoMode,
  resolveFirstLastFrameEntries,
  validateCanvasNodeInputs,
  validateCanvasWorkflowInputs,
} from '../shared/node-validation.ts';
import { classifyTrackingError } from '../shared/tracking-config.ts';
import { isArkVideoModel } from '../shared/compatible-provider.ts';
import type {
  AccountStatus,
  AssetRef,
  CanvasDocument,
  CanvasNode,
  ProviderConfig,
  UsageAnalyticsSummary,
} from '../shared/types.ts';
import { createServer } from './fixtures/server.ts';
import { makeValidPng, VALID_MP3_BUFFER, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { callOpenTvMcpTool } from '../server/mcp/tools.ts';
import { computeUsageAnalytics } from '../server/projects/analytics.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ModelUnavailableError, ProviderService } from '../server/providers/store.ts';
import {
  NodeValidationError,
  WorkflowExecutor,
  type ProviderGatewayLike,
} from '../server/workflows/executor.ts';
import { needsProviderSetupForNode } from '../web/src/utils/providerReadiness.ts';

function makeNode(
  id: string,
  type: CanvasNode['type'],
  data: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode {
  return {
    id,
    type,
    position,
    data: {
      label: id,
      nodeType: type,
      status: 'idle',
      ...data,
    },
  };
}

function makeCanvas(
  nodes: CanvasNode[],
  edges: CanvasDocument['edges'] = [],
  consistencyLock?: CanvasDocument['consistencyLock'],
): CanvasDocument {
  const now = '2026-12-15T00:00:00.000Z';
  return {
    id: 'canvas-1',
    projectId: 'proj-1',
    name: 'Main Canvas',
    nodes,
    edges,
    ...(consistencyLock ? { consistencyLock } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

function makeAssetRef(
  id: string,
  kind: AssetRef['kind'],
  relativePath: string,
  role?: AssetRef['role'],
): AssetRef {
  return {
    id,
    relativePath,
    kind,
    ...(role ? { role } : {}),
    name: path.basename(relativePath),
    createdAt: '2026-12-15T00:00:00.000Z',
  };
}

describe('OPEND-7213: voiceover input selection', () => {
  it('shows raw editable dialogue when present and ignores stale dialogue outside TTS', () => {
    const voice = makeNode('voice', 'audio', { prompt: '', dialogueText: ' 列车即将进站 ' });
    assert.equal(audioEditorPrompt(voice.data), ' 列车即将进站 ');
    assert.equal(audioGenerationPrompt(voice), '列车即将进站');
    voice.data.prompt = 'rain';
    assert.equal(audioEditorPrompt(voice.data), voice.data.dialogueText);
    assert.equal(audioEditorPrompt({ ...voice.data, dialogueText: '  ' }), 'rain');
    assert.equal(audioEditorPrompt({ ...voice.data, mode: 'text-to-sfx' }), 'rain');
    assert.equal(audioEditorPrompt({ ...voice.data, audioTrackKind: 'bgm' }), 'rain');
  });

  it('does not let saved dialogue shadow a run override or leak into a cleared run', () => {
    const voice = makeNode('voice', 'audio', { prompt: 'saved', dialogueText: 'original' });
    const run = (overrides: Record<string, unknown>) => audioGenerationPrompt(applyNodeOverrides(voice, overrides));
    assert.equal(run({ prompt: 'new', dialogueText: undefined }), 'new');
    assert.equal(run({ prompt: 'new', dialogueText: 'explicit' }), 'explicit');
    assert.equal(run({ prompt: undefined }), 'original');
    assert.equal(run({ dialogueText: '  ' }), '');
    assert.equal(validateCanvasNodeInputs(undefined, voice, { overrides: { prompt: '' } })?.code, 'audio_tts_missing_text');
    assert.equal(run({ mode: 'text-to-sfx', prompt: 'rain' }), 'rain');
    assert.equal(voice.data.dialogueText, 'original');
    assert.equal(voice.data.prompt, 'saved');
  });

  it('uses a connected prompt when the output is blank, without duplicating the source', () => {
    const voice = makeNode('voice', 'audio');
    const source = makeNode('source', 'text', { outputText: ' \n ', prompt: '  列车即将进站  ' });
    const canvas = makeCanvas([source, voice], ['first', 'second'].map(id => ({ id, source: source.id, target: voice.id })));
    assert.equal(audioGenerationPrompt(voice, canvas), '列车即将进站');
    assert.equal(validateCanvasNodeInputs(canvas, voice), null);
    assert.equal(audioGenerationPrompt(applyNodeOverrides(voice, { prompt: '提示' }), canvas), '提示\n\n列车即将进站');
    source.data.prompt = ' ';
    assert.equal(validateCanvasNodeInputs(canvas, voice)?.code, 'audio_tts_missing_text');
  });
});

describe('OPEND-7202: lipsync input binding', () => {
  const video = makeAssetRef('clip', 'video', 'assets/videos/clip.mp4');
  const audio = makeAssetRef('voice', 'audio', 'assets/audio/voice.mp3');
  const clip = makeNode('clip', 'video', { outputAssets: [video] });
  const voice = makeNode('voice', 'audio', { inputAssets: [audio] });
  const second = makeNode('second', 'editor');
  const lip = makeNode('lip', 'video', { mode: 'lipsync', model: 'veed/lipsync' });
  const nodes = [clip, voice, second, lip];
  const edges = [
    { id: 'video', source: clip.id, target: lip.id },
    { id: 'audio', source: voice.id, target: lip.id, targetHandle: 'in' },
  ];
  const extra = { id: 'second-video', source: second.id, target: lip.id, targetHandle: 'video' };
  const reason = 'video_lipsync_input_conflict';

  it('keeps conflicts blocked when a historical take restores a different model', () => {
    for (const model of ['atlascloud/video-upscaler', 'minimax/h3-developer/text-to-video', 'h3-dev']) {
      const restored = makeNode(lip.id, 'video', { mode: 'lipsync', model });
      assert.equal(validateCanvasNodeInputs(makeCanvas(nodes, [...edges, extra]), restored)?.code, reason);
      assert.equal(validateCanvasNodeInputs(makeCanvas(nodes, edges), restored)?.code, 'video_lipsync_model_conflict');
    }
    for (const model of [undefined, 'lipsync-v3']) {
      assert.equal(validateCanvasNodeInputs(makeCanvas(nodes, edges), makeNode(lip.id, 'video', { mode: 'lipsync', model })), null);
    }
  });

  it('rejects providers and resolved models that cannot use the selected lip-sync audio', async context => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-7202-channel-'));
    context.after(() => rm(root, { recursive: true, force: true }));
    const service = new ProviderService(path.join(root, 'config.json'));
    const provider: ProviderConfig = { id: 'opendesign-account', name: 'OpenDesign', kind: 'opendesign-account', enabled: true };
    const model = { ...findCuratedModel('sync/lipsync-v3')!, providerId: provider.id, providerKind: provider.kind, id: 'opendesign:lipsync-v3' };
    context.mock.method(service, 'listProviders', async () => [provider]);
    context.mock.method(service, 'resolveModel', async () => ({ provider, model }));
    const target = makeNode(lip.id, 'video', { mode: 'lipsync', model: model.id });
    const adapter = createWorkflowProviderAdapter(service);
    const inputs = new Map([[lip.id, { mode: 'lipsync', hasVideoInput: true, hasAudioInput: true }]]);
    await assert.rejects(adapter.validateMediaBindings([target], undefined, inputs), ModelUnavailableError);
    await assert.rejects(service.generateVideo({
      mode: 'lipsync', model: model.id, prompt: '', video: video.relativePath, audio: audio.relativePath,
    }), ModelUnavailableError);
    const atlas = { id: 'atlascloud', name: 'AtlasCloud', kind: 'atlascloud', enabled: true } as const;
    const incompatible = findCuratedModel('minimax/h3-developer/text-to-video')!;
    context.mock.method(service, 'resolveModel', async () => ({ provider: atlas, model: incompatible }));
    await assert.rejects(adapter.validateMediaBindings([target], undefined, inputs), ModelUnavailableError);
    await assert.rejects(service.generateVideo({
      mode: 'lipsync', model: incompatible.id, prompt: '', video: video.relativePath, audio: audio.relativePath,
    }), ModelUnavailableError);
  });

  it('preserves conflicting edges on model changes and counts a planned editor as one output', () => {
    const oldEdges = [...edges, extra];
    const byId = new Map(nodes.map(node => [node.id, node]));
    for (const mode of ['lip_sync', 'image-to-video']) {
      const target = makeNode(lip.id, 'video', { mode, model: 'sync/lipsync-v3' });
      const result = reconcileEdgesForNodeMode(target, oldEdges, byId);
      assert.deepEqual(result.edges.map(edge => edge.id), oldEdges.map(edge => edge.id));
      assert.equal(validateCanvasNodeInputs(makeCanvas(nodes, result.edges), target)?.code, reason);
    }
    const edit = makeNode('second', 'editor', { inputAssets: [video, makeAssetRef('b', 'video', 'b.mp4')] });
    const canvas = makeCanvas([edit, voice, lip], [extra, edges[1]]);
    assert.equal(validateCanvasNodeInputs(canvas, lip)?.code, reason);
    assert.equal(validateCanvasWorkflowInputs(canvas, [edit.id, lip.id]), null);
  });

  it('ignores layout and blocks extra sources, empty connections, local assets and multi-output nodes', () => {
    const canvas = makeCanvas(nodes, edges);
    assert.equal(validateCanvasNodeInputs(canvas, lip), null);
    const replacement = resolveConnectionPlan(edges, second, lip, 'out_video', 'video', new Map(nodes.map(node => [node.id, node])));
    assert.equal(replacement.status, 'connect');
    assert.deepEqual(replacement.replaceEdgeIds, ['video']);
    for (const height of [-500, 500]) {
      const moved = { ...second, position: { x: 0, y: height } };
      const old = makeCanvas([clip, voice, moved, lip], [...edges, extra]);
      assert.equal(validateCanvasNodeInputs(old, lip)?.code, reason);
      assert.equal(validateCanvasWorkflowInputs(old, [lip.id])?.code, reason);
      assert.equal(validateCanvasNodeInputs(old, lip, { plannedUpstreamNodeIds: new Set([second.id]) })?.code, reason);
    }
    for (const asset of [video, audio]) {
      const stale = makeNode('lip', 'video', { mode: 'image-to-video', model: 'sync/lipsync-v3', inputAssets: [asset] });
      assert.equal(validateCanvasNodeInputs(canvas, stale)?.code, reason);
    }
    const multi = makeNode('voice', 'audio', { outputAssets: [audio, makeAssetRef('other', 'audio', 'other.mp3')] });
    assert.equal(validateCanvasNodeInputs(makeCanvas([clip, multi, lip], edges), lip)?.code, reason);
    assert.equal(validateCanvasNodeInputs(canvas, makeNode('lip', 'editor')), null);
  });

  it('rejects new conflicting graphs atomically and preserves legacy edges until explicitly repaired', async (context) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-7202-'));
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'), enableWatcher: false,
    });
    context.after(async () => {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    });
    const { project, canvas } = await handle.store.createProject({ name: 'OPEND-7202' });
    const ids = { projectId: project.id, canvasId: canvas.id };
    const api = `/api/projects/${project.id}/canvases/${canvas.id}`;
    const put = (patch: Partial<CanvasDocument> & { preserveLipsyncConflicts?: boolean }) => handle.app.request(api, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    });
    const call = (tool: string, args: object) => callOpenTvMcpTool(tool, { ...ids, ...args }, {
      projectStore: handle.store, providers: handle.providers, executor: handle.executor, templateStore: handle.templateStore,
    });
    const saved = await handle.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const mismatch = await call('opentv_run_node', { nodeId: lip.id, overrides: { model: 'atlascloud/video-upscaler' } });
    assert.equal(mismatch.structuredContent?.reason, 'video_lipsync_model_conflict');
    const conflict = [...edges, extra];
    for (const result of [
      await call('opentv_connect_nodes', extra),
      await call('opentv_batch_build_workflow', { nodes: [], edges: [extra] }),
    ]) {
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent?.reason, reason);
    }
    assert.equal((await put({ edges: conflict })).status, 400);
    const create = await handle.app.request(`/api/projects/${project.id}/canvases`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodes, edges: conflict }),
    });
    assert.equal(create.status, 400);
    assert.equal((await handle.store.getCanvas(project.id, canvas.id)).revision, saved.revision);

    await writeFile(path.join(project.rootDir, project.canvases[0].file), JSON.stringify({ ...saved, edges: conflict }));
    const moved = nodes.map(node => ({ ...node, position: { x: 0, y: node.id === clip.id ? 420 : 0 } }));
    assert.equal((await put({ nodes: moved, edges: conflict })).status, 200);
    assert.deepEqual((await handle.store.getCanvas(project.id, canvas.id)).edges, conflict);
    const blocked = await handle.app.request(`${api}/nodes/lip/run?wait=1`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(blocked.status, 400);
    assert.equal((await blocked.json() as { reason: string }).reason, reason);
    assert.equal((await call('opentv_run_node', { nodeId: lip.id })).structuredContent?.reason, reason);
    await assert.rejects(handle.executor.runWorkflow(project.id, canvas.id, { nodeIds: [lip.id] }), { code: reason });
    assert.equal(handle.executor.listJobs(project.id).length, 0);
    assert.equal((await put({ edges })).status, 200);
    assert.deepEqual((await handle.store.getCanvas(project.id, canvas.id)).edges, edges);
    const undo = await put({ ...saved, edges: conflict, preserveLipsyncConflicts: true });
    assert.equal(undo.status, 200);
    assert.deepEqual((await handle.store.getCanvas(project.id, canvas.id)).edges, conflict);
    assert.equal((await call('opentv_run_node', { nodeId: lip.id })).structuredContent?.reason, reason);
  });
});

describe('OPEND-7110 (Kase TV-60): Multimodal Pre-Execution Validation', () => {
  it('requires the connected image for legacy Seedance IDs without changing the provider or explicit mode', () => {
    const source = makeNode('frame', 'image');
    for (const model of [
      'opendesign:doubao-seedance-2-5-flash-261115',
      'bytedance/seedance-2.5',
      'bytedance/seedance-2.5/image-to-video',
    ]) {
      const node = makeNode('video', 'video', { model, prompt: 'pan right' });
      const canvas = makeCanvas([source, node], [{ id: 'legacy', source: source.id, target: node.id }]);
      assert.equal(validateCanvasNodeInputs(canvas, node)?.code, 'video_i2v_missing_first_frame', model);
      assert.equal(isArkVideoModel('volcengine-ark', '', model), false, model);
      assert.equal(validateCanvasNodeInputs(canvas, node, { overrides: { mode: 'text-to-video' } }), null);
    }
    const other = makeNode('video', 'video', { model: 'demo/not-seedance-2.5', prompt: 'pan right' });
    assert.equal(validateCanvasNodeInputs(makeCanvas([source, other], [
      { id: 'legacy', source: source.id, target: other.id },
    ]), other), null);
  });

  it('normalizes image/video/audio modes from explicit mode, aliases, and model IDs', () => {
    assert.equal(normalizeImageMode('text-to-image'), 'text-to-image');
    assert.equal(normalizeImageMode('image-to-image'), 'image-to-image');
    assert.equal(normalizeImageMode('edit'), 'image-to-image');
    assert.equal(normalizeImageMode('multi_ref_i2i'), 'image-to-image');
    assert.equal(normalizeImageMode('upscale'), 'upscale');
    assert.equal(normalizeImageMode(undefined, 'nano-banana-3-edit'), 'image-to-image');
    assert.equal(normalizeImageMode(undefined, 'upscale-image'), 'upscale');
    assert.equal(normalizeImageMode(undefined, 'google/nano-banana-3/text-to-image'), 'text-to-image');

    assert.equal(normalizeVideoMode('text-to-video'), 'text-to-video');
    assert.equal(normalizeVideoMode('image-to-video'), 'image-to-video');
    assert.equal(normalizeVideoMode('first-last-frame'), 'first-last-frame');
    assert.equal(normalizeVideoMode('first_last_frame'), 'first-last-frame');
    assert.equal(normalizeVideoMode('first-last-frame-to-video'), 'first-last-frame');
    assert.equal(normalizeVideoMode('reference-to-video'), 'reference-to-video');
    assert.equal(normalizeVideoMode('ref2v'), 'reference-to-video');
    assert.equal(normalizeVideoMode('video-extend'), 'video-extend');
    assert.equal(normalizeVideoMode('extend'), 'video-extend');
    assert.equal(normalizeVideoMode('video-to-video'), 'video-to-video');
    assert.equal(normalizeVideoMode('upscale'), 'upscale');
    assert.equal(normalizeVideoMode('lipsync'), 'lipsync');
    assert.equal(normalizeVideoMode('lip-sync'), 'lipsync');
    assert.equal(normalizeVideoMode(undefined, 'first-last'), 'first-last-frame');
    assert.equal(normalizeVideoMode(undefined, 'ref2v'), 'reference-to-video');
    assert.equal(normalizeVideoMode(undefined, 'extend'), 'video-extend');
    assert.equal(normalizeVideoMode(undefined, 'lipsync'), 'lipsync');
    assert.equal(normalizeVideoMode(undefined, 'upscale-video'), 'upscale');
    assert.equal(normalizeVideoMode(undefined, 'h3-dev'), 'image-to-video');
    assert.equal(normalizeVideoMode(undefined, 'opendesign:doubao-seedance-2-5-flash-261115', false), 'text-to-video');
    assert.equal(normalizeVideoMode(undefined, 'opendesign:doubao-seedance-2-5-flash-261115', true), 'image-to-video');

    assert.equal(normalizeAudioMode('text-to-speech'), 'text-to-speech');
    assert.equal(normalizeAudioMode('sfx'), 'text-to-sfx');
    assert.equal(normalizeAudioMode('text-to-sfx'), 'text-to-sfx');
    assert.equal(normalizeAudioMode('text-to-sound-effects'), 'text-to-sfx');
    assert.equal(normalizeAudioMode('bgm'), 'text-to-music');
    assert.equal(normalizeAudioMode('text-to-music'), 'text-to-music');
    assert.equal(normalizeAudioMode(undefined, 'sfx'), 'text-to-sfx');
    assert.equal(normalizeAudioMode(undefined, 'bgm'), 'text-to-music');
    assert.equal(normalizeAudioMode(undefined, undefined, 'sfx-v3'), 'text-to-sfx');
    assert.equal(normalizeAudioMode(undefined, undefined, 'minimax-music'), 'text-to-music');
    assert.equal(normalizeAudioMode(undefined, undefined, undefined), 'text-to-speech');

    // Default/stale node.data.mode must NOT shadow unambiguous specialized models
    assert.equal(normalizeImageMode('text-to-image', 'google/nano-banana-3/edit'), 'image-to-image');
    assert.equal(normalizeImageMode('text-to-image', 'atlascloud/image-upscaler'), 'upscale');
    assert.equal(normalizeVideoMode('image-to-video', 'veed/lipsync'), 'lipsync');
    assert.equal(normalizeVideoMode('text-to-video', 'sync/lipsync-v3'), 'lipsync');
    assert.equal(normalizeVideoMode('image-to-video', 'atlascloud/video-upscaler'), 'upscale');
    assert.equal(normalizeVideoMode('image-to-video', 'alibaba/happywan/video-extend'), 'video-extend');
    assert.equal(normalizeVideoMode('text-to-video', 'black-forest-labs/flux-3/first-last-frame-to-video'), 'first-last-frame');
    assert.equal(normalizeVideoMode('image-to-video', 'black-forest-labs/flux-3/first-last-frame-to-video'), 'image-to-video');
    assert.equal(normalizeVideoMode('image-to-video', 'custom/only-first-last-frame-to-video'), 'first-last-frame');
    assert.equal(normalizeVideoMode(undefined, 'local/minimax-h3-ref2va'), 'reference-to-video');
    assert.equal(normalizeVideoMode('text-to-video', 'local/minimax-h3-ref2va'), 'reference-to-video');
    assert.equal(normalizeVideoMode('image-to-video', 'local/minimax-h3-ref2va'), 'image-to-video');
    // Curated reference-only models must override stale default 'image-to-video' mode
    assert.equal(normalizeVideoMode('image-to-video', 'minimax/h3-fast/reference-to-video'), 'reference-to-video');
    assert.equal(normalizeVideoMode('image-to-video', 'alibaba/happywan/reference-to-video'), 'reference-to-video');
    assert.equal(normalizeVideoMode('image-to-video', 'sand-ai/magi-2/reference-to-video'), 'reference-to-video');
    assert.equal(normalizeVideoMode('image-to-video', 'minimax/h3-developer/text-to-video'), 'text-to-video');
    assert.equal(normalizeAudioMode('text-to-speech', 'voiceover', 'elevenlabs/sfx-v3/text-to-sound-effects'), 'text-to-sfx');
    assert.equal(normalizeAudioMode('text-to-speech', 'voiceover', 'minimax/music-3.0'), 'text-to-music');

    // Explicit undefined overrides must not wipe saved node fields
    const savedNode = makeNode('ov-1', 'image', { mode: 'text-to-image', prompt: 'neon rain', model: 'google/nano-banana-3/text-to-image' });
    const merged = applyNodeOverrides(savedNode, { prompt: undefined, mode: undefined, model: undefined });
    assert.equal(merged.data.prompt, 'neon rain');
    assert.equal(merged.data.mode, 'text-to-image');
    assert.equal(merged.data.model, 'google/nano-banana-3/text-to-image');

    // NodeValidationError with Chinese message must classify as 'validation' for telemetry
    assert.equal(classifyTrackingError(new NodeValidationError('图生图需要连接上游图片节点或上传原图。')), 'validation');
  });

  it('resolves first/last frame pairs safely without double-counting duplicates or lone end_frame', () => {
    assert.deepEqual(resolveFirstLastFrameEntries([]), {});

    const loneFirst = resolveFirstLastFrameEntries([{ key: 'a.png', role: 'first_frame' }]);
    assert.equal(loneFirst.firstFrame?.key, 'a.png');
    assert.equal(loneFirst.lastFrame, undefined);

    const loneEnd = resolveFirstLastFrameEntries([{ key: 'end.png', role: 'end_frame' }]);
    assert.equal(loneEnd.firstFrame, undefined);
    assert.equal(loneEnd.lastFrame?.key, 'end.png');

    const duplicatedSamePath = resolveFirstLastFrameEntries([
      { key: 'a.png', role: 'first_frame' },
      { key: 'a.png', role: 'reference' },
    ]);
    assert.equal(duplicatedSamePath.firstFrame?.key, 'a.png');
    assert.equal(duplicatedSamePath.lastFrame, undefined);

    const reversedRoles = resolveFirstLastFrameEntries([
      { key: 'end.png', role: 'end_frame' },
      { key: 'start.png', role: 'reference' },
    ]);
    assert.equal(reversedRoles.firstFrame?.key, 'start.png');
    assert.equal(reversedRoles.lastFrame?.key, 'end.png');

    const twoGeneratedFirstFrames = resolveFirstLastFrameEntries([
      { key: 'a.png', role: 'first_frame' },
      { key: 'b.png', role: 'first_frame' },
    ]);
    assert.equal(twoGeneratedFirstFrames.firstFrame?.key, 'a.png');
    assert.equal(twoGeneratedFirstFrames.lastFrame?.key, 'b.png');

    const explicitLoop = resolveFirstLastFrameEntries([
      { key: 'loop.png', role: 'first_frame' },
      { key: 'loop.png', role: 'end_frame' },
    ]);
    assert.equal(explicitLoop.firstFrame?.key, 'loop.png');
    assert.equal(explicitLoop.lastFrame?.key, 'loop.png');

    // Semantic port handles (PR #77): targetHandle routes first_frame/last_frame cleanly and ignores ref_image as lastFrame
    const handleOnlyLast = resolveFirstLastFrameEntries([
      { key: 'end.png', targetHandle: 'last_frame' },
    ]);
    assert.equal(handleOnlyLast.firstFrame, undefined);
    assert.equal(handleOnlyLast.lastFrame?.key, 'end.png');

    const handleFirstAndRef = resolveFirstLastFrameEntries([
      { key: 'start.png', targetHandle: 'first_frame' },
      { key: 'style.png', targetHandle: 'ref_image' },
    ]);
    assert.equal(handleFirstAndRef.firstFrame?.key, 'start.png');
    assert.equal(handleFirstAndRef.lastFrame, undefined);

    const handleExplicitLoop = resolveFirstLastFrameEntries([
      { key: 'same.png', targetHandle: 'first_frame' },
      { key: 'same.png', targetHandle: 'last_frame' },
    ]);
    assert.equal(handleExplicitLoop.firstFrame?.key, 'same.png');
    assert.equal(handleExplicitLoop.lastFrame?.key, 'same.png');

    // ref_image and unknown handles must NEVER satisfy implicit firstFrame (even with role='first_frame')
    const handleOnlyRef = resolveFirstLastFrameEntries([
      { key: 'style.png', role: 'first_frame', targetHandle: 'ref_image' },
    ]);
    assert.equal(handleOnlyRef.firstFrame, undefined);
    assert.equal(handleOnlyRef.lastFrame, undefined);

    const handleRefAndLast = resolveFirstLastFrameEntries([
      { key: 'style.png', role: 'first_frame', targetHandle: 'ref_image' },
      { key: 'end.png', targetHandle: 'last_frame' },
    ]);
    assert.equal(handleRefAndLast.firstFrame, undefined);
    assert.equal(handleRefAndLast.lastFrame?.key, 'end.png');

    const handleRefAndRoleEnd = resolveFirstLastFrameEntries([
      { key: 'style.png', role: 'first_frame', targetHandle: 'ref_image' },
      { key: 'end.png', role: 'end_frame' },
    ]);
    assert.equal(handleRefAndRoleEnd.firstFrame, undefined);
    assert.equal(handleRefAndRoleEnd.lastFrame?.key, 'end.png');

    const handleUnknownOnly = resolveFirstLastFrameEntries([
      { key: 'mystery.png', role: 'first_frame', targetHandle: 'custom_port' },
    ]);
    assert.equal(handleUnknownOnly.firstFrame, undefined);
    assert.equal(handleUnknownOnly.lastFrame, undefined);
  });

  it('frontend canvas validation intercepts missing inputs before provider-setup modal and respects workflow DAG dependencies', () => {
    const signedOut: AccountStatus = {
      mode: 'byok',
      signedIn: false,
      connectorInstalled: true,
      checkedAt: '2026-12-15T00:00:00.000Z',
    };
    const unconfiguredProviders: ProviderConfig[] = [
      { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true },
      { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: false },
    ];

    // Invalid empty image node: must fail validation BEFORE provider setup gate
    const emptyT2I = makeNode('img-empty', 'image', { mode: 'text-to-image', prompt: '   ' });
    const issue = validateCanvasNodeInputs(makeCanvas([emptyT2I]), emptyT2I, { locale: 'zh-CN' });
    assert.equal(issue?.code, 'image_t2i_missing_prompt');
    assert.equal(needsProviderSetupForNode(emptyT2I, signedOut, unconfiguredProviders, true), true);

    // Valid image node: passes validation so provider setup modal can legitimately open
    const validT2I = makeNode('img-valid', 'image', { mode: 'text-to-image', prompt: 'neon alley' });
    assert.equal(validateCanvasNodeInputs(makeCanvas([validT2I]), validT2I, { locale: 'zh-CN' }), null);
    assert.equal(needsProviderSetupForNode(validT2I, signedOut, unconfiguredProviders, true), true);

    // Audio node with visual presets only (no dialogue/prompt/upstream text) must still be blocked
    const audioPresetsOnly = makeNode('aud-preset', 'audio', {
      mode: 'text-to-speech',
      prompt: '   ',
      dialogueText: '   ',
      presets: { styleId: 'style-cyber-changan', cameraId: 'cam-dolly-in' },
    });
    assert.equal(
      validateCanvasNodeInputs(makeCanvas([audioPresetsOnly]), audioPresetsOnly, { locale: 'zh-CN' })?.code,
      'audio_tts_missing_text',
    );

    // Consistency lock must NOT satisfy missing source image for image-to-image / first-last-frame
    const i2iNoSrc = makeNode('img-i2i', 'image', { mode: 'image-to-image', prompt: 'make blue' });
    assert.equal(
      validateCanvasNodeInputs(
        makeCanvas([i2iNoSrc], [], { locked: true, characterIds: ['char-1'], stylePrompt: 'noir' }),
        i2iNoSrc,
      )?.code,
      'image_i2i_missing_source',
    );

    // Consistency lock with image-only StoryEntity (empty visualPrompt) must NOT pass T2I/T2V prompt validation
    const emptyT2IWithImgEntity = makeNode('img-t2i-ent', 'image', { mode: 'text-to-image', prompt: '   ' });
    assert.equal(
      validateCanvasNodeInputs(
        makeCanvas([emptyT2IWithImgEntity], [], { locked: true, characterIds: ['ent-img-only'] }),
        emptyT2IWithImgEntity,
        {
          entities: [
            {
              id: 'ent-img-only',
              name: 'Hero',
              kind: 'character',
              description: 'Lead',
              visualPrompt: '   ',
              refAssetPath: 'assets/images/hero.png',
            },
          ],
        },
      )?.code,
      'image_t2i_missing_prompt',
    );

    // AssetRef with empty relativePath must not pass frontend source image check
    const brokenRefNode = makeNode('img-broken-ref', 'image', {
      mode: 'image-to-image',
      inputAssets: [
        {
          id: 'broken-1',
          relativePath: '',
          url: 'https://example.com/fake.png',
          kind: 'image',
          name: 'fake.png',
          createdAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    });
    assert.equal(
      validateCanvasNodeInputs(makeCanvas([brokenRefNode]), brokenRefNode)?.code,
      'image_i2i_missing_source',
    );

    // Duplicated completed image nodes feeding FLF must pass runWorkflow preflight (both re-run in level 0),
    // while single-node runNode on FLF still catches the duplicate frame
    const dupAsset = makeAssetRef('dup-a', 'image', 'assets/images/dup.png', 'first_frame');
    const dupImg1 = makeNode('dup-img-1', 'image', { mode: 'text-to-image', prompt: 'shot A', status: 'completed', outputAssets: [dupAsset] }, { x: 0, y: 0 });
    const dupImg2 = makeNode('dup-img-2', 'image', { mode: 'text-to-image', prompt: 'shot B', status: 'completed', outputAssets: [dupAsset] }, { x: 0, y: 120 });
    const dupFlf = makeNode('dup-flf', 'video', { mode: 'first-last-frame', prompt: '' }, { x: 300, y: 60 });
    const dupCanvas = makeCanvas(
      [dupImg1, dupImg2, dupFlf],
      [
        { id: 'ed1', source: dupImg1.id, target: dupFlf.id },
        { id: 'ed2', source: dupImg2.id, target: dupFlf.id },
      ],
    );
    assert.equal(validateCanvasWorkflowInputs(dupCanvas, undefined, 'zh-CN'), null);
    assert.equal(validateCanvasNodeInputs(dupCanvas, dupFlf)?.code, 'video_flf_missing_last_frame');

    // Valid multi-step DAG workflow passes preflight even before upstream nodes have outputAssets
    const txt = makeNode('txt-1', 'text', { prompt: 'Cyberpunk rain detective' }, { x: 0, y: 0 });
    const img1 = makeNode('img-1', 'image', { mode: 'text-to-image', prompt: '' }, { x: 240, y: 0 });
    const img2 = makeNode('img-2', 'image', { mode: 'text-to-image', prompt: '' }, { x: 240, y: 200 });
    const flf = makeNode('vid-flf', 'video', { mode: 'first-last-frame', prompt: '' }, { x: 520, y: 100 });
    const ed = makeNode('ed-1', 'editor', {}, { x: 800, y: 100 });
    const validDag = makeCanvas(
      [txt, img1, img2, flf, ed],
      [
        { id: 'e1', source: 'txt-1', target: 'img-1' },
        { id: 'e2', source: 'txt-1', target: 'img-2' },
        { id: 'e3', source: 'img-1', target: 'vid-flf' },
        { id: 'e4', source: 'img-2', target: 'vid-flf' },
        { id: 'e5', source: 'vid-flf', target: 'ed-1' },
      ],
    );
    assert.equal(validateCanvasWorkflowInputs(validDag, undefined, 'zh-CN'), null);

    // Broken DAG workflow (FLF only connected to 1 upstream image node) fails preflight
    const brokenFlfDag = makeCanvas(
      [txt, img1, flf],
      [
        { id: 'e1', source: 'txt-1', target: 'img-1' },
        { id: 'e3', source: 'img-1', target: 'vid-flf' },
      ],
    );
    const brokenIssue = validateCanvasWorkflowInputs(brokenFlfDag, undefined, 'zh-CN');
    assert.equal(brokenIssue?.code, 'video_flf_missing_last_frame');
    assert.match(brokenIssue?.message ?? '', /尾帧/);

    // Running only downstream node when upstream image has no outputAssets yet must fail
    assert.equal(
      validateCanvasNodeInputs(validDag, flf, { locale: 'en-US' })?.code,
      'video_flf_missing_frames',
    );
  });

  it('WorkflowExecutor blocks every missing/blank multimodal node before job creation or provider calls, and allows valid upstream inputs', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-7110-exec-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'TV-60 Executor Matrix' });

    const imgAssetA = await store.saveAssetBuffer(project.id, {
      buffer: makeValidPng(10, 20, 30),
      filename: 'frame-a.png',
      kind: 'image',
      category: 'image',
      role: 'first_frame',
    });
    const imgAssetB = await store.saveAssetBuffer(project.id, {
      buffer: makeValidPng(40, 50, 60),
      filename: 'frame-b.png',
      kind: 'image',
      category: 'image',
      role: 'end_frame',
    });
    const vidAsset = await store.saveAssetBuffer(project.id, {
      buffer: VALID_MP4_BUFFER,
      filename: 'clip-a.mp4',
      kind: 'video',
      category: 'video',
    });
    const audAsset = await store.saveAssetBuffer(project.id, {
      buffer: VALID_MP3_BUFFER,
      filename: 'voice-a.mp3',
      kind: 'audio',
      category: 'audio',
      role: 'voiceover',
    });

    await store.updateProject(project.id, {
      entities: [
        {
          id: 'ent-1',
          name: 'Hero',
          kind: 'character',
          description: 'Lead',
          visualPrompt: '',
          refAssetPath: imgAssetA.relativePath,
        },
      ],
    });

    let providerCalls: number = 0;
    const calls: Array<{ modality: string; payload: Record<string, unknown> }> = [];
    const gateway: ProviderGatewayLike = {
      async generateText(input) {
        providerCalls += 1;
        calls.push({ modality: 'text', payload: { ...input } });
        if (input.responseFormatJson) {
          return {
            text: JSON.stringify({
              title: 'Demo',
              shots: [{ index: 1, title: 'S1', scene: 'Rainy street', visualPrompt: 'rainy street', durationSec: 5 }],
            }),
            model: input.model || 'mock/text',
            costUsd: 0.001,
          };
        }
        return { text: `generated:${input.prompt}`, model: input.model || 'mock/text', costUsd: 0.001 };
      },
      async generateImage(input) {
        providerCalls += 1;
        calls.push({ modality: 'image', payload: { ...input } });
        return {
          outputs: [{ buffer: makeValidPng(70, 80, 90), mimeType: 'image/png', filename: 'out.png' }],
          model: input.model || 'mock/image',
          costUsd: 0.017,
        };
      },
      async generateVideo(input) {
        providerCalls += 1;
        calls.push({ modality: 'video', payload: { ...input } });
        return {
          outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4', filename: 'out.mp4' }],
          model: input.model || 'mock/video',
          costUsd: 0.075,
        };
      },
      async generateAudio(input) {
        providerCalls += 1;
        calls.push({ modality: 'audio', payload: { ...input } });
        return {
          outputs: [{ buffer: VALID_MP3_BUFFER, mimeType: 'audio/mpeg', filename: 'out.mp3' }],
          model: input.model || 'mock/audio',
          costUsd: 0.004,
        };
      },
    };
    const executor = new WorkflowExecutor(store, gateway);

    // Helper nodes representing empty upstream nodes and ready upstream nodes
    const emptyUpstreamImg = makeNode('up-img-empty', 'image', { status: 'idle' });
    const readyUpstreamImgA = makeNode('up-img-a', 'image', { status: 'completed', outputAssets: [imgAssetA] }, { x: 0, y: 0 });
    const readyUpstreamImgB = makeNode('up-img-b', 'image', { status: 'completed', outputAssets: [imgAssetB] }, { x: 0, y: 120 });
    const readyUpstreamVid = makeNode('up-vid-a', 'video', { status: 'completed', outputAssets: [vidAsset] });
    const readyUpstreamAud = makeNode('up-aud-a', 'audio', { status: 'completed', outputAssets: [audAsset] });
    const readyUpstreamTxt = makeNode('up-txt-a', 'text', { status: 'completed', outputText: '暴雨夜霓虹街头追逐' });
    const deletedRef = makeAssetRef('deleted-img', 'image', 'assets/images/does-not-exist.png', 'first_frame');

    const invalidCases: Array<{
      name: string;
      node: CanvasNode;
      extraNodes?: CanvasNode[];
      edges?: CanvasDocument['edges'];
      expectedCode: string;
      lock?: CanvasDocument['consistencyLock'];
    }> = [
      {
        name: 'text without model & whitespace prompt (OPEND-7069 boundary)',
        node: makeNode('case-text-nomodel', 'text', { prompt: '   \t\n  ' }),
        expectedCode: 'text_missing_input',
      },
      {
        name: 'script without prompt',
        node: makeNode('case-script-empty', 'script', { prompt: '  ' }),
        expectedCode: 'script_missing_input',
      },
      {
        name: 'director without prompt',
        node: makeNode('case-director-empty', 'director', { prompt: '   ' }),
        expectedCode: 'director_missing_input',
      },
      {
        name: 'image text-to-image whitespace prompt',
        node: makeNode('case-img-t2i', 'image', { mode: 'text-to-image', prompt: '   ' }),
        expectedCode: 'image_t2i_missing_prompt',
      },
      {
        name: 'image image-to-image missing source (even with prompt & consistencyLock)',
        node: makeNode('case-img-i2i', 'image', { mode: 'image-to-image', prompt: 'make blue' }),
        expectedCode: 'image_i2i_missing_source',
        lock: { locked: true, characterIds: ['ent-1'] },
      },
      {
        name: 'image default text-to-image mode paired with specialized edit model (stale mode bypass guard)',
        node: makeNode('case-img-stale-edit', 'image', {
          mode: 'text-to-image',
          model: 'google/nano-banana-3/edit',
          prompt: 'enhance lighting',
        }),
        expectedCode: 'image_i2i_missing_source',
      },
      {
        name: 'video default image-to-video mode paired with specialized lipsync model + 1 image (stale mode bypass guard)',
        node: makeNode('case-vid-stale-lipsync', 'video', {
          mode: 'image-to-video',
          model: 'veed/lipsync',
          inputAssets: [imgAssetA],
        }),
        expectedCode: 'video_lipsync_missing_video_and_audio',
      },
      {
        name: 'video local/minimax-h3-ref2va with unset mode and 0 images',
        node: makeNode('case-vid-local-ref2va', 'video', {
          model: 'local/minimax-h3-ref2va',
          prompt: 'character walking',
        }),
        expectedCode: 'video_ref_missing_image',
      },
      {
        name: 'image edit connected to ungenerated upstream image node',
        node: makeNode('case-img-edit-empty-up', 'image', { mode: 'edit', prompt: 'enhance' }),
        extraNodes: [emptyUpstreamImg],
        edges: [{ id: 'e-empty', source: emptyUpstreamImg.id, target: 'case-img-edit-empty-up' }],
        expectedCode: 'image_i2i_missing_source',
      },
      {
        name: 'image image-to-image referencing deleted file on disk',
        node: makeNode('case-img-deleted', 'image', { mode: 'image-to-image', inputAssets: [deletedRef] }),
        expectedCode: 'media_input_missing',
      },
      {
        name: 'image upscale missing source',
        node: makeNode('case-img-upscale', 'image', { mode: 'upscale', prompt: 'upscale' }),
        expectedCode: 'image_upscale_missing_source',
      },
      {
        name: 'video text-to-video whitespace prompt',
        node: makeNode('case-vid-t2v', 'video', { mode: 'text-to-video', prompt: '   ' }),
        expectedCode: 'video_t2v_missing_prompt',
      },
      {
        name: 'legacy OpenDesign Seedance cannot fall back to text generation on an empty image connection',
        node: makeNode('legacy-video', 'video', { model: 'opendesign:doubao-seedance-2-5-flash-261115', prompt: 'pan right' }),
        extraNodes: [emptyUpstreamImg],
        edges: [{ id: 'legacy', source: emptyUpstreamImg.id, target: 'legacy-video' }],
        expectedCode: 'video_i2v_missing_first_frame',
      },
      {
        name: 'video image-to-video missing first frame (even with consistencyLock)',
        node: makeNode('case-vid-i2v', 'video', { mode: 'image-to-video', prompt: 'pan right' }),
        expectedCode: 'video_i2v_missing_first_frame',
        lock: { locked: true, characterIds: ['ent-1'] },
      },
      {
        name: 'video image-to-video with ONLY ref_image edge must be blocked (ref_image is not a first frame)',
        node: makeNode('case-vid-i2v-ref-only', 'video', { mode: 'image-to-video', prompt: 'pan right' }),
        extraNodes: [readyUpstreamImgA],
        edges: [{ id: 'e-i2v-ref', source: readyUpstreamImgA.id, target: 'case-vid-i2v-ref-only', targetHandle: 'ref_image' }],
        expectedCode: 'video_i2v_missing_first_frame',
      },
      {
        name: 'video first-last-frame with ref_image + last_frame must be blocked for missing first frame',
        node: makeNode('case-vid-flf-ref-and-last', 'video', { mode: 'first-last-frame', prompt: 'transition' }),
        extraNodes: [readyUpstreamImgA, readyUpstreamImgB],
        edges: [
          { id: 'e-flf-ref', source: readyUpstreamImgA.id, target: 'case-vid-flf-ref-and-last', targetHandle: 'ref_image' },
          { id: 'e-flf-last', source: readyUpstreamImgB.id, target: 'case-vid-flf-ref-and-last', targetHandle: 'last_frame' },
        ],
        expectedCode: 'video_flf_missing_first_frame',
      },
      {
        name: 'video first-last-frame with ref_image + local end_frame must be blocked for missing first frame',
        node: makeNode('case-vid-flf-ref-and-end-role', 'video', {
          mode: 'first-last-frame',
          prompt: 'transition',
          inputAssets: [imgAssetB],
        }),
        extraNodes: [readyUpstreamImgA],
        edges: [
          { id: 'e-flf-ref-role', source: readyUpstreamImgA.id, target: 'case-vid-flf-ref-and-end-role', targetHandle: 'ref_image' },
        ],
        expectedCode: 'video_flf_missing_first_frame',
      },
      {
        name: 'video curated reference-only model with stale image-to-video mode and 0 images blocks as reference-to-video',
        node: makeNode('case-vid-ref-stale-mode', 'video', {
          mode: 'image-to-video',
          model: 'minimax/h3-fast/reference-to-video',
          prompt: 'walk',
        }),
        expectedCode: 'video_ref_missing_image',
      },
      {
        name: 'video first-last-frame missing both frames',
        node: makeNode('case-vid-flf-0', 'video', { mode: 'first-last-frame', prompt: 'move' }),
        expectedCode: 'video_flf_missing_frames',
      },
      {
        name: 'video first-last-frame missing last frame (only 1 first frame connected)',
        node: makeNode('case-vid-flf-no-end', 'video', { mode: 'first-last-frame', prompt: 'move' }),
        extraNodes: [readyUpstreamImgA],
        edges: [{ id: 'e-flf-1', source: readyUpstreamImgA.id, target: 'case-vid-flf-no-end' }],
        expectedCode: 'video_flf_missing_last_frame',
      },
      {
        name: 'video first-last-frame missing first frame (only 1 end_frame attached)',
        node: makeNode('case-vid-flf-no-start', 'video', {
          mode: 'first-last-frame',
          prompt: 'move',
          inputAssets: [imgAssetB],
        }),
        expectedCode: 'video_flf_missing_first_frame',
      },
      {
        name: 'video first-last-frame duplicated same frame in upstream + inputAssets',
        node: makeNode('case-vid-flf-dup', 'video', {
          mode: 'first-last-frame',
          inputAssets: [{ ...imgAssetA, role: 'reference' }],
        }),
        extraNodes: [readyUpstreamImgA],
        edges: [{ id: 'e-flf-dup', source: readyUpstreamImgA.id, target: 'case-vid-flf-dup' }],
        expectedCode: 'video_flf_missing_last_frame',
      },
      {
        name: 'OPEND-7117 rejects an explicit reference alongside the HappyWan first frame',
        node: makeNode('mixed', 'video', { mode: 'image-to-video', model: 'opendesign:happywan' }),
        extraNodes: [readyUpstreamImgA, readyUpstreamImgB],
        edges: [
          { id: 'frame', source: readyUpstreamImgA.id, target: 'mixed', targetHandle: 'first_frame' },
          { id: 'ref', source: readyUpstreamImgB.id, target: 'mixed', targetHandle: 'ref_image' },
        ],
        expectedCode: 'video_frame_reference_conflict',
      },
      {
        name: 'video reference-to-video missing reference image',
        node: makeNode('case-vid-ref2v', 'video', { mode: 'reference-to-video', prompt: 'walk' }),
        expectedCode: 'video_ref_missing_image',
      },
      {
        name: 'video video-extend missing source video',
        node: makeNode('case-vid-extend', 'video', { mode: 'video-extend', prompt: 'continue' }),
        expectedCode: 'video_extend_missing_video',
      },
      {
        name: 'video upscale missing source video',
        node: makeNode('case-vid-upscale', 'video', { mode: 'upscale' }),
        expectedCode: 'video_upscale_missing_video',
      },
      {
        name: 'video video-to-video missing source video',
        node: makeNode('case-vid-v2v', 'video', { mode: 'video-to-video', prompt: 'restyle' }),
        expectedCode: 'video_v2v_missing_video',
      },
      {
        name: 'video lipsync missing video & audio',
        node: makeNode('case-vid-lip-both', 'video', { mode: 'lipsync' }),
        expectedCode: 'video_lipsync_missing_video_and_audio',
      },
      {
        name: 'video lipsync missing audio only',
        node: makeNode('case-vid-lip-aud', 'video', { mode: 'lipsync' }),
        extraNodes: [readyUpstreamVid],
        edges: [{ id: 'e-lip-v', source: readyUpstreamVid.id, target: 'case-vid-lip-aud' }],
        expectedCode: 'video_lipsync_missing_audio',
      },
      {
        name: 'video lipsync missing video only',
        node: makeNode('case-vid-lip-vid', 'video', { mode: 'lipsync' }),
        extraNodes: [readyUpstreamAud],
        edges: [{ id: 'e-lip-a', source: readyUpstreamAud.id, target: 'case-vid-lip-vid' }],
        expectedCode: 'video_lipsync_missing_video',
      },
      {
        name: 'audio text-to-speech blank dialogue & prompt (with visual presets ignored)',
        node: makeNode('case-aud-tts', 'audio', {
          mode: 'text-to-speech',
          prompt: '',
          dialogueText: '   ',
          presets: { styleId: 'style-cyber-changan' },
        }),
        expectedCode: 'audio_tts_missing_text',
      },
      {
        name: 'audio sfx blank prompt (even if stale dialogueText exists)',
        node: makeNode('case-aud-sfx', 'audio', {
          mode: 'sfx',
          prompt: '   ',
          dialogueText: 'stale tts line',
        }),
        expectedCode: 'audio_sfx_missing_prompt',
      },
      {
        name: 'audio bgm blank prompt',
        node: makeNode('case-aud-bgm', 'audio', {
          mode: 'bgm',
          prompt: '   ',
        }),
        expectedCode: 'audio_bgm_missing_prompt',
      },
      {
        name: 'editor missing upstream media',
        node: makeNode('case-editor', 'editor', {}),
        expectedCode: 'editor_missing_media',
      },
    ];

    const baselineUsage = await computeUsageAnalytics(store);

    for (const tc of invalidCases) {
      await store.updateCanvas(project.id, canvas.id, {
        nodes: [...(tc.extraNodes ?? []), tc.node],
        edges: tc.edges ?? [],
        consistencyLock: tc.lock ?? { locked: false, characterIds: [] },
      });

      await assert.rejects(
        () => executor.runNode(project.id, canvas.id, tc.node.id),
        (err: unknown) => {
          assert.ok(err instanceof NodeValidationError, `${tc.name}: expected NodeValidationError, got ${String(err)}`);
          assert.equal(err.code, tc.expectedCode, `${tc.name}: unexpected validation code`);
          assert.equal(err.statusCode, 400);
          return true;
        },
      );

      assert.equal(providerCalls, 0, `${tc.name}: provider must not be called`);
      assert.equal(executor.listJobs(project.id).length, 0, `${tc.name}: must not create any job`);
      const latestCanvas = await store.getCanvas(project.id, canvas.id);
      const savedNode = latestCanvas.nodes.find((n) => n.id === tc.node.id)!;
      assert.equal(savedNode.data.status, 'idle', `${tc.name}: node status must stay idle`);
      assert.equal(savedNode.data.outputText, undefined, `${tc.name}: must not write outputText`);
    }

    const usageAfterBlocked = await computeUsageAnalytics(store);
    assert.equal(usageAfterBlocked.totalGenerations, baselineUsage.totalGenerations);
    assert.equal(usageAfterBlocked.totalCostUsd, baselineUsage.totalCostUsd);

    // Workflow batch preflight: broken FLF workflow (only 1 upstream image node) must fail BEFORE running upstream image node or creating workflow job
    const wfImg = makeNode('wf-img-1', 'image', { mode: 'text-to-image', prompt: 'neon rooftop' });
    const wfFlf = makeNode('wf-vid-flf', 'video', { mode: 'first-last-frame', prompt: '' });
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [wfImg, wfFlf],
      edges: [{ id: 'e-wf-1', source: wfImg.id, target: wfFlf.id }],
    });
    await assert.rejects(
      () => executor.runWorkflow(project.id, canvas.id, { all: true }),
      (err: unknown) => err instanceof NodeValidationError && err.code === 'video_flf_missing_last_frame',
    );
    assert.equal(providerCalls, 0, 'broken workflow must fail before calling upstream nodes');
    assert.equal(executor.listJobs(project.id).length, 0, 'broken workflow must not create a workflow job');

    // Now verify valid upstream-only (empty optional local inputs) execution across ALL modalities!
    const validCases: Array<{
      name: string;
      node: CanvasNode;
      extraNodes: CanvasNode[];
      edges: CanvasDocument['edges'];
      expectedProviderIncrement: number;
      verify?: (node: CanvasNode) => void;
    }> = [
      {
        name: 'text without model succeeds via upstream text',
        node: makeNode('ok-text', 'text', { prompt: '' }),
        extraNodes: [readyUpstreamTxt],
        edges: [{ id: 'e1', source: readyUpstreamTxt.id, target: 'ok-text' }],
        expectedProviderIncrement: 0,
        verify: (n) => assert.equal(n.data.outputText, '暴雨夜霓虹街头追逐'),
      },
      {
        name: 'script manual mode succeeds with existing scriptShots',
        node: makeNode('ok-script-manual', 'script', {
          mode: 'manual',
          prompt: '',
          scriptShots: [{ id: 's1', index: 1, title: 'S1', scene: 'Intro', visualPrompt: 'intro', durationSec: 4 }],
        }),
        extraNodes: [],
        edges: [],
        expectedProviderIncrement: 0,
      },
      {
        name: 'director succeeds via upstream text with empty local prompt',
        node: makeNode('ok-director', 'director', { prompt: '', autoCreateWorkflow: false }),
        extraNodes: [readyUpstreamTxt],
        edges: [{ id: 'e1', source: readyUpstreamTxt.id, target: 'ok-director' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'image text-to-image succeeds via upstream text with empty local prompt',
        node: makeNode('ok-img-t2i', 'image', { mode: 'text-to-image', prompt: '' }),
        extraNodes: [readyUpstreamTxt],
        edges: [{ id: 'e1', source: readyUpstreamTxt.id, target: 'ok-img-t2i' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'image image-to-image succeeds via upstream image with empty local prompt',
        node: makeNode('ok-img-i2i', 'image', { mode: 'image-to-image', prompt: '' }),
        extraNodes: [readyUpstreamImgA],
        edges: [{ id: 'e1', source: readyUpstreamImgA.id, target: 'ok-img-i2i' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'image image-to-image succeeds via local inputAssets only',
        node: makeNode('ok-img-i2i-local', 'image', {
          mode: 'image-to-image',
          prompt: '',
          inputAssets: [imgAssetA],
        }),
        extraNodes: [],
        edges: [],
        expectedProviderIncrement: 1,
      },
      {
        name: 'image upscale succeeds via upstream image with empty local prompt',
        node: makeNode('ok-img-up', 'image', { mode: 'upscale', prompt: '' }),
        extraNodes: [readyUpstreamImgA],
        edges: [{ id: 'e1', source: readyUpstreamImgA.id, target: 'ok-img-up' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'image upscale model succeeds even with stale default text-to-image mode when source image exists',
        node: makeNode('ok-img-up-stale', 'image', {
          mode: 'text-to-image',
          model: 'atlascloud/image-upscaler',
          prompt: '',
        }),
        extraNodes: [readyUpstreamImgA],
        edges: [{ id: 'e1', source: readyUpstreamImgA.id, target: 'ok-img-up-stale' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'video dedicated text-to-video model succeeds even with stale default image-to-video mode',
        node: makeNode('ok-vid-t2v-stale', 'video', {
          mode: 'image-to-video',
          model: 'minimax/h3-developer/text-to-video',
          prompt: 'neon city aerial',
        }),
        extraNodes: [],
        edges: [],
        expectedProviderIncrement: 1,
      },
      {
        name: 'video lipsync model succeeds even with stale default image-to-video mode when video + audio exist',
        node: makeNode('ok-vid-lip-stale', 'video', {
          mode: 'image-to-video',
          model: 'veed/lipsync',
        }),
        extraNodes: [readyUpstreamVid, readyUpstreamAud],
        edges: [
          { id: 'e1', source: readyUpstreamVid.id, target: 'ok-vid-lip-stale' },
          { id: 'e2', source: readyUpstreamAud.id, target: 'ok-vid-lip-stale' },
        ],
        expectedProviderIncrement: 1,
      },
      {
        name: 'video text-to-video succeeds via upstream text with empty local prompt',
        node: makeNode('ok-vid-t2v', 'video', { mode: 'text-to-video', prompt: '' }),
        extraNodes: [readyUpstreamTxt],
        edges: [{ id: 'e1', source: readyUpstreamTxt.id, target: 'ok-vid-t2v' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'video image-to-video succeeds via upstream image with empty local prompt',
        node: makeNode('ok-vid-i2v', 'video', { mode: 'image-to-video', prompt: '' }),
        extraNodes: [readyUpstreamImgA],
        edges: [{ id: 'e1', source: readyUpstreamImgA.id, target: 'ok-vid-i2v' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'video image-to-video succeeds via local inputAssets only',
        node: makeNode('ok-vid-i2v-local', 'video', {
          mode: 'image-to-video',
          prompt: '',
          inputAssets: [imgAssetA],
        }),
        extraNodes: [],
        edges: [],
        expectedProviderIncrement: 1,
      },
      {
        name: 'video first-last-frame succeeds via 2 upstream images with empty local prompt',
        node: makeNode('ok-vid-flf', 'video', { mode: 'first-last-frame', prompt: '' }),
        extraNodes: [readyUpstreamImgA, readyUpstreamImgB],
        edges: [
          { id: 'e1', source: readyUpstreamImgA.id, target: 'ok-vid-flf' },
          { id: 'e2', source: readyUpstreamImgB.id, target: 'ok-vid-flf' },
        ],
        expectedProviderIncrement: 1,
        verify: () => {
          const lastCall = calls.at(-1)!;
          assert.ok(lastCall.payload.firstFramePath);
          assert.ok(lastCall.payload.lastFramePath);
          assert.notEqual(lastCall.payload.firstFramePath, lastCall.payload.lastFramePath);
        },
      },
      {
        name: 'video first-last-frame succeeds via local inputAssets [first_frame, end_frame]',
        node: makeNode('ok-vid-flf-local', 'video', {
          mode: 'first-last-frame',
          prompt: '',
          inputAssets: [imgAssetA, imgAssetB],
        }),
        extraNodes: [],
        edges: [],
        expectedProviderIncrement: 1,
      },
      {
        name: 'OPEND-7114 keeps legacy and local images as references even with stale asset roles',
        node: makeNode('refs', 'video', {
          mode: 'reference_to_video', model: 'opendesign:magi-2', inputAssets: [imgAssetB, imgAssetA],
        }),
        extraNodes: [readyUpstreamImgA],
        edges: [{ id: 'image', source: readyUpstreamImgA.id, target: 'refs' }],
        expectedProviderIncrement: 1,
        verify: () => {
          const input = calls.at(-1)!.payload;
          assert.equal(input.firstFramePath, undefined);
          assert.equal(input.lastFramePath, undefined);
          assert.equal((input.referenceImagePaths as string[]).length, 2);
        },
      },
      {
        name: 'video reference-to-video succeeds via upstream image with empty local prompt',
        node: makeNode('ok-vid-ref', 'video', { mode: 'reference-to-video', prompt: '' }),
        extraNodes: [readyUpstreamImgA],
        edges: [{ id: 'e1', source: readyUpstreamImgA.id, target: 'ok-vid-ref' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'video curated reference-only model succeeds even with stale image-to-video mode when wired to ref_image port',
        node: makeNode('ok-vid-ref-stale-mode', 'video', {
          mode: 'image-to-video',
          model: 'minimax/h3-fast/reference-to-video',
          prompt: 'character walking',
        }),
        extraNodes: [readyUpstreamImgA],
        edges: [{ id: 'e1', source: readyUpstreamImgA.id, target: 'ok-vid-ref-stale-mode', targetHandle: 'ref_image' }],
        expectedProviderIncrement: 1,
        verify: () => {
          const lastCall = calls.at(-1)!;
          assert.equal(lastCall.payload.firstFramePath, undefined);
          assert.ok((lastCall.payload.referenceImagePaths as string[]).length >= 1);
        },
      },
      {
        name: 'video video-extend succeeds via upstream video with empty local prompt',
        node: makeNode('ok-vid-ext', 'video', { mode: 'video-extend', prompt: '' }),
        extraNodes: [readyUpstreamVid],
        edges: [{ id: 'e1', source: readyUpstreamVid.id, target: 'ok-vid-ext' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'video upscale succeeds via upstream video with empty local prompt',
        node: makeNode('ok-vid-up', 'video', { mode: 'upscale', prompt: '' }),
        extraNodes: [readyUpstreamVid],
        edges: [{ id: 'e1', source: readyUpstreamVid.id, target: 'ok-vid-up' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'video video-to-video succeeds via upstream video with empty local prompt',
        node: makeNode('ok-vid-v2v', 'video', { mode: 'video-to-video', prompt: '' }),
        extraNodes: [readyUpstreamVid],
        edges: [{ id: 'e1', source: readyUpstreamVid.id, target: 'ok-vid-v2v' }],
        expectedProviderIncrement: 1,
      },
      {
        name: 'video lipsync succeeds via upstream video + audio with empty local prompt',
        node: makeNode('ok-vid-lip', 'video', { mode: 'lipsync', prompt: '' }),
        extraNodes: [readyUpstreamVid, readyUpstreamAud],
        edges: [
          { id: 'e1', source: readyUpstreamVid.id, target: 'ok-vid-lip' },
          { id: 'e2', source: readyUpstreamAud.id, target: 'ok-vid-lip' },
        ],
        expectedProviderIncrement: 1,
      },
      {
        name: 'audio tts succeeds via upstream text with empty local dialogueText & prompt',
        node: makeNode('ok-aud-tts', 'audio', { mode: 'text-to-speech', dialogueText: '', prompt: '' }),
        extraNodes: [readyUpstreamTxt],
        edges: [{ id: 'e1', source: readyUpstreamTxt.id, target: 'ok-aud-tts' }],
        expectedProviderIncrement: 1,
        verify: () => {
          assert.equal(calls.at(-1)?.payload.text, '暴雨夜霓虹街头追逐');
        },
      },
      {
        name: 'audio tts succeeds via local dialogueText only',
        node: makeNode('ok-aud-tts-dialogue', 'audio', {
          mode: 'text-to-speech',
          dialogueText: '雨夜归人，勿忘初心。',
          prompt: '',
        }),
        extraNodes: [],
        edges: [],
        expectedProviderIncrement: 1,
        verify: () => {
          assert.equal(calls.at(-1)?.payload.text, '雨夜归人，勿忘初心。');
        },
      },
      {
        name: 'audio tts succeeds via local prompt only',
        node: makeNode('ok-aud-tts-prompt', 'audio', {
          mode: 'text-to-speech',
          dialogueText: '',
          prompt: '风起长安。',
        }),
        extraNodes: [],
        edges: [],
        expectedProviderIncrement: 1,
        verify: () => {
          assert.equal(calls.at(-1)?.payload.text, '风起长安。');
        },
      },
      {
        name: 'audio sfx succeeds via upstream text with empty local prompt',
        node: makeNode('ok-aud-sfx', 'audio', { mode: 'sfx', prompt: '' }),
        extraNodes: [readyUpstreamTxt],
        edges: [{ id: 'e1', source: readyUpstreamTxt.id, target: 'ok-aud-sfx' }],
        expectedProviderIncrement: 1,
        verify: (n) => {
          assert.equal(n.data.outputAssets?.[0]?.role, 'sfx');
        },
      },
      {
        name: 'audio bgm succeeds via upstream text with empty local prompt',
        node: makeNode('ok-aud-bgm', 'audio', { mode: 'bgm', prompt: '' }),
        extraNodes: [readyUpstreamTxt],
        edges: [{ id: 'e1', source: readyUpstreamTxt.id, target: 'ok-aud-bgm' }],
        expectedProviderIncrement: 1,
        verify: (n) => {
          assert.equal(n.data.outputAssets?.[0]?.role, 'bgm');
        },
      },
    ];

    for (const tc of validCases) {
      await store.updateCanvas(project.id, canvas.id, {
        nodes: [...tc.extraNodes, tc.node],
        edges: tc.edges,
        consistencyLock: { locked: false, characterIds: [] },
      });
      const beforeCalls: number = providerCalls;
      const result = await executor.runNode(project.id, canvas.id, tc.node.id);
      assert.equal(result.node.data.status, 'completed', `${tc.name}: expected completed`);
      assert.equal(
        providerCalls - beforeCalls,
        tc.expectedProviderIncrement,
        `${tc.name}: expected ${tc.expectedProviderIncrement} provider call(s)`,
      );
      tc.verify?.(result.node);
    }

    const actor = makeNode('actor', 'image', { mode: 'text-to-image', prompt: 'actor' });
    const shot = makeNode('shot', 'image', { mode: 'text-to-image', prompt: 'shot' });
    const happy = makeNode('happy', 'video', { mode: 'image-to-video', model: 'happywan' });
    await store.updateProject(project.id, {
      entities: [{ id: 'actor-lock', name: 'Actor', kind: 'character', description: '', visualPrompt: '', refNodeId: actor.id }],
    });
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [actor, shot, happy],
      edges: [{ id: 'first', source: shot.id, target: happy.id }],
      consistencyLock: { locked: true, characterIds: ['actor-lock'] },
    });
    const beforeMixed = providerCalls;
    await assert.rejects(() => executor.runWorkflow(project.id, canvas.id, { all: true }), /HappyWan.*参考图/);
    const localFrame = makeNode('local-frame', 'video', { ...happy.data, inputAssets: [imgAssetA] });
    await store.updateCanvas(project.id, canvas.id, { nodes: [actor, localFrame], edges: [] });
    await assert.rejects(() => executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 1 }), /HappyWan.*参考图/);
    assert.equal(providerCalls, beforeMixed);
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [actor, happy],
      edges: [{ id: 'first', source: actor.id, target: happy.id }],
    });
    for (const run of ['initial run', 'rerun with historical images']) {
      const result = await executor.runWorkflow(project.id, canvas.id, { all: true });
      assert.equal(result.job.status, 'completed', run);
    }

    // Valid multi-step workflow executes end-to-end when upstream provides outputs dynamically
    const dagTxt = makeNode('dag-txt', 'text', { prompt: '雨夜长安城门' });
    const dagImg = makeNode('dag-img', 'image', { mode: 'text-to-image', prompt: '' });
    const dagVid = makeNode('dag-vid', 'video', { mode: 'image-to-video', prompt: '' });
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [dagTxt, dagImg, dagVid],
      edges: [
        { id: 'd1', source: dagTxt.id, target: dagImg.id },
        { id: 'd2', source: dagImg.id, target: dagVid.id },
      ],
    });
    const beforeWf: number = providerCalls;
    const wfResult = await executor.runWorkflow(project.id, canvas.id, { all: true });
    assert.equal(wfResult.job.status, 'completed');
    assert.equal(providerCalls - beforeWf, 2); // text (no model passthrough) + image + video

    // stopOnError: false skips invalid sibling without calling provider on it while executing valid sibling
    const validSibling = makeNode('sib-ok', 'image', { mode: 'text-to-image', prompt: 'moonlit bridge' });
    const invalidSibling = makeNode('sib-bad', 'image', { mode: 'image-to-image', prompt: 'no source' });
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [validSibling, invalidSibling],
      edges: [],
    });
    const beforePartial: number = providerCalls;
    const partialRes = await executor.runWorkflow(project.id, canvas.id, { all: true, stopOnError: false });
    assert.equal(providerCalls - beforePartial, 1);
    assert.equal(partialRes.canvas.nodes.find((n) => n.id === 'sib-ok')?.data.status, 'completed');
    assert.equal(partialRes.canvas.nodes.find((n) => n.id === 'sib-bad')?.data.status, 'idle');

    // Re-running a workflow where upstream nodes carry stale deleted or duplicated outputAssets must pass preflight
    const staleImg = makeNode('stale-img', 'image', {
      mode: 'text-to-image',
      prompt: 'regenerate frame',
      status: 'completed',
      outputAssets: [deletedRef],
    });
    const downstreamI2V = makeNode('stale-i2v', 'video', { mode: 'image-to-video', prompt: '' });
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [staleImg, downstreamI2V],
      edges: [{ id: 'e-stale', source: staleImg.id, target: downstreamI2V.id }],
    });
    const beforeStaleWf: number = providerCalls;
    const staleWfRes = await executor.runWorkflow(project.id, canvas.id, { all: true });
    assert.equal(staleWfRes.job.status, 'completed');
    assert.equal(providerCalls - beforeStaleWf, 2);

    const dupImgA = makeNode('dup-wf-a', 'image', {
      mode: 'text-to-image',
      prompt: 'start frame',
      status: 'completed',
      outputAssets: [imgAssetA],
    }, { x: 0, y: 0 });
    const dupImgB = makeNode('dup-wf-b', 'image', {
      mode: 'text-to-image',
      prompt: 'end frame',
      status: 'completed',
      outputAssets: [imgAssetA],
    }, { x: 0, y: 120 });
    const dupWfFlf = makeNode('dup-wf-flf', 'video', { mode: 'first-last-frame', prompt: '' }, { x: 300, y: 60 });
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [dupImgA, dupImgB, dupWfFlf],
      edges: [
        { id: 'e-dup-1', source: dupImgA.id, target: dupWfFlf.id },
        { id: 'e-dup-2', source: dupImgB.id, target: dupWfFlf.id },
      ],
    });
    const beforeDupWf: number = providerCalls;
    const dupWfRes = await executor.runWorkflow(project.id, canvas.id, { all: true });
    assert.equal(dupWfRes.job.status, 'completed');
    assert.equal(providerCalls - beforeDupWf, 3);
  });

  it('HTTP API & MCP block all TV-60 invalid nodes across modalities before resolveModel in BOTH keyless and keyed environments with zero usage delta', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-7110-http-mcp-'));
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
    });
    t.after(async () => {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    });

    const { project, canvas } = await handle.store.createProject({ name: 'TV-60 HTTP & MCP Probe' });
    const imgAssetA = await handle.store.saveAssetBuffer(project.id, {
      buffer: makeValidPng(12, 34, 56),
      filename: 'only-first.png',
      kind: 'image',
      role: 'first_frame',
    });

    const upImgOnly = makeNode('up-only-first', 'image', {
      status: 'completed',
      outputAssets: [imgAssetA],
    });

    const probeCases: Array<{ node: CanvasNode; expectedReason: string }> = [
      { node: makeNode('TextEmpty', 'text', { prompt: '   ' }), expectedReason: 'text_missing_input' },
      { node: makeNode('ScriptEmpty', 'script', { prompt: '  ' }), expectedReason: 'script_missing_input' },
      { node: makeNode('DirectorEmpty', 'director', { prompt: '  ' }), expectedReason: 'director_missing_input' },
      { node: makeNode('ImgT2IEmpty', 'image', { mode: 'text-to-image', prompt: '   ' }), expectedReason: 'image_t2i_missing_prompt' },
      { node: makeNode('ImgI2INoSrc', 'image', { mode: 'image-to-image', prompt: 'make blue' }), expectedReason: 'image_i2i_missing_source' },
      { node: makeNode('ImgUpscaleNoSrc', 'image', { mode: 'upscale', prompt: 'upscale' }), expectedReason: 'image_upscale_missing_source' },
      { node: makeNode('VidT2VEmpty', 'video', { mode: 'text-to-video', prompt: '   ' }), expectedReason: 'video_t2v_missing_prompt' },
      { node: makeNode('VidI2VNoImg', 'video', { mode: 'image-to-video', prompt: 'pan right' }), expectedReason: 'video_i2v_missing_first_frame' },
      { node: makeNode('VidFLFNoFrames', 'video', { mode: 'first-last-frame', prompt: 'move' }), expectedReason: 'video_flf_missing_frames' },
      { node: makeNode('VidFLFMissingEnd', 'video', { mode: 'first-last-frame', prompt: 'move' }), expectedReason: 'video_flf_missing_last_frame' },
      { node: makeNode('VidRefNoRef', 'video', { mode: 'reference-to-video', prompt: 'walk' }), expectedReason: 'video_ref_missing_image' },
      { node: makeNode('VidExtendNoVid', 'video', { mode: 'video-extend', prompt: 'continue' }), expectedReason: 'video_extend_missing_video' },
      { node: makeNode('VidUpscaleNoVid', 'video', { mode: 'upscale' }), expectedReason: 'video_upscale_missing_video' },
      { node: makeNode('VidV2VNoVid', 'video', { mode: 'video-to-video', prompt: 'restyle' }), expectedReason: 'video_v2v_missing_video' },
      { node: makeNode('VidLipsyncNoMedia', 'video', { mode: 'lipsync' }), expectedReason: 'video_lipsync_missing_video_and_audio' },
      { node: makeNode('AudTTSEmpty', 'audio', { mode: 'text-to-speech', prompt: '', dialogueText: '   ' }), expectedReason: 'audio_tts_missing_text' },
      { node: makeNode('AudSFXEmpty', 'audio', { mode: 'sfx', prompt: '   ' }), expectedReason: 'audio_sfx_missing_prompt' },
      { node: makeNode('AudBGMEmpty', 'audio', { mode: 'bgm', prompt: '   ' }), expectedReason: 'audio_bgm_missing_prompt' },
      { node: makeNode('EditorNoMedia', 'editor', {}), expectedReason: 'editor_missing_media' },
    ];

    await handle.store.updateCanvas(project.id, canvas.id, {
      nodes: [upImgOnly, ...probeCases.map((c) => c.node)],
      edges: [{ id: 'e-flf-only-first', source: upImgOnly.id, target: 'VidFLFMissingEnd' }],
    });

    const usageBeforeRes = await handle.app.request('/api/analytics/usage');
    assert.equal(usageBeforeRes.status, 200);
    const usageBefore = ((await usageBeforeRes.json()) as { summary: UsageAnalyticsSummary }).summary;

    const assertAllBlocked = async (envLabel: string) => {
      let resolveModelCalls = 0;
      const origResolve = handle.providers.resolveModel.bind(handle.providers);
      const mockResolve = t.mock.method(
        handle.providers,
        'resolveModel',
        async (...args: Parameters<typeof origResolve>) => {
          resolveModelCalls += 1;
          return origResolve(...args);
        },
      );

      try {
        for (const { node, expectedReason } of probeCases) {
          // 1. HTTP runNode endpoint
          const httpRes = await handle.app.request(
            `/api/projects/${project.id}/canvases/${canvas.id}/nodes/${node.id}/run?wait=1`,
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
          );
          assert.equal(httpRes.status, 400, `[${envLabel}] HTTP ${node.id} must return 400`);
          const httpBody = (await httpRes.json()) as { error?: string; code?: string; reason?: string };
          assert.equal(httpBody.code, 'node_validation_error', `[${envLabel}] HTTP ${node.id} must return node_validation_error`);
          assert.equal(httpBody.reason, expectedReason, `[${envLabel}] HTTP ${node.id} reason mismatch`);
          assert.ok(httpBody.error && !httpBody.error.includes('API key'), `[${envLabel}] HTTP ${node.id} leaked key error: ${httpBody.error}`);

          // 2. MCP opentv_run_node tool
          const mcpRes = await callOpenTvMcpTool(
            'opentv_run_node',
            { projectId: project.id, canvasId: canvas.id, nodeId: node.id },
            {
              projectStore: handle.store,
              providers: handle.providers,
              executor: handle.executor,
              templateStore: handle.templateStore,
              transport: 'http',
            },
          );
          assert.equal(mcpRes.isError, true, `[${envLabel}] MCP ${node.id} must fail`);
          const structured = mcpRes.structuredContent as { error?: string; code?: string; reason?: string } | undefined;
          assert.equal(structured?.code, 'node_validation_error', `[${envLabel}] MCP ${node.id} must report node_validation_error`);
          assert.equal(structured?.reason, expectedReason, `[${envLabel}] MCP ${node.id} reason mismatch`);
          assert.ok(
            structured?.error && !structured.error.includes('API key'),
            `[${envLabel}] MCP ${node.id} leaked key error: ${structured?.error}`,
          );
        }

        // 3. HTTP runWorkflow + MCP opentv_run_workflow on invalid subset
        const wfHttpRes = await handle.app.request(
          `/api/projects/${project.id}/canvases/${canvas.id}/run?wait=1`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nodeIds: ['ImgI2INoSrc', 'VidFLFMissingEnd', 'AudTTSEmpty'] }),
          },
        );
        assert.equal(wfHttpRes.status, 400, `[${envLabel}] HTTP runWorkflow must return 400`);
        const wfHttpBody = (await wfHttpRes.json()) as { code?: string };
        assert.equal(wfHttpBody.code, 'node_validation_error');

        const wfMcpRes = await callOpenTvMcpTool(
          'opentv_run_workflow',
          { projectId: project.id, canvasId: canvas.id, nodeIds: ['ImgI2INoSrc'] },
          {
            projectStore: handle.store,
            providers: handle.providers,
            executor: handle.executor,
            templateStore: handle.templateStore,
            transport: 'http',
          },
        );
        assert.equal(wfMcpRes.isError, true);
        assert.equal(
          (wfMcpRes.structuredContent as { code?: string } | undefined)?.code,
          'node_validation_error',
        );

        assert.equal(resolveModelCalls, 0, `[${envLabel}] resolveModel must never be called`);
        assert.equal(handle.executor.listJobs(project.id).length, 0, `[${envLabel}] zero jobs created`);

        const usageAfterRes = await handle.app.request('/api/analytics/usage');
        const usageAfter = ((await usageAfterRes.json()) as { summary: UsageAnalyticsSummary }).summary;
        assert.equal(usageAfter.totalGenerations, usageBefore.totalGenerations, `[${envLabel}] usage generations delta must be 0`);
        assert.equal(usageAfter.totalCostUsd, usageBefore.totalCostUsd, `[${envLabel}] usage cost delta must be 0`);
      } finally {
        mockResolve.mock.restore();
      }
    };

    // Pass 1: Keyless environment (AtlasCloud without API key)
    await handle.providers.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: '' });
    await assertAllBlocked('keyless');

    // Pass 2: Keyed environment (AtlasCloud configured with a dummy key — must STILL be blocked before resolveModel / network!)
    await handle.providers.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: 'test-fake-key-never-called' });
    await assertAllBlocked('keyed');

    // Pass 3: Supplying valid upstream text to TextEmpty (no model) passes and succeeds via HTTP,
    // and passing whitespace override on HTTP still blocks before job creation
    const srcText = makeNode('ValidTextSrc', 'text', { status: 'completed', outputText: '有效上游台词' });
    const latest = await handle.store.getCanvas(project.id, canvas.id);
    await handle.store.updateCanvas(project.id, canvas.id, {
      nodes: [...latest.nodes, srcText],
      edges: [...latest.edges, { id: 'e-valid-text', source: srcText.id, target: 'TextEmpty' }],
    });
    const okRes = await handle.app.request(
      `/api/projects/${project.id}/canvases/${canvas.id}/nodes/TextEmpty/run?wait=1`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { node: CanvasNode };
    assert.equal(okBody.node.data.status, 'completed');
    assert.equal(okBody.node.data.outputText, '有效上游台词');

    // Overrides with whitespace prompt on an otherwise valid standalone node must be blocked
    const overrideBlockRes = await handle.app.request(
      `/api/projects/${project.id}/canvases/${canvas.id}/nodes/ValidTextSrc/run?wait=1`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: '   ' }) },
    );
    assert.equal(overrideBlockRes.status, 400);
    assert.equal(((await overrideBlockRes.json()) as { reason?: string }).reason, 'text_missing_input');
  });
});

it('TV-60 rejects a source image on a text-only image endpoint before any upstream work', () => {
  const first = makeNode('first', 'image', { prompt: 'portrait' });
  const source = makeAssetRef('src', 'image', 'assets/images/src.png');
  for (const mode of ['text-to-image', 'image-to-image']) {
    const target = makeNode('ref', 'image', {
      model: 'google/nano-banana-3/text-to-image', providerId: 'atlascloud',
      mode, prompt: 'red coat', inputAssets: [source],
    });
    const canvas = makeCanvas([first, target]);
    assert.equal(validateCanvasNodeInputs(canvas, target)?.code, 'image_reference_model_conflict');
    assert.equal(validateCanvasWorkflowInputs(canvas)?.nodeId, 'ref');
    assert.equal(validateCanvasNodeInputs(canvas, target, {
      overrides: { model: 'google/nano-banana-3/edit', mode: 'image-to-image' },
    }), null);
    assert.equal(target.data.model, 'google/nano-banana-3/text-to-image');
  }
});

describe('#223 AtlasCloud reference routing', () => {
  const preset = 'google/nano-banana-3/text-to-image';
  const edit = 'google/nano-banana-3/edit';
  async function setup(t: TestContext) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-refs-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Locked character' });
    const png = makeValidPng(10, 20, 30);
    const source = await store.saveAssetBuffer(project.id, { buffer: png, filename: 'hero.png', kind: 'image' });
    const service = new ProviderService(path.join(root, 'config.json'));
    await service.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: 'offline', baseUrl: 'https://atlas.invalid' });
    const submissions: Record<string, unknown>[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/models')) return Response.json({ data: [preset, edit].map(model => ({ model, type: 'image' })) });
      if (String(url).includes('/schema/')) return new Response(null, { status: 503 });
      assert.ok(String(url).endsWith('/generateImage'));
      submissions.push(JSON.parse(String(init?.body)));
      return Response.json({ data: { id: 'test', status: 'completed', outputs: ['data:image/png;base64,' + png.toString('base64')] } });
    });
    const adapter = createWorkflowProviderAdapter(service);
    return { store, project, canvas, source, submissions, executor: new WorkflowExecutor(store, adapter) };
  }

  it('keeps locked prompts on text-only images and sends the locked image to an edit endpoint', async t => {
    const { store, project, canvas, source, submissions, executor } = await setup(t);
    await store.updateProject(project.id, { entities: [
      { id: 'hero', kind: 'character', name: 'Hero', description: 'Lead', visualPrompt: 'blue coat', refAssetPath: source.relativePath },
    ] });
    const target = makeNode('target', 'image', { model: preset, prompt: 'snow', providerId: 'atlascloud' });
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [target], edges: [], consistencyLock: { locked: true, characterIds: ['hero'], stylePrompt: 'ink' },
    });
    await executor.runNode(project.id, canvas.id, target.id);
    assert.match(String(submissions[0].prompt), /blue coat/);
    assert.match(String(submissions[0].prompt), /ink/);
    assert.equal(submissions[0].reference_images, undefined);
    const direct = await store.saveAssetBuffer(project.id, { buffer: makeValidPng(60, 70, 80), filename: 'scene.png', kind: 'image' });
    await store.updateNode(project.id, canvas.id, target.id, { data: { model: edit, mode: 'image-to-image', inputAssets: [direct] } });
    await executor.runNode(project.id, canvas.id, target.id);
    assert.equal((submissions[1].reference_images as string[]).length, 2);
  });

  it('preflights the default endpoint before submitting a planned upstream image', async t => {
    const { store, project, canvas, submissions, executor } = await setup(t);
    const first = makeNode('first', 'image', { model: preset, prompt: 'hero' });
    const target = makeNode('target', 'image', { providerId: 'atlascloud', mode: 'text-to-image', prompt: 'snow' });
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [first, target], edges: [{ id: 'edge', source: first.id, target: target.id }],
    });
    await assert.rejects(executor.runWorkflow(project.id, canvas.id, { all: true }), { code: 'image_reference_model_conflict' });
    assert.equal(submissions.length, 0);
    assert.equal(executor.listJobs(project.id).length, 0);
  });
});
