import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { rechargeRoutes } from '../server/recharge.ts';
import { authorizationUrl, OPENDESIGN_API_URL } from '../server/providers/opendesign.ts';
import { AMR_PROFILE_ENDPOINTS, rechargeIntentUrl } from '../shared/link-billing.ts';

function fixture(t: TestContext) {
  const user: {
    signedIn: boolean;
    accountScope: string;
    workspaceId: string;
    workspaceConfirmationRequired?: boolean;
  } = { signedIn: true, accountScope: 'scope', workspaceId: 'A' };
  const current = { workspaceId: 'A', activeWorkspaceId: 'A', workspaceMemberId: 'member', workspaceName: 'Team',
    role: 'owner', lifecycleState: 'active', permissions: { canManageBilling: true } };
  const snapshot = { ...current, plan: { tier: 'free' }, permissions: { canRecharge: true }, apiWallet: { enabled: true, balanceUsd: '0.0000' } };
  const requests: Request[] = [];
  const profile = { apiUrl: OPENDESIGN_API_URL, token: 'mock-control' };
  const app = rechargeRoutes(async () => user, async () => profile);
  const headers = { 'X-OpenTV-Account-Scope': 'scope', 'Content-Type': 'application/json' };
  const balance = () => app.request('/balance', { headers });
  const open = (amountUsd: unknown, workspaceId = 'A') => app.request('/recharge', {
    method: 'POST', headers, body: JSON.stringify({ workspaceId, amountUsd }),
  });
  const intent = { status: 200, intentId: 'browser-id' };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const req = new Request(url, init);
    requests.push(req);
    if (url.endsWith('/current')) return Response.json(current);
    if (url.endsWith('/billing/snapshot')) return Response.json(snapshot);
    if (url.endsWith('/auth/intents')) return Response.json({ intentId: intent.intentId }, { status: intent.status });
    throw Error('Unexpected request');
  });
  return { user, current, snapshot, profile, requests, balance, open, intent };
}

test('opens the new AMR wallet via a single control-key login intent per selection, never an order', async t => {
  const f = fixture(t);
  for (const amount of [20, 40, 100, 200, 400, 10, 123, 1000]) {
    const response = await f.open(amount);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await response.json(), { intentId: 'browser-id' });
    const calls = f.requests.splice(0);
    assert.deepEqual(calls.map(req => req.method), ['GET', 'GET', 'POST']);
    const intent = calls[2];
    assert.equal(intent.url, OPENDESIGN_API_URL + '/api/v1/auth/intents');
    assert.equal(intent.headers.get('authorization'), 'Bearer mock-control');
    assert.deepEqual(await intent.json(), { target: '/api-keys?workspaceId=A&billing=recharge&rechargeAmount=' + amount });
  }
  f.snapshot.apiWallet.balanceUsd = '30.0000';
  const balance = await f.balance();
  assert.equal((await balance.json()).balanceCents, 3000);
  assert.equal(f.requests.length, 2);
});

test('denies invalid amounts, missing login, changed scope, stale selection and non-owners without creating intents', async t => {
  const f = fixture(t);
  for (const value of [9, 10.1, '10', null, Number.MAX_SAFE_INTEGER]) assert.equal((await f.open(value)).status, 400);
  f.user.signedIn = false;
  assert.equal((await f.open(20)).status, 401);
  f.user.signedIn = true;
  f.user.accountScope = 'new';
  assert.equal((await f.open(20)).status, 409);
  assert.equal(f.requests.length, 0);
  f.user.accountScope = 'scope';
  assert.equal((await f.open(20, 'B')).status, 409);
  f.user.workspaceId = 'B';
  assert.equal((await f.balance()).status, 409);
  assert.equal((await f.open(20)).status, 409);
  f.user.workspaceId = 'A';
  f.user.workspaceConfirmationRequired = true;
  const requestsBeforeConfirm = f.requests.length;
  assert.equal((await f.balance()).status, 409);
  assert.equal((await f.open(20)).status, 409);
  assert.equal(f.requests.length, requestsBeforeConfirm);
  f.user.workspaceConfirmationRequired = false;
  f.current.role = 'admin';
  assert.equal((await f.open(20)).status, 403);
  f.current.role = 'owner';
  f.current.lifecycleState = 'locked';
  assert.equal((await f.open(20)).status, 403);
  f.current.lifecycleState = 'active';
  f.snapshot.permissions.canRecharge = false;
  assert.equal((await f.open(20)).status, 403);
  f.snapshot.permissions.canRecharge = true;
  f.profile.apiUrl = 'https://staging.invalid';
  assert.equal((await f.open(20)).status, 503);
  f.snapshot.apiWallet.enabled = false;
  assert.notEqual((await f.open(20)).status, 200);
  assert.ok(f.requests.every(r => r.method === 'GET'));
});

