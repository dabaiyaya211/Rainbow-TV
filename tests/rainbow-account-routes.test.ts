import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from './fixtures/server.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

test('account routes return localized prompts for malformed JSON and unexpected login errors', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'rainbow-routes-'));
  const runtime = manageOpenDesignFixture(t, home);
  const projectsDir = path.join(home, 'projects');
  runtime.setEnvironment({ HOME: home, PATH: '', OPENTV_PROJECTS_DIR: projectsDir, RAINBOW_MODE: 'on', RAINBOW_API_URL: 'http://127.0.0.1:1' });
  const studio = await createServer({ projectsDir, configPath: path.join(home, 'config.json'), enableWatcher: false });
  runtime.trackStudio(studio);
  const post = (route: string, body: string) => studio.app.request(`/api/account/rainbow/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });
  for (const [route, message] of [['session', '请输入账号和密码。'], ['redeem', '请输入兑换码。']]) {
    const response = await post(route, '{');
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { code: 'invalid_request', message } });
  }
  t.mock.method(studio.agentRuntime, 'invalidateAccountTurns', () => { throw new Error('fixture failure'); });
  const response = await post('session', '{}');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: 'login_unavailable', message: '服务暂时不可用，请稍后再试。' } });
});
