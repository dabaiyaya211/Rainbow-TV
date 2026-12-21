// M10 (RAI-30): the customer's own Jimeng account through the official `dreamina` tool.
// Everything here talks to a test stand-in (tests/fixtures/fake-dreamina.mjs). No real account,
// no network, no Jimeng points. The stand-in only exists in tests and is never shipped.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer as createStudio } from './fixtures/server.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { startFakeRainbow } from './fixtures/rainbow-backend.ts';
import { clearOpenDesignCaches } from '../server/providers/opendesign.ts';
import {
  buildGenerationArgs, cancelJimengLogin, classifyDreaminaText, dreaminaEnv, extractLoginUrl, forgetJimengStatus,
  generateJimengImage, generateJimengVideo, getJimengLoginProgress, getJimengStatus, listJimengModels,
  logoutJimeng, parseCredits, resolveDreamina, startJimengLogin,
} from '../server/providers/jimeng-cli.ts';
import { JIMENG_ERROR_MESSAGES_ZH, JimengError, spendSourceNotice } from '../shared/jimeng.ts';
import type { CanvasNode } from '../shared/types.ts';

const FAKE = path.resolve('tests/fixtures/fake-dreamina.mjs');
// The stand-in is started through a POSIX shell wrapper; Windows runs are covered by the manual QA script.
const skip = process.platform === 'win32';

