import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Config, loadPricing } from '../src/config.ts';
import { startApp, type App } from '../src/server.ts';
import { TokenFreeAdapter } from '../src/suppliers/tokenfree.ts';
import { LocalWallet, type Wallet } from '../src/wallet.ts';
import { startMockUpstream, type MockOptions, type MockUpstream } from '../mock/tokenfree-mock.ts';

export const ACCOUNT = '42';
export const QUOTA_PER_USD = 500_000;
export const MOCK_KEY = 'mock-key-not-a-secret';

export interface Env {
  mock: MockUpstream;
  app: App;
  cfg: Config;
  dataDir: string;
  call(method: string, path: string, body?: unknown, account?: string): Promise<{ status: number; body: any }>;
  admin(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
  waitFor(id: string, statuses: string[], timeoutMs?: number): Promise<any>;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

export function testConfig(dataDir: string, over: Partial<Config> = {}): Config {
  return {
    host: '127.0.0.1', port: 0, dataDir,
    serviceKey: 'svc-test-key', adminKey: 'admin-test-key',
    wallet: { kind: 'local' },
    suppliers: [],
    pricing: loadPricing(resolve(import.meta.dirname, '../config/pricing.json')),
    pollMinMs: 30, pollMaxMs: 60, pollBackoffMaxMs: 200, taskDeadlineMs: 30_000,
    submitTimeoutMs: 400, requestTimeoutMs: 1_000, downloadTimeoutMs: 2_000, downloadMaxAttempts: 3,
    catalogTtlMs: 60_000, workerTickMs: 15, maxVideoBytes: 50 * 1024 * 1024,
    relay: { port: 0, host: '127.0.0.1', allowHttp: true, secret: 'relay-test-secret', urlTtlMs: 60_000, maxAssetBytes: 1024 * 1024, unusedTtlMs: 60 * 60_000 },
    videoRetentionMs: 60 * 60_000, sessionTtlMs: 60 * 60_000,
    ...over,
  };
}

export async function startEnv(o: { balanceUsd?: number; cfg?: Partial<Config>; mock?: Partial<MockOptions>; wallet?: (app: { cfg: Config }) => Wallet | undefined } = {}): Promise<Env> {
  const dataDir = mkdtempSync(join(tmpdir(), 'rtv-task-'));
  const mock = await startMockUpstream({ apiKey: MOCK_KEY, hangMs: 1_500, ...o.mock });
  const cfg = testConfig(dataDir, o.cfg);
  const makeSuppliers = () => new Map([['tokenfree', new TokenFreeAdapter({
    baseUrl: mock.url, apiKey: MOCK_KEY, submitTimeoutMs: cfg.submitTimeoutMs, requestTimeoutMs: cfg.requestTimeoutMs,
    downloadTimeoutMs: cfg.downloadTimeoutMs, maxVideoBytes: cfg.maxVideoBytes,
  })]]);
  let app = await startApp(cfg, { suppliers: makeSuppliers(), wallet: o.wallet?.({ cfg }) });
  if (app.wallet instanceof LocalWallet) app.wallet.setBalance(ACCOUNT, Math.round((o.balanceUsd ?? 10) * QUOTA_PER_USD));

  const env: Env = {
    mock, cfg, dataDir,
    get app() { return app; },
    async call(method, path, body, account = ACCOUNT) {
      const res = await fetch(app.url + path, {
        method, headers: { authorization: `Bearer ${cfg.serviceKey}`, 'x-rainbow-account': account, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const ct = res.headers.get('content-type') ?? '';
      return { status: res.status, body: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
    },
    async admin(method, path, body) {
      const res = await fetch(app.url + path, { method, headers: { authorization: `Bearer ${cfg.adminKey}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    },
    async waitFor(id, statuses, timeoutMs = 8_000) {
      const end = Date.now() + timeoutMs;
      let last: any;
      while (Date.now() < end) {
        last = (await env.admin('GET', `/admin/generations/${id}`)).body;
        if (statuses.includes(last.status)) return last;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`task ${id} did not reach ${statuses.join('|')} (last: ${last?.status} ${JSON.stringify(last?.events?.slice(-3))})`);
    },
    async restart() {
      await app.stop();
      app = await startApp(cfg, { suppliers: makeSuppliers() });
    },
    async stop() {
      await app.stop();
      await mock.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  } as Env;
  return env;
}

export const usd = (quota: number): number => quota / QUOTA_PER_USD;
