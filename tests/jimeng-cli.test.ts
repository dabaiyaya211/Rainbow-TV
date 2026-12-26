// M10 (RAI-30, reworked in RAI-34): the customer's own Jimeng account through the official
// "全能画布 CLI" (`dreamina-canvas`). Everything here talks to a test stand-in
// (tests/fixtures/fake-dreamina-canvas.mjs). No real account, no network, no Jimeng points.
// The stand-in only exists in tests and is never shipped. It is a Node script, so these tests run on Windows too.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { realpath, rm } from 'node:fs/promises';
import { chmod, copyFile, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { parseSkillArchive } from '../server/providers/jimeng-tar.ts';
import { createServer as createStudio } from './fixtures/server.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { startFakeRainbow } from './fixtures/rainbow-backend.ts';
import { clearOpenDesignCaches } from '../server/providers/opendesign.ts';
import {
  buildNodeArgs, cancelJimengLogin, canvasCliEnv, classifyToolText, configureJimengBrowser, creditCeiling, forgetJimengStatus,
  generateJimengImage, generateJimengVideo, getJimengLoginProgress, getJimengStatus, listJimengModels, logoutJimeng,
  parseAccount, parseEnvelope, parseLoginAnswer, reopenJimengAuthPage, resolveCanvasCli, resolveInsideFolder, startJimengLogin, toModelDescriptors,
} from '../server/providers/jimeng-cli.ts';
import {
  configureJimengInstaller, dismissJimengComponentProgress, getJimengComponentProgress, installFailureReason, isOfficialDownloadHost, parseDownloadBase, startJimengComponentAction,
} from '../server/providers/jimeng-install.ts';
import {
  JIMENG_ERROR_MESSAGES_ZH, JimengError, isAllowedJimengAuthUrl, spendSourceNotice, type JimengComponentAction,
} from '../shared/jimeng.ts';
import type { CanvasNode } from '../shared/types.ts';

const FAKE = path.resolve('tests/fixtures/fake-dreamina-canvas.mjs');

async function until(check: () => boolean, ms = 8000): Promise<void> {
  for (let waited = 0; waited < ms && !check(); waited += 25) await new Promise(r => setTimeout(r, 25));
}

/** A fake official tool in a private folder. `installed: false` leaves the program out, as on a fresh computer. */
async function fakeTool(t: TestContext, scenario: Record<string, unknown> = { loggedIn: true }, opts: { installed?: boolean } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'jimeng-test-'));
  const dir = path.join(home, 'fake-state');
  const binDir = path.join(home, 'bin');
  const skills = path.join(home, 'skills');
  const bin = path.join(binDir, 'dreamina-canvas.mjs');
  await mkdir(dir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  const install = async () => {
    await copyFile(FAKE, bin);
    await chmod(bin, 0o755);
    await mkdir(path.join(skills, 'dreamina-canvas-cli'), { recursive: true });
    await writeFile(path.join(skills, 'dreamina-canvas-cli', 'SKILL.md'), 'guide');
  };
  if (opts.installed !== false) await install();
  const write = (patch: Record<string, unknown>) => writeFile(path.join(dir, 'scenario.json'), JSON.stringify(patch));
  await write(scenario);
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, PATH: path.dirname(process.execPath), SystemRoot: process.platform === 'win32' ? path.join(path.parse(os.homedir()).root, 'Windows') : undefined,
    DREAMINA_CANVAS_BIN: bin, DREAMINA_CANVAS_INSTALL_DIR: binDir, DREAMINA_CANVAS_SKILL_DIR: skills,
    // A secret that must never reach the official tool.
    RAINBOW_ACCOUNT_TOKEN: 'synthetic-rainbow-token-DO-NOT-LEAK',
  };
  forgetJimengStatus();
  const opened: string[] = [];
  configureJimengBrowser(async (url) => { opened.push(url); return true; });
  t.after(async () => {
    configureJimengBrowser(undefined);
    configureJimengInstaller(undefined);
    forgetJimengStatus();
    await cancelJimengLogin();
    await until(() => getJimengComponentProgress().phase !== 'running');
    dismissJimengComponentProgress();
  });
  const log = path.join(dir, 'calls.log');
  const calls = async () => (existsSync(log) ? (await readFile(log, 'utf8')) : '')
    .split('\n').filter(Boolean).map(l => JSON.parse(l) as string[]);
  return { home, dir, bin, binDir, skills, env, write, calls, opened, install };
}

/** The "official installer" used in tests: a Node script that puts the stand-in where the real one would go. */
function useFakeInstaller(install: boolean | 'fail'): void {
  const text = install === 'fail' ? 'process.exit(1);\n' : `
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const dir = process.env.DREAMINA_CANVAS_INSTALL_DIR;
mkdirSync(dir, { recursive: true });
copyFileSync(${JSON.stringify(FAKE)}, path.join(dir, 'dreamina-canvas.mjs'));
chmodSync(path.join(dir, 'dreamina-canvas.mjs'), 0o755);
const skill = path.join(process.env.DREAMINA_CANVAS_SKILL_DIR, 'dreamina-canvas-cli');
mkdirSync(skill, { recursive: true });
writeFileSync(path.join(skill, 'SKILL.md'), 'guide');
`;
  configureJimengInstaller({ fetchScript: async () => ({ text, ext: '.mjs' }), command: (script) => ({ file: process.execPath, args: [script] }) });
}

async function runComponent(action: JimengComponentAction, env: NodeJS.ProcessEnv) {
  dismissJimengComponentProgress();
  const started = startJimengComponentAction(action, env);
  assert.equal(started.phase, 'running');
  await until(() => getJimengComponentProgress().phase !== 'running');
  return getJimengComponentProgress();
}

// ---------------------------------------------------------------------------------------------
// Finding the tool and reading its status

