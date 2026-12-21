// M10 (RAI-30): reproducible screenshots of every Jimeng state, using the TEST stand-in for the
// official tool (tests/fixtures/fake-dreamina.mjs) and the fake Rainbow backend. No real Jimeng
// account, no real Rainbow account, no network.
//
//   npm run build        # the pages are served from web/dist
//   CHROME_PATH=<chrome> node --experimental-strip-types --import ./tests/rainbow-test-mode.mjs \
//     scripts/rainbow/m10-shots.mjs <outDir>
//
// With a Windows chrome.exe started from WSL, CHROME_PATH may end in .exe (paths are converted).
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../server/index.ts';
import { startFakeRainbow } from '../../tests/fixtures/rainbow-backend.ts';
import { forgetJimengStatus } from '../../server/providers/jimeng-cli.ts';

const outDir = path.resolve(process.argv[2] ?? 'm10-shots');
const chrome = process.env.CHROME_PATH;
if (!chrome) throw new Error('Set CHROME_PATH to a Chrome/Chromium/Edge executable.');
mkdirSync(outDir, { recursive: true });
// A Windows Chrome needs its profile on a Windows drive (not under \\wsl$): keep it beside the pictures.
const profiles = path.join(outDir, '.profiles');

const home = mkdtempSync(path.join(os.tmpdir(), 'rainbow-m10-shots-'));
const state = path.join(home, 'fake-state');
mkdirSync(state, { recursive: true });
const fake = path.resolve('tests/fixtures/fake-dreamina.mjs');
const wrapper = path.join(home, 'dreamina');
writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "--state=${state}" "$@"\n`);
chmodSync(wrapper, 0o755);
const scenario = (value) => writeFileSync(path.join(state, 'scenario.json'), JSON.stringify(value));
const present = (on) => { process.env.DREAMINA_BIN = on ? wrapper : path.join(home, 'no-such-dreamina'); forgetJimengStatus(); };

const backend = await startFakeRainbow();
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, RAINBOW_MODE: 'on', OPENTV_PROJECTS_DIR: path.join(home, 'projects'),
  RAINBOW_API_URL: backend.url, RAINBOW_ACCOUNT_TOKEN: backend.token, AMR_HOME: path.join(home, 'amr'),
});
const studio = await createServer({ projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'), enableWatcher: false });
// Bound to all addresses only because a Windows Chrome started from WSL reaches it that way; the guard still checks the Host header.
const bound = await studio.listen(Number(process.env.M10_PORT ?? 47321), process.env.M10_HOST ?? '127.0.0.1');
const url = `http://localhost:${new URL(bound.url).port}`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const windows = chrome.toLowerCase().endsWith('.exe');
const toNative = (p) => (windows ? execFileSync('wslpath', ['-w', p]).toString().trim() : p);

