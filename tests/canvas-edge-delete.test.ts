import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { launchBrowser, type TestBrowser } from './helpers/browser.ts';
import { createServer } from '../server/index.ts';

test('OPEND-7279: clicking an edge enables Delete and Backspace, undo, redo and reload', async context => {
  const executablePath = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find(candidate => candidate && existsSync(candidate));
  const webDistDir = path.resolve('web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    context.skip('Requires Chrome and a built web/dist');
    return;
  }

  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-edge-delete-'));
  const studio = await createServer({
    projectsDir: path.join(root, 'projects'),
    configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'),
    prismCatalog: { env: 'off' },
    enableWatcher: false,
    tracking: { spmA: null },
    webDistDir,
  });
  let browser: TestBrowser | undefined;
  context.after(async () => {
    await browser?.close();
    await studio.close();
    await rm(root, { recursive: true, force: true });
  });
  context.mock.method(studio.providers, 'listModelsWithWarnings', async () => ({ models: [], warnings: [] }));
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Edge shortcuts' });
  const { node: source } = await store.addNode(project.id, canvas.id, {
    type: 'text', position: { x: 100, y: 130 }, data: { label: 'Text' },
  });
  const { node: target } = await store.addNode(project.id, canvas.id, {
    type: 'script', position: { x: 760, y: 110 }, data: { label: 'Script' },
  });
  const { edge } = await store.connectNodes(project.id, canvas.id, { source: source.id, target: target.id });
  const { url } = await studio.listen(0, '127.0.0.1');
  browser = await launchBrowser(context, { executablePath, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`, { waitUntil: 'domcontentloaded' });

  const selectEdge = async () => {
    await page.waitForSelector('.react-flow__edge-path');
    await page.locator(`.react-flow__node[data-id="${source.id}"]`).hover();
    const point = await page.$eval('.react-flow__edge-path', element => {
      const curve = element as SVGPathElement;
      const { x, y } = curve.getPointAtLength(curve.getTotalLength() / 4).matrixTransform(curve.getScreenCTM()!);
      return { x, y };
    });
    await page.mouse.click(point.x, point.y);
    await page.waitForSelector(`.react-flow__edge.selected[data-id="${edge.id}"]`);
  };
  const pressAndCheck = async (key: 'Delete' | 'Backspace' | 'z' | 'y', connected: boolean) => {
    const saved = page.waitForResponse(response =>
      response.request().method() === 'PUT' &&
      response.url() === `${url}/api/projects/${project.id}/canvases/${canvas.id}`,
    );
    const history = key === 'z' || key === 'y';
    if (history) await page.keyboard.down('Control');
    await page.keyboard.press(key);
    if (history) await page.keyboard.up('Control');
    assert.equal((await saved).status(), 200);
    const doc = await store.getCanvas(project.id, canvas.id);
    assert.deepEqual(doc.nodes.map(node => node.id), [source.id, target.id]);
    assert.deepEqual(doc.edges.map(item => item.id), connected ? [edge.id] : []);
    assert.equal(await page.$$eval('.react-flow__edge', edges => edges.length), Number(connected));
    assert.equal(await page.$('.react-flow__edge.selected'), null);
  };

  await selectEdge();
  for (const tag of ['input', 'textarea', 'div'] as const) {
    const editor = await page.evaluateHandle((name): HTMLElement => {
      const field = document.createElement(name);
      if (name === 'div') field.contentEditable = 'true';
      document.body.append(field);
      field.focus();
      return field;
    }, tag);
    await page.keyboard.type('abc');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Delete');
    const remaining = await editor.evaluate(field => {
      const value = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
        ? field.value : field.textContent;
      field.remove();
      return value;
    });
    assert.equal(remaining, 'a', tag);
    assert.ok(await page.$('.react-flow__edge.selected'), tag);
  }
  await pressAndCheck('Delete', false);
  await pressAndCheck('z', true);
  await pressAndCheck('y', false);
  await pressAndCheck('z', true);
  await selectEdge();
  await pressAndCheck('Backspace', false);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`.react-flow__node[data-id="${target.id}"]`);
  assert.equal(await page.$('.react-flow__edge'), null);
});
