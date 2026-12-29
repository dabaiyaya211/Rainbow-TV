import { timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { AssetService, HttpError, readBody } from './assets.ts';
import { Sessions } from './auth.ts';
import { RedeemService } from './redeem.ts';
import { S3BlobStore } from './storage.ts';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Catalog, type CatalogModel } from './catalog.ts';
import { type Config, LivePricing } from './config.ts';
import { Store } from './db.ts';
import { buildSuppliers } from './suppliers/registry.ts';
import type { SupplierAdapter } from './suppliers/types.ts';
import { TaskService } from './tasks.ts';
import { TextService } from './text.ts';
import { LocalWallet, Sub2ApiWallet, type Wallet } from './wallet.ts';

export interface App {
  server: Server;
  url: string;
  tasks: TaskService;
  store: Store;
  wallet: Wallet;
  assets: AssetService;
  sessions: Sessions;
  redeem: RedeemService;
  text: TextService;
  stop(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(text);
}

async function readJson(req: IncomingMessage, limit = 256 * 1024): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c as Buffer);
  }
  if (size === 0) return undefined;
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}

function bearerMatches(req: IncomingMessage, secret: string): boolean {
  const h = req.headers.authorization ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface StartOptions {
  /** Override adapters (tests). */
  suppliers?: Map<string, SupplierAdapter>;
  wallet?: Wallet;
  /** Run the background poller (default true). */
  worker?: boolean;
}

export async function startApp(cfg: Config, opts: StartOptions = {}): Promise<App> {
  const store = new Store(cfg.dataDir);
  const suppliers = opts.suppliers ?? buildSuppliers(cfg);
  const wallet: Wallet = opts.wallet ?? (cfg.wallet.kind === 'sub2api' ? new Sub2ApiWallet(cfg.wallet.url, cfg.wallet.adminKey, cfg.pricing.quota_per_usd) : new LocalWallet(store));
  const live = cfg.pricingFile ? new LivePricing(cfg.pricingFile, cfg.pricing) : undefined;
  const catalog = new Catalog(suppliers, live ? () => live.get() : () => cfg.pricing, cfg.catalogTtlMs);
  const { assetStore } = cfg;
  const assets = new AssetService(store, cfg.relay, assetStore?.kind === 's3' ? new S3BlobStore(assetStore) : undefined);
  await assets.startRelay();
  const sessions = new Sessions(store, cfg.sessionTtlMs, cfg.wallet.kind === 'sub2api' ? cfg.wallet.url : undefined);
  const tasks = new TaskService(store, wallet, suppliers, catalog, cfg, assets);
  tasks.recoverOnStartup();
  const redeem = new RedeemService(store, wallet, cfg);
  const text = new TextService(
    store, wallet,
    live ? () => live.get() : () => cfg.pricing,
    {
      upstreamUrl: cfg.text?.upstream_url ?? '',
      upstreamKey: cfg.text?.upstream_key,
      enabled: cfg.text?.enabled !== false,
      timeoutMs: cfg.text?.request_timeout_ms ?? 120_000,
    },
    cfg.pricing.quota_per_usd,
    cfg.pricing.cny,
  );
  const stuckTopups = redeem.recoverOnStartup();
  if (stuckTopups > 0) console.warn(`[task-service] ${stuckTopups} top-up(s) were in flight at the last stop; marked unknown for review (GET /admin/topups)`);

  /** Customer view of a catalog entry (only on-sale models reach this). */
  const modelView = (m: CatalogModel): Record<string, unknown> => ({
    id: m.id, object: 'model', display_name: m.displayName,
    durations: { min: m.minSeconds ?? null, max: m.maxSeconds ?? null, ...(m.allowedSeconds ? { allowed: m.allowedSeconds } : {}) },
    resolutions: m.resolutions ?? [], qualities: m.qualities, ratios: m.ratios ?? null, inputs: m.inputs,
    defaults: m.defaults,
    price_per_second: { quota: m.priceQuotaPerSecond, usd: m.priceUsdPerSecond, cny: Math.round(m.priceUsdPerSecond * cfg.pricing.cny.cny_per_usd * 10_000) / 10_000 },
    // kept for M0-B clients
    min_seconds: m.minSeconds ?? null, max_seconds: m.maxSeconds ?? null,
  });

  /**
   * Who is calling /api/*: a customer session token (Bearer rtv_...), or - internal
   * test tools only - the shared service key plus X-Rainbow-Account.
   */
  const callerAccount = (req: IncomingMessage): string | { status: number; code: string; message?: string } => {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
    if (!m) return { status: 401, code: 'unauthorized', message: 'log in first (POST /api/session)' };
    const fromSession = sessions.accountFor(m[1]);
    if (fromSession) return fromSession;
    if (bearerMatches(req, cfg.serviceKey)) {
      const account = String(req.headers['x-rainbow-account'] ?? '');
      if (!/^[\w-]{1,64}$/.test(account)) return { status: 400, code: 'invalid_request', message: 'X-Rainbow-Account header required' };
      return account;
    }
    return { status: 401, code: 'unauthorized', message: 'session expired or invalid; log in again' };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://local');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';

    if (path === '/healthz') return send(res, 200, { ok: true, wallet: wallet.kind, suppliers: [...suppliers.keys()] });

    if (path.startsWith('/admin/')) {
      if (!bearerMatches(req, cfg.adminKey)) return send(res, 401, { error: { code: 'unauthorized' } });
      if (method === 'GET' && path === '/admin/reconcile') {
        const base = tasks.reconcile() as { ok: boolean; problems: unknown[] };
        const rr = redeem.reconcile();
        return send(res, 200, { ...base, ok: base.ok && rr.ok, topups: rr.totals, problems: [...base.problems, ...rr.problems] });
      }
      if (path.startsWith('/admin/redeem') || path.startsWith('/admin/topups')) {
        if (method === 'POST' && path === '/admin/redeem/batches') return send(res, 201, redeem.createBatch(await readJson(req)));
        if (method === 'GET' && path === '/admin/redeem/batches') return send(res, 200, { data: redeem.listBatches() });
        if (method === 'GET' && path === '/admin/redeem/codes') {
          const q = url.searchParams;
          return send(res, 200, { data: redeem.listCodes({ status: q.get('status') ?? undefined, batch_id: q.get('batch_id') ?? undefined, account_id: q.get('account_id') ?? undefined, limit: Number(q.get('limit')) || undefined }) });
        }
        // Look up one code by what a person sends you (the full code), without putting it in a URL.
        if (method === 'POST' && path === '/admin/redeem/lookup') {
          const row = redeem.findCode(String(((await readJson(req)) as { code?: unknown } | undefined)?.code ?? ''));
          return row ? send(res, 200, redeem.codeDetail(row)) : send(res, 404, { error: { code: 'not_found', message: 'no such code' } });
        }
        const cm = /^\/admin\/redeem\/codes\/(rc_[0-9a-f]{12})(\/void)?$/.exec(path);
        if (cm && method === 'GET' && !cm[2]) { const row = redeem.findCode(cm[1]); return row ? send(res, 200, redeem.codeDetail(row)) : send(res, 404, { error: { code: 'not_found' } }); }
        if (cm && method === 'POST' && cm[2]) return send(res, 200, redeem.voidCode(cm[1], ((await readJson(req)) as { reason?: unknown } | undefined)?.reason));
        if (method === 'GET' && path === '/admin/topups') return send(res, 200, { data: redeem.listTopups() });
        const tm = /^\/admin\/topups\/(\d+)\/resolve$/.exec(path);
        if (tm && method === 'POST') return send(res, 200, await redeem.resolveTopup(Number(tm[1]), await readJson(req)));
        return send(res, 404, { error: { code: 'not_found' } });
      }
      if (method === 'GET' && path === '/admin/generations') {
        const status = url.searchParams.get('status');
        const rows = status ? store.tasksWithStatus(status.split(',') as never) : store.listTasks(200);
        return send(res, 200, { data: rows.map((t) => tasks.view(t)).map((v, i) => ({ ...v, account_id: rows[i].account_id, upstream_id: rows[i].upstream_id, review_reason: rows[i].review_reason })) });
      }
      if ((method === 'POST' && path === '/admin/catalog/refresh') || (method === 'GET' && path === '/admin/catalog')) {
        if (method === 'POST') await catalog.refresh(true);
        return send(res, 200, { ...(await catalog.list({ includeHidden: true })), pricing_file_error: live?.lastError ?? null });
      }
      let m = /^\/admin\/generations\/([\w-]+)$/.exec(path);
      if (m && method === 'GET') {
        const t = store.getTask(m[1]);
        return t ? send(res, 200, tasks.adminView(t)) : send(res, 404, { error: { code: 'not_found' } });
      }
      m = /^\/admin\/generations\/([\w-]+)\/resolve$/.exec(path);
      if (m && method === 'POST') {
        const r = await tasks.resolve(m[1], (await readJson(req) ?? {}) as Record<string, unknown>);
        return send(res, r.status, r.body);
      }
      // ---- text AI admin ----
      if (method === 'GET' && path === '/admin/text/models') return send(res, 200, text.listModels());
      if (method === 'GET' && path === '/admin/text/requests') {
        const account = url.searchParams.get('account');
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
        const rows = account ? store.listTextRequests(account, limit) : store.db.prepare('SELECT * FROM text_requests ORDER BY created_at DESC LIMIT ?').all(limit) as never[];
        return send(res, 200, { data: (rows as never[]).map((r) => text.adminView(r)) });
      }
      const tr = /^\/admin\/text\/requests\/([\w-]+)$/.exec(path);
      if (tr && method === 'GET') {
        const row = store.getTextRequest(tr[1]);
        return row ? send(res, 200, text.adminView(row)) : send(res, 404, { error: { code: 'not_found' } });
      }
      const tg = /^\/admin\/accounts\/([\w-]{1,64})\/gift$/.exec(path);
      if (tg && method === 'GET') return send(res, 200, text.giftView(tg[1]));
      if (tg && method === 'POST') {
        const b = (await readJson(req) ?? {}) as { quota?: unknown; usd?: unknown; amount_quota?: unknown; note?: unknown };
        const quota = typeof b.amount_quota === 'number' ? Math.floor(b.amount_quota)
          : typeof b.quota === 'number' ? Math.floor(b.quota)
          : typeof b.usd === 'number' ? Math.round(b.usd * cfg.pricing.quota_per_usd) : NaN;
        if (!Number.isFinite(quota) || quota <= 0) return send(res, 400, { error: { code: 'invalid_request', message: 'amount_quota, quota, or usd (>0) required' } });
        store.addGift(tg[1], quota);
        return send(res, 200, text.giftView(tg[1]));
      }
      // Issue a customer session without a password (tests / demo accounts in the local wallet).
      m = /^\/admin\/accounts\/([\w-]{1,64})\/sessions$/.exec(path);
      if (m && method === 'POST') return send(res, 201, sessions.issue(m[1], 'admin'));
      if (method === 'GET' && path === '/admin/spend') return send(res, 200, tasks.spendSummary());
      if (method === 'GET' && path === '/admin/suppliers/usage') {
        const out: Record<string, unknown> = {};
        for (const [id, a] of suppliers) {
          if (!a.usage) { out[id] = { supported: false }; continue; }
          try { out[id] = { supported: true, at: Date.now(), ...(await a.usage()) }; } catch (err) { out[id] = { supported: true, error: (err as Error).message }; }
        }
        return send(res, 200, out);
      }
      if (method === 'GET' && path === '/admin/assets') {
        return send(res, 200, { relay: { store: assets.blob.kind, base_url: assets.baseUrl, listen_url: assets.relayListenUrl, links_usable: assets.linksUsable, recent_requests: assets.relayLog.slice(-100) }, data: store.listAssets(200).map((a) => ({ ...assets.view(a), account_id: a.account_id, fetch_count: a.fetch_count, last_fetch_at: a.last_fetch_at, delete_reason: a.delete_reason })) });
      }
      return send(res, 404, { error: { code: 'not_found' } });
    }

    if (path.startsWith('/api/')) {
      if (path === '/api/session' && method === 'POST') {
        const s = await sessions.login(await readJson(req), req.socket.remoteAddress);
        return send(res, 201, { token: s.token, account_id: s.account_id, expires_at: s.expires_at });
      }
      const who = callerAccount(req);
      if (typeof who !== 'string') return send(res, who.status, { error: { code: who.code, message: who.message } });
      const account = who;

      if (path === '/api/session' && method === 'DELETE') {
        sessions.revoke((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
        res.writeHead(204).end();
        return;
      }
      if (method === 'GET' && path === '/api/models') {
        const { models, suppliers: st } = await catalog.list();
        const fetchedAt = st.map((x) => x.fetchedAt).filter((x): x is number => x !== null);
        return send(res, 200, { object: 'list', data: models.map(modelView), fetched_at: fetchedAt.length ? Math.min(...fetchedAt) : null });
      }
      if (method === 'GET' && path === '/api/account') {
        const balance = await wallet.balance(account);
        const q = cfg.pricing.quota_per_usd;
        return send(res, 200, { account_id: account, balance: redeem.balanceView(balance), quota_per_usd: q, balance_quota: balance, balance_usd: balance / q, gift: text.giftView(account) });
      }
      // ---- text AI ----
      if (method === 'GET' && path === '/api/text/models') {
        return send(res, 200, text.listModels());
      }
      if (method === 'POST' && path === '/api/text/chat') {
        const body = await readJson(req, 4 * 1024 * 1024);
        const r = await text.chat(account, body);
        if ('stream' in r) {
          // Pipe the web ReadableStream into the node response.
          const web = r.stream;
          res.writeHead(web.status, Object.fromEntries(web.headers.entries()));
          if (!web.body) { res.end(); return; }
          const reader = web.body.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              res.write(value);
            }
          } finally { res.end(); }
          return;
        }
        return send(res, r.status, r.body);
      }
      if (method === 'GET' && path === '/api/text/requests') {
        return send(res, 200, { object: 'list', data: text.listForAccount(account) });
      }
      const tm = /^\/api\/text\/requests\/([\w-]+)$/.exec(path);
      if (tm && method === 'GET') {
        const row = store.getTextRequest(tm[1]);
        return row && row.account_id === account ? send(res, 200, text.view(row)) : send(res, 404, { error: { code: 'not_found' } });
      }
      if (method === 'POST' && path === '/api/redeem') {
        const xff = redeem.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
        return send(res, 200, await redeem.redeem(account, xff || req.socket.remoteAddress || 'unknown', await readJson(req)));
      }
      if (method === 'GET' && path === '/api/topups') {
        return send(res, 200, { object: 'list', data: redeem.topupsForAccount(account) });
      }
      if (method === 'POST' && path === '/api/assets') {
        const body = await readBody(req, assets.maxBytes);
        const name = req.headers['x-filename'];
        const a = await assets.upload(account, body, req.headers['content-type'], typeof name === 'string' ? decodeURIComponent(name) : undefined);
        return send(res, 201, assets.view(a));
      }
      let am = /^\/api\/assets\/(asset_[a-f0-9]{32})$/.exec(path);
      if (am) {
        const a = store.getAsset(am[1]);
        if (!a || a.account_id !== account) return send(res, 404, { error: { code: 'not_found' } });
        if (method === 'GET') return send(res, 200, assets.view(a));
        if (method === 'DELETE') {
          if (store.activeUsesOfAsset(a.id) > 0) return send(res, 409, { error: { code: 'asset_in_use', message: 'a running generation still needs this file; it is deleted automatically when the generation ends' } });
          if (!a.deleted_at) await assets.delete(a, 'deleted by client');
          return send(res, 200, assets.view(store.getAsset(a.id)!));
        }
      }
      if (method === 'GET' && path === '/api/generations') {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
        const rows = store.listTasksForAccount(account, { active: url.searchParams.get('active') === 'true', clientRequestId: url.searchParams.get('client_request_id') ?? undefined, limit });
        return send(res, 200, { object: 'list', data: rows.map((t) => tasks.view(t)) });
      }
      if (method === 'POST' && path === '/api/generations') {
        const r = await tasks.create(account, await readJson(req));
        return send(res, r.status, r.body);
      }
      let m = /^\/api\/generations\/([\w-]+)$/.exec(path);
      if (m && method === 'GET') {
        const t = store.getTaskForAccount(account, m[1]);
        return t ? send(res, 200, tasks.view(t)) : send(res, 404, { error: { code: 'not_found' } });
      }
      m = /^\/api\/generations\/([\w-]+)\/ledger$/.exec(path);
      if (m && method === 'GET') {
        const t = store.getTaskForAccount(account, m[1]);
        if (!t) return send(res, 404, { error: { code: 'not_found' } });
        return send(res, 200, { data: store.ledgerForTask(t.id).map(({ cost_usd_micros: _c, ...r }) => r) });
      }
      m = /^\/api\/generations\/([\w-]+)\/content$/.exec(path);
      if (m && method === 'DELETE') {
        const r = await tasks.deleteContent(account, m[1]);
        return send(res, r.status, r.body);
      }
      if (m && method === 'GET') {
        const t = store.getTaskForAccount(account, m[1]);
        if (!t) return send(res, 404, { error: { code: 'not_found' } });
        if (t.video_deleted_at) return send(res, 410, { error: { code: 'content_deleted', message: 'the video was already removed from the server (saved by the client, or kept past the retention period)' } });
        if (t.status !== 'succeeded' || !t.video_path) return send(res, 404, { error: { code: 'not_ready' } });
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(t.video_bytes ?? ''), 'x-content-sha256': t.video_sha256 ?? '' });
        createReadStream(t.video_path).pipe(res);
        return;
      }
    }
    return send(res, 404, { error: { code: 'not_found' } });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: Error & { status?: number; code?: string }) => {
      if (err instanceof HttpError) { if (!res.headersSent) send(res, err.status, { error: { code: err.code, message: err.message, ...err.extra } }, err.extra.retry_after_ms ? { 'retry-after': String(Math.ceil(Number(err.extra.retry_after_ms) / 1000)) } : undefined); return; }
      if (!res.headersSent) send(res, err.status ?? 500, { error: { code: err.status ? 'bad_request' : 'internal_error', message: err.status ? err.message : 'internal error' } });
      if (!err.status) console.error('[task-service] request failed:', err.message);
    });
  });
  await new Promise<void>((resolve) => server.listen(cfg.port, cfg.host, resolve));
  const addr = server.address() as AddressInfo;

  let timer: NodeJS.Timeout | undefined;
  if (opts.worker !== false) {
    timer = setInterval(() => { tasks.tick().catch((err: Error) => console.error('[task-service] worker:', err.message)); }, cfg.workerTickMs);
  }

  return {
    server, store, tasks, wallet, assets, sessions, redeem, text,
    url: `http://${addr.address}:${addr.port}`,
    async stop() {
      if (timer) clearInterval(timer);
      // let an in-progress tick finish
      for (let i = 0; i < 50 && (tasks as unknown as { ticking: boolean }).ticking; i++) await new Promise((r) => setTimeout(r, 20));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await assets.stop();
      store.close();
    },
  };
}
