import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { hostedApiPrefix } from '../shared/api-prefix.ts';
import { registerExamplePreviews, registerProductCovers } from '../server/example-previews.ts';

const prefix = hostedApiPrefix + '/examples';
const ids = ['short-drama-neon-rain', 'comic-drama-cyber-changan'];

test('mounted previews use only the four bundled files and support byte ranges', async () => {
  const app = new Hono();
  registerExamplePreviews(app);
  for (const id of ids) {
    const base = `${prefix}/${id}`;
    const poster = await app.request(base + '/poster.png');
    assert.equal(poster.status, 200);
    assert.equal(poster.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await poster.arrayBuffer()), await readFile(path.join('examples', id, 'thumb-2.png')));

    const url = base + '/preview.mp4';
    const head = await app.request(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-type'), 'video/mp4');
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    const size = Number(head.headers.get('content-length'));
    assert.ok(size > 1_000_000);
    for (const [range, start, end] of [
      ['0-15', 0, 15], ['-8', size - 8, size - 1], [`${size - 4}-`, size - 4, size - 1],
    ] as const) {
      const response = await app.request(url, { headers: { Range: 'bytes=' + range } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${size}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.length, end - start + 1);
      if (!start) assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
    }
    const pastEnd = await app.request(url, { headers: { Range: `bytes=${size}-` } });
    assert.equal(pastEnd.status, 416);
    assert.equal(pastEnd.headers.get('content-range'), `bytes */${size}`);
    assert.equal((await app.request(url, { method: 'POST' })).status, 404);
    assert.equal((await app.request(base + '/project.json')).status, 404);
  }
  for (const name of ['unknown', '..%2Fother', '%2e%2e%5Cother']) {
    assert.equal((await app.request(`${prefix}/${name}/preview.mp4`)).status, 404);
  }
});

test('mounted video previews work with just the packaged remake files', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-samples-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = new Hono();
  registerExamplePreviews(app, root);
  for (const id of ids) {
    await mkdir(path.join(root, id));
    await writeFile(path.join(root, id, 'final.mp4'), id);
    const response = await app.request(`${prefix}/${id}/preview.mp4`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), id);
  }
});

test('a bundled preview cannot escape its directory through a link', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'examples');
  await mkdir(root);
  await writeFile(path.join(dir, 'thumb-2.png'), 'outside');
  await symlink(dir, path.join(root, ids[0]), 'junction');
  const app = new Hono();
  registerExamplePreviews(app, root);
  assert.equal((await app.request(`${prefix}/${ids[0]}/poster.png`)).status, 404);
});

test('product media serves only the named covers and project stills', async () => {
  const api = new Hono();
  registerProductCovers(api, path.resolve('web/public'));
  for (const [file, type] of [['covers/neon-rain.jpg', 'image/jpeg'], ['stills/project-studio.webp', 'image/webp']]) {
    const response = await api.request('/' + file);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), type);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(path.join('web/public', file)));
  }
  assert.equal((await api.request('/stills/neon-rain.webp')).status, 404);
});

test('product media refuses links outside the distribution and non-files', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-covers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dist = path.join(dir, 'dist');
  await mkdir(path.join(dist, 'covers'), { recursive: true });
  await writeFile(path.join(dir, 'neon-rain.jpg'), 'outside');
  await symlink(path.join(dir, 'neon-rain.jpg'), path.join(dist, 'covers', 'neon-rain.jpg'), 'file');
  await mkdir(path.join(dist, 'covers', 'ab-compare.jpg'));
  await writeFile(path.join(dir, 'project-studio.webp'), 'outside');
  await symlink(dir, path.join(dist, 'stills'), 'junction');
  const api = new Hono();
  registerProductCovers(api, dist);
  for (const file of ['/covers/neon-rain.jpg', '/stills/project-studio.webp', '/covers/ab-compare.jpg']) {
    assert.equal((await api.request(file)).status, 404, file);
  }
});
