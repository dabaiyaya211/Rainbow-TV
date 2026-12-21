// "Close in the middle of a generation, reopen, it picks up again" check (RAI-14). Two phases around a restart.
//   phase 1:  RTV_QA_USER=... RTV_QA_PASSWORD=... RTV_QA_REF_IMAGE=<local png> node resume-flow.mjs start <shotsDir> [--port 9444]
//             logs in (if needed), starts ONE generation on the MOCK upstream, waits until it shows as queued, prints the balance.
//             -> now close the client the hard way (qa-windows.ps1 -Action Stop, or end the task) and start it again
//                with the SAME -RunDir (same data folders).
//   phase 2:  node resume-flow.mjs resume <shotsDir> <projectsDir> <balanceBefore> [--port 9444]
//             checks that the account is still signed in, the queued job comes back, the finished video lands in the
//             project folder, and the balance dropped by exactly ONE job (no double charge).
// Only for the test backend with the mock upstream: it really presses "generate".
import fs from 'node:fs';
import path from 'node:path';
import { connect } from './cdp.mjs';

const [phase, shots, ...rest] = process.argv.slice(2);
const c = await connect();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = () => c.evaluate('document.body.innerText');
const shot = async (name) => { const r = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from(r.data, 'base64')); };
const centre = (t, exact = false) => c.evaluate(`(()=>{const t=${JSON.stringify(t)};const x=${exact};const e=[...document.querySelectorAll('button,a,[role=button],[role=tab],[role=menuitem],li,div,span')].filter(e=>{const r=e.getBoundingClientRect();const s=(e.innerText||'').trim();return r.width>0&&r.height>0&&(x?s===t:s.includes(t))}).sort((a,b)=>a.innerText.length-b.innerText.length)[0];if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
const mouse = async ({ x, y }) => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
const tap = async (t, exact = false, wait = 1200) => { const p = await centre(t, exact); if (!p) throw new Error('not found: ' + t); await mouse(p); await sleep(wait); };
const waitText = async (t, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if ((await text()).includes(t)) return true; await sleep(500); } return false; };
const fill = (sel, v) => c.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(v)});el.dispatchEvent(new Event('input',{bubbles:true}));return 'ok'})()`);
const submit = () => c.evaluate(`document.querySelector('button[type=submit]').click()`);
const balance = async () => { const m = (await text()).match(/云端余额[^$\d]*\$\s?(\d+\.\d+)/); return m ? Number(m[1]) : null; };
const goHome = async () => { await mouse({ x: 26, y: 19 }); await sleep(1500); };
const mp4s = (d) => { const out = []; const walk = (p) => { for (const e of fs.existsSync(p) ? fs.readdirSync(p, { withFileTypes: true }) : []) { const f = path.join(p, e.name); e.isDirectory() ? walk(f) : /\.mp4$/.test(f) && out.push(f); } }; walk(d); return out; };

try {
  if (phase === 'start') {
    if (!(await text()).includes('云端余额')) {
      await fill('input[name=username]', process.env.RTV_QA_USER); await fill('input[name=password]', process.env.RTV_QA_PASSWORD); await submit();
      if (!(await waitText('云端余额', 20000))) throw new Error('login did not reach the main screen');
    }
    await sleep(1500);
    const before = await balance();
    await tap('新建画布创作'); await waitText('生成视频', 10000);
    await tap('生成视频'); await sleep(1500);
    const ph = await c.evaluate(`(()=>{const e=[...document.querySelectorAll('[contenteditable],textarea')].find(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0});if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    if (!ph) throw new Error('prompt box not found');
    await mouse(ph); await sleep(400); await c.send('Input.insertText', { text: '一只彩虹色的小猫在雨后的街道上奔跑（QA 恢复测试，模拟上游）' });
    // attach a local reference image through the file dialog (the "first frame" mode needs one)
    await c.send('Page.enable'); await c.send('Page.setInterceptFileChooserDialog', { enabled: true });
    const opened = new Promise((res) => c.on('Page.fileChooserOpened', res));
    await tap('上传', true, 100);
    const ev = await Promise.race([opened, sleep(5000).then(() => null)]);
    if (ev) await c.send('DOM.setFileInputFiles', { backendNodeId: ev.backendNodeId, files: [process.env.RTV_QA_REF_IMAGE] });
    await sleep(2500);
    await tap('生成', true, 3000);
    const queued = await waitText('排队', 15000);
    await shot('R1-queued-before-close');
    console.log(JSON.stringify({ phase: 'start', balanceBefore: before, queued }));
  } else if (phase === 'resume') {
    const [projectsDir, balanceBefore] = rest;
    const t0 = await text(); await shot('R2-after-reopen');
    const signedIn = t0.includes('云端余额'); console.log('signedIn', signedIn);
    const end = Date.now() + 360000; let files = [];
    while (Date.now() < end) { files = mp4s(projectsDir); if (files.length) break; await sleep(4000); }
    await sleep(5000); await goHome(); await shot('R3-finished-after-reopen');
    const after = await balance();
    console.log(JSON.stringify({ phase: 'resume', signedIn, videos: files.map((f) => `${path.basename(f)} ${fs.statSync(f).size}B`), balanceBefore: Number(balanceBefore), balanceAfter: after, charged: Number(balanceBefore) - after }));
  }
} catch (e) { console.log('ERROR', String(e.message ?? e)); await shot('R99-error').catch(() => {}); process.exitCode = 1; }
c.close();
process.exit(process.exitCode ?? 0);
