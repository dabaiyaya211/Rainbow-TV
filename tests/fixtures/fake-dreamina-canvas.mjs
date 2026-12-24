#!/usr/bin/env node
// Test stand-in for the official Jimeng "全能画布 CLI" (`dreamina-canvas`). Used ONLY by tests (RAI-34).
// It never contacts any network and holds no account. State lives in the folder named by
// ../fake-state next to the folder it is installed in: scenario.json (what to simulate) and calls.log (one JSON line per run).
// It answers in the same one-line JSON envelope the real tool uses (schemaVersion 2, ok, data | error).
// The tests run it through DREAMINA_CANVAS_BIN; the app starts `.mjs` files with Node, so it works on Windows too.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const dir = path.join(import.meta.dirname, '..', 'fake-state');
mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'scenario.json');
const read = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
const scenario = read();
const save = (patch) => writeFileSync(file, JSON.stringify({ ...read(), ...patch }));
const args = process.argv.slice(2);
appendFileSync(path.join(dir, 'calls.log'), `${JSON.stringify(args)}\n`);
const words = args.filter((a) => !a.startsWith('--'));
const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3); };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const out = (data, code = 0) => { console.log(JSON.stringify({ schemaVersion: '2', ok: true, data, meta: { invocationId: 'fake' } })); process.exit(code); };
const fail = (code, message, extra = {}, exit = 1) => {
  console.log(JSON.stringify({ schemaVersion: '2', ok: false, error: { code, message, ...extra.error }, ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'error')), meta: { invocationId: 'fake' } }));
  process.exit(exit);
};
const [a, b, c] = words;

if (scenario.broken) { console.error('internal panic: something exploded at /secret/path'); process.exit(3); }
if (a === 'version') out({ version: scenario.version ?? '1.6.0' });

if (a === 'auth' && b === 'status') out({ loggedIn: scenario.loggedIn === true, profile: 'default' });
if (a === 'auth' && b === 'login') {
  if (scenario.loginAnswer === 'error') fail(1, 'boom');
  if (scenario.loggedIn || scenario.loginAnswer === 'reused') out({ status: 'reused' });
  const url = scenario.loginAnswer === 'unsafe'
    ? 'https://evil.example.com/ai-tool/cli-auth?user_code=FAKE'
    : 'https://jimeng.jianying.com/ai-tool/cli-auth?cli_name=canvas_cli&user_code=FAKE-1234';
  out({ status: 'authorization_required', challenge: { deviceCode: 'fake-device-code', userCode: 'FAKE-1234', verificationUri: url, verificationUriComplete: url, pollSeconds: 1, expiresAt: '2099-01-01T00:00:00Z' } });
}
if (a === 'auth' && b === 'wait') {
  const outcome = scenario.waitOutcome ?? 'success';
  const n = (read().waitCalls ?? 0) + 1;
  save({ waitCalls: n });
  if (outcome === 'hang') setInterval(() => {}, 1000);
  else if (outcome === 'budget' && n <= (scenario.budgetRounds ?? 1)) fail(40011, 'wait budget used up');
  else if (outcome === 'denied') fail(40013, 'The user denied the authorization.');
  else if (outcome === 'expired') fail(40014, 'This device authorization has expired.');
  else if (outcome === 'error') fail(1, 'boom');
  else setTimeout(() => { save({ loggedIn: true }); out({ status: 'logged_in' }); }, 150);
} else if (a === 'auth' && b === 'logout') {
  save({ loggedIn: false });
  out({ loggedOut: true });
} else if (a === 'update') {
  if (flag('check') !== undefined || args.includes('--check')) {
    const cur = scenario.version ?? '1.6.0';
    if (scenario.updateCheckError) fail(1, 'cannot reach the update server');
    out({ currentVersion: cur, latestVersion: scenario.latest ?? cur, updateAvailable: (scenario.latest ?? cur) !== cur });
  }
  if (scenario.updateError) fail(1, 'update failed');
  save({ version: scenario.latest ?? scenario.version ?? '1.6.0' });
  out({ currentVersion: scenario.version ?? '1.6.0', installedVersion: scenario.latest ?? '1.6.0' });
} else if (!scenario.loggedIn) {
  fail(3, 'Authentication is required.');
} else if (a === 'auth' && b === 'account') {
  if (scenario.accountError) fail(1, 'account service down');
  out({ displayName: scenario.name ?? '测试用户', isVip: scenario.vip ?? true, vipLevel: 'standard', credits: { available: String(scenario.credit ?? 100) }, userId: 1 });
} else if (a === 'model' && b === 'ls') {
  const type = flag('type');
  if (scenario.modelsError) fail(1, 'no models');
  const items = (scenario.models ?? [
    { type: 'image', model: 'seedream_5.5', displayName: 'Seedream 5.5', modes: [{ mode: 't2i' }] },
    { type: 'video', model: 'seedance_2.5', displayName: 'Seedance 2.5', modes: [{ mode: 't2v' }, { mode: 'first_last_frame' }] },
  ]).filter((m) => m.type === type);
  out({ items });
} else if (a === 'canvas' && b === 'create') {
  out({ project: { projectId: '11111111-2222-3333-4444-555555555555', name: c ?? 'x', webUrl: 'https://jimeng.jianying.com/ai-tool/canvas/x' }, current: false });
} else if (a === 'resource' && b === 'upload') {
  out({ resourceId: `res-upload-${(read().uploads ?? 0) + 1}`, ...(save({ uploads: (read().uploads ?? 0) + 1 }), {}) });
} else if (a === 'node' && b === 'create') {
  if (scenario.generateError) fail(1, scenario.generateError);
  const ceiling = Number(flag('credit-ceiling'));
  if ((scenario.quote ?? 10) > ceiling) fail(40018, 'This operation does not have the required approval.', { creditConfirmation: { reason: 'unconfirmed', minimumCreditCeiling: scenario.quote } }, 10);
  save({ polls: 0 });
  out({ node: { nodeId: 'node_1' }, submission: { submitId: 'fake-submit-1', state: 'queued', resources: [] } });
} else if (a === 'operation' && b === 'wait') {
  const polls = (read().polls ?? 0) + 1;
  save({ polls });
  if (polls <= (scenario.pollsBeforeDone ?? 1)) out({ operationRef: 'op', state: 'running', resources: [] });
  if (scenario.resultFail) out({ operationRef: 'op', state: 'failed', resources: [], submissionError: { code: 1, message: scenario.resultFail } });
  out({ operationRef: 'op', state: 'succeeded', resources: scenario.emptyResult ? [] : [{ resourceId: 'res-out-1', state: 'succeeded' }] });
} else if (a === 'resource' && b === 'download') {
  const target = flag('output');
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, scenario.video ? Buffer.from('fake-mp4') : png);
  // RAI-46: simulate a tool that reports a path other than the one it was asked to write to.
  let reported = target;
  if (scenario.reportPath === 'outside') reported = scenario.outsideFile;
  else if (scenario.reportPath === 'dotdot') reported = path.join(path.dirname(target), '..', path.basename(scenario.outsideFile));
  else if (scenario.reportPath === 'link') { rmSync(target); symlinkSync(scenario.outsideFile, target); }
  out({ resourceId: c, path: reported, size: 8 });
} else {
  fail(2, `unknown command ${words.join(' ')}`, {}, 2);
}
