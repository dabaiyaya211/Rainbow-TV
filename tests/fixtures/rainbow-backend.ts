import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { VALID_MP4_BUFFER } from './media.ts';

// A stand-in for the Rainbow task service (RAI-3 contract). It never talks to a supplier.
export interface FakeTask {
  id: string;
  clientRequestId: string;
  body: Record<string, unknown>;
  status: string;
  polls: number;
}

export interface FakeRainbowOptions {
  token?: string;
  /** Polls a task stays queued/running before it succeeds. */
  pollsUntilDone?: number;
  /** Fixed port (default: any free one). Used by scripts/rainbow/m10-owner-backend.ts. */
  port?: number;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

export async function startFakeRainbow(opts: FakeRainbowOptions = {}) {
  const token = opts.token ?? 'rtv-test-token';
  const state = {
    hidden: new Set<string>(),
    tasks: new Map<string, FakeTask>(),
    assets: [] as Array<{ id: string; bytes: number; type: string }>,
    posts: 0,
    /** Drop the connection on the next N generation POSTs after creating the task (lost response). */
    dropNextResponses: 0,
    /** Keep tasks running until set to false. */
    hold: false,
    /** Finish the next task as failed. */
    failNext: false,
    balanceUsd: 10,
    requests: [] as string[],
    authFailures: 0,
    lookups: 0,
    contentDeleted: new Set<string>(),
    sessionsRevoked: 0,
    /** Tokens the backend accepts. POST /api/session adds one; delete from it to simulate a 401. */
    validTokens: new Set<string>([token]),
    /** Login answer to force: 'verification' (403), 'unavailable' (503), 'junk' (201 without a token). */
    loginMode: undefined as undefined | 'verification' | 'unavailable' | 'junk',
    logins: [] as Array<{ email: string; password: string }>,
    /** Redeem codes the fake knows: code -> 'ok' (adds $13.89 once) or the error code to answer with. */
    redeemCodes: new Map<string, string>(),
    redeemCalls: [] as string[],
    /** Drop the connection before creating the task on the next N POSTs (request never arrived). */
    dropBeforeCreate: 0,
  };
  const models = [
    { id: 'tokenfree/muse-video-2.0', display_name: 'Muse Video 2.0', durations: { min: 1, max: 60 }, resolutions: ['720p'], qualities: ['standard'], inputs: ['reference_images', 'input_reference', 'last_frame'],
      defaults: { seconds: 5, resolution: '720p', quality: 'standard' }, price_per_second: { usd: 0.05 } },
    { id: 'tokenfree/seedance-2.5', display_name: 'Seedance 2.5', durations: { min: 4, max: 30 }, resolutions: ['480p', '720p'], qualities: ['standard'], inputs: ['reference_images', 'input_reference', 'last_frame'],
      defaults: { seconds: 5, resolution: '480p', quality: 'standard' }, price_per_second: { usd: 0.98 } },
    { id: 'tokenfree/wan3-t', display_name: 'Wan3 T', durations: { min: 5, max: 10 }, resolutions: ['720p'], qualities: ['standard'], inputs: ['reference_images', 'input_reference', 'last_frame'],
      defaults: { seconds: 5, resolution: '720p', quality: 'standard' }, price_per_second: { usd: 0.2 } },
  ];
  let seq = 0;

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    state.requests.push(`${req.method} ${url.pathname}`);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && url.pathname === '/api/session') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { email?: string; password?: string };
      state.logins.push({ email: String(body.email), password: String(body.password) });
      if (state.loginMode === 'unavailable') return json(503, { error: { code: 'login_unavailable', message: 'down' } });
      if (state.loginMode === 'verification') return json(403, { error: { code: 'login_verification_required', message: '2fa' } });
      if (state.loginMode === 'junk') return json(201, { ok: true });
      if (body.email !== 'amy@example.com' || body.password !== 'correct-password') {
        return json(401, { error: { code: 'invalid_credentials', message: 'bad' } });
      }
      const issued = `rtv_login_${state.logins.length}`;
      state.validTokens.add(issued);
      return json(201, { token: issued, account_id: '2', expires_at: Date.now() + 86_400_000 });
    }
    if (!state.validTokens.has((req.headers.authorization ?? '').replace(/^Bearer /, ''))) {
      state.authFailures += 1;
      return json(401, { error: { code: 'unauthorized', message: 'bad token' } });
    }
    // --- RAI-57 text AI contract (RAI-55 v1) ---
    if (req.method === 'GET' && url.pathname === '/api/text/v1/models') {
      return json(200, {
        object: 'list',
        default_model: 'deepseek-v4.1-flash',
        data: [
          { id: 'deepseek-v4.1-flash', object: 'model', display_name: 'DeepSeek V4.1 Flash', tier: 'default', is_default: true,
            context_window: 32768, max_output_tokens: 8192,
            supports: { stream: true, tools: true, vision: true },
            price_per_million_tokens: { input_usd: 0.14, output_usd: 0.28 },
            available: true },
          { id: 'glm-5.3-flash', object: 'model', display_name: 'GLM 5.3 Flash', tier: 'default',
            context_window: 32768, max_output_tokens: 8192,
            supports: { stream: true, tools: true, vision: false },
            price_per_million_tokens: { input_usd: 0.20, output_usd: 0.40 },
            available: true },
          { id: 'deepseek-v4.1-pro', object: 'model', display_name: 'DeepSeek V4.1 Pro', tier: 'premium',
            context_window: 65536, max_output_tokens: 16384,
            supports: { stream: true, tools: true, vision: false },
            price_per_million_tokens: { input_usd: 1.40, output_usd: 2.80 },
            available: false },
        ],
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/text/v1/account') {
      return json(200, {
        balance: { quota: state.balanceUsd * 500000, usd: state.balanceUsd, cny_fen: Math.floor(state.balanceUsd * 720), currency: 'CNY' },
        quota_per_usd: 500000,
        grant: { granted: true, granted_at: Date.now() - 86400_000, initial_quota: 2_000_000, initial_usd: 4.0, remaining_quota: 1_500_000 },
        held_quota: 0,
        usage_30d: { requests: 12, prompt_tokens: 80000, completion_tokens: 24000, charged_quota: 350000 },
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/text/v1/chat/completions') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { model?: string; stream?: boolean; messages?: unknown[] };
      state.requests.push(`POST /api/text/v1/chat/completions model=${body.model ?? ''} stream=${body.stream === true}`);
      const text = 'hello from fake text';
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 't1', object: 'chat.completion.chunk', model: body.model ?? 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { content: 'hello' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 't1', object: 'chat.completion.chunk', model: body.model ?? 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { content: ' world' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 't1', object: 'chat.completion.chunk', model: body.model ?? 'deepseek-v4.1-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }, rainbow: { request_id: 'req_fake_1', charged_quota: 300, balance_quota: state.balanceUsd * 500000 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      return json(200, {
        id: 't1', object: 'chat.completion', model: body.model ?? 'deepseek-v4.1-flash',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        rainbow: { request_id: 'req_fake_2', charged_quota: 300, balance_quota: state.balanceUsd * 500000 },
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/account') {
      return json(200, { account_id: '2', balance: { quota: state.balanceUsd * 500000, usd: state.balanceUsd, cny_fen: Math.floor(state.balanceUsd * 720), cny: (Math.floor(state.balanceUsd * 720) / 100).toFixed(2), currency: 'CNY' }, quota_per_usd: 500000 });
    }
    if (req.method === 'POST' && url.pathname === '/api/redeem') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { code?: string };
      const code = String(body.code ?? '');
      state.redeemCalls.push(code);
      const outcome = state.redeemCodes.get(code) ?? 'redeem_code_not_found';
      const status: Record<string, number> = { redeem_code_not_found: 404, redeem_code_used: 409, redeem_code_expired: 410, redeem_code_void: 410, redeem_code_invalid_format: 400, redeem_rate_limited: 429, wallet_unavailable: 503 };
      if (outcome !== 'ok') return json(status[outcome] ?? 500, { error: { code: outcome, message: 'x', ...(outcome === 'redeem_rate_limited' ? { retry_after_ms: 120000 } : {}) } });
      state.redeemCodes.set(code, 'redeem_code_used');
      state.balanceUsd += 13.89;
      const fen = Math.floor(state.balanceUsd * 720);
      return json(200, { object: 'redemption', redeemed: { face_value: { cny_fen: 10000, cny: '100.00', currency: 'CNY' }, credited_quota: 6944444 }, balance: { quota: state.balanceUsd * 500000, usd: state.balanceUsd, cny_fen: fen, cny: (fen / 100).toFixed(2), currency: 'CNY' } });
    }
    if (req.method === 'DELETE' && url.pathname === '/api/session') {
      state.sessionsRevoked += 1;
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models') {
      return json(200, { object: 'list', data: models.filter(m => !state.hidden.has(m.id)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/assets') {
      const bytes = await readBody(req);
      const id = `asset_${++seq}`;
      state.assets.push({ id, bytes: bytes.length, type: String(req.headers['content-type']) });
      return json(201, { id, object: 'asset', kind: 'image', content_type: req.headers['content-type'], bytes: bytes.length, expires_at: Date.now() + 86400_000 });
    }
    if (req.method === 'POST' && url.pathname === '/api/generations') {
      state.posts += 1;
      const body = JSON.parse((await readBody(req)).toString('utf8')) as Record<string, unknown>;
      const crid = String(body.client_request_id ?? '');
      if (state.dropBeforeCreate > 0) {
        state.dropBeforeCreate -= 1;
        req.socket.destroy();
        return;
      }
      if (state.hidden.has(String(body.model))) {
        return json(409, { error: { code: 'model_unavailable', message: 'model is hidden' } });
      }
      const existing = [...state.tasks.values()].find(t => t.clientRequestId === crid);
      let task = existing;
      if (!task) {
        task = { id: `gen_${++seq}`, clientRequestId: crid, body, status: 'queued', polls: 0 };
        state.tasks.set(task.id, task);
      }
      if (state.dropNextResponses > 0) {
        state.dropNextResponses -= 1;
        req.socket.destroy();
        return;
      }
      return json(existing ? 200 : 202, { id: task.id, status: task.status, ...(existing ? { idempotent_replay: true } : {}) });
    }
    if (req.method === 'GET' && url.pathname === '/api/generations') {
      state.lookups += 1;
      const crid = url.searchParams.get('client_request_id');
      const rows = [...state.tasks.values()].filter(t => !crid || t.clientRequestId === crid);
      return json(200, { object: 'list', data: rows.map(t => ({ id: t.id, client_request_id: t.clientRequestId, status: t.status, stage: t.status })) });
    }
    const del = /^\/api\/generations\/([\w-]+)\/content$/.exec(url.pathname);
    if (req.method === 'DELETE' && del) {
      state.contentDeleted.add(del[1]);
      res.writeHead(204).end();
      return;
    }
    const m = /^\/api\/generations\/([\w-]+)(\/content)?$/.exec(url.pathname);
    if (req.method === 'GET' && m) {
      const task = state.tasks.get(m[1]);
      if (!task) return json(404, { error: { code: 'not_found' } });
      if (m[2]) {
        if (state.contentDeleted.has(task.id)) return json(410, { error: { code: 'content_deleted' } });
        if (task.status !== 'succeeded') return json(404, { error: { code: 'not_ready' } });
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(VALID_MP4_BUFFER.length) });
        res.end(VALID_MP4_BUFFER);
        return;
      }
      task.polls += 1;
      if (task.status === 'queued' || task.status === 'running') {
        if (state.failNext) {
          state.failNext = false;
          task.status = 'failed';
        } else if (!state.hold && task.polls >= (opts.pollsUntilDone ?? 2)) {
          task.status = 'succeeded';
        } else {
          task.status = task.polls === 1 ? 'queued' : 'running';
        }
      }
      return json(200, {
        id: task.id, client_request_id: task.clientRequestId, status: task.status, stage: task.status,
        ...(task.status === 'running' ? { progress: 50 } : {}), poll_after_ms: 5000,
        ...(task.status === 'succeeded' ? { charged_usd: 0.25, billed_seconds: 5, poll_after_ms: null,
          content: { url: `/api/generations/${task.id}/content`, bytes: VALID_MP4_BUFFER.length,
            sha256: createHash('sha256').update(VALID_MP4_BUFFER).digest('hex'), content_type: 'video/mp4' } } : {}),
        ...(task.status === 'failed' ? { charged_usd: 0, charged_quota: 0, error: { code: 'upstream_failed', message: '上游生成失败' } } : {}),
      });
    }
    return json(404, { error: { code: 'not_found' } });
  });
  server.listen(opts.port ?? 0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    token,
    state,
    server,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
