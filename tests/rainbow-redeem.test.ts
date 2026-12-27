// M4-A: the client's "redeem a top-up code" path, against a fake Rainbow backend.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer as createStudio } from './fixtures/server.ts';
import { startFakeRainbow } from './fixtures/rainbow-backend.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { clearOpenDesignCaches } from '../server/providers/opendesign.ts';
import { configureRainbowSessionStore } from '../server/providers/rainbow-session.ts';

const fakeBox = async (op: 'seal' | 'open', data: string) =>
  op === 'seal' ? 'enc:' + Buffer.from(data).toString('base64') : Buffer.from(data.slice(4), 'base64').toString();

async function setup(t: TestContext, signIn = true) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'rainbow-redeem-'));
  const runtime = manageOpenDesignFixture(t, home);
  const backend = await startFakeRainbow();
  t.after(() => backend.close());
  configureRainbowSessionStore({ dir: path.join(home, 'rainbow-account'), box: fakeBox });
  t.after(() => configureRainbowSessionStore(null));
  const projectsDir = path.join(home, 'projects');
  runtime.setEnvironment({ HOME: home, PATH: '', OPENTV_PROJECTS_DIR: projectsDir, RAINBOW_MODE: 'on', RAINBOW_API_URL: backend.url } as Record<string, string>);
  clearOpenDesignCaches();
  const studio = await createStudio({ projectsDir, configPath: path.join(home, 'config.json'), enableWatcher: false });
  runtime.trackStudio(studio);
  const post = (route: string, body: unknown) => studio.app.request(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (signIn) assert.equal((await post('/api/account/rainbow/session', { email: 'amy@example.com', password: 'correct-password' })).status, 200);
  const redeem = async (code: unknown) => {
    const res = await post('/api/account/rainbow/redeem', { code });
    return { status: res.status, body: await res.json() as any };
  };
  return { backend, studio, redeem };
}

test('success: shows what arrived and the new balance in yuan, and the account status follows', async t => {
  const { backend, studio, redeem } = await setup(t);
  backend.state.redeemCodes.set('RB-AAAA', 'ok');
  assert.equal((await studio.providers.getAccountStatus(true)).billing?.balanceCnyFen, 7200); // $10 at 7.2
  const r = await redeem('RB-AAAA');
  assert.equal(r.status, 200);
  assert.equal(r.body.faceValueCny, '100.00');
  assert.equal(r.body.balanceCny, '172.00'); // (10 + 13.89) * 7.2 = 172.008 -> rounded down by the backend
  assert.equal(r.body.account.billing.balanceCnyFen, 17200);
  assert.equal((await studio.providers.getAccountStatus(false)).billing?.balanceCnyFen, 17200, 'cached status is refreshed after a top-up');
});

test('each failure keeps its own code and a Chinese message', async t => {
  const { backend, redeem } = await setup(t);
  const cases: Array<[string, number, RegExp]> = [
    ['redeem_code_not_found', 404, /没有找到/],
    ['redeem_code_used', 409, /已经被使用/],
    ['redeem_code_expired', 410, /已过期/],
    ['redeem_code_invalid_format', 400, /格式不对/],
    ['redeem_code_void', 410, /作废/],
    ['wallet_unavailable', 503, /仍然有效/],
  ];
  for (const [code, status, text] of cases) {
    backend.state.redeemCodes.set(`C-${code}`, code === 'redeem_code_void' ? 'redeem_code_void' : code);
    const r = await redeem(`C-${code}`);
    assert.equal(r.status, status, code);
    assert.equal(r.body.error.code, code);
    assert.match(r.body.error.message, text);
  }
});

test('rate limit: the wait time is passed on', async t => {
  const { backend, redeem } = await setup(t);
  backend.state.redeemCodes.set('RB-LIMIT', 'redeem_rate_limited');
  const r = await redeem('RB-LIMIT');
  assert.equal(r.status, 429);
  assert.equal(r.body.error.code, 'redeem_rate_limited');
  assert.equal(r.body.error.retryAfterMs, 120000);
});

test('used twice: the second try is refused and the balance rises once', async t => {
  const { backend, studio, redeem } = await setup(t);
  backend.state.redeemCodes.set('RB-ONCE', 'ok');
  assert.equal((await redeem('RB-ONCE')).status, 200);
  const again = await redeem('RB-ONCE');
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'redeem_code_used');
  assert.equal((await studio.providers.getAccountStatus(true)).billing?.balanceCnyFen, 17200);
});

test('empty code is refused before it leaves the computer; not signed in is a 401; backend down is reported as unreachable', async t => {
  const { backend, redeem } = await setup(t);
  const before = backend.state.redeemCalls.length;
  // the backend answers invalid_request for an empty code, but the client must not even ask
  const empty = await redeem('');
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, 'invalid_request');
  assert.equal(backend.state.redeemCalls.length, before);
  await backend.close();
  const down = await redeem('RB-X');
  assert.equal(down.status, 503);
  assert.equal(down.body.error.code, 'backend_unreachable');
});

test('not signed in: nothing is sent and the answer is unauthorized', async t => {
  const { backend, redeem } = await setup(t, false);
  const r = await redeem('RB-X');
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'unauthorized');
  assert.equal(backend.state.requests.length, 0);
});

test('an expired sign-in (401 from the backend) is reported and the session is forgotten', async t => {
  const { backend, studio, redeem } = await setup(t);
  backend.state.validTokens.clear();
  const r = await redeem('RB-X');
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'unauthorized');
  assert.equal((await studio.providers.getAccountStatus(true)).signedIn, false);
});
