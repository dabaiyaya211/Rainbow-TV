import { createServer, type IncomingMessage } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { serveUpdate } from './updates.ts';

const events = new Set([
  'startup', 'login_success', 'generation_submitted', 'generation_success', 'generation_failure',
  'main_crash', 'renderer_crash', 'gpu_crash', 'sidecar_crash',
  'uncaught_exception', 'unhandled_rejection',
]);

export function reportingDay(now: number) {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
}

async function readReport(request: IncomingMessage) {
  let body = '';
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (body.length + chunk.length > 512) return 413;
    body += chunk.toString('latin1');
  }
  try {
    const report: unknown = JSON.parse(body);
    if (!report || typeof report !== 'object' || Object.keys(report).length !== 2 ||
        !('event' in report) || !('version' in report)) return 400;
    const { event, version } = report;
    if (typeof event !== 'string' || !events.has(event) || typeof version !== 'string' ||
        !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version)) return 400;
    return { event, version };
  } catch (error) {
    if (error instanceof SyntaxError) return 400;
    throw error;
  }
}

export function createCollector(filename: string, now = Date.now, updates?: string) {
  const database = new DatabaseSync(filename);
  database.exec(`CREATE TABLE IF NOT EXISTS counts (
    day TEXT NOT NULL, version TEXT NOT NULL, event TEXT NOT NULL, total INTEGER NOT NULL,
    PRIMARY KEY (day, version, event)) WITHOUT ROWID`);
  const increment = database.prepare(`INSERT INTO counts VALUES (?, ?, ?, 1)
    ON CONFLICT(day, version, event) DO UPDATE SET total = total + 1`);
  const server = createServer({ requestTimeout: 10000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Connection', 'close');
    try {
      if (updates && request.method === 'GET') {
        await serveUpdate(updates, request.url ?? '', response);
        return;
      }
      if (request.method !== 'POST' || request.url !== '/v1/events') {
        response.writeHead(404).end();
        return;
      }
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '')) {
        response.writeHead(415).end();
        return;
      }
      const report = await readReport(request);
      if (typeof report === 'number') {
        response.writeHead(report).end();
        return;
      }
      increment.run(reportingDay(now()), report.version, report.event);
      response.writeHead(204).end();
    } catch {
      response.writeHead(503).end();
    }
  });
  server.on('close', () => database.close());
  return server;
}

export function dailyReport(filename: string, day: string) {
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    return database.prepare(`SELECT day, version, event, total FROM counts
      WHERE day = ? ORDER BY version, event`).all(day);
  } finally {
    database.close();
  }
}
