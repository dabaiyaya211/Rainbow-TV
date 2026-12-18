import assert from 'node:assert/strict';
import test from 'node:test';
import type { CanvasDocument, WorkflowJob } from '../shared/types.ts';
import { checkFrameChoice, frameReason, frameSnapshot, type QueuedFrame } from '../web/src/components/remake/frame-actions.ts';

const source = {
  id: 'c', projectId: 'p', revision: 'initial',
  nodes: [
    { id: 'adapt-shot-2-img', data: { status: 'completed', model: 'photo', outputAssets: [{ id: 'img' }] } },
    { id: 'adapt-shot-2-vid', data: { status: 'error', model: 'movie',
      adaptFrameReview: { frameId: 'img', status: 'hold', key: 'pair', correction: '调整动作' } } },
    { id: 'adapt-shot-1-vid', data: { status: 'running' } },
  ], edges: [{ source: 'adapt-shot-2-img', target: 'adapt-shot-2-vid' }],
} as unknown as CanvasDocument;
const done = structuredClone(source);
done.revision = 'final';
done.nodes[2].data.status = 'completed';
const batch = { id: 'batch', kind: 'workflow', status: 'completed', projectId: 'p', canvasId: 'c' } as WorkflowJob;
const item: QueuedFrame = { number: 2, choice: 'redraw', batchId: batch.id, scope: 'original', snapshot: frameSnapshot(source, 2)! };

test('frame actions can run after unrelated work finishes but cannot interrupt or follow a cancelled batch', () => {
  assert.ok(item.snapshot);
  assert.equal(checkFrameChoice(item, done, [batch], 'original'), undefined);
  assert.ok(checkFrameChoice(item, source, [batch], 'original'));
  for (const status of ['running', 'queued', 'cancelled'] as const) {
    assert.ok(checkFrameChoice(item, done, [{ ...batch, status }], 'original'));
  }
  assert.ok(checkFrameChoice(item, done, [], 'original'));
  assert.ok(checkFrameChoice(item, done, [batch], 'other'));
});

test('changed frames, inputs, suggestions or models invalidate old queue choices', () => {
  for (const update of [
    (c: CanvasDocument) => { c.nodes[0].data.outputAssets![0].id = 'changed'; },
    (c: CanvasDocument) => { c.nodes[0].data.stale = true; },
    (c: CanvasDocument) => { c.nodes[0].data.prompt = 'different'; },
    (c: CanvasDocument) => { c.nodes[1].data.adaptFrameReview!.correction = 'different'; },
    (c: CanvasDocument) => { c.nodes[1].data.model = 'other'; },
    (c: CanvasDocument) => { c.edges = []; },
  ]) {
    const edited = structuredClone(done);
    update(edited);
    assert.ok(checkFrameChoice(item, edited, [batch], 'original'));
  }
});

test('the frame notice avoids repeating the status and shot numbers', () => {
  assert.equal(frameReason('首帧待确认：第 7 镜第7镜她起身，第 8 镜第8镜仍坐着。'), '第 7 镜她起身，第 8 镜仍坐着。');
});
