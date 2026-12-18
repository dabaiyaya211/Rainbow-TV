import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCodexTurnAdapter, type ProviderAdapterCallbacks } from '../server/agents/adapters.ts';
import { classifyAgentErrorCode } from '../shared/agent-utils.ts';

test('OPEND-7142: Codex login failures are distinct from generic CLI failures', {
  skip: process.platform === 'win32',
}, async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'otv-auth-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'codex');
  const run = async (mode: string) => {
    await writeFile(bin, `#!/usr/bin/env node
const mode = '${mode}';
const emit = data => console.log(JSON.stringify(data));
if (process.argv[2] === 'exec') {
  if (mode === 'stderr') console.error('Not logged in');
  if (mode === 'stdout' || mode === 'zero')
    emit({type:'turn.failed',error:{message:'Not logged in: private diagnostic'}});
  if (['Authentication failed', 'Invalid credentials', '401'].includes(mode))
    emit({type:'turn.failed',error:{message:mode}});
  if (mode === 'other') emit({type:'turn.failed',error:{message:'Network disconnected'}});
  if (mode === 'tool') emit({type:'item.completed',item:{type:'command_execution',aggregated_output:'Not logged in'}});
  process.exitCode = mode === 'zero' ? 0 : 1;
} else if (mode === 'server') {
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const {id,method}=JSON.parse(line);
    emit({id,result:method==='thread/start'?{thread:{id:'fake'}}:{turn:{id:'fake'}}});
    if (method==='turn/start') emit({method:'turn/completed',params:{turn:{status:'failed',error:{message:'Not logged in'}}}});
  });
} else process.exitCode = 1;
`, { mode: 0o700 });
    return runCodexTurnAdapter({
      cwd, bin, prompt: 'fixture', mode: 'canvas-only', permissionMode: 'on-request',
      callbacks: new Proxy({} as ProviderAdapterCallbacks, { get: () => async () => {} }),
      signal: AbortSignal.timeout(8000),
    });
  };
  for (const mode of ['server', 'stderr', 'stdout', 'zero', 'Authentication failed', 'Invalid credentials', '401', 'other', 'tool', 'exit']) {
    await assert.rejects(run(mode), (error: Error) => {
      assert.equal(classifyAgentErrorCode(error.message) === 'AUTH_ERROR',
        ['server', 'stderr', 'stdout', 'zero', 'Authentication failed', 'Invalid credentials', '401'].includes(mode), mode);
      assert.doesNotMatch(error.message, /private diagnostic/);
      return true;
    });
  }
});
