import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { resolveMediaBinaries, stitchClips, videoEncoderArgs, type StitchOptions } from '../server/media/ffmpeg.ts';

const exec = promisify(execFile);
const { ffmpeg, ffprobe } = await resolveMediaBinaries();

test('opt-in audio seam ramps attenuate hard cuts only, preserving timeline, captions and transitions',
  { skip: !ffmpeg || !ffprobe }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-seams-'));
    t.after(() => rm(root, { force: true, recursive: true }));
    const width = 160, height = 120, fps = 24, rate = 44100;
    const input = path.join(root, 'tone.mkv');
    // Cut a low cosine at its crest. An abrupt step against AAC padding
    // produces a much larger adjacent-sample jump than the waveform itself.
    await exec(ffmpeg!, [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=s=160x120:r=24:d=1.5',
      '-f', 'lavfi', '-i', 'aevalsrc=0.5*cos(2*PI*100*t):s=44100:d=1.5',
      ...await videoEncoderArgs(ffmpeg!, width, height, fps), '-c:a', 'pcm_s16le', input,
    ]);
    const clips = [{ path: input, durationSec: 1 }, { path: input, trimStartSec: 0.25, trimEndSec: 1.25 }];
    const render = async (name: string, extra: Partial<StitchOptions>) => {
      const outputPath = path.join(root, name + '.mp4');
      const result = await stitchClips({
        outputPath, width, height, fps, clips, keepClipAudio: true,
        subtitles: [{ startSec: 0.65, endSec: 1.35, text: '跨过切点' }], ...extra,
      });
      const { stdout } = await exec(ffmpeg!, [
        '-v', 'error', '-i', outputPath, '-map', '0:a', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-',
      ], { encoding: 'buffer' });
      return { samples: new Int16Array(stdout.buffer, stdout.byteOffset, stdout.length / 2),
        seconds: result.durationSec, srt: await readFile(result.srtPath!, 'utf8') };
    };
    const original = await render('original', {});
    const smooth = await render('smooth', { smoothClipAudio: true });
    assert.equal(smooth.seconds, original.seconds);
    assert.equal(smooth.samples.length, original.samples.length);
    assert.equal(smooth.srt, original.srt);
    assert.match(smooth.srt, /00:00:00,650 --> 00:00:01,350/);
    const peakStep = (samples: Int16Array) => {
      let peak = 0;
      for (let i = Math.round(rate * 0.9); i < Math.round(rate * 1.1); i++) {
        peak = Math.max(peak, Math.abs(samples[i] - samples[i - 1]));
      }
      return peak;
    };
    const rawStep = peakStep(original.samples), smoothedStep = peakStep(smooth.samples);
    assert.ok(rawStep > 1000 && smoothedStep < rawStep / 2, JSON.stringify({ rawStep, smoothedStep }));
    // Either side still contains the full-level tone before/after the ramp.
    for (const sec of [0.25, 0.96, 1.09, 1.75]) {
      const start = Math.round(rate * sec);
      assert.ok(Math.max(...smooth.samples.subarray(start, start + 882)) > 8000);
    }
    const transition = [clips[0], { ...clips[1], transitionIn: 'fade', transitionDurationSec: 0.2 }];
    const base = await render('cross', { clips: transition });
    const same = await render('cross-smooth', { clips: transition, smoothClipAudio: true });
    assert.deepEqual(same.samples, base.samples);
  });
