import assert from 'node:assert/strict';
import fs, { copyFile, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { ffmpegMedia, resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { probeImageBufferDimensions } from '../server/media/image-dimensions.ts';
import { prefix, maintainThumbnails } from '../server/media/thumbnail-cache.ts';
import { ThumbnailQueue } from '../server/media/thumbnail-queue.ts';
import { makeValidJpeg, makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { thumbnailServer } from './fixtures/thumbnail-server.ts';

test('thumbnail requests reject traversal, recursive input and unbounded variants', async t => {
  const { root, project, dir, thumb } = await thumbnailServer(t);
  assert.equal((await thumb('assets/../project.json')).status, 400);
  assert.equal((await thumb('assets/thumbnails/test.jpg')).status, 400);
  assert.equal((await thumb('assets/images/test.png', 9999)).status, 400);
  assert.equal((await thumb('assets/images/missing.png')).status, 404);
  const file = 'assets/videos/test.mp4';
  await writeFile(path.join(project.rootDir, file), VALID_MP4_BUFFER);
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  await rm(dir, { recursive: true, force: true });
  await symlink(outside, dir, 'junction');
  assert.equal((await thumb(file)).ok, false);
  assert.deepEqual(await readdir(outside), []);
});

test('still and video thumbnails are scaled, revalidated, hidden and removed with the original', async t => {
  if (!(await resolveMediaBinaries()).ffmpeg) return t.skip('Requires FFmpeg');
  const { project, store, dir, thumb } = await thumbnailServer(t);
  const file = 'assets/images/画面 + 100%.png';
  const original = path.join(project.rootDir, file);
  await copyFile('examples/short-drama-neon-rain/thumb-2.png', original);
  const [a, b] = await Promise.all([thumb(file), thumb(file)]);
  assert.equal(a.status, 200);
  const image = Buffer.from(await a.arrayBuffer());
  assert.deepEqual(Buffer.from(await b.arrayBuffer()), image);
  assert.equal(a.headers.get('content-type'), 'image/png');
  assert.equal(Math.max(image.readUInt32BE(16), image.readUInt32BE(20)), 480);
  const etag = a.headers.get('etag')!;
  assert.ok(etag);
  assert.equal((await thumb(file, 480, { 'If-None-Match': etag })).status, 304);
  assert.equal((await readdir(dir)).length, 1);
  await thumb(file, 320);
  assert.equal((await readdir(dir)).length, 2);
  await copyFile('examples/comic-drama-cyber-changan/thumb-2.png', original);
  assert.notEqual((await thumb(file)).headers.get('etag'), etag);
  assert.equal((await readdir(dir)).length, 1, 'drop every width of the previous revision');
  const video = 'assets/videos/test.mp4';
  await writeFile(path.join(project.rootDir, video), VALID_MP4_BUFFER);
  const frame = await thumb(video);
  assert.equal(frame.headers.get('content-type'), 'image/jpeg');
  assert.equal(Buffer.from(await frame.arrayBuffer()).readUInt16BE(0), 0xffd8);
  assert.equal((await store.listProjectAssets(project.id)).length, 2);
  await store.deleteAsset(project.id, file);
  assert.equal((await readdir(dir)).length, 1);
  assert.equal((await thumb(file)).status, 404);
  await store.deleteAsset(project.id, video);
  assert.deepEqual(await readdir(dir), []);
});

test('JPEG sources use a single-file decoder and retain small image dimensions', async t => {
  if (!(await resolveMediaBinaries()).ffmpeg) return t.skip('Requires FFmpeg');
  const { project, thumb } = await thumbnailServer(t);
  const file = 'assets/images/still.jpg';
  await copyFile('web/public/covers/ab-compare.jpg', path.join(project.rootDir, file));
  const large = await thumb(file, 320);
  assert.equal(large.status, 200);
  const reduced = Buffer.from(await large.arrayBuffer());
  assert.equal(large.headers.get('content-type'), 'image/jpeg');
  const dimensions = probeImageBufferDimensions(reduced)!;
  assert.equal(Math.max(dimensions.width, dimensions.height), 320);
  await writeFile(path.join(project.rootDir, file), makeValidJpeg());
  const response = await thumb(file);
  assert.equal(response.status, 200);
  const image = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(probeImageBufferDimensions(image), { width: 2, height: 2 });
});

test('thumbnail decoders use the file signature even with sequence names or misleading suffixes', async t => {
  if (!(await resolveMediaBinaries()).ffmpeg) return t.skip('Requires FFmpeg');
  const { project, thumb } = await thumbnailServer(t);
  const bmp = Buffer.from('Qk1mAAAAAAAAADYAAAAoAAAABAAAAAQAAAABABgAAAAAADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'base64');
  const webp = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoEAAQAAgA0JaQAA3AA/vv9UAA=', 'base64');
  for (const [name, bytes, format] of [
    ['plain%03d.bmp', bmp, 'jpeg'], ['literal%d.png', makeValidPng(), 'png'],
    ['actual-png.jpg', makeValidPng(), 'png'], ['literal%03d.webp', webp, 'png'],
    ['actual-webp.jpeg', webp, 'png'], ['actual-jpeg.png', makeValidJpeg(), 'jpeg'],
  ] as const) {
    const file = 'assets/images/' + name;
    await writeFile(path.join(project.rootDir, file), bytes);
    const response = await thumb(file);
    assert.equal(response.headers.get('content-type'), 'image/' + format, name);
    assert.ok(probeImageBufferDimensions(Buffer.from(await response.arrayBuffer())), name);
  }
});

test('thumbnail failures expire, skip repeat encodes across widths and reset on source changes', async t => {
  const { project, thumb } = await thumbnailServer(t);
  const file = 'assets/videos/broken.mp4';
  await writeFile(path.join(project.rootDir, file), 'invalid');
  const tools = t.mock.method(ffmpegMedia, 'resolveMediaBinaries', async () => ({}));
  const encode = t.mock.method(ffmpegMedia, 'extractVideoPosterFrame', async () => false);
  assert.equal((await thumb(file)).status, 404);
  assert.equal(encode.mock.callCount(), 0);
  tools.mock.mockImplementation(async () => ({ ffmpeg: 'ffmpeg' }));
  assert.equal((await thumb(file)).status, 404);
  assert.equal((await thumb(file, 320)).status, 404);
  assert.equal(encode.mock.callCount(), 1);
  await writeFile(path.join(project.rootDir, file), 'different contents');
  assert.equal((await thumb(file)).status, 404);
  assert.equal(encode.mock.callCount(), 2);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 61_000);
  assert.equal((await thumb(file)).status, 404);
  assert.equal(encode.mock.callCount(), 3);
});

test('project poster extraction preserves the job cancellation signal', async t => {
  if (!(await resolveMediaBinaries()).ffmpeg) return t.skip('Requires FFmpeg');
  const { root } = await thumbnailServer(t);
  const input = path.join(root, 'source.mp4');
  const poster = path.join(root, 'poster.jpg');
  await writeFile(input, VALID_MP4_BUFFER);
  const signal = AbortSignal.abort(new Error('cancel poster'));
  await assert.rejects(ffmpegMedia.extractVideoPosterFrame(input, poster, signal), /cancel poster/);
  await assert.rejects(fs.stat(poster), { code: 'ENOENT' });
});

test('thumbnail publishing retries Windows sharing violations and removes temporary files', async t => {
  if (!(await resolveMediaBinaries()).ffmpeg) return t.skip('Requires FFmpeg');
  const { dir, project, thumb } = await thumbnailServer(t);
  const file = 'assets/videos/retry.mp4';
  await writeFile(path.join(project.rootDir, file), VALID_MP4_BUFFER);
  t.mock.property(process, 'platform', 'win32');
  const rename = fs.rename;
  let calls = 0;
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to.startsWith(dir) && ++calls === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    await rename(from, to);
  });
  assert.equal((await thumb(file)).status, 200);
  assert.equal(calls, 2);
  assert.equal((await readdir(dir)).length, 1);
});

test('thumbnail queue discards abandoned jobs but preserves a coalesced live request', async () => {
  const queue = new ThumbnailQueue();
  const gate = Promise.withResolvers<Buffer>();
  const signal = new AbortController().signal;
  const first = queue.run('first', signal, () => gate.promise);
  const second = queue.run('second', signal, () => gate.promise);
  const calls: string[] = [];
  const encode = (key: string) => async () => {
    calls.push(key);
    return Buffer.from(key);
  };
  const cancel = new AbortController();
  const abandoned = queue.run('gone', cancel.signal, encode('gone'));
  const merged = queue.run('shared', cancel.signal, encode('shared'));
  const live = queue.run('shared', signal, encode('duplicate'));
  assert.deepEqual(calls, []);
  cancel.abort();
  await Promise.all([abandoned, merged].map(p => assert.rejects(p, { name: 'AbortError' })));
  gate.resolve(Buffer.alloc(1));
  await Promise.all([first, second]);
  assert.equal((await live).toString(), 'shared');
  assert.deepEqual(calls, ['shared']);
});

test('aborting the last HTTP request stops the running encode without caching a failure', async t => {
  const { project, thumb } = await thumbnailServer(t);
  const file = 'assets/videos/abort.mp4';
  await writeFile(path.join(project.rootDir, file), VALID_MP4_BUFFER);
  const started = Promise.withResolvers<AbortSignal>();
  t.mock.method(ffmpegMedia, 'resolveMediaBinaries', async () => ({ ffmpeg: 'ffmpeg' }));
  const encode = t.mock.method(ffmpegMedia, 'extractVideoPosterFrame', async () => false);
  encode.mock.mockImplementationOnce(async (_file: string, _output: string, signal?: AbortSignal) => {
    assert.ok(signal);
    started.resolve(signal);
    return new Promise<boolean>(resolve => signal.addEventListener('abort', () => resolve(false)));
  });
  const controller = new AbortController();
  const request = thumb(file, 480, undefined, controller.signal);
  const shared = await started.promise;
  controller.abort();
  assert.equal(shared.aborted, true);
  await request;
  assert.equal((await thumb(file)).status, 404);
  assert.equal(encode.mock.callCount(), 2);
});

test('thumbnail maintenance evicts oldest over quota and sweeps orphans without touching covers or links', async t => {
  const { dir, project, root } = await thumbnailServer(t);
  await mkdir(dir, { recursive: true });
  const source = 'assets/images/retained.png';
  const original = path.join(project.rootDir, source);
  await writeFile(original, makeValidPng());
  const name = (size: number) => prefix(source) + 'a'.repeat(24) + '-' + size + '.png';
  const old = path.join(dir, name(320));
  const recent = path.join(dir, name(480));
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, path.join(dir, name(640)), 'junction');
  await writeFile(path.join(dir, 'cover-project.jpg'), 'project cover');
  await writeFile(path.join(dir, '.thumb-unrelated.jpg'), 'unmanaged');
  await writeFile(old, '');
  await fs.truncate(old, 128 * 1024 * 1024);
  await fs.utimes(old, 1, 1);
  await writeFile(recent, 'cached');
  await maintainThumbnails(dir);
  assert.deepEqual((await readdir(dir)).sort(), [name(480), name(640), '.thumb-unrelated.jpg', 'cover-project.jpg'].sort());
  await rm(original);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 3_600_001);
  await maintainThumbnails(dir);
  assert.deepEqual((await readdir(dir)).sort(), [name(640), '.thumb-unrelated.jpg', 'cover-project.jpg'].sort());
  assert.ok((await fs.lstat(path.join(dir, name(640)))).isSymbolicLink());
});
