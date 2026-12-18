import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { launchBrowser } from './helpers/browser.ts';
import { build } from 'vite';
import config from '../packages/opentv/postcss.config.mjs';

// Bundle the real components with the product CSS profile. All responses,
// including the deliberately failed 3D import, stay inside the browser.
test('mounted UI isolates slots, portals, animations and stage loading', {
  skip: !process.env.CHROME_PATH, timeout: 60_000,
}, async t => {
  const result = await build({
    configFile: false,
    logLevel: 'error',
    resolve: { alias: { '@': path.resolve('web/src'), '@shared': path.resolve('shared') } },
    esbuild: { jsx: 'automatic' },
    css: { postcss: config },
    build: {
      write: false, cssCodeSplit: false,
      rollupOptions: { input: 'tests/fixtures/mounted-ui.tsx', output: { entryFileNames: 'entry.js' } },
    },
  });
  assert.ok('output' in result);
  const files = new Map(result.output.map(asset => [
    '/' + asset.fileName, asset.type === 'chunk' ? asset.code : asset.source,
  ]));
  const css = [...files.keys()].find(name => name.endsWith('.css'));
  assert.ok(css);
  const html = `<!doctype html><style>
    @layer od { [data-od-header-slot] button { display: grid; color: red } }
    html { --od-bg: white; --od-panel: black; --od-inset: silver; --od-accent: blue; --od-danger: red }
    #host { height: 680px } #probe { background: var(--otv-surface-1); color: var(--otv-danger) }
    *, *::before, *::after { box-sizing: border-box }
    </style><link rel="stylesheet" href="${css}">
    <main id="host" data-od-product="opentv"><div data-theme="light">
    <div id="viewport"></div><div data-opentv-portals></div></div>
    <aside data-od-header-slot="actions"><button class="inline-flex">Shell</button></aside>
    <i id="probe" class="inline-flex"></i></main><script type="module" src="/entry.js"></script>`;
  const browser = await launchBrowser(t, {
    executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-gpu'],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  let failStage = true;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const name = new URL(request.url()).pathname;
    if (name === '/') return request.respond({ contentType: 'text/html', body: html });
    if (name.startsWith('/api/')) return request.respond({ contentType: 'application/json', body: '[]' });
    if (failStage && name.includes('Stage3DNode-')) {
      await gate;
      return request.abort();
    }
    const body = files.get(name);
    if (!body) return request.abort();
    return request.respond({ contentType: name === css ? 'text/css' : 'text/javascript', body });
  });
  await page.goto('http://127.0.0.1/');
  await page.waitForSelector('.otv-app');
  assert.deepEqual(await page.evaluate(() => {
    const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
    return [
      style('.otv-app').height, style('[data-od-header-slot] button').display, style('#probe').display,
      style('#probe').backgroundColor !== 'rgba(0, 0, 0, 0)', style('#probe').color,
      style('#probe').getPropertyValue('--opentv-tw-border-style').trim(),
      document.querySelector('.otv-spin')!.getAnimations().length,
    ];
  }), ['680px', 'grid', 'inline-flex', true, 'rgb(255, 0, 0)', 'solid', 1]);
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await page.waitForFunction(() => !document.querySelector('.otv-spin')!.getAnimations().length);
  await page.click('[data-testid="select"]');
  await page.waitForSelector('[data-opentv-portals] .otv-select-option');
  await page.keyboard.press('Escape');
  await page.click('[data-testid="tab-switcher-btn"]');
  await page.waitForSelector('[data-opentv-portals] [role=menuitem]');
  await page.keyboard.press('Escape');
  for (const [view, trigger, item] of [
    ['showHome', 'home-agent-picker', '[data-picker-agent="opentv-native"]'],
    ['showHome', 'home-import-menu', '[data-testid="home-import-zip"]'],
    ['showQuickEdit', 'quick-edit-image', '[data-testid="quick-target-first"]'],
  ]) {
    await page.evaluate(`window.${view}()`);
    await page.locator(`[data-testid="${trigger}"]`).click();
    await page.waitForSelector(`[data-opentv-portals] ${item}`, { visible: true });
    await page.keyboard.press('Escape');
    await page.waitForSelector(item, { hidden: true });
  }
  // Navigate away so HomeView and its picker really unmount between opens.
  await page.evaluate('window.showHome()');
  await page.locator('[data-testid="home-agent-picker"]').click();
  const other = '[data-opentv-portals] [data-picker-model="fixture-other"]';
  await page.locator(other).click();
  await page.waitForSelector('.otv-picker-popover', { hidden: true });
  await page.evaluate('window.showQuickEdit()');
  await page.waitForSelector('[data-testid="quick-edit-image"]');
  await page.evaluate('window.showHome()');
  await page.waitForSelector('[data-testid="home-agent-picker"][data-value="fixture-other"]');
  await page.locator('[data-testid="home-agent-picker"]').click();
  await page.waitForSelector(other, { visible: true });
  await page.keyboard.press('Escape');
  await page.waitForSelector(other, { hidden: true });
  await page.evaluate('window.showStage()');
  await page.waitForSelector('.otv-stage3d-placeholder');
  assert.equal(await page.$$eval('.otv-node .react-flow__handle', handles => handles.length), 2);
  const placeholder = await page.$eval('.otv-node', el => el.getBoundingClientRect().height);
  release();
  await page.waitForSelector('.otv-stage3d-placeholder button');
  assert.ok(await page.$('[data-testid="project-tab-bar"]'));
  failStage = false;
  await page.click('.otv-stage3d-placeholder button');
  await page.waitForSelector('.otv-stage3d-wrap .otv-node');
  assert.equal(await page.$eval('.otv-stage3d-wrap .otv-node', el => getComputedStyle(el).width), '380px');
  const loaded = await page.$eval('.otv-node', el => el.getBoundingClientRect().height);
  assert.ok(loaded > 160 && placeholder > 160, `Stage should render cleanly (${placeholder} -> ${loaded})`);
  await page.evaluate('window.dispose()');
  assert.equal(await page.$('#otv-stage3d-node-styles'), null);
  assert.deepEqual(errors, []);
});
