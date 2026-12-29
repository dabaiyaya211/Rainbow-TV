import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer as createStudio } from './fixtures/server.ts';
import { startFakeRainbow } from './fixtures/rainbow-backend.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { clearOpenDesignCaches } from '../server/providers/opendesign.ts';
import {
  parseRainbowCatalog, rainbowClientRequestId, rainbowDefaults, readRainbowConfig, toRainbowDescriptor,
} from '../server/providers/rainbow-account.ts';
import type { CanvasNode } from '../shared/types.ts';

async function setup(t: TestContext, env: Record<string, string> = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'rainbow-account-'));
  const runtime = manageOpenDesignFixture(t, home);
  const backend = await startFakeRainbow();
  t.after(() => backend.close());
  const projectsDir = path.join(home, 'projects');
  const environment = {
    HOME: home,
    PATH: '',
    // No OpenDesign login program and no OpenDesign profile on this machine.
    OPENTV_VELA_BIN: path.join(home, 'missing-vela'),
    AMR_HOME: path.join(home, 'amr'),
    OPENTV_PROJECTS_DIR: projectsDir,
    RAINBOW_MODE: 'on',
    RAINBOW_API_URL: backend.url,
    RAINBOW_ACCOUNT_TOKEN: backend.token,
    RAINBOW_POLL_MS: '20',
    RAINBOW_RETRY_MS: '10',
    ...env,
  };
  runtime.setEnvironment(environment);
  clearOpenDesignCaches();
  const open = async () => {
    const studio = await createStudio({ projectsDir, configPath: path.join(home, 'config.json'), enableWatcher: false });
    runtime.trackStudio(studio);
    return studio;
  };
  const studio = await open();
  return { home, backend, studio, open, runtime, environment };
}

async function videoProject(studio: Awaited<ReturnType<typeof createStudio>>, model = 'opendesign:tokenfree/seedance-2.5') {
  const { project, canvas } = await studio.store.createProject({ name: 'Rainbow test', aspectRatio: '9:16' });
  const saved = await studio.store.saveAssetBuffer(project.id, {
    buffer: VALID_PNG_BUFFER, filename: 'frame.png', kind: 'image', category: 'image', role: 'first_frame',
    mimeType: 'image/png', canvasId: canvas.id, source: 'uploaded',
  });
  const node: CanvasNode = {
    id: 'clip', type: 'video', position: { x: 0, y: 0 },
    data: {
      label: '镜1', nodeType: 'video', status: 'idle', mode: 'image-to-video',
      model, providerId: 'opendesign-account', prompt: 'a cat walks across a sunny street',
      aspectRatio: '9:16', resolution: '480p', durationSec: 5,
      inputAssets: [{ id: saved.id, relativePath: saved.relativePath, kind: saved.kind, role: saved.role,
        mimeType: saved.mimeType, name: saved.name, createdAt: saved.createdAt }],
    },
  };
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  return { project, canvas };
}

test('config: plain HTTP is accepted only for a backend on this computer', () => {
  assert.equal(readRainbowConfig({}), null);
  assert.equal(readRainbowConfig({ RAINBOW_API_URL: 'http://127.0.0.1:3310/', RAINBOW_ACCOUNT_TOKEN: 'x' })?.apiUrl, 'http://127.0.0.1:3310');
  assert.equal(readRainbowConfig({ RAINBOW_API_URL: 'https://api.rainbow.example/v0' })?.apiUrl, 'https://api.rainbow.example/v0');
  assert.throws(() => readRainbowConfig({ RAINBOW_API_URL: 'http://api.rainbow.example' }), /HTTPS/);
});