test('status: no component on this computer is reported as not installed', async t => {
  const { env } = await fakeTool(t, { loggedIn: true }, { installed: false });
  const status = await getJimengStatus(env);
  assert.equal(status.state, 'not_installed');
  assert.match(status.installUrl, /^https:\/\/jimeng\.jianying\.com\//);
  assert.equal(await resolveCanvasCli({ PATH: '', HOME: '/nonexistent' }), undefined);
});

test('status: installed but signed out, then signed in with account, membership, models, points and version', async t => {
  const { env, write } = await fakeTool(t, { loggedIn: false, version: '1.6.0' });
  const out = await getJimengStatus(env);
  assert.equal(out.state, 'logged_out');
  assert.equal(out.version, '1.6.0');
  assert.equal(out.account, undefined);
  await write({ loggedIn: true, credit: 321, name: '小彩', vip: true });
  forgetJimengStatus();
  const inn = await getJimengStatus(env);
  assert.equal(inn.state, 'logged_in');
  assert.equal(inn.credits, 321);
  assert.deepEqual(inn.account, { name: '小彩', vip: true, vipLevel: 'standard' });
  assert.deepEqual(inn.models, ['Seedream 5.5', 'Seedance 2.5']);
});

test('status: details that cannot be read do not hide the login; a broken tool is an error, not a crash', async t => {
  const { env, write } = await fakeTool(t, { loggedIn: true, accountError: true, modelsError: true });
  const inn = await getJimengStatus(env);
  assert.equal(inn.state, 'logged_in');
  assert.equal(inn.credits, undefined);
  await write({ loggedIn: true, broken: true });
  const broken = await getJimengStatus(env);
  assert.equal(broken.state, 'error');
  assert.equal(broken.error, 'tool_error');
  assert.ok(!JSON.stringify(broken).includes('secret'));
});

test('parsing: tool answers, known failures to Chinese hints, authorization link only on the official site', () => {
  assert.equal(parseEnvelope('{"ok":true,"data":{"a":1}}')?.data?.a, 1);
  assert.equal(parseEnvelope('log line\n{"ok":false,"error":{"code":40014,"message":"x"}}')?.error?.code, 40014);
  assert.equal(parseEnvelope('not json'), undefined);
  assert.deepEqual(parseAccount({ displayName: 'A', isVip: false, credits: { available: '12' } }), { account: { name: 'A', vip: false, vipLevel: undefined }, credits: 12 });
  assert.equal(parseAccount({ availableCredits: '7' }).credits, 7);
  assert.equal(classifyToolText('Error: AigcComplianceConfirmationRequired'), 'compliance_required');
  assert.equal(classifyToolText('insufficient credit'), 'insufficient_credit');
  assert.equal(classifyToolText('积分不足'), 'insufficient_credit');
  assert.equal(classifyToolText('not vip error'), 'vip_required');
  assert.equal(classifyToolText('Authentication is required.'), 'not_logged_in');
  assert.equal(classifyToolText('The user denied it'), 'login_denied');
  assert.equal(classifyToolText('dial tcp: ECONNREFUSED'), 'network');
  assert.equal(classifyToolText('something odd'), 'tool_error');
  assert.equal(isAllowedJimengAuthUrl('https://jimeng.jianying.com/ai-tool/cli-auth?cli_name=canvas_cli'), true);
  for (const bad of ['http://jimeng.jianying.com/x', 'https://evil.example/jimeng.jianying.com', 'https://jimeng.jianying.com.evil.example/x',
    'https://user@jimeng.jianying.com/x', 'https://jimeng.jianying.com:8443/x', 'javascript:alert(1)', 'file:///etc/passwd', '', undefined]) {
    assert.equal(isAllowedJimengAuthUrl(bad), false, String(bad));
  }
  const challenge = (url: string) => ({ ok: true, body: {}, data: { status: 'authorization_required', challenge: { deviceCode: 'd', verificationUriComplete: url } } });
  assert.equal(parseLoginAnswer(challenge('https://evil.example/x'))?.status, 'unsafe');
  assert.equal(parseLoginAnswer(challenge('https://jimeng.jianying.com/ai-tool/cli-auth?x=1'))?.status, 'challenge');
  assert.equal(parseLoginAnswer({ ok: true, body: {}, data: { status: 'reused' } })?.status, 'logged_in');
  for (const message of Object.values(JIMENG_ERROR_MESSAGES_ZH)) assert.match(message, /[一-鿿]/);
  assert.match(spendSourceNotice('jimeng'), /不扣 Rainbow 额度/);
  assert.match(spendSourceNotice('rainbow'), /Rainbow 额度/);
});

test('the official tool gets a small environment: no Rainbow token, no model keys, no override of where it downloads from', () => {
  const out = canvasCliEnv({
    PATH: '/bin', HOME: '/h', RAINBOW_ACCOUNT_TOKEN: 'x', OPENAI_API_KEY: 'y', DREAMINA_CANVAS_STATE_DIR: '/s',
    DREAMINA_CANVAS_BIN: '/b', DREAMINA_CANVAS_DOWNLOAD_BASE: 'https://evil.example',
  });
  assert.deepEqual(Object.keys(out).sort(), ['DREAMINA_CANVAS_STATE_DIR', 'HOME', 'PATH']);
});

test('the official tool keeps the Windows system facts its installer checks (RAI-47), and still no secrets', () => {
  const out = canvasCliEnv({
    PATH: 'C:\\Windows', OS: 'Windows_NT', PROCESSOR_ARCHITECTURE: 'AMD64', windir: 'C:\\Windows', USERNAME: 'dell',
    RAINBOW_ACCOUNT_TOKEN: 'x', ANTHROPIC_API_KEY: 'y', GITHUB_TOKEN: 'z',
  });
  assert.deepEqual(Object.keys(out).sort(), ['OS', 'PATH', 'PROCESSOR_ARCHITECTURE', 'USERNAME', 'windir']);
});

test('install failure reasons are recognised from known installer wording only', () => {
  assert.equal(installFailureReason('Run this installer in native Windows PowerShell. Use install.sh inside WSL.'), 'not_native_windows');
  assert.equal(installFailureReason('Unsupported Windows architecture: '), 'unsupported_architecture');
  assert.equal(installFailureReason('PSSecurityException: UnauthorizedAccess'), 'blocked_by_policy');
  assert.equal(installFailureReason('Operation did not complete successfully because the file contains a virus'), 'blocked_by_security_software');
  assert.equal(installFailureReason('Invoke-WebRequest : Unable to connect to the remote server'), 'download_failed');
  assert.equal(installFailureReason('something else'), 'unknown');
});

test('install: a failed install writes the failing stage and a known reason to the log, never the installer text', async t => {
  const { env } = await fakeTool(t, { loggedIn: false }, { installed: false });
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
  t.after(() => { console.error = original; });
  const stderrText = 'process.stderr.write("Run this installer in native Windows PowerShell. secret-marker"); process.exit(1);\n';
  configureJimengInstaller({ fetchScript: async () => ({ text: stderrText, ext: '.mjs' }), command: (script) => ({ file: process.execPath, args: [script] }) });
  assert.equal((await runComponent('install', env)).error, 'install_failed');
  configureJimengInstaller({ fetchScript: async () => ({ text: '', ext: '.mjs' }), command: () => ({ file: path.join(os.tmpdir(), 'no-such-program-rai47'), args: [] }) });
  assert.equal((await runComponent('install', env)).error, 'install_failed');
  useFakeInstaller('fail');
  assert.equal((await runComponent('install', env)).error, 'install_failed');
  assert.ok(lines.includes('Jimeng install failed: stage=run reason=not_native_windows exit=1'), lines.join('|'));
  assert.ok(lines.includes('Jimeng install failed: stage=start code=ENOENT'), lines.join('|'));
  assert.ok(lines.includes('Jimeng install failed: stage=run reason=unknown exit=1'), lines.join('|'));
  assert.doesNotMatch(lines.join('\n'), /secret-marker/);
});

// --- RAI-47: Windows installs by downloading the two official files itself (no PowerShell) ---

function tarEntry(name: string, body: string | null, type = body === null ? '5' : '0'): Buffer {
  const data = Buffer.from(body ?? '');
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write('0000644\0', 100);
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write(type, 156);
  header.write('ustar\0', 257);
  const sum = [...header.subarray(0, 148), 32, 32, 32, 32, 32, 32, 32, 32, ...header.subarray(156)].reduce((a, b) => a + b, 0);
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
const tarGz = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

test('install (Windows): the download folder is read from the official script and must be an official address', () => {
  assert.equal(parseDownloadBase("$DefaultDownloadBase = 'https://jimeng.jianying.com/canvas-cli/install/1_6_1_1'\n"), 'https://jimeng.jianying.com/canvas-cli/install/1_6_1_1');
  assert.equal(parseDownloadBase("$DefaultDownloadBase = 'https://lf3.vlabstatic.com/x/y/'"), 'https://lf3.vlabstatic.com/x/y');
  assert.equal(parseDownloadBase("$DefaultDownloadBase = 'https://evil.example/x'"), undefined);
  assert.equal(parseDownloadBase("$DefaultDownloadBase = 'http://jimeng.jianying.com/x'"), undefined);
  assert.equal(parseDownloadBase('nothing here'), undefined);
});

test('install (Windows): the guide archive is read with the official script safety rules', () => {
  const ok = parseSkillArchive(tarGz(tarEntry('dreamina-canvas-cli/', null), tarEntry('dreamina-canvas-cli/SKILL.md', 'guide'), tarEntry('dreamina-canvas-cli/references/', null), tarEntry('dreamina-canvas-cli/references/a.md', 'a')));
  assert.deepEqual(ok.map(e => e.path), ['dreamina-canvas-cli', 'dreamina-canvas-cli/SKILL.md', 'dreamina-canvas-cli/references', 'dreamina-canvas-cli/references/a.md']);
  const longName = `dreamina-canvas-cli/${'x'.repeat(120)}.md`;
  const viaGnu = parseSkillArchive(tarGz(tarEntry('././@LongLink', `${longName}\0`, 'L'), tarEntry('truncated-name', 'long'), tarEntry('dreamina-canvas-cli/SKILL.md', 'guide')));
  assert.equal(viaGnu[0]!.path, longName);
  assert.throws(() => parseSkillArchive(tarGz(tarEntry('././@LongLink', '../evil\0', 'L'), tarEntry('x', 'long'), tarEntry('dreamina-canvas-cli/SKILL.md', 'guide'))));
  const skill = tarEntry('dreamina-canvas-cli/SKILL.md', 'guide');
  for (const bad of [
    tarGz(tarEntry('other/SKILL.md', 'x'), skill), tarGz(tarEntry('dreamina-canvas-cli/../x', 'x'), skill), tarGz(tarEntry('dreamina-canvas-cli/a\\b', 'x'), skill),
    tarGz(tarEntry('dreamina-canvas-cli/c:x', 'x'), skill), tarGz(tarEntry('dreamina-canvas-cli/link', '', '2'), skill), tarGz(tarEntry('dreamina-canvas-cli/a.md', 'a')),
    Buffer.from('not an archive'),
  ]) assert.throws(() => parseSkillArchive(bad));
});

test('install (Windows): program and guide are placed without starting any installer script; an old copy is replaced; a bad program changes nothing', async t => {
  const { env, bin, skills, binDir } = await fakeTool(t, { loggedIn: false }, { installed: false });
  const exe = await readFile(FAKE);
  const skill = tarGz(tarEntry('dreamina-canvas-cli/', null), tarEntry('dreamina-canvas-cli/SKILL.md', 'new guide'));
  let scripts = 0;
  configureJimengInstaller({
    fetchBundle: async () => ({ exe, skill, exeName: 'dreamina-canvas.mjs' }),
    fetchScript: async () => { scripts += 1; return { text: '', ext: '.mjs' }; },
  });
  assert.deepEqual(await runComponent('install', env), { phase: 'success', action: 'install' });
  assert.equal(scripts, 0);
  assert.ok(existsSync(bin));
  assert.equal(await readFile(path.join(skills, 'dreamina-canvas-cli', 'SKILL.md'), 'utf8'), 'new guide');
  assert.equal((await getJimengStatus(env)).state, 'logged_out');
  // Install again over the existing copy (repair): still works, no leftover old file.
  await writeFile(path.join(skills, 'dreamina-canvas-cli', 'stale.md'), 'old');
  assert.equal((await runComponent('repair', env)).phase, 'success');
  assert.ok(!existsSync(path.join(skills, 'dreamina-canvas-cli', 'stale.md')));
  assert.deepEqual((await import('node:fs')).readdirSync(binDir).sort(), ['dreamina-canvas.mjs']);
  // A downloaded "program" that does not run must leave the working one alone.
  const before = await readFile(bin);
  configureJimengInstaller({ fetchBundle: async () => ({ exe: Buffer.from('#!/usr/bin/env node\nprocess.exit(3)\n'), skill, exeName: 'dreamina-canvas.mjs' }) });
  assert.equal((await runComponent('repair', env)).error, 'install_failed');
  assert.deepEqual(await readFile(bin), before);
});

// ---------------------------------------------------------------------------------------------
// Sign-in (web authorization)

test('login: the authorization page is opened in the browser, shown for copying, and the sign-in ends connected', async t => {
  const { env, opened } = await fakeTool(t, { loggedIn: false, waitOutcome: 'success' });
  const started = await startJimengLogin(env);
  assert.equal(started.phase, 'waiting');
  await until(() => !!getJimengLoginProgress().authUrl);
  const waiting = getJimengLoginProgress();
  assert.equal(waiting.phase, 'waiting');
  assert.match(waiting.authUrl ?? '', /^https:\/\/jimeng\.jianying\.com\/ai-tool\/cli-auth/);
  assert.ok(!JSON.stringify(waiting).includes('fake-device-code'), 'the device code never leaves the server');
  await until(() => getJimengLoginProgress().phase !== 'waiting');
  assert.deepEqual(getJimengLoginProgress(), { phase: 'success' });
  assert.deepEqual(opened, [waiting.authUrl]);
  assert.equal((await getJimengStatus(env)).state, 'logged_in');
});

test('login: "打开授权网页" opens the same official page again, and nothing else', async t => {
  const { env, opened } = await fakeTool(t, { loggedIn: false, waitOutcome: 'hang' });
  await startJimengLogin(env);
  await until(() => getJimengLoginProgress().browserOpened === true);
  const again = await reopenJimengAuthPage();
  assert.equal(again.phase, 'waiting');
  assert.equal(opened.length, 2);
  assert.equal(opened[0], opened[1]);
  await cancelJimengLogin();
  const afterCancel = opened.length;
  await reopenJimengAuthPage();
  assert.equal(opened.length, afterCancel, 'nothing to open once the sign-in is cancelled');
});

test('login: a link that is not on jimeng.jianying.com is refused and never opened', async t => {
  const { env, opened, calls } = await fakeTool(t, { loggedIn: false, loginAnswer: 'unsafe' });
  await startJimengLogin(env);
  await until(() => getJimengLoginProgress().phase !== 'waiting');
  assert.deepEqual(getJimengLoginProgress(), { phase: 'failed', error: 'unsafe_auth_url' });
  assert.deepEqual(opened, []);
  assert.equal((await calls()).filter(c => c[1] === 'wait').length, 0, 'no waiting for an authorization we did not open');
});

test('login: denied, expired, timeout, cancel and not-installed are told apart', async t => {
  const run = async (scenario: Record<string, unknown>) => {
    const { env } = await fakeTool(t, { loggedIn: false, ...scenario });
    await startJimengLogin(env);
    await until(() => getJimengLoginProgress().phase !== 'waiting');
    return getJimengLoginProgress();
  };
  assert.deepEqual(await run({ waitOutcome: 'denied' }), { phase: 'failed', error: 'login_denied' });
  assert.deepEqual(await run({ waitOutcome: 'expired' }), { phase: 'failed', error: 'login_expired' });
  assert.deepEqual(await run({ waitOutcome: 'error' }), { phase: 'failed', error: 'tool_error' });
  assert.deepEqual(await run({ loginAnswer: 'error' }), { phase: 'failed', error: 'tool_error' });
  // One wait ending early (the tool's per-call budget) does not end the sign-in: it waits again.
  assert.deepEqual(await run({ waitOutcome: 'budget', budgetRounds: 2 }), { phase: 'success' });

  const { env } = await fakeTool(t, { loggedIn: false, waitOutcome: 'hang' });
  await startJimengLogin(env);
  await until(() => getJimengLoginProgress().browserOpened === true);
  assert.deepEqual(await cancelJimengLogin(), { phase: 'failed', error: 'login_cancelled' });

  const missing = await startJimengLogin({ ...env, DREAMINA_CANVAS_BIN: '/nonexistent/dreamina-canvas', PATH: '', DREAMINA_CANVAS_INSTALL_DIR: undefined, HOME: '/nonexistent', USERPROFILE: undefined });
  assert.deepEqual(missing, { phase: 'failed', error: 'not_installed' });
});

test('login: already signed in is reported as connected without opening a page', async t => {
  const { env, opened } = await fakeTool(t, { loggedIn: true });
  await startJimengLogin(env);
  await until(() => getJimengLoginProgress().phase !== 'waiting');
  assert.deepEqual(getJimengLoginProgress(), { phase: 'success' });
  assert.deepEqual(opened, []);
});

test('logout: clears the sign-in and the status says signed out', async t => {
  const { env } = await fakeTool(t, { loggedIn: true });
  assert.equal((await getJimengStatus(env)).state, 'logged_in');
  assert.deepEqual(await logoutJimeng(env), { ok: true });
  forgetJimengStatus();
  assert.equal((await getJimengStatus(env)).state, 'logged_out');
});

// ---------------------------------------------------------------------------------------------
// Component: install / update / repair / remove

test('install: the official installer runs, the component is found, and the sign-in is still a separate step', async t => {
  const { env, bin, skills } = await fakeTool(t, { loggedIn: false }, { installed: false });
  useFakeInstaller(true);
  assert.equal((await getJimengStatus(env)).state, 'not_installed');
  const done = await runComponent('install', env);
  assert.deepEqual(done, { phase: 'success', action: 'install' });
  assert.ok(existsSync(bin) && existsSync(path.join(skills, 'dreamina-canvas-cli', 'SKILL.md')));
  assert.equal((await getJimengStatus(env)).state, 'logged_out');
});

test('install: a failing installer, or one that leaves nothing runnable, gives a Chinese reason', async t => {
  const { env } = await fakeTool(t, { loggedIn: false }, { installed: false });
  useFakeInstaller('fail');
  assert.deepEqual(await runComponent('install', env), { phase: 'failed', action: 'install', error: 'install_failed' });
  configureJimengInstaller({ fetchScript: async () => ({ text: '', ext: '.mjs' }), command: (script) => ({ file: process.execPath, args: [script] }) });
  assert.deepEqual(await runComponent('install', env), { phase: 'failed', action: 'install', error: 'install_failed' });
  configureJimengInstaller({ fetchScript: async () => { throw new Error('offline'); } });
  const unexpected = await runComponent('install', env);
  assert.equal(unexpected.phase, 'failed');
  assert.ok(unexpected.error && JIMENG_ERROR_MESSAGES_ZH[unexpected.error]);
});

test('install: only official download addresses are accepted', () => {
  for (const ok of ['https://jimeng.jianying.com/canvas-cli/install.sh', 'https://lf3-lv-buz.vlabstatic.com/obj/x/install.sh']) {
    assert.equal(isOfficialDownloadHost(new URL(ok)), true, ok);
  }
  for (const bad of ['http://jimeng.jianying.com/x', 'https://evil.example/install.sh', 'https://jimeng.jianying.com.evil.example/x',
    'https://notvlabstatic.com/x', 'https://u:p@jimeng.jianying.com/x']) {
    assert.equal(isOfficialDownloadHost(new URL(bad)), false, bad);
  }
});

test('update: "检查更新" reports the newest version; "更新" installs it; a failed update leaves the old one', async t => {
  const { env, write } = await fakeTool(t, { loggedIn: true, version: '1.6.0', latest: '1.7.0' });
  assert.equal((await runComponent('check_update', env)).phase, 'success');
  assert.deepEqual((await getJimengStatus(env)).update, { latest: '1.7.0', available: true });

  await write({ loggedIn: true, version: '1.6.0', latest: '1.7.0', updateError: true });
  assert.deepEqual(await runComponent('update', env), { phase: 'failed', action: 'update', error: 'update_failed' });
  assert.equal((await getJimengStatus(env)).version, '1.6.0');

  await write({ loggedIn: true, version: '1.6.0', latest: '1.7.0' });
  assert.deepEqual(await runComponent('update', env), { phase: 'success', action: 'update' });
  forgetJimengStatus();
  const after = await getJimengStatus(env);
  assert.equal(after.version, '1.7.0');
  assert.equal(after.update, undefined, 'the old "new version" note is dropped once updated');

  await write({ loggedIn: true, updateCheckError: true });
  assert.deepEqual(await runComponent('check_update', env), { phase: 'failed', action: 'check_update', error: 'update_failed' });
});

test('repair: installs the component again over the old one; remove signs out and deletes it', async t => {
  const { env, bin, skills, calls } = await fakeTool(t, { loggedIn: true });
  useFakeInstaller(true);
  assert.deepEqual(await runComponent('repair', env), { phase: 'success', action: 'repair' });
  assert.equal((await getJimengStatus(env)).state, 'logged_in');

  assert.deepEqual(await runComponent('uninstall', env), { phase: 'success', action: 'uninstall' });
  assert.ok(!existsSync(bin), 'the program is gone');
  assert.ok(!existsSync(path.join(skills, 'dreamina-canvas-cli')), 'its guide folder is gone');
  assert.ok((await calls()).some(c => c[0] === 'auth' && c[1] === 'logout'), 'signed out first');
  assert.equal((await getJimengStatus(env)).state, 'not_installed');
  assert.deepEqual(await runComponent('uninstall', env), { phase: 'failed', action: 'uninstall', error: 'not_installed' });
});

test('remove: refuses to delete a file that is not the Jimeng component', async t => {
  const { env, home } = await fakeTool(t, { loggedIn: false }, { installed: false });
  const stranger = path.join(home, 'bin', 'some-other-tool.mjs');
  await copyFile(FAKE, stranger);
  await chmod(stranger, 0o755);
  const done = await runComponent('uninstall', { ...env, DREAMINA_CANVAS_BIN: stranger });
  assert.deepEqual(done, { phase: 'failed', action: 'uninstall', error: 'uninstall_failed' });
  assert.ok(existsSync(stranger));
});

test('component actions run one at a time', async t => {
  const { env } = await fakeTool(t, { loggedIn: true });
  useFakeInstaller(true);
  const first = startJimengComponentAction('repair', env);
  const second = startJimengComponentAction('uninstall', env);
  assert.equal(first.phase, 'running');
  assert.equal(second.error, 'busy');
  await until(() => getJimengComponentProgress().phase !== 'running');
  assert.equal(getJimengComponentProgress().action, 'repair');
});

// ---------------------------------------------------------------------------------------------
// Generation

test('generation: one image is saved, quoted within the ceiling and run once, waited for with the same task, and downloaded', async t => {
  const { env, calls } = await fakeTool(t, { loggedIn: true, pollsBeforeDone: 2 });
  const steps: string[] = [];
  const res = await generateJimengImage({
    env, model: 'jimeng/seedream_5.5', prompt: '--looks-like-a-flag 一只猫', aspectRatio: '16:9', resolution: '2k', pollMs: 10,
    onProgress: s => { steps.push(s); },
  });
  assert.equal(res.outputs.length, 1);
  assert.equal(res.outputs[0].mimeType, 'image/png');
  assert.equal(res.predictionId, 'fake-submit-1');
  const log = await calls();
  const submits = log.filter(c => c[0] === 'node' && c[1] === 'create');
  assert.equal(submits.length, 1, 'never submitted twice');
  assert.ok(submits[0].includes('--prompt=--looks-like-a-flag 一只猫'));
  assert.deepEqual(submits[0].slice(submits[0].indexOf('--mode'), submits[0].indexOf('--mode') + 4), ['--mode', 't2i', '--model', 'seedream_5.5']);
  assert.ok(submits[0].includes('2K') && submits[0].includes('16:9'));
  assert.equal(submits[0][submits[0].indexOf('--credit-ceiling') + 1], String(creditCeiling(env)));
  assert.ok(submits[0].includes('--run'));
  assert.equal(log.filter(c => c[0] === 'operation' && c[1] === 'wait').length, 3);
  assert.ok(steps.includes('submitting') && steps.includes('waiting'));
});

test('generation: a video from first and last frame uploads both images; unsupported inputs are refused before the tool runs', async t => {
  const { env, write, calls } = await fakeTool(t, { loggedIn: true, video: true, pollsBeforeDone: 0 });
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const res = await generateJimengVideo({ env, model: 'jimeng/seedance_2.5', prompt: 'walk', image: png, lastImage: png, duration: 99, pollMs: 10 });
  assert.equal(res.outputs[0].mimeType, 'video/mp4');
  const log = await calls();
  const call = log.find(c => c[0] === 'node' && c[2] === 'video');
  assert.ok(call);
  assert.equal(call[call.indexOf('--mode') + 1], 'first_last_frame');
  assert.equal(call[call.indexOf('--duration') + 1], '15');
  assert.deepEqual(call.filter((_, i) => call[i - 1] === '--ref'), ['res:res-upload-1', 'res:res-upload-2']);
  assert.equal(log.filter(c => c[0] === 'resource' && c[1] === 'upload').length, 2);
  await write({ loggedIn: true });
  await assert.rejects(generateJimengVideo({ env, model: 'jimeng/seedance_2.5', prompt: 'x', referenceImages: ['a'] }),
    (e: unknown) => e instanceof JimengError && e.kind === 'unsupported_input');
  assert.equal((await calls()).filter(c => c[0] === 'node').length, 1);
});

test('generation: a price above the Rainbow ceiling stops before anything is charged', async t => {
  const { env, calls } = await fakeTool(t, { loggedIn: true, quote: 999 });
  await assert.rejects(generateJimengImage({ env: { ...env, RAINBOW_JIMENG_CREDIT_CEILING: '50' }, model: 'jimeng/seedream_5.5', prompt: 'x', pollMs: 5 }), (e: unknown) => {
    assert.ok(e instanceof JimengError);
    assert.equal(e.kind, 'credit_limit');
    assert.match(e.message, /50 积分/);
    return true;
  });
  assert.equal((await calls()).filter(c => c[0] === 'operation').length, 0, 'never went on to wait for a run');
});

// RAI-46: the file the official tool reports must really be inside Rainbow's own temporary folder.
test('result path: a file inside the temporary folder is read; outside, "..", and links that point outside are refused', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'jimeng-path-'));
  const work = path.join(root, 'work');
  const outside = path.join(root, 'secret.png');
  await mkdir(path.join(work, 'sub'), { recursive: true });
  await writeFile(path.join(work, 'out-0.png'), 'ok');
  await writeFile(outside, 'secret');
  const refused = (e: unknown) => e instanceof JimengError && e.kind === 'unsafe_result_path' && e.message === JIMENG_ERROR_MESSAGES_ZH.unsafe_result_path;
  assert.ok(JIMENG_ERROR_MESSAGES_ZH.unsafe_result_path.includes('临时文件夹'), 'the hint is in Chinese and names the folder');
  const real = await realpath(work);
  assert.equal(await resolveInsideFolder(path.join(work, 'out-0.png'), work), path.join(real, 'out-0.png'));
  assert.equal(await resolveInsideFolder('out-0.png', work), path.join(real, 'out-0.png'), 'a relative path is read from the folder');
  assert.equal(await resolveInsideFolder(path.join(work, 'sub', '..', 'out-0.png'), work), path.join(real, 'out-0.png'), '".." that stays inside is fine');
  await assert.rejects(resolveInsideFolder(outside, work), refused);
  await assert.rejects(resolveInsideFolder(path.join(work, '..', 'secret.png'), work), refused);
  await assert.rejects(resolveInsideFolder('../secret.png', work), refused);
  await assert.rejects(resolveInsideFolder(path.join(root, 'missing.png'), work), refused, 'a missing file outside is refused too');
  assert.equal(await resolveInsideFolder(path.join(work, 'missing.png'), work), path.join(work, 'missing.png'), 'a missing file inside is left to the empty-result check');
  // Sibling folder whose name starts with the same text.
  await mkdir(path.join(root, 'work-evil'));
  await writeFile(path.join(root, 'work-evil', 'a.png'), 'x');
  await assert.rejects(resolveInsideFolder(path.join(root, 'work-evil', 'a.png'), work), refused);
  let linked = true;
  await symlink(outside, path.join(work, 'link.png')).catch(() => { linked = false; }); // Windows may not allow links
  if (linked) await assert.rejects(resolveInsideFolder(path.join(work, 'link.png'), work), refused);
  else t.diagnostic('symbolic links are not allowed on this computer; link case skipped');
});

