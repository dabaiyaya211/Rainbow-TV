// One-shot walk-through of the customer flow against the packaged client (RAI-19). Writes shots + results.json.
//   RTV_QA_USER=... RTV_QA_PASSWORD=... node full-flow.mjs <shotsDir> <projectsDir> [--port 9444]
// Needs the client started by qa-windows.ps1 -Action Start, and the test backend (mock upstream!) running.
// It only ever uses the TEST account of the test backend; never run it against a backend wired to a real supplier.
import fs from 'node:fs';
import path from 'node:path';
import { connect } from './cdp.mjs';

const [shots, projectsDir] = process.argv.slice(2);
const c = await connect();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const text = () => c.evaluate('document.body.innerText');
const shot = async (name) => { const r = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from(r.data, 'base64')); };
const record = (step, ok, detail = '') => { results.push({ step, ok, detail }); console.log(ok ? 'PASS' : 'FAIL', step, detail); };
const centre = (t, exact = false) => c.evaluate(`(()=>{const t=${JSON.stringify(t)};const x=${exact};const e=[...document.querySelectorAll('button,a,[role=button],[role=tab],[role=menuitem],li,div,span')].filter(e=>{const r=e.getBoundingClientRect();const s=(e.innerText||'').trim();return r.width>0&&r.height>0&&(x?s===t:s.includes(t))}).sort((a,b)=>a.innerText.length-b.innerText.length)[0];if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
const mouse = async ({ x, y }) => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
const tap = async (t, exact = false, wait = 1200) => { const p = await centre(t, exact); if (!p) throw new Error('not found: ' + t); await mouse(p); await sleep(wait); };
const waitText = async (t, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if ((await text()).includes(t)) return true; await sleep(500); } return false; };
const fill = (sel, v) => c.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(v)});el.dispatchEvent(new Event('input',{bubbles:true}));return 'ok'})()`);
const submit = () => c.evaluate(`document.querySelector('button[type=submit]').click()`);
const balance = async () => { const m = (await text()).match(/\$\s?(\d+\.\d+)/); return m ? Number(m[1]) : null; };
const home = async () => { await mouse({ x: 26, y: 19 }); await sleep(1500); };
const openSettings = async () => { await home(); await tap('Rainbow 账户', false, 600); await tap('设置', true); };