test('catalog: only orderable models are offered, with the 5 s / lowest settings as defaults', () => {
  const models = parseRainbowCatalog({ data: [
    { id: 'tokenfree/seedance-2.5', display_name: 'Seedance 2.5', durations: { min: 4, max: 30 }, resolutions: ['480p', '720p'], qualities: ['standard', 'high'],
      inputs: ['reference_images', 'input_reference', 'last_frame'] },
    { id: 'tokenfree/magi-2', hidden: true, resolutions: ['720p'] },
    { id: 'tokenfree/wan3-t', available: false, resolutions: ['720p'] },
    { id: 'tokenfree/muse-video-2.0', durations: { min: 1, max: 60 }, resolutions: ['720p'], defaults: { seconds: 5, resolution: '720p', quality: 'standard' } },
    { id: 'tokenfree/only-long', durations: { allowed: [8, 10] }, resolutions: ['1080p', '720p'], defaults: {} },
  ] });
  assert.deepEqual(models.map(m => m.id), ['tokenfree/seedance-2.5', 'tokenfree/muse-video-2.0', 'tokenfree/only-long']);
  assert.deepEqual(rainbowDefaults(models[0]), { seconds: 5, resolution: '480p', quality: 'standard' });
  assert.deepEqual(rainbowDefaults(models[1]), { seconds: 5, resolution: '720p', quality: 'standard' });
  // A model that cannot do 5 seconds gets the closest length; the backend list order decides "lowest".
  assert.equal(rainbowDefaults(models[2]).seconds, 8);
  const d = toRainbowDescriptor(models[0]);
  assert.equal(d.id, 'opendesign:tokenfree/seedance-2.5');
  assert.equal(d.providerKind, 'opendesign-account');
  assert.equal(d.capabilities?.defaultDuration, 5);
  assert.equal(d.capabilities?.defaultResolution, '480p');
  assert.equal(d.capabilities?.durations?.[0], 4);
  assert.equal(d.capabilities?.durations?.at(-1), 30);
});

test('client_request_id keeps valid keys and hashes the rest', () => {
  assert.equal(rainbowClientRequestId('job-1:abc'), 'job-1:abc');
  assert.match(rainbowClientRequestId('has spaces/and slashes'), /^rtv-[0-9a-f]{40}$/);
});

test('account and model list come only from the Rainbow backend', async t => {
  const { studio, backend } = await setup(t);
  const status = await studio.providers.getAccountStatus(true);
  assert.equal(status.signedIn, true);
  assert.equal(status.userId, '2');
  assert.equal(status.billing?.balanceUsd, 10);
  backend.state.hidden.add('tokenfree/wan3-t');
  const { models } = await studio.providers.listModelsWithWarnings({ refresh: true });
  const cloud = models.filter(m => m.providerId === 'opendesign-account').map(m => m.id).sort();
  // RAI-57: text models are now part of the same catalog. Video entries stay, plus the text
  // tiers the fake backend advertises. Filter to video ids to keep this test focused.
  const videoOnly = cloud.filter(id => id.includes('tokenfree/'));
  assert.deepEqual(videoOnly, ['opendesign:tokenfree/muse-video-2.0', 'opendesign:tokenfree/seedance-2.5']);
  assert.ok(cloud.includes('opendesign:deepseek-v4.1-flash'), 'default text model is listed');
  // Nothing outside the configured backend was contacted with the Rainbow credential.
  assert.ok(backend.state.requests.every(r => r.startsWith('GET /api/')));
});

test('a video with a local reference image is uploaded, generated and saved on this computer', async t => {
  const { studio, backend } = await setup(t);
  await studio.providers.getAccountStatus(true);
  const { project, canvas } = await videoProject(studio);
  const { node } = await studio.executor.runNode(project.id, canvas.id, 'clip');
  assert.equal(node.data.status, 'completed', node.data.errorMessage);
  assert.equal(backend.state.assets.length, 1);
  assert.equal(backend.state.assets[0].type, 'image/png');
  assert.equal(backend.state.assets[0].bytes, VALID_PNG_BUFFER.length);
  assert.equal(backend.state.tasks.size, 1);
  const task = [...backend.state.tasks.values()][0];
  assert.equal(task.body.model, 'tokenfree/seedance-2.5');
  assert.equal(task.body.duration, 5);
  assert.equal(task.body.resolution, '480p');
  assert.equal(task.body.quality, 'standard');
  assert.equal(task.body.input_reference, backend.state.assets[0].id);
  assert.equal(task.body.reference_images, undefined);
  const output = node.data.outputAssets?.[0];
  assert.ok(output);
  const saved = await studio.store.getProject(project.id);
  const file = path.join(saved.rootDir, output.relativePath);
  assert.deepEqual(await readFile(file), VALID_MP4_BUFFER);
  assert.ok((await stat(file)).size > 0);
  assert.equal(saved.videoOrders?.length, 1);
  assert.equal(saved.videoOrders?.[0].taskId, task.id);
  assert.equal(saved.videoOrders?.[0].status, 'saved');
});

