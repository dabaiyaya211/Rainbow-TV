import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../server/index.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

test('OPEND-7409: paused editor paints the current frame on entry and across project boundaries', async t => {
  const executablePath = process.env.CHROME_PATH;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires npm run build and CHROME_PATH');
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-editor-preview-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, TMPDIR: process.env.TMPDIR, PATH: process.env.PATH, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  fixture.trackStudio(studio);
  const { project, canvas } = await studio.store.createProject({ name: 'Cut' });
  const { project: source } = await studio.store.createProject({ name: 'Footage' });

  function makeClip(file: string, first: string, second: string) {
    execFileSync(ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', `color=c=${first}:d=5:s=320x180:r=24`,
      '-vf', `drawbox=color=${second}:t=fill:enable='gte(t,2)'`, '-c:v', 'libx264', file,
    ]);
  }
  makeClip(path.join(source.rootDir, 'assets/source.mp4'), 'red', 'lime');
  makeClip(path.join(project.rootDir, 'assets/local.mp4'), 'blue', 'yellow');

  const shots = [
    // 0.1.0 timelines identified the other project only through the thumbnail URL.
    { assetPath: 'assets/source.mp4', thumbnailUrl: `/api/projects/${source.id}/assets/file?path=assets%2Fsource.mp4` },
    { assetPath: 'assets/local.mp4' },
    // Only the local copy exists for this source reference.
    { assetPath: 'assets/local.mp4', sourceProjectId: source.id },
    { assetPath: 'assets/source.mp4', sourceProjectId: source.id },
  ];
  await studio.store.updateCanvas(project.id, canvas.id, {
    nodes: [{
      id: 'editor', type: 'editor', position: { x: 460, y: 100 },
      data: {
        nodeType: 'editor', status: 'idle', label: 'Cut',
        editorTimeline: {
          aspectRatio: '16:9', resolution: '1080p', fps: 24, subtitles: [],
          clips: shots.map((shot, i) => ({
            ...shot, id: `clip-${i}`, label: `Shot ${i}`, track: 'video', kind: 'video',
            startSec: i * 5, durationSec: 5, sourceDurationSec: 5,
          })),
        },
      },
    }],
    edges: [],
  });

  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  const stitches: string[] = [];
  page.on('request', req => {
    if (new URL(req.url()).pathname.endsWith('/stitch')) stitches.push(req.url());
  });
  const checked: string[] = [];
  page.on('request', req => {
    if (req.method() === 'HEAD') checked.push(req.url());
  });
  await page.locator('.otv-editor-card-actions button:last-child').click();
  await page.waitForFunction(() => {
    const toast = document.querySelector('.otv-toast-stack')?.textContent;
    return toast?.includes('Shot 2') && toast.includes('00:10.00');
  }, { timeout: 5000 });
  assert.ok(checked.some(url => url.includes(`/projects/${source.id}/assets/file?path=assets%2Flocal.mp4`)));
  assert.deepEqual(stitches, []);
  await page.locator('.otv-editor-card-actions button').click();
  await page.waitForSelector('.otv-ve-ruler-lane', { visible: true });

  async function expectFrame(timecode: string, rgb: number[]) {
    await page.waitForFunction(expected => {
      const v = document.querySelector<HTMLVideoElement>('.otv-ve-stage-layer video');
      return document.querySelector('.otv-ve-timecode-now')?.textContent === expected &&
        v?.paused && !v.seeking && v.readyState >= 2;
    }, { timeout: 10_000 }, timecode);
    // Check the composited preview. A decoded video or a visible thumbnail alone is insufficient.
    const frame = await page.$('.otv-ve-stage-frame');
    assert.ok(frame);
    const png = await frame.screenshot();
    const pixel = execFileSync(ffmpeg, [
      '-v', 'error', '-i', 'pipe:0', '-vf', 'crop=2:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ], { input: png }).subarray(0, 3);
    assert.ok(rgb.every((channel, i) => Math.abs(pixel[i] - channel) < 20),
      `Expected RGB ${rgb} at ${timecode}, got ${[...pixel]}`);
  }

  await expectFrame('00:00.00', [255, 0, 0]);
  const { x, width } = await page.$eval('.otv-ve-clip-video', el => el.getBoundingClientRect().toJSON());
  const y = await page.$eval('.otv-ve-ruler-lane', el => el.getBoundingClientRect().top + 10);
  const dragTo = (sec: number) => page.mouse.move(Math.round(x + width * sec / 5), y);
  await dragTo(0);
  await page.mouse.down();
  await dragTo(2.4);
  await expectFrame('00:02.09', [0, 255, 0]);
  await dragTo(6);
  await expectFrame('00:06.00', [0, 0, 255]);
  await dragTo(8);
  await expectFrame('00:08.00', [255, 255, 0]);
  await dragTo(13);
  // The source has no local.mp4. Never paint Cut's yellow frame in its place.
  await page.waitForFunction(() => document.querySelector('.otv-ve-stage-empty')?.textContent?.includes('Shot 2'));
  assert.equal(await page.$('.otv-ve-stage-layer video'), null);
  await dragTo(16);
  await expectFrame('00:16.00', [255, 0, 0]);
  // A single pixel of movement can cross a frame boundary while paused.
  await dragTo(1.98);
  await expectFrame('00:01.23', [255, 0, 0]);
  await dragTo(2);
  await page.mouse.up();
  await expectFrame('00:02.00', [0, 255, 0]);

  const missing = '.otv-ve-clip-video.is-missing';
  await page.waitForSelector(missing);
  const titles = await page.$$eval(missing, clips => clips.map(c => c.getAttribute('title')));
  assert.equal(titles.length, 1);
  assert.match(titles[0]!, /Shot 2.*local\.mp4/);
  await page.click('[data-testid="render-export-btn"]');
  await page.waitForSelector(missing + '.is-selected');
  await page.waitForFunction(() => document.querySelector('.otv-ve-timecode-now')?.textContent === '00:10.00');
  assert.deepEqual(stitches, []);
});
