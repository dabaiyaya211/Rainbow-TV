import assert from 'node:assert/strict';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollector, dailyReport, reportingDay } from './server.ts';

const destinations = new Set<string>();
subscribe('net.client.socket', (message) => {
  const { socket } = message as { socket: Socket };
  socket.once('connect', () => destinations.add(`${socket.remoteAddress}:${socket.remotePort}`));
});
const directory = mkdtempSync(join(tmpdir(), 'rainbow-demo-'));
const filename = join(directory, 'demo.sqlite');
const now = Date.now();
const server = createCollector(filename, () => now).listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const target = `127.0.0.1:${address.port}`;
  const events = ['startup', 'login_success', 'generation_submitted', 'generation_success',
    'generation_submitted', 'generation_failure', 'renderer_crash', 'unhandled_rejection'];
  for (const event of [...events, 'invalid']) {
    const status = await new Promise<number>((resolve, reject) => {
      const outgoing = request(`http://${target}/v1/events`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
      }, response => {
        response.resume();
        response.once('end', () => resolve(response.statusCode ?? 0));
      });
      outgoing.once('error', reject);
      outgoing.end(JSON.stringify({ event, version: '0.1.3' }));
    });
    assert.equal(status, event === 'invalid' ? 400 : 204);
  }
  assert.deepEqual([...destinations], [target]);
  const rows = dailyReport(filename, reportingDay(now));
  assert.equal(rows.length, new Set(events).size);
  for (const row of rows) assert.equal(row.total, events.filter(event => event === row.event).length);
  console.log(`RainbowTV / WSL demo   |   TCP: ${target} only   |   8 accepted, 1 rejected`);
  console.table(rows);
} finally {
  server.close();
  await once(server, 'close');
  rmSync(directory, { recursive: true, force: true });
}
