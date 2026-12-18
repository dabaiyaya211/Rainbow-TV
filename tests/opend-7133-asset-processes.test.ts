import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import type { AssetRef } from '../shared/types.ts';
import { makeValidPng } from './fixtures/media.ts';

for (const sources of [
  ['generated', 'generated'],
  ['generated', 'generated', 'generated'],
  ['generated', 'generated', 'uploaded'],
]) {
  test('OPEND-7133: independent writers preserve ' + sources.join(' + ') + ' across a ZIP round trip', {
    timeout: 30_000,
  }, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-asset-processes-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Concurrent images' });
    const inputs = sources.map((source, i) => ({
      source, nodeId: 'frame-' + i, color: i * 100,
      model: source === 'generated' ? 'mock/image-' + i : undefined,
      prompt: source === 'generated' ? 'Frame ' + i : undefined,
    }));
    for (const { nodeId, model, prompt } of inputs) {
      await store.addNode(project.id, canvas.id, { id: nodeId, type: 'image', data: { model, prompt } });
    }

    // Release all writers together after provider setup and import file preparation.
    const workers = inputs.map(({ nodeId, color, source }) => fork(
      new URL('./fixtures/asset-writer.ts', import.meta.url),
      [root, project.id, canvas.id, nodeId, String(color), source],
      { execArgv: ['--experimental-strip-types'], signal: t.signal },
    ));
    let ready = 0;
    const outputs = await Promise.all(workers.map(worker => new Promise<AssetRef>((resolve, reject) => {
      let output: AssetRef | undefined;
      worker.on('message', (message: 'ready' | AssetRef) => {
        if (message !== 'ready') output = message;
        else if (++ready === workers.length) for (const writer of workers) writer.send('start');
      });
      worker.once('error', reject);
      worker.once('exit', code => {
        if (code === 0 && output) resolve(output);
        else reject(new Error('Asset writer exited without saving an image (code ' + code + ')'));
      });
    })));
    assert.equal(new Set(outputs.map(item => item.id)).size, inputs.length);

    async function verify(reader: ProjectStore, projectId: string) {
      const { rootDir } = await reader.getProject(projectId);
      const loaded = await reader.getCanvas(projectId, canvas.id);
      const assets = await reader.listProjectAssets(projectId, { kind: 'image' });
      const index = await reader.readAssetIndex(rootDir);
      assert.equal(assets.length, inputs.length);
      assert.equal(Object.keys(index).length, inputs.length);
      for (const [i, { id, relativePath }] of outputs.entries()) {
        const { source, nodeId, color, model, prompt } = inputs[i];
        assert.deepEqual(await readFile(path.join(rootDir, relativePath)), makeValidPng(color));
        // The disk scan can still find every file when an index entry has been lost.
        const asset = assets.find(item => item.relativePath === relativePath);
        assert.equal(index[relativePath]?.id, id);
        assert.equal(index[relativePath]?.projectId, projectId);
        assert.equal(asset?.id, id);
        assert.equal(asset?.source, source);
        assert.equal(asset?.nodeId, nodeId);
        assert.equal(asset?.canvasId, canvas.id);
        assert.equal(asset?.model, model);
        assert.equal(asset?.prompt, prompt);
        const data = loaded.nodes.find(node => node.id === nodeId)?.data;
        assert.equal(data?.outputAssets?.[0]?.id, id);
        if (source === 'generated') assert.equal(data?.takeHistory?.[0]?.outputAssets?.[0]?.id, id);
      }
    }

    await verify(store, project.id);
    const reopened = new ProjectStore(root);
    await verify(reopened, project.id);
    const { buffer } = await exportProjectZip(reopened, project.id);
    const { project: restored } = await importProjectZip(reopened, buffer);
    assert.notEqual(restored.id, project.id);
    await verify(new ProjectStore(root), restored.id);
  });
}