try {
  // 1 first launch
  const t0 = await text();
  await shot('01-first-launch-login');
  record('1 首次启动显示登录页', t0.includes('登录') && t0.includes('账号') && t0.includes('密码') && !/安装 vela/i.test(t0));

  // 2 wrong account
  await fill('input[name=username]', 'no-such-user'); await fill('input[name=password]', 'wrong-password-123'); await submit();
  const gotErr = await waitText('账号或密码错误', 8000); await shot('02-wrong-account');
  record('2 错误账号显示中文提示', gotErr, gotErr ? '账号或密码错误，或账号已停用。' : (await text()).slice(0, 200));

  // 3 login + balance
  await fill('input[name=username]', process.env.RTV_QA_USER); await fill('input[name=password]', process.env.RTV_QA_PASSWORD); await submit();
  const inApp = await waitText('云端余额', 20000); await sleep(1500); await shot('03-logged-in-balance');
  const before = await balance();
  record('3 登录后显示余额', inApp && before !== null, `余额 $${before}`);

  // 4 settings: look for third-party key entries on every settings page
  await openSettings(); await shot('04-settings-account');
  const pages = ['账号', '订阅与用量', '本地视频 H3', 'OpenSkydive', '默认 Agent 与模型', '本机 Agent', 'MCP · 连接 Agent', '通用', '外观', '隐私与数据', '帮助', '关于与更新'];
  const hits = [], entries = []; let i = 0;
  for (const p of pages) {
    try { await tap(p, true, 900); } catch { continue; }
    const t = await text(); i++; await shot(`04-settings-${String(i).padStart(2, '0')}-${p.replace(/[^\w一-龥]+/g, '_')}`);
    const ui = await c.evaluate(`[...document.querySelectorAll('button,a,input,[role=button],[role=tab],[role=menuitem]')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0}).map(e=>(e.innerText||e.placeholder||e.getAttribute('aria-label')||'').trim()).filter(Boolean)`);
    for (const u of ui) if (/API Key|API 密钥|自带 Key|密钥|供应商/i.test(u)) entries.push(`${p}: 按钮/入口「${u.slice(0, 40)}」`);
    for (const m of t.matchAll(/[^\n]*(API Key|API 密钥|自带 Key|BYOK|OpenDesign|OpenTV)[^\n]*/gi)) hits.push(`${p}: ${m[0].trim().slice(0, 80)}`);
  }
  record('4 设置里看不到第三方密钥入口（按钮/输入框）', entries.length === 0, entries.length ? '仍出现：' + [...new Set(entries)].join(' | ') : '');
  const copy = hits.filter((h) => /API Key|API 密钥|自带 Key|BYOK|OpenDesign/i.test(h));
  record('4b 设置页文案里没有 OpenDesign / BYOK / API Key 字样（品牌与文案，M1-A/RAI-17/RAI-14 范围，仅记录）', copy.length === 0, [...new Set(copy)].join(' | '));

  // 5 generate once on the mock upstream
  await tap('返回', true); await sleep(800);
  await tap('新建画布创作'); await waitText('生成视频', 10000);
  await tap('生成视频'); await sleep(1500);
  const ph = await c.evaluate(`(()=>{const e=[...document.querySelectorAll('[contenteditable],textarea')].find(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0});if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  if (!ph) throw new Error('prompt box not found');
  await mouse(ph); await sleep(400); await c.send('Input.insertText', { text: '一只彩虹色的小猫在雨后的街道上奔跑（QA 模拟上游测试）' });
  // attach a local reference image through the file dialog
  await c.send('Page.enable'); await c.send('Page.setInterceptFileChooserDialog', { enabled: true });
  const opened = new Promise((res) => c.on('Page.fileChooserOpened', res));
  await tap('上传', true, 100);
  const ev = await Promise.race([opened, sleep(5000).then(() => null)]);
  if (ev) await c.send('DOM.setFileInputFiles', { backendNodeId: ev.backendNodeId, files: [process.env.RTV_QA_REF_IMAGE] });
  await sleep(2500); await shot('05a-video-node-prompt-reference');
  await tap('生成', true, 4000); await shot('05b-queued');
  const started = (await text()).match(/排队|生成中|任务运行中/) !== null;
  const mp4s = []; const walk = (d) => { for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) { const f = path.join(d, e.name); e.isDirectory() ? walk(f) : /\.mp4$/.test(f) && mp4s.push(f); } };
  let done = false; const end = Date.now() + 240000;
  while (Date.now() < end) { mp4s.length = 0; walk(projectsDir); if (mp4s.length) { done = true; break; } await sleep(3000); }
  await sleep(4000); await shot('05c-generated');
  const after = await balance(); done = done && after !== null && before !== null && after < before - 0.01;
  record('5 模拟上游生成一次并存回本机', started && done && mp4s.length > 0, `余额 $${before} → $${after}；成片 ${mp4s.map((f) => path.basename(f) + ' ' + fs.statSync(f).size + ' 字节').join('; ') || '未找到'}`);

  // 6 logout
  await openSettings(); await tap('账号', true, 900); await tap('退出登录', true, 2500); await sleep(1500);
  const lt = await text(); await shot('06-after-logout');
  record('6 退出登录回到登录页', lt.includes('登录') && lt.includes('密码') && !lt.includes('云端余额'));
} catch (e) { record('流程异常中断', false, String(e.message ?? e)); await shot('99-error').catch(() => {}); }
fs.writeFileSync(path.join(shots, 'results.json'), JSON.stringify(results, null, 2));
c.close();
process.exit(results.every((r) => r.ok) ? 0 : 1);
