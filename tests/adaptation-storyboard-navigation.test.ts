import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildAdaptStoryboardPath,
  buildWorkspacePath,
  storyboardAdaptReturnPath,
} from '../web/src/router/paths.ts';

const workflow = { projectId: 'project-a', canvasId: 'canvas-a', runId: 'run-current' };
const meta = { sourceAnalysisId: 'adapt-source', sourceTitle: '原片', ...workflow };

test('storyboard URL survives reload and returns to the built run, not its source draft', () => {
  const path = buildAdaptStoryboardPath(workflow, meta.sourceAnalysisId, 'run-previous');
  const url = new URL(path, 'https://studio.invalid');
  assert.equal(url.pathname, buildWorkspacePath(workflow.projectId, 'storyboard', workflow.canvasId));
  assert.equal(storyboardAdaptReturnPath(url.search, workflow.canvasId, meta),
    '/remake?session=adapt-source&run=run-current');
  assert.equal(storyboardAdaptReturnPath(url.search, 'other-canvas', meta), null);
  assert.equal(storyboardAdaptReturnPath(url.search, workflow.canvasId, { ...meta, runId: 'another' }), null);
  assert.equal(storyboardAdaptReturnPath(url.search, workflow.canvasId, { ...meta, sourceAnalysisId: 'other' }), null);
});

test('ordinary storyboard visits and incomplete adaptation links have no return action', () => {
  const path = buildWorkspacePath(workflow.projectId, 'storyboard', workflow.canvasId);
  assert.equal(buildAdaptStoryboardPath(workflow), path);
  assert.equal(buildAdaptStoryboardPath({ ...workflow, runId: undefined }, 'adapt-source'), path);
  assert.equal(storyboardAdaptReturnPath('', workflow.canvasId), null);
  assert.equal(storyboardAdaptReturnPath('', 'other-canvas', meta), null);
  assert.equal(storyboardAdaptReturnPath('', workflow.canvasId, meta), '/remake?session=adapt-source&run=run-current');
  for (const search of ['?session=adapt-source&run=run-current', '?from=remake&session=adapt-source']) {
    assert.equal(storyboardAdaptReturnPath(search, workflow.canvasId, meta), null);
  }
});

test('legacy workflows can restore the explicit active run and never navigate to caller-supplied URLs', () => {
  const path = buildAdaptStoryboardPath({ ...workflow, runId: undefined }, 'adapt-source', 'run-legacy');
  const url = new URL(path, 'https://studio.invalid');
  url.searchParams.set('returnTo', '//outside.invalid');
  assert.equal(storyboardAdaptReturnPath(url.search, workflow.canvasId),
    '/remake?session=adapt-source&run=run-legacy');
  for (const invalid of ['//outside.invalid', '../escape', 'run-a&run=b', 'x'.repeat(81)]) {
    url.searchParams.set('run', invalid);
    assert.equal(storyboardAdaptReturnPath(url.search, workflow.canvasId), null);
  }
});
