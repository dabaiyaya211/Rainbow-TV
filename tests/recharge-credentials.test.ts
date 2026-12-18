import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { clearOpenDesignCaches, getAccountStatus, getRechargeCredentials } from '../server/providers/opendesign.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

test('recharge binds the active control key to the exact signed-in workspace scope', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-recharge-'));
  manageOpenDesignFixture(t, home).setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
  });
  clearOpenDesignCaches();
  t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 503 }));
  const apiUrl = 'http://127.0.0.1:9999';
  const profile = { apiUrl: apiUrl + '/', controlKey: 'control', runtimeKey: 'runtime', user: { id: 'one' } };
  const save = (prod: object) => writeFile(path.join(home, 'config.json'), JSON.stringify({ profiles: { prod } }));
  await save(profile);
  await assert.rejects(getRechargeCredentials('unknown'), { status: 401 });
  const first = await getAccountStatus(true, { workspaceId: 'team' });
  assert.ok(first.accountScope);
  assert.equal(first.workspaceId, 'team');
  assert.deepEqual(await getRechargeCredentials(first.accountScope), { apiUrl, token: 'control' });
  for (const invalid of ['', '   ', 'stale', ' ' + first.accountScope]) {
    await assert.rejects(getRechargeCredentials(invalid), { status: 409 });
  }

  const next = await getAccountStatus(true, { workspaceId: 'personal' });
  assert.ok(next.accountScope);
  await assert.rejects(getRechargeCredentials(first.accountScope), { status: 409 });
  for (const change of [{ controlKey: 'rotated' }, { apiUrl: apiUrl + '/different' }, { user: { id: 'two' } }]) {
    await save({ ...profile, ...change });
    await assert.rejects(getRechargeCredentials(next.accountScope), { status: 409 });
  }
  for (const change of [{ controlKey: ' ' }, { pendingLogin: true }]) {
    await save({ ...profile, ...change });
    await assert.rejects(getRechargeCredentials(next.accountScope), { status: 401 });
  }
});
