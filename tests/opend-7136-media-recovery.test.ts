import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createServer } from '../server/index.ts';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { storagePrefix } from '../web/src/store/preferences.ts';
import { makeValidPng, makeValidWav, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

const bytes = {
  image: makeValidPng(), audio: makeValidWav(2), video: VALID_MP4_BUFFER,
};
const names = { image: 'still.png', audio: 'clip.wav', video: 'clip.mp4' };
const kinds = ['image', 'audio', 'video'] as const;

test('OPEND-7136: Windows parent checks restore files indexed with forward slashes', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-recovery-win32-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ProjectStore(home);
  const { project } = await store.createProject({ name: 'Windows' });
  const asset = await store.saveAssetBuffer(project.id, { filename: names.image, buffer: bytes.image });
  const file = path.join(project.rootDir, asset.relativePath);
  await rm(file);

  // Keep real file I/O on the host while returning Windows separators for the two parent checks.
  const root = await realpath(project.rootDir);
  const directory = path.dirname(file);
  const parent = await realpath(directory);
  const relative = path.relative;
  const windowsRelative = path.win32.relative;
  t.mock.method(path, 'relative', (from: string, to: string) => {
    if (to === parent || to === directory) return windowsRelative(from, to);
    return relative(from, to);
  });
  assert.equal(path.relative(root, parent), 'assets\\images');
  const result = await store.recoverAsset(
    project.id, asset.relativePath, asset.id, new Blob([Uint8Array.from(bytes.image)]).stream(),
  );
  assert.equal(result, 'ready');
  assert.deepEqual(await readFile(file), bytes.image);
});

async function missingImage(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-recovery-edge-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ProjectStore(home);
  const { project } = await store.createProject({ name: 'Recovery' });
  const relativePath = 'assets/images/nested/still.png';
  const file = path.join(project.rootDir, relativePath);
  await mkdir(path.dirname(file));
  await writeFile(file, bytes.image);
  const asset = await store.registerExistingAsset(project.id, relativePath);
  await rm(file);
  const recover = (stream?: ReadableStream<Uint8Array>) => store.recoverAsset(project.id, relativePath, asset.id, stream);
  const original = () => new Blob([Uint8Array.from(bytes.image)]).stream();
  return { file, recover, original };
}

test('OPEND-7136: oversized copies cancel the source and leave no partial file', async t => {
  const { file, recover } = await missingImage(t);
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(bytes.image.length + 1)); },
    cancel() { cancelled = true; },
  });
  assert.equal(await recover(source), 'mismatch');
  assert.equal(cancelled, true);
  assert.equal(source.locked, false);
  assert.deepEqual(await readdir(path.dirname(file)), []);
});

test('OPEND-7136: recreate lost folders only on restore and never through a symlink', async t => {
  const { file, recover, original } = await missingImage(t);
  const images = path.dirname(path.dirname(file));
  const videos = path.join(path.dirname(images), 'videos');
  await rm(images, { recursive: true });
  assert.equal(await recover(), 'missing');
  assert.ok(!existsSync(images));
  await symlink(videos, images, 'junction');
  assert.equal(await recover(original()), 'changed');
  assert.ok(!existsSync(path.join(videos, 'nested')));
  await rm(images);
  assert.equal(await recover(original()), 'ready');
  assert.deepEqual(await readFile(file), bytes.image);
});

async function withoutHardLinks(t: TestContext, run: () => Promise<void>) {
  const mock = t.mock.method(fs, 'link', async () => {
    throw Object.assign(new Error('Hard links unsupported'), { code: 'ENOTSUP' });
  });
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

test('OPEND-7136: unsupported hard links allow manual restore without publishing a partial file', async t => {
  const { file, recover, original } = await missingImage(t);
  await withoutHardLinks(t, async () => {
    assert.equal(await recover(original()), 'manual-restore');
    assert.deepEqual(await readdir(path.dirname(file)), []);
    await writeFile(file, bytes.image);
    assert.equal(await recover(), 'ready');
  });
});

test('OPEND-7136: only the original bytes for the indexed asset can restore a missing file', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-restore-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ProjectStore(path.join(home, 'projects'));
  const { project } = await store.createProject({ name: 'Recovery' });
  await store.saveAssetBuffer(project.id, { filename: names.image, buffer: bytes.image });
  const source = path.join(home, names.audio);
  await writeFile(source, bytes.audio);
  await store.importAssetFile(project.id, source, { filename: names.audio });
  const video = 'assets/videos/' + names.video;
  await writeFile(path.join(project.rootDir, video), bytes.video);
  await store.registerExistingAsset(project.id, video);
  const { buffer } = await exportProjectZip(store, project.id);
  const { project: imported } = await importProjectZip(store, buffer);
  const index = await store.readAssetIndex(imported.rootDir);
  for (const kind of kinds) {
    const asset = Object.values(index).find(row => row.kind === kind)!;
    assert.equal(asset.sha256, createHash('sha256').update(bytes[kind]).digest('hex'));
    const file = path.join(imported.rootDir, asset.relativePath);
    const recover = (data?: Uint8Array) => store.recoverAsset(
      imported.id, asset.relativePath, asset.id, data ? new Blob([Uint8Array.from(data)]).stream() : undefined,
    );
    const wrong = Buffer.from(bytes[kind]);
    wrong[wrong.length - 1] ^= 1;
    await rm(file);
    assert.equal(await recover(), 'missing');
    assert.equal(await recover(wrong), 'mismatch');
    assert.equal(await store.recoverAsset(imported.id, asset.relativePath, 'other-version'), 'changed');
    assert.ok(!existsSync(file));
    const result = await Promise.all([recover(bytes[kind]), recover(bytes[kind])]);
    assert.deepEqual(result.sort(), ['changed', 'ready']);
    assert.deepEqual(await readFile(file), bytes[kind]);
    assert.equal(await recover(), 'ready');
    await writeFile(file, wrong);
    assert.equal(await recover(), 'mismatch');
    assert.equal(await recover(bytes[kind]), 'changed');
    assert.deepEqual(await readFile(file), wrong);
    assert.ok(!(await readdir(path.dirname(file))).some(name => name.startsWith('.recover-')));
  }
  assert.deepEqual(await store.readAssetIndex(imported.rootDir), index);
});

