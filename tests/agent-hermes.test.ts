import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { stageHermesSession } from '../server/agents/hermes-session.ts';

const endpoint = () => 'http://127.0.0.1:41730/mcp?turn=' + randomUUID();
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'otv-test-hermes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, env: { HOME: root, USERPROFILE: root, HERMES_HOME: root } };
}

test('Hermes one-shots isolate MCP servers, use root auth fallback and never change the user profile', async t => {
  const { env, root } = await fixture(t);
  const source = 'model: {default: fixture}\nmcp_servers:\n  opentv: {command: legacy}\n  other: {command: unrelated}\n';
  await writeFile(join(root, 'config.yaml'), source);
  await writeFile(join(root, 'auth.json'), '{}');
  const urls = [endpoint(), endpoint()];
  const [first, second] = await Promise.all(urls.map(url => stageHermesSession(env, url)));
  assert.notEqual(first.home, second.home);
  assert.equal(env.HERMES_HOME, root);
  for (const [i, { home }] of [first, second].entries()) {
    assert.ok(home.startsWith(join(root, 'profiles', 'opentv-')));
    assert.deepEqual(await readdir(home), ['config.yaml']);
    const file = join(home, 'config.yaml');
    const config = parse(await readFile(file, 'utf8'));
    assert.equal(config.model.default, 'fixture');
    assert.deepEqual(Object.keys(config.mcp_servers), ['opentv']);
    assert.equal(config.mcp_servers.opentv.url, urls[i]);
    assert.equal(config.mcp_servers.opentv.command, undefined);
    if (process.platform !== 'win32') {
      assert.equal((await lstat(home)).mode & 0o777, 0o700);
      assert.equal((await lstat(file)).mode & 0o777, 0o600);
    }
  }
  await first.cleanup();
  await first.cleanup();
  assert.equal((await lstat(second.home)).isDirectory(), true);
  await second.cleanup();
  assert.deepEqual(await readdir(join(root, 'profiles')), []);
  assert.equal(await readFile(join(root, 'config.yaml'), 'utf8'), source);
});

test('Hermes sticky and pinned profiles retain their own model and isolated authentication', async t => {
  const { env, root } = await fixture(t);
  const dir = join(root, 'profiles', 'studio');
  await mkdir(dir, { recursive: true });
  await writeFile(join(root, 'active_profile'), 'studio');
  await writeFile(join(dir, 'config.yaml'), 'model: {default: custom}\n');
  const dotenv = 'HERMES_HOME=/unused\nTEST_SETTING=fixture-only';
  await writeFile(join(dir, '.env'), dotenv);
  await writeFile(join(dir, 'auth.json'), '{}');
  for (const current of [root, dir]) {
    const { home, cleanup } = await stageHermesSession({ ...env, HERMES_HOME: current }, endpoint());
    assert.equal(parse(await readFile(join(home, 'config.yaml'), 'utf8')).model.default, 'custom');
    assert.ok((await readFile(join(home, '.env'), 'utf8')).includes('HERMES_HOME=' + JSON.stringify(home)));
    for (const name of ['.env', 'auth.json']) {
      const file = join(home, name);
      assert.ok((await lstat(file)).isFile());
      if (process.platform !== 'win32') assert.equal((await lstat(file)).mode & 0o777, 0o600);
      await writeFile(file, 'modified in child');
    }
    await cleanup();
    assert.equal(await readFile(join(dir, '.env'), 'utf8'), dotenv);
    assert.equal(await readFile(join(dir, 'auth.json'), 'utf8'), '{}');
  }
  assert.deepEqual(await readdir(join(root, 'profiles')), ['studio']);
});

test('invalid Hermes inputs fail closed without disclosing YAML or leaving a partial profile', async t => {
  const { env, root } = await fixture(t);
  await assert.rejects(stageHermesSession(env, 'http://127.0.0.1:41730/mcp'));
  await writeFile(join(root, 'config.yaml'), 'broken: [fixture-confidential');
  await assert.rejects(stageHermesSession(env, endpoint()), error => !String(error).includes('fixture-confidential'));
  await writeFile(join(root, 'config.yaml'), '{}');
  await mkdir(join(root, '.env'));
  await assert.rejects(stageHermesSession(env, endpoint()), /regular files/);
  if (process.platform !== 'win32') {
    await rm(join(root, '.env'), { recursive: true });
    await symlink(join(root, 'config.yaml'), join(root, '.env'));
    await assert.rejects(stageHermesSession(env, endpoint()), /symbolic links/);
  }
  assert.deepEqual(await readdir(join(root, 'profiles')), []);
});
