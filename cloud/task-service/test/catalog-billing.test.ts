// Decisions of 2026-12-18 (RAI-2):
//  - failure billing follows the supplier, configurable per supplier (default: full refund)
//  - a model can be taken off sale by editing the pricing file, effective immediately
//  - the real 造片工厂 /v1/models reports ids only, so limits come from our pricing file
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { loadPricing } from '../src/config.ts';
import { startEnv, type Env } from './helpers.ts';

const MUSE_PRICE_Q = 25_000; // $0.05/s at 500 000 quota per USD
const REPO_PRICING = resolve(import.meta.dirname, '../config/pricing.json');

let n = 0;
const req = (over: Record<string, unknown> = {}) => ({
  client_request_id: `cb-${Date.now()}-${n++}`,
  model: 'muse-video-2.0', prompt: 'a rainbow over a city', duration: 10, resolution: '720p', ...over,
});
const ledgerShape = (t: any) => t.ledger.map((r: any) => `${r.type}:${r.amount_quota}:${r.wallet_status}`);

/** A private, editable copy of the pricing file. */
function pricingCopy(edit?: (p: any) => void): { path: string; edit(fn: (p: any) => void): void; writeRaw(text: string): void; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'rtv-pricing-'));
  const path = join(dir, 'pricing.json');
  copyFileSync(REPO_PRICING, path);
  let bump = 0;
  const touch = () => { const t = Date.now() / 1000 + ++bump; utimesSync(path, t, t); };
  const api = {
    path,
    edit(fn: (p: any) => void) {
      const p = JSON.parse(readFileSync(path, 'utf8'));
      fn(p);
      writeFileSync(path, JSON.stringify(p, null, 2));
      touch();
    },
    writeRaw(text: string) { writeFileSync(path, text); touch(); },
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
  if (edit) api.edit(edit);
  return api;
}

