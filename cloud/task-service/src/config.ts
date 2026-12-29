import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

export interface RedeemLimits {
  /** Wrong attempts one account may make inside windowMs before it is blocked. */
  maxFailsPerAccount: number;
  /** Wrong attempts one source address may make inside windowMs (all accounts together). */
  maxFailsPerSource: number;
  windowMs: number;
  /** Take the source address from X-Forwarded-For (only behind a reverse proxy we control). */
  trustProxy: boolean;
}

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
  /** Fixed durations the model accepts (when it does not take any value in min..max). */
  allowed_seconds?: number[];
  /** Quality tiers, lowest first. The supplier may have none: then ["standard"]. */
  qualities?: string[];
  /** Aspect ratios the model accepts, e.g. ["16:9","9:16"]. Optional. */
  ratios?: string[];
  /** Reference inputs the model accepts: reference_images, input_reference, last_frame. Default: reference_images + input_reference. */
  inputs?: string[];
  /** Name shown to customers. Defaults to the supplier model id. */
  display_name?: string;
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
/**
 * How the customer's balance and prices are shown in yuan (RMB). The ledger itself stays in
 * integer "quota" (1 USD = quota_per_usd); this is the sale rate used to show and to top up.
 * The numbers are PLACEHOLDERS until the owner fixes the real sale price. Changing
 * cny_per_usd needs a restart and a new `version` (recorded on every top-up).
 */
export interface CnyPricing {
  /** Yuan the customer pays for 1 USD worth of generation quota (sale rate, not a bank rate). */
  cny_per_usd: number;
  /** Label of this rate card, copied into every top-up record. */
  version: string;
}
export const DEFAULT_CNY: CnyPricing = { cny_per_usd: 7.2, version: 'placeholder-2026-12-22' };

export interface Pricing {
  quota_per_usd: number;
  cny: CnyPricing;
  default_markup: number;
  /** keyed by "<supplier>/<model>" */
  models: Record<string, PricingEntry>;
  /** keyed by supplier id */
  suppliers: Record<string, SupplierBilling>;
  /** Text AI (chat) pricing: gift amount, markup and the model tier list. Hot-reloaded with this file. */
  text?: TextPricingFile;
}

export interface TextPricingFile {
  /** One-time sign-up gift per account, in USD of text quota. 0 disables. */
  gift_usd: number;
  /** Markup applied to our token cost when a tier has no explicit price. */
  default_markup?: number;
  /** Estimated output tokens for the wallet hold when the client omits max_tokens. */
  default_max_output_tokens?: number;
  models: {
    /** Tier key shown as the default choice. */
    default_tier: string;
    /** Tier key shown as the pro choice; hidden when its upstream_model is empty. */
    pro_tier: string;
    tiers: Record<string, TextModelConfig>;
  };
}

export interface SupplierConfig {
  id: string;
  kind: 'tokenfree';
  baseUrl: string;
  apiKey: string | undefined;
}

export type WalletConfig =
  | { kind: 'local'; initialBalances?: Record<string, number> }
  | { kind: 'sub2api'; url: string; adminKey: string };

export interface TextModelConfig {
  /** Upstream (sub2api) model id sent in the chat request. Empty = tier not configured. */
  upstream_model: string;
  /** Customer price in USD per 1M tokens. */
  price_usd_per_1m_input_tokens: number;
  price_usd_per_1m_output_tokens: number;
  /** Our purchase cost in USD per 1M tokens (internal only). */
  cost_usd_per_1m_input_tokens?: number;
  cost_usd_per_1m_output_tokens?: number;
  /** Optional customer-facing display name. */
  display_name?: string;
  /** Largest completion we allow per request (used for the hold estimate). */
  max_output_tokens: number;
}

export interface TextPricing {
  enabled: boolean;
  /** sub2api OpenAI-compatible base, e.g. http://127.0.0.1:3350/v1 */
  upstream_url: string;
  upstream_key?: string;
  /** One-time sign-up gift per account, in USD of text quota. 0 disables. */
  gift_usd: number;
  /** Markup applied to our token cost when no explicit price is set (default 1.5). */
  default_markup: number;
  models: {
    /** Tier key shown as the default choice. */
    default_tier: string;
    /** Tier key shown as the pro choice; hidden when its model is unconfigured. */
    pro_tier: string;
    tiers: Record<string, TextModelConfig>;
  };
  /** Estimated output tokens for the wallet hold when the client omits max_tokens. */
  default_max_output_tokens: number;
  /** Upstream request timeout (ms). */
  request_timeout_ms: number;
}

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
  /** Asset relay (素材中转): customer uploads served to the supplier through signed, expiring links. */
  relay: RelayConfig;
  /** How long a finished video stays on our disk if the client never confirms it saved it. */
  videoRetentionMs: number;
  /** Where relayed files live: local disk + relay listener (phase 0) or S3-compatible object storage (launch). */
  assetStore?: { kind: 'local' } | ({ kind: 's3' } & import('./storage.ts').S3Config);
  /** Optional cap on our purchase cost (USD) across all tasks in this data dir. New submissions that would exceed it are refused. */
  spendCapUsd?: number;
  /** Lifetime of a customer session token from POST /api/session. */
  sessionTtlMs: number;
  /** Redeem-code guessing limits. Optional: defaults in redeem.ts. */
  redeem?: Partial<RedeemLimits>;
  /** Text AI (chat completions): upstream URL/key come from env, pricing/gift/models hot-reload from pricing.json's "text" section. */
  text?: { enabled?: boolean; upstream_url?: string; upstream_key?: string; request_timeout_ms?: number };
}

