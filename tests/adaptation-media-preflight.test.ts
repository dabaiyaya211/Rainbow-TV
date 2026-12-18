import { OpenDesignMediaError, VideoSubmissionUnknownError } from '../server/providers/opendesign.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { CanvasNode, ModelCatalogWarning, ModelDescriptor } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ModelUnavailableError, type ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';

function media(id: string, model: string, type: 'image' | 'video' | 'audio' = 'image'): CanvasNode {
  return { id, type, position: { x: 0, y: 0 }, data: { nodeType: type, label: id, status: 'idle', prompt: id, model } };
}

function catalog() {
  const requests: Record<string, unknown>[] = [];
  const models: ModelDescriptor[] = [];
  const warnings: ModelCatalogWarning[] = [];
  const service = {
    async recoverVideo() { throw new Error('unexpected recovery'); },
    listModels: async () => { throw new Error('must not use cached catalog'); },
    getAccountStatus: async () => ({ signedIn: true }),
    listModelsWithWarnings: async (args: Record<string, unknown>) => {
      requests.push(args);
      return { models, warnings };
    },
  } as unknown as ProviderService;
  return { preflight: createWorkflowProviderAdapter(service).preflightAdaptationMedia, models, warnings, requests };
}

test('adaptation refreshes OD once before submitting any upstream images, preserving successful takes and retry scope', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'otv-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { preflight, models, requests } = catalog();
  const stills = Array.from({ length: 8 }, (_, index) => media('i' + index, 'opendesign:old-image'));
  const video = media('v', 'opendesign:old-video', 'video');
  const { project, canvas } = await store.createProject({
    name: 'test', tags: ['adaptation'], initialNodes: [...stills, video],
    initialEdges: [{ id: 'edge', source: stills[0].id, target: video.id }],
  });
  let dispatches = 0;
  const providers: ProviderGatewayLike = {
    preflightAdaptationMedia: preflight,
    async generateImage(req) {
      dispatches++;
      return { model: req.model!, outputs: [{ buffer: Buffer.from('fake'), mimeType: 'image/png' }] };
    },
    async generateVideo() { throw new Error('unexpected'); },
    async generateText() { throw new Error('unexpected'); },
    async generateAudio() { throw new Error('unexpected'); },
  };
  const executor = new WorkflowExecutor(store, providers);
  const run = () => executor.runWorkflow(project.id, canvas.id, { all: true, expectedRevision: canvas.revision });
  await assert.rejects(run(), e => e instanceof ModelUnavailableError && /图片模型「old-image」.*模型与声音设置/.test(e.message));
  assert.equal(dispatches, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].refresh, true);
  assert.equal(requests[0].providerId, 'opendesign-account');
  models.push({ id: 'opendesign:old-image', modality: 'image' } as ModelDescriptor);
  await assert.rejects(run(), e => e instanceof ModelUnavailableError && /视频模型「old-video」/.test(e.message));
  assert.equal(dispatches, 0);
  const scratch = await executor.runWorkflow(project.id, canvas.id, { nodeIds: ['i0'] });
  assert.equal(scratch.job.status, 'completed');
  assert.equal(dispatches, 1);
  models.length = 0;
  await assert.rejects(executor.runWorkflow(project.id, canvas.id, { nodeIds: ['v'] }), /视频模型/);
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes[0].data.status, 'completed');
  assert.equal(dispatches, 1);
  const regular = await store.createProject({ name: 'regular', initialNodes: [stills[1]] });
  await executor.runWorkflow(regular.project.id, regular.canvas.id, { nodeIds: ['i1'] });
  assert.equal(dispatches, 2);
  assert.equal(requests.length, 4);
});

test('preflight respects provider pins, disabled models, catalog outages, aliases and cancellation', async () => {
  const { preflight, models, warnings, requests } = catalog();
  const audio = media('line', 'opendesign:voice', 'audio');
  const custom = media('custom', 'opendesign:custom');
  custom.data.providerId = 'my-provider';
  await preflight([custom, media('byok', 'my-image')]);
  assert.equal(requests.length, 0);
  models.push({ id: 'opendesign:voice-v2', modality: 'audio', aliases: ['opendesign:voice'], displayName: 'Voice', available: false } as ModelDescriptor);
  await assert.rejects(preflight([audio]), /配音模型「Voice」/);
  warnings.push({ providerId: 'opendesign-account', code: 'media_catalog_failed', message: 'HTTP 503' });
  await preflight([audio]);
  warnings.length = 0;
  models[0].available = true;
  await preflight([audio]);
  await assert.rejects(preflight([audio], AbortSignal.abort()), /aborted/i);
  assert.equal(requests.length, 3);
});

