import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clampMediaTime,
  computeScrubberStep,
  formatMediaTime,
} from '../web/src/utils/mediaPlayback.ts';

describe('mediaPlayback helpers', () => {
  it('scales scrubber step smoothly for sub-second and standard durations', () => {
    assert.equal(computeScrubberStep(0.333333), 0.0017);
    assert.equal(computeScrubberStep(1), 0.005);
    assert.equal(computeScrubberStep(5), 0.025);
    assert.equal(computeScrubberStep(10), 0.05);
    assert.equal(computeScrubberStep(60), 0.05);
    assert.equal(computeScrubberStep(0), 0.01);
    assert.equal(computeScrubberStep(-1), 0.01);
    assert.equal(computeScrubberStep(Number.NaN), 0.01);
  });

  it('clamps media playback timestamps safely within valid bounds', () => {
    assert.equal(clampMediaTime(-2, 5), 0);
    assert.equal(clampMediaTime(Number.NaN, 5), 0);
    assert.equal(clampMediaTime(Number.POSITIVE_INFINITY, 5), 0);
    assert.equal(clampMediaTime(2.5, 5), 2.5);
    assert.equal(clampMediaTime(7, 5), 5);
    assert.equal(clampMediaTime(3.2, 0), 3.2);
  });

  it('formats sub-second clips with tenths of a second and standard clips as m:ss', () => {
    assert.equal(formatMediaTime(0, 0.333333), '0.0s');
    assert.equal(formatMediaTime(0.15, 0.333333), '0.1s');
    assert.equal(formatMediaTime(0.16, 0.333333), '0.2s');
    assert.equal(formatMediaTime(0.333333, 0.333333), '0.3s');
    assert.equal(formatMediaTime(0.9, 0.333333), '0.3s');

    assert.equal(formatMediaTime(0, 10), '0:00');
    assert.equal(formatMediaTime(5.9, 10), '0:05');
    assert.equal(formatMediaTime(65), '1:05');
    assert.equal(formatMediaTime(-1), '0:00');
    assert.equal(formatMediaTime(Number.NaN), '0:00');
  });
});
