import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { OPENTV_MCP_TOOL_MAP } from '../server/mcp/tools.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { getAllowedResolutions, reconcileNodeParamsForModel } from '../shared/model-capabilities.ts';
import { makeValidJpeg } from './fixtures/media.ts';

const providerId = 'volcengine-ark';
const model = 'doubao-seedream-5-0-flash-260915';
const classic = 'doubao-seedream-4-0-260415';
const legacy = 'doubao-seedream-3-0-t2i-250415';
const lite = 'doubao-seedream-5-0-lite-260128';
const version45 = 'doubao-seedream-4-5-251128';
const request = { providerId, model, prompt: 'rain' };
const photo = 'https://images.example/first.jpg';

async function setup(context: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-ark-image-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: providerId, baseUrl: 'https://mock.example/api/v3/', apiKey: 'mock' });
  const calls: Record<string, unknown>[] = [];
  context.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [model, classic, legacy, lite, version45, 'gpt-image-1'].map(id => ({ id })) });
    assert.ok(url.endsWith('/images/generations'));
    calls.push(JSON.parse(String(options.body)));
    return Response.json({ data: [{ b64_json: 'cG5n' }] });
  });
  const store = new ProjectStore(root);
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  return { service, root, calls, store, executor };
}

test('OPEND-7193 edits and upscales send the actual source, including ordered multi-reference edits', async context => {
  const { service, root, calls } = await setup(context);
  const file = path.join(root, 'source.jpg');
  const sources = [makeValidJpeg(1), makeValidJpeg(2)];
  const images = sources.map(bytes => `data:image/jpeg;base64,${bytes.toString('base64')}`);
  for (const mode of ['image-to-image', 'upscale']) {
    for (const bytes of sources) {
      await writeFile(file, bytes);
      await service.generateImage({ ...request, mode, referenceImages: [file], aspectRatio: '16:9', resolution: '2k' });
    }
  }
  await service.generateImage({ ...request, referenceImages: [photo, sources[1], images[0]] });
  assert.deepEqual(calls.map(call => call.image), [...images, ...images, [photo, images[1], images[0]]]);
  assert.ok(calls.slice(0, 4).every(call => call.size === '2816x1584' && call.prompt === request.prompt && !('mode' in call)));
});

test('OPEND-7194 exact sizes, auto and catalog reflect each Ark version without rewriting invalid saved settings', async context => {
  const { service, calls } = await setup(context);
  for (const [id, aspectRatio, resolution, size] of [
    [model, '9:16', '2K', '1584x2816'], [model, '16:9', '2k', '2816x1584'], [model, 'auto', '1.5K', '1.5K'],
    [classic, '16:9', '4k', '5376x3024'], [classic, '1:1', '4K', '4096x4096'],
    [version45, 'auto', '4K', '4K'], [lite, '4:3', '3K', '3456x2592'], [lite, '1:1', '4K', '4096x4096'],
  ]) {
    await service.generateImage({ ...request, model: id, aspectRatio, resolution });
    assert.deepEqual(calls.at(-1), { model: id, prompt: request.prompt, size });
  }
  const [flash] = await service.listModels({ providerId, modality: 'image' });
  assert.deepEqual(getAllowedResolutions('image', flash), ['1K', '1.5K', '2K']);
  assert.ok(flash.supportedModes?.includes('upscale'));
  assert.deepEqual(reconcileNodeParamsForModel('image', { resolution: '4K' }, flash), {});
  const capabilities = { imageProfiles: [{ aspectRatio: '1:1', resolution: '4K' }] };
  await service.upsertProvider({ id: providerId, customModels: [{ ...flash, capabilities }] });
  const [custom] = await service.listModels({ providerId, modality: 'image' });
  assert.deepEqual(reconcileNodeParamsForModel('image', { aspectRatio: '16:9', resolution: '2K' }, custom), {});
});

