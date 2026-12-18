import test from 'node:test';
import assert from 'node:assert/strict';
import { productionScope } from '../web/src/components/remake/production-scope.ts';

const account = { signedIn: true, accountScope: 'scope-one', userId: 'one', workspaceId: 'a' };

test('a click during bootstrap waits for the actual production account', async () => {
  let state: typeof account | null = null;
  const id = await productionScope(null, () => state, async () => {
    await Promise.resolve();
    state = account;
    return state;
  });
  assert.equal(id, 'scope-one');
  await assert.rejects(productionScope(null, () => null, async () => null), /无法确认账号/);
});

test('a known local account works, but a stale click cannot adopt a changed store', async () => {
  const local = { signedIn: false };
  assert.equal(await productionScope(null, () => local, async () => local), 'local');
  assert.equal(await productionScope(account, () => account, async () => account), 'scope-one');
  for (const change of [{ accountScope: 'other' }, { signedIn: false }, { workspaceId: 'b' }, { userId: 'two' }]) {
    await assert.rejects(productionScope(account, () => ({ ...account, ...change }), async () => account), /切换/);
  }
});

test('a tab predating the server restart refreshes its scope before submitting exactly once', async () => {
  let state = account;
  const submitted: string[] = [];
  const scope = await productionScope(account, () => state, async () => {
    state = { ...account, accountScope: 'new-process' };
    return state;
  });
  submitted.push(scope);
  assert.deepEqual(submitted, ['new-process']);
});

test('switches during verification, including a workspace change or logout, block production', async () => {
  for (const change of [{ userId: 'two' }, { workspaceId: 'b' }, { signedIn: false }, { email: 'different@example.test' }]) {
    let state = account;
    await assert.rejects(productionScope(account, () => state, async () => {
      state = { ...account, ...change };
      return state;
    }), /切换/);
  }
  let state = account;
  await assert.rejects(productionScope(account, () => state, async () => {
    state = { ...account, accountScope: 'concurrent' };
    return account;
  }), /切换/);
});

test('incomplete or failed verification never sends the stale scope or falls back to local', async () => {
  for (const missing of [{ userId: '' }, { workspaceId: '' }]) {
    const prior = { ...account, ...missing };
    let state = prior;
    await assert.rejects(productionScope(prior, () => state, async () => {
      state = { ...prior, accountScope: 'new-process' };
      return state;
    }), /无法确认账号/);
  }
  for (const result of [null, { ...account, accountScope: undefined }, { ...account, error: 'offline' }, { ...account, loginPending: true }]) {
    await assert.rejects(productionScope(account, () => account, async () => result), /无法确认账号/);
  }
  await assert.rejects(productionScope(account, () => account, async () => { throw new Error('network'); }), /无法确认账号/);
});