test('whole-canvas direct shooting skips detached image nodes even with a revision but honors explicit selections', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'otv-direct-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const editor: CanvasNode = {
    id: 'adapt-editor', type: 'editor', position: { x: 0, y: 0 },
    data: { nodeType: 'editor', label: 'edit', status: 'idle', adaptProduction: {
      imageModel: 'opendesign:gone', videoModel: 'opendesign:video', audioModel: '',
      directVideo: true, audioSyncMode: 'native', burnSubtitles: true,
    } },
  };
  const stills = ['adapt-char-1', 'adapt-scene-2', 'adapt-shot-1-img'].map(id => media(id, 'opendesign:gone'));
  const video = media('adapt-shot-1-vid', 'opendesign:video', 'video');
  const { project, canvas } = await store.createProject({
    name: 'test', tags: ['adaptation'], initialNodes: [...stills, video, editor],
    initialEdges: [{ id: 'cut', source: video.id, target: editor.id }],
  });
  const selected: string[][] = [];
  const executor = new WorkflowExecutor(store, {
    async preflightAdaptationMedia(nodes: CanvasNode[]) {
      selected.push(nodes.map(n => n.id));
      throw new Error('test scope');
    },
  } as unknown as ProviderGatewayLike);
  const scopes: Parameters<WorkflowExecutor['runWorkflow']>[2][] = [
    { all: true }, { all: true, expectedRevision: canvas.revision }, { nodeIds: [stills[0].id] },
  ];
  for (const opts of scopes) {
    await assert.rejects(executor.runWorkflow(project.id, canvas.id, opts), /test scope/);
  }
  assert.deepEqual(selected, [[video.id, editor.id], [video.id, editor.id], [stills[0].id]]);
});

test('an unavailable image service pauses a batch without submitting the remaining character sheets', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'otv-batch-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const stills = Array.from({ length: 8 }, (_, i) => media('adapt-char-' + i, 'opendesign:unhealthy'));
  const { project, canvas } = await store.createProject({
    name: 'batch', tags: ['adaptation'], initialNodes: stills,
  });
  let attempts = 0;
  const executor = new WorkflowExecutor(store, {
    async generateImage() { attempts++; throw new Error('OpenDesign task failed: {"code":"provider_error"}'); },
  } as unknown as ProviderGatewayLike);
  await assert.rejects(executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 3 }), /已暂停/);
  assert.equal(attempts, 3);
  const after = await store.getCanvas(project.id, canvas.id);
  assert.equal(after.nodes.filter(n => n.data.status === 'idle').length, 5);
});
for (const [status, code] of [[403, 'tier_model_not_entitled'], [429, 'tier_limit_exceeded']] as const) {
  test('entitlement rejection ' + status + ' stops later dispatches without silently changing model', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'otv-batch-stop-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const stills = Array.from({ length: 8 }, (_, i) => media('adapt-char-' + i, 'opendesign:unhealthy'));
    const { project, canvas } = await store.createProject({
      name: 'batch', tags: ['adaptation'], initialNodes: stills,
    });
    let attempts = 0;
    const executor = new WorkflowExecutor(store, {
      async generateImage(input: { model: string }) {
        assert.equal(input.model, 'opendesign:unhealthy');
        attempts++;
        throw new OpenDesignMediaError('image', status, JSON.stringify({ code }));
      },
    } as unknown as ProviderGatewayLike);
    await assert.rejects(executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 1, stopOnError: false }), /套餐不含此模型/);
    assert.equal(attempts, 1);
    const after = await store.getCanvas(project.id, canvas.id);
    assert.equal(after.nodes.filter(n => n.data.status === 'idle').length, 7);
  });
}

test('an unresolved cloud order pauses later shots until the original order is checked', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'otv-order-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const shots = [1, 2].map(i => {
    const node = media('adapt-shot-' + i + '-vid', 'opendesign:happywan', 'video');
    Object.assign(node.data, { mode: 'text-to-video', durationSec: 5 });
    return node;
  });
  const { project, canvas } = await store.createProject({
    name: 'pending', tags: ['adaptation'], initialNodes: shots,
  });
  let attempts = 0;
  const executor = new WorkflowExecutor(store, {
    async generateText() { throw new Error('unexpected text request'); },
    async generateImage() { throw new Error('unexpected image request'); },
    async generateAudio() { throw new Error('unexpected audio request'); },
    async generateVideo(req) {
      attempts++;
      await req.onReceipt?.({ status: 'pending', taskId: 'original', modelId: 'opendesign:happywan', accountHash: 'user' });
      throw new Error('Video submission state is still pending confirmation');
    },
  });
  await assert.rejects(executor.runWorkflow(project.id, canvas.id, {
    all: true, concurrency: 1, stopOnError: false,
  }), /视频订单待确认/);
  const after = await store.getCanvas(project.id, canvas.id);
  assert.equal(attempts, 1);
  assert.equal(after.nodes[1].data.status, 'idle');
  assert.equal((await store.getProject(project.id)).videoOrders?.[0].id, after.nodes[0].data.lastJobId);
});

test('an unknown video submission without a persisted order pauses later shots', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'otv-unknown-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const shots = [1, 2].map(i => {
    const node = media('adapt-shot-' + i + '-vid', 'opendesign:happywan', 'video');
    Object.assign(node.data, { mode: 'text-to-video', durationSec: 5 });
    return node;
  });
  const { project, canvas } = await store.createProject({
    name: 'unknown', tags: ['adaptation'], initialNodes: shots,
  });
  let attempts = 0;
  const executor = new WorkflowExecutor(store, {
    async generateText() { throw new Error('unexpected text request'); },
    async generateImage() { throw new Error('unexpected image request'); },
    async generateAudio() { throw new Error('unexpected audio request'); },
    async generateVideo() {
      attempts++;
      throw new VideoSubmissionUnknownError();
    },
  });
  await assert.rejects(executor.runWorkflow(project.id, canvas.id, {
    all: true, concurrency: 1, stopOnError: false,
  }), /视频提交和扣费状态未知/);
  const after = await store.getCanvas(project.id, canvas.id);
  assert.equal(attempts, 1);
  assert.equal(after.nodes[1].data.status, 'idle');
  assert.equal((await store.getProject(project.id)).videoOrders?.length ?? 0, 0);
});
