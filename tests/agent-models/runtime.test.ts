import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { hash } from '../../server/agent-models/engine/io.ts';
import { enable, preview, restore } from '../../server/agent-models/engine/index.ts';
import { fingerprint } from '../../server/agent-models/engine/patch.ts';
import { buildLocalCliInvocation, readSwitchedAgentModel } from '../../server/agents/runtime.ts';

const mcpUrl = 'http://127.0.0.1:41730/mcp';
const model = 'provider/go-model';

async function fixture(t: TestContext) {
  const home = await mkdtemp(path.join(tmpdir(), 'opentv-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, '.rainbowtv', 'agent-models', 'state.json');
  await mkdir(path.dirname(file), { recursive: true });
  const invoke = async (agentId: string, modelId = 'local', mode: 'auto' | 'plan' = 'auto') =>
    buildLocalCliInvocation({
      agentId, modelId, mode,
      switchedModel: await readSwitchedAgentModel(agentId, home),
      agentInfo: { models: ['fallback', 'local'] },
      instructions: 'instructions',
      latestUserMsg: 'hello',
      projectRootDir: home,
      mcpUrl,
      baseEnv: {},
    });
  return { home, file, invoke };
}

for (const agentId of ['codex', 'claude', 'agy', 'antigravity']) {
  test(`${agentId} follows the switched config and preserves session MCP and plan mode`, async (t) => {
    const { home, file, invoke } = await fixture(t);
    const flag = agentId === 'codex' ? '-m' : '--model';
    const original = await invoke(agentId);
    const index = original.args.indexOf(flag);
    assert.ok(index >= 0);
    assert.equal(original.args[index + 1], 'local');

    const id = agentId === 'agy' ? 'antigravity' : agentId;
    const config = path.join(home, 'settings.json');
    await writeFile(config, JSON.stringify({ model }));
    const fields = [{ path: ['model'], written: fingerprint(model), existed: false,
      createdParents: [], time: new Date().toISOString() }];
    const switched = { model, files: [{ file: config, format: 'json', fields, written: hash(JSON.stringify({ model })) }] };
    const state = JSON.stringify({ version: 1, agents: { [id]: switched } });
    await writeFile(file, state);
    assert.equal(await readSwitchedAgentModel(agentId, home), switched.model);
    const configured = await invoke(agentId);
    const expectedArgs = original.args.slice();
    expectedArgs.splice(index, 2);
    assert.deepEqual(configured, { ...original, args: expectedArgs });
    assert.deepEqual(await invoke(agentId, switched.model), configured);
    assert.equal(configured.env.OPENTV_MCP_URL, mcpUrl);

    const plan = await invoke(agentId, 'local', 'plan');
    assert.ok(!plan.args.includes(flag));
    assert.ok(!plan.args.join(' ').includes(mcpUrl));
    assert.equal(plan.requiresAgyMcpPlugin, false);
    if (agentId === 'codex') {
      assert.ok(configured.args.includes(`mcp_servers.opentv_session.url=${JSON.stringify(mcpUrl)}`));
      assert.equal(configured.args.at(-1), '-');
    } else if (agentId === 'claude') {
      const config = configured.args[configured.args.indexOf('--mcp-config') + 1];
      assert.equal(JSON.parse(config).mcpServers.opentv.url, mcpUrl);
    } else {
      assert.equal(configured.requiresAgyMcpPlugin, true);
    }

    if (id === 'antigravity') {
      const settings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
      await mkdir(path.dirname(settings), { recursive: true });
      await writeFile(settings, '\uFEFF{"modelProvider":"gemini"}');
      assert.equal(await readSwitchedAgentModel(agentId, home), undefined);
      assert.deepEqual(await invoke(agentId), original);
      await writeFile(settings, '{}');
      assert.deepEqual(await invoke(agentId), configured);
    }
    assert.equal(await readFile(file, 'utf8'), state);
    await writeFile(file, JSON.stringify({ version: 1, agents: { [id]: switched }, pending: [{ file: config }] }));
    assert.deepEqual(await invoke(agentId), original);
    await writeFile(file, JSON.stringify({ agents: { [id]: switched } }));
    assert.deepEqual(await invoke(agentId), configured);
    for (const version of [null, 0, 2, '1']) {
      await writeFile(file, JSON.stringify({ version, agents: { [id]: switched } }));
      assert.deepEqual(await invoke(agentId), original);
    }
    await writeFile(file, state);
    await writeFile(config, '{}');
    assert.deepEqual(await invoke(agentId), original);
    await writeFile(file, JSON.stringify({ agents: {} }));
    assert.deepEqual(await invoke(agentId), original);
  });
}

test('unrelated, pending and invalid state preserve model validation and Codex fallback', async (t) => {
  const { file, invoke } = await fixture(t);
  for (const state of [
    '{', 'null', '[]',
    JSON.stringify({ agents: { codex: null } }),
    JSON.stringify({ agents: { codex: { model, files: null } } }),
    JSON.stringify({ agents: { codex: { model, files: [] } } }),
    JSON.stringify({ agents: { codex: { model, files: [{ fields: [] }] } } }),
    JSON.stringify({ agents: { codex: { model: 123, fields: [] } } }),
    JSON.stringify({ agents: { opencode: { model } }, pending: [{ file: 'config.toml' }] }),
  ]) {
    await writeFile(file, state);
    for (const model of ['default', 'other/model', 'unknown']) {
      assert.deepEqual((await invoke('codex', model)).args.slice(-3), ['-m', 'fallback', '-']);
      assert.ok(!(await invoke('claude', model)).args.includes('--model'));
      assert.ok(!(await invoke('agy', model)).args.includes('--model'));
    }
  }
});

test('partially restored configuration does not suppress local CLI model arguments', async t => {
  const { home, invoke } = await fixture(t);
  const file = path.join(home, 'settings.json');
  const original = await invoke('codex');
  const plan = async () => [{ file, format: 'json' as const, edits: [
    { path: ['model'], value: model }, { path: ['provider'], value: 'go' },
  ] }];
  const { signature } = await preview(home, 'codex', plan, 'fixture');
  await enable(home, 'codex', '  ' + model + '  ', plan, 'fixture', signature, async () => true);
  assert.equal(await readSwitchedAgentModel('codex', home), model);
  await writeFile(file, JSON.stringify({ model, provider: 'manual' }));
  assert.equal((await restore(home, 'codex')).length, 1);
  assert.deepEqual(await invoke('codex'), original);
  await writeFile(file, JSON.stringify({ provider: 'go' }));
  assert.deepEqual(await invoke('codex'), original);
});