async function fakeTool(t: TestContext, scenario: Record<string, unknown> = { loggedIn: true }) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'jimeng-test-'));
  const dir = path.join(home, 'fake-state');
  await mkdir(dir, { recursive: true });
  // The "dreamina" the app finds is a one-line wrapper that runs the test stand-in on this scenario folder.
  const bin = path.join(home, 'dreamina');
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "--state=${dir}" "$@"\n`);
  await chmod(bin, 0o755);
  const write = (patch: Record<string, unknown>) => writeFile(path.join(dir, 'scenario.json'), JSON.stringify(patch));
  await write(scenario);
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, PATH: path.dirname(process.execPath), DREAMINA_BIN: bin,
    // A secret that must never reach the official tool.
    RAINBOW_ACCOUNT_TOKEN: 'synthetic-rainbow-token-DO-NOT-LEAK',
  };
  forgetJimengStatus();
  t.after(() => { forgetJimengStatus(); return cancelJimengLogin(); });
  const log = path.join(dir, 'calls.log');
  const calls = async () => (existsSync(log) ? (await readFile(log, 'utf8')) : '')
    .split('\n').filter(Boolean).map(l => JSON.parse(l) as string[]);
  return { home, dir, env, write, calls };
}

test('status: no tool on this computer is reported as not installed, with the install page', { skip }, async t => {
  const { env } = await fakeTool(t);
  const status = await getJimengStatus({ ...env, DREAMINA_BIN: '/nonexistent/dreamina', PATH: '' });
  assert.equal(status.state, 'not_installed');
  assert.match(status.installUrl, /^https:\/\/jimeng\.jianying\.com\//);
  assert.equal(await resolveDreamina({ PATH: '', HOME: '/nonexistent' }), undefined);
});

test('status: installed but signed out, then signed in with version and points', { skip }, async t => {
  const { env, write } = await fakeTool(t, { loggedIn: false });
  const out = await getJimengStatus(env);
  assert.equal(out.state, 'logged_out');
  assert.equal(out.version, 'dreamina 0.0.0-fake');
  assert.equal(out.credits, undefined);
  await write({ loggedIn: true, credit: 321 });
  const inn = await getJimengStatus(env);
  assert.equal(inn.state, 'logged_in');
  assert.equal(inn.credits, 321);
});

test('status: points that cannot be read do not hide the login; a broken tool is an error, not a crash', { skip }, async t => {
  const { env, write } = await fakeTool(t, { loggedIn: true, creditText: 'ok' });
  const inn = await getJimengStatus(env);
  assert.equal(inn.state, 'logged_in');
  assert.equal(inn.credits, undefined);
  await write({ loggedIn: true, broken: true });
  const broken = await getJimengStatus(env);
  assert.equal(broken.state, 'error');
  assert.equal(broken.error, 'tool_error');
  assert.ok(!JSON.stringify(broken).includes('secret'));
});

test('parsing: points from JSON or plain text, known failures to Chinese hints, login page only on official hosts', { skip }, () => {
  assert.equal(parseCredits('{"data":{"total_credit":1280}}'), 1280);
  assert.equal(parseCredits('积分余额: 42'), 42);
  assert.equal(parseCredits('nothing here'), undefined);
  assert.equal(classifyDreaminaText('Error: AigcComplianceConfirmationRequired'), 'compliance_required');
  assert.equal(classifyDreaminaText('insufficient credit'), 'insufficient_credit');
  assert.equal(classifyDreaminaText('积分不足'), 'insufficient_credit');
  assert.equal(classifyDreaminaText('not vip error'), 'vip_required');
  assert.equal(classifyDreaminaText('not logged in'), 'not_logged_in');
  assert.equal(classifyDreaminaText('dial tcp: ECONNREFUSED'), 'network');
  assert.equal(classifyDreaminaText('something odd'), 'tool_error');
  assert.equal(extractLoginUrl('open https://jimeng.jianying.com/dreamina/cli/login?code=1.'), 'https://jimeng.jianying.com/dreamina/cli/login?code=1');
  assert.equal(extractLoginUrl('open https://evil.example/jianying.com'), undefined);
  assert.equal(extractLoginUrl('open http://jimeng.jianying.com/x'), undefined);
  for (const message of Object.values(JIMENG_ERROR_MESSAGES_ZH)) assert.match(message, /[一-鿿]/);
  assert.match(spendSourceNotice('jimeng'), /不扣 Rainbow 额度/);
  assert.match(spendSourceNotice('rainbow'), /Rainbow 额度/);
});

test('the official tool gets a small environment: no Rainbow token, no model keys', { skip }, () => {
  const out = dreaminaEnv({
    PATH: '/bin', HOME: '/h', RAINBOW_ACCOUNT_TOKEN: 'x', OPENAI_API_KEY: 'y', DREAMINA_REGION: 'cn', DREAMINA_BIN: '/b',
  });
  assert.deepEqual(Object.keys(out).sort(), ['DREAMINA_REGION', 'HOME', 'PATH']);
});

test('login: the official sign-in is started, shows its page, and ends signed in', { skip }, async t => {
  const { env, write } = await fakeTool(t, { loggedIn: false, loginOutcome: 'success' });
  const started = await startJimengLogin(env);
  assert.equal(started.phase, 'waiting');
  for (let i = 0; i < 100 && getJimengLoginProgress().phase === 'waiting'; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(getJimengLoginProgress().phase, 'success');
  assert.equal((await getJimengStatus(env)).state, 'logged_in');
  await write({ loggedIn: true });
});

test('login: cancelled, failed and not-installed are told apart; cancel stops a waiting sign-in', { skip }, async t => {
  const { env, write } = await fakeTool(t, { loggedIn: false, loginOutcome: 'cancel' });
  await startJimengLogin(env);
  for (let i = 0; i < 100 && getJimengLoginProgress().phase === 'waiting'; i++) await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(getJimengLoginProgress(), { phase: 'failed', error: 'login_cancelled' });

  await write({ loggedIn: false, loginOutcome: 'hang' });
  await startJimengLogin(env);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(getJimengLoginProgress().phase, 'waiting');
  assert.match(getJimengLoginProgress().verificationUrl ?? '', /^https:\/\/jimeng\.jianying\.com\//);
  const stopped = await cancelJimengLogin();
  assert.deepEqual(stopped, { phase: 'failed', error: 'login_cancelled' });

  const missing = await startJimengLogin({ ...env, DREAMINA_BIN: '/nonexistent/dreamina', PATH: '' });
  assert.deepEqual(missing, { phase: 'failed', error: 'not_installed' });
});

test('logout: clears the sign-in and the status says signed out', { skip }, async t => {
  const { env } = await fakeTool(t, { loggedIn: true });
  assert.equal((await getJimengStatus(env)).state, 'logged_in');
  assert.deepEqual(await logoutJimeng(env), { ok: true });
  assert.equal((await getJimengStatus(env)).state, 'logged_out');
});

test('generation: one image is submitted once, polled with the same task, and returned', { skip }, async t => {
  const { env, calls } = await fakeTool(t, { loggedIn: true, pollsBeforeDone: 2 });
  const steps: string[] = [];
  const res = await generateJimengImage({
    env, model: 'jimeng/4.0', prompt: '--looks-like-a-flag 一只猫', aspectRatio: '16:9', resolution: '2K', pollMs: 10,
    onProgress: s => { steps.push(s); },
  });
  assert.equal(res.outputs.length, 1);
  assert.equal(res.outputs[0].mimeType, 'image/png');
  assert.equal(res.predictionId, 'fake-submit-1');
  const log = await calls();
  const submits = log.filter(c => c[0] === 'text2image');
  assert.equal(submits.length, 1, 'never submitted twice');
  assert.deepEqual(submits[0].slice(1), ['--prompt=--looks-like-a-flag 一只猫', '--ratio=16:9', '--model_version=4.0', '--resolution_type=2k']);
  assert.equal(log.filter(c => c[0] === 'query_result').length, 3);
  assert.ok(steps.includes('submitting') && steps.includes('waiting'));
});

test('generation: a video from first and last frame; unsupported inputs are refused before the tool runs', { skip }, async t => {
  const { env, write, calls } = await fakeTool(t, { loggedIn: true, video: true, pollsBeforeDone: 0 });
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const res = await generateJimengVideo({ env, model: 'jimeng/seedance2.0fast', prompt: 'walk', image: png, lastImage: png, duration: 99, pollMs: 10 });
  assert.equal(res.outputs[0].mimeType, 'video/mp4');
  const call = (await calls()).find(c => c[0] === 'frames2video');
  assert.ok(call?.some(a => a === '--duration=15'));
  assert.ok(call?.some(a => a.startsWith('--first=') && a.endsWith('first.png')));
  await write({ loggedIn: true });
  await assert.rejects(generateJimengVideo({ env, model: 'jimeng/seedance2.0', prompt: 'x', referenceImages: ['a'] }),
    (e: unknown) => e instanceof JimengError && e.kind === 'unsupported_input');
  assert.equal((await calls()).filter(c => c[0] === 'text2video').length, 0);
});

test('generation errors become Chinese hints and never carry raw tool output', { skip }, async t => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ loggedIn: false }, 'not_logged_in'],
    [{ loggedIn: true, generateError: 'insufficient credit /home/secret/path' }, 'insufficient_credit'],
    [{ loggedIn: true, generateError: 'not vip error' }, 'vip_required'],
    [{ loggedIn: true, generateError: 'AigcComplianceConfirmationRequired' }, 'compliance_required'],
    [{ loggedIn: true, generateError: 'dial tcp ECONNREFUSED' }, 'network'],
    [{ loggedIn: true, generateError: 'panic at /home/secret/path' }, 'tool_error'],
    [{ loggedIn: true, pollsBeforeDone: 0, resultFail: '积分不足' }, 'insufficient_credit'],
    [{ loggedIn: true, pollsBeforeDone: 0, emptyResult: true, }, 'empty_result'],
  ];
  for (const [scenario, kind] of cases) {
    const { env } = await fakeTool(t, scenario);
    await assert.rejects(generateJimengImage({ env, model: 'jimeng/4.0', prompt: 'x', pollMs: 5 }), (e: unknown) => {
      assert.ok(e instanceof JimengError, String(e));
      assert.equal(e.kind, kind);
      assert.equal(e.message, JIMENG_ERROR_MESSAGES_ZH[e.kind]);
      return true;
    });
  }
  await assert.rejects(generateJimengImage({ env: { PATH: '', HOME: '/nonexistent' }, model: 'jimeng/4.0', prompt: 'x' }),
    (e: unknown) => e instanceof JimengError && e.kind === 'not_installed');
});

test('arguments: ratio and resolution are checked, video defaults to text-to-video', { skip }, () => {
  assert.deepEqual(buildGenerationArgs('video', { model: 'jimeng/3.5pro', prompt: 'p', aspectRatio: '9;16; rm' }),
    ['text2video', '--prompt=p', '--model_version=3.5pro']);
  assert.deepEqual(buildGenerationArgs('video', { model: 'jimeng/3.5pro', prompt: 'p', imagePath: '/a.png', duration: 1 }),
    ['image2video', '--image=/a.png', '--prompt=p', '--model_version=3.5pro', '--duration=4']);
});

test('models: every Jimeng model is marked as spending Jimeng points', { skip }, () => {
  const models = listJimengModels();
  assert.ok(models.some(m => m.modality === 'image') && models.some(m => m.modality === 'video'));
  for (const m of models) {
    assert.equal(m.providerKind, 'jimeng-cli');
    assert.equal(m.providerId, 'jimeng-cli');
    assert.match(m.id, /^jimeng\//);
    assert.match(m.priceLabel ?? '', /即梦积分/);
    assert.equal(m.priceUsd, 0);
  }
});

async function studioWithFake(t: TestContext, scenario: Record<string, unknown>) {
  const fake = await fakeTool(t, scenario);
  const runtime = manageOpenDesignFixture(t, fake.home);
  const backend = await startFakeRainbow();
  t.after(() => backend.close());
  const projectsDir = path.join(fake.home, 'projects');
  runtime.setEnvironment({
    ...fake.env, OPENTV_PROJECTS_DIR: projectsDir, RAINBOW_MODE: 'on', AMR_HOME: path.join(fake.home, 'amr'),
    RAINBOW_API_URL: backend.url, RAINBOW_ACCOUNT_TOKEN: backend.token, RAINBOW_POLL_MS: '20', RAINBOW_RETRY_MS: '10',
  });
  clearOpenDesignCaches();
  const studio = await createStudio({ projectsDir, configPath: path.join(fake.home, 'config.json'), enableWatcher: false });
  runtime.trackStudio(studio);
  return { ...fake, studio };
}

test('server: Jimeng models appear in the model list only after sign-in, and the status route reports the state', { skip }, async t => {
  const { studio, write } = await studioWithFake(t, { loggedIn: false });
  const ids = async () => {
    forgetJimengStatus();
    return (await studio.providers.listModels({ modality: 'image', refresh: true })).map(m => m.id);
  };
  assert.ok(!(await ids()).some(id => id.startsWith('jimeng/')));
  const out = await (await studio.app.request('/api/jimeng/status')).json() as { state: string; login: { phase: string } };
  assert.equal(out.state, 'logged_out');
  assert.equal(out.login.phase, 'idle');
  await write({ loggedIn: true, credit: 77 });
  assert.ok((await ids()).includes('jimeng/4.0'));
  const inn = await (await studio.app.request('/api/jimeng/status')).json() as { state: string; credits: number };
  assert.deepEqual([inn.state, inn.credits], ['logged_in', 77]);
});

test('server: an image node on Jimeng runs through the official tool and is saved, with no Rainbow cost', { skip }, async t => {
  const { studio, calls } = await studioWithFake(t, { loggedIn: true, pollsBeforeDone: 0 });
  const { project, canvas } = await studio.store.createProject({ name: 'Jimeng test', aspectRatio: '1:1' });
  const node: CanvasNode = {
    id: 'img', type: 'image', position: { x: 0, y: 0 },
    data: { label: '图', nodeType: 'image', status: 'idle', mode: 'text-to-image', model: 'jimeng/4.0', providerId: 'jimeng-cli', prompt: 'a red apple', aspectRatio: '1:1' },
  };
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  const { node: done } = await studio.executor.runNode(project.id, canvas.id, 'img');
  assert.equal(done.data.status, 'completed', done.data.errorMessage);
  assert.equal(done.data.outputAssets?.length, 1);
  assert.equal((await calls()).filter(c => c[0] === 'text2image').length, 1);
});

test('server: signed out, the node fails with a Chinese hint instead of crashing', { skip }, async t => {
  const { studio } = await studioWithFake(t, { loggedIn: false });
  const { project, canvas } = await studio.store.createProject({ name: 'Jimeng test', aspectRatio: '1:1' });
  const node: CanvasNode = {
    id: 'img', type: 'image', position: { x: 0, y: 0 },
    data: { label: '图', nodeType: 'image', status: 'idle', mode: 'text-to-image', model: 'jimeng/4.0', providerId: 'jimeng-cli', prompt: 'a red apple', aspectRatio: '1:1' },
  };
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'img'), /登录即梦/);
  const after = (await studio.store.getCanvas(project.id, canvas.id)).nodes[0];
  assert.equal(after.data.status, 'error');
  assert.match(after.data.errorMessage ?? '', /还没有登录即梦账号/);
});
