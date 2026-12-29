// M1-B2 (RAI-17): first launch of a Rainbow build on a computer that has OLD OpenDesign state
// must show only the Rainbow login. All credentials below are synthetic; no real file is read.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer as createStudio } from './fixtures/server.ts';
import { startFakeRainbow } from './fixtures/rainbow-backend.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { clearOpenDesignCaches, localCanvasDraftScope } from '../server/providers/opendesign.ts';
import { amrFetch } from '../server/providers/link.ts';
import { configureRainbowSessionStore } from '../server/providers/rainbow-session.ts';
import { missingAccountModelMessage } from '../shared/account-models.ts';
import { BRAND } from '../shared/brand.ts';
import { accountChannelLabel, isBlockedUpstreamUrl, rainbowizeAccountWording, showUpstreamPromoEntries } from '../shared/rainbow-config.ts';

const LEGACY_KEY = 'synthetic-legacy-control-key-DO-NOT-USE';

/** A stand-in for the old OpenDesign cloud on this machine: it only counts who calls it. */
async function startLegacyCloud(t: TestContext) {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url} auth=${req.headers.authorization ?? ''}`);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: { id: 'legacy-user', email: 'legacy@example.invalid' } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, hits };
}

async function writeLegacyProfile(dir: string, cloudUrl: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'config.json'), JSON.stringify({
    profiles: {
      prod: {
        apiUrl: cloudUrl, linkUrl: cloudUrl, linkBaseUrl: cloudUrl,
        controlKey: LEGACY_KEY, runtimeKey: 'synthetic-runtime-key',
        user: { id: 'legacy-user', email: 'legacy@example.invalid', name: 'Legacy User' },
      },
    },
  }));
}

async function setup(t: TestContext, rainbow: 'on' | 'off', withRainbowToken = false) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'rainbow-legacy-'));
  const runtime = manageOpenDesignFixture(t, home);
  const backend = await startFakeRainbow();
  t.after(() => backend.close());
  const cloud = await startLegacyCloud(t);
  // Old state in every place an upstream client keeps it: ~/.amr, the shared credentials folder
  // and an AMR_HOME override.
  const amrHome = path.join(home, 'amr-override');
  const xdg = path.join(home, 'xdg');
  await writeLegacyProfile(path.join(home, '.amr'), cloud.url);
  await writeLegacyProfile(amrHome, cloud.url);
  await writeLegacyProfile(path.join(xdg, 'OpenDesign', 'account', 'credentials'), cloud.url);
  // An old provider list: the account entry still named "OpenDesign" and a cached bring-your-own key.
  const configPath = path.join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({
    providers: [
      { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true,
        notes: 'Official account · Uses @powerformer/vela-cli OAuth session when signed in.', updatedAt: new Date().toISOString() },
      { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, baseUrl: 'http://127.0.0.1:1',
        apiKey: 'synthetic-byok-key', updatedAt: new Date().toISOString() },
    ],
  }));
  configureRainbowSessionStore(null);
  const projectsDir = path.join(home, 'projects');
  const environment = {
    HOME: home, USERPROFILE: home, XDG_DATA_HOME: xdg, LOCALAPPDATA: path.join(home, 'localappdata'),
    PATH: '', AMR_HOME: amrHome, OPENTV_PROJECTS_DIR: projectsDir,
    RAINBOW_MODE: rainbow, RAINBOW_API_URL: backend.url, RAINBOW_POLL_MS: '20', RAINBOW_RETRY_MS: '10',
    ...(withRainbowToken ? { RAINBOW_ACCOUNT_TOKEN: backend.token } : {}),
  };
  runtime.setEnvironment(environment);
  clearOpenDesignCaches();
  const studio = await createStudio({ projectsDir, configPath, enableWatcher: false });
  runtime.trackStudio(studio);
  return { home, backend, cloud, studio, disableRainbow: () => runtime.setEnvironment({ ...environment, RAINBOW_MODE: 'off' }) };
}

test('control: with Rainbow mode off the same synthetic old state IS picked up (the test setup is real)', async t => {
  const { studio, cloud } = await setup(t, 'off');
  const account = await studio.providers.getAccountStatus(true);
  assert.equal(account.signedIn, true, 'upstream behavior reads the old credentials');
  assert.ok(cloud.hits.length > 0 || account.email === 'legacy@example.invalid');
});

test('first launch with old OpenDesign state: only the Rainbow login is offered and nothing is imported or sent', async t => {
  const { studio, cloud, backend } = await setup(t, 'on');
  const account = await studio.providers.getAccountStatus(true);
  assert.equal(account.signedIn, false, 'old ~/.amr / shared / AMR_HOME credentials are not imported');
  assert.equal(account.rainbow, true);
  assert.notEqual(account.email, 'legacy@example.invalid');
  assert.equal(account.displayName, undefined);
  assert.deepEqual(cloud.hits, [], 'the old cloud is never called');
  assert.deepEqual(backend.state.requests, [], 'and the Rainbow backend is not called before sign-in either');
  // Model lists must not come from the old account.
  const models = await studio.providers.listModels({});
  assert.ok(models.every(model => !/legacy/i.test(JSON.stringify(model))));
  // A path that reads the saved credentials directly (canvas draft ownership) must not see the old user.
  const scope = await localCanvasDraftScope({ workspaceByUser: { 'legacy-user': 'legacy-workspace' } });
  assert.equal(JSON.stringify(scope ?? null).includes('legacy-'), false, 'old user id is not adopted as the owner of local drafts');
  assert.deepEqual(cloud.hits, [], 'listing models never asks the old cloud');
});

test('old account entry is shown as Rainbow, never as OpenDesign; cached BYOK providers stay off', async t => {
  const { studio } = await setup(t, 'on');
  const providers = await studio.providers.listProviders();
  const account = providers.find(p => p.kind === 'opendesign-account');
  assert.ok(account);
  assert.equal(account.name, 'Rainbow');
  assert.equal(account.enabled, true);
  assert.doesNotMatch(JSON.stringify({ name: account.name, notes: account.notes }), /OpenDesign|vela/i);
  const atlas = providers.find(p => p.id === 'atlascloud');
  assert.equal(atlas?.enabled, false, 'a cached bring-your-own key is not used in Rainbow mode');
  assert.equal(JSON.stringify(providers).includes('synthetic-byok-key'), false, 'keys never go to the interface');
});

test('with a Rainbow session the account is the Rainbow one; the old cloud still sees nothing', async t => {
  const { studio, cloud, backend } = await setup(t, 'on', true);
  const account = await studio.providers.getAccountStatus(true);
  assert.equal(account.signedIn, true);
  assert.equal(account.rainbow, true);
  assert.notEqual(account.email, 'legacy@example.invalid');
  const models = await studio.providers.listModels({});
  assert.ok(models.every(m => !/legacy/i.test(JSON.stringify(m))));
  assert.ok(backend.state.requests.length > 0, 'requests went to the Rainbow backend');
  assert.deepEqual(cloud.hits, [], 'and none to the old cloud');
});

test('last line of defence: no request can reach OpenDesign/OpenTV, analytics, Sentry or the official GitHub repo', async t => {
  await setup(t, 'on');
  for (const url of [
    'https://go.open-design.ai/models/', 'https://amr-api.open-design.ai/api/v1/me', 'https://open-design.ai/',
    'https://opendesign.tv/x', 'https://tracert-analytics.com/collect', 'https://o1.ingest.sentry.io/api/1/envelope/',
    ...BRAND.legacy.repositorySlugs.map(slug => `https://api.github.com/repos/${slug}/releases`),
  ]) {
    assert.equal(isBlockedUpstreamUrl(url), true, url);
    await assert.rejects(amrFetch(url, {}), /Blocked/, url);
  }
  assert.equal(isBlockedUpstreamUrl('http://127.0.0.1:3310/api/session'), false);
  assert.equal(isBlockedUpstreamUrl('https://api.github.com/repos/dabaiyaya211/Rainbow-TV'), false);
});

