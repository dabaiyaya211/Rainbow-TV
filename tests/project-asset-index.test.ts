import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-asset-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Parallel takes' });
  const save = (i: number) => store.saveAssetBuffer(project.id, {
    filename: 'take-' + i + '.txt', buffer: Buffer.from(String(i)),
    source: 'generated', canvasId: canvas.id, nodeId: 'shot-' + i, model: 'opendesign:test',
  });
  return { store, project, canvas, save };
}

test('parallel saves and registrations retain every asset and its generation metadata', async t => {
  const { store, project, save } = await fixture(t);
  const first = await Promise.all(Array.from({ length: 8 }, (_, i) => save(i)));
  const before = await store.readAssetIndex(project.rootDir);
  assert.equal(Object.keys(before).length, first.length);

  const [registered, added] = await Promise.all([
    Promise.all(first.map((asset, i) => store.registerExistingAsset(project.id, asset.relativePath, {
      ...asset, durationSec: i + 1,
    }))),
    Promise.all(first.map((_, i) => save(i + first.length))),
  ]);
  const index = await store.readAssetIndex(project.rootDir);
  assert.equal(Object.keys(index).length, registered.length + added.length);
  for (const expected of [...registered, ...added]) {
    const actual = index[expected.relativePath];
    assert.equal(actual.id, expected.id);
    assert.equal(actual.durationSec, expected.durationSec);
    assert.equal(actual.canvasId, expected.canvasId);
    assert.equal(actual.nodeId, expected.nodeId);
    assert.equal(actual.model, expected.model);
    assert.equal(actual.source, 'generated');
  }
});

test('asset registration does not wait on an enclosing canvas mutation', { timeout: 5000 }, async t => {
  const { store, project, canvas, save } = await fixture(t);
  const asset = await save(0);
  await store.mutateCanvas(project.id, canvas.id, async () => {
    await store.registerExistingAsset(project.id, asset.relativePath, { ...asset, durationSec: 7 });
    return { patch: {}, meta: undefined };
  });
  assert.equal((await store.readAssetIndex(project.rootDir))[asset.relativePath].durationSec, 7);
});

test('parallel asset and cover writes inside a canvas mutation preserve the index and cover', { timeout: 5000 }, async t => {
  const { store, project, canvas, save } = await fixture(t);
  await store.mutateCanvas(project.id, canvas.id, async () => {
    await Promise.all([save(1), save(2), store.saveAssetBuffer(project.id, {
      filename: 'cover.png', buffer: Buffer.from('fixture'), source: 'generated', canvasId: canvas.id,
    })]);
    return { patch: { name: 'Updated' }, meta: undefined };
  });
  const index = await store.readAssetIndex(project.rootDir);
  assert.equal(Object.keys(index).length, 3);
  const updated = await store.getProject(project.id);
  assert.equal(updated.canvases[0].name, 'Updated');
  assert.ok(updated.coverAssetPath && index[updated.coverAssetPath]);
});
