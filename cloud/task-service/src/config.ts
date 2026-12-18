import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type Env = Record<string, string | undefined>;

export interface PricingEntry {
  /** What we pay the supplier per generated second (USD). Optional if the supplier's /v1/models reports it. */
  cost_usd_per_second?: number;
  /** What we charge the customer per generated second (USD). Optional: falls back to cost x default_markup. */
  price_usd_per_second?: number;
}
export interface Pricing {
  quota_per_usd: number;
  default_markup: number;
  /** keyed by "<supplier>/<model>" */
  models: Record<string, PricingEntry>;
}

export interface SupplierConfig {
  id: string;
  kind: 'tokenfree';
  baseUrl: string;
  apiKey: string | undefined;
}

export type WalletConfig =
  | { kind: 'local'; initialBalances?: Record<string, number> }
  | { kind: 'newapi'; url: string; pat: string };

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /** TEST-ONLY client auth: shared service key + X-Rainbow-Account header. */
  serviceKey: string;
  adminKey: string;
  wallet: WalletConfig;
  suppliers: SupplierConfig[];
  pricing: Pricing;
  pollMinMs: number;
  pollMaxMs: number;
  pollBackoffMaxMs: number;
  taskDeadlineMs: number;
  submitTimeoutMs: number;
  requestTimeoutMs: number;
  downloadTimeoutMs: number;
  downloadMaxAttempts: number;
  catalogTtlMs: number;
  workerTickMs: number;
  maxVideoBytes: number;
}

const num = (v: string | undefined, d: number): number => {
  if (v === undefined || v === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`invalid number: ${v}`);
  return n;
};

export function loadPricing(path: string): Pricing {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Pricing;
  if (!raw.quota_per_usd || !raw.models) throw new Error(`invalid pricing file ${path}`);
  return { quota_per_usd: raw.quota_per_usd, default_markup: raw.default_markup ?? 1, models: raw.models };
}

/** Build config from environment. Secrets are only ever read from env, never from files in the repo. */
export function loadConfig(env: Env): Config {
  const required = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const walletKind = env.RTV_WALLET ?? 'local';
  const wallet: WalletConfig = walletKind === 'newapi'
    ? { kind: 'newapi', url: required('NEWAPI_URL'), pat: required('NEWAPI_ADMIN_PAT') }
    : { kind: 'local' };
  const pricingPath = env.RTV_PRICING_FILE ?? resolve(import.meta.dirname, '../config/pricing.json');
  return {
    host: env.RTV_HOST ?? '127.0.0.1',
    port: num(env.RTV_PORT, 3310),
    dataDir: required('RTV_DATA_DIR'),
    serviceKey: required('RTV_SERVICE_KEY'),
    adminKey: required('RTV_ADMIN_KEY'),
    wallet,
    suppliers: [{
      id: 'tokenfree',
      kind: 'tokenfree',
      baseUrl: env.TOKENFREE_BASE_URL ?? 'https://creative.tokenfree.dev',
      apiKey: env.TOKENFREE_API_KEY,
    }],
    pricing: loadPricing(pricingPath),
    // Supplier guidance: poll every 8–10 s.
    pollMinMs: num(env.RTV_POLL_MIN_MS, 8_000),
    pollMaxMs: num(env.RTV_POLL_MAX_MS, 10_000),
    pollBackoffMaxMs: num(env.RTV_POLL_BACKOFF_MAX_MS, 60_000),
    taskDeadlineMs: num(env.RTV_TASK_DEADLINE_MS, 60 * 60_000),
    submitTimeoutMs: num(env.RTV_SUBMIT_TIMEOUT_MS, 60_000),
    requestTimeoutMs: num(env.RTV_REQUEST_TIMEOUT_MS, 30_000),
    downloadTimeoutMs: num(env.RTV_DOWNLOAD_TIMEOUT_MS, 10 * 60_000),
    downloadMaxAttempts: num(env.RTV_DOWNLOAD_MAX_ATTEMPTS, 6),
    catalogTtlMs: num(env.RTV_CATALOG_TTL_MS, 10 * 60_000),
    workerTickMs: num(env.RTV_WORKER_TICK_MS, 1_000),
    maxVideoBytes: num(env.RTV_MAX_VIDEO_BYTES, 2 * 1024 ** 3),
  };
}
