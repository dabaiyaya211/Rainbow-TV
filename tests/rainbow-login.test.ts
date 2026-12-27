// M1-B (RAI-13): Rainbow is the release default, and customers sign in with account + password.
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer as createStudio } from './fixtures/server.ts';
import { startFakeRainbow } from './fixtures/rainbow-backend.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { clearOpenDesignCaches } from '../server/providers/opendesign.ts';
import { isRainbowAccountEnabled, readRainbowConfig } from '../server/providers/rainbow-account.ts';
import { configureRainbowSessionStore } from '../server/providers/rainbow-session.ts';
import { RAINBOW_DEFAULT_API_URL } from '../shared/rainbow-config.ts';

// Stands in for Electron safeStorage: reversible, but the token is not readable in the file.
const fakeBox = async (op: 'seal' | 'open', data: string) =>
  op === 'seal' ? 'enc:' + Buffer.from(data).toString('base64').split('').reverse().join('')
    : Buffer.from(data.slice(4).split('').reverse().join(''), 'base64').toString();

async function setup(t: TestContext, env: Record<string, string | undefined> = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'rainbow-login-'));
  const runtime = manageOpenDesignFixture(t, home);
  const backend = await startFakeRainbow();
  t.after(() => backend.close());
  const sessionDir = path.join(home, 'rainbow-account');
  configureRainbowSessionStore({ dir: sessionDir, box: fakeBox });
  t.after(() => configureRainbowSessionStore(null));
  const projectsDir = path.join(home, 'projects');
  runtime.setEnvironment({
    HOME: home, PATH: '', OPENTV_PROJECTS_DIR: projectsDir,
    RAINBOW_MODE: 'on', RAINBOW_API_URL: backend.url, RAINBOW_POLL_MS: '20', RAINBOW_RETRY_MS: '10',
    ...env,
  } as Record<string, string>);
  clearOpenDesignCaches();
  const open = async () => {
    const studio = await createStudio({ projectsDir, configPath: path.join(home, 'config.json'), enableWatcher: false });
    runtime.trackStudio(studio);
    return studio;
  };
  const studio = await open();
  const login = (email: unknown, password: unknown) => studio.app.request('/api/account/rainbow/session', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  return { home, backend, studio, open, runtime, sessionDir, login };
}