test('upstream promotion entries and "OpenDesign" wording are off in Rainbow mode, back with RAINBOW_MODE=off', async t => {
  const { disableRainbow } = await setup(t, 'on');
  assert.equal(showUpstreamPromoEntries(), false);
  assert.equal(accountChannelLabel(true), 'Rainbow 账户');
  assert.equal(accountChannelLabel(false), 'Rainbow account');
  for (const zh of [true, false]) {
    for (const modality of ['video', 'image', 'specialized'] as const) {
      for (const provider of [undefined, 'AtlasCloud', { name: 'AtlasCloud', disabled: true }]) {
        assert.doesNotMatch(missingAccountModelMessage(modality, zh, provider), /OpenDesign/);
      }
    }
  }
  disableRainbow();
  assert.equal(showUpstreamPromoEntries(), true);
  assert.match(missingAccountModelMessage('video', false), /OpenDesign/);
});

test('canvas "no model" reasons never say OpenDesign or offer to configure your own key (RAI-19 finding 3)', async t => {
  const { disableRainbow } = await setup(t, 'on');
  const samples = [
    '当前 OpenDesign 账号没有可用的图片模型。可以换一个可用模型、切换有权限的工作区，或在设置里配置自带 Key。',
    '当前节点指定的 AtlasCloud 尚未配置 API Key，请配置自带 Key 或换一个可用模型。',
    'Your OpenDesign account has no available image models in this workspace. Switch to an available model, switch workspaces, or configure your own API key in Settings.',
    'This node requires a AtlasCloud API key. Configure your own API key in Settings or switch to an available model.',
    '当前工作区的 OpenDesign 目录中不含模型「x」。可以换一个可用模型、切换有权限的工作区，或在设置里配置自带 Key。',
  ];
  for (const text of samples) {
    const out = rainbowizeAccountWording(text);
    assert.doesNotMatch(out, /OpenDesign|自带 Key|own API key/i, out);
  }
  disableRainbow();
  assert.equal(rainbowizeAccountWording(samples[0]), samples[0], 'official wording is untouched with Rainbow mode off');
});

