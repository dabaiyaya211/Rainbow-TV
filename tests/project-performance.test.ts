import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import JSZip from 'jszip';
import { createServer } from './fixtures/server.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ProjectWatcher } from '../server/projects/watcher.ts';
import { importProjectZip } from '../server/projects/archive.ts';

async function temp(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-perf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('idle project roots use a minute fallback and ignore late results after shutdown', async t => {
  const store = new ProjectStore(await temp(t));
  const { project } = await store.createProject({ name: 'Idle' });
  const pending = Promise.withResolvers<typeof project[]>();
  const list = t.mock.method(store, 'listProjects', () => pending.promise);
  const watcher = new ProjectWatcher();
  const watch = t.mock.method(watcher, 'watchProject', () => {});
  t.mock.timers.enable({ apis: ['setInterval'] });
  watcher.watchProjectsRoot(store);
  t.after(() => watcher.closeAll());
  t.mock.timers.tick(59_999);
  assert.equal(list.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(list.mock.callCount(), 1);
  watcher.closeAll();
  pending.resolve([project]);
  await flush();
  assert.equal(watch.mock.callCount(), 0);
});

test('project open reads metadata once and defers inactive canvases', async t => {
  const dir = await temp(t);
  const server = await createServer({ projectsDir: dir, enableWatcher: false, tracking: { spmA: null } });
  t.after(() => server.close());
  const { store, app } = server;
  const { project, canvas } = await store.createProject({ name: 'Open' });
  const active = await store.duplicateCanvas(project.id, canvas.id);
  await store.updateProject(project.id, { activeCanvasId: active.id });
  const reads = t.mock.method(store, 'getProject');
  const url = '/api/projects/' + project.id;
  const result = await (await app.request(url)).json();
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(result.project.canvases.length, 2);
  assert.deepEqual(result.canvases.map((doc: { id: string }) => doc.id), [active.id]);
  assert.equal(result.activeCanvas.id, active.id);
  const all = await (await app.request(url + '?includeAllCanvases=1')).json();
  assert.equal(all.canvases.length, 2);
  assert.equal(reads.mock.callCount(), 2);
  await writeFile(path.join(project.rootDir, project.canvases[0].file), '{"schemaVersion":2}');
  assert.equal((await app.request(url)).status, 200);
  assert.equal((await app.request(url + '?includeAllCanvases=1')).status, 400);
});

test('local media and static files revalidate before streaming, preserving byte ranges', async t => {
  const dir = await temp(t);
  const server = await createServer({
    projectsDir: path.join(dir, 'projects'), webDistDir: path.join(dir, 'web'),
    enableWatcher: false, tracking: { spmA: null },
  });
  t.after(() => server.close());
  const { app, store } = server;
  const { project } = await store.createProject({ name: 'ETag' });
  await mkdir(path.join(dir, 'web/assets'), { recursive: true });
  const media = '/api/projects/' + project.id + '/assets/file?path=assets/videos/test.mp4';
  for (const [url, file] of [
    [media, path.join(project.rootDir, 'assets/videos/test.mp4')],
    ['/assets/main.js', path.join(dir, 'web/assets/main.js')],
  ]) {
    await writeFile(file, 'abcdefgh');
    const first = await app.request(url);
    assert.equal(await first.text(), 'abcdefgh');
    const etag = first.headers.get('etag');
    assert.ok(etag);
    const headers = { 'If-None-Match': '"other", ' + etag.replace(/^W\//, '') };
    const hit = await app.request(url, { headers });
    assert.equal(hit.status, 304);
    assert.equal(await hit.text(), '');
    assert.equal(hit.headers.get('etag'), etag);
    if (url === media) {
      const range = await app.request(url, { headers: { Range: 'bytes=2-4' } });
      assert.equal(range.status, 206);
      assert.equal(await range.text(), 'cde');
      assert.equal(range.headers.get('etag'), etag);
    }
    await writeFile(file, 'new contents');
    const changed = await app.request(url, { headers });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get('etag'), etag);
    assert.equal(await changed.text(), 'new contents');
  }
});

test('a truncated or corrupt asset never publishes an imported project', async t => {
  const dir = await temp(t);
  const store = new ProjectStore(dir);
  const zip = new JSZip();
  zip.file('project.json', JSON.stringify({ id: 'bad', name: 'Bad', canvases: [] }));
  zip.file('assets/videos/clip.mp4', 'uniquebytes');
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
  bytes[bytes.indexOf('uniquebytes')] ^= 1;
  await assert.rejects(importProjectZip(store, bytes), /corrupt/i);
  assert.deepEqual(await readdir(dir), []);
  zip.file('../escape.txt', 'outside');
  await assert.rejects(importProjectZip(store, await zip.generateAsync({ type: 'nodebuffer' })));
  assert.deepEqual(await readdir(dir), []);
});

test('cache snapshots cannot be mutated by readers or hide external writes', async t => {
  const store = new ProjectStore(await temp(t));
  const { project } = await store.createProject({ name: 'Old' });
  (await store.listProjects())[0].canvases.length = 0;
  assert.equal((await store.listProjects())[0].canvases.length, 1);
  const meta = path.join(project.rootDir, 'project.json');
  await writeFile(meta, (await readFile(meta, 'utf8')).replace('Old', 'Renamed'));
  assert.equal((await store.listProjects())[0].name, 'Renamed');
  const asset = await store.saveAssetBuffer(project.id, { filename: 'test.txt', buffer: Buffer.from('hello') });
  delete (await store.readAssetIndex(project.rootDir))[asset.relativePath];
  assert.equal((await store.readAssetIndex(project.rootDir))[asset.relativePath].name, 'test.txt');
  const reads = t.mock.method(store, 'getProject');
  assert.equal((await store.listAssets()).length, 1);
  assert.equal(reads.mock.callCount(), 0);
});

test('project SSE delays fallback reads and wakes only the matching terminal job', async t => {
  const { connectJobEvents, notifyJobProgress, pollJob } = await import('../web/src/api/job-poll.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const disconnect = connectJobEvents('p');
  t.after(disconnect);
  const job = {
    id: 'j', projectId: 'p', canvasId: 'c', kind: 'node', status: 'running',
    progress: 0, startedAt: new Date().toISOString(),
  } as const;
  let reads = 0;
  const result = pollJob<string>(async <T>(url: string) => {
    if (url === '/submit') return { jobId: job.id, job } as T;
    if (++reads === 1) return { job } as T;
    return { job: { ...job, status: 'completed' }, result: 'done' } as T;
  }, '/submit');
  await flush();
  t.mock.timers.tick(100);
  await flush();
  assert.equal(reads, 1);
  notifyJobProgress(job);
  notifyJobProgress({ ...job, status: 'completed', projectId: 'unrelated' });
  t.mock.timers.tick(4000);
  await flush();
  assert.equal(reads, 1);
  notifyJobProgress({ ...job, status: 'completed' });
  assert.equal(await result, 'done');
  assert.equal(reads, 2);
});

test('media health reuses successful probes while execution and edited files still get checked', async t => {
  const { validateMediaFile } = await import('../server/media/validate-media.ts');
  const { ChildProcessRegistry } = await import('../server/child-processes.ts');
  const { makeValidPng } = await import('./fixtures/media.ts');
  const file = path.join(await temp(t), 'image.png');
  const registry = new ChildProcessRegistry();
  const track = t.mock.method(registry, 'track');
  const check = (cacheHealth = true) => registry.run(() => validateMediaFile(file, 'image', { cacheHealth }));
  await writeFile(file, makeValidPng(32));
  assert.equal((await check()).ok, true);
  const calls = track.mock.callCount();
  if (!calls) return t.skip('No installed media tools');
  assert.equal((await check()).ok, true);
  assert.equal(track.mock.callCount(), calls);
  assert.equal((await check(false)).ok, true);
  assert.equal(track.mock.callCount(), 2 * calls);
  await writeFile(file, 'not an image');
  assert.equal((await check()).ok, false);
});

test('a changed file is the most recently used cache entry', async t => {
  const { FileCache } = await import('../server/file-cache.ts');
  const cache = new FileCache<string>(2);
  const dir = await temp(t);
  const load = t.mock.fn(async () => 'loaded');
  for (const name of ['a', 'b', 'changed', 'c']) {
    const file = path.join(dir, name === 'changed' ? 'a' : name);
    await writeFile(file, name);
    await cache.read(file, load);
  }
  await cache.read(path.join(dir, 'a'), load);
  assert.equal(load.mock.callCount(), 4);
});
