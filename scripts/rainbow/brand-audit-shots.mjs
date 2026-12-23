// RAI-35: walk every page / settings section / main dialog of the built web UI in Chinese and English
// (Rainbow mode, fake Rainbow backend, no real account, no outside network), save a screenshot of each and
// list any old-brand wording (OpenTV / OpenDesign / OpenSkydive / nexu ...) visible on screen.
//
//   npm run build
//   RAINBOW_MODE=on CHROME_PATH=<chrome> node --experimental-strip-types --import ./tests/rainbow-test-mode.mjs \
//     scripts/rainbow/brand-audit-shots.mjs <outDir>
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../server/index.ts';
import { startFakeRainbow } from '../../tests/fixtures/rainbow-backend.ts';

// The official addresses are fixed when the server code loads, so Rainbow mode must be on BEFORE start-up
// (the test preload would otherwise switch it off and the server would talk to the official services).
if (process.env.RAINBOW_MODE !== 'on') throw new Error('Start this script with RAINBOW_MODE=on in the environment.');
const outDir = path.resolve(process.argv[2] ?? 'brand-audit');
const chrome = process.env.CHROME_PATH;
if (!chrome) throw new Error('Set CHROME_PATH to a Chrome/Chromium/Edge executable.');
mkdirSync(outDir, { recursive: true });
const profiles = path.join(outDir, '.profiles');
const home = mkdtempSync(path.join(os.tmpdir(), 'rainbow-brand-audit-'));
const backend = await startFakeRainbow();
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, RAINBOW_MODE: 'on', OPENTV_PROJECTS_DIR: path.join(home, 'projects'),
  RAINBOW_API_URL: backend.url, RAINBOW_ACCOUNT_TOKEN: backend.token, AMR_HOME: path.join(home, 'amr'),
});
const studio = await createServer({ projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'), enableWatcher: false });
const bound = await studio.listen(Number(process.env.AUDIT_PORT ?? 47322), process.env.AUDIT_HOST ?? '127.0.0.1');
const url = `http://localhost:${new URL(bound.url).port}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const windows = chrome.toLowerCase().endsWith('.exe');
const toNative = (p) => (windows ? execFileSync('wslpath', ['-w', p]).toString().trim() : p);
const CDP_PORT = Number(process.env.AUDIT_CDP_PORT ?? 9445);
const browser = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--lang=zh-CN',
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${toNative(path.join(profiles, 'profile'))}`,
  '--window-size=1440,900', 'about:blank',
], { stdio: 'ignore' });
let targets;
for (let i = 0; i < 60 && !targets; i++) { targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then((r) => r.json()).catch(() => undefined); if (!targets) await wait(500); }
const page = targets?.find((t) => t.type === 'page');
if (!page) throw new Error('Chrome did not start');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 0; const waiting = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } };
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; waiting.set(id, (d) => (d.error ? reject(new Error(JSON.stringify(d.error))) : resolve(d.result))); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed'); return r.result.value; };
await send('Page.enable');
await send('Network.enable');
// Every request the page makes, to prove nothing goes to an old-brand host.
const hosts = new Set(); const outside = []; let current = 'start';
ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.method === 'Network.requestWillBeSent') { try { const u = new URL(d.params.request.url); hosts.add(u.host); if (!/^(localhost|127\.0\.0\.1)(:|$)/.test(u.host)) outside.push({ page: current, url: u.href.slice(0, 160) }); } catch { /* data: urls */ } } });

const OLD = /OpenTV|OpenDesign|Open Design|open-design|opendesign|OpenSkydive|Skydive|OpenDive|nexu|\bvela\b/i;
const hits = []; const pages = [];
// The app takes its language from the saved interface preferences (the config file the server serves into the page).
const configFile = path.join(home, 'config.json');
const setLocale = async (lang) => {
  let cfg = {}; try { cfg = JSON.parse(readFileSync(configFile, 'utf8')); } catch { /* first run: no file yet */ }
  cfg.uiPreferences = { ...(cfg.uiPreferences ?? {}), locale: lang };
  writeFileSync(configFile, JSON.stringify(cfg));
  await send('Page.navigate', { url: `${url}/` }); await wait(1500);
  console.log('language', lang, '->', await evaluate('document.documentElement.lang'));
};
async function visit(lang, name, route, after) {
  current = `${lang}-${name}`;
  await send('Page.navigate', { url: `${url}${route}` }); await wait(2200);
  if (after) { try { await after(); } catch (e) { console.log('step failed', name, String(e).slice(0, 120)); } await wait(900); }
  const text = await evaluate(`document.body.innerText + '\\n' + [...document.querySelectorAll('[title],[aria-label],[placeholder],[data-tip]')].map(e=>[e.title,e.getAttribute('aria-label'),e.placeholder,e.getAttribute('data-tip')].filter(Boolean).join('\\n')).join('\\n')`);
  const file = `${lang}-${name}`;
  const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 60 });
  writeFileSync(path.join(outDir, `${file}.jpg`), Buffer.from(r.data, 'base64'));
  const bad = [...new Set(text.split('\n').map((l) => l.trim()).filter((l) => OLD.test(l)))];
  pages.push(file); for (const l of bad) hits.push({ page: file, line: l.slice(0, 160) });
  console.log(file, bad.length ? `HITS ${bad.length}` : 'ok');
}
const click = (label) => evaluate(`(()=>{const t=${JSON.stringify(label)};const e=[...document.querySelectorAll('button,a,[role=button],[role=tab],[role=menuitem]')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&((e.innerText||e.getAttribute('aria-label')||'').trim().includes(t))}).sort((a,b)=>(a.innerText||'').length-(b.innerText||'').length)[0];if(e){e.click();return true}return false})()`);

