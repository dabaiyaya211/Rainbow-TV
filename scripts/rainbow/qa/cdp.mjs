// Tiny Chrome-DevTools-protocol driver for the packaged client (started with --remote-debugging-port).
// Used by the RAI-19 QA run to take screenshots and to click/type, so every step is reproducible.
//
//   node cdp.mjs --port 9444 shot out.png
//   node cdp.mjs --port 9444 eval "document.title"
//   node cdp.mjs --port 9444 text                      (visible text of the page)
//   node cdp.mjs --port 9444 click "登录"               (click the first visible button/link/tab containing this text)
//   node cdp.mjs --port 9444 fill "input[type=password]" "secret"   (works with React-controlled inputs)
//   node cdp.mjs --port 9444 waittext "余额" 30000
//
// Pass --target <substring of page URL> to pick a page other than the first normal one.
import fs from 'node:fs';

const argv = process.argv.slice(2);
function take(flag, def) { const i = argv.indexOf(flag); if (i < 0) return def; const v = argv[i + 1]; argv.splice(i, 2); return v; }
const port = Number(take('--port', '9444'));
const targetSub = take('--target', '');

async function pickPage() {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const pages = list.filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
  const p = targetSub ? pages.find((t) => t.url.includes(targetSub)) : pages[0];
  if (!p) throw new Error('no page target; have: ' + list.map((t) => t.type + ' ' + t.url).join(' | '));
  return p;
}

export async function connect() {
  const page = await pickPage();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const waiting = new Map(); const listeners = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method && listeners.has(d.method)) listeners.get(d.method)(d.params); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const myId = ++id; waiting.set(myId, (d) => (d.error ? rej(new Error(JSON.stringify(d.error))) : res(d.result)));
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed');
    return r.result.value;
  };
  return { page, send, evaluate, on: (m, f) => listeners.set(m, f), close: () => ws.close() };
}

const clickByText = (text) => `(() => {
  const t = ${JSON.stringify(text)};
  const els = [...document.querySelectorAll('button,a,[role=button],[role=tab],[role=menuitem],label,li,div,span')];
  const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const hit = els.filter((e) => visible(e) && (e.innerText || '').trim().includes(t))
    .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length)[0];
  if (!hit) return 'NOT_FOUND';
  hit.click(); return 'CLICKED:' + (hit.innerText || '').trim().slice(0, 40);
})()`;

const fillExpr = (sel, value) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'NOT_FOUND';
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
  return 'FILLED';
})()`;

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}` || process.argv[1]?.endsWith('cdp.mjs')) {
  const [cmd, a, b] = argv;
  const c = await connect();
  try {
    if (cmd === 'shot') {
      const r = await c.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(a, Buffer.from(r.data, 'base64')); console.log('saved', a);
    } else if (cmd === 'eval') console.log(JSON.stringify(await c.evaluate(a)));
    else if (cmd === 'text') console.log(await c.evaluate('document.body.innerText'));
    else if (cmd === 'url') console.log(c.page.url);
    else if (cmd === 'click') console.log(await c.evaluate(clickByText(a)));
    else if (cmd === 'fill') console.log(await c.evaluate(fillExpr(a, b)));
    else if (cmd === 'waittext') {
      const end = Date.now() + Number(b ?? 15000); let ok = false;
      while (Date.now() < end) { if ((await c.evaluate('document.body.innerText')).includes(a)) { ok = true; break; } await new Promise((r) => setTimeout(r, 500)); }
      console.log(ok ? 'FOUND' : 'TIMEOUT'); if (!ok) process.exitCode = 2;
    } else { console.error('unknown command'); process.exitCode = 1; }
  } finally { c.close(); }
}
