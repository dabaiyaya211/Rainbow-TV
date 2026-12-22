// M10 (RAI-30, reworked in RAI-34): reproducible screenshots of every Jimeng state, using the TEST stand-in
// for the official tool (tests/fixtures/fake-dreamina-canvas.mjs) and the fake Rainbow backend. No real Jimeng
// account, no real Rainbow account, no network, and no real browser is opened for sign-in.
//
//   npm run build        # the pages are served from web/dist
//   CHROME_PATH=<chrome> node --experimental-strip-types --import ./tests/rainbow-test-mode.mjs \
//     scripts/rainbow/m10-shots.mjs <outDir>
//
// With a Windows chrome.exe started from WSL, CHROME_PATH may end in .exe (paths are converted).
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../server/index.ts';
import { startFakeRainbow } from '../../tests/fixtures/rainbow-backend.ts';
import { configureJimengBrowser, forgetJimengStatus } from '../../server/providers/jimeng-cli.ts';
import { configureJimengInstaller } from '../../server/providers/jimeng-install.ts';

const outDir = path.resolve(process.argv[2] ?? 'm10-shots');
const chrome = process.env.CHROME_PATH;
if (!chrome) throw new Error('Set CHROME_PATH to a Chrome/Chromium/Edge executable.');
mkdirSync(outDir, { recursive: true });
// A Windows Chrome needs its profile on a Windows drive (not under \\wsl$): keep it beside the pictures.
const profiles = path.join(outDir, '.profiles');

const home = mkdtempSync(path.join(os.tmpdir(), 'rainbow-m10-shots-'));
const state = path.join(home, 'fake-state');
const binDir = path.join(home, 'bin');
mkdirSync(state, { recursive: true });
mkdirSync(binDir, { recursive: true });
const fake = path.resolve('tests/fixtures/fake-dreamina-canvas.mjs');
const program = path.join(binDir, 'dreamina-canvas.mjs');
const scenario = (value) => writeFileSync(path.join(state, 'scenario.json'), JSON.stringify(value));
const present = (on) => { if (on) { copyFileSync(fake, program); chmodSync(program, 0o755); } else rmSync(program, { force: true }); forgetJimengStatus(); };
// The "official installer" of these pictures puts the stand-in where the real one would go (or fails on purpose).
const installer = (works) => configureJimengInstaller({
  fetchScript: async () => ({ ext: '.mjs', text: works ? `import { copyFileSync, chmodSync } from 'node:fs'; copyFileSync(${JSON.stringify(fake)}, ${JSON.stringify(program)}); chmodSync(${JSON.stringify(program)}, 0o755);` : 'process.exit(1);' }),
  command: (script) => ({ file: process.execPath, args: [script] }),
});
// Sign-in opens no real browser here.
configureJimengBrowser(async () => true);

const backend = await startFakeRainbow();
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, DREAMINA_CANVAS_BIN: program, DREAMINA_CANVAS_INSTALL_DIR: binDir, DREAMINA_CANVAS_SKILL_DIR: path.join(home, 'skills'), RAINBOW_MODE: 'on', OPENTV_PROJECTS_DIR: path.join(home, 'projects'),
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
  throw new Error(`text not found: ${needle}\n--- page text ---\n${(await text()).slice(0, 2500)}`);
}
const goto = async (route) => { await send('Page.navigate', { url: `${url}${route}` }); await wait(1500); };
const click = (label) => evaluate(`(()=>{const t=${JSON.stringify(label)};const e=[...document.querySelectorAll('button,a,[role=button]')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&(e.innerText||'').trim().includes(t)}).sort((a,b)=>a.innerText.length-b.innerText.length)[0];if(!e)return false;e.click();return true})()`);
async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(r.data, 'base64'));
  console.log('saved', name);
}
async function waitEnabled(testId, ms = 15000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await evaluate(`(()=>{const b=document.querySelector('[data-testid=${testId}]');return !!b&&!b.disabled})()`)) return;
    await wait(300);
  }
  throw new Error(`button stays disabled: ${testId}`);
}
const recheck = async (expected) => { await click('重新检测'); await waitText(expected); await wait(500); };