describe('catalog: real-supplier shape, documented limits, hide switch', () => {
  let env: Env;
  let pricing: ReturnType<typeof pricingCopy>;
  before(async () => {
    pricing = pricingCopy();
    env = await startEnv({ mock: { bareModels: true }, cfg: { pricing: loadPricing(pricing.path), pricingFile: pricing.path } });
  });
  after(async () => { await env.stop(); pricing.cleanup(); });

  test('supplier lists ids only: limits come from the pricing file and are enforced before any upstream call', async () => {
    const models = (await env.call('GET', '/api/models')).body.data;
    const seedance = models.find((m: any) => m.id === 'tokenfree/seedance-2.5');
    assert.equal(seedance.min_seconds, 4);
    assert.equal(seedance.max_seconds, 30);
    assert.deepEqual(seedance.resolutions, ['480p', '720p']);
    const s0 = env.mock.stats.submits;
    const tooLong = await env.call('POST', '/api/generations', req({ model: 'seedance-2.5', duration: 31 }));
    assert.equal(tooLong.status, 400);
    const badRes = await env.call('POST', '/api/generations', req({ model: 'omni-1.2-flash', duration: 5, resolution: '1080p' }));
    assert.equal(badRes.status, 400);
    assert.equal(env.mock.stats.submits, s0, 'nothing sent upstream');
  });

  test('real supplier list (6 ids): customers see only the 3 priced models; muse-video is an alias, magi-2/wan3-t hidden', async () => {
    for (const id of ['muse-video', 'magi-2', 'wan3-t']) env.mock.models.push({ id, min_duration: 1, max_duration: 10, resolutions: ['720p'] });
    try {
      await env.admin('POST', '/admin/catalog/refresh');
      const ids = (await env.call('GET', '/api/models')).body.data.map((m: any) => m.id).sort();
      assert.deepEqual(ids, ['tokenfree/muse-video-2.0', 'tokenfree/omni-1.2-flash', 'tokenfree/seedance-2.5']);
      const admin = (await env.admin('GET', '/admin/catalog')).body.models;
      const alias = admin.find((m: any) => m.id === 'tokenfree/muse-video');
      assert.equal(alias.hidden, true);
      assert.equal(alias.aliasOf, 'tokenfree/muse-video-2.0');
      assert.equal(alias.unavailableReason, 'alias');
      for (const id of ['tokenfree/magi-2', 'tokenfree/wan3-t']) {
        const m = admin.find((x: any) => x.id === id);
        assert.equal(m.hidden, true, `${id} hidden`);
        assert.equal(m.unavailableReason, 'hidden');
      }
      const s0 = env.mock.stats.submits;
      for (const model of ['muse-video', 'magi-2', 'wan3-t']) {
        const rej = await env.call('POST', '/api/generations', req({ model, duration: 4 }));
        assert.equal(rej.status, 409, model);
        assert.equal(rej.body.error.code, 'model_unavailable', model);
      }
      assert.equal(env.mock.stats.submits, s0, 'hidden/alias models never reach the supplier');
    } finally {
      env.mock.models.splice(3);
      await env.admin('POST', '/admin/catalog/refresh');
    }
  });

  test('hide a model by editing the pricing file: gone from the list, no new tasks, back when unhidden', async () => {
    const ok = await env.call('POST', '/api/generations', req({ prompt: 'running before hide [mock:slow]' }));
    assert.equal(ok.status, 202);

    pricing.edit((p) => { p.models['tokenfree/muse-video-2.0'].hidden = true; });
    const ids = (await env.call('GET', '/api/models')).body.data.map((m: any) => m.id);
    assert.ok(!ids.includes('tokenfree/muse-video-2.0'), 'hidden model not listed to customers');
    assert.ok(ids.includes('tokenfree/seedance-2.5'));
    const adminView = (await env.admin('GET', '/admin/catalog')).body;
    const hidden = adminView.models.find((m: any) => m.id === 'tokenfree/muse-video-2.0');
    assert.equal(hidden.hidden, true, 'operators still see it, marked hidden');

    const s0 = env.mock.stats.submits;
    const rej = await env.call('POST', '/api/generations', req());
    assert.equal(rej.status, 409);
    assert.equal(rej.body.error.code, 'model_unavailable');
    assert.equal(env.mock.stats.submits, s0, 'hidden model never reaches the supplier');

    // A task already running is not affected.
    const running = (await env.admin('GET', `/admin/generations/${ok.body.id}`)).body;
    assert.ok(['queued', 'running'].includes(running.status));

    pricing.edit((p) => { delete p.models['tokenfree/muse-video-2.0'].hidden; });
    const back = await env.call('POST', '/api/generations', req({ duration: 2 }));
    assert.equal(back.status, 202, JSON.stringify(back.body));
  });

  test('a broken pricing edit is ignored; the last good version stays in force', async () => {
    const before = (await env.call('GET', '/api/models')).body.data.length;
    const good = readFileSync(pricing.path, 'utf8');
    pricing.writeRaw('{ this is not json');
    const after = await env.call('GET', '/api/models');
    assert.equal(after.status, 200);
    assert.equal(after.body.data.length, before);
    assert.match((await env.admin('GET', '/admin/catalog')).body.pricing_file_error, /not reloaded/);
    pricing.writeRaw(good);
    assert.equal((await env.admin('GET', '/admin/catalog')).body.pricing_file_error, null);
  });
});

describe('failure billing, default rule (refund_all)', () => {
  let env: Env;
  before(async () => { env = await startEnv({ balanceUsd: 10 }); });
  after(async () => { await env.stop(); });

  test('supplier billed us for a failed task: customer still fully refunded, our cost recorded', async () => {
    const b0 = (await env.call('GET', '/api/account')).body.balance_quota;
    const created = await env.call('POST', '/api/generations', req({ prompt: 'x [mock:fail-charged]' }));
    const t = await env.waitFor(created.body.id, ['failed', 'succeeded', 'needs_review']);
    assert.equal(t.status, 'failed');
    assert.equal(t.charged_quota, 0);
    assert.equal(t.cost_usd, 0.12, 'purchase cost 4 s x $0.03 recorded as our loss');
    assert.deepEqual(ledgerShape(t), ['hold:250000:applied', 'capture:0:none', 'release:250000:applied']);
    assert.equal((await env.call('GET', '/api/account')).body.balance_quota, b0);
    assert.equal((await env.admin('GET', '/admin/reconcile')).body.ok, true);
  });
});