test('OPEND-7193/7194 invalid inputs never become a billable text request, including on non-Ark relays', async context => {
  const { service, calls } = await setup(context);
  const edit = { ...request, mode: 'image-to-image', referenceImages: [photo] };
  for (const mode of ['image-to-image', 'upscale']) {
    await assert.rejects(service.generateImage({ ...request, mode }), /source image/);
    await assert.rejects(service.generateImage({ ...edit, mode, model: legacy }), /does not support/);
  }
  await assert.rejects(service.generateImage({ ...edit, referenceImages: Array(11).fill(photo) }), /10/);
  await assert.rejects(service.generateImage({ ...edit, mode: 'upscale', referenceImages: [photo, photo] }), /one source/);
  await assert.rejects(service.generateImage({ ...edit, referenceImages: ['data:text/plain;base64,eA=='] }), /image/);
  await assert.rejects(service.generateImage({ ...request, resolution: '4K' }), /4K/);
  await assert.rejects(service.generateImage({ ...request, model: version45, resolution: '1K' }), /1K/);
  await assert.rejects(service.generateImage({ ...request, aspectRatio: '0:0' }), /0:0/);
  const [flash] = await service.listModels({ providerId, modality: 'image' });
  await service.upsertProvider({ id: providerId, customModels: [{ ...flash, supportsReferenceImages: false }] });
  await assert.rejects(service.generateImage(edit), /does not support/);
  const id = 'studio/editorial-image';
  await service.upsertProvider({ id: 'relay', baseUrl: 'https://proxy.example/v1', customModels: [{ ...flash, id, aliases: ['studio'] }] });
  await assert.rejects(service.generateImage({ ...edit, providerId: 'relay' }), /does not support/);
  await service.generateImage({ ...request, providerId: 'relay', model: 'studio', aspectRatio: '9:16', resolution: '4K' });
  assert.deepEqual(calls, [{ model: id, prompt: request.prompt }]);
});

test('OPEND-7193/7194 workflow checks explicit and default routes and files before generation', async context => {
  const { service, store, executor, calls } = await setup(context);
  await service.upsertProvider({ id: providerId, defaultImageModel: model });
  for (const route of [request, { prompt: 'night' }]) {
    const { project, canvas } = await store.createProject({ name: 'Workflow' });
    const svg = await store.saveAssetBuffer(project.id, { buffer: Buffer.from('<svg/>'), kind: 'image', filename: 'bad.svg' });
    await store.addNode(project.id, canvas.id, { type: 'image', data: request });
    const { node } = await store.addNode(project.id, canvas.id, { type: 'image', data: { ...route, resolution: '4K' } });
    const run = () => executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 1 });
    await assert.rejects(run(), /4K/);
    await store.updateNode(project.id, canvas.id, node.id, { data: { resolution: '2K', inputAssets: [svg] } });
    await assert.rejects(run(), /Invalid|已损坏|无法解码/);
  }
  assert.deepEqual(calls, []);
});

test('workflow preflight and dispatch both honor an Ark lock over a stale provider hint', async context => {
  const { store, executor, calls } = await setup(context);
  const { project, canvas } = await store.createProject({ name: 'Locked workflow' });
  const ids = [project.id, canvas.id] as const;
  await store.addNode(...ids, { type: 'image', data: request });
  const { node } = await store.addNode(...ids, {
    type: 'image', data: { ...request, providerId: 'opendesign-account', resolution: '4K' },
  });
  const options = { requiredProviderIds: { image: providerId } };
  await assert.rejects(executor.runWorkflow(...ids, { ...options, all: true, concurrency: 1 }), /4K/);
  assert.deepEqual(calls, []);
  assert.deepEqual(executor.listJobs(), []);
  await store.updateNode(...ids, node.id, { data: { resolution: '2K' } });
  const result = await executor.runNode(...ids, node.id, options);
  assert.equal(result.node.data.takeHistory?.at(-1)?.providerId, providerId);
  assert.equal(calls.length, 1);
});