try {
  // 1. no component yet
  present(false); scenario({}); installer(true);
  await goto('/settings/jimeng'); await waitText('一键安装组件');
  await shot('01-not-installed');
  // 2. the install asks first, in plain words
  await click('一键安装组件'); await waitText('同意并安装'); await wait(500);
  await shot('02-install-confirm');
  // 3. an install that fails says why and shows the manual steps
  installer(false);
  await click('同意并安装'); await waitText('手动安装', 20000); await wait(500);
  await shot('03-install-failed-manual-steps');
  // 4. a good install: the component is there, not connected yet
  installer(true); scenario({ loggedIn: false, version: '1.6.0' });
  await click('一键安装组件'); await waitText('同意并安装'); await click('同意并安装'); await waitText('还没连', 20000); await wait(800);
  await shot('04-installed-not-connected');
  // 5. "登录": the authorization window opens and waits for the click on "允许"
  scenario({ loggedIn: false, version: '1.6.0', waitOutcome: 'hang' });
  await click('登录'); await waitText('正在等你点「允许」');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('[data-testid=jimeng-auth-link]')?.value`)); i++) await wait(300);
  await wait(500);
  await shot('05-waiting-for-allow');
  // 6. "我知道了" closes the window; the card keeps waiting and can cancel
  await click('我知道了'); await waitText('取消登录'); await wait(500);
  await shot('06a-window-closed-still-waiting');
  await click('取消登录'); await waitText('登录已取消'); await wait(800);
  await shot('06-login-cancelled');
  // 7. after the click on "允许": the window closes by itself and the card shows the account
  scenario({ loggedIn: false, version: '1.6.0', waitOutcome: 'success', credit: 128, name: '小彩', vip: true });
  await goto('/settings/jimeng'); await waitText('还没连');
  await click('登录'); await waitText('已连接', 20000); await wait(1000);
  await shot('07-connected');
  // 7b. canvas: a Jimeng node and a Rainbow node each say which balance a run spends
  const { project, canvas } = await studio.store.createProject({ name: 'M10 画布演示', aspectRatio: '16:9' });
  const rainbowModel = (await studio.providers.listModels({ modality: 'video', refresh: true })).find((m) => m.providerKind === 'opendesign-account');
  const mk = (id, x, model, providerId, label, type = 'image') => ({
    id, type, position: { x, y: 120 },
    data: { label, nodeType: type, status: 'idle', mode: type === 'image' ? 'text-to-image' : 'text-to-video', model, providerId, prompt: '一只在雨后街头的橘猫', aspectRatio: '16:9', ...(type === 'video' ? { durationSec: 5, resolution: '480p' } : {}) },
  });
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [
    mk('jm', 100, 'jimeng/seedream_5.5', 'jimeng-cli', '即梦出图'),
    ...(rainbowModel ? [mk('rb', 700, rainbowModel.id, 'opendesign-account', 'Rainbow 视频', 'video')] : []),
  ] });
  await goto(`/projects/${project.id}/canvas/${canvas.id}`);
  await waitText('即梦出图', 20000); await wait(1500);
  await evaluate(`document.querySelector('[data-id="jm"]')?.click()`); await wait(1500);
  await shot('11-canvas-jimeng-node-spend-source');
  await click('即'); await wait(1200);
  await shot('13-canvas-model-picker-jimeng-models');
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`); await wait(500);
  await evaluate(`document.querySelector('[data-id="rb"]')?.click()`); await wait(1500);
  await shot('12-canvas-rainbow-node-spend-source');

  // 8. "检查更新": a newer version exists, the button becomes "更新"
  await goto('/settings/jimeng'); await waitText('已连接');
  scenario({ loggedIn: true, version: '1.6.0', latest: '1.7.0', credit: 128, name: '小彩', vip: true });
  await click('检查更新'); await waitText('有新版本 1.7.0', 20000); await wait(600);
  await shot('08-update-available');
  // 9. "删除组件" asks twice-as-carefully, in plain words
  await waitEnabled('jimeng-remove'); await click('删除组件');
  await waitText('删除组件？'); await wait(500);
  await shot('09-remove-confirm');
  await click('取消'); await wait(400);
  // 10. a denied authorization says so
  await waitEnabled('jimeng-logout'); await click('退出登录'); await waitText('还没连', 15000);
  scenario({ loggedIn: false, version: '1.6.0', waitOutcome: 'denied' });
  await click('登录'); await waitText('没能连接上', 20000); await wait(600);
  await shot('10-login-denied');
  await click('我知道了'); await wait(500);
  // 14. the component misbehaves
  scenario({ loggedIn: true, broken: true });
  await recheck('出错了');
  await shot('14-tool-error');
} finally {
  ws.close();
  browser.kill();
  await backend.close();
}
console.log('shots in', outDir);
process.exit(0);