test('result path: a generation whose tool reports a file outside the temporary folder fails with a Chinese hint and returns nothing', async t => {
  const outsideFile = path.join(os.tmpdir(), `jimeng-outside-${process.pid}-${Date.now()}.png`);
  await writeFile(outsideFile, 'not-ours');
  t.after(() => rm(outsideFile, { force: true }));
  for (const reportPath of ['outside', 'dotdot', 'link']) {
    const { env } = await fakeTool(t, { loggedIn: true, pollsBeforeDone: 0, reportPath, outsideFile });
    await assert.rejects(generateJimengImage({ env, model: 'jimeng/seedream_5.5', prompt: 'x', pollMs: 5 }), (e: unknown) => {
      if (reportPath === 'link' && e instanceof JimengError && e.kind === 'tool_error' && process.platform === 'win32') return true; // no link permission here
      assert.ok(e instanceof JimengError, String(e));
      assert.equal(e.kind, 'unsafe_result_path', reportPath);
      assert.equal(e.message, JIMENG_ERROR_MESSAGES_ZH.unsafe_result_path);
      return true;
    });
  }
});

test('generation errors become Chinese hints and never carry raw tool output', async t => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ loggedIn: false }, 'not_logged_in'],
    [{ loggedIn: true, generateError: 'insufficient credit /home/secret/path' }, 'insufficient_credit'],
    [{ loggedIn: true, generateError: 'not vip error' }, 'vip_required'],
    [{ loggedIn: true, generateError: 'AigcComplianceConfirmationRequired' }, 'compliance_required'],
    [{ loggedIn: true, generateError: 'dial tcp ECONNREFUSED' }, 'network'],
    [{ loggedIn: true, generateError: 'panic at /home/secret/path' }, 'tool_error'],
    [{ loggedIn: true, pollsBeforeDone: 0, resultFail: '积分不足' }, 'insufficient_credit'],
    [{ loggedIn: true, pollsBeforeDone: 0, emptyResult: true }, 'empty_result'],
  ];
  for (const [scenario, kind] of cases) {
    const { env } = await fakeTool(t, scenario);
    await assert.rejects(generateJimengImage({ env, model: 'jimeng/seedream_5.5', prompt: 'x', pollMs: 5 }), (e: unknown) => {
      assert.ok(e instanceof JimengError, String(e));
      assert.equal(e.kind, kind);
      assert.equal(e.message, JIMENG_ERROR_MESSAGES_ZH[e.kind]);
      return true;
    });
  }
  await assert.rejects(generateJimengImage({ env: { PATH: '', HOME: '/nonexistent' }, model: 'jimeng/seedream_5.5', prompt: 'x' }),
    (e: unknown) => e instanceof JimengError && e.kind === 'not_installed');
});

