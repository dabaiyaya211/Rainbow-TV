// Simulated OpenAI-compatible text upstream for tests: /v1/chat/completions
// (JSON and SSE streaming) + /v1/models. No network, no real keys.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface TextMockOptions {
  apiKey?: string;
  /** Simulated upstream error for the next N requests (status, body). */
  failNext?: { status: number; body?: unknown }[];
  /** Simulated usage override. */
  usage?: { prompt_tokens: number; completion_tokens: number };
  /** Hang before responding (ms). */
  hangMs?: number;
  /** Never respond (until aborted). */
  hangForever?: boolean;
  /** Streams end without a usage chunk. */
  omitStreamUsage?: boolean;
}

export interface TextMock {
  url: string;
  server: Server;
  stats: { chatRequests: number; streamRequests: number; lastBody: any; authFailures: number };
  pushFailure(f: { status: number; body?: unknown }): void;
  usage?: { prompt_tokens: number; completion_tokens: number }; // runtime override
  close(): Promise<void>;
}

export async function startTextMock(opts: TextMockOptions = {}): Promise<TextMock> {
  const apiKey = opts.apiKey ?? 'mock-text-key';
  const failures = [...(opts.failNext ?? [])];
  const stats = { chatRequests: 0, streamRequests: 0, lastBody: null as any, authFailures: 0 };
  const mock = {} as TextMock & { usage?: { prompt_tokens: number; completion_tokens: number } };

  const readJson = (req: IncomingMessage): Promise<any> => new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/v1/models' && req.method === 'GET') {
      return sendJson(res, 200, { object: 'list', data: [
        { id: 'deepseek-v4.1-flash', object: 'model' },
        { id: 'gpt-5.1', object: 'model' },
      ] });
    }
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      const auth = req.headers.authorization ?? '';
      if (auth !== `Bearer ${apiKey}`) { stats.authFailures++; return sendJson(res, 401, { error: { message: 'bad key' } }); }
      const body = await readJson(req);
      stats.lastBody = body;
      const isStream = body.stream === true;
      if (isStream) stats.streamRequests++; else stats.chatRequests++;

      if (opts.hangForever) return; // never answer; client abort/timeout decides
      if (opts.hangMs) await new Promise((r) => setTimeout(r, opts.hangMs));
      if (failures.length) {
        const f = failures.shift()!;
        return sendJson(res, f.status, f.body ?? { error: { message: 'mock failure' } });
      }

      const usage = (opts.usage ?? mock.usage) ?? {
        prompt_tokens: Math.max(1, Math.ceil(JSON.stringify(body.messages ?? []).length / 4)),
        completion_tokens: 32,
      };
      const reply = 'mock reply';
      if (!isStream) {
        return sendJson(res, 200, {
          id: 'chatcmpl-mock', object: 'chat.completion', model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
          usage,
        });
      }
      // SSE stream: two content chunks + usage chunk + DONE
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const chunk = (delta: unknown, finish: string | null = null, withUsage = false) => {
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(withUsage ? { usage } : {}),
        })}\n\n`);
      };
      chunk({ role: 'assistant' });
      chunk({ content: 'mock' });
      chunk({ content: ' reply' }, 'stop', !(opts.omitStreamUsage || (mock as any).omitStreamUsage));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    sendJson(res, 404, { error: { message: 'not found' } });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as AddressInfo;
  mock.url = `http://127.0.0.1:${addr.port}/v1`;
  mock.server = server;
  mock.stats = stats;
  mock.pushFailure = (f) => { failures.push(f); };
  mock.close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return mock;
}