test('failed intent and malformed response do not fall back to a different payment path', async t => {
  const f = fixture(t);
  f.intent.status = 401;
  assert.equal((await f.open(20)).status, 401);
  f.intent.status = 200;
  f.intent.intentId = '';
  assert.equal((await f.open(20)).status, 502);
  assert.equal(f.requests.length, 6);
});

test('connector authorization accepts only trusted origins for the active AMR profile', t => {
  const previous = process.env.OPENTV_AMR_PROFILE;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENTV_AMR_PROFILE;
    else process.env.OPENTV_AMR_PROFILE = previous;
  });
  for (const selected of Object.values(AMR_PROFILE_ENDPOINTS)) {
    process.env.OPENTV_AMR_PROFILE = selected.profileName;
    for (const candidate of Object.values(AMR_PROFILE_ENDPOINTS)) {
      const link = candidate.loginUrl + '?code=sample';
      assert.equal(authorizationUrl(link), candidate === selected ? link : undefined);
    }
    const { hostname } = new URL(selected.loginUrl);
    for (const unsafe of [
      `http://${hostname}/login`, `https://${hostname}.example/login`,
      `https://${hostname}:8443/login`, `https://user@${hostname}/login`,
      selected.loginUrl + '?access_token=sample', selected.loginUrl + '#secret',
    ]) assert.equal(authorizationUrl(unsafe), undefined);
  }
});

test('supports explicit OPENTV_AMR_PROFILE=test and feature-test while blocking cross-environment origins', async t => {
  const prevProfile = process.env.OPENTV_AMR_PROFILE;
  t.after(() => {
    if (prevProfile === undefined) delete process.env.OPENTV_AMR_PROFILE;
    else process.env.OPENTV_AMR_PROFILE = prevProfile;
  });

  process.env.OPENTV_AMR_PROFILE = 'test';
  const f = fixture(t);

  // Prod apiUrl must be rejected when OPENTV_AMR_PROFILE=test.
  assert.equal((await f.open(20)).status, 503);

  // Matching test apiUrl succeeds and returns the paired test loginBaseUrl.
  f.profile.apiUrl = AMR_PROFILE_ENDPOINTS.test.apiUrl;
  const testRes = await f.open(20);
  assert.equal(testRes.status, 200);
  assert.deepEqual(await testRes.json(), {
    intentId: 'browser-id',
    loginBaseUrl: AMR_PROFILE_ENDPOINTS.test.loginUrl,
  });

  // Feature-test profile routes to amr-feature login origin.
  process.env.OPENTV_AMR_PROFILE = 'feature-test';
  f.profile.apiUrl = AMR_PROFILE_ENDPOINTS['feature-test'].apiUrl;
  const featureRes = await f.open(40);
  assert.equal(featureRes.status, 200);
  assert.deepEqual(await featureRes.json(), {
    intentId: 'browser-id',
    loginBaseUrl: AMR_PROFILE_ENDPOINTS['feature-test'].loginUrl,
  });

  // This process booted with the production renderer. A development
  // override on the server must not redirect its login intent elsewhere.
  for (const url of [AMR_PROFILE_ENDPOINTS.test.loginUrl, 'https://evil.example/login']) {
    assert.throws(() => rechargeIntentUrl('id-1', url), /environment mismatch/);
  }
  assert.equal(rechargeIntentUrl('id-2'), 'https://open-design.ai/cloud/login?intentId=id-2');
});
