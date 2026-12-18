import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

// Use the same headless backend as the application, including its history replay.
export async function stubAgentReply(t: TestContext, reply: string) {
  const home = await mkdtemp(path.join(tmpdir(), 'opentv-loopback-'));
  const amr = path.join(home, '.amr');
  const previous = process.env;
  process.env = { ...previous, HOME: home, AMR_HOME: amr, OPENTV_HOME: path.join(home, '.opentv') };
  delete process.env.OPENTV_PI_AGENT;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'fixture', default: true }] }));
    }
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const choices = [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: 'stop' }];
    res.end('data: ' + JSON.stringify({ id: 'test', model: 'fixture', choices }) + '\n\ndata: [DONE]\n\n');
  });
  t.after(async () => {
    process.env = previous;
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const apiUrl = 'http://127.0.0.1:' + address.port;
  await mkdir(amr);
  await writeFile(path.join(amr, 'config.json'), JSON.stringify({
    profiles: { prod: { controlKey: 'fixture', runtimeKey: 'fixture-runtime', linkUrl: apiUrl, apiUrl } },
  }));
}
