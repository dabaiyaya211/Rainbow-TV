// Rainbow sub2api → task-service bridge for text AI (RAI-52).
//
// The desktop app's text-AI traffic goes client → task-service → sub2api
// (this file). The client never sees a sub2api key: it keeps its Rainbow
// session token (rtv_…) and the task-service turns that into the sub2api
// `sk-` key that belongs to the same account.
//
// Endpoints served here (mounted under /api/text/):
//   GET  /api/text/v1/models              OpenAI-style {object:"list", data:[{id, …, default?}]}
//   POST /api/text/v1/chat/completions    OpenAI-style chat completions (stream + non-stream)
//
// How the per-account `sk-` key is obtained:
//   1. POST /api/session (auth.ts) stores the customer's sub2api refresh token
//      in text_auth at login.
//   2. On first text call we exchange it at POST /api/v1/auth/refresh for an
//      access token, then GET /api/v1/keys to reuse an existing key or
//      POST /api/v1/keys to create one (name RTV_TEXT_KEY_NAME, optional group).
//   3. The `sk-` key is stored in text_auth and reused until sub2api rejects it;
//      then we drop it and mint a new one from the refresh token.
//
// Billing is entirely sub2api's: it debits the customer's sub2api balance by
// token usage. When the balance is too low sub2api answers 403 billing_error
// "insufficient balance"; we translate that to HTTP 402 with
// error.code = "insufficient_balance" so the client shows the stock
// "余额不足" prompt (docs/cloud/rainbow-api-v1.md).
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Store } from './db.ts';

export interface TextChatRequest {
  model?: string;
  messages?: Array<{ role: string; content: unknown }>;
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  [k: string]: unknown;
}

export interface TextChatResult {
  status: number;
  body?: unknown;
  streamBody?: ReadableStream<Uint8Array> | null;
  streamHeaders?: Record<string, string>;
}

export interface TextGateway {
  models(accountId: string): Promise<{ object: 'list'; data: Array<Record<string, unknown>> }>;
  chat(accountId: string, req: TextChatRequest): Promise<TextChatResult>;
}

interface TokenPair { access_token: string; refresh_token?: string }

/** True when a sub2api error body means "the customer is out of balance". */
function isInsufficientBalance(status: number, body: unknown): boolean {
  if (status !== 402 && status !== 403) return false;
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  return /insufficient\s+balance|INSUFFICIENT_BALANCE/i.test(text);
}

/** OpenAI-style 402 the client already understands (LinkError → "余额不足"). */
function insufficientBalanceBody(): Record<string, unknown> {
  return { error: { code: 'insufficient_balance', type: 'insufficient_balance', message: 'insufficient balance' } };
}

