import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../server/index.ts';
import { resolveMediaBinaries, stitchClips } from '../server/media/ffmpeg.ts';
import { storagePrefix } from '../web/src/store/preferences.ts';
import { makeValidPng, makeValidWav } from './fixtures/media.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

test('OPEND-7150: preview mute advances playback without editing the clip or following it to another canvas', async t => {
  const executablePath = process.env.CHROME_PATH;
  const screenshots = process.env.OPENTV_SCREENSHOTS;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires npm run build and CHROME_PATH');
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-preview-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, PATH: process.env.PATH, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Audio preview' });
  const other = await store.createCanvas(project.id, { activate: false });
  const wav = makeValidWav(8);
  for (let i = 0; i < 8 * 8000; i++) wav.writeInt16LE(Math.round(8000 * Math.sin(i * 0.3)), 44 + 2 * i);
  const audio = await store.saveAssetBuffer(project.id, { filename: 'tone.wav', buffer: wav });
  const tracks = ['voiceover', 'bgm', 'sfx'] as const;
  for (const [index, track] of tracks.entries()) {
    const node = {
      id: track, type: 'audio' as const, position: { x: 20, y: 180 * index },
      data: {
        label: track, audioTrackKind: track,
        mode: ['text-to-speech', 'text-to-music', 'text-to-sfx'][index],
        model: ['google/gemini-2.5-flash-tts', 'minimax/music-3.0', 'elevenlabs/sfx-v3/text-to-sound-effects'][index],
        outputAssets: [audio],
      },
    };
    await store.addNode(project.id, canvas.id, node);
    if (!index) await store.addNode(project.id, other.id, node);
  }
  const before = await store.getCanvas(project.id, canvas.id);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1380, height: 900 });
  await page.evaluateOnNewDocument(prefix => localStorage.setItem(prefix + 'locale', 'en-US'), storagePrefix);
  await page.goto(new URL('/projects/' + project.id + '/canvas/' + canvas.id, url).href);
  const buttons = '.otv-audio-mute-btn';
  await page.waitForFunction(sel => document.querySelectorAll(sel).length === 3, { timeout: 10_000 }, buttons);
  for (const track of tracks) {
    const selector = '.react-flow__node[data-id="' + track + '"]';
    const el = await page.waitForSelector(selector + ' audio');
    assert.ok(el);
    const mute = selector + ' ' + buttons;
    await page.locator(selector + ' .otv-audio-play-btn').click();
    await el.evaluate(audio => { (audio as HTMLAudioElement).currentTime = 3; });
    await page.locator(mute).click();
    const mutedAt = await el.evaluate(audio => (audio as HTMLAudioElement).currentTime);
    await page.waitForFunction((element, start) => {
      const player = element as HTMLAudioElement;
      return player.muted && !player.paused && player.currentTime > start + 0.2;
    }, {}, el, mutedAt);
    if (track === 'voiceover' && screenshots) {
      await page.screenshot({ path: path.join(screenshots, 'preview-muted.png') });
    }
    assert.equal(await page.$eval(mute, button => button.getAttribute('aria-label')), 'Unmute preview');
    assert.equal(await page.$$eval('.otv-audio-player audio', items => items.filter(item => (item as HTMLAudioElement).muted).length), 1);
    await page.locator(mute).click();
    assert.ok(await el.evaluate(audio => {
      const player = audio as HTMLAudioElement;
      return !player.muted && !player.paused && player.currentTime > 3.2;
    }));
    await page.locator(selector + ' .otv-audio-play-btn').click();
  }
  const original = await page.waitForSelector('.react-flow__node[data-id="voiceover"] audio');
  assert.ok(original);
  await page.locator('.react-flow__node[data-id="voiceover"] .otv-audio-play-btn').click();
  await page.locator('.react-flow__node[data-id="voiceover"] ' + buttons).click();
  // Mix the source while its preview is muted. Check PCM samples, not just the presence of an audio stream.
  const { ffmpeg } = await resolveMediaBinaries();
  assert.ok(ffmpeg);
  const still = path.join(home, 'clip.png');
  await writeFile(still, makeValidPng());
  const result = await stitchClips({
    clips: [{ path: still, durationSec: 1 }], width: 96, height: 96,
    audioTracks: [{ path: path.join(project.rootDir, audio.relativePath), role: 'voiceover' }],
    outputPath: path.join(home, 'export.mp4'),
  });
  const samples = execFileSync(ffmpeg, ['-v', 'error', '-i', result.outputPath, '-vn', '-f', 's16le', '-']);
  assert.ok(new Int16Array(samples.buffer, samples.byteOffset, samples.length / 2).some(sample => Math.abs(sample) > 500));
  await page.locator('[data-testid="canvas-switcher-btn"]').click();
  await page.locator(`[data-testid="canvas-menu-item-${other.id}"]`).click();
  await page.waitForFunction(el => !el.isConnected && (el as HTMLAudioElement).paused, {}, original);
  await page.waitForSelector(buttons);
  assert.ok(await page.$eval('.otv-audio-player audio', el => !(el as HTMLAudioElement).muted));
  assert.deepEqual((await store.getCanvas(project.id, canvas.id)).nodes, before.nodes);
  assert.deepEqual(await readFile(path.join(project.rootDir, audio.relativePath)), wav);
});