test('arguments: ratio and resolution are checked, video without images is text-to-video', () => {
  const base = { project: 'p-1234567', model: 'jimeng/seedance_2.5', prompt: 'p', ceiling: 200 };
  const args = buildNodeArgs('video', { ...base, aspectRatio: '9;16; rm', resolution: 'weird' });
  assert.equal(args[args.indexOf('--mode') + 1], 't2v');
  assert.ok(!args.includes('--ratio') && !args.includes('--resolution'));
  const withImage = buildNodeArgs('video', { ...base, refs: ['r1'], duration: 1 });
  assert.equal(withImage[withImage.indexOf('--mode') + 1], 'first_last_frame');
  assert.equal(withImage[withImage.indexOf('--duration') + 1], '3');
});

test('models: what the account lists is offered, each one marked as spending Jimeng points', async t => {
  const { env } = await fakeTool(t, { loggedIn: true });
  const models = await listJimengModels(env);
  assert.deepEqual(models.map(m => m.id), ['jimeng/seedream_5.5', 'jimeng/seedance_2.5']);
  for (const m of models) {
    assert.equal(m.providerKind, 'jimeng-cli');
    assert.equal(m.providerId, 'jimeng-cli');
    assert.match(m.priceLabel ?? '', /即梦积分/);
    assert.equal(m.priceUsd, 0);
  }
  assert.ok(models.find(m => m.modality === 'video')?.supportsFirstLastFrame);
  // The pre-selected model follows the official guide: members get the newer one, others the lighter one.
  const list = [
    { id: 'seedream_5.5', name: 'a', type: 'image' as const, modes: ['t2i'] }, { id: 'seedream_5.0_lite', name: 'b', type: 'image' as const, modes: ['t2i'] },
    { id: 'seedance_2.5', name: 'c', type: 'video' as const, modes: ['t2v'] }, { id: 'seedance_pro_fast', name: 'd', type: 'video' as const, modes: ['t2v'] },
  ];
  const defaults = (vip: boolean) => toModelDescriptors(list, vip).filter(m => m.isDefault).map(m => m.id);
  assert.deepEqual(defaults(true), ['jimeng/seedream_5.5', 'jimeng/seedance_2.5']);
  assert.deepEqual(defaults(false), ['jimeng/seedream_5.0_lite', 'jimeng/seedance_pro_fast']);
  // Without a readable list the documented image models are still offered.
  assert.ok(toModelDescriptors([]).some(m => m.modality === 'image' && m.id === 'jimeng/seedream_5.5'));
});