export function createSub2ApiTextGateway(opts: {
  store: Store;
  /** sub2api base URL, e.g. http://127.0.0.1:3350 */
  sub2apiUrl: string;
  /** Ordered model ids; the first one the key can see is marked default. */
  defaultModels: string[];
  /** sub2api group id for the created key (undefined = no group). */
  groupId?: number;
  /** Name for the per-customer key inside sub2api. */
  keyName?: string;
  /** Fetch override for tests. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}): TextGateway {
  const base = opts.sub2apiUrl.replace(/\/+$/, '');
  const fetcher = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const keyName = opts.keyName ?? 'rainbow-text';

  /** Exchange the stored refresh token for a fresh access token. */
  async function accessToken(accountId: string): Promise<{ access: string; refresh?: string }> {
    const row = opts.store.getTextAuth(accountId);
    if (!row?.refresh_token) throw new Error('no sub2api session for this account; sign in again');
    const res = await fetcher(`${base}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: row.refresh_token }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      // Refresh token dead (expired/revoked): drop it so the next sign-in refills it.
      if (res.status === 401 || res.status === 403) opts.store.putTextAuth(accountId, '');
      throw new Error(`sub2api token refresh failed: HTTP ${res.status}`);
    }
    const j = await res.json() as { data?: TokenPair };
    const access = j.data?.access_token;
    if (!access) throw new Error('sub2api token refresh returned no access_token');
    const refresh = typeof j.data?.refresh_token === 'string' ? j.data.refresh_token : undefined;
    return { access, refresh };
  }

  /** List the customer's sub2api api-keys with their access token. */
  async function listKeys(access: string): Promise<Array<{ id?: number; key?: string; name?: string; status?: string }>> {
    const res = await fetcher(`${base}/api/v1/keys`, {
      headers: { authorization: `Bearer ${access}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`sub2api key list failed: HTTP ${res.status}`);
    const j = await res.json() as { data?: { items?: Array<{ id?: number; key?: string; name?: string; status?: string }> } };
    return j.data?.items ?? [];
  }

  async function createKey(access: string): Promise<string> {
    const body: Record<string, unknown> = { name: keyName };
    if (opts.groupId !== undefined) body.group_id = opts.groupId;
    const res = await fetcher(`${base}/api/v1/keys`, {
      method: 'POST',
      headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`sub2api key create failed: HTTP ${res.status}`);
    const j = await res.json() as { data?: { key?: string } };
    const key = j.data?.key;
    if (!key) throw new Error('sub2api key create returned no key');
    return key;
  }

  /**
   * The `sk-` key for this account: cached in text_auth; minted on first use.
   * A cached key that sub2api rejects (401) is dropped and re-minted once.
   */
  async function apiKeyFor(accountId: string): Promise<string> {
    const row = opts.store.getTextAuth(accountId);
    if (row?.api_key) return row.api_key;
    const { access, refresh } = await accessToken(accountId);
    if (refresh) opts.store.putTextAuth(accountId, refresh);
    // Reuse a key we made before (e.g. after a restart lost nothing — api_key
    // is persisted — but a second browser session may have created one).
    const existing = (await listKeys(access)).find((k) => k.key && k.status !== 'disabled' && k.name === keyName) ??
      (await listKeys(access)).find((k) => k.key && k.status !== 'disabled');
    const key = existing?.key ?? await createKey(access);
    opts.store.putTextAuth(accountId, refresh ?? row?.refresh_token ?? '', key);
    return key;
  }

  /** For a 401 from /v1/*: forget the cached key and mint a fresh one. */
  async function renewApiKey(accountId: string): Promise<string> {
    opts.store.clearTextApiKey(accountId);
    return apiKeyFor(accountId);
  }

  async function upstream(path: string, init: RequestInit, accountId: string, allowRetry: boolean): Promise<Response> {
    let key = await apiKeyFor(accountId);
    let res = await fetcher(`${base}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${key}`, ...(init.headers ?? {}) },
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 && allowRetry) {
      key = await renewApiKey(accountId);
      res = await fetcher(`${base}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${key}`, ...(init.headers ?? {}) },
        signal: init.signal ?? AbortSignal.timeout(timeoutMs),
      });
    }
    return res;
  }

  return {
    async models(accountId) {
      const res = await upstream('/v1/models', { method: 'GET' }, accountId, true);
      const text = await res.text();
      let j: { data?: Array<Record<string, unknown>> };
      try { j = JSON.parse(text) as typeof j; } catch { throw new Error(`sub2api models failed: HTTP ${res.status}`); }
      if (!res.ok) throw new Error(`sub2api models failed: HTTP ${res.status}`);
      const visible = new Map((j.data ?? []).map((m) => [String(m.id), m]));
      const ordered: Array<Record<string, unknown>> = [];
      const seen = new Set<string>();
      for (const id of opts.defaultModels) {
        const m = visible.get(id);
        if (m && !seen.has(id)) {
          ordered.push({ ...m, object: 'model', created: 0, owned_by: 'rainbow', default: true });
          seen.add(id);
        }
      }
      for (const m of j.data ?? []) {
        const id = String(m.id);
        if (!seen.has(id)) ordered.push({ ...m, object: 'model', created: 0, owned_by: 'rainbow' });
      }
      return { object: 'list', data: ordered };
    },

    async chat(accountId, req) {
      const stream = req.stream === true;
      const res = await upstream('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...req, stream }),
      }, accountId, true);
      if (stream && res.ok && res.body) {
        return { status: res.status, streamBody: res.body, streamHeaders: { 'content-type': 'text/event-stream' } };
      }
      const text = await res.text();
      let body: unknown;
      try { body = JSON.parse(text); } catch { body = { error: { message: text.slice(0, 500) } }; }
      // sub2api says "insufficient balance" as 403 billing_error; the client
      // expects the stock 402 insufficient_balance shape (LinkError).
      if (isInsufficientBalance(res.status, body)) {
        return { status: 402, body: insufficientBalanceBody() };
      }
      return { status: res.status, body };
    },
  };
}

/** HTTP handler for /api/text/* routes. */
export async function handleTextRoute(
  gw: TextGateway,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  account: string,
  readJson: () => Promise<unknown>,
  send: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void,
): Promise<boolean> {
  if (!path.startsWith('/api/text/')) return false;
  if (method === 'GET' && path === '/api/text/v1/models') {
    try {
      const out = await gw.models(account);
      return send(res, 200, out), true;
    } catch (err) {
      return send(res, 502, { error: { code: 'text_gateway_error', message: (err as Error).message } }), true;
    }
  }
  if (method === 'POST' && path === '/api/text/v1/chat/completions') {
    try {
      const body = (await readJson()) as TextChatRequest;
      const r = await gw.chat(account, body ?? {});
      if (r.streamBody) {
        res.writeHead(r.status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...r.streamHeaders });
        const reader = r.streamBody.getReader();
        const pump = async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              res.write(value);
            }
          } catch { /* client went away */ }
          res.end();
        };
        void pump();
        return true;
      }
      return send(res, r.status, r.body), true;
    } catch (err) {
      return send(res, 502, { error: { code: 'text_gateway_error', message: (err as Error).message } }), true;
    }
  }
  return send(res, 404, { error: { code: 'not_found' } }), true;
}
