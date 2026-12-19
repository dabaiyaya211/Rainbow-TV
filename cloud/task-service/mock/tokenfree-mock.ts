// Simulated 造片工厂 (TokenFree Creative) API — no real generation, no cost.
//
// Behaviour is chosen per task by tags in the prompt:
//   (none)              queued -> processing -> completed, video.duration = requested
//   [mock:short]        completes with 1.5 s less than requested (bill actual seconds)
//   [mock:no-duration]  completes without any duration field
//   [mock:fail]         fails with an error after processing (says nothing about billing)
//   [mock:fail-charged] fails, reporting billed_seconds = 4 (supplier charged us for 4 s)
//   [mock:fail-free]    fails, reporting billed_seconds = 0 (supplier charged nothing)
//   [mock:submit-timeout] creates the task but answers the POST too late (client times out)
//   [mock:submit-500]   creates the task, then answers 500
//   [mock:submit-400]   rejects parameters (no task)
//   [mock:poll-400]     accepted, then every status query answers 400 {error} (late validation, like the real supplier)
//   [mock:poll-flaky]   first status call 429 (Retry-After: 1), second 503, then normal
//   [mock:download-flaky] first content download 503
//   [mock:download-gone]  content always 404 (expired temporary file)
//   [mock:slow]         stays "processing" for many polls
// Content downloads redirect (302) to a separate "CDN" server on another port;
// the CDN records whether an Authorization header arrived (it must not).
//
// With bareModels, GET /v1/models returns only ids (like the real 造片工厂 on
// 2026-12-19: no durations, resolutions or prices).
//
// Standalone: node mock/tokenfree-mock.ts --port 3320 --cdn-port 3321 [--key <key>]
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockModel { id: string; min_duration: number; max_duration: number; resolutions: string[]; price_per_second?: number }

export const DEFAULT_MOCK_MODELS: MockModel[] = [
  { id: 'muse-video-2.0', min_duration: 1, max_duration: 60, resolutions: ['720p'] },
  { id: 'omni-1.2-flash', min_duration: 3, max_duration: 15, resolutions: ['720p'] },
  { id: 'seedance-2.5', min_duration: 4, max_duration: 30, resolutions: ['480p', '720p'] },
];

interface MockTask {
  id: string;
  model: string;
  prompt: string;
  duration: number;
  resolution: string;
  polls: number;
  downloads: number;
  idempotencyKey: string | null;
}

export interface MockStats {
  submits: number;
  submitsByIdempotencyKey: Record<string, number>;
  polls: number;
  contentRequests: number;
  cdnRequests: number;
  cdnRequestsWithAuthorization: number;
  unauthorized: number;
  modelsRequests: number;
  /** Reference files the mock downloaded at submit time (like the real supplier does). */
  referenceFetches: { field: string; url: string; status: number; bytes: number; sha256: string | null }[];
}

export interface MockUpstream {
  url: string;
  cdnUrl: string;
  stats: MockStats;
  tasks: Map<string, MockTask>;
  models: MockModel[];
  videoBytes(id: string): Buffer;
  close(): Promise<void>;
}

export interface MockOptions {
  port?: number;
  cdnPort?: number;
  host?: string;
  apiKey: string;
  /** GET /v1/models returns ids only, like the real supplier. */
  bareModels?: boolean;
  /** How long a [mock:submit-timeout] POST is held before answering. */
  hangMs?: number;
  pollIntervalSeconds?: number;
  /** Polls spent in queued / processing before finishing. */
  queuedPolls?: number;
  processingPolls?: number;
  log?: (line: string) => void;
}

const tag = (t: MockTask, name: string): boolean => t.prompt.includes(`[mock:${name}]`);

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return null; }
}

function listen(server: Server, port: number, host: string): Promise<AddressInfo> {
  return new Promise((resolve) => server.listen(port, host, () => resolve(server.address() as AddressInfo)));
}

