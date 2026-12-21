#!/usr/bin/env node
// Test stand-in for the official Jimeng command-line tool (`dreamina`). Used ONLY by tests (RAI-30).
// It never contacts any network and holds no account. State lives in the folder named by
// DREAMINA_FAKE_DIR: scenario.json (what to simulate) and calls.log (one JSON line per run).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const dir = process.env.DREAMINA_FAKE_DIR;
if (!dir) { console.error('DREAMINA_FAKE_DIR missing'); process.exit(2); }
mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'scenario.json');
const scenario = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const save = (patch) => writeFileSync(file, JSON.stringify({ ...scenario, ...patch }));
const [cmd, ...rest] = process.argv.slice(2);
appendFileSync(path.join(dir, 'calls.log'), `${JSON.stringify([cmd, ...rest])}\n`);
const flag = (name) => rest.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const fail = (text, code = 1) => { console.error(text); process.exit(code); };

if (cmd === 'version') { console.log(scenario.version ?? 'dreamina 0.0.0-fake'); process.exit(0); }
if (scenario.broken) fail('internal panic: something exploded at /secret/path', 3);

if (cmd === 'login') {
  console.log('Open this page to sign in: https://jimeng.jianying.com/dreamina/cli/login?code=FAKE-1234');
  const outcome = scenario.loginOutcome ?? 'success';
  if (outcome === 'hang') setInterval(() => {}, 1000);
  else if (outcome === 'cancel') fail('oauth_denied: user cancelled');
  else if (outcome === 'timeout') fail('oauth_timeout');
  else if (outcome === 'error') fail('boom');
  else setTimeout(() => { save({ loggedIn: true }); process.exit(0); }, 150);
} else if (cmd === 'logout') {
  save({ loggedIn: false });
} else {
  if (!scenario.loggedIn) fail('not logged in, please run dreamina login');
  if (cmd === 'user_credit') {
    if (scenario.creditError) fail(scenario.creditError);
    console.log(scenario.creditText ?? JSON.stringify({ total_credit: scenario.credit ?? 100 }));
  } else if (['text2image', 'text2video', 'image2video', 'frames2video'].includes(cmd)) {
    if (scenario.generateError) fail(scenario.generateError);
    save({ polls: 0 });
    console.log(JSON.stringify({ submit_id: 'fake-submit-1', gen_status: 'querying' }));
  } else if (cmd === 'query_result') {
    const polls = (scenario.polls ?? 0) + 1;
    save({ polls });
    if (polls <= (scenario.pollsBeforeDone ?? 1)) { console.log(JSON.stringify({ gen_status: 'querying' })); process.exit(0); }
    if (scenario.resultFail) { console.log(JSON.stringify({ gen_status: 'fail', fail_reason: scenario.resultFail })); process.exit(0); }
    const out = flag('download_dir');
    mkdirSync(out, { recursive: true });
    if (!scenario.emptyResult) writeFileSync(path.join(out, scenario.video ? 'result.mp4' : 'result.png'), scenario.video ? Buffer.from('fake-mp4') : png);
    console.log(JSON.stringify({ gen_status: 'success', submit_id: 'fake-submit-1' }));
  } else fail(`unknown command ${cmd}`);
}
