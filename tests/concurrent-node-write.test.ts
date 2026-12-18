import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CanvasRevisionConflictError, ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { sanitizeUserErrorMessage } from '../shared/media-limit.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';

async function setupTwoShotCanvas(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-concurrent-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Concurrent writes' });
  const ids = [project.id, canvas.id] as const;
  await store.addNode(...ids, { id: 'shot-1', type: 'image', data: { prompt: 'shot 1' } });
  const { canvas: ready } = await store.addNode(...ids, { id: 'shot-2', type: 'image', data: { prompt: 'shot 2' } });
  return { ids, store, revision: ready.revision! };
}

test('concurrent unguarded node runs save both outputs even when canvas.revision advances mid-flight', async t => {
  const { ids, store, revision: initialRevision } = await setupTwoShotCanvas(t);
  const shot1Entered = Promise.withResolvers<void>();
  const shot1Release = Promise.withResolvers<void>();
  const shot2Entered = Promise.withResolvers<void>();
  const shot2Release = Promise.withResolvers<void>();

  const providers: ProviderGatewayLike = {
    async generateText() { throw new Error('unexpected text call'); },
    async generateImage(input) {
      if (input.prompt === 'shot 1') {
        shot1Entered.resolve();
        await shot1Release.promise;
      } else {
        shot2Entered.resolve();
        await shot2Release.promise;
      }
      return {
        model: 'mock-image',
        outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }],
      };
    },
    async generateVideo() { throw new Error('unexpected video call'); },
    async generateAudio() { throw new Error('unexpected audio call'); },
  };

  const executor = new WorkflowExecutor(store, providers);

  // Start shot-1 from initialRevision; wait until it marks itself running (bumping revision).
  const run1 = executor.runNode(...ids, 'shot-1', { expectedRevision: initialRevision });
  await shot1Entered.promise;
  const revAfterShot1Start = (await store.getCanvas(...ids)).revision!;
  assert.notEqual(revAfterShot1Start, initialRevision);

  // Start shot-2 while shot-1 is still generating, using the latest revision at launch.
  const run2 = executor.runNode(...ids, 'shot-2', { expectedRevision: revAfterShot1Start });
  await shot2Entered.promise;

  // Finish shot-2 first, then shot-1 — neither may throw CanvasRevisionConflictError or drop its asset.
  shot2Release.resolve();
  const res2 = await run2;
  shot1Release.resolve();
  const res1 = await run1;

  assert.equal(res1.node.data.status, 'completed');
  assert.equal(res2.node.data.status, 'completed');
  assert.equal(res1.node.data.outputAssets?.length, 1);
  assert.equal(res2.node.data.outputAssets?.length, 1);

  const finalCanvas = await store.getCanvas(...ids);
  const finalShot1 = finalCanvas.nodes.find((n) => n.id === 'shot-1');
  const finalShot2 = finalCanvas.nodes.find((n) => n.id === 'shot-2');
  assert.equal(finalShot1?.data.status, 'completed');
  assert.equal(finalShot1?.data.outputAssets?.length, 1);
  assert.equal(finalShot2?.data.status, 'completed');
  assert.equal(finalShot2?.data.outputAssets?.length, 1);
});

test('an unrelated canvas edit during an unguarded node run does not drop the finished output, while stale launch revision still rejects', async t => {
  const { ids, store, revision: initialRevision } = await setupTwoShotCanvas(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const providers: ProviderGatewayLike = {
    async generateText() { throw new Error('unexpected text call'); },
    async generateImage() {
      entered.resolve();
      await release.promise;
      return {
        model: 'mock-image',
        outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }],
      };
    },
    async generateVideo() { throw new Error('unexpected video call'); },
    async generateAudio() { throw new Error('unexpected audio call'); },
  };

  const executor = new WorkflowExecutor(store, providers);

  // Stale expectedRevision at launch must still fail immediately before dispatch.
  await assert.rejects(
    executor.runNode(...ids, 'shot-1', { expectedRevision: 'stale-revision-sha' }),
    CanvasRevisionConflictError,
  );

  // Launch with current revision, then apply an unrelated canvas edit while running.
  const run = executor.runNode(...ids, 'shot-1', { expectedRevision: initialRevision });
  await entered.promise;
  await store.updateNode(...ids, 'shot-2', { data: { prompt: 'edited while shot-1 runs' } });
  release.resolve();

  const res = await run;
  assert.equal(res.node.data.status, 'completed');
  assert.equal(res.node.data.outputAssets?.length, 1);

  const finalCanvas = await store.getCanvas(...ids);
  assert.equal(finalCanvas.nodes.find((n) => n.id === 'shot-1')?.data.outputAssets?.length, 1);
  assert.equal(finalCanvas.nodes.find((n) => n.id === 'shot-2')?.data.prompt, 'edited while shot-1 runs');
});

test('sanitizeUserErrorMessage replaces raw Canvas revision conflict SHA copy with friendly localized messages', () => {
  const raw =
    'Canvas revision conflict: expected 57f5d3a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9, ' +
    'but current canvas revision is 99887766554433221100aabbccddeeff99887766554433221100aabbccddeeff. Re-read the canvas before writing.';

  const zh = sanitizeUserErrorMessage(raw, true);
  const en = sanitizeUserErrorMessage(raw, false);

  assert.ok(zh && !/[0-9a-f]{16,}/i.test(zh) && !zh.includes('Canvas revision conflict'));
  assert.ok(en && !/[0-9a-f]{16,}/i.test(en) && !en.includes('57f5d3'));
  assert.equal(sanitizeUserErrorMessage('Network timeout', false), 'Network timeout');
  assert.equal(sanitizeUserErrorMessage(undefined, true), undefined);
});
