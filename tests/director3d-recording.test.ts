import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { launchBrowser } from './helpers/browser.ts';
import { buildOpenDesignVideoPayload, normalizeOpenDesignRow } from '../server/providers/opendesign.ts';
import { createServer } from '../server/index.ts';
import { probeMedia, resolveMediaBinaries } from '../server/media/ffmpeg.ts';

async function subjectBounds(ffmpeg: string, file: string) {
  // Measure the green actor in the first decoded frame, including its offset
  // from the center. A fixed output size alone can still hide a zoom change.
  const { stdout } = await promisify(execFile)(ffmpeg, [
    '-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'scale=320:180',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
  ], { encoding: 'buffer' });
  const bounds = [320, 180, 0, 0];
  for (let i = 0; i < stdout.length; i += 3) {
    if (stdout[i + 1] < Math.max(stdout[i], stdout[i + 2]) + 40) continue;
    const x = (i / 3) % 320;
    const y = Math.floor(i / 3 / 320);
    bounds[0] = Math.min(x, bounds[0]);
    bounds[1] = Math.min(y, bounds[1]);
    bounds[2] = Math.max(x, bounds[2]);
    bounds[3] = Math.max(y, bounds[3]);
  }
  return bounds;
}

test('Director 3D records the camera gate into the uploaded MP4 and both video nodes', async (t) => {
  const chrome = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find((p) => p && existsSync(p));
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!chrome || !existsSync(path.join(webDistDir, 'index.html')) || !ffmpeg || !ffprobe) {
    return t.skip('Requires Chrome, web/dist, FFmpeg and ffprobe');
  }

  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-director-recording-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = await createServer({
    projectsDir: path.join(root, 'projects'),
    configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'),
    webDistDir,
    enableWatcher: false,
    tracking: { spmA: null },
  });
  t.after(() => server.close());
  const { port } = await server.listen(0);
  const browser = await launchBrowser(t, {
    executablePath: chrome,
    args: ['--no-sandbox', '--enable-unsafe-swiftshader'],
  });

  let firstBounds: number[] | undefined;
  for (const [width, height, aspectRatio, mode] of [
    [1440, 920, '16:9', 'camera'],
    [1280, 800, '16:9', 'camera'],
    [1280, 800, '16:9', 'director'],
    [1280, 800, '9:16', 'director'],
    [1440, 920, '1:1', 'camera'],
    [1280, 800, '2.39:1', 'camera'],
  ] as const) {
    await t.test(`${width}x${height} ${mode} ${aspectRatio}`, async (st) => {
      const { store } = server;
      const { project, canvas } = await store.createProject({ name: 'Camera gate' });
      await store.addNode(project.id, canvas.id, {
        type: 'stage3d',
        position: { x: 100, y: 100 },
        data: {
          label: 'Stage',
          stage3d: {
            actors: [
              { id: 'subject', label: 'Subject', color: '#00ff00', position: [0, 0, 0] },
            ],
            activeCameraId: aspectRatio === '16:9' ? 'b' : 'a',
            startCameraId: 'b',
            endCameraId: 'a',
            cameras: [
              { id: 'a', label: 'A', position: [3.8, 2.4, 4.2], target: [0, 1, 0], aspectRatio },
              { id: 'b', label: 'B', position: [-2.6, 1.65, 3.2], target: [0.6, 1, -0.3] },
            ],
          },
        },
      });
      const page = await browser.newPage();
      st.after(() => page.close());
      await page.setViewport({ width, height, deviceScaleFactor: aspectRatio === '1:1' ? 2 : 1 });
      await page.goto(`http://127.0.0.1:${port}/projects/${project.id}/canvas/${canvas.id}`);
      await page.locator('[data-testid="open-director-3d-btn"]').click();
      await page.waitForSelector('.otv-d3d-canvas-host canvas');
      if (mode === 'camera') {
        await page.locator('[data-testid="d3d-mode-camera"]').click();
        await page.waitForSelector('.otv-d3d-cinema-gate');
      }
      const viewport = await page.$eval('.otv-d3d-canvas-host canvas', (el) =>
        `${el.clientWidth}x${el.clientHeight}`);
      if (aspectRatio === '16:9' && mode === 'camera') {
        // Allow the animated transition into camera B to finish.
        await delay(500);
        await page.locator('[data-testid="d3d-capture-to-canvas-btn"]').click();
        await page.waitForSelector('[data-testid="d3d-capture-to-canvas-btn"]:enabled');
      }
      await page.$$eval('.otv-d3d-shell button', (buttons) => {
        const record = buttons.find((el) => /Record A→B|录制 A→B 运镜/.test(el.textContent ?? ''));
        if (!(record instanceof HTMLButtonElement) || record.disabled) throw new Error('Record unavailable');
        record.click();
      });

      const videos = async () => (await store.getCanvas(project.id, canvas.id)).nodes
        .filter((node) => node.type === 'video');
      let nodes = await videos();
      const deadline = Date.now() + 45_000;
      while (nodes.length < 2 && Date.now() < deadline) {
        await delay(250);
        nodes = await videos();
      }
      assert.equal(nodes.length, 2);
      const asset = nodes.find((node) => node.data.outputAssets?.length)?.data.outputAssets?.[0];
      assert.ok(asset && asset.relativePath.endsWith('.mp4'));
      const file = await store.resolveAssetAbsolutePath(project.id, asset.relativePath);
      const media = await probeMedia(file);
      st.diagnostic(`viewport ${viewport} -> ${media.videoCodec} ${media.width}x${media.height}`);
      assert.equal(media.videoCodec, 'h264');
      await promisify(execFile)(ffmpeg, ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-']);
      const [w, h] = aspectRatio.split(':').map(Number);
      assert.ok(
        Math.abs(media.width / media.height / (w / h) - 1) <= 0.01,
        `Expected ${aspectRatio} from viewport ${viewport}, got ${media.width}x${media.height}`,
      );
      if (aspectRatio === '9:16') {
        // A successful decode alone won't detect chroma corruption during scaling.
        const { stdout } = await promisify(execFile)(ffmpeg, [
          '-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'scale=90:160',
          '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
        ], { encoding: 'buffer' });
        // The studio backdrop in the top-left corner should be dark.
        assert.ok(stdout.subarray(0, 90 * 3 * 10).every((v) => v < 80));
      }
      if (aspectRatio === '16:9' && mode === 'camera') {
        const bounds = await subjectBounds(ffmpeg, file);
        st.diagnostic(`subject bounds ${bounds}`);
        assert.ok(bounds[3] - bounds[1] > 40);
        const still = (await store.getCanvas(project.id, canvas.id)).nodes
          .find((n) => n.type === 'image')?.data.outputAssets?.[0];
        assert.ok(still);
        const stillFile = await store.resolveAssetAbsolutePath(project.id, still.relativePath);
        const stillBounds = await subjectBounds(ffmpeg, stillFile);
        st.diagnostic(`still bounds ${stillBounds}`);
        assert.ok(bounds.every((v, i) => Math.abs(v - stillBounds[i]) <= 3));
        firstBounds ??= bounds;
        assert.ok(bounds.every((v, i) => Math.abs(v - firstBounds![i]) <= 3));
      }
      assert.deepEqual(nodes.map((node) => node.data.aspectRatio), [aspectRatio, aspectRatio]);
      if (aspectRatio === '2.39:1') {
        const restyle = nodes.find((n) => n.data.mode === 'video-to-video');
        assert.equal(restyle?.data.model, 'opendesign:happywan');
        const model = normalizeOpenDesignRow({
          model: 'happywan', kind: 'video',
          capabilities: { ratios: { values: ['16:9', '9:16', 'adaptive'], default: '16:9' } },
        });
        assert.ok(model);
        const payload = buildOpenDesignVideoPayload({
          modelId: 'happywan', prompt: '', mode: restyle.data.mode,
          aspectRatio: restyle.data.aspectRatio, videos: [{ asset_id: asset.id, role: 'reference' }],
        }, model);
        assert.equal(payload.ratio, 'adaptive');
        await page.keyboard.press('Escape');
        await page.waitForSelector('.otv-d3d-shell', { hidden: true });
        // New output nodes can start outside the viewport and are then unmounted.
        await page.keyboard.down('Control');
        await page.keyboard.press('0');
        await page.keyboard.up('Control');
        for (const node of nodes) {
          const selector = `.react-flow__node[data-id="${node.id}"]`;
          await page.waitForSelector(selector, { visible: true });
          await page.$eval(selector, (el) => (el as HTMLElement).click());
          await page.waitForSelector(selector + '.selected');
          await page.waitForFunction(() => document.querySelector('.otv-param-dock')?.textContent?.includes('2.39:1'));
          await delay(800);
          assert.deepEqual((await videos()).map((n) => n.data.aspectRatio), [aspectRatio, aspectRatio]);
        }
      }
    });
  }
});