// RAI-35 → RAI-57: the text AI gateway is now wired to the Rainbow backend (`/api/text/v1/*`).
// Breakdown must reach that gateway and never touch the old OpenDesign cloud. The fake backend
// answers 'hello from fake text', which is not valid JSON, so the request fails downstream — the
// test still asserts the call went to the right place and no old brand leaked into the error.
test('short-drama breakdown in Rainbow mode reaches the Rainbow text gateway, never the old cloud (RAI-57)', async t => {
  const { studio, cloud, backend } = await setup(t, 'on', true);
  const before = backend.state.requests.length;
  const res = await studio.app.request('/api/remake/adapt/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ storyText: '一个雨夜，旧友重逢，彼此都藏着一个秘密。'.repeat(4), title: 'RAI-57' }),
  });
  const body = await res.json() as { error?: { code?: string; message?: string } | string; code?: string; message?: string };
  const text = JSON.stringify(body);
  assert.doesNotMatch(text, /OpenDesign|OpenTV|Vela|HTTP 401|Sign in to/i, text);
  assert.deepEqual(cloud.hits, [], 'the old cloud is never called');
  // RAI-57: the request must hit the Rainbow text endpoints (models and/or chat completions).
  const textCalls = backend.state.requests.slice(before).filter(r => r.includes('/api/text/v1/'));
  assert.ok(textCalls.length > 0, `expected /api/text/v1 calls, got: ${JSON.stringify(backend.state.requests.slice(before))}`);
});
