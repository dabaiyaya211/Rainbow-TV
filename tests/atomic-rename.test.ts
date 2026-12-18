import assert from 'node:assert/strict';
import fs, { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { writeJsonAtomic } from '../server/projects/store.ts';
import { ProviderService } from '../server/providers/store.ts';

async function existingProject(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-rename-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'project.json');
  await writeFile(file, '{}');
  return { dir, file };
}

test('Windows atomic writes retry sharing errors on the same temporary file', async t => {
  const { dir, file } = await existingProject(t);
  t.mock.property(process, 'platform', 'win32');
  const rename = fs.rename;
  const errors = ['EPERM', 'EPERM', 'EACCES', 'EBUSY'];
  const data = { title: 'updated' };
  const attempt = t.mock.method(fs, 'rename', async (source: string, target: string) => {
    assert.equal(target, file);
    assert.equal(await readFile(file, 'utf8'), '{}');
    const code = errors.shift();
    if (code) throw Object.assign(new Error(code), { code });
    await rename(source, target);
  });

  await writeJsonAtomic(file, data);

  assert.equal(attempt.mock.callCount(), 5);
  assert.equal(new Set(attempt.mock.calls.map(call => call.arguments[0])).size, 1);
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(data, null, 2));
  assert.deepEqual(await readdir(dir), ['project.json']);
});

test('Windows retry exhaustion preserves the first error and the previous project', async t => {
  const { dir, file } = await existingProject(t);
  t.mock.property(process, 'platform', 'win32');
  const first = Object.assign(new Error('first'), { code: 'EPERM' });
  const attempt = t.mock.method(fs, 'rename', async () => {
    throw Object.assign(new Error('later'), { code: 'EBUSY' });
  });
  attempt.mock.mockImplementationOnce(async () => { throw first; });

  await assert.rejects(writeJsonAtomic(file, { title: 'updated' }), error => error === first);
  assert.equal(attempt.mock.callCount(), 7);
  assert.equal(await readFile(file, 'utf8'), '{}');
  assert.deepEqual(await readdir(dir), ['project.json']);
});

for (const [platform, code] of [['linux', 'EPERM'], ['darwin', 'EBUSY'], ['win32', 'ENOENT']] as const) {
  test(`${platform} atomic writes fail immediately on ${code}`, async t => {
    const { dir, file } = await existingProject(t);
    t.mock.property(process, 'platform', platform);
    const failure = Object.assign(new Error(code), { code });
    const attempt = t.mock.method(fs, 'rename', async () => { throw failure; });

    await assert.rejects(writeJsonAtomic(file, {}), error => error === failure);
    assert.equal(attempt.mock.callCount(), 1);
    assert.deepEqual(await readdir(dir), ['project.json']);
  });
}

test('settings clean up and surface a permanent error during a Windows retry', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-settings-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const providers = new ProviderService(path.join(dir, 'config.json'));
  t.mock.property(process, 'platform', 'win32');
  const failure = Object.assign(new Error('missing'), { code: 'ENOENT' });
  const attempt = t.mock.method(fs, 'rename', async () => { throw failure; });
  attempt.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });

  await assert.rejects(providers.updateUserSettings({}), error => error === failure);
  assert.equal(attempt.mock.callCount(), 2);
  assert.deepEqual(await readdir(dir), []);
});