// ---------------------------------------------------------------------------------------------
// Through the local server

async function studioWithFake(t: TestContext, scenario: Record<string, unknown>, opts: { installed?: boolean } = {}) {
  const fake = await fakeTool(t, scenario, opts);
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

test('server: Jimeng models appear in the model list only after sign-in, and the status route reports the state', async t => {
  const { studio, write } = await studioWithFake(t, { loggedIn: false });
  const ids = async () => {
    forgetJimengStatus();
    return (await studio.providers.listModels({ modality: 'image', refresh: true })).map(m => m.id);
  };
  assert.ok(!(await ids()).some(id => id.startsWith('jimeng/')));
  const out = await (await studio.app.request('/api/jimeng/status')).json() as { state: string; login: { phase: string }; component: { phase: string } };
  assert.equal(out.state, 'logged_out');
  assert.equal(out.login.phase, 'idle');
  assert.equal(out.component.phase, 'idle');
  await write({ loggedIn: true, credit: 77 });
  assert.ok((await ids()).includes('jimeng/seedream_5.5'));
  forgetJimengStatus();
  const inn = await (await studio.app.request('/api/jimeng/status')).json() as { state: string; credits: number; account: { name: string } };
  assert.deepEqual([inn.state, inn.credits, inn.account.name], ['logged_in', 77, '测试用户']);
});

test('server: the sign-in and component routes drive the whole flow', async t => {
  const { studio, opened } = await studioWithFake(t, { loggedIn: false, waitOutcome: 'success' }, { installed: false });
  const post = async (p: string) => (await studio.app.request(`/api/jimeng/${p}`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).json() as Promise<Record<string, any>>;
  const status = async () => (await studio.app.request('/api/jimeng/status')).json() as Promise<Record<string, any>>;
  assert.equal((await status()).state, 'not_installed');
  assert.equal((await studio.app.request('/api/jimeng/component/nonsense', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 404);

  useFakeInstaller(true);
  assert.equal((await post('component/install')).component.phase, 'running');
  await until(() => getJimengComponentProgress().phase !== 'running');
  const afterInstall = await status();
  assert.equal(afterInstall.state, 'logged_out');
  assert.deepEqual(afterInstall.component, { phase: 'success', action: 'install' });
  assert.equal((await post('component/dismiss')).component.phase, 'idle');

  assert.equal((await post('login')).login.phase, 'waiting');
  await until(() => getJimengLoginProgress().phase !== 'waiting');
  const connected = await status();
  assert.equal(connected.state, 'logged_in');
  assert.equal(connected.login.phase, 'success');
  assert.equal(opened.length, 1);
  assert.equal((await post('login/dismiss')).login.phase, 'idle');
  assert.equal((await post('logout')).state, 'logged_out');
});

test('server: an image node on Jimeng runs through the official tool and is saved, with no Rainbow cost', async t => {
  const { studio, calls } = await studioWithFake(t, { loggedIn: true, pollsBeforeDone: 0 });
  const { project, canvas } = await studio.store.createProject({ name: 'Jimeng test', aspectRatio: '1:1' });
  const node: CanvasNode = {
    id: 'img', type: 'image', position: { x: 0, y: 0 },
    data: { label: '图', nodeType: 'image', status: 'idle', mode: 'text-to-image', model: 'jimeng/seedream_5.5', providerId: 'jimeng-cli', prompt: 'a red apple', aspectRatio: '1:1' },
  };
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  const { node: done } = await studio.executor.runNode(project.id, canvas.id, 'img');
  assert.equal(done.data.status, 'completed', done.data.errorMessage);
  assert.equal(done.data.outputAssets?.length, 1);
  assert.equal((await calls()).filter(c => c[0] === 'node' && c[1] === 'create').length, 1);
});

test('server: signed out, the node fails with a Chinese hint instead of crashing', async t => {
  const { studio } = await studioWithFake(t, { loggedIn: false });
  const { project, canvas } = await studio.store.createProject({ name: 'Jimeng test', aspectRatio: '1:1' });
  const node: CanvasNode = {
    id: 'img', type: 'image', position: { x: 0, y: 0 },
    data: { label: '图', nodeType: 'image', status: 'idle', mode: 'text-to-image', model: 'jimeng/seedream_5.5', providerId: 'jimeng-cli', prompt: 'a red apple', aspectRatio: '1:1' },
  };
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  await assert.rejects(studio.executor.runNode(project.id, canvas.id, 'img'), /点“登录”/);
  const after = (await studio.store.getCanvas(project.id, canvas.id)).nodes[0];
  assert.equal(after.data.status, 'error');
  assert.match(after.data.errorMessage ?? '', /还没有连接即梦账号/);
});

test('login (desktop window opens the page): the server does not open a browser and records what the window reports', async t => {
  const { env, opened } = await fakeTool(t, { loggedIn: false, waitOutcome: 'hang' });
  await startJimengLogin(env, { clientOpens: true });
  await until(() => !!getJimengLoginProgress().authUrl);
  const waiting = getJimengLoginProgress();
  assert.equal(waiting.browserOpened, undefined, 'not known yet: the window is about to open it');
  assert.deepEqual(opened, [], 'no helper process is started by the server');
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
  try {
    const failed = await reopenJimengAuthPage({ opened: false, reason: 'blocked_or_failed' });
    assert.equal(failed.browserOpened, false, 'the window says honestly that it could not open the browser');
    const worded = await reopenJimengAuthPage({ opened: false, reason: `anything ${waiting.authUrl}` });
    assert.equal(worded.browserOpened, false);
    assert.ok(logs.some(l => l.includes('blocked_or_failed')), 'the short reason category is logged');
    assert.ok(logs.every(l => !l.includes('jimeng.jianying.com')), 'the address itself is never logged');
    const ok = await reopenJimengAuthPage({ opened: true });
    assert.equal(ok.browserOpened, true);
  } finally {
    console.error = original;
  }
  assert.deepEqual(opened, [], 'still nothing opened by the server');
  await cancelJimengLogin();
  const after = await reopenJimengAuthPage({ opened: true });
  assert.notEqual(after.phase, 'waiting', 'a report after cancel changes nothing');
});

test('login: when the server-side launch does not work, the failure is logged by category and the window is told', async t => {
  const { env } = await fakeTool(t, { loggedIn: false, waitOutcome: 'hang' });
  configureJimengBrowser(async () => false);
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
  try {
    await startJimengLogin(env);
    await until(() => getJimengLoginProgress().authUrl !== undefined && logs.length > 0);
  } finally {
    console.error = original;
  }
  assert.equal(getJimengLoginProgress().browserOpened, false);
  assert.ok(logs.some(l => l.includes('server_launch_failed')));
  assert.ok(logs.every(l => !l.includes('jimeng.jianying.com')));
});
