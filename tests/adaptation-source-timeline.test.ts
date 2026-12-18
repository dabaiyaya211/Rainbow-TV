import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { extractActionEvidence } from '../server/remake/action-evidence.ts';
import { analyzeTimeline, availableReader, chapterWindows } from '../server/remake/episode-agent.ts';
import type { ProviderService } from '../server/providers/store.ts';

const basic = {
  file: 'unused', scratch: '', ffmpeg: '', offset: 0, duration: 180, hasAudio: true,
  system: 'director', sheet: 'c2hlZXQ=', cols: 1, times: [1, 179], cues: [],
};
const result = (duration: number) => ({
  modelUsed: 'opendesign:visual',
  data: {
    beats: [{ startSec: 0, endSec: duration, summary: '动作和结局' }],
    suggestions: ['甲', '乙', '丙'].map(title => ({ title })),
  },
});

test('model access follows the workspace catalog, not a subscriber name', async () => {
  const providers = (available: boolean, provider = 'opendesign') => ({
    listModels: async () => [{ id: provider + ':gemini-4-neon', available }],
  }) as unknown as ProviderService;
  assert.equal(await availableReader(providers(false)), false);
  assert.equal(await availableReader(providers(true, 'other')), false);
  assert.equal(await availableReader(providers(true)), true);
});

test('a long source keeps opening and ending even when a single short scene would fit the output', async () => {
  const windows = chapterWindows(3600);
  assert.equal(windows[0].startSec, 0);
  assert.equal(windows.at(-1)?.endSec, 3600);
  assert.ok(windows.slice(1).every((w,i) => w.startSec < windows[i].endSec));
  let calls = 0;
  const output = await analyzeTimeline(basic, async (messages, models) => {
    assert.deepEqual(models, ['visual']);
    assert.ok(!JSON.stringify(messages).includes('data:video'));
    if (++calls === 1) return result(50);
    assert.match(String(messages.at(-1)?.content), /片尾/);
    return result(180);
  }, ['visual'], false);
  assert.equal(calls, 2);
  assert.equal(output.coverageMode, 'frames');
  assert.equal(output.audioFallback, 'unavailable');
  assert.equal(output.audioSent, false);
  await assert.rejects(() => analyzeTimeline(basic, async () => result(20), ['visual'], false), /不完整/);
});

test('one video director can revisit the ending, and media rejection falls back without forwarding audio', async t => {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) return t.skip('ffmpeg unavailable');
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'opentv-whole-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const file = path.join(scratch, 'clip.mp4');
  await promisify(execFile)(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=96x64:r=8:d=86',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=86', '-c:v', 'libx264', '-c:a', 'aac', file]);
  const src = { ...basic, file, ffmpeg, scratch, offset: 3, duration: 82, times: [0, 81] };
  const sheet = await extractActionEvidence(ffmpeg, file, scratch, false, src.offset, src.duration);
  assert.ok(sheet.frames.at(-1)!.time > 81);
  let count = 0;
  const output = await analyzeTimeline(src, async (messages, models) => {
    assert.deepEqual(models, ['gemini-4-neon']);
    assert.match(JSON.stringify(messages.at(-1)), /data:video\/mp4/);
    if (++count === 1) return { modelUsed: 'opendesign:gemini-4-neon',
      data: { action: 'inspect', ranges: [{ startSec: 78, endSec: 82 }], reason: '辨认结尾' } };
    assert.match(JSON.stringify(messages.at(-1)), /78/);
    return result(82);
  }, ['visual'], true);
  assert.equal(output.reviewCount, 1);
  assert.equal(output.audioSent, true);
  const second = await analyzeTimeline(src, async (messages, models) => {
    if (models[0] === 'gemini-4-neon') throw new Error('transport failed');
    assert.doesNotMatch(JSON.stringify(messages), /data:video/);
    return result(82);
  }, ['visual'], true);
  assert.equal(second.audioFallback, 'failed');
  assert.equal(second.audioSent, false);
  const timeout = await analyzeTimeline(src, async (messages, models) => {
    if (models[0] === 'gemini-4-neon') throw new Error('The operation timed out at private-url');
    assert.doesNotMatch(JSON.stringify(messages), /data:video|private-url/);
    return result(82);
  }, ['visual'], true);
  assert.equal(timeout.audioFallback, 'timeout');
  assert.doesNotMatch(JSON.stringify(timeout), /private-url/);
});
