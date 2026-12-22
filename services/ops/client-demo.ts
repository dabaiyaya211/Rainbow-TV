import assert from 'node:assert/strict';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRainbowReports } from '../../desktop/src/rainbowReports.ts';
import { RAINBOW_OPS_ORIGIN } from '../../shared/rainbow-ops.ts';
import { createCollector, dailyReport, reportingDay } from './server.ts';

assert.equal(RAINBOW_OPS_ORIGIN, 'http://127.0.0.1:8787');
const directory = mkdtempSync(join(tmpdir(), 'rainbow-client-'));
const filename = join(directory, 'demo.sqlite');
const now = Date.now();
const server = createCollector(filename, () => now);
const destinations: string[] = [];
subscribe('net.client.socket', message => {
  const { socket } = message as { socket: Socket };
  socket.once('connect', () => destinations.push(`${socket.remoteAddress}:${socket.remotePort}`));
});
const bodies: string[] = [];
server.on('request', (request, response) => {
  assert.equal(request.url, '/v1/events');
  assert.deepEqual(Object.keys(request.headers).sort(), ['connection', 'content-length', 'content-type', 'host']);
  let body = '';
  request.on('data', chunk => { body += chunk; });
  response.on('finish', () => {
    assert.equal(response.statusCode, 204);
    bodies.push(body);
  });
});
try {
  server.listen(8787, '127.0.0.1');
  await once(server, 'listening');
  const version = '0.1.3';
  let choice: boolean | undefined;
  const open = () => createRainbowReports(version, () => choice, { RAINBOW_MODE: 'on' });
  const first = open();
  first.message('allow');
  first.message('login_success');
  choice = false;
  first.fault('renderer', 'crashed', true);
  choice = true;
  first.message('login_success');
  first.message('generation_submitted');
  first.message('generation_failure');
  first.fault('renderer', 'crashed', true);
  const second = open();
  second.message('allow');
  second.message('allow');
  second.message('generation_submitted');
  second.message('generation_success');
  second.fault('main', 'unhandled_rejection', false);
  choice = false;
  second.message('login_success');
  second.fault('main', 'uncaught_exception', true);
  const expected = ['login_success', 'generation_submitted', 'generation_failure', 'renderer_crash',
    'startup', 'generation_submitted', 'generation_success', 'unhandled_rejection'];
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.deepEqual(destinations, expected.map(() => '127.0.0.1:8787'));
  assert.deepEqual(bodies.sort(), expected.map(event => JSON.stringify({ event, version })).sort());
  const rows = dailyReport(filename, reportingDay(now));
  assert.equal(rows.length, new Set(expected).size);
  console.log('8 reports, only 127.0.0.1:8787, exact two-field bodies, no replay');
  console.table(rows);
} finally {
  server.close();
  await once(server, 'close');
  rmSync(directory, { recursive: true, force: true });
}