test('OPEND-7194 MCP validates Ark overrides and preserves project framing through aliases', async context => {
  const { service, store, executor, calls } = await setup(context);
  const [flash] = await service.listModels({ providerId, modality: 'image' });
  await service.upsertProvider({ id: providerId, customModels: [{ ...flash, aliases: ['studio'] }] });
  const { project, canvas } = await store.createProject({ name: 'Overrides', aspectRatio: '4:3' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'image', data: { ...request, model: 'studio' } });
  const deps = { projectStore: store, executor, providers: service };
  const tool = OPENTV_MCP_TOOL_MAP.get('opentv_run_node')!;
  const run = (resolution: string) => tool.handler({ projectId: project.id, nodeId: node.id,
    overrides: tool.inputShape.overrides.parse({ resolution }) }, deps);
  await assert.rejects(run('4k'), /4K/);
  await run('1.5K');
  assert.deepEqual(calls, [{ model, prompt: request.prompt, size: '1792x1344' }]);
});

test('OPEND-7193 missing references and upstream edits without results cannot send partial or private images', async context => {
  const { store, executor, calls } = await setup(context);
  const { project, canvas } = await store.createProject({ name: 'Missing images' });
  const ref = await store.saveAssetBuffer(project.id, {
    filename: 'input.jpg', role: 'reference', buffer: makeValidJpeg(1),
  });
  const missing = { ...ref, relativePath: 'assets/images/gone.jpg' };
  for (const inputAssets of [[missing], [ref, missing]]) {
    const { node } = await store.addNode(project.id, canvas.id, {
      type: 'image', data: { ...request, inputAssets, mode: inputAssets.length === 1 ? 'text-to-image' : 'image-to-image' },
    });
    await assert.rejects(executor.runNode(project.id, canvas.id, node.id), /原图/);
  }
  const source = await store.addNode(project.id, canvas.id, { type: 'image', data: { ...request, inputAssets: [ref] } });
  const target = await store.addNode(project.id, canvas.id, { type: 'image', data: { ...request, mode: 'upscale' } });
  await store.connectNodes(project.id, canvas.id, { source: source.node.id, target: target.node.id, targetHandle: 'ref_image' });
  await assert.rejects(executor.runNode(project.id, canvas.id, target.node.id), /原图/);
  await store.updateNode(project.id, canvas.id, source.node.id, { data: { model: '', prompt: '', inputAssets: [{ ...ref, role: undefined }] } });
  await assert.rejects(executor.runNode(project.id, canvas.id, target.node.id), /原图/);
  assert.deepEqual(calls, []);
});

test('OPEND-7193 camera and image follow canvas slots before locked references', async context => {
  const { store, executor, calls } = await setup(context);
  const { project, canvas } = await store.createProject({ name: 'Camera' });
  const bytes = [1, 2, 3].map(value => makeValidJpeg(value));
  const assets = await Promise.all(bytes.map(buffer => store.saveAssetBuffer(project.id, { buffer, filename: 'ref.jpg' })));
  const { node } = await store.addNode(project.id, canvas.id, { type: 'image', data: { ...request, mode: 'image-to-image' } });
  for (const [index, type] of (['stage3d', 'image'] as const).entries()) {
    const { node: source } = await store.addNode(project.id, canvas.id, { type, position: { x: 0, y: 400 - index * 400 },
      data: { outputAssets: [assets[index]] } });
    await store.connectNodes(project.id, canvas.id, { source: source.id, target: node.id, targetHandle: 'ref_image' });
  }
  await store.updateProject(project.id, { entities: [{ id: 'actor', name: 'Actor', kind: 'character', description: '', visualPrompt: '', refAssetPath: assets[2].relativePath }] });
  await store.updateCanvas(project.id, canvas.id, { consistencyLock: { locked: true, characterIds: ['actor'] } });
  await executor.runNode(project.id, canvas.id, node.id);
  assert.deepEqual(calls[0].image, bytes.map(buffer => `data:image/jpeg;base64,${buffer.toString('base64')}`));
});