// ---- a small Chrome DevTools driver: one real browser window, real clicks ----
const CDP_PORT = Number(process.env.M10_CDP_PORT ?? 9444);
const browser = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--lang=zh-CN', '--accept-lang=zh-CN',
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${toNative(path.join(profiles, 'profile'))}`,
  '--window-size=1280,900', 'about:blank',
], { stdio: 'ignore' });
let targets;
for (let i = 0; i < 60 && !targets; i++) {
  targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then((r) => r.json()).catch(() => undefined);
  if (!targets) await wait(500);
}
const page = targets?.find((t) => t.type === 'page');
if (!page) throw new Error('Chrome did not start');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 0;
const waiting = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } };
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;
  waiting.set(id, (d) => (d.error ? reject(new Error(JSON.stringify(d.error))) : resolve(d.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed');
  return r.result.value;
};
const text = () => evaluate('document.body.innerText');
async function waitText(needle, ms = 15000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if ((await text()).includes(needle)) return; await wait(300); }
  throw new Error(`text not found: ${needle}`);
}
const goto = async (route) => { await send('Page.navigate', { url: `${url}${route}` }); await wait(1500); };
const click = (label) => evaluate(`(()=>{const t=${JSON.stringify(label)};const e=[...document.querySelectorAll('button,a,[role=button]')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&(e.innerText||'').trim().includes(t)}).sort((a,b)=>a.innerText.length-b.innerText.length)[0];if(!e)return false;e.click();return true})()`);
async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(r.data, 'base64'));
  console.log('saved', name);
}
const recheck = async (expected) => { await click('重新检测'); await waitText(expected); await wait(500); };

try {
  // 1. tool not installed
  present(false); scenario({});
  await goto('/settings/jimeng'); await waitText('第一步：安装即梦官方命令行工具');
  await shot('01-not-installed');
  // 2. installed, signed out
  present(true); scenario({ loggedIn: false });
  await recheck('第二步：登录即梦');
  await shot('02-installed-signed-out');
  // 3. press "登录即梦": the official sign-in starts and the page waits for the browser step
  scenario({ loggedIn: false, loginOutcome: 'hang' });
  await click('登录即梦'); await waitText('取消登录'); await wait(800);
  await shot('03-waiting-for-browser-login');
  // 4. cancel it
  await click('取消登录'); await waitText('登录已取消'); await wait(500);
  await shot('04-login-cancelled');
  // 5. sign-in succeeds: the page turns into "signed in" by itself and shows the Jimeng points
  scenario({ loggedIn: false, loginOutcome: 'success', credit: 128 });
  await click('登录即梦'); await waitText('已登录即梦账号', 20000); await wait(800);
  await shot('05-signed-in-with-points');
  // 5b. canvas: a Jimeng node and a Rainbow node each say which balance a run spends
  const { project, canvas } = await studio.store.createProject({ name: 'M10 画布演示', aspectRatio: '16:9' });
  const rainbowModel = (await studio.providers.listModels({ modality: 'video', refresh: true })).find((m) => m.providerKind === 'opendesign-account');
  const mk = (id, x, model, providerId, label, type = 'image') => ({
    id, type, position: { x, y: 120 },
    data: { label, nodeType: type, status: 'idle', mode: type === 'image' ? 'text-to-image' : 'text-to-video', model, providerId, prompt: '一只在雨后街头的橘猫', aspectRatio: '16:9', ...(type === 'video' ? { durationSec: 5, resolution: '480p' } : {}) },
  });
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [
    mk('jm', 100, 'jimeng/4.0', 'jimeng-cli', '即梦出图'),
    ...(rainbowModel ? [mk('rb', 700, rainbowModel.id, 'opendesign-account', 'Rainbow 视频', 'video')] : []),
  ] });
  await goto(`/projects/${project.id}/canvas/${canvas.id}`);
  await waitText('即梦出图', 20000); await wait(1500);
  await evaluate(`document.querySelector('[data-id="jm"]')?.click()`); await wait(1500);
  await shot('09-canvas-jimeng-node-spend-source');
  await click('即'); await wait(1200);
  await shot('11-canvas-model-picker-jimeng-models');
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`); await wait(500);
  await evaluate(`document.querySelector('[data-id="rb"]')?.click()`); await wait(1500);
  await shot('10-canvas-rainbow-node-spend-source');

  // 6. signed in, points cannot be read
  await goto('/settings/jimeng'); await waitText('已登录即梦账号');
  scenario({ loggedIn: true, creditText: 'ok' });
  await recheck('暂时读不到');
  await shot('06-signed-in-points-unreadable');
  // 7. the official tool fails
  scenario({ loggedIn: true, broken: true });
  await recheck('即梦官方工具出错');
  await shot('07-tool-error');
  // 8. sign out
  scenario({ loggedIn: true, credit: 128 });
  await recheck('退出登录'); await click('退出登录'); await waitText('第二步：登录即梦'); await wait(500);
  await shot('08-signed-out-again');
} finally {
  ws.close();
  browser.kill();
  await backend.close();
}
console.log('shots in', outDir);
process.exit(0);
