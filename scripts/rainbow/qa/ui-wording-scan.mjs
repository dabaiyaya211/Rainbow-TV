// Walks the main pages and every settings page of the running client (started with --remote-debugging-port=9444, logged in)
// and lists any OpenTV / OpenDesign wording (RAI-14 item 13). Usage: node ui-wording-scan.mjs <zh|en|label> [outDir]
// Sidebar/settings rows are clicked by position (they are the same in every language). Allowed: the About page's open-source notice.
// Visits the main pages and settings pages and lists any OpenTV / OpenDesign wording (RAI-14 item 4).
import fs from 'node:fs';
import path from 'node:path';
import { connect } from './cdp.mjs';
const [lang, outRoot = '.'] = process.argv.slice(2);
const outDir = path.join(outRoot, `scan-${lang}`);
const c = await connect();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = () => c.evaluate('document.body.innerText');
const mouse = async (x, y) => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
const shot = async (name) => { const r = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(outDir, name + '.png'), Buffer.from(r.data, 'base64')); };
fs.mkdirSync(outDir, { recursive: true });
const re = /OpenTV|OpenDesign|Open Design|open-design|opendesign|nexu/i;
const hits = []; const pages = [];
const times = []; const check = async (label) => { times.push(label + ' ' + new Date().toISOString()); const t = await text(); await shot(label); pages.push(label); for (const l of t.split('\n')) if (re.test(l)) hits.push(`${label}: ${l.trim().slice(0, 120)}`); };
const home = async () => { await mouse(26, 19); await sleep(1500); };
await home(); await check('home');
const nav = [69, 107, 145, 183, 221, 259, 297, 371, 409];
for (let i = 0; i < nav.length; i++) { await home(); await mouse(100, nav[i]); await sleep(1800); await check('nav' + String(i + 1).padStart(2, '0')); }
await home(); await mouse(26, 19);
// account menu -> settings
const p = await c.evaluate(`(()=>{const e=[...document.querySelectorAll('*')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&r.y>820&&r.x<210&&(e.innerText||'').includes('$')}).sort((a,b)=>a.innerText.length-b.innerText.length)[0];if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
if (p) { await mouse(p.x, p.y); await sleep(700); }
const set = await c.evaluate(`(()=>{const e=[...document.querySelectorAll('button,a,[role=menuitem],li,div,span')].filter(e=>{const r=e.getBoundingClientRect();const s=(e.innerText||'').trim();return r.width>0&&r.height>0&&(s==='设置'||s==='Settings')}).sort((a,b)=>a.innerText.length-b.innerText.length)[0];if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
if (set) { await mouse(set.x, set.y); await sleep(1500); }
const sp = [180, 214, 283, 317, 351, 385, 419, 487, 521, 555, 624, 658];
for (let i = 0; i < sp.length; i++) { await mouse(100, sp[i]); await sleep(1200); await check('settings' + String(i + 1).padStart(2, '0')); }
console.log(times.join('\n')); console.log(JSON.stringify({ lang, pages: pages.length, settingsOpened: !!set, hits: [...new Set(hits)] }, null, 1));
c.close(); process.exit(0);
