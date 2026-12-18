import { once } from 'node:events';
import { createServer } from 'node:http';

export interface FakeLinkRequest {
  path: string;
  hasAuth: boolean;
  model?: string;
}

/** A loopback-only Link fixture. Pass baseUrl without /v1 and register close with t.after. */
export async function startFakeLink(models = ['test/model']) {
  const requests: FakeLinkRequest[] = [];
  const server = createServer(async (req, res) => {
    const path = req.url?.split('?')[0] ?? '/';
    const request: FakeLinkRequest = {
      path,
      hasAuth: Boolean(req.headers.authorization || req.headers['x-api-key']),
    };
    requests.push(request);
    const json = (body: unknown, status = 200) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && path === '/v1/models') {
      return json({ object: 'list', data: models.map((id) => ({ id, name: id, object: 'model' })) });
    }
    if (req.method !== 'POST' || !['/v1/chat/completions', '/v1/responses', '/v1/messages'].includes(path)) {
      return json({ error: 'Not found' }, 404);
    }

    try {
      req.setEncoding('utf8');
      let body = '';
      for await (const chunk of req) body += chunk;
      const model = JSON.parse(body)?.model;
      if (typeof model !== 'string' || !model) return json({ error: 'Missing model' }, 400);
      request.model = model;
    } catch {
      return json({ error: 'Invalid request' }, 400);
    }

    const { model } = request;
    switch (path) {
      case '/v1/chat/completions':
        return json({
          id: 'chatcmpl_test', object: 'chat.completion', model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        });
      case '/v1/responses':
        return json({
          id: 'resp_test', object: 'response', model, status: 'completed',
          output: [{
            id: 'msg_test', type: 'message', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'ok', annotations: [] }],
          }],
        });
      case '/v1/messages':
        return json({
          id: 'msg_test', type: 'message', role: 'assistant', model, stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 },
        });
      default:
        return json({ error: 'Not found' }, 404);
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP listener');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
