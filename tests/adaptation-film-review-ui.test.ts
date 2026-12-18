import assert from 'node:assert/strict';
import test from 'node:test';
import {
  currentObservation, reviewNotice, reviewOptions, revisionFromIssue, seekFilm, supportsRevision,
} from '../web/src/components/remake/film-review.ts';
import type { AdaptProductionSettings, CanvasNodeData } from '../shared/types.ts';

test('show only observations of the selected, completed and current video asset', () => {
  const data: CanvasNodeData = {
    label: '', nodeType: 'editor', status: 'completed',
    outputAssets: [{ id: 'film-2', name: '', kind: 'video', relativePath: '', createdAt: '' }],
  };
  const check = { assetId: 'film-2', status: 'unavailable' };
  assert.equal(currentObservation(data, check), check);
  assert.equal(currentObservation(data, { ...check, assetId: 'film-1' }), undefined);
  assert.equal(currentObservation({ ...data, stale: true }, check), undefined);
  assert.equal(currentObservation({ ...data, status: 'error' }, check), undefined);
  assert.equal(currentObservation({ ...data, status: 'running' }, check), undefined);
  assert.equal(currentObservation({ ...data, outputAssets: [] }, check), undefined);
});

test('seek uses actual seconds including fractions, pauses playback and stays within the clip', () => {
  const calls: string[] = [];
  const player = {
    duration: 15, currentTime: 0,
    pause: () => { calls.push('pause'); }, scrollIntoView: () => { calls.push('scroll'); },
  };
  seekFilm(player, 7.25);
  assert.equal(player.currentTime, 7.25);
  assert.deepEqual(calls, ['pause', 'scroll']);
  seekFilm(player, 19);
  assert.equal(player.currentTime, 15);
  seekFilm(player, -1);
  assert.equal(player.currentTime, 0);
  seekFilm(player, NaN);
  assert.equal(calls.length, 6);
});

test('review feedback only prepares an editable note for an explicit existing shot', () => {
  const issue = { reason: '人物视线跳变', suggestion: '保持视线方向', shotNumber: 2 };
  assert.deepEqual(revisionFromIssue(issue, 2), { number: 2, note: '保持视线方向\n人物视线跳变' });
  for (const shotNumber of [undefined, 0, 3, 1.5]) {
    assert.equal(revisionFromIssue({ ...issue, shotNumber }, 2), undefined);
  }
  assert.equal(revisionFromIssue({ ...issue, reason: '字'.repeat(301) }, 2)?.note.length, 300);
});

test('director can revise built-in direct shots and matching single frames only', () => {
  const input = { id: 'frame', source: 'adapt-shot-1-img', target: 'adapt-shot-1-vid' };
  const direct = { mode: 'text-to-video' };
  assert.equal(supportsRevision(1, true, direct, [], false), true);
  assert.equal(supportsRevision(1, true, direct, [input], true), false);
  assert.equal(supportsRevision(1, false, {}, [input], true), true);
  assert.equal(supportsRevision(1, false, { mode: 'first-frame' }, [{ ...input, targetHandle: 'first_frame' }], true), true);
  assert.equal(supportsRevision(1, false, {}, [{ ...input, targetHandle: 'last_frame' }], true), false);
  assert.equal(supportsRevision(1, false, {}, [input], false), false);
  assert.equal(supportsRevision(1, false, {}, [{ ...input, source: 'another' }], true), false);
  assert.equal(supportsRevision(1, false, {}, [input, input], true), false);
  assert.equal(supportsRevision(1, false, { mode: 'first-last-frame' }, [input], true), false);
});

test('automatic paid retake requires an explicit choice and is reset when leaving that mode', () => {
  const notice = (mode: string) => reviewNotice(reviewOptions(mode) as AdaptProductionSettings);
  assert.deepEqual(reviewOptions('off'), { autoFilmReview: false, autoRetake: false });
  assert.deepEqual(reviewOptions('review'), { autoFilmReview: true, autoRetake: false });
  assert.deepEqual(reviewOptions('retake'), { autoFilmReview: true, autoRetake: true });
  assert.equal(notice('off'), '');
  assert.match(notice('review'), /不会自动重拍/);
  assert.match(notice('retake'), /最多多拍一段.*额外计费.*复审通过/);
});
