import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { studioTurnEndpoint } from '../mcp/turn-bridge.ts';
import { TurnGuard } from '../server/agents/turn-guard.ts';
import { createServer } from '../server/index.ts';
import { buildManagedLauncherSource } from '../server/mcp/hosts.ts';
import { loadLocalEnvOnce } from '../server/providers/store.ts';

async function launch(t: TestContext, url: string) {
  const home = await mkdtemp(path.join(tmpdir(), 'opentv-stdio-'));
  const script = path.join(home, 'run-mcp.mjs');
  await writeFile(script, buildManagedLauncherSource({ repoRoot: process.cwd(), projectsDir: home }));
  const child = spawn(process.execPath, [script], {
    env: {
      HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_MCP_URL: url, OPENTV_TELEMETRY: '0',
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CI: 'true',
    },
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    child.stdin.end();
    await closed;
    await rm(home, { recursive: true, force: true });
  });
  const send = (method: string, id?: number, params?: unknown) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const read = async (id: number) => {
    const response = JSON.parse((await lines.next()).value);
    assert.equal(response.id, id);
    assert.equal(response.jsonrpc, '2.0');
    return response;
  };
  send('initialize', 0, {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1' },
  });
  return { send, read };
}

test('Studio stdio preserves the HTTP session, plan guard, structured result and page handle', { timeout: 15_000 }, async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'opentv-local-'));
  const previous = process.env;
  loadLocalEnvOnce(home);
  process.env = { ...previous, HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' };
  const server = await createServer({
    projectsDir: home, configPath: path.join(home, 'config.json'), templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false, writeRuntimeState: false, port: 0,
  });
  t.after(async () => {
    await server.close();
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  const { project, canvas } = await server.store.createProject({ name: 'Turn', initialNodes: [{
    id: 's', type: 'video', position: { x: 0, y: 0 },
    data: { label: 'shot', nodeType: 'video', prompt: 'a'.repeat(8000), status: 'idle' },
  }] });
  const turn = new TurnGuard({
    projectId: project.id, canvasId: canvas.id, revision: canvas.revision!,
    mode: 'plan', initialNodeIds: ['s'], selectedNodeIds: ['s'], requiredProviderIds: {},
  }, '<user_query>Plan</user_query>');
  const key = randomUUID();
  let active = true;
  t.mock.method(server.agentRuntime, 'getMcpTurn', (k: string) => active && k === key ? turn : undefined);
  const sessions: unknown[] = [];
  const versions: unknown[] = [];
  server.server.on('request', req => {
    sessions.push(req.headers['mcp-session-id']);
    versions.push(req.headers['mcp-protocol-version']);
  });
  await server.listen();
  const { send, read } = await launch(t, server.url + '/mcp?turn=' + key);
  assert.equal((await read(0)).result.protocolVersion, '2025-03-26');
  send('notifications/initialized');
  send('tools/list', 1);
  assert.ok((await read(1)).result.tools.some((tool: { name: string }) => tool.name === 'opentv_read_tool_result'));
  send('tools/call', 2, { name: 'opentv_get_canvas', arguments: { projectId: project.id } });
  const payload = (await read(2)).result;
  assert.deepEqual(JSON.parse(payload.content[0].text), payload.structuredContent);
  const { callId, offset } = payload.structuredContent.readMore;
  send('tools/call', 3, { name: 'opentv_read_tool_result', arguments: { callId, offset } });
  assert.match((await read(3)).result.structuredContent.text, /shot/);
  send('tools/call', 4, { name: 'opentv_delete_node', arguments: { projectId: project.id, nodeId: 's' } });
  assert.match((await read(4)).result.structuredContent.error, /plan/);
  assert.equal((await server.store.getCanvas(project.id, canvas.id)).nodes.length, 1);
  assert.equal(sessions[0], undefined);
  assert.ok(sessions[1]);
  assert.equal(new Set(sessions.slice(1)).size, 1);
  assert.ok(versions.slice(1).every(version => version === '2025-03-26'));
  send('tools/call', 5, { name: 'opentv_get_canvas', arguments: { projectId: 'z'.repeat(2 * 1024 * 1024) } });
  assert.match((await read(5)).error.message, /2 MiB/);
  active = false;
  send('tools/list', 6);
  assert.ok((await read(6)).error);
});

test('a Studio redirect cannot change the destination or start a standalone server', { timeout: 15_000 }, async t => {
  let hits = 0;
  const server = createHttpServer((_req, res) => {
    hits++;
    res.writeHead(307, { Location: '/mcp' }).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const { read } = await launch(t, 'http://127.0.0.1:' + addr.port + '/mcp?turn=' + randomUUID());
  assert.ok((await read(0)).error);
  assert.equal(hits, 1);
});

test('ordinary stdio remains standalone and malformed Studio bindings fail closed', () => {
  assert.equal(studioTurnEndpoint(), undefined);
  assert.equal(studioTurnEndpoint('http://127.0.0.1:41730/mcp'), undefined);
  const key = randomUUID();
  const path = '/mcp?turn=' + key;
  assert.equal(studioTurnEndpoint('http://localhost:41730' + path)?.hostname, '127.0.0.1');
  assert.equal(studioTurnEndpoint('http://[::1]:41730' + path)?.hostname, '[::1]');
  for (const raw of [
    'http://example.invalid' + path, 'http://user@localhost' + path, 'https://localhost' + path,
    'http://localhost/other' + path, 'http://localhost' + path + '&turn=' + key,
    'http://localhost/mcp?turn=', 'not-a-url' + path,
  ]) {
    assert.throws(() => studioTurnEndpoint(raw), /Invalid Studio/);
  }
});