const { project, canvas } = await studio.store.createProject({ name: 'Audit', aspectRatio: '16:9' });
const settings = ['general', 'account', 'usage', 'jimeng', 'openskydive', 'defaults', 'local', 'mcp', 'appearance', 'privacy', 'help', 'about', 'local-h3', 'providers'];
const routes = [['home', '/'], ['projects', '/projects'], ['remake', '/remake'], ['interactive', '/interactive'], ['assets', '/assets'], ['mcp-hub', '/mcp-hub'],
  ['plugins', '/plugins'], ['pricing', '/pricing'], ['usage', '/usage'], ['academy', '/academy'], ['featured', '/featured'], ['challenge', '/challenge'], ['skills', '/skills'],
  ['notfound', '/no-such-page'], ...settings.map((s) => [`settings-${s}`, `/settings/${s}`]),
  ['canvas', `/projects/${project.id}/canvas/${canvas.id}`], ['storyboard', `/projects/${project.id}/storyboard/${canvas.id}`], ['interactive-ws', `/projects/${project.id}/interactive/${canvas.id}`]];
try {
  for (const lang of ['zh-CN', 'en-US']) {
    await setLocale(lang);
    for (const [name, route] of routes) if (!process.env.AUDIT_ONLY || process.env.AUDIT_ONLY.split(',').includes(name)) await visit(lang, name, route);
    if (process.env.AUDIT_ONLY && process.env.AUDIT_ONLY !== 'none') continue; // AUDIT_ONLY=<route names> checks only those routes; =none checks only the extra states
    // extra states: Agent panel, adaptation "start" button, voice assistant, new-project dialog
    await visit(lang, 'canvas-agent', `/projects/${project.id}/canvas/${canvas.id}`, async () => { await click(lang === 'zh-CN' ? 'Agent' : 'Agent'); });
    await visit(lang, 'remake-story', '/remake', async () => { await click(lang === 'zh-CN' ? '故事' : 'Story'); });
    await visit(lang, 'voice-expanded', '/', async () => { await click(lang === 'zh-CN' ? '展开' : 'Expand'); await wait(1500); });
    // Agent (home composer): type an idea and send it; Rainbow text AI is not connected yet, so a plain message is expected.
    await visit(lang, 'home-agent-send', '/', async () => {
      await send('Page.reload'); await wait(2500);
      await evaluate(`document.querySelector('[data-testid="home-composer-input"]')?.focus()`);
      await send('Input.insertText', { text: lang === 'zh-CN' ? '帮我做一个雨夜短剧' : 'Make a rainy-night short drama' });
      // The round arrow button is the last button in the composer box: press it with a real mouse click.
      const pt = await evaluate(`(()=>{let el=document.querySelector('[data-testid="home-composer-input"]');for(let i=0;i<8&&el;i++){el=el.parentElement;const bs=[...el.querySelectorAll('button')].filter(b=>b.getBoundingClientRect().width>0);if(bs.length>=4){const r=bs[bs.length-1].getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}}}return null})()`);
      if (pt) for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      await wait(5000);
    });
  }
} finally {
  writeFileSync(path.join(outDir, 'audit-result.json'), JSON.stringify({ pages, hits, requestHosts: [...hosts].sort(), outsideRequests: outside }, null, 1));
  console.log(JSON.stringify({ pages: pages.length, hits: hits.length, requestHosts: [...hosts].sort() }, null, 1));
  browser.kill(); await studio.close?.(); await backend.close(); process.exit(0);
}
