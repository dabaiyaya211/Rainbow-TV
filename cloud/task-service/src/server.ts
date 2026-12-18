import { timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Catalog } from './catalog.ts';
import { type Config, LivePricing } from './config.ts';
import { Store } from './db.ts';
import { buildSuppliers } from './suppliers/registry.ts';
import type { SupplierAdapter } from './suppliers/types.ts';
import { TaskService } from './tasks.ts';
import { LocalWallet, NewApiWallet, type Wallet } from './wallet.ts';

export interface App {
  server: Server;
  url: string;
  tasks: TaskService;
  store: Store;
  wallet: Wallet;
  stop(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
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
  const wallet: Wallet = opts.wallet ?? (cfg.wallet.kind === 'newapi' ? new NewApiWallet(cfg.wallet.url, cfg.wallet.pat) : new LocalWallet(store));
  const live = cfg.pricingFile ? new LivePricing(cfg.pricingFile, cfg.pricing) : undefined;
  const catalog = new Catalog(suppliers, live ? () => live.get() : () => cfg.pricing, cfg.catalogTtlMs);
  const tasks = new TaskService(store, wallet, suppliers, catalog, cfg);
  tasks.recoverOnStartup();

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://local');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';

    if (path === '/healthz') return send(res, 200, { ok: true, wallet: wallet.kind, suppliers: [...suppliers.keys()] });

    if (path.startsWith('/admin/')) {
      if (!bearerMatches(req, cfg.adminKey)) return send(res, 401, { error: { code: 'unauthorized' } });
      if (method === 'GET' && path === '/admin/reconcile') return send(res, 200, tasks.reconcile());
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
      return send(res, 404, { error: { code: 'not_found' } });
    }

    if (path.startsWith('/api/')) {
      // TEST-ONLY auth: one shared service key plus the New API user id in X-Rainbow-Account.
      // The customer-facing login (New API user tokens) is a later milestone.
      if (!bearerMatches(req, cfg.serviceKey)) return send(res, 401, { error: { code: 'unauthorized' } });
      const account = String(req.headers['x-rainbow-account'] ?? '');
      if (!/^[\w-]{1,64}$/.test(account)) return send(res, 400, { error: { code: 'invalid_request', message: 'X-Rainbow-Account header required' } });

      if (method === 'GET' && path === '/api/models') {
        const { models, suppliers: st } = await catalog.list();
        return send(res, 200, {
          object: 'list',
          data: models.map((m) => ({
            id: m.id, supplier: m.supplier, model: m.model, available: m.available, unavailable_reason: m.unavailableReason ?? null,
            min_seconds: m.minSeconds ?? null, max_seconds: m.maxSeconds ?? null, resolutions: m.resolutions ?? null,
            price_per_second: { quota: m.priceQuotaPerSecond, usd: m.priceUsdPerSecond },
          })),
          suppliers: st,
        });
      }
      if (method === 'GET' && path === '/api/account') {
        const balance = await wallet.balance(account);
        return send(res, 200, { account_id: account, balance_quota: balance, balance_usd: balance / cfg.pricing.quota_per_usd, quota_per_usd: cfg.pricing.quota_per_usd });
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
      if (m && method === 'GET') {
        const t = store.getTaskForAccount(account, m[1]);
        if (!t || t.status !== 'succeeded' || !t.video_path) return send(res, 404, { error: { code: 'not_ready' } });
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(t.video_bytes ?? ''), 'x-content-sha256': t.video_sha256 ?? '' });
        createReadStream(t.video_path).pipe(res);
        return;
      }
    }
    return send(res, 404, { error: { code: 'not_found' } });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: Error & { status?: number }) => {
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
    server, store, tasks, wallet,
    url: `http://${addr.address}:${addr.port}`,
    async stop() {
      if (timer) clearInterval(timer);
      // let an in-progress tick finish
      for (let i = 0; i < 50 && (tasks as unknown as { ticking: boolean }).ticking; i++) await new Promise((r) => setTimeout(r, 20));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
