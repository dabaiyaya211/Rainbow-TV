import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from './fixtures/server.ts';
import { resolveChromeBinary } from './helpers/browser.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { BRAND } from '../shared/brand.ts';

test('community and repository links stay hidden in both languages', async t => {
  const executablePath = resolveChromeBinary();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires local Chrome and npm run build');
  }

  const home = await mkdtemp(path.join(tmpdir(), 'opentv-community-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
  });
  const server = await createServer({
    webDistDir, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
    prismCatalog: { env: 'off' }, tracking: { spmA: null },
  });
  fixture.trackStudio(server);
  const { url } = await server.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.setViewport({ width: 1280, height: 768 });

  for (const lang of ['zh', 'en']) {
    for (const route of ['/', '/settings/help', '/settings/about']) {
      await page.goto(`${url}${route}?lang=${lang}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(route === '/' ? '[data-testid="home-view"]' : '.otv-sc-page-title');
      assert.equal(await page.$('[data-testid="community-chat"], [data-testid="github-stars-link"], a[href*="github.com"], a[href*="feishu.cn"], a[href*="discord."]'), null);
      if (route === '/settings/about') {
        const about = await page.$eval('.otv-sc-about-hero', element => element.textContent);
        assert.ok(about?.includes(BRAND.displayName));
        assert.match(about!, /OpenTV.*Apache-2.0/);
      }
    }
  }
});
