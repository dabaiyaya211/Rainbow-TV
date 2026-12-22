import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NsisUpdater } from 'electron-updater/out/NsisUpdater.js';
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js';
import { generate } from '../../scripts/rainbow/release-manifest.mjs';
import { generateFeed } from '../../scripts/rainbow/update-feed.mjs';
import { createCollector } from '../../services/ops/server.ts';
import { pinTestInstaller, restrictDownloads } from '../src/updateDownloads.ts';
import { feedUrl, trustedUpdateUrl } from '../src/updateFeed.ts';
import desktop from '../package.json' with { type: 'json' };

test('Rainbow test feed stays on the configured loopback route across redirects', () => {
  assert.equal(feedUrl('test'), 'http://127.0.0.1:8787/rainbowtv/desktop/test/');
  assert.ok(trustedUpdateUrl(feedUrl('test') + 'latest.yml?noCache=1', 'test'));
  for (const path of ['../stable/latest.yml', '%2e%2e/stable/latest.yml', 'a%2fb', 'latest.yml#part']) {
    assert.equal(trustedUpdateUrl(feedUrl('test') + path, 'test'), false);
  }
});

test('Rainbow NSIS only stages the pinned local installer and rejects same-size corruption', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'rainbow-feed-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const name = `RainbowTV-${desktop.version}-win-x64-setup.exe`;
  const setup = join(directory, name);
  const root = join(directory, 'updates');
  const staged = join(root, desktop.version, name);
  await writeFile(setup, 'fixture');
  await generate([setup, 'NotSigned']);
  const pin = await generateFeed(directory);
  await writeFile(setup, 'changed');
  await assert.rejects(generateFeed(directory), /SHA-256 mismatch/);
  const server = createCollector(':memory:', Date.now, root).listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => server.close());
  const port = server.address().port;
  const base = feedUrl('test');
  for (const file of ['release-manifest.json', 'latest.yml/extra', '0.1.2/' + name + '.bak', '%2Fetc']) {
    const response = await fetch(`http://127.0.0.1:${port}${new URL(base).pathname}${file}`);
    assert.equal(response.status, 404);
  }
  const appUpdateConfigPath = join(directory, 'app-update.yml');
  await writeFile(appUpdateConfigPath, JSON.stringify({ provider: 'generic', url: base, updaterCacheDirName: 'test-cache' }));
  let quit;
  const updater = new NsisUpdater(null, {
    isPackaged: true, version: '0.0.1', appUpdateConfigPath, userDataPath: directory, baseCachePath: directory,
    whenReady: async () => {}, onQuit: callback => { quit = callback; },
  });
  updater.logger = null;
  updater._testOnlyOptions = { platform: 'win32' };
  updater.on('error', () => {});
  updater.disableDifferentialDownload = true;
  updater.httpExecutor = Object.assign(new ElectronHttpExecutor(), {
    createRequest(options, callback) {
      assert.ok(trustedUpdateUrl(`${options.protocol}//${options.hostname}:${options.port}${options.path}`, 'test'));
      return request({ ...options, port }, callback);
    },
  });
  assert.throws(() => pinTestInstaller(updater, 'stable', pin));
  assert.throws(() => pinTestInstaller(updater, 'test', ''));
  pinTestInstaller(updater, 'test', pin);
  restrictDownloads(updater, 'win32', 'x64', version => version);
  const info = JSON.parse(await readFile(join(root, 'latest.yml'), 'utf8'));
  info.files[0].sha512 = Buffer.alloc(64).toString('base64');
  assert.throws(() => updater.isUpdateSupported(info), /checksum mismatch/);
  await writeFile(staged, 'changed');
  const bad = await updater.checkForUpdates();
  await assert.rejects(bad.downloadPromise, /checksum mismatch|sha512|digest mismatch/i);
  assert.equal(quit, undefined);
  await writeFile(staged, 'fixture');
  const good = await updater.checkForUpdates();
  const [download] = await good.downloadPromise;
  assert.equal(await readFile(download, 'utf8'), 'fixture');
  assert.equal(typeof quit, 'function');
});