export interface RelayConfig {
  /** Separate listener that serves ONLY signed asset links (the only thing that may be exposed publicly). 0 = random port, -1 = disabled. */
  port: number;
  host: string;
  /** Public base URL the supplier can reach, e.g. https://assets.example.com. When unset, the listener's own URL is used (works for the mock only). */
  publicUrl?: string;
  /** Allow plain-http links (mock supplier on this machine only). A real supplier needs public HTTPS. */
  allowHttp: boolean;
  /** HMAC key for link signatures. */
  secret: string;
  /** Link lifetime (the supplier may fetch the file late, while the task is queued). */
  urlTtlMs: number;
  maxAssetBytes: number;
  /** An uploaded asset that is never used is deleted after this long. */
  unusedTtlMs: number;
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
  const cny = { ...DEFAULT_CNY, ...(raw.cny ?? {}) };
  if (!(cny.cny_per_usd > 0) || cny.cny_per_usd > 1000 || !cny.version || typeof cny.version !== 'string') throw new Error(`${path}: cny needs cny_per_usd (0..1000) and a version label`);
  return { quota_per_usd: raw.quota_per_usd, cny, default_markup: raw.default_markup ?? 1, models: raw.models, suppliers, ...(raw.text ? { text: raw.text } : {}) };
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
      if (next.cny.cny_per_usd !== this.current.cny.cny_per_usd || next.cny.version !== this.current.cny.version) throw new Error('cny (sale rate / version) cannot change while running; restart the service');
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
  if (walletKind !== 'local' && walletKind !== 'sub2api') throw new Error(`RTV_WALLET must be "sub2api" or "local" (got "${walletKind}")`);
  const wallet: WalletConfig = walletKind === 'sub2api'
    ? { kind: 'sub2api', url: required('SUB2API_URL'), adminKey: required('SUB2API_ADMIN_KEY') }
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
    relay: {
      port: num(env.RTV_RELAY_PORT, 3311),
      host: env.RTV_RELAY_HOST ?? '127.0.0.1',
      publicUrl: env.RTV_RELAY_PUBLIC_URL || undefined,
      allowHttp: env.RTV_RELAY_ALLOW_HTTP === '1',
      secret: required('RTV_RELAY_SECRET'),
      urlTtlMs: num(env.RTV_RELAY_URL_TTL_MS, 2 * 60 * 60_000),
      maxAssetBytes: num(env.RTV_MAX_ASSET_BYTES, 10 * 1024 ** 2),
      unusedTtlMs: num(env.RTV_ASSET_UNUSED_TTL_MS, 24 * 60 * 60_000),
    },
    assetStore: (env.RTV_ASSET_STORE ?? 'local') === 's3'
      ? {
        kind: 's3', endpoint: required('RTV_S3_ENDPOINT'), region: env.RTV_S3_REGION ?? 'auto', bucket: required('RTV_S3_BUCKET'),
        accessKeyId: required('RTV_S3_ACCESS_KEY_ID'), secretAccessKey: required('RTV_S3_SECRET_ACCESS_KEY'),
        pathStyle: env.RTV_S3_PATH_STYLE !== '0', prefix: env.RTV_S3_PREFIX ?? 'relay/',
      }
      : { kind: 'local' },
    videoRetentionMs: num(env.RTV_VIDEO_RETENTION_MS, 72 * 60 * 60_000),
    spendCapUsd: env.RTV_SPEND_CAP_USD ? num(env.RTV_SPEND_CAP_USD, 0) : undefined,
    sessionTtlMs: num(env.RTV_SESSION_TTL_MS, 30 * 24 * 60 * 60_000),
    redeem: {
      maxFailsPerAccount: num(env.RTV_REDEEM_MAX_FAILS, 5),
      maxFailsPerSource: num(env.RTV_REDEEM_MAX_FAILS_PER_SOURCE, 20),
      windowMs: num(env.RTV_REDEEM_WINDOW_MS, 10 * 60_000),
      trustProxy: env.RTV_TRUST_PROXY === '1',
    },
    text: {
      enabled: env.RTV_TEXT_ENABLED !== '0',
      upstream_url: env.RTV_TEXT_UPSTREAM_URL ?? (walletKind === 'sub2api' ? `${env.SUB2API_URL}/v1` : ''),
      upstream_key: env.RTV_TEXT_UPSTREAM_KEY ?? env.RTV_TEXT_API_KEY,
      request_timeout_ms: num(env.RTV_TEXT_TIMEOUT_MS, 120_000),
    },
  };
}
