// M0-C: Rainbow API v1 — customer sessions, catalog ranges/defaults, model_unavailable,
// asset relay (upload -> signed link -> supplier fetch -> delete), video hand-back
// and deletion, recovery listing, and the test spend cap. Simulated supplier only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { makePng } from '../scripts/png.ts';
import { ACCOUNT, startEnv, type Env } from './helpers.ts';

const PNG = makePng(64, 36, (x, y) => [x * 4, y * 7, 200]);
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

let n = 0;
const crid = (): string => `m0c-${Date.now()}-${n++}`;

async function http(env: Env, method: string, path: string, o: { token?: string; body?: unknown; raw?: Buffer; type?: string; account?: string } = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  else { headers.authorization = `Bearer ${env.cfg.serviceKey}`; headers['x-rainbow-account'] = o.account ?? ACCOUNT; }
  let body: BodyInit | undefined;
  if (o.raw) { body = new Uint8Array(o.raw); headers['content-type'] = o.type ?? 'application/octet-stream'; } else if (o.body !== undefined) { body = JSON.stringify(o.body); headers['content-type'] = 'application/json'; }
  const res = await fetch(env.app.url + path, { method, headers, body });
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, headers: res.headers, body: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

describe('M0-C Rainbow API v1 (simulated supplier)', () => {
  let env: Env;
  let token: string;
  before(async () => {
    env = await startEnv({ balanceUsd: 10 });
    token = (await env.admin('POST', `/admin/accounts/${ACCOUNT}/sessions`)).body.token;
  });
  after(async () => { await env.stop(); });

  test('customer session token: works, wrong token refused, logout revokes it', async () => {
    assert.match(token, /^rtv_/);
    const acct = await http(env, 'GET', '/api/account', { token });
    assert.equal(acct.status, 200);
    assert.equal(acct.body.account_id, ACCOUNT);
    assert.equal(typeof acct.body.balance.quota, 'number');
    assert.equal((await http(env, 'GET', '/api/account', { token: 'rtv_wrong' })).status, 401);
    const other = (await env.admin('POST', '/admin/accounts/7/sessions')).body.token;
    assert.equal((await http(env, 'DELETE', '/api/session', { token: other })).status, 204);
    const after = await http(env, 'GET', '/api/account', { token: other });
    assert.equal(after.status, 401);
    // Password login needs sub2api; the local test wallet says so clearly.
    const login = await fetch(`${env.app.url}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@example.com', password: 'b' }) });
    assert.equal(login.status, 501);
  });

  test('catalog gives ranges, lowest-first lists and ready defaults (5 s, lowest quality, lowest resolution); no internal cost', async () => {
    const r = await http(env, 'GET', '/api/models', { token });
    assert.equal(r.status, 200);
    const by = Object.fromEntries(r.body.data.map((m: any) => [m.id, m]));
    assert.deepEqual(Object.keys(by).sort(), ['tokenfree/muse-video-2.0', 'tokenfree/omni-1.2-flash', 'tokenfree/seedance-2.5']);
    const s = by['tokenfree/seedance-2.5'];
    assert.deepEqual(s.durations, { min: 4, max: 30 });
    assert.deepEqual(s.resolutions, ['480p', '720p']);
    assert.deepEqual(s.qualities, ['standard']);
    assert.deepEqual(s.defaults, { seconds: 5, resolution: '480p', quality: 'standard' });
    assert.equal(s.display_name, 'Seedance 2.5');
    assert.ok(s.inputs.includes('last_frame'));
    assert.deepEqual(by['tokenfree/muse-video-2.0'].defaults, { seconds: 5, resolution: '720p', quality: 'standard' });
    assert.ok(!by['tokenfree/muse-video-2.0'].inputs.includes('last_frame'));
    for (const m of r.body.data) {
      assert.equal(m.cost_usd_per_second, undefined);
      assert.equal(m.costUsdMicrosPerSecond, undefined);
      assert.equal(m.supplier, undefined, 'clients do not choose suppliers');
    }
  });

  test('left-out duration/resolution/quality take the catalog defaults; bad quality and unsupported inputs are refused before any money moves', async () => {
    const r = await http(env, 'POST', '/api/generations', { token, body: { client_request_id: crid(), model: 'tokenfree/seedance-2.5', prompt: 'defaults' } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.requested_seconds, 5);
    assert.equal(r.body.resolution, '480p');
    assert.equal(r.body.quality, 'standard');
    const done = await env.waitFor(r.body.id, ['succeeded']);
    assert.equal(done.charged_quota, Math.ceil(5 * 0.98 * 500_000));
    const s0 = env.mock.stats.submits;
    const q = await http(env, 'POST', '/api/generations', { token, body: { client_request_id: crid(), model: 'muse-video-2.0', prompt: 'x', quality: 'ultra' } });
    assert.equal(q.status, 400);
    assert.equal(q.body.error.code, 'invalid_parameters');
    const lf = await http(env, 'POST', '/api/generations', { token, body: { client_request_id: crid(), model: 'muse-video-2.0', prompt: 'x', last_frame: 'https://example.com/a.png' } });
    assert.equal(lf.status, 400);
    assert.match(lf.body.error.message, /last_frame/);
    assert.equal(env.mock.stats.submits, s0);
  });

  test('asset upload accepts real images only, within the size limit', async () => {
    const ok = await http(env, 'POST', '/api/assets', { token, raw: PNG, type: 'image/png' });
    assert.equal(ok.status, 201);
    assert.match(ok.body.id, /^asset_[a-f0-9]{32}$/);
    assert.equal(ok.body.sha256, sha(PNG));
    assert.equal(ok.body.used, false);
    const fake = await http(env, 'POST', '/api/assets', { token, raw: Buffer.from('not really a png'), type: 'image/png' });
    assert.equal(fake.status, 415);
    const txt = await http(env, 'POST', '/api/assets', { token, raw: Buffer.from('hello'), type: 'text/plain' });
    assert.equal(txt.status, 415);
    const big = await http(env, 'POST', '/api/assets', { token, raw: Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]), type: 'image/png' });
    assert.equal(big.status, 413);
    // Another customer cannot see or use it.
    const other = (await env.admin('POST', '/admin/accounts/99/sessions')).body.token;
    assert.equal((await http(env, 'GET', `/api/assets/${ok.body.id}`, { token: other })).status, 404);
    const use = await http(env, 'POST', '/api/generations', { token: other, body: { client_request_id: crid(), model: 'muse-video-2.0', prompt: 'x', input_reference: ok.body.id } });
    assert.equal(use.status, 400);
    assert.equal(use.body.error.code, 'asset_unavailable');
  });

  test('end to end: local image -> relay link -> supplier fetches the exact bytes -> video back -> asset and video deleted', async () => {
    const up = await http(env, 'POST', '/api/assets', { token, raw: PNG, type: 'image/png' });
    const assetId = up.body.id;
    const fetches0 = env.mock.stats.referenceFetches.length;
    const r = await http(env, 'POST', '/api/generations', { token, body: { client_request_id: crid(), model: 'seedance-2.5', prompt: 'a rainbow', reference_images: [assetId], input_reference: assetId } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.stage, 'queued');
    assert.equal(r.body.poll_after_ms, 5000);
    // The supplier fetched both references through the relay and got exactly our bytes.
    const got = env.mock.stats.referenceFetches.slice(fetches0);
    assert.equal(got.length, 2);
    for (const f of got) {
      assert.equal(f.status, 200);
      assert.equal(f.sha256, sha(PNG));
      assert.match(f.url, /\/r\/asset_[a-f0-9]{32}\/\d+\/[A-Za-z0-9_-]{43}\.png$/);
      assert.ok(!f.url.includes(env.cfg.serviceKey) && !f.url.includes(token), 'no credentials in the link');
    }
    const link = got[0].url;

    // While running, the client sees it in the "active" list (for restore after restart).
    const active = await http(env, 'GET', '/api/generations?active=true', { token });
    assert.ok(active.body.data.some((g: any) => g.id === r.body.id));

    const done = await env.waitFor(r.body.id, ['succeeded']);
    assert.equal(done.stage, 'succeeded');
    assert.equal(done.progress, 100);
    assert.equal(done.content.url, `/api/generations/${r.body.id}/content`);
    // Asset deleted once the generation ended; its link stops working.
    const deadline = Date.now() + 3000;
    let a: any;
    while (Date.now() < deadline) {
      a = (await http(env, 'GET', `/api/assets/${assetId}`, { token })).body;
      if (a.deleted) break;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.equal(a.deleted, true, 'asset deleted after the generation finished');
    assert.equal((await fetch(link)).status, 404, 'deleted -> 404');
    const adminTask = (await env.admin('GET', `/admin/generations/${r.body.id}`)).body;
    assert.equal(adminTask.assets[0].fetch_count >= 1, true);
    assert.equal(adminTask.assets[0].delete_reason, 'generation finished');

    // Video hand-back: download, check sha256, then tell the server it was saved.
    const video = await http(env, 'GET', done.content.url, { token });
    assert.equal(video.status, 200);
    assert.equal(sha(video.body), done.content.sha256);
    assert.equal(video.headers.get('x-content-sha256'), done.content.sha256);
    const path = (await env.app.store.getTask(r.body.id))!.video_path!;
    assert.ok(existsSync(path));
    const del = await http(env, 'DELETE', done.content.url, { token });
    assert.equal(del.status, 200);
    assert.equal(del.body.content, null);
    assert.ok(del.body.content_deleted_at);
    assert.ok(!existsSync(path), 'server copy removed');
    assert.equal((await http(env, 'GET', done.content.url, { token })).status, 410);
    const active2 = await http(env, 'GET', '/api/generations?active=true', { token });
    assert.ok(!active2.body.data.some((g: any) => g.id === r.body.id), 'saved generation no longer needs restoring');
    // Find by client_request_id (submit timed out on the client side -> ask, do not resend).
    const byCrid = await http(env, 'GET', `/api/generations?client_request_id=${r.body.client_request_id}`, { token });
    assert.equal(byCrid.body.data.length, 1);
    assert.equal(byCrid.body.data[0].id, r.body.id);
  });

  test('relay links: tampered, expired and unknown links are refused', async () => {
    const up = await http(env, 'POST', '/api/assets', { token, raw: PNG, type: 'image/png' });
    const row = env.app.store.getAsset(up.body.id)!;
    const good = env.app.assets.signedUrl(row).url;
    assert.equal((await fetch(good)).status, 200);
    assert.equal((await fetch(good, { method: 'HEAD' })).status, 200);
    const tampered = good.replace(/\/([A-Za-z0-9_-])([A-Za-z0-9_-]{42})\.png$/, (_m, c, rest) => `/${c === 'A' ? 'B' : 'A'}${rest}.png`);
    assert.equal((await fetch(tampered)).status, 403);
    const expired = env.app.assets.signedUrl(row, -60_000).url;
    assert.equal((await fetch(expired)).status, 403, 'expired -> 403');
    const deniedBody = await (await fetch(tampered)).text();
    assert.equal(deniedBody, 'Forbidden', 'no error details');
    assert.equal((await fetch(`${env.app.assets.baseUrl}/api/models`)).status, 404, 'the relay serves nothing else');
    assert.equal((await fetch(`${env.app.assets.baseUrl}/admin/reconcile`)).status, 404);
    // Client may delete an unused upload itself.
    const d = await http(env, 'DELETE', `/api/assets/${up.body.id}`, { token });
    assert.equal(d.body.deleted, true);
    assert.equal((await fetch(good)).status, 404);
    // Relay log: every request with its result, never the signature.
    const log = (await env.admin('GET', '/admin/assets')).body.relay.recent_requests as string[];
    assert.ok(log.some((l) => l.includes(` 200 ${up.body.id} served`)));
    assert.ok(log.some((l) => l.includes(` 403 ${up.body.id} bad signature`)));
    assert.ok(!log.some((l) => l.includes(good.split('/').pop()!.split('.')[0])), 'signature not logged');
  });

  test('hidden model: not listed, submit refused with model_unavailable (409), nothing held or sent', async () => {
    const s0 = env.mock.stats.submits;
    const b0 = (await http(env, 'GET', '/api/account', { token })).body.balance.quota;
    for (const model of ['tokenfree/magi-2', 'magi-2', 'muse-video', 'nope']) {
      const r = await http(env, 'POST', '/api/generations', { token, body: { client_request_id: crid(), model, prompt: 'x' } });
      assert.equal(r.status, 409, model);
      assert.equal(r.body.error.code, 'model_unavailable');
    }
    assert.equal(env.mock.stats.submits, s0);
    assert.equal((await http(env, 'GET', '/api/account', { token })).body.balance.quota, b0);
  });
});

describe('M0-C supplier behaviour seen in the real run', () => {
  test('supplier accepts first and rejects at status time (HTTP 400 on GET): task fails once, customer refunded, polling stops', async () => {
    const env = await startEnv({ balanceUsd: 10 });
    try {
      const b0 = (await env.call('GET', '/api/account')).body.balance_quota;
      const r = await env.call('POST', '/api/generations', { client_request_id: crid(), model: 'muse-video-2.0', prompt: 'late validation [mock:poll-400]', duration: 5, resolution: '720p' });
      assert.equal(r.status, 202);
      const t = await env.waitFor(r.body.id, ['failed', 'needs_review']);
      assert.equal(t.status, 'failed');
      assert.equal(t.error.message, 'prompt is required');
      assert.equal(t.charged_quota, 0);
      assert.equal((await env.call('GET', '/api/account')).body.balance_quota, b0, 'refunded in full');
      const polls = env.mock.stats.polls;
      await new Promise((res) => setTimeout(res, 300));
      assert.equal(env.mock.stats.polls, polls, 'no more polling after the final answer');
      assert.ok(t.events.some((e: any) => e.kind === 'upstream_failed' && e.detail.upstream?.task_id), 'supplier answer kept for billing checks');
    } finally { await env.stop(); }
  });
});

describe('M0-C safety limits', () => {
  test('spend cap: a generation that would push purchase cost over the cap is refused before any hold or upstream call', async () => {
    // muse-video-2.0 costs us $0.03/s: 5 s = $0.15. Cap $0.40 -> two fit ($0.30), the third ($0.45) does not.
    const env = await startEnv({ balanceUsd: 10, cfg: { spendCapUsd: 0.4 } });
    try {
      const body = () => ({ client_request_id: crid(), model: 'muse-video-2.0', prompt: 'cap', duration: 5, resolution: '720p' });
      assert.equal((await env.call('POST', '/api/generations', body())).status, 202);
      assert.equal((await env.call('POST', '/api/generations', body())).status, 202);
      const s0 = env.mock.stats.submits;
      const b0 = (await env.call('GET', '/api/account')).body.balance_quota;
      const third = await env.call('POST', '/api/generations', body());
      assert.equal(third.status, 503);
      assert.equal(third.body.error.code, 'spend_cap_reached');
      assert.equal(env.mock.stats.submits, s0);
      assert.equal((await env.call('GET', '/api/account')).body.balance_quota, b0);
      const spend = (await env.admin('GET', '/admin/spend')).body;
      assert.equal(spend.cap_usd, 0.4);
      assert.ok(Math.abs(spend.committed_usd - 0.3) < 1e-9, JSON.stringify(spend));
    } finally { await env.stop(); }
  });

  test('no public link host: uploads still work, but a generation using one is refused (503) before any money moves', async () => {
    const env = await startEnv({ balanceUsd: 10, cfg: { relay: { port: 0, host: '127.0.0.1', allowHttp: false, secret: 's', urlTtlMs: 60_000, maxAssetBytes: 1024 * 1024, unusedTtlMs: 60_000 } } });
    try {
      const token = (await env.admin('POST', `/admin/accounts/${ACCOUNT}/sessions`)).body.token;
      const up = await http(env, 'POST', '/api/assets', { token, raw: PNG, type: 'image/png' });
      assert.equal(up.status, 201);
      const s0 = env.mock.stats.submits;
      const r = await http(env, 'POST', '/api/generations', { token, body: { client_request_id: crid(), model: 'muse-video-2.0', prompt: 'x', input_reference: up.body.id } });
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, 'asset_relay_unavailable');
      assert.equal(env.mock.stats.submits, s0);
      assert.equal((await env.admin('GET', '/admin/generations')).body.data.length, 0, 'no task row, no hold');
    } finally { await env.stop(); }
  });

  test('housekeeping: never-used uploads expire; videos the client never collected are deleted after retention', async () => {
    const env = await startEnv({ balanceUsd: 10, cfg: { videoRetentionMs: 300, relay: { port: 0, host: '127.0.0.1', allowHttp: true, secret: 's', urlTtlMs: 60_000, maxAssetBytes: 1024 * 1024, unusedTtlMs: 200 } } });
    try {
      const token = (await env.admin('POST', `/admin/accounts/${ACCOUNT}/sessions`)).body.token;
      const up = await http(env, 'POST', '/api/assets', { token, raw: PNG, type: 'image/png' });
      const g = await env.call('POST', '/api/generations', { client_request_id: crid(), model: 'muse-video-2.0', prompt: 'keep', duration: 5, resolution: '720p' });
      await env.waitFor(g.body.id, ['succeeded']);
      const end = Date.now() + 4000;
      let asset: any; let task: any;
      while (Date.now() < end) {
        asset = (await http(env, 'GET', `/api/assets/${up.body.id}`, { token })).body;
        task = (await env.call('GET', `/api/generations/${g.body.id}`)).body;
        if (asset.deleted && task.content_deleted_at) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(asset.deleted, true, 'unused upload expired');
      assert.ok(task.content_deleted_at, 'uncollected video deleted after retention');
      assert.equal(task.content, null);
    } finally { await env.stop(); }
  });
});

describe('S3-compatible object storage (for launch)', () => {
  test('AWS Signature V4 matches the published AWS examples', async () => {
    const { sigV4 } = await import('../src/storage.ts');
    const creds = { region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', now: new Date('2013-05-24T00:00:00Z') };
    // Presigned URL example (S3 docs, "Authenticating Requests: Using Query Parameters").
    const pre = sigV4({ ...creds, method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', query: {}, headers: {}, payloadHash: 'UNSIGNED-PAYLOAD', presignExpiresSec: 86400 });
    assert.equal(pre.signature, 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
    // Header-signed GET example ("Authenticating Requests: Using the Authorization Header", GET Object).
    const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const hdr = sigV4({ ...creds, method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', query: {}, headers: { range: 'bytes=0-9', 'x-amz-content-sha256': empty }, payloadHash: empty });
    assert.equal(hdr.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  });

  test('presigned links: path-style and virtual-host style, expiry capped at 7 days', async () => {
    const { S3BlobStore } = await import('../src/storage.ts');
    const base = { region: 'auto', bucket: 'rtv-relay', accessKeyId: 'AK', secretAccessKey: 'SK', prefix: 'relay/' };
    const r2 = new S3BlobStore({ ...base, endpoint: 'https://acc.r2.cloudflarestorage.com', pathStyle: true }).signedGetUrl('asset_x.png', 3600_000);
    assert.match(r2.url, /^https:\/\/acc\.r2\.cloudflarestorage\.com\/rtv-relay\/relay\/asset_x\.png\?X-Amz-Algorithm=AWS4-HMAC-SHA256&/);
    assert.match(r2.url, /X-Amz-Expires=3600&/);
    const oss = new S3BlobStore({ ...base, endpoint: 'https://oss-cn-hangzhou.aliyuncs.com', pathStyle: false }).signedGetUrl('asset_x.png', 30 * 24 * 3600_000);
    assert.match(oss.url, /^https:\/\/rtv-relay\.oss-cn-hangzhou\.aliyuncs\.com\/relay\/asset_x\.png\?/);
    assert.match(oss.url, /X-Amz-Expires=604800&/);
    assert.throws(() => new S3BlobStore({ ...base, endpoint: 'http://insecure', pathStyle: true }));
  });
});