export async function startMockUpstream(o: MockOptions): Promise<MockUpstream> {
  const host = o.host ?? '127.0.0.1';
  const log = o.log ?? (() => undefined);
  const stats: MockStats = { submits: 0, submitsByIdempotencyKey: {}, polls: 0, contentRequests: 0, cdnRequests: 0, cdnRequestsWithAuthorization: 0, unauthorized: 0, modelsRequests: 0, referenceFetches: [] };
  const tasks = new Map<string, MockTask>();
  const models = DEFAULT_MOCK_MODELS.map((m) => ({ ...m }));
  const queuedPolls = o.queuedPolls ?? 1;
  const processingPolls = o.processingPolls ?? 1;
  const videoBytes = (id: string): Buffer => {
    const unit = Buffer.from(`RAINBOW-MOCK-MP4 ${id} `);
    return Buffer.concat(Array.from({ length: 2000 }, () => unit));
  };
  const pending = new Set<NodeJS.Timeout>();

  // ---- CDN (different origin) ----
  const cdn = createServer((req, res) => {
    stats.cdnRequests++;
    if (req.headers.authorization) stats.cdnRequestsWithAuthorization++;
    const m = /^\/files\/([\w-]+)\.mp4/.exec(req.url ?? '');
    const t = m && tasks.get(m[1]);
    if (!t) return json(res, 404, { error: 'not found' });
    const bytes = videoBytes(t.id);
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(bytes.length) });
    res.end(bytes);
  });
  const cdnAddr = await listen(cdn, o.cdnPort ?? 0, host);
  const cdnUrl = `http://${host}:${cdnAddr.port}`;

  // ---- API ----
  const api = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.headers.authorization !== `Bearer ${o.apiKey}`) {
      stats.unauthorized++;
      return json(res, 401, { error: { code: 'unauthorized', message: 'invalid api key' } });
    }
    if (req.method === 'GET' && path === '/v1/models') {
      stats.modelsRequests++;
      const data = o.bareModels
        ? models.map((m) => ({ id: m.id, object: 'model', created: 1704067200, owned_by: 'openai', type: 'model', display_name: m.id }))
        : models.map((m) => ({ object: 'model', ...m }));
      return json(res, 200, { object: 'list', data });
    }
    if (req.method === 'GET' && path === '/v1/usage') {
      return json(res, 200, { balance: 100, remaining: 100, unit: 'USD', planName: 'mock', usage: { total: { requests: stats.submits } } });
    }
    if (req.method === 'POST' && path === '/v1/videos') {
      const b = await body(req);
      stats.submits++;
      const idem = (req.headers['idempotency-key'] as string | undefined) ?? null;
      if (idem) stats.submitsByIdempotencyKey[idem] = (stats.submitsByIdempotencyKey[idem] ?? 0) + 1;
      if (!b || typeof b.model !== 'string' || typeof b.prompt !== 'string' || typeof b.duration !== 'number' || typeof b.resolution !== 'string') {
        return json(res, 400, { error: { code: 'invalid_parameters', message: 'model, prompt, duration, resolution are required' } });
      }
      const model = models.find((m) => m.id === b.model);
      if (!model) return json(res, 404, { error: { code: 'model_not_found', message: `model ${b.model} is not configured` } });
      if (b.duration < model.min_duration || b.duration > model.max_duration || !model.resolutions.includes(b.resolution) || b.prompt.includes('[mock:submit-400]')) {
        return json(res, 400, { error: { code: 'invalid_parameters', message: 'parameter out of range' } });
      }
      // The real supplier downloads reference files from the links it is given. Do the same,
      // so the relay (signed link -> file) is exercised end to end. Unreachable -> 400, no task.
      const refs: [string, string][] = [];
      for (const u of Array.isArray(b.reference_images) ? b.reference_images : []) refs.push(['reference_images', String(u)]);
      for (const k of ['input_reference', 'last_frame']) if (typeof b[k] === 'string') refs.push([k, b[k]]);
      for (const [field, u] of refs) {
        let status = 0; let buf: Buffer | null = null;
        try { const r = await fetch(u, { signal: AbortSignal.timeout(5_000) }); status = r.status; if (r.ok) buf = Buffer.from(await r.arrayBuffer()); } catch { status = 0; }
        stats.referenceFetches.push({ field, url: u, status, bytes: buf?.length ?? 0, sha256: buf ? createHash('sha256').update(buf).digest('hex') : null });
        if (!buf) return json(res, 400, { error: { code: 'invalid_parameters', message: `${field}: could not download ${u.split('/').slice(0, 4).join('/')}/... (HTTP ${status})` } });
      }
      const t: MockTask = { id: `vid_${randomUUID().slice(0, 12)}`, model: b.model, prompt: b.prompt, duration: b.duration, resolution: b.resolution, polls: 0, downloads: 0, idempotencyKey: idem };
      tasks.set(t.id, t);
      log(`submit ${t.id} model=${t.model} duration=${t.duration}`);
      const answer = { id: t.id, request_id: `req_${randomUUID().slice(0, 8)}`, poll_interval_seconds: o.pollIntervalSeconds ?? 8 };
      if (tag(t, 'submit-500')) return json(res, 500, { error: { code: 'internal', message: 'upstream exploded after creating the task' } });
      if (tag(t, 'submit-timeout')) {
        const h = setTimeout(() => { pending.delete(h); if (!res.destroyed) json(res, 202, answer); }, o.hangMs ?? 5_000);
        pending.add(h);
        return;
      }
      return json(res, 202, answer);
    }
    let m = /^\/v1\/videos\/([\w-]+)$/.exec(path);
    if (req.method === 'GET' && m) {
      stats.polls++;
      const t = tasks.get(m[1]);
      if (!t) return json(res, 404, { error: { code: 'not_found', message: 'no such task' } });
      t.polls++;
      if (tag(t, 'poll-400')) return json(res, 400, { error: { message: 'prompt is required', type: 'api_error' }, task_id: t.id, poll_url: `/v1/images/tasks/${t.id}` });
      if (tag(t, 'poll-flaky') && t.polls === 1) return json(res, 429, { error: { code: 'rate_limited' } }, { 'retry-after': '1' });
      if (tag(t, 'poll-flaky') && t.polls === 2) return json(res, 503, { error: { code: 'unavailable' } });
      const p = tag(t, 'poll-flaky') ? t.polls - 2 : t.polls;
      const slow = tag(t, 'slow') ? 1000 : 0;
      if (p <= queuedPolls) return json(res, 200, { id: t.id, object: 'video', model: t.model, status: 'queued', progress: 0 });
      if (p <= queuedPolls + processingPolls + slow) return json(res, 200, { id: t.id, object: 'video', model: t.model, status: 'processing', progress: 50 });
      if (tag(t, 'fail-charged')) return json(res, 200, { id: t.id, object: 'video', model: t.model, status: 'failed', billed_seconds: 4, error: { code: 'generation_failed', message: 'mock failed after 4 s' } });
      if (tag(t, 'fail-free')) return json(res, 200, { id: t.id, object: 'video', model: t.model, status: 'failed', billed_seconds: 0, error: { code: 'generation_failed', message: 'mock failed, not billed' } });
      if (tag(t, 'fail')) return json(res, 200, { id: t.id, object: 'video', model: t.model, status: 'failed', error: { code: 'content_policy', message: 'mock generation failed' } });
      const duration = tag(t, 'short') ? t.duration - 1.5 : t.duration;
      if (tag(t, 'no-duration')) return json(res, 200, { id: t.id, object: 'video', model: t.model, status: 'completed', progress: 100 });
      return json(res, 200, { id: t.id, object: 'video', model: t.model, status: 'completed', progress: 100, video: { duration, resolution: t.resolution } });
    }
    m = /^\/v1\/videos\/([\w-]+)\/content$/.exec(path);
    if (req.method === 'GET' && m) {
      stats.contentRequests++;
      const t = tasks.get(m[1]);
      if (!t) return json(res, 404, { error: { code: 'not_found' } });
      t.downloads++;
      if (tag(t, 'download-gone')) return json(res, 404, { error: { code: 'expired', message: 'content expired' } });
      if (tag(t, 'download-flaky') && t.downloads === 1) return json(res, 503, { error: { code: 'unavailable' } });
      const sig = createHash('sha256').update(t.id).digest('hex').slice(0, 16);
      res.writeHead(302, { location: `${cdnUrl}/files/${t.id}.mp4?sig=${sig}` });
      return res.end();
    }
    return json(res, 404, { error: { code: 'not_found' } });
  });
  const apiAddr = await listen(api, o.port ?? 0, host);

  return {
    url: `http://${host}:${apiAddr.port}`,
    cdnUrl, stats, tasks, models, videoBytes,
    async close() {
      for (const h of pending) clearTimeout(h);
      api.closeAllConnections();
      cdn.closeAllConnections();
      await Promise.all([new Promise((r) => api.close(r)), new Promise((r) => cdn.close(r))]);
    },
  };
}

if (import.meta.main) {
  const arg = (name: string, d?: string): string | undefined => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : d;
  };
  const apiKey = arg('key') ?? process.env.MOCK_TOKENFREE_KEY;
  if (!apiKey) throw new Error('pass --key or MOCK_TOKENFREE_KEY (any test value; it is the mock\'s own key)');
  const mock = await startMockUpstream({
    port: Number(arg('port', '3320')), cdnPort: Number(arg('cdn-port', '3321')), apiKey,
    pollIntervalSeconds: Number(arg('poll-interval', '8')),
    queuedPolls: Number(arg('queued-polls', '2')), processingPolls: Number(arg('processing-polls', '3')),
    log: (l) => console.log(`[mock-tokenfree] ${l}`),
  });
  console.log(`[mock-tokenfree] api ${mock.url}  cdn ${mock.cdnUrl}`);
}
