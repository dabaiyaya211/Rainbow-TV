import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Hono } from 'hono';
import lockfile from 'proper-lockfile';
import { atomicWrite, permissionNotes, withConfigLock } from '../../server/agent-models/engine/io.ts';
import { Transaction } from '../../server/agent-models/engine/transaction.ts';
import { createLink } from '../../server/agent-models/link.ts';
import { createAgentService } from '../../server/agent-models/service.ts';
import { agentRoutes } from '../../server/agent-models/routes.ts';
import type { AgentAdapter } from '../../server/agent-models/types.ts';

async function fixture(t: TestContext) {
  const previous = process.env.OPENTV_AGENT_MODELS;
  process.env.OPENTV_AGENT_MODELS = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.OPENTV_AGENT_MODELS;
    else process.env.OPENTV_AGENT_MODELS = previous;
  });
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-switch-'));
  const file = path.join(home, 'settings.json');
  const old = randomUUID();
  const runtimeKey: string = randomUUID();
  await writeFile(file, JSON.stringify({ key: old, model: 'original' }));
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    if (req.url !== '/v1/models' || req.headers.authorization !== 'Bearer ' + runtimeKey) {
      res.writeHead(403).end();
      return;
    }
    res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const profile = { runtimeKey, linkBaseUrl: 'http://127.0.0.1:' + address.port };
  const link = createLink(async () => profile);
  const fake: AgentAdapter = {
    id: 'codex', displayName: 'Test', restartHint: 'Restart',
    async detect() { return { installed: true, configFiles: [file], notes: [] }; },
    async planEnable(_, target) {
      return [{ file, format: 'json', private: true, edits: [
        { path: ['key'], value: target.apiKey, secret: true },
        { path: ['model'], value: target.model },
      ] }];
    },
    async verify(ctx, target) {
      const current = JSON.parse((await ctx.readText(file))!);
      return { ok: current.key === target.apiKey && current.model === target.model, problems: [] };
    },
  };
  let time = 0;
  const service = createAgentService({ home, adapters: [fake], link, now: () => time });
  const app = new Hono().route('/api/agent-models', agentRoutes(service));
  const origin = 'http://127.0.0.1:41730';
  const request = (route: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(origin + '/api/agent-models/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { origin, 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  function redacted(data: unknown) {
    const text = JSON.stringify(data);
    assert.ok(!text.includes(old) && !text.includes(runtimeKey));
  }
  return { fake, service, link, request, file, profile, old, redacted, home, calls: () => calls, expire: () => time += 121_000 };
}

const selection = { agent: 'codex', model: 'gpt-5.4' };

test('model routes ignore extra fields and return stable errors without coercing input', async t => {
  const { request } = await fixture(t);
  for (const [route, body] of [
    ['preview', { ...selection, model: 123 }],
    ['enable', selection],
    ['restore', { agent: 'unknown' }],
  ] as const) {
    const response = await request(route, body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { code: 'invalid_request', message: 'Invalid request.' } });
  }
  const preview = await request('preview', { ...selection, extra: true });
  assert.equal(preview.status, 200);
  assert.ok((await preview.json()).previewId);
});

test('default-off routes reject new changes but allow restoring a switch from an earlier run', async t => {
  const { fake, home, service, file, link } = await fixture(t);
  const original = await readFile(file, 'utf8');
  const preview = await service.preview('codex', selection.model);
  await service.enable('codex', selection.model, preview.previewId);
  const switched = await readFile(file, 'utf8');
  assert.ok(switched !== original);

  delete process.env.OPENTV_AGENT_MODELS;
  const app = agentRoutes(createAgentService({ home, adapters: [fake], link }));
  const origin = 'http://127.0.0.1:41730';
  const post = (route: string, body: object) => app.request(origin + route, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const status = await (await app.request(origin + '/status')).json();
  assert.equal(status.enabled, false);
  assert.equal(status.agents[0].state, 'switched');
  for (const route of ['/preview', '/enable']) {
    const response = await post(route, { ...selection, previewId: preview.previewId });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, 'disabled');
  }
  assert.ok(await readFile(file, 'utf8') === switched);
  const restored = await (await post('/restore', { agent: 'codex' })).json();
  assert.deepEqual(restored.conflicts, []);
  assert.equal(restored.agents[0].state, 'original');
  assert.ok(await readFile(file, 'utf8') === original);
});

