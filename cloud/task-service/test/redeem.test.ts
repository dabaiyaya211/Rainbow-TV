// M4-A: redeem codes (batch creation, redemption, one-time use, expiry, wrong codes,
// rate limiting, parallel redemption of one code, wallet failure handling) and the
// yuan display. Local wallet + simulated supplier only; no real money involved.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fenToQuota, fenToYuanString, quotaToFen } from '../src/money.ts';
import { generateCode, normalizeCode } from '../src/redeem.ts';
import { ACCOUNT, QUOTA_PER_USD, startEnv, type Env } from './helpers.ts';

const RATE = 7.2; // placeholder sale rate in config/pricing.json
const RATE_MICROS = 7_200_000;

async function withEnv(fn: (env: Env) => Promise<void>, over: Parameters<typeof startEnv>[0] = {}): Promise<void> {
  const env = await startEnv({ balanceUsd: 0, ...over });
  try { await fn(env); } finally { await env.stop(); }
}

const makeBatch = async (env: Env, body: Record<string, unknown> = {}): Promise<{ batch: any; codes: string[] }> => {
  const r = await env.admin('POST', '/admin/redeem/batches', { face_value_cny: 100, count: 3, valid_days: 30, note: 'test batch', ...body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
// The local test wallet only knows accounts that exist; real New API users always do.
const ensureWallet = (env: Env, account: string): void => { env.app.store.db.prepare('INSERT OR IGNORE INTO local_wallets (account_id, balance_quota) VALUES (?, 0)').run(account); };
const redeem = (env: Env, code: string, account = ACCOUNT) => { ensureWallet(env, account); return env.call('POST', '/api/redeem', { code }, account); };
const balanceQuota = async (env: Env, account = ACCOUNT): Promise<number> => (ensureWallet(env, account), await env.call('GET', '/api/account', undefined, account)).body.balance.quota;

describe('money conversion (integers, no floating point on money)', () => {
  test('face value in fen -> quota at the sale rate, and back', () => {
    // ¥100 at 7.2 yuan/USD = 13.888..USD = 6,944,444.4 quota, rounded UP
    assert.equal(fenToQuota(10_000, QUOTA_PER_USD, RATE_MICROS), 6_944_445);
    assert.equal(fenToQuota(1, QUOTA_PER_USD, RATE_MICROS) > 0, true);
    // display rounds down, so it never shows more than the balance
    assert.equal(quotaToFen(6_944_444, QUOTA_PER_USD, RATE_MICROS), 9_999);
    assert.equal(quotaToFen(6_944_445, QUOTA_PER_USD, RATE_MICROS), 10_000);
    // a top-up of any face value shows back exactly that face value
    for (const fen of [1, 99, 100, 1234, 9_999, 10_000, 50_000, 1_000_000]) {
      assert.equal(quotaToFen(fenToQuota(fen, QUOTA_PER_USD, RATE_MICROS), QUOTA_PER_USD, RATE_MICROS), fen, `fen ${fen}`);
    }
    assert.equal(fenToYuanString(5), '0.05');
    assert.equal(fenToYuanString(123_456), '1234.56');
    // large amounts stay exact (products exceed 2^53)
    assert.equal(fenToQuota(100_000_000, QUOTA_PER_USD, RATE_MICROS), 69_444_444_445);
  });
});

describe('code format', () => {
  test('generated codes are long, unique, and carry a check; typing slips are forgiven but wrong characters are not', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const c = generateCode();
      assert.match(c, /^RB-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{2}$/);
      assert.ok(normalizeCode(c), c);
      seen.add(c);
    }
    assert.equal(seen.size, 2000);
    const c = generateCode();
    assert.equal(normalizeCode(c.toLowerCase().replaceAll('-', ' ')), normalizeCode(c)); // case, spaces
    assert.equal(normalizeCode(`  ${c.replaceAll('-', '－')} `), normalizeCode(c)); // full-width dashes
    // change one character: the check characters catch it
    const i = c.length - 4;
    const other = c[i] === 'A' ? 'B' : 'A';
    assert.equal(normalizeCode(c.slice(0, i) + other + c.slice(i + 1)), null);
    assert.equal(normalizeCode('RB-0000-0000'), null);
    assert.equal(normalizeCode(''), null);
    assert.equal(normalizeCode(42), null);
  });
});

describe('M4-A redeem codes', () => {
  test('admin makes a batch; only hashes are stored; bad batch requests are refused', async () => {
    await withEnv(async (env) => {
      const { batch, codes } = await makeBatch(env, { count: 5, face_value_cny: 50 });
      assert.equal(codes.length, 5);
      assert.equal(new Set(codes).size, 5);
      assert.equal(batch.face_value.cny, '50.00');
      assert.equal(batch.unused, 5);
      // the database holds no usable code text
      const rows = env.app.store.db.prepare('SELECT * FROM redeem_codes').all() as Record<string, unknown>[];
      const dump = JSON.stringify(rows);
      for (const c of codes) assert.ok(!dump.includes(c) && !dump.includes(normalizeCode(c)!), 'plain code found in database');
      // listing shows a hint only
      const list = (await env.admin('GET', `/admin/redeem/codes?batch_id=${batch.id}`)).body.data;
      assert.equal(list.length, 5);
      assert.ok(list.every((c: any) => c.status === 'unused' && /^…[0-9A-Z]{4}$/.test(c.code_hint) && !('code' in c)));
      // lookup by full code
      const found = await env.admin('POST', '/admin/redeem/lookup', { code: codes[0] });
      assert.equal(found.status, 200);
      assert.equal(found.body.status, 'unused');
      assert.equal((await env.admin('POST', '/admin/redeem/lookup', { code: generateCode() })).status, 404);

      for (const bad of [{ face_value_cny: 0 }, { face_value_cny: -5 }, { face_value_cny: 1.234 }, { face_value_cny: 'x' }, { count: 0 }, { count: 1001 }, { count: 1.5 }, { valid_days: 0 }, { expires_at: Date.now() - 1000 }]) {
        const r = await env.admin('POST', '/admin/redeem/batches', { face_value_cny: 10, count: 1, ...bad });
        assert.equal(r.status, 400, JSON.stringify(bad));
        assert.equal(r.body.error.code, 'invalid_request');
      }
      // customers cannot reach the admin interface
      const res = await fetch(`${env.app.url}/admin/redeem/batches`, { method: 'POST', headers: { authorization: `Bearer ${env.cfg.serviceKey}`, 'content-type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 401);
    });
  });

  test('normal redemption: balance rises at once, top-up recorded, admin sees who used it', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { face_value_cny: 100, count: 2 });
      assert.equal(await balanceQuota(env), 0);
      // typed sloppily: lower case, spaces
      const r = await redeem(env, codes[0].toLowerCase().replaceAll('-', ' '));
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.redeemed.face_value.cny, '100.00');
      assert.equal(r.body.redeemed.credited_quota, 6_944_445);
      assert.equal(r.body.redeemed.pricing_version, 'placeholder-2026-12-22');
      assert.equal(r.body.balance.quota, 6_944_445);
      assert.equal(r.body.balance.cny, '100.00'); // shows exactly the face value
      assert.equal(await balanceQuota(env), 6_944_445);
      const acct = (await env.call('GET', '/api/account')).body;
      assert.equal(acct.balance.currency, 'CNY');
      assert.equal(acct.balance_quota, 6_944_445); // old field kept

      // the customer's own top-up history
      const hist = (await env.call('GET', '/api/topups')).body.data;
      assert.equal(hist.length, 1);
      assert.equal(hist[0].status, 'applied');
      assert.equal(hist[0].face_value.cny, '100.00');
      assert.ok(!('account_id' in hist[0]));
      assert.equal((await env.call('GET', '/api/topups', undefined, '99')).body.data.length, 0);

      // admin: status and who used it
      const detail = (await env.admin('POST', '/admin/redeem/lookup', { code: codes[0] })).body;
      assert.equal(detail.status, 'redeemed');
      assert.equal(detail.account_id, ACCOUNT);
      assert.ok(detail.redeemed_at);
      assert.equal(detail.topup.status, 'applied');
      assert.equal(detail.topup.amount_quota, 6_944_445);
      assert.equal(detail.topup.cny_per_usd, RATE);
      assert.equal(detail.topup.quota_per_usd, QUOTA_PER_USD);
      const unused = (await env.admin('GET', '/admin/redeem/codes?status=unused')).body.data;
      assert.equal(unused.length, 1);
      const batches = (await env.admin('GET', '/admin/redeem/batches')).body.data;
      assert.equal(batches[0].redeemed, 1);
      assert.equal(batches[0].unused, 1);

      // reconciliation is clean and counts the top-up
      const rec = (await env.admin('GET', '/admin/reconcile')).body;
      assert.equal(rec.ok, true, JSON.stringify(rec.problems));
      assert.equal(rec.topups.applied_quota, 6_944_445);
      assert.equal(rec.topups.applied_face_cny_fen, 10_000);
    });
  });

  test('a used code cannot be used again (same or another account)', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 1 });
      assert.equal((await redeem(env, codes[0])).status, 200);
      const again = await redeem(env, codes[0]);
      assert.equal(again.status, 409);
      assert.equal(again.body.error.code, 'redeem_code_used');
      const other = await redeem(env, codes[0], '77');
      assert.equal(other.status, 409);
      assert.equal(await balanceQuota(env), 6_944_445); // only once
      assert.equal(await balanceQuota(env, '77'), 0);
    });
  });

  test('an expired code is refused, with its own error code', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 1, expires_at: Date.now() + 300 });
      await new Promise((r) => setTimeout(r, 400));
      const r = await redeem(env, codes[0]);
      assert.equal(r.status, 410);
      assert.equal(r.body.error.code, 'redeem_code_expired');
      assert.equal(await balanceQuota(env), 0);
      const listed = (await env.admin('GET', '/admin/redeem/codes')).body.data;
      assert.equal(listed[0].status, 'expired');
    });
  });

  test('mistyped and non-existing codes: distinct errors, no money moves', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 1 });
      const typo = codes[0].slice(0, -1) + (codes[0].endsWith('A') ? 'B' : 'A');
      const a = await redeem(env, typo);
      assert.equal(a.status, 400);
      assert.equal(a.body.error.code, 'redeem_code_invalid_format');
      const b = await redeem(env, generateCode()); // well-formed, but never issued
      assert.equal(b.status, 404);
      assert.equal(b.body.error.code, 'redeem_code_not_found');
      assert.equal((await redeem(env, '')).status, 400);
      assert.equal((await env.call('POST', '/api/redeem', {})).body.error.code, 'invalid_request');
      assert.equal(await balanceQuota(env), 0);
    });
  });

  test('a cancelled code cannot be redeemed; only unused codes can be cancelled', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 2 });
      const id = (await env.admin('POST', '/admin/redeem/lookup', { code: codes[0] })).body.id;
      const v = await env.admin('POST', `/admin/redeem/codes/${id}/void`, { reason: 'sent to the wrong person' });
      assert.equal(v.status, 200);
      assert.equal(v.body.status, 'void');
      const r = await redeem(env, codes[0]);
      assert.equal(r.status, 410);
      assert.equal(r.body.error.code, 'redeem_code_void');
      assert.equal((await redeem(env, codes[1])).status, 200);
      const id2 = (await env.admin('POST', '/admin/redeem/lookup', { code: codes[1] })).body.id;
      assert.equal((await env.admin('POST', `/admin/redeem/codes/${id2}/void`, {})).status, 409);
    });
  });

  test('guessing is limited per account; the limit blocks even a right code and survives a restart', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 2 });
      for (let i = 0; i < 5; i++) assert.equal((await redeem(env, generateCode())).status, 404);
      const blocked = await redeem(env, generateCode());
      assert.equal(blocked.status, 429);
      assert.equal(blocked.body.error.code, 'redeem_rate_limited');
      assert.ok(blocked.body.error.retry_after_ms > 0);
      // a right code is also refused while blocked, and nothing is spent
      assert.equal((await redeem(env, codes[0])).status, 429);
      assert.equal(await balanceQuota(env), 0);
      // another account on the same source is not blocked by this account's failures
      assert.equal((await redeem(env, codes[0], '55')).status, 200);
      // a restart does not clear the limit
      await env.restart();
      assert.equal((await redeem(env, codes[1])).status, 429);
    }, { cfg: { redeem: { maxFailsPerAccount: 5, maxFailsPerSource: 1000, windowMs: 60_000 } } });
  });

  test('guessing is limited per source address across accounts; the block ends after the window', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 1 });
      for (let i = 0; i < 6; i++) assert.equal((await redeem(env, generateCode(), String(100 + i))).status, 404);
      // a different account, same source: blocked
      const blocked = await redeem(env, codes[0], '200');
      assert.equal(blocked.status, 429);
      await new Promise((r) => setTimeout(r, 1_300));
      assert.equal((await redeem(env, codes[0], '200')).status, 200);
    }, { cfg: { redeem: { maxFailsPerAccount: 5, maxFailsPerSource: 6, windowMs: 1_200 } } });
  });

  test('the same code sent many times at once: exactly one succeeds, the balance rises once', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 1, face_value_cny: 30 });
      // 12 requests from 12 different accounts, all at the same moment
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => redeem(env, codes[0], String(300 + i))));
      const ok = results.filter((r) => r.status === 200);
      assert.equal(ok.length, 1, results.map((r) => r.status).join(','));
      assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.body.error.code === 'redeem_code_used'));
      const winner = String(300 + results.findIndex((r) => r.status === 200));
      const expected = fenToQuota(3_000, QUOTA_PER_USD, RATE_MICROS);
      let total = 0;
      for (let i = 0; i < 12; i++) total += await balanceQuota(env, String(300 + i));
      assert.equal(total, expected);
      assert.equal(await balanceQuota(env, winner), expected);
      assert.equal(env.app.store.db.prepare('SELECT COUNT(*) AS n FROM topups').get()!.n, 1);
      assert.equal((await env.admin('GET', '/admin/reconcile')).body.ok, true);
    }, { cfg: { redeem: { maxFailsPerAccount: 5, maxFailsPerSource: 1000, windowMs: 60_000 } } });
  });

  test('the same code sent many times at once by ONE account: still exactly once', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 1, face_value_cny: 10 });
      const results = await Promise.all(Array.from({ length: 4 }, () => redeem(env, codes[0])));
      assert.equal(results.filter((r) => r.status === 200).length, 1);
      assert.equal(await balanceQuota(env), fenToQuota(1_000, QUOTA_PER_USD, RATE_MICROS));
    });
  });

  test('wallet definitely failed: nothing changes and the code can be used again', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 1 });
      const real = env.app.wallet.credit.bind(env.app.wallet);
      env.app.wallet.credit = async () => ({ kind: 'failed', reason: 'simulated outage' });
      const r = await redeem(env, codes[0]);
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, 'wallet_unavailable');
      assert.equal(await balanceQuota(env), 0);
      const st = (await env.admin('POST', '/admin/redeem/lookup', { code: codes[0] })).body;
      assert.equal(st.status, 'unused');
      assert.equal(st.topup, null);
      env.app.wallet.credit = real;
      assert.equal((await redeem(env, codes[0])).status, 200);
      assert.equal(await balanceQuota(env), 6_944_445);
      const topups = (await env.admin('GET', '/admin/topups')).body.data;
      assert.deepEqual(topups.map((t: any) => t.status).sort(), ['applied', 'failed']); // the failed try stays on record
      assert.equal((await env.admin('GET', '/admin/reconcile')).body.ok, true);
    });
  });

  test('wallet answer unknown: the code stays used, it is flagged, and an operator decides', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 1 });
      const real = env.app.wallet.credit.bind(env.app.wallet);
      env.app.wallet.credit = async () => ({ kind: 'unknown', reason: 'timeout' });
      const r = await redeem(env, codes[0]);
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, 'redeem_pending_review');
      env.app.wallet.credit = real;
      // retrying does not pay again
      assert.equal((await redeem(env, codes[0])).status, 409);
      assert.equal(await balanceQuota(env), 0);
      const rec = (await env.admin('GET', '/admin/reconcile')).body;
      assert.equal(rec.ok, false);
      assert.ok(rec.problems.some((p: any) => /unknown/.test(p.problem)));
      // operator checked: the money did not arrive -> code is released and can be used
      const topupId = (await env.admin('GET', '/admin/topups')).body.data[0].id;
      assert.equal((await env.admin('POST', `/admin/topups/${topupId}/resolve`, { outcome: 'maybe' })).status, 400);
      assert.equal((await env.admin('POST', `/admin/topups/${topupId}/resolve`, { outcome: 'not_applied' })).status, 200);
      assert.equal((await env.admin('POST', `/admin/topups/${topupId}/resolve`, { outcome: 'applied' })).status, 409);
      assert.equal((await redeem(env, codes[0])).status, 200);
      assert.equal((await env.admin('GET', '/admin/reconcile')).body.ok, true);
    });
  });

  test('service stopped in the middle of a redemption: the top-up becomes "unknown" at start-up and an operator can settle it', async () => {
    await withEnv(async (env) => {
      const { codes } = await makeBatch(env, { count: 1 });
      // What a crash between "code claimed" and "wallet answered" leaves behind.
      const row = env.app.store.db.prepare('SELECT id, face_cny_fen FROM redeem_codes').get() as { id: string; face_cny_fen: number };
      const now = Date.now();
      env.app.store.db.prepare(`UPDATE redeem_codes SET status = 'redeemed', account_id = ?, redeemed_at = ? WHERE id = ?`).run(ACCOUNT, now, row.id);
      const t = env.app.store.db.prepare(`INSERT INTO topups (account_id, kind, code_id, face_cny_fen, amount_quota, quota_per_usd, cny_per_usd_micros, pricing_version, wallet_status, created_at, updated_at)
        VALUES (?, 'redeem', ?, ?, 6944445, ?, ?, 'placeholder-2026-12-22', 'in_flight', ?, ?)`).run(ACCOUNT, row.id, row.face_cny_fen, QUOTA_PER_USD, RATE_MICROS, now, now);
      env.app.store.db.prepare('UPDATE redeem_codes SET topup_id = ? WHERE id = ?').run(Number(t.lastInsertRowid), row.id);
      assert.equal((await redeem(env, codes[0])).body.error.code, 'redeem_code_used');

      await env.restart(); // start-up recovery
      const topups = (await env.admin('GET', '/admin/topups')).body.data;
      assert.equal(topups.length, 1);
      assert.equal(topups[0].status, 'unknown');
      const rec = (await env.admin('GET', '/admin/reconcile')).body;
      assert.equal(rec.ok, false);
      assert.ok(rec.problems.some((p: any) => /unknown/.test(p.problem)));
      assert.equal(await balanceQuota(env), 0);

      // operator checked the wallet: nothing arrived -> code is released and works again
      assert.equal((await env.admin('POST', `/admin/topups/${topups[0].id}/resolve`, { outcome: 'not_applied' })).status, 200);
      assert.equal((await env.admin('POST', '/admin/redeem/lookup', { code: codes[0] })).body.status, 'unused');
      assert.equal((await redeem(env, codes[0])).status, 200);
      assert.equal(await balanceQuota(env), 6_944_445);
      assert.equal((await env.admin('GET', '/admin/reconcile')).body.ok, true);
    });
  });

  test('model prices are also shown in yuan', async () => {
    await withEnv(async (env) => {
      const models = (await env.call('GET', '/api/models')).body.data as any[];
      assert.ok(models.length > 0);
      const m = models[0];
      assert.equal(m.price_per_second.cny, Math.round(m.price_per_second.usd * RATE * 10_000) / 10_000);
    });
  });
});
