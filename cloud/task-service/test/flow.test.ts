// End-to-end tests against the simulated supplier. No network, no real money.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { parseRetryAfter } from '../src/suppliers/types.ts';
import { ACCOUNT, startEnv, type Env } from './helpers.ts';

// muse-video-2.0: we charge $0.05/s (25 000 quota/s), it costs us $0.03/s.
const MUSE_PRICE_Q = 25_000;
const START_BALANCE_Q = 10 * 500_000;

let n = 0;
const req = (over: Record<string, unknown> = {}) => ({
  client_request_id: `req-${Date.now()}-${n++}`,
  model: 'muse-video-2.0', prompt: 'a rainbow over a city', duration: 10, resolution: '720p', ...over,
});

const ledgerShape = (t: any) => t.ledger.map((r: any) => `${r.type}:${r.amount_quota}:${r.wallet_status}`);

describe('M0-B task service with simulated 造片工厂', () => {
  let env: Env;
  before(async () => { env = await startEnv({ balanceUsd: 10 }); });
  after(async () => { await env.stop(); });

  const balance = async (): Promise<number> => (await env.call('GET', '/api/account')).body.balance_quota;

  test('catalog comes from the supplier GET /v1/models', async () => {
    const before = env.mock.stats.modelsRequests;
    const r = await env.call('GET', '/api/models');
    assert.equal(r.status, 200);
    const ids = r.body.data.map((m: any) => m.id).sort();
    assert.deepEqual(ids, ['tokenfree/muse-video-2.0', 'tokenfree/omni-1.2-flash', 'tokenfree/seedance-2.5']);
    assert.ok(env.mock.stats.modelsRequests >= before);
    // Supplier adds models: one with a published price, one without.
    env.mock.models.push({ id: 'brand-new-model', min_duration: 2, max_duration: 8, resolutions: ['1080p'], price_per_second: 0.2 });
    env.mock.models.push({ id: 'unpriced-model', min_duration: 2, max_duration: 8, resolutions: ['720p'] });
    const refreshed = await env.admin('POST', '/admin/catalog/refresh');
    assert.equal(refreshed.status, 200);
    const models = (await env.call('GET', '/api/models')).body.data;
    const priced = models.find((m: any) => m.id === 'tokenfree/brand-new-model');
    assert.ok(priced, 'a supplier model with a published price is on sale');
    assert.ok(Math.abs(priced.price_per_second.usd - 0.3) < 1e-9, 'price = upstream cost x default markup 1.5');
    assert.ok(!models.some((m: any) => m.id === 'tokenfree/unpriced-model'), 'a model with no price is not listed to customers');
    const unpriced = (await env.admin('GET', '/admin/catalog')).body.models.find((m: any) => m.id === 'tokenfree/unpriced-model');
    assert.equal(unpriced.available, false, 'operators see it, marked unavailable');
    assert.equal(unpriced.unavailableReason, 'no_price_configured');
    const submitsBefore = env.mock.stats.submits;
    const rej = await env.call('POST', '/api/generations', req({ model: 'unpriced-model', duration: 4 }));
    assert.equal(rej.status, 409);
    assert.equal(rej.body.error.code, 'model_unavailable');
    assert.equal(env.mock.stats.submits, submitsBefore, 'unpriced model never reaches the supplier');
  });

  test('happy path: hold -> submit -> poll -> download -> charge actual seconds', async () => {
    const b0 = await balance();
    const created = await env.call('POST', '/api/generations', req());
    assert.equal(created.status, 202, JSON.stringify(created.body));
    assert.equal(created.body.hold_quota, 10 * MUSE_PRICE_Q);
    assert.equal(await balance(), b0 - 10 * MUSE_PRICE_Q, 'hold taken at submit time');

    const t = await env.waitFor(created.body.id, ['succeeded', 'failed', 'needs_review']);
    assert.equal(t.status, 'succeeded');
    assert.equal(t.actual_seconds, 10);
    assert.equal(t.charged_quota, 250_000);
    assert.equal(t.released_quota, 0);
    assert.equal(t.cost_usd, 0.3, 'purchase cost recorded: 10 s x $0.03');
    assert.deepEqual(ledgerShape(t), ['hold:250000:applied', 'capture:250000:none']);
    assert.equal(await balance(), b0 - 250_000);

    const content = await env.call('GET', `/api/generations/${t.id}/content`);
    assert.equal(content.status, 200);
    const expected = env.mock.videoBytes(t.upstream_id);
    assert.ok(Buffer.compare(content.body, expected) === 0, 'downloaded bytes match the supplier file');
    assert.equal(t.video.sha256, createHash('sha256').update(expected).digest('hex'));
    assert.ok(env.mock.stats.cdnRequests >= 1, 'download followed the cross-domain redirect');
    assert.equal(env.mock.stats.cdnRequestsWithAuthorization, 0, 'API key NOT forwarded to the other domain');
    const kinds = t.events.map((e: any) => e.kind);
    for (const k of ['created', 'hold_applied', 'submit_sent', 'submit_accepted', 'upstream_succeeded', 'downloaded', 'settle_started', 'succeeded']) {
      assert.ok(kinds.includes(k), `event ${k}`);
    }
  });

  test('shorter video than requested: charge only the actual seconds, refund the rest', async () => {
    const b0 = await balance();
    const created = await env.call('POST', '/api/generations', req({ prompt: 'short one [mock:short]' }));
    const t = await env.waitFor(created.body.id, ['succeeded']);
    assert.equal(t.actual_seconds, 8.5);
    assert.equal(t.charged_quota, 212_500);
    assert.equal(t.released_quota, 37_500);
    assert.equal(t.cost_usd, 0.255);
    assert.deepEqual(ledgerShape(t), ['hold:250000:applied', 'capture:212500:none', 'release:37500:applied']);
    assert.equal(await balance(), b0 - 212_500);
  });

  test('supplier reports no duration: bill requested seconds and log it', async () => {
    const created = await env.call('POST', '/api/generations', req({ prompt: 'x [mock:no-duration]', duration: 5 }));
    const t = await env.waitFor(created.body.id, ['succeeded']);
    assert.equal(t.billed_seconds, 5);
    assert.ok(t.events.some((e: any) => e.kind === 'actual_duration_missing'));
  });

  test('generation fails upstream: whole hold refunded, no cost', async () => {
    const b0 = await balance();
    const created = await env.call('POST', '/api/generations', req({ prompt: 'boom [mock:fail]' }));
    const t = await env.waitFor(created.body.id, ['failed', 'succeeded']);
    assert.equal(t.status, 'failed');
    assert.equal(t.error.code, 'content_policy');
    assert.equal(t.charged_quota, 0);
    assert.equal(t.cost_usd, 0);
    assert.deepEqual(ledgerShape(t), ['hold:250000:applied', 'release:250000:applied']);
    assert.equal(await balance(), b0);
  });

  test('supplier rejects parameters (400): refunded, nothing retried', async () => {
    const b0 = await balance();
    const s0 = env.mock.stats.submits;
    const created = await env.call('POST', '/api/generations', req({ prompt: 'bad [mock:submit-400]' }));
    assert.equal(created.status, 202);
    const t = await env.waitFor(created.body.id, ['failed']);
    assert.equal(t.error.code, 'invalid_parameters');
    assert.equal(env.mock.stats.submits, s0 + 1);
    assert.equal(await balance(), b0);
  });

  test('our own validation stops bad requests before any money moves or upstream call', async () => {
    const s0 = env.mock.stats.submits;
    const b0 = await balance();
    const cases = [
      [req({ duration: 61 }), 'invalid_parameters'],
      [req({ resolution: '4k' }), 'invalid_parameters'],
      [req({ reference_images: ['http://insecure.example/a.png'] }), 'invalid_request'],
      [req({ input_reference: 'https://user:pw@example.com/a.png' }), 'invalid_request'],
      [{ ...req(), client_request_id: undefined }, 'invalid_request'],
    ] as const;
    for (const [body, code] of cases) {
      const r = await env.call('POST', '/api/generations', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.code, code);
    }
    const unknown = await env.call('POST', '/api/generations', req({ model: 'no-such-model' }));
    assert.equal(unknown.status, 409);
    assert.equal(unknown.body.error.code, 'model_unavailable');
    assert.equal(env.mock.stats.submits, s0);
    assert.equal(await balance(), b0);
  });

  test('insufficient balance: 402, nothing sent upstream', async () => {
    const s0 = env.mock.stats.submits;
    const r = await env.call('POST', '/api/generations', req({ model: 'seedance-2.5', duration: 30 })); // $29.40 > balance
    assert.equal(r.status, 402);
    assert.equal(r.body.error.code, 'insufficient_balance');
    assert.equal(env.mock.stats.submits, s0);
  });

  test('same client_request_id = same task; supplier called exactly once', async () => {
    const body = req({ prompt: 'idempotent please' });
    const s0 = env.mock.stats.submits;
    const [a, b] = await Promise.all([env.call('POST', '/api/generations', body), env.call('POST', '/api/generations', body)]);
    const c = await env.call('POST', '/api/generations', body);
    const ids = new Set([a.body.id ?? a.body.generation?.id, b.body.id ?? b.body.generation?.id, c.body.id]);
    assert.equal(ids.size, 1, 'all three calls refer to one task');
    assert.deepEqual([a.status, b.status].sort(), [200, 202]);
    assert.equal(c.status, 200);
    assert.equal(c.body.idempotent_replay, true);
    const t = await env.waitFor(c.body.id, ['succeeded']);
    assert.equal(env.mock.stats.submits, s0 + 1, 'exactly one upstream POST');
    assert.equal(ledgerShape(t).filter((x: string) => x.startsWith('hold')).length, 1, 'held once');
    const conflict = await env.call('POST', '/api/generations', { ...body, prompt: 'something else' });
    assert.equal(conflict.status, 409);
    assert.equal(env.mock.stats.submits, s0 + 1);
  });

  test('submit timeout: NOT resent; hold kept; operator attaches the original upstream id; charged once', async () => {
    const b0 = await balance();
    const s0 = env.mock.stats.submits;
    const created = await env.call('POST', '/api/generations', req({ prompt: 'slow answer [mock:submit-timeout]' }));
    assert.equal(created.status, 202);
    assert.equal(created.body.status, 'submit_unknown');
    assert.equal(await balance(), b0 - 250_000, 'hold kept while unknown');
    await new Promise((r) => setTimeout(r, 2_000)); // mock answers late; worker keeps ticking meanwhile
    assert.equal(env.mock.stats.submits, s0 + 1, 'no automatic resubmission');
    const still = (await env.admin('GET', `/admin/generations/${created.body.id}`)).body;
    assert.equal(still.status, 'submit_unknown');
    // Supplier got the Idempotency-Key = our task id, so the operator can match it.
    const upstream = [...env.mock.tasks.values()].find((t) => t.idempotencyKey === created.body.id);
    assert.ok(upstream, 'upstream task carries our task id');
    const rec = (await env.admin('GET', '/admin/reconcile')).body;
    assert.ok(rec.problems.some((p: any) => p.task === created.body.id && p.problem === 'submit_unknown'), 'reconcile flags it');

    const r = await env.admin('POST', `/admin/generations/${created.body.id}/resolve`, { action: 'attach_upstream', upstream_id: upstream.id, note: 'found in supplier console' });
    assert.equal(r.status, 200);
    const t = await env.waitFor(created.body.id, ['succeeded']);
    assert.equal(t.upstream_id, upstream.id);
    assert.equal(t.charged_quota, 250_000);
    assert.equal(env.mock.stats.submits, s0 + 1);
    assert.equal(await balance(), b0 - 250_000);
  });

  test('submit 5xx: NOT resent; operator confirms nothing was created -> refund', async () => {
    const b0 = await balance();
    const s0 = env.mock.stats.submits;
    const created = await env.call('POST', '/api/generations', req({ prompt: 'kaboom [mock:submit-500]' }));
    assert.equal(created.body.status, 'submit_unknown');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(env.mock.stats.submits, s0 + 1);
    const wrong = await env.admin('POST', `/admin/generations/${created.body.id}/resolve`, { action: 'resume' });
    assert.equal(wrong.status, 409, 'resume is not allowed for submit_unknown');
    const r = await env.admin('POST', `/admin/generations/${created.body.id}/resolve`, { action: 'not_submitted' });
    assert.equal(r.status, 200);
    const t = await env.waitFor(created.body.id, ['failed']);
    assert.deepEqual(ledgerShape(t), ['hold:250000:applied', 'release:250000:applied']);
    assert.equal(await balance(), b0);
  });

  test('polling: 429 with Retry-After is honoured, 503 tolerated, same id kept', async () => {
    const s0 = env.mock.stats.submits;
    const created = await env.call('POST', '/api/generations', req({ prompt: 'flaky [mock:poll-flaky]' }));
    const t = await env.waitFor(created.body.id, ['succeeded']);
    const transient = t.events.filter((e: any) => e.kind === 'poll_transient');
    assert.equal(transient.length, 2);
    assert.equal(transient[0].detail.http_status, 429);
    assert.equal(transient[0].detail.retry_after_ms, 1000);
    assert.ok(transient[0].detail.next_in_ms >= 1000, 'waited at least Retry-After');
    assert.ok(transient[1].at - transient[0].at >= 1000, 'next poll really happened after Retry-After');
    assert.equal(transient[1].detail.http_status, 503);
    assert.equal(env.mock.stats.submits, s0 + 1);
  });

  test('download hiccup is retried; expired download goes to review with hold kept', async () => {
    const flaky = await env.call('POST', '/api/generations', req({ prompt: 'dl [mock:download-flaky]' }));
    const ok = await env.waitFor(flaky.body.id, ['succeeded']);
    assert.equal(ok.download_attempts, 2);

    const b0 = await balance();
    const gone = await env.call('POST', '/api/generations', req({ prompt: 'dl [mock:download-gone]' }));
    const t = await env.waitFor(gone.body.id, ['needs_review']);
    assert.match(t.review_reason, /download_failed/);
    assert.equal(await balance(), b0 - 250_000, 'hold kept for a human decision');
    const r = await env.admin('POST', `/admin/generations/${gone.body.id}/resolve`, { action: 'fail_and_refund', note: 'supplier file expired' });
    assert.equal(r.status, 200);
    const done = await env.waitFor(gone.body.id, ['failed']);
    assert.equal(done.charged_quota, 0);
    assert.equal(await balance(), b0);
  });

  test('restart mid-generation: resumes polling the same upstream id, no resubmission', async () => {
    const s0 = env.mock.stats.submits;
    const created = await env.call('POST', '/api/generations', req({ prompt: 'long one [mock:slow]' }));
    await env.waitFor(created.body.id, ['running']);
    await env.restart();
    const mt = env.mock.tasks.get((await env.admin('GET', `/admin/generations/${created.body.id}`)).body.upstream_id)!;
    const pollsAtRestart = mt.polls;
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(mt.polls > pollsAtRestart, 'polling continued after restart');
    assert.equal(env.mock.stats.submits, s0 + 1);
    await env.admin('POST', `/admin/generations/${created.body.id}/resolve`, { action: 'fail_and_refund' }).then((r) => assert.equal(r.status, 409, 'cannot refund a running task'));
  });

  test('restart during an in-flight submit: becomes submit_unknown, never resent', async () => {
    // Simulate a crash between "hold applied" and "supplier answered": a task row left in "submitting".
    const now = Date.now();
    const id = 'gen_crashtest';
    env.app.store.insertTask({
      id, account_id: ACCOUNT, client_request_id: 'crash-1', request_hash: 'x', supplier: 'tokenfree', model: 'tokenfree/muse-video-2.0',
      request_json: JSON.stringify({ model: 'muse-video-2.0', prompt: 'p', duration: 2, resolution: '720p' }), status: 'submitting',
      requested_seconds: 2, price_quota_per_second: MUSE_PRICE_Q, cost_usd_micros_per_second: 30_000, deadline_at: now + 60_000, created_at: now, updated_at: now,
    });
    const s0 = env.mock.stats.submits;
    await env.restart();
    const t = (await env.admin('GET', `/admin/generations/${id}`)).body;
    assert.equal(t.status, 'submit_unknown');
    assert.match(t.review_reason, /restarted/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(env.mock.stats.submits, s0, 'nothing resent after restart');
    const r = await env.admin('POST', `/admin/generations/${id}/resolve`, { action: 'not_submitted' });
    assert.equal(r.body.status, 'failed');
  });

  test('isolation and auth', async () => {
    const created = await env.call('POST', '/api/generations', req());
    assert.equal((await env.call('GET', `/api/generations/${created.body.id}`, undefined, '777')).status, 404, 'other account cannot see it');
    const res = await fetch(`${env.app.url}/api/models`, { headers: { authorization: 'Bearer wrong', 'x-rainbow-account': ACCOUNT } });
    assert.equal(res.status, 401);
    const adm = await fetch(`${env.app.url}/admin/reconcile`, { headers: { authorization: 'Bearer svc-test-key' } });
    assert.equal(adm.status, 401, 'service key is not an admin key');
    await env.waitFor(created.body.id, ['succeeded']);
  });

  test('ledger reconciles: every finished task has hold = charge + refund', async () => {
    const r = (await env.admin('GET', '/admin/reconcile')).body;
    // Only the deliberately-unfinished "slow" task from the restart test may still be open.
    const real = r.problems.filter((p: any) => p.problem !== 'needs_review');
    assert.deepEqual(real, []);
    assert.equal(r.totals.by_status.submit_unknown ?? 0, 0);
    assert.ok(r.totals.cost_usd > 0);
    const ledger = (await env.admin('GET', '/admin/generations')).body.data;
    assert.ok(ledger.length >= 10);
  });
});

test('Retry-After parsing', () => {
  assert.equal(parseRetryAfter('3'), 3000);
  assert.equal(parseRetryAfter(null), undefined);
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:05 GMT', now), 5000);
});

describe('refunds are sent exactly once under concurrency', () => {
  let env: Env;
  let credits = 0;
  before(async () => {
    env = await startEnv({
      balanceUsd: 10,
      wallet: () => undefined,
    });
    // Slow down refunds so the worker tick (every 15 ms) overlaps with the operator action.
    const w = env.app.wallet;
    const original = w.credit.bind(w);
    w.credit = async (account: string, amount: number) => {
      credits++;
      await new Promise((r) => setTimeout(r, 200));
      return original(account, amount);
    };
  });
  after(async () => { await env.stop(); });

  test('operator refund racing the background worker credits once', async () => {
    const b0 = (await env.call('GET', '/api/account')).body.balance_quota;
    const created = await env.call('POST', '/api/generations', req({ prompt: 'x [mock:submit-500]' }));
    assert.equal(created.body.status, 'submit_unknown');
    const [r1, r2] = await Promise.all([
      env.admin('POST', `/admin/generations/${created.body.id}/resolve`, { action: 'not_submitted' }),
      env.admin('POST', `/admin/generations/${created.body.id}/resolve`, { action: 'not_submitted' }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409], 'second identical operator action is refused');
    const t = await env.waitFor(created.body.id, ['failed']);
    await new Promise((r) => setTimeout(r, 400)); // give any stray worker tick time to misbehave
    assert.equal(credits, 1, 'exactly one wallet credit');
    assert.equal(t.released_quota, 250_000);
    assert.equal((await env.call('GET', '/api/account')).body.balance_quota, b0);
    assert.ok((await env.admin('GET', '/admin/reconcile')).body.ok);
  });

  test('upstream failure refund (worker path) credits once', async () => {
    credits = 0;
    const created = await env.call('POST', '/api/generations', req({ prompt: 'x [mock:fail]' }));
    await env.waitFor(created.body.id, ['failed']);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(credits, 1);
  });
});