test('OPEND-7136: canvas isolates broken previews and recovers local media without generating', async t => {
  const executablePath = process.env.CHROME_PATH;
  const screenshots = process.env.OPENTV_SCREENSHOTS;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires npm run build and CHROME_PATH');
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-restore-ui-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, PATH: process.env.PATH, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Preview and restore' });
  const paths: Record<string, string> = {};
  for (const [i, kind] of [...kinds, 'audio' as const].entries()) {
    const id = i === 3 ? 'neighbor' : kind;
    const asset = await store.saveAssetBuffer(project.id, { filename: names[kind], buffer: bytes[kind] });
    await store.addNode(project.id, canvas.id, {
      id, type: kind, position: { x: 450 * (i % 2), y: 450 * Math.floor(i / 2) },
      data: { label: id, outputAssets: [asset] },
    });
    paths[id] = path.join(project.rootDir, asset.relativePath);
    if (kind === 'video') {
      await store.updateAssetIndex(project, index => { delete index[asset.relativePath].sha256; });
      await rm(paths[id]);
      assert.equal(await store.recoverAsset(project.id, asset.relativePath, asset.id, new Blob([Uint8Array.from(bytes.video)]).stream()), 'unverified-missing');
      assert.ok(!existsSync(paths[id]));
    } else if (id !== 'neighbor') {
      await rename(paths[id], path.join(home, names[kind]));
    }
  }
  const original = await store.getCanvas(project.id, canvas.id);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  const runs: string[] = [];
  page.on('request', req => { if (req.url().endsWith('/run')) runs.push(req.url()); });
  page.setDefaultTimeout(10_000);
  await page.setViewport({ width: 1560, height: 980 });
  await page.evaluateOnNewDocument(prefix => localStorage.setItem(prefix + 'locale', 'en-US'), storagePrefix);
  await page.goto(new URL('/projects/' + project.id + '/canvas/' + canvas.id, url).href);
  const selector = (id: string) => '.react-flow__node[data-id="' + id + '"] ';
  const status = '.otv-asset-recovery [role="status"]';
  await page.waitForFunction(sel => document.querySelectorAll(sel).length === 3, {}, status);
  await page.waitForSelector(selector('audio') + 'input[type=file]');
  await page.waitForSelector(selector('video') + '.otv-asset-recovery button');
  assert.ok(!await page.$(selector('video') + 'input[type=file]'));
  assert.ok(!await page.$(selector('audio') + 'audio'));
  await page.locator(selector('neighbor') + '.otv-audio-play-btn').click();
  await page.waitForFunction(sel => document.querySelector<HTMLAudioElement>(sel)?.paused === false, {}, selector('neighbor') + 'audio');
  if (screenshots) await page.screenshot({ path: path.join(screenshots, 'media-missing.png') });

  const selectCopy = async () => {
    const input = await page.waitForSelector(selector('audio') + 'input[type=file]');
    assert.ok(input);
    await (await input.toElement('input')).uploadFile(path.join(home, names.audio));
    await page.locator(selector('audio') + '.otv-asset-recovery button:last-child').filter(el => el.textContent?.includes('Verify') ?? false).click();
  };
  const uploads: string[] = [];
  page.on('request', req => {
    if (req.method() === 'PUT' && req.url().includes('/assets/recovery')) uploads.push(req.url());
  });
  await writeFile(path.join(home, names.audio), Buffer.concat([bytes.audio, Buffer.alloc(2 * 1024 * 1024)]));
  await selectCopy();
  await page.waitForFunction(sel => document.querySelector(sel)?.textContent?.includes('differs'), {}, selector('audio') + status);
  assert.ok(!existsSync(paths.audio));
  assert.deepEqual(uploads, []);
  const wrong = Buffer.from(bytes.audio);
  wrong[100] ^= 1;
  await writeFile(path.join(home, names.audio), wrong);
  await selectCopy();
  await page.waitForFunction(sel => document.querySelector(sel)?.textContent?.includes('differs'), {}, selector('audio') + status);
  assert.ok(!existsSync(paths.audio));
  await writeFile(path.join(home, names.audio), bytes.audio);
  await withoutHardLinks(t, async () => {
    await selectCopy();
    await page.waitForFunction(sel => document.querySelector(sel)?.textContent?.includes('manually'), {}, selector('audio') + status);
    const hint = await page.$eval(selector('audio') + status, el => el.textContent);
    assert.ok(hint?.includes(path.relative(project.rootDir, paths.audio).split(path.sep).join('/')));
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'media-manual-restore.png') });
    assert.ok(!existsSync(paths.audio));
    assert.ok(!await page.$(selector('audio') + 'input[type=file]'));
  });
  await page.locator(selector('audio') + '.otv-asset-recovery button').click();
  await selectCopy();
  await page.waitForFunction(sel => {
    const audio = document.querySelector<HTMLAudioElement>(sel);
    return audio && audio.readyState >= 1 && new URL(audio.currentSrc).searchParams.has('retry');
  }, {}, selector('audio') + 'audio');
  assert.equal(await page.$eval(selector('neighbor') + 'audio', el =>
    new URL((el as HTMLAudioElement).currentSrc).searchParams.has('retry')), false);
  await rename(path.join(home, names.image), paths.image);
  await writeFile(paths.video, bytes.video);
  for (const id of ['image', 'video']) await page.locator(selector(id) + '.otv-asset-recovery button').click();
  await page.waitForFunction(() => {
    const image = document.querySelector<HTMLImageElement>('.otv-media-stage img');
    const poster = document.querySelector<HTMLImageElement>('.otv-video-stage img');
    return image?.naturalWidth && poster?.naturalWidth && document.querySelector('.otv-original-preview small')?.textContent?.includes('unverified');
  });
  assert.ok(!await page.$('.otv-video-stage video'));
  await page.click('.otv-video-stage img');
  await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('.otv-video-stage video')?.readyState ?? 0) >= 1);
  if (screenshots) await page.screenshot({ path: path.join(screenshots, 'media-restored.png') });
  // Hold both thumbnails past the canvas deadline. Readable originals must
  // still render and play without a manual retry or a permanent timeout.
  await page.setCacheEnabled(false);
  await page.setRequestInterception(true);
  const videoVerification: string[] = [];
  let block: 'thumb' | 'original' | undefined = 'thumb';
  page.on('request', request => {
    const requested = new URL(request.url());
    if (block === 'thumb' && requested.pathname.endsWith('/assets/thumb')) return;
    if (block === 'thumb' && requested.searchParams.get('path')?.endsWith('.mp4')) {
      if (requested.pathname.endsWith('/assets/recovery')) videoVerification.push('recovery');
      if (request.method() === 'HEAD') {
        videoVerification.push('HEAD');
        return; // A pending existence check must not keep the player inert.
      }
    }
    if (block === 'original' && requested.searchParams.get('path')?.endsWith('.png')) {
      if (requested.pathname.endsWith('/assets/thumb')) return void request.abort();
      if (requested.pathname.endsWith('/assets/file')) return;
    }
    void request.continue();
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const image = document.querySelector<HTMLImageElement>('.otv-media-stage img');
    return image?.src.includes('/assets/file?') && image.naturalWidth
      && document.querySelector('.otv-original-preview:not([inert]) .otv-video-stage img[data-poster-failed]');
  }, { timeout: 25_000 });
  assert.ok(!await page.$('.otv-asset-recovery'));
  assert.ok(!await page.$('.otv-video-stage video'));
  await page.click('.otv-video-stage img');
  await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('.otv-video-stage video')?.readyState ?? 0) >= 1);
  assert.ok(videoVerification.includes('HEAD'));
  assert.ok(!videoVerification.includes('recovery'));
  // A slow original still times out and never offers replacement.
  block = 'original';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(sel => document.querySelector(sel)?.textContent?.includes('timed out'),
    { timeout: 25_000 }, selector('image') + status);
  assert.ok(!await page.$(selector('image') + 'input[type=file]'));
  block = undefined;
  await page.locator(selector('image') + '.otv-asset-recovery button').click();
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.otv-media-stage img')?.naturalWidth);
  assert.deepEqual(runs, []);
  assert.deepEqual(await readFile(paths.audio), bytes.audio);
  assert.deepEqual((await store.getCanvas(project.id, canvas.id)).nodes, original.nodes);
});