test('HTTP status, cached Link models, redacted preview, enable, drift and partial restore', async t => {
  const { file, request, home, calls, redacted, old } = await fixture(t);
  const status = await (await request('status')).json();
  assert.ok(status.signedIn && status.keyReady);
  assert.equal(status.agents[0].state, 'original');
  const models = await (await request('models?agent=codex')).json();
  assert.equal(models.models[0].recommended, true);
  const preview = await (await request('preview', selection)).json();
  redacted(preview);
  assert.equal(preview.files[0].changes[0].after, '••••••');
  const body = { ...selection, previewId: preview.previewId };
  assert.equal((await (await request('enable', body)).json()).state, 'switched');
  assert.equal(calls(), 1);
  redacted(await readFile(path.join(home, '.rainbowtv', 'agent-models', 'state.json'), 'utf8'));
  assert.equal((await (await request('enable', body)).json()).error.code, 'preview_expired');
  const edited = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...edited, model: 'manual', extra: 42 }));
  assert.equal((await (await request('status')).json()).agents[0].state, 'drifted');
  const result = await (await request('restore', { agent: 'all' })).json();
  redacted(result);
  assert.deepEqual(result.conflicts.map((c: { field: string }) => c.field), ['model']);
  const restored = JSON.parse(await readFile(file, 'utf8'));
  assert.ok(restored.key === old);
  assert.equal(restored.model, 'manual');
  assert.equal(restored.extra, 42);
});

test('preview expires and changes to managed fields or account invalidate enable', async t => {
  const { service, file, expire, profile } = await fixture(t);
  const preview = () => service.preview('codex', selection.model);
  const enable = (id: string) => service.enable('codex', selection.model, id);
  const first = await preview();
  expire();
  await assert.rejects(enable(first.previewId), { code: 'preview_expired' });
  const next = await preview();
  await writeFile(file, '{}');
  await assert.rejects(enable(next.previewId), { code: 'conflict' });
  assert.equal(await readFile(file, 'utf8'), '{}');
  const last = await preview();
  profile.runtimeKey = '';
  await assert.rejects(enable(last.previewId), { code: 'key_missing' });
  await assert.rejects(createLink(async () => null).load('codex'), { code: 'not_signed_in' });
});

test('local routes reject cross-origin hosts, browser metadata, missing origin and bad requests', async t => {
  const { request, calls } = await fixture(t);
  for (const headers of [
    { origin: 'http://127.0.0.1:41731' }, { origin: 'null' }, { origin: '' },
    { host: 'external.invalid' }, { 'sec-fetch-site': 'cross-site' }, { 'content-type': 'text/plain' },
  ] as Record<string, string>[]) {
    const response = await request('preview', selection, headers);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'forbidden');
  }
  assert.equal((await request('models?agent=invalid')).status, 400);
  assert.equal((await request('restore', { agent: '../x' })).status, 400);
  assert.equal(calls(), 0);
});

test('active Vela profile uses linkUrl and never falls back to the control key', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-vela-'));
  const previous = process.env.AMR_HOME;
  process.env.AMR_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.AMR_HOME;
    else process.env.AMR_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const linkUrl = 'http://127.0.0.1:1';
  const prod = { controlKey: randomUUID(), linkBaseUrl: '  ', linkUrl: ' ' + linkUrl + ' ' };
  const file = path.join(home, 'config.json');
  await writeFile(file, JSON.stringify({ profiles: { prod } }));
  const link = createLink();
  await assert.rejects(link.load('claude'), { code: 'key_missing' });
  const runtimeKey = randomUUID();
  await writeFile(file, JSON.stringify({ profiles: { prod: { ...prod, runtimeKey } } }));
  const profile = await link.profile();
  assert.equal(profile?.linkBaseUrl, linkUrl);
  assert.ok(profile?.runtimeKey === runtimeKey);
});

test('invalid and unknown state versions return useful status and reject writes without replacement', async t => {
  const { request, home } = await fixture(t);
  const tx = new Transaction(home);
  await request('status');
  await writeFile(tx.state, JSON.stringify({ agents: {} }));
  const legacy = await tx.readState();
  assert.equal(legacy.version, 1);
  assert.deepEqual(legacy.agents, {});
  const badVersions = [null, 0, 2, '1'].map(version => JSON.stringify({ version, agents: {} }));
  for (const invalid of ['{', ...badVersions, '{"agents":{"unknown":{}}}', '{"agents":{},"extra":true}',
    '{"version":1,"agents":{},"pending":[{}]}', '{"version":1,"agents":{"codex":{"model":"test","files":[{}]}}}']) {
    await writeFile(tx.state, invalid);
    const response = await request('status');
    assert.equal(response.status, 200);
    const [agent] = (await response.json()).agents;
    assert.equal(agent.state, 'drifted');
    assert.match(agent.notes.join(' '), /damaged|unsupported version/);
    const result = await (await request('preview', selection)).json();
    assert.equal(result.error.code, 'invalid_state');
    assert.equal(await readFile(tx.state, 'utf8'), invalid);
  }
});