test('a lost submit response is re-sent with the same order number and creates one task', async t => {
  const { studio, backend } = await setup(t);
  await studio.providers.getAccountStatus(true);
  const { project, canvas } = await videoProject(studio);
  backend.state.dropNextResponses = 1;
  const { node } = await studio.executor.runNode(project.id, canvas.id, 'clip');
  assert.equal(node.data.status, 'completed', node.data.errorMessage);
  // The client looked the order up by its number instead of sending it again.
  assert.equal(backend.state.posts, 1);
  assert.equal(backend.state.lookups, 1);
  assert.equal(backend.state.tasks.size, 1);
});

test('a submit that never reached the backend is sent again with the same order number', async t => {
  const { studio, backend } = await setup(t);
  await studio.providers.getAccountStatus(true);
  const { project, canvas } = await videoProject(studio);
  backend.state.dropBeforeCreate = 1;
  const { node } = await studio.executor.runNode(project.id, canvas.id, 'clip');
  assert.equal(node.data.status, 'completed', node.data.errorMessage);
  assert.equal(backend.state.posts, 2);
  assert.equal(backend.state.tasks.size, 1);
  const ids = new Set([...backend.state.tasks.values()].map(t => t.clientRequestId));
  assert.equal(ids.size, 1);
});

test('a model hidden after the list was loaded is refused before any order', async t => {
  const { studio, backend } = await setup(t);
  await studio.providers.getAccountStatus(true);
  await studio.providers.listModelsWithWarnings({ refresh: true });
  const { project, canvas } = await videoProject(studio);
  backend.state.hidden.add('tokenfree/seedance-2.5');
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'clip'), /下架|不可用|unavailable|not available|Unknown model|未找到/i);
  assert.equal(backend.state.posts, 0);
  assert.equal(backend.state.assets.length, 0);
  assert.equal(backend.state.tasks.size, 0);
});

test('a failed generation is reported and not retried', async t => {
  const { studio, backend } = await setup(t);
  await studio.providers.getAccountStatus(true);
  const { project, canvas } = await videoProject(studio);
  backend.state.failNext = true;
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'clip'), /失败|failed/);
  assert.equal(backend.state.posts, 1);
  const saved = await studio.store.getProject(project.id);
  assert.equal(saved.videoOrders?.[0]?.status, 'failed');
});

test('an unfinished order survives closing the app and is recovered without a new order', async t => {
  const { studio, backend, open } = await setup(t, { RAINBOW_LOCAL_WAIT_MS: '150', RAINBOW_RECOVERY_DELAY_MS: '600000' });
  await studio.providers.getAccountStatus(true);
  const { project, canvas } = await videoProject(studio);
  backend.state.hold = true;
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'clip'), /请勿重复下单|Do not submit another order/);
  const pending = await studio.store.getProject(project.id);
  assert.equal(pending.videoOrders?.length, 1);
  assert.equal(pending.videoOrders?.[0].status, 'pending');
  await studio.close();

  // "Reopen" the app: a new server on the same data, then the task finishes on the backend.
  clearOpenDesignCaches();
  const reopened = await open();
  await reopened.providers.getAccountStatus(true);
  backend.state.hold = false;
  const order = (await reopened.store.getProject(project.id)).videoOrders![0];
  const result = await reopened.executor.recoverVideoOrder(project.id, order.id);
  assert.notEqual(result.status, 'pending');
  const after = await reopened.store.getProject(project.id);
  assert.equal(after.videoOrders?.[0].status, 'saved');
  const node = (await reopened.store.getCanvas(project.id, canvas.id)).nodes[0];
  assert.equal(node.data.status, 'completed');
  assert.deepEqual(await readFile(path.join(after.rootDir, node.data.outputAssets![0].relativePath)), VALID_MP4_BUFFER);
  assert.equal(backend.state.posts, 1);
  assert.equal(backend.state.tasks.size, 1);
});

