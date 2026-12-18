import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../server/index.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { storagePrefix } from '../web/src/store/preferences.ts';
import { activeVisualTake, measuredSpecs, outputDuration } from '../web/src/utils/takeSpecs.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

const next = { mode: 'text-to-video', aspectRatio: '9:16', resolution: '1080p', durationSec: 8, model: 'mock/next' } as const;
const submitted = { aspectRatio: '16:9', resolution: '720p', durationSec: 5, model: 'mock/one-time' } as const;

async function generateTakes(store: ProjectStore) {
  const { project, canvas } = await store.createProject({ name: 'Take specs' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'video', data: { ...next, prompt: 'A train at dusk' },
  });
  const unexpected = async () => { throw new Error('Expected video generation'); };
  let calls = 0;
  const executor = new WorkflowExecutor(store, {
    generateText: unexpected,
    generateImage: unexpected,
    generateAudio: unexpected,
    generateVideo: async ({ durationSec, resolution, aspectRatio, model, mode }) => {
      const expected = ++calls === 1 ? next : { ...next, ...submitted };
      assert.deepEqual({ durationSec, resolution, aspectRatio, model, mode }, expected);
      const buffer = calls === 1 ? Buffer.from('unreadable') : VALID_MP4_BUFFER;
      return { model: expected.model, outputs: [{ buffer, mimeType: 'video/mp4' }] };
    },
  });
  await executor.runNode(project.id, canvas.id, node.id);
  await executor.runNode(project.id, canvas.id, node.id, { overrides: submitted });
  assert.equal(calls, 2);
  return { project, canvas, node, executor };
}

test('OPEND-7140: file probe, submitted request and next video settings remain independent after reopening', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-take-specs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { project, canvas, node, executor } = await generateTakes(new ProjectStore(root));
  const reopened = new ProjectStore(root);
  const index = await reopened.readAssetIndex(project.rootDir);
  for (const [step, indexToSelect] of [1, 0, 1].entries()) {
    if (step > 0) {
      await executor.selectNodeTake(project.id, canvas.id, node.id, indexToSelect);
    }
    const { data } = (await reopened.getCanvas(project.id, canvas.id)).nodes[0];
    const take = activeVisualTake(data);
    assert.ok(take);
    assert.equal(data.activeTakeIndex, indexToSelect);
    const { durationSec, resolution, aspectRatio, model, mode } = data;
    assert.deepEqual({ durationSec, resolution, aspectRatio, model, mode }, next);
    assert.deepEqual({
      durationSec: take.durationSec, resolution: take.resolution, aspectRatio: take.aspectRatio,
      model: take.modelId, mode: take.mode,
    }, indexToSelect ? { ...next, ...submitted } : next);
    const output = data.outputAssets![0];
    const file = index[output.relativePath];
    const expected = indexToSelect ? [16, 16, 1] : [undefined, undefined, undefined];
    assert.deepEqual([file.width, file.height, file.durationSec], expected);
    assert.deepEqual([output.width, output.height, output.durationSec], expected);
    assert.equal(outputDuration(data), expected[2]);
    assert.equal(measuredSpecs('video', true, output.width, output.height, outputDuration(data)),
      indexToSelect ? '16×16 · 1s' : '尺寸未知 · 时长未知');

    // Legacy records could save the request as a fallback when ffprobe failed.
    delete take.outputMetadataSource;
    output.durationSec = 8;
    assert.equal(outputDuration(data), undefined);
    assert.equal(activeVisualTake({ ...data, outputAssets: [{ ...output, id: 'new-upload' }] }), undefined);
  }
});

test('OPEND-7140: video settings display file, submitted and next run specs on the canvas', async t => {
  const executablePath = process.env.CHROME_PATH;
  const screenshots = process.env.OPENTV_SCREENSHOTS;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires npm run build and CHROME_PATH');
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-take-ui-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, PATH: process.env.PATH, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
  const { project, canvas, node } = await generateTakes(studio.store);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.setViewport({ width: 1440, height: 960 });
  await page.evaluateOnNewDocument(prefix => localStorage.setItem(prefix + 'locale', 'zh-CN'), storagePrefix);
  await page.goto(new URL('/projects/' + project.id + '/canvas/' + canvas.id, url).href);
  await page.locator('.react-flow__node[data-id="' + node.id + '"] .otv-node-eyebrow-title').click();
  const button = '[data-testid="dock-params-btn"]';
  const panel = '[data-testid="dock-params-popover"]';
  await page.locator(button).click();
  await page.waitForSelector('[data-testid="take-specs"]');
  const text = () => page.$eval(panel, el => el.textContent ?? '');
  assert.match(await text(), /v2 实测16×16 · 1s提交规格16:9 · 720p · 5s/);
  assert.match(await text(), /下次生成9:16 · 1080p · 8s/);
  if (screenshots) await page.screenshot({ path: path.join(screenshots, 'take-specs.png') });
  await page.locator(panel + ' .otv-node-takes button:first-child').click();
  await page.waitForFunction(sel => document.querySelector(sel)?.textContent?.includes('时长未知'), {}, panel);
  assert.match(await text(), /v1 实测尺寸未知 · 时长未知提交规格9:16 · 1080p · 8s/);
  assert.match(await text(), /下次生成9:16 · 1080p · 8s/);
});