describe('failure billing, follow_upstream rule', () => {
  let env: Env;
  let pricing: ReturnType<typeof pricingCopy>;
  before(async () => {
    pricing = pricingCopy((p) => { p.suppliers.tokenfree = { failure_billing: 'follow_upstream', failure_charge_unreported: 'review' }; });
    env = await startEnv({ balanceUsd: 10, cfg: { pricing: loadPricing(pricing.path), pricingFile: pricing.path } });
  });
  after(async () => { await env.stop(); pricing.cleanup(); });
  const balance = async (): Promise<number> => (await env.call('GET', '/api/account')).body.balance_quota;

  test('supplier billed 4 s: customer pays 4 s at our price, the rest is refunded', async () => {
    const b0 = await balance();
    const created = await env.call('POST', '/api/generations', req({ prompt: 'x [mock:fail-charged]' }));
    const t = await env.waitFor(created.body.id, ['failed', 'succeeded', 'needs_review']);
    assert.equal(t.status, 'failed');
    assert.equal(t.error.code, 'generation_failed');
    assert.equal(t.billed_seconds, 4);
    assert.equal(t.charged_quota, 4 * MUSE_PRICE_Q);
    assert.equal(t.released_quota, 6 * MUSE_PRICE_Q);
    assert.equal(t.cost_usd, 0.12);
    assert.deepEqual(ledgerShape(t), ['hold:250000:applied', 'capture:100000:none', 'release:150000:applied']);
    assert.equal(await balance(), b0 - 4 * MUSE_PRICE_Q);
  });

  test('supplier billed nothing: full refund', async () => {
    const b0 = await balance();
    const created = await env.call('POST', '/api/generations', req({ prompt: 'x [mock:fail-free]' }));
    const t = await env.waitFor(created.body.id, ['failed', 'succeeded', 'needs_review']);
    assert.equal(t.status, 'failed');
    assert.equal(t.charged_quota, 0);
    assert.equal(t.cost_usd, 0);
    assert.deepEqual(ledgerShape(t), ['hold:250000:applied', 'release:250000:applied']);
    assert.equal(await balance(), b0);
  });

  test('supplier does not say: hold kept for an operator, who charges from the supplier bill', async () => {
    const b0 = await balance();
    const created = await env.call('POST', '/api/generations', req({ prompt: 'x [mock:fail]' }));
    const t = await env.waitFor(created.body.id, ['needs_review', 'failed', 'succeeded']);
    assert.equal(t.status, 'needs_review');
    assert.equal(t.review_reason, 'failure_charge_unreported');
    assert.equal(await balance(), b0 - 10 * MUSE_PRICE_Q, 'hold still held');

    const bad = await env.admin('POST', `/admin/generations/${t.id}/resolve`, { action: 'fail_and_charge' });
    assert.equal(bad.status, 400);
    const r = await env.admin('POST', `/admin/generations/${t.id}/resolve`, { action: 'fail_and_charge', supplier_charged_usd: 0.06, note: 'supplier bill shows $0.06' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const done = await env.waitFor(t.id, ['failed']);
    assert.equal(done.billed_seconds, 2, '$0.06 at $0.03/s = 2 s');
    assert.equal(done.charged_quota, 2 * MUSE_PRICE_Q);
    assert.equal(done.cost_usd, 0.06);
    assert.equal(await balance(), b0 - 2 * MUSE_PRICE_Q);
  });

  test('switching the rule back to refund_all in the file applies to the next failure', async () => {
    pricing.edit((p) => { p.suppliers.tokenfree = { failure_billing: 'refund_all' }; });
    const b0 = await balance();
    const created = await env.call('POST', '/api/generations', req({ prompt: 'x [mock:fail-charged]' }));
    const t = await env.waitFor(created.body.id, ['failed', 'succeeded', 'needs_review']);
    assert.equal(t.charged_quota, 0);
    assert.equal(await balance(), b0);
    const rec = (await env.admin('GET', '/admin/reconcile')).body;
    assert.equal(rec.ok, true, JSON.stringify(rec.problems));
  });

  test('invalid rule values are rejected when the file is loaded', () => {
    const bad = pricingCopy((p) => { p.suppliers.tokenfree = { failure_billing: 'refund_some' }; });
    try {
      assert.throws(() => loadPricing(bad.path), /failure_billing/);
    } finally { bad.cleanup(); }
  });
});