test('after a restart the app finishes unfinished orders by itself and then deletes the backend copy', async t => {
  const { studio, backend, open, runtime, environment } = await setup(t, { RAINBOW_LOCAL_WAIT_MS: '150', RAINBOW_RECOVERY_DELAY_MS: '600000' });
  await studio.providers.getAccountStatus(true);
  const { project, canvas } = await videoProject(studio);
  backend.state.hold = true;
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'clip'));
  await studio.close();
  backend.state.hold = false;

  runtime.setEnvironment({ ...environment, RAINBOW_RECOVERY_DELAY_MS: '50', RAINBOW_RECOVERY_INTERVAL_MS: '100' });
  clearOpenDesignCaches();
  const reopened = await open();
  const deadline = Date.now() + 10_000;
  let after = await reopened.store.getProject(project.id);
  while (Date.now() < deadline && !backend.state.contentDeleted.size) {
    await new Promise(r => setTimeout(r, 50));
    after = await reopened.store.getProject(project.id);
  }
  assert.equal(after.videoOrders?.[0].status, 'saved');
  const node = (await reopened.store.getCanvas(project.id, canvas.id)).nodes[0];
  assert.equal(node.data.status, 'completed');
  assert.deepEqual([...backend.state.contentDeleted], [after.videoOrders![0].taskId]);
  assert.equal(backend.state.posts, 1);
});

test('signing out revokes the session on the backend', async t => {
  const { studio, backend } = await setup(t);
  assert.equal((await studio.providers.getAccountStatus(true)).signedIn, true);
  const out = await studio.providers.logoutAccount();
  assert.equal(out.signedIn, false);
  assert.equal(backend.state.sessionsRevoked, 1);
  assert.equal((await studio.providers.getAccountStatus(true)).signedIn, false);
});

test('each generation uploads its reference image again (the backend deletes assets after a task)', async t => {
  const { studio, backend } = await setup(t);
  await studio.providers.getAccountStatus(true);
  const first = await videoProject(studio);
  await studio.executor.runNode(first.project.id, first.canvas.id, 'clip');
  const second = await videoProject(studio);
  const { node } = await studio.executor.runNode(second.project.id, second.canvas.id, 'clip');
  assert.equal(node.data.status, 'completed', node.data.errorMessage);
  assert.equal(backend.state.assets.length, 2);
  const [a, b] = [...backend.state.tasks.values()].map(task => task.body.input_reference);
  assert.notEqual(a, b);
});

test('the backend copy is deleted within seconds after a normal generation is saved', async t => {
  const { studio, backend } = await setup(t, { RAINBOW_RECOVERY_DELAY_MS: '600000', RAINBOW_RECOVERY_INTERVAL_MS: '600000', RAINBOW_CLEANUP_DELAY_MS: '200' });
  await studio.providers.getAccountStatus(true);
  const { project, canvas } = await videoProject(studio);
  const { node } = await studio.executor.runNode(project.id, canvas.id, 'clip');
  assert.equal(node.data.status, 'completed', node.data.errorMessage);
  const taskId = (await studio.store.getProject(project.id)).videoOrders![0].taskId;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && !backend.state.contentDeleted.has(taskId)) await new Promise(r => setTimeout(r, 50));
  assert.ok(backend.state.contentDeleted.has(taskId), 'backend copy should be deleted soon after saving');
});

test('after a restart the recovered video is cleaned up in the same pass, before the app can be closed again', async t => {
  const { studio, backend, open, runtime, environment } = await setup(t, { RAINBOW_LOCAL_WAIT_MS: '150', RAINBOW_RECOVERY_DELAY_MS: '600000' });
  await studio.providers.getAccountStatus(true);
  const { project, canvas } = await videoProject(studio);
  backend.state.hold = true;
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'clip'));
  await studio.close();
  backend.state.hold = false;
  // Only the first pass runs: no periodic pass and no delayed cleanup can help here.
  runtime.setEnvironment({ ...environment, RAINBOW_RECOVERY_DELAY_MS: '50', RAINBOW_RECOVERY_INTERVAL_MS: '600000', RAINBOW_CLEANUP_DELAY_MS: '600000' });
  clearOpenDesignCaches();
  await open();
  const taskId = (await studio.store.getProject(project.id)).videoOrders![0].taskId;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !backend.state.contentDeleted.has(taskId)) await new Promise(r => setTimeout(r, 50));
  assert.ok(backend.state.contentDeleted.has(taskId));
});