test('release default: Rainbow mode is on without any environment variable and RAINBOW_API_URL overrides the address', t => {
  const saved = { url: process.env.RAINBOW_API_URL, mode: process.env.RAINBOW_MODE };
  t.after(() => {
    for (const [key, value] of [['RAINBOW_API_URL', saved.url], ['RAINBOW_MODE', saved.mode]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const globals = globalThis as { __RAINBOW_DEV_MODE__?: string };
  const savedGlobal = globals.__RAINBOW_DEV_MODE__;
  t.after(() => { globals.__RAINBOW_DEV_MODE__ = savedGlobal; });
  globals.__RAINBOW_DEV_MODE__ = undefined;
  delete process.env.RAINBOW_API_URL;
  delete process.env.RAINBOW_MODE;
  assert.equal(isRainbowAccountEnabled(), true);
  assert.equal(readRainbowConfig({}, RAINBOW_DEFAULT_API_URL)?.apiUrl, RAINBOW_DEFAULT_API_URL);
  assert.equal(readRainbowConfig({ RAINBOW_API_URL: 'https://api.rainbow.example' }, RAINBOW_DEFAULT_API_URL)?.apiUrl, 'https://api.rainbow.example');
  process.env.RAINBOW_MODE = 'off';
  assert.equal(isRainbowAccountEnabled(), false);
});

test('not signed in: status says so and no request leaves the computer', async t => {
  const { studio, backend } = await setup(t);
  const account = await studio.providers.getAccountStatus(true);
  assert.equal(account.signedIn, false);
  assert.equal(account.rainbow, true);
  assert.equal(account.error, undefined);
  assert.equal(backend.state.requests.length, 0, 'no request leaves the computer before sign-in');
});

test('wrong password: 401 from the backend becomes invalid_credentials and nothing is stored', async t => {
  const { login, studio, sessionDir } = await setup(t);
  const res = await login('amy@example.com', 'nope');
  assert.equal(res.status, 401);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'invalid_credentials');
  assert.equal((await studio.providers.getAccountStatus(true)).signedIn, false);
  await assert.rejects(readFile(path.join(sessionDir, 'config.json')));
});

test('second-step verification, backend down and empty input each get their own code', async t => {
  const { login, backend } = await setup(t);
  backend.state.loginMode = 'verification';
  let res = await login('amy@example.com', 'correct-password');
  assert.deepEqual([res.status, ((await res.json()) as { error: { code: string } }).error.code], [403, 'login_verification_required']);
  backend.state.loginMode = 'unavailable';
  res = await login('amy@example.com', 'correct-password');
  assert.deepEqual([res.status, ((await res.json()) as { error: { code: string } }).error.code], [503, 'login_unavailable']);
  backend.state.loginMode = 'junk';
  res = await login('amy@example.com', 'correct-password');
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'login_unavailable');
  backend.state.loginMode = undefined;
  const before = backend.state.logins.length;
  res = await login('', '');
  assert.deepEqual([res.status, ((await res.json()) as { error: { code: string } }).error.code], [400, 'invalid_request']);
  assert.equal(backend.state.logins.length, before, 'an empty form never reaches the backend');
  backend.state.loginMode = undefined;
});

test('backend unreachable at sign-in is reported as service unavailable', async t => {
  const { login, backend } = await setup(t);
  await backend.close();
  const res = await login('amy@example.com', 'correct-password');
  assert.deepEqual([res.status, ((await res.json()) as { error: { code: string } }).error.code], [503, 'login_unavailable']);
});

test('sign-in keeps only an encrypted token, shows the balance, survives a restart and sign-out revokes it', async t => {
  const { login, studio, backend, open, sessionDir } = await setup(t);
  const res = await login('amy@example.com', 'correct-password');
  assert.equal(res.status, 200);
  const { account } = await res.json() as { account: { signedIn: boolean; billing?: { balanceUsd: number } } };
  assert.equal(account.signedIn, true);
  assert.equal(account.billing?.balanceUsd, 10);
  const file = await readFile(path.join(sessionDir, 'config.json'), 'utf8');
  assert.ok(!file.includes('rtv_login_'), 'the token is not on disk in plain text');
  assert.ok(!file.includes('correct-password'), 'the password is never stored');

  // Close the app and open it again with the same data folder.
  await studio.close?.();
  configureRainbowSessionStore({ dir: sessionDir, box: fakeBox });
  clearOpenDesignCaches();
  const again = await open();
  assert.equal((await again.providers.getAccountStatus(true)).signedIn, true);

  const out = await again.providers.logoutAccount();
  assert.equal(out.signedIn, false);
  assert.equal(backend.state.sessionsRevoked, 1);
  assert.ok(!(await readFile(path.join(sessionDir, 'config.json'), 'utf8')).includes('encryptedProfile'));
  assert.equal((await again.providers.getAccountStatus(true)).signedIn, false);
});

test('a 401 from any call forgets the token so the login page comes back', async t => {
  const { login, studio, backend } = await setup(t);
  await login('amy@example.com', 'correct-password');
  assert.equal((await studio.providers.getAccountStatus(true)).signedIn, true);
  backend.state.validTokens.clear(); // the backend revokes the session
  const status = await studio.providers.getAccountStatus(true);
  assert.equal(status.signedIn, false);
  assert.equal(status.rainbow, true);
  const requestsBefore = backend.state.requests.length;
  assert.equal((await studio.providers.getAccountStatus(true)).signedIn, false);
  assert.equal(backend.state.requests.length, requestsBefore, 'no more requests with the dead token');
  // A fresh sign-in works again.
  assert.equal((await login('amy@example.com', 'correct-password')).status, 200);
});

test('an unsafe place to keep the token fails the sign-in and revokes the new session', async t => {
  const { login, backend, sessionDir } = await setup(t);
  configureRainbowSessionStore({ dir: sessionDir, box: async () => { throw new Error('locked'); } });
  const res = await login('amy@example.com', 'correct-password');
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'credential_persist_error');
  assert.equal(backend.state.sessionsRevoked, 1);
});

test('bring-your-own-key providers are all switched off, so none is contacted (not even AtlasCloud\'s public catalog)', async t => {
  const { studio } = await setup(t, { FAL_API_KEY: 'x', OPENAI_API_KEY: 'x' });
  const providers = await studio.providers.listProviders();
  const active = providers.filter(p => p.enabled).map(p => p.kind);
  // M10: the customer's own Jimeng account (official local tool, nothing contacted by the server) is the only other entry.
  assert.deepEqual([...new Set(active)].sort(), ['jimeng-cli', 'opendesign-account']);
});