test('one malformed agent does not prevent restoring a valid peer or erase the malformed record', async t => {
  const { service, home, file } = await fixture(t);
  const tx = new Transaction(home);
  const original = await readFile(file, 'utf8');
  const preview = await service.preview('codex', selection.model);
  await service.enable('codex', selection.model, preview.previewId);
  const state = JSON.parse(await readFile(tx.state, 'utf8'));
  assert.equal(state.version, 1);
  state.agents.hermes = { files: 'damaged' };
  await writeFile(tx.state, JSON.stringify(state));
  assert.equal((await service.status()).agents[0].state, 'switched');
  assert.deepEqual((await service.restore('codex')).conflicts, []);
  assert.ok(await readFile(file, 'utf8') === original);
  assert.deepEqual(JSON.parse(await readFile(tx.state, 'utf8')).agents, { hermes: state.agents.hermes });
});

for (const installed of [true, false]) {
  const unavailable = installed ? 'unsupported' : 'not-installed';
  test(`saved changes remain restorable when detection becomes ${unavailable}`, async t => {
    const { fake, service, home, file } = await fixture(t);
    const original = await readFile(file, 'utf8');
    const preview = await service.preview('codex', selection.model);
    await service.enable('codex', selection.model, preview.previewId);
    const locks: boolean[] = [];
    fake.detect = async () => {
      locks.push(await lockfile.check(new Transaction(home).dir));
      return { installed, configFiles: [], notes: ['note'], unsupportedReason: installed ? 'policy' : undefined };
    };
    const [status] = (await service.status()).agents;
    assert.deepEqual(locks, [false]);
    assert.equal(status.installed, installed);
    assert.equal(status.state, 'switched');
    assert.equal(status.model, undefined);
    assert.ok(status.notes.includes('note'));
    if (installed) assert.ok(status.notes.includes('policy'));
    await assert.rejects(service.preview('codex', selection.model), { code: 'unsupported' });
    const switched = await readFile(file, 'utf8');
    await writeFile(file, JSON.stringify({ ...JSON.parse(switched), model: 'manual' }));
    assert.equal((await service.status()).agents[0].state, 'drifted');
    await writeFile(file, switched);
    const result = await service.restore(installed ? 'codex' : 'all');
    assert.deepEqual(result.conflicts, []);
    assert.equal(result.agents[0].state, unavailable);
    assert.ok(await readFile(file, 'utf8') === original);
  });
}

test('BOM is invisible to adapter verification and preserved in the config', async t => {
  const { service, file } = await fixture(t);
  await writeFile(file, '\uFEFF' + await readFile(file, 'utf8'));
  const preview = await service.preview('codex', selection.model);
  assert.equal((await service.enable('codex', selection.model, preview.previewId)).state, 'switched');
  assert.ok((await readFile(file, 'utf8')).startsWith('\uFEFF'));
});

test('symlink configurations return an actionable unsupported response', { skip: process.platform === 'win32' }, async t => {
  const { request, file } = await fixture(t);
  await rm(file);
  await symlink(file + '.elsewhere', file);
  const response = await request('preview', selection);
  assert.equal(response.status, 400);
  const { error } = await response.json();
  assert.equal(error.code, 'unsupported');
  assert.match(error.message, /symbolic links/i);
});

test('legacy state supports status and private restore, upgrading only on save', async t => {
  const { service, home, file } = await fixture(t);
  const tx = new Transaction(home);
  const original = await readFile(file, 'utf8');
  const preview = await service.preview('codex', selection.model);
  await service.enable('codex', selection.model, preview.previewId);
  const { agents } = JSON.parse(await readFile(tx.state, 'utf8'));
  const saved = agents.codex.files[0];
  delete saved.private;
  for (const field of saved.fields) delete field.writtenValue;
  const legacy = JSON.stringify({ agents });
  await writeFile(tx.state, legacy);
  assert.equal((await service.status()).agents[0].state, 'switched');
  assert.equal((await tx.readState()).agents.codex!.files[0].private, true);
  assert.ok(await readFile(tx.state, 'utf8') === legacy);
  assert.deepEqual((await service.restore('codex')).conflicts, []);
  assert.ok(await readFile(file, 'utf8') === original);
  assert.deepEqual(JSON.parse(await readFile(tx.state, 'utf8')), { version: 1, agents: {} });
});

test('a failed Windows ACL update surfaces in preview warnings and status notes', async t => {
  const { service, home } = await fixture(t);
  assert.deepEqual(permissionNotes(home), []);
  await withConfigLock(home, () => atomicWrite(path.join(home, 'private.json'), '{}', undefined, true,
    async () => { throw new Error('ACL unavailable'); }));
  const warnings = permissionNotes(home);
  assert.match(warnings.join(' '), /Windows/);
  assert.deepEqual((await service.preview('codex', selection.model)).warnings, warnings);
  assert.deepEqual((await service.status()).agents[0].notes, warnings);
});
