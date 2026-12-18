import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { AgentRuntime } from '../server/agents/runtime.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { generateCompatibleText, testCompatibleConnection } from '../server/providers/compatible.ts';
import { createWorkflowProviderAdapter, loadLocalEnvOnce, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';

const endpoint = 'https://opencode.ai/inference/go/openai/v1';
const model = 'deepseek-v4.1-flash';
const header = 'x-opencode-session';

async function nativeFixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-go-'));
  const env = process.env;
  t.after(async () => {
    process.env = env;
    await rm(home, { recursive: true, force: true });
  });
  process.env = { HOME: home, USERPROFILE: home, AMR_HOME: home, OPENTV_TELEMETRY: '0', SystemRoot: env.SystemRoot };
  loadLocalEnvOnce(home);
  const providers = new ProviderService(path.join(home, 'config.json'));
  await providers.upsertProvider({ id: 'atlascloud', enabled: false });
  await providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await providers.upsertProvider({ id: 'custom', kind: 'openai-compatible', enabled: true, baseUrl: endpoint, apiKey: 'test' });
  const projectStore = new ProjectStore(path.join(home, 'projects'));
  const { project, canvas } = await projectStore.createProject({ name: 'Private project' });
  const executor = new WorkflowExecutor(projectStore, createWorkflowProviderAdapter(providers));
  const runtime = new AgentRuntime({ projectStore, providers, executor });
  const sessions: string[] = [];
  const catalogs: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const session = new Headers(init.headers).get(header);
    if (String(input) === `${endpoint}/models`) {
      catalogs.push(session);
      return Response.json({ data: [{ id: model }] });
    }
    assert.equal(String(input), `${endpoint}/chat/completions`);
    if (!session) return new Response('MissingSessionID', { status: 400 });
    sessions.push(session);
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, model);
    if (!body.stream) {
      const content = body.response_format?.type === 'json_object'
        ? JSON.stringify({ entities: [{ name: 'Go character', kind: 'character' }], shots: [{ title: 'Shot', scene: 'Go scene' }] })
        : 'Summary';
      return Response.json({ choices: [{ message: { content } }] });
    }
    const embedded = body.tools?.some((tool: { function: { name: string } }) => tool.function.name === 'opentv_get_canvas');
    const delta = body.messages.at(-1).role === 'tool'
      ? { content: 'Canvas read' }
      : { tool_calls: [{ index: 0, id: 'call1', type: 'function', function: { name: embedded ? 'opentv_get_canvas' : 'get_canvas', arguments: '{}' } }] };
    return new Response(`data: ${JSON.stringify({ id: 'reply', model, choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });

  return { projectStore, project, canvas, runtime, providers, sessions, catalogs, executor };
}

test('OpenCode Go lists models without a session and keeps native turns, tools and compaction in one session', async t => {
  const { projectStore, project, runtime, providers, sessions, catalogs } = await nativeFixture(t);
  assert.equal((await providers.listModels({ providerId: 'custom' }))[0].id, model);
  const first = await runtime.createSession(project.id, { id: 'private-session', modelId: model });
  const send = async (projectId: string, id: string) => {
    const result = await runtime.sendMessage(projectId, id, { content: 'Read canvas' });
    assert.equal(result.messages.at(-1)?.content, 'Canvas read');
    assert.equal(result.messages.at(-1)?.toolCalls?.[0].status, 'completed');
  };
  await send(project.id, first.id);
  await send(project.id, first.id);
  assert.equal((await runtime.compactSession(project.id, first.id))?.compactedSummary, 'Summary');
  assert.match(sessions[0], /^[a-f0-9]{64}$/);
  assert.deepEqual(sessions, Array(5).fill(sessions[0]));
  const second = await runtime.createSession(project.id, { modelId: model });
  await send(project.id, second.id);
  assert.notEqual(sessions[5], sessions[0]);
  assert.equal(sessions[6], sessions[5]);
  const other = await projectStore.createProject({ name: 'Other project' });
  await runtime.createSession(other.project.id, { id: first.id, modelId: model });
  await send(other.project.id, first.id);
  assert.notEqual(sessions[7], sessions[0]);
  assert.ok(catalogs.length > 0 && catalogs.every(value => value === null));
});

test('legacy OpenCode Go turns keep their original session scope', async t => {
  const { project, runtime, sessions } = await nativeFixture(t);
  process.env.OPENTV_PI_AGENT = '0';
  const session = await runtime.createSession(project.id, { modelId: model });
  await runtime.sendMessage(project.id, session.id, { content: 'Read canvas' });
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0], sessions[1]);
});

test('OpenCode Go keeps model calls inside native tools in the originating session only', async t => {
  const { projectStore, project, canvas, runtime, providers, sessions, executor } = await nativeFixture(t);
  await providers.updateUserSettings({ defaultModels: { text: model } });
  const session = await runtime.createSession(project.id, { modelId: model });
  await runtime.sendMessage(project.id, session.id, { content: 'Read canvas' });
  const original = sessions[0];
  sessions.length = 0;
  await runtime.executeNativeTool(session, 'extract_entities', { text: 'Story' });
  assert.equal((await projectStore.getProject(project.id)).entities?.[0].name, 'Go character');
  const nodes = [];
  for (const type of ['text', 'script', 'director'] as const) {
    const { node } = await projectStore.addNode(project.id, canvas.id, { type, data: { prompt: 'Scene', mode: 'llm' } });
    nodes.push(node.id);
  }
  await runtime.executeNativeTool(session, 'run_node', { nodeId: nodes[0] });
  await runtime.executeNativeTool(session, 'run_workflow', { nodeIds: nodes.slice(1) });
  assert.deepEqual(sessions, Array(4).fill(original));
  await executor.runNode(project.id, canvas.id, nodes[0]);
  assert.ok(sessions[4] && sessions[4] !== original);
});

test('only the exact HTTPS Go chat endpoint gets the reserved header and it cannot follow redirects', async t => {
  const requests: RequestInit[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: string | URL, init: RequestInit) => {
    requests.push(init);
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  });
  const options = {
    model, messages: [], conversationKey: 'private-session',
    headers: { 'X-OpenCode-Session': 'untrusted', 'X-Workspace': 'kept' },
  };
  await testCompatibleConnection({ baseUrl: endpoint });
  assert.equal(new Headers(requests.pop()?.headers).has(header), false);
  await assert.rejects(generateCompatibleText({ ...options, baseUrl: `${endpoint}#fragment` }), /Invalid text service/);
  assert.equal(requests.length, 0);
  for (const baseUrl of [
    'https://api.openai.com/v1', 'https://opencode.ai/zen/v1', `${endpoint}/extra`, `${endpoint}?query`,
    endpoint.replace('https:', 'http:'), endpoint.replace('.ai', '.ai:8443'),
    endpoint.replace('opencode.ai', 'sub.opencode.ai'), endpoint.replace('.ai', '.ai.example.org'),
    endpoint.replace('.ai', '.ai@example.org'), endpoint.replace('opencode.ai', 'user@opencode.ai'),
  ]) {
    await generateCompatibleText({ ...options, baseUrl });
    const request = requests.pop()!;
    const headers = new Headers(request.headers);
    assert.equal(headers.has(header), false, baseUrl);
    assert.equal(headers.get('X-Workspace'), 'kept');
    assert.equal(request.redirect, undefined);
    assert.doesNotMatch(String(request.body), /private-session/);
  }
  await generateCompatibleText({ ...options, baseUrl: 'https://OPENCODE.AI:443/inference/go/openai/v1/', redirect: 'follow' });
  const chat = requests.pop()!;
  assert.match(new Headers(chat.headers).get(header) ?? '', /^[a-f0-9]{64}$/);
  assert.equal(chat.redirect, 'error');
  assert.doesNotMatch(String(chat.body), /private-session/);
});

test('independent Go generations without an agent session get separate IDs', async t => {
  const sessions: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: string | URL, init: RequestInit) => {
    sessions.push(new Headers(init.headers).get(header));
    return Response.json({ choices: [] });
  });
  const generate = () => generateCompatibleText({ model, messages: [], baseUrl: endpoint });
  await Promise.all([generate(), generate()]);
  assert.ok(sessions[0] && sessions[1]);
  assert.notEqual(sessions[0], sessions[1]);
});
