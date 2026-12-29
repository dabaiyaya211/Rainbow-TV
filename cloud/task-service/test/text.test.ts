// Text AI tests: gift quota, wallet hold/capture/release, streaming, idempotency.
// Uses a simulated OpenAI-compatible upstream; no network, no real money.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startTextMock, type TextMock } from '../mock/text-mock.ts';
import { ACCOUNT, QUOTA_PER_USD, startEnv, testConfig, type Env } from './helpers.ts';
import { startApp, type App } from '../src/server.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadPricing, type Config } from '../src/config.ts';
import { LocalWallet } from '../src/wallet.ts';
import { Store } from '../src/db.ts';

const Q = QUOTA_PER_USD; // 500_000 quota = $1

function textConfig(dataDir: string, upstreamUrl: string, upstreamKey: string, over: Partial<Config> = {}): Config {
  const cfg = testConfig(dataDir, over);
  cfg.text = { enabled: true, upstream_url: upstreamUrl, upstream_key: upstreamKey, request_timeout_ms: 120_000 } as Config['text'];
  // pricing.json already has the text section; ensure gift_usd = 2 and a pro tier unconfigured.
  return cfg;
}

async function startTextEnv(mock: TextMock, over: Partial<Config> = {}, balanceUsd = 10) {
  const dataDir = mkdtempSync(join(tmpdir(), 'rtv-text-'));
  const cfg = textConfig(dataDir, mock.url, 'mock-text-key', over);
  const app = await startApp(cfg);
  if (app.wallet instanceof LocalWallet) app.wallet.setBalance(ACCOUNT, Math.round(balanceUsd * Q));
  const env = {
    app, cfg, dataDir,
    async call(method: string, path: string, body?: unknown, account = ACCOUNT) {
      const res = await fetch(app.url + path, {
        method,
        headers: { authorization: `Bearer ${cfg.serviceKey}`, 'x-rainbow-account': account, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const ct = res.headers.get('content-type') ?? '';
      return { status: res.status, body: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
    },
    async stop() { await app.stop(); rmSync(dataDir, { recursive: true, force: true }); },
  };
  return env;
}

describe('text AI', () => {
  let mock: TextMock;
  before(async () => { mock = await startTextMock({ apiKey: 'mock-text-key' }); });
  after(async () => { await mock.close(); });

  test('models endpoint lists default tier; pro hidden when unconfigured', async () => {
    const env = await startTextEnv(mock);
    try {
      const r = await env.call('GET', '/api/text/models');
      assert.equal(r.status, 200);
      assert.equal(r.body.enabled, true);
      const ids = r.body.data.map((m: any) => m.id);
      assert.deepEqual(ids, ['default']); // pro has no upstream_model in pricing.json
      assert.equal(r.body.data[0].upstream_model, 'deepseek-v4.1-flash');
    } finally { await env.stop(); }
  });

  test('gift granted once on first use; charge splits gift then wallet', async () => {
    const env = await startTextEnv(mock, {}, 10);
    try {
      const b0 = (await env.call('GET', '/api/account')).body;
      assert.equal(b0.gift.granted_quota, 0); // not granted until first text use
      assert.equal(b0.balance_quota, 10 * Q);

      const r = await env.call('POST', '/api/text/chat', {
        client_request_id: 't1', model: 'default',
        messages: [{ role: 'user', content: 'hi' }], max_tokens: 64,
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.rainbow.tier, 'default');
      assert.ok(r.body.rainbow.charge_quota > 0);

      const acc = (await env.call('GET', '/api/account')).body;
      assert.equal(acc.gift.granted_quota, 2 * Q); // $2 gift
      assert.ok(acc.gift.remaining_quota < 2 * Q, 'gift was consumed');
      assert.ok(acc.gift.remaining_quota >= 0);
      // Wallet only paid the part above the gift (or nothing if gift covered it).
      const expectedWallet = Math.max(0, r.body.rainbow.charge_quota - (2 * Q - acc.gift.remaining_quota));
      assert.equal(acc.balance_quota, 10 * Q - expectedWallet);

      // Second call does not re-grant.
      await env.call('POST', '/api/text/chat', { client_request_id: 't2', messages: [{ role: 'user', content: 'again' }] });
      const acc2 = (await env.call('GET', '/api/account')).body;
      assert.equal(acc2.gift.granted_quota, 2 * Q);
    } finally { await env.stop(); }
  });

  test('idempotent replay: same client_request_id returns same request, no double charge', async () => {
    const env = await startTextEnv(mock);
    try {
      const before = mock.stats.chatRequests;
      const body = { client_request_id: 'idem-1', messages: [{ role: 'user', content: 'hello' }] };
      const r1 = await env.call('POST', '/api/text/chat', body);
      const r2 = await env.call('POST', '/api/text/chat', body);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r2.body.idempotent_replay, true);
      assert.equal(r2.body.id, r1.body.id);
      // Upstream saw exactly one call.
      assert.equal(mock.stats.chatRequests, before + 1);
      const list = await env.call('GET', '/api/text/requests');
      assert.equal(list.body.data.filter((x: any) => x.client_request_id === 'idem-1').length, 1);
    } finally { await env.stop(); }
  });

  test('insufficient balance -> 402, nothing charged upstream', async () => {
    const env = await startTextEnv(mock, {}, 0); // empty wallet
    try {
      // First request succeeds entirely on the $2 gift even with an empty wallet.
      const r = await env.call('POST', '/api/text/chat', { messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      // Drain gift artificially, then a new request cannot be held -> 402.
      env.app.store.db.prepare('UPDATE gift_grants SET remaining_quota = 0').run();
      const before = mock.stats.chatRequests;
      const r2 = await env.call('POST', '/api/text/chat', { messages: [{ role: 'user', content: 'more' }] });
      assert.equal(r2.status, 402);
      assert.equal(r2.body.error.code, 'insufficient_balance');
      assert.equal(mock.stats.chatRequests, before, 'upstream not called when hold fails');
    } finally { await env.stop(); }
  });

  test('upstream failure releases the whole hold (wallet refunded)', async () => {
    mock.pushFailure({ status: 500, body: { error: { message: 'boom' } } });
    const env = await startTextEnv(mock, {}, 10);
    try {
      const b0 = (await env.call('GET', '/api/account')).body.balance_quota;
      const r = await env.call('POST', '/api/text/chat', { messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(r.status, 502);
      const b1 = (await env.call('GET', '/api/account')).body.balance_quota;
      assert.equal(b1, b0, 'hold fully released after upstream 500');
      const req = await env.call('GET', `/api/text/requests/${r.body.request_id ?? ''}`).catch(() => null);
      // request_id is in error body only sometimes; check list
      const list = await env.call('GET', '/api/text/requests');
      const last = list.body.data[0];
      assert.equal(last.status, 'failed');
    } finally { await env.stop(); }
  });

  test('streaming request settles with usage from the stream', async () => {
    const env = await startTextEnv(mock, {}, 10);
    try {
      const res = await fetch(env.app.url + '/api/text/chat', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.cfg.serviceKey}`, 'x-rainbow-account': ACCOUNT, 'content-type': 'application/json' },
        body: JSON.stringify({ client_request_id: 's1', stream: true, messages: [{ role: 'user', content: 'stream please' }] }),
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.ok(text.includes('mock'), 'SSE content received');
      assert.ok(text.includes('[DONE]'));
      // give settlement a tick
      await new Promise((r) => setTimeout(r, 50));
      const list = await env.call('GET', '/api/text/requests');
      const row = list.body.data.find((x: any) => x.client_request_id === 's1');
      assert.equal(row.status, 'succeeded');
      assert.ok(row.prompt_tokens > 0);
      assert.ok(row.completion_tokens > 0);
      assert.ok(row.charge_quota >= 0);
    } finally { await env.stop(); }
  });

  test('stream ending without a usage chunk releases the hold and charges nothing', async () => {
    const env = await startTextEnv(mock, {}, 10);
    (mock as any).omitStreamUsage = true;
    try {
      const b0 = (await env.call('GET', '/api/account')).body.balance_quota;
      const res = await fetch(env.app.url + '/api/text/chat', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.cfg.serviceKey}`, 'x-rainbow-account': ACCOUNT, 'content-type': 'application/json' },
        body: JSON.stringify({ client_request_id: 'nu1', stream: true, messages: [{ role: 'user', content: 'no usage' }] }),
      });
      assert.equal(res.status, 200);
      await res.text();
      await new Promise((r) => setTimeout(r, 100));
      const b1 = (await env.call('GET', '/api/account')).body.balance_quota;
      assert.equal(b1, b0, 'hold released, nothing charged');
      const list = await env.call('GET', '/api/text/requests');
      const row = list.body.data.find((x: any) => x.client_request_id === 'nu1');
      assert.equal(row.status, 'succeeded');
      assert.equal(env.app.store.getTextRequest(row.id)!.error_code, 'usage_missing');
    } finally { (mock as any).omitStreamUsage = false; await env.stop(); }
  });

  test('unknown model -> 400', async () => {
    const env = await startTextEnv(mock);
    try {
      const r = await env.call('POST', '/api/text/chat', { model: 'nope', messages: [{ role: 'user', content: 'x' }] });
      assert.equal(r.status, 400);
    } finally { await env.stop(); }
  });

  test('partial gift consumption: charge larger than remaining gift uses partial gift then wallet', async () => {
    const env = await startTextEnv(mock, {}, 10);
    try {
      // Simulate a nearly-drained gift: the $2 grant exists but only 2000 quota (~$0.004) remains.
      env.app.store.ensureGiftGrant(ACCOUNT, 2 * Q);
      env.app.store.db.prepare('UPDATE gift_grants SET remaining_quota = 2000 WHERE account_id = ?').run(ACCOUNT);

      // Upstream reports usage whose charge (~4.9K quota) exceeds the remaining gift
      // but stays within the wallet hold estimate (max_tokens = 8192).
      const origUsage = mock.usage;
      mock.usage = { prompt_tokens: 4, completion_tokens: 8192 };
      let r;
      try {
        r = await env.call('POST', '/api/text/chat', {
          client_request_id: 'p2',
          messages: [{ role: 'user', content: 'x' }],
          max_tokens: 8192,
        });
      } finally { mock.usage = origUsage; }

      assert.equal(r.status, 200, JSON.stringify(r.body));
      const row = env.app.store.getTextRequest(r.body.rainbow.request_id);
      assert.ok(row, 'request should exist');
      assert.equal(row.gift_quota, 2000, 'gift part = the remaining gift, fully drained');
      assert.ok((row.wallet_quota ?? 0) > 0, 'wallet charged for the part above the gift');
      assert.equal(row.charge_quota, (row.gift_quota ?? 0) + (row.wallet_quota ?? 0), 'charge = gift + wallet (hold covered the rest)');

      const ledger = env.app.store.textLedgerFor(row.id);
      const ledgerTypes = ledger.map((x: any) => x.type);
      assert.ok(ledgerTypes.includes('gift'), 'gift part should be in ledger');
      assert.ok(ledgerTypes.includes('capture'), 'wallet capture part should be in ledger');
      assert.equal(env.app.store.getGiftGrant(ACCOUNT)!.remaining_quota, 0, 'gift left at zero');
    } finally { await env.stop(); }
  });

  test('two concurrent streaming requests cannot both rely on the same gift: second must hold wallet', async () => {
    // Wallet balance large enough for both requests' wallet holds.
    const env = await startTextEnv(mock, {}, 10);
    try {
      // Drain the gift to a small remainder: enough to partly cover one request, not two.
      env.app.store.ensureGiftGrant(ACCOUNT, 2 * Q);
      env.app.store.db.prepare('UPDATE gift_grants SET remaining_quota = 2000 WHERE account_id = ?').run(ACCOUNT);

      const call = (crid: string) => fetch(env.app.url + '/api/text/chat', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.cfg.serviceKey}`, 'x-rainbow-account': ACCOUNT, 'content-type': 'application/json' },
        body: JSON.stringify({ client_request_id: crid, stream: true, messages: [{ role: 'user', content: 'c' }] }),
      });
      // Fire two streaming requests concurrently for the same account.
      const [r1, r2] = await Promise.all([call('cc1'), call('cc2')]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      await Promise.all([r1.text(), r2.text()]);
      await new Promise((r) => setTimeout(r, 150));

      const list = await env.call('GET', '/api/text/requests');
      const rows = list.body.data.filter((x: any) => x.client_request_id === 'cc1' || x.client_request_id === 'cc2');
      assert.equal(rows.length, 2);
      const storeRows = rows.map((x: any) => env.app.store.getTextRequest(x.id)!);
      for (const row of storeRows) assert.equal(row.status, 'succeeded', row.id);

      // Every request must be fully collected: gift_part + wallet_part == charge_quota.
      // The concurrent-streaming gift bug would leave uncollected quota in the capture ledger.
      for (const row of storeRows) {
        assert.ok(row.charge_quota !== null && row.charge_quota > 0, 'charge > 0');
        assert.equal(
          row.charge_quota,
          (row.gift_quota ?? 0) + (row.wallet_quota ?? 0),
          `charge fully covered by gift+wallet for ${row.id}`,
        );
      }
      // Total wallet parts across both requests must cover everything the gift did not.
      const giftTotal = storeRows.reduce((a: number, r: any) => a + (r.gift_quota ?? 0), 0);
      const walletTotal = storeRows.reduce((a: number, r: any) => a + (r.wallet_quota ?? 0), 0);
      assert.ok(giftTotal > 0, 'some gift should have been consumed');
      assert.ok(walletTotal > 0, 'wallet must cover what gift cannot');
      // No request may report uncollected quota in its capture ledger.
      for (const row of storeRows) {
        const ledger = env.app.store.textLedgerFor(row.id);
        for (const e of ledger) assert.ok(!e.note || !e.note.includes('uncollected'), `no uncollected note for ${row.id}`);
      }
    } finally { await env.stop(); }
  });
});
