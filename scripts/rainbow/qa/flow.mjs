// Scripted pieces of the RAI-19 walk-through. Usage: node flow.mjs <step> [shotsDir]
//   wrong   : type a wrong account, submit, screenshot the Chinese error
//   login   : log in with RTV_QA_USER / RTV_QA_PASSWORD (test account of the test backend), screenshot
//   text    : print visible page text
import fs from 'node:fs';
import { connect } from './cdp.mjs';
const [step, shots = 'C:\\work\\qa\\shots'] = process.argv.slice(2);
const c = await connect();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (name) => { const r = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(`${shots}\\${name}.png`, Buffer.from(r.data, 'base64')); console.log('saved', name); };
const fill = (sel, v) => c.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(v)});el.dispatchEvent(new Event('input',{bubbles:true}));return 'ok'})()`);
const submit = () => c.evaluate(`document.querySelector('button[type=submit]').click()`);
const text = () => c.evaluate('document.body.innerText');
if (step === 'wrong') {
  await fill('input[name=username]', 'no-such-user'); await fill('input[name=password]', 'wrong-password-123'); await submit(); await sleep(3000);
  console.log(await text()); await shot('02-wrong-account');
} else if (step === 'login') {
  await fill('input[name=username]', process.env.RTV_QA_USER); await fill('input[name=password]', process.env.RTV_QA_PASSWORD); await submit(); await sleep(6000);
  console.log((await text()).slice(0, 600)); await shot('03-logged-in');
} else if (step === 'text') console.log(await text());
else if (step === 'shot') await shot(process.argv[4]);
else if (step === 'eval') console.log(JSON.stringify(await c.evaluate(fs.readFileSync(process.argv[4], 'utf8'))));
else if (step === 'click') { console.log(await c.evaluate(`(()=>{const t=${JSON.stringify(process.argv[4])};const e=[...document.querySelectorAll('button,a,[role=button],[role=tab],[role=menuitem],li,div,span')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&(e.innerText||'').trim().includes(t)}).sort((a,b)=>a.innerText.length-b.innerText.length)[0];if(!e)return 'NOT_FOUND';e.click();return 'CLICKED'})()`)); }
else if (step === 'seq') { // seq <shots> "text1" "text2" ... : click each visible text in turn (for menus)
  for (const t of process.argv.slice(4)) { console.log(t, await c.evaluate(`(()=>{const t=${JSON.stringify(t)};const e=[...document.querySelectorAll('button,a,[role=button],[role=tab],[role=menuitem],li,div,span')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&(e.innerText||'').trim().includes(t)}).sort((a,b)=>a.innerText.length-b.innerText.length)[0];if(!e)return 'NOT_FOUND';e.click();return 'CLICKED'})()`)); await sleep(1200); }
}
else if (step === 'tap') { // tap <shots> "text" ... : real mouse click at the centre of the element (works where .click() does not)
  for (const t of process.argv.slice(4)) {
    const pos = await c.evaluate(`(()=>{const t=${JSON.stringify(t)};const e=[...document.querySelectorAll('button,a,[role=button],[role=tab],[role=menuitem],li,div,span')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&(e.innerText||'').trim().includes(t)}).sort((a,b)=>a.innerText.length-b.innerText.length)[0];if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    console.log(t, pos ? 'TAP' : 'NOT_FOUND'); if (!pos) continue;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    await sleep(1200);
  }
}
else if (step === 'type') { // type <shots> "placeholder text to click" "text to type"
  const t = process.argv[4];
  const pos = await c.evaluate(`(()=>{const t=${JSON.stringify(t)};const e=[...document.querySelectorAll('textarea,[contenteditable],input,div,p,span')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&((e.innerText||'').trim().includes(t)||(e.getAttribute('placeholder')||'').includes(t)||(e.getAttribute('data-placeholder')||'').includes(t))}).sort((a,b)=>(a.innerText||'').length-(b.innerText||'').length)[0];if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  console.log(pos ? 'FOUND' : 'NOT_FOUND');
  if (pos) { for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: pos.x, y: pos.y, button: 'left', clickCount: 1 }); await sleep(500); await c.send('Input.insertText', { text: process.argv[5] }); }
}
else if (step === 'upload') { // upload <shots> <file> : put a local file into the first <input type=file>
  await c.send('DOM.enable'); const { root } = await c.send('DOM.getDocument', { depth: -1 });
  const { nodeIds } = await c.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'input[type=file]' });
  console.log('file inputs:', nodeIds.length);
  if (nodeIds.length) await c.send('DOM.setFileInputFiles', { nodeId: nodeIds[0], files: [process.argv[4]] });
}
else if (step === 'chooser') { // chooser <shots> "button text" <file> : click a button that opens the file dialog and answer the dialog with <file>
  await c.send('Page.enable'); await c.send('Page.setInterceptFileChooserDialog', { enabled: true });
  const opened = new Promise((res) => { c.on('Page.fileChooserOpened', res); });
  const pos = await c.evaluate(`(()=>{const t=${JSON.stringify(process.argv[4])};const e=[...document.querySelectorAll('button,[role=button],div,span')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&(e.innerText||'').trim()===t}).sort((a,b)=>a.innerText.length-b.innerText.length)[0];if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  console.log(pos ? 'FOUND' : 'NOT_FOUND');
  if (pos) { for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    const ev = await Promise.race([opened, sleep(5000).then(() => null)]); console.log(ev ? 'chooser opened' : 'no chooser');
    if (ev) await c.send('DOM.setFileInputFiles', { backendNodeId: ev.backendNodeId, files: [process.argv[5]] }); }
}
else if (step === 'key') { // key <shots> Delete|Enter|Escape
  const k = process.argv[4]; const code = { Delete: 46, Enter: 13, Escape: 27 }[k];
  for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: code });
}
else if (step === 'xy') { // xy <shots> x y : mouse click at viewport coordinates
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: Number(process.argv[4]), y: Number(process.argv[5]), button: 'left', clickCount: 1 });
}
c.close();
