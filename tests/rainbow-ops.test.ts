import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCollector, dailyReport, reportingDay } from '../services/ops/server.ts';

test('reports switch dates at midnight in China', () => {
  assert.equal(reportingDay(Date.parse('2026-12-31T15:59:59Z')), '2026-12-31');
  assert.equal(reportingDay(Date.parse('2026-12-31T16:00:00Z')), '2027-01-01');
});

test('local collector persists only aggregate counts across restarts', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'rainbow-ops-'));
  const filename = join(directory, 'counts.sqlite');
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const report = { event: 'startup', version: '0.1.3' };
  const now = Date.now();
  const day = reportingDay(now);
  for (const iteration of [1, 2]) {
    const server = createCollector(filename, () => now).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const url = `http://127.0.0.1:${address.port}/v1/events`;
      const call = async (method: string, body = '', type = 'application/json') => new Promise<number>((resolve, reject) => {
        const outgoing = request(url, { method, headers: { 'content-type': type } }, response => {
          response.resume();
          response.once('end', () => resolve(response.statusCode ?? 0));
        });
        outgoing.once('error', reject);
        outgoing.end(body);
      });
      const post = (body: string, type = 'application/json') => call('POST', body, type);
      assert.equal(await call('GET'), 404);
      assert.equal(await post('{}', 'text/plain'), 415);
      assert.equal(await post(' '.repeat(513)), 413);
      for (const invalid of ['{', 'null', '{}', JSON.stringify({ ...report, path: '/users/example' }),
        JSON.stringify({ ...report, event: 'raw stack' }), JSON.stringify({ ...report, version: 'name@example.org' })]) {
        assert.equal(await post(invalid), 400);
      }
      assert.equal(await post(JSON.stringify(report)), 204);
      assert.equal(await post(JSON.stringify({ event: 'renderer_crash', version: '0.1.4' })), 204);
      assert.deepEqual(dailyReport(filename, day).map(row => ({ ...row })), [
        { day, ...report, total: iteration },
        { day, event: 'renderer_crash', version: '0.1.4', total: iteration },
      ]);
    } finally {
      server.close();
      await once(server, 'close');
    }
  }
});
