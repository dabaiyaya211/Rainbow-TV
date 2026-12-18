import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

export type Env = Record<string, string | undefined>;

export interface PricingEntry {
  /** What we pay the supplier per generated second (USD). Optional if the supplier's /v1/models reports it. */
  cost_usd_per_second?: number;
  /** What we charge the customer per generated second (USD). Optional: falls back to cost x default_markup. */
  price_usd_per_second?: number;
  /** Take the model off sale: not listed, no new tasks. Running tasks finish normally. */
  hidden?: boolean;
  /** Old/alternate supplier name for another model (e.g. muse-video -> muse-video-2.0). Always hidden from customers so one model is not listed twice. */
  alias_of?: string;
  /** Limits from the supplier's documentation, used when its /v1/models does not report them. */
  min_seconds?: number;
  max_seconds?: number;
  resolutions?: string[];
}

/**
 * What the customer pays when the supplier reports a FAILED generation.
 *  - refund_all (default): always refund the whole hold.
 *  - follow_upstream: charge the customer for what the supplier says it charged us
 *    (0 -> full refund). If the supplier does not say, use failure_charge_unreported.
 */
export type FailureBilling = 'refund_all' | 'follow_upstream';
export interface SupplierBilling {
  failure_billing?: FailureBilling;
  /** follow_upstream only: what to do when the supplier does not report a charge. Default refund_all. */
  failure_charge_unreported?: 'refund_all' | 'review';
}
export interface Pricing {
  quota_per_usd: number;
  default_markup: number;
  /** keyed by "<supplier>/<model>" */
  models: Record<string, PricingEntry>;
  /** keyed by supplier id */
  suppliers: Record<string, SupplierBilling>;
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
  /** Startup pricing. When pricingFile is set, edits to that file apply without a restart. */
  pricing: Pricing;
  pricingFile?: string;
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

const FAILURE_MODES = new Set(['refund_all', 'follow_upstream']);
const UNREPORTED_MODES = new Set(['refund_all', 'review']);

export function loadPricing(path: string): Pricing {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Pricing;
  if (!raw.quota_per_usd || !raw.models) throw new Error(`invalid pricing file ${path}`);
  const suppliers = raw.suppliers ?? {};
  for (const [id, b] of Object.entries(suppliers)) {
    if (id.startsWith('_') || !b || typeof b !== 'object') continue;
    if (b.failure_billing !== undefined && !FAILURE_MODES.has(b.failure_billing)) throw new Error(`${path}: suppliers.${id}.failure_billing must be refund_all or follow_upstream`);
    if (b.failure_charge_unreported !== undefined && !UNREPORTED_MODES.has(b.failure_charge_unreported)) throw new Error(`${path}: suppliers.${id}.failure_charge_unreported must be refund_all or review`);
  }
  return { quota_per_usd: raw.quota_per_usd, default_markup: raw.default_markup ?? 1, models: raw.models, suppliers };
}

export function failureRule(p: Pricing, supplier: string): Required<SupplierBilling> {
  const b = p.suppliers[supplier] ?? {};
  return { failure_billing: b.failure_billing ?? 'refund_all', failure_charge_unreported: b.failure_charge_unreported ?? 'refund_all' };
}

/**
 * Pricing that follows edits to the pricing file (hide a model, change a price,
 * change a failure rule) without restarting. A broken edit is ignored and the
 * last good version stays in force. quota_per_usd cannot change at runtime
 * because existing balances are denominated in it.
 */
export class LivePricing {
  private current: Pricing;
  private stamp = '';
  lastError: string | null = null;
  private readonly path: string;

  constructor(path: string, initial: Pricing) {
    this.path = path;
    this.current = initial;
    try { const st = statSync(path); this.stamp = `${st.mtimeMs}:${st.size}`; } catch { /* checked on next get() */ }
  }

  get(): Pricing {
    let stamp: string;
    try { const st = statSync(this.path); stamp = `${st.mtimeMs}:${st.size}`; } catch (err) { this.lastError = (err as Error).message; return this.current; }
    if (stamp === this.stamp) return this.current;
    this.stamp = stamp;
    try {
      const next = loadPricing(this.path);
      if (next.quota_per_usd !== this.current.quota_per_usd) throw new Error('quota_per_usd cannot change while running; restart the service');
      this.current = next;
      this.lastError = null;
    } catch (err) {
      this.lastError = `pricing file not reloaded: ${(err as Error).message}`;
    }
    return this.current;
  }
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
    pricingFile: pricingPath,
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
