// Rainbow account channel (prototype, M0-C / RAI-4).
//
// When RAINBOW_API_URL is set, the built-in cloud account talks only to the
// Rainbow backend instead of OpenDesign. Upstream model keys stay on that
// backend: this client holds the customer's own Rainbow session token only.
// opendesign.ts delegates to this file at a few entry points, so the existing
// video queue UI, receipts and order recovery are reused unchanged.
//
// Contract: Rainbow API v1 (docs/cloud/rainbow-api-v1.md, RAI-3).
// Client notes: docs/rainbow/RAINBOW_ACCOUNT_CHANNEL.md.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { currentGeneration } from '../generation-tracking.ts';
import { loopbackFetch } from '../loopback-fetch.ts';
import { MissingProviderCredentialsError, VideoPendingError, VideoRecoveryAccessError } from './errors.ts';
import type { OpenDesignVideoOptions } from './opendesign-video-options.ts';
import type { AccountStatus, ModelDescriptor, ModelModality, VideoOrder } from '../../shared/types.ts';
import { RAINBOW_DEFAULT_API_URL, rainbowModeEnabled } from '../../shared/rainbow-config.ts';
import { clearRainbowToken, loadRainbowToken, saveRainbowToken } from './rainbow-session.ts';

const ACCOUNT_TTL_MS = 30_000;
const MODELS_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const SUBMIT_ATTEMPTS = 4;
const MAX_ASSET_BYTES = 10 * 1024 * 1024;
const PROVIDER_ID = 'opendesign-account';
export const RAINBOW_MODEL_PREFIX = 'opendesign:';

// Tests shorten the waits; the defaults are what customers get.
const envMs = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const pollFloorMs = () => envMs('RAINBOW_POLL_MS', 3_000);
const localWaitMs = () => envMs('RAINBOW_LOCAL_WAIT_MS', 20 * 60_000);
const retryDelayMs = () => envMs('RAINBOW_RETRY_MS', 1_500);

export interface RainbowConfig {
  apiUrl: string;
  /** Session token from POST /api/session (or an admin-issued test session). Never an upstream key. */
  token: string;
}

/** Wire model as returned by GET /api/models (API v1 §3). */
export interface RainbowCatalogModel {
  id: string;
  displayName: string;
  minSeconds?: number;
  maxSeconds?: number;
  allowedSeconds?: number[];
  resolutions: string[];
  qualities: string[];
  ratios?: string[];
  /** Which reference fields the model accepts: reference_images, input_reference, last_frame. */
  inputs?: string[];
  priceUsdPerSecond?: number;
  defaults: { seconds?: number; resolution?: string; quality?: string };
}

export class RainbowApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = 'RainbowApiError';
    this.status = status;
    this.code = code;
  }
}

function isLoopback(host: string) {
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

/**
 * Read the channel settings. Plain HTTP is accepted only for a backend on this computer.
 * `defaultUrl` is the build-time address used when RAINBOW_API_URL is not set.
 */
export function readRainbowConfig(env: NodeJS.ProcessEnv = process.env, defaultUrl: string | null = null): RainbowConfig | null {
  const raw = env.RAINBOW_API_URL?.trim() || defaultUrl;
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('RAINBOW_API_URL is not a valid URL.'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new Error('RAINBOW_API_URL must use HTTPS (HTTP is allowed only for 127.0.0.1/localhost).');
  }
  return { apiUrl: url.origin + url.pathname.replace(/\/+$/, ''), token: env.RAINBOW_ACCOUNT_TOKEN?.trim() ?? '' };
}

/** Release builds are Rainbow-only; RAINBOW_MODE=off restores the official behavior. */
export function isRainbowAccountEnabled(): boolean {
  return rainbowModeEnabled() && Boolean(process.env.RAINBOW_API_URL?.trim() || RAINBOW_DEFAULT_API_URL);
}

/** Settings plus the customer's saved session token (a token from the environment is for development only). */
async function requireConfig(): Promise<RainbowConfig> {
  const cfg = readRainbowConfig(process.env, RAINBOW_DEFAULT_API_URL);
  if (!cfg) throw new Error('Rainbow account channel is not configured.');
  const stored = await loadRainbowToken(cfg.apiUrl);
  return { ...cfg, token: stored || cfg.token };
}

/**
 * A test backend on this computer is reached directly: a desktop system proxy (for example a
 * VPN client on 127.0.0.1:7897) would otherwise receive the request. Remote backends use fetch.
 */
function rainbowFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return new URL(url).hostname === '127.0.0.1' ? loopbackFetch(url, init) : fetch(url, init);
}

function headers(cfg: RainbowConfig, extra: Record<string, string> = {}) {
  return { Authorization: `Bearer ${cfg.token}`, ...extra };
}

function signalWithTimeout(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** The backend says 401 on a call that carried our token: the session is gone, so forget it and show the login page. */
async function expireSession() {
  await clearRainbowToken();
  clearRainbowCaches();
  accountScope = null;
}

async function errorFrom(res: Response, opts: { sessionCall?: boolean } = {}): Promise<RainbowApiError> {
  if (res.status === 401 && !opts.sessionCall) await expireSession();
  const text = await res.text().catch(() => '');
  let code: string | undefined;
  let message = text.slice(0, 300);
  try {
    const body = JSON.parse(text) as { error?: { code?: string; message?: string } | string; message?: string };
    if (body.error && typeof body.error === 'object') {
      code = body.error.code;
      message = body.error.message || code || message;
    } else if (typeof body.error === 'string') {
      code = body.error;
      message = body.message || body.error;
    }
  } catch { /* keep text */ }
  return new RainbowApiError(res.status, code, message || `HTTP ${res.status}`);
}

async function call(cfg: RainbowConfig, method: string, path: string, signal?: AbortSignal) {
  return rainbowFetch(cfg.apiUrl + path, {
    method,
    headers: headers(cfg, { Accept: 'application/json' }),
    signal: signalWithTimeout(REQUEST_TIMEOUT_MS, signal),
  });
}

async function getJson<T>(cfg: RainbowConfig, path: string, signal?: AbortSignal): Promise<T> {
  const res = await call(cfg, 'GET', path, signal);
  if (!res.ok) throw await errorFrom(res);
  return await res.json() as T;
}

function num(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// ---------- account ----------

let accountCache: { at: number; key: string; status: AccountStatus } | null = null;
let modelsCache: { at: number; key: string; models: RainbowCatalogModel[] } | null = null;
let accountScope: { key: string; scope: string } | null = null;
// A sign-out revokes this session; a different session (new token or backend) is not affected.
let signedOutKey: string | null = null;

function configKey(cfg: RainbowConfig) {
  return createHash('sha256').update(JSON.stringify([cfg.apiUrl, cfg.token])).digest('hex');
}

export function clearRainbowCaches() {
  accountCache = null;
  modelsCache = null;
}

export async function getRainbowAccountStatus(forceRefresh = false): Promise<AccountStatus> {
  const cfg = await requireConfig();
  const key = configKey(cfg);
  const checkedAt = new Date().toISOString();
  if (!forceRefresh && accountCache?.key === key && Date.now() - accountCache.at < ACCOUNT_TTL_MS) return accountCache.status;
  const notSignedIn = (error?: string): AccountStatus => ({
    mode: 'byok', signedIn: false, connectorInstalled: true, rainbow: true, checkedAt, ...(error ? { error } : {}),
  });
  if (signedOutKey === key) return notSignedIn();
  if (!cfg.token) {
    const status = notSignedIn();
    accountCache = { at: Date.now(), key, status };
    return status;
  }
  let body: Record<string, unknown>;
  try {
    body = await getJson<Record<string, unknown>>(cfg, '/api/account');
  } catch (error) {
    // Keep the last verified state through a short outage; never invent one.
    if (accountCache?.key === key && accountCache.status.signedIn && !(error instanceof RainbowApiError && error.status === 401)) {
      return { ...accountCache.status, billingSyncWarning: 'Rainbow 后台暂时无法连接，余额可能不是最新。' };
    }
    const status = notSignedIn(error instanceof RainbowApiError && error.status === 401
      ? 'Rainbow 登录已失效，请重新登录。'
      : 'Rainbow 后台暂时无法连接。');
    accountCache = { at: Date.now(), key, status };
    return status;
  }
  const accountId = str(body.account_id) ?? str(body.id) ?? 'rainbow';
  const balanceUsd = num(obj(body.balance).usd) ?? num(body.balance_usd);
  const balanceCnyFen = num(obj(body.balance).cny_fen); // beta: customers see yuan (docs/cloud/M4-A.md)
  if (accountScope?.key !== `${key}|${accountId}`) {
    accountScope = { key: `${key}|${accountId}`, scope: createHash('sha256').update(`${key}|${accountId}|${Date.now()}`).digest('hex').slice(0, 32) };
  }
  const status: AccountStatus = {
    mode: 'opendesign',
    signedIn: true,
    rainbow: true,
    userId: accountId,
    displayName: str(body.display_name) ?? str(body.username) ?? `Rainbow 账户 ${accountId}`,
    ...(str(body.email) ? { email: str(body.email) } : {}),
    personalWithoutWorkspace: true,
    ...(balanceUsd !== undefined ? { billing: { balanceUsd, ...(balanceCnyFen !== undefined ? { balanceCnyFen } : {}), source: 'personal_summary' as const, updatedAt: checkedAt } } : {}),
    accountScope: accountScope.scope,
    connectorInstalled: true,
    checkedAt,
  };
  accountCache = { at: Date.now(), key, status };
  return status;
}

/** Codes the login page understands (API v1 §1, plus two that only exist on this computer). */
export type RainbowLoginErrorCode =
  | 'invalid_request' | 'invalid_credentials' | 'login_verification_required' | 'login_unavailable' | 'credential_persist_error';

export class RainbowLoginError extends Error {
  readonly code: RainbowLoginErrorCode;
  readonly status: number;
  constructor(code: RainbowLoginErrorCode, status: number, message: string) {
    super(message);
    this.name = 'RainbowLoginError';
    this.code = code;
    this.status = status;
  }
}

const LOGIN_MESSAGES: Record<RainbowLoginErrorCode, string> = {
  invalid_request: '请输入账号和密码。',
  invalid_credentials: '账号或密码错误，或账号已停用。',
  login_verification_required: '该账号开启了二次验证，客户端暂不支持，请联系客服。',
  login_unavailable: '服务暂时不可用，请稍后再试。',
  credential_persist_error: '无法保存登录信息，请检查系统钥匙串或文件写入权限。',
};

/** Revoke a token we received but could not keep. Best effort. */
async function revokeToken(cfg: RainbowConfig, token: string) {
  await call({ ...cfg, token }, 'DELETE', '/api/session').then(r => r.body?.cancel()).catch(() => undefined);
}

/**
 * Sign in with a Rainbow account e-mail address and password: POST /api/session (API v1 §1).
 * The password is sent once to the backend and never stored or logged; only the returned
 * session token is kept (encrypted in the desktop app).
 */
export async function signInRainbowWithPassword(email: string, password: string): Promise<AccountStatus> {
  const name = typeof email === 'string' ? email.trim() : '';
  if (!name || typeof password !== 'string' || !password) {
    throw new RainbowLoginError('invalid_request', 400, LOGIN_MESSAGES.invalid_request);
  }
  const cfg = await requireConfig();
  let res: Response;
  try {
    res = await rainbowFetch(cfg.apiUrl + '/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email: name, password }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new RainbowLoginError('login_unavailable', 503, LOGIN_MESSAGES.login_unavailable);
  }
  if (!res.ok) {
    const err = await errorFrom(res, { sessionCall: true });
    const code: RainbowLoginErrorCode = err.code === 'invalid_credentials' || (res.status === 401 && !err.code) ? 'invalid_credentials'
      : err.code === 'login_verification_required' ? 'login_verification_required'
      : err.code === 'invalid_request' && res.status === 400 ? 'invalid_request'
      : 'login_unavailable';
    throw new RainbowLoginError(code, code === 'login_unavailable' ? 503 : res.status, LOGIN_MESSAGES[code]);
  }
  let token: string | undefined;
  try { token = str(obj(await res.json()).token); } catch { /* handled below */ }
  if (!token) throw new RainbowLoginError('login_unavailable', 503, LOGIN_MESSAGES.login_unavailable);
  try {
    await saveRainbowToken(cfg.apiUrl, token);
  } catch {
    await revokeToken(cfg, token);
    throw new RainbowLoginError('credential_persist_error', 500, LOGIN_MESSAGES.credential_persist_error);
  }
  signedOutKey = null;
  clearRainbowCaches();
  accountScope = null;
  return getRainbowAccountStatus(true);
}

/** Re-read the current state (used after the start script or an admin handed out a token). */
export async function signInRainbow(): Promise<AccountStatus> {
  signedOutKey = null;
  clearRainbowCaches();
  return getRainbowAccountStatus(true);
}

/** Revoke the session on the backend (DELETE /api/session), forget the token, show signed-out. */
export async function signOutRainbow(): Promise<AccountStatus> {
  const cfg = await requireConfig();
  const key = configKey(cfg);
  if (cfg.token && signedOutKey !== key) {
    await call(cfg, 'DELETE', '/api/session').then(r => r.body?.cancel()).catch(() => undefined);
  }
  signedOutKey = key;
  await clearRainbowToken();
  clearRainbowCaches();
  accountScope = null;
  return getRainbowAccountStatus(true);
}

export function rainbowAccountHash(cfg: RainbowConfig, accountId: string) {
  return createHash('sha256').update(JSON.stringify([cfg.apiUrl, accountId])).digest('hex');
}

/** Hash of the signed-in Rainbow account, as stored on its video orders. */
export async function currentRainbowAccountHash(): Promise<string | undefined> {
  const status = await getRainbowAccountStatus(false);
  return status.signedIn && status.userId ? rainbowAccountHash(await requireConfig(), status.userId) : undefined;
}

/** Same shape as getOpenDesignBearer. Only ever points at the Rainbow backend. */
export async function getRainbowBearer(expectedScope?: string) {
  const status = await getRainbowAccountStatus(false);
  if (!status.signedIn || !status.userId) return null;
  if (expectedScope && status.accountScope !== expectedScope) return null;
  const cfg = await requireConfig();
  return { token: cfg.token, apiUrl: cfg.apiUrl, userId: status.userId };
}

export async function checkRainbowWorkflowScope(expectedScope: string | undefined) {
  if (!expectedScope) return;
  const status = await getRainbowAccountStatus(false);
  if (expectedScope === 'local' ? status.signedIn : (!status.signedIn || status.accountScope !== expectedScope)) {
    throw new MissingProviderCredentialsError('Rainbow account changed before submission.');
  }
}

// ---------- model catalog ----------

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map(v => v.trim()) : [];
}

export function parseRainbowCatalog(payload: unknown): RainbowCatalogModel[] {
  const body = obj(payload);
  const rows = Array.isArray(body.data) ? body.data : [];
  const out: RainbowCatalogModel[] = [];
  for (const row of rows) {
    const r = obj(row);
    const id = str(r.id);
    if (!id) continue;
    // The backend lists only orderable models. Drop anything marked otherwise, just in case.
    if (r.hidden === true || r.available === false) continue;
    const durations = obj(r.durations);
    const allowed = Array.isArray(durations.allowed) ? durations.allowed.map(num).filter((n): n is number => n !== undefined) : undefined;
    const defaults = obj(r.defaults);
    const ratios = stringList(r.ratios);
    const inputs = Array.isArray(r.inputs) ? stringList(r.inputs) : undefined;
    out.push({
      id,
      displayName: str(r.display_name) ?? id,
      minSeconds: num(durations.min) ?? num(r.min_seconds),
      maxSeconds: num(durations.max) ?? num(r.max_seconds),
      ...(allowed?.length ? { allowedSeconds: allowed } : {}),
      resolutions: stringList(r.resolutions),
      qualities: stringList(r.qualities),
      ...(ratios.length ? { ratios } : {}),
      ...(inputs ? { inputs } : {}),
      priceUsdPerSecond: num(obj(r.price_per_second).usd),
      defaults: { seconds: num(defaults.seconds), resolution: str(defaults.resolution), quality: str(defaults.quality) },
    });
  }
  return out;
}

/** Lengths the picker offers: the fixed list, or whole seconds inside the range. */
export function rainbowDurations(m: RainbowCatalogModel): number[] {
  if (m.allowedSeconds?.length) return [...m.allowedSeconds].sort((a, b) => a - b);
  if (m.minSeconds === undefined || m.maxSeconds === undefined) return [];
  const out: number[] = [];
  for (let s = Math.ceil(m.minSeconds); s <= Math.floor(m.maxSeconds) && out.length < 120; s++) out.push(s);
  return out;
}

/**
 * Stage-0 test default: 5 seconds, lowest quality, lowest resolution (boss decision 2026-12-18).
 * The backend sends these as `defaults`; fall back to the lowest listed values only if it does not.
 */
export function rainbowDefaults(m: RainbowCatalogModel): { seconds?: number; resolution?: string; quality?: string } {
  const durations = rainbowDurations(m);
  let seconds = m.defaults.seconds;
  if (seconds === undefined && durations.length) {
    seconds = durations.includes(5) ? 5 : durations.reduce((best, d) => Math.abs(d - 5) < Math.abs(best - 5) ? d : best, durations[0]);
  }
  const resolution = m.defaults.resolution ?? m.resolutions[0];
  const quality = m.defaults.quality ?? m.qualities[0];
  return { ...(seconds !== undefined ? { seconds } : {}), ...(resolution ? { resolution } : {}), ...(quality ? { quality } : {}) };
}

function accepts(m: RainbowCatalogModel, field: 'reference_images' | 'input_reference' | 'last_frame') {
  return !m.inputs || m.inputs.includes(field);
}

export function toRainbowDescriptor(m: RainbowCatalogModel): ModelDescriptor {
  const durations = rainbowDurations(m);
  const def = rainbowDefaults(m);
  const firstFrame = accepts(m, 'input_reference');
  const references = accepts(m, 'reference_images');
  const lastFrame = accepts(m, 'last_frame');
  return {
    id: RAINBOW_MODEL_PREFIX + m.id,
    name: m.displayName,
    displayName: m.displayName,
    providerId: PROVIDER_ID,
    providerKind: 'opendesign-account',
    modality: 'video' as ModelModality,
    categories: [...(firstFrame || references ? ['IMAGE-TO-VIDEO'] : []), 'TEXT-TO-VIDEO'],
    costTier: 'standard',
    ...(m.priceUsdPerSecond !== undefined ? { priceUsd: m.priceUsdPerSecond, priceUnit: 'second' as const } : {}),
    priceLabel: 'Rainbow',
    supportedModes: [
      'text-to-video',
      ...(firstFrame || references ? ['image-to-video'] : []),
      ...(references ? ['reference-to-video'] : []),
      ...(firstFrame && lastFrame ? ['first-last-frame-to-video'] : []),
    ],
    capabilities: {
      ...(durations.length ? { durations } : {}),
      ...(def.seconds !== undefined ? { defaultDuration: def.seconds } : {}),
      ...(m.resolutions.length ? { resolutions: m.resolutions } : {}),
      ...(def.resolution ? { defaultResolution: def.resolution } : {}),
      ...(m.ratios?.length ? { aspectRatios: m.ratios } : {}),
    },
    defaultParams: {
      ...(def.seconds !== undefined ? { duration: def.seconds } : {}),
      ...(def.resolution ? { resolution: def.resolution } : {}),
    },
    supportsReferenceImages: references || firstFrame,
    supportsFirstLastFrame: firstFrame && lastFrame,
  };
}

export async function listRainbowCatalog(forceRefresh = false, signal?: AbortSignal): Promise<RainbowCatalogModel[]> {
  const cfg = await requireConfig();
  const key = configKey(cfg);
  if (!forceRefresh && modelsCache?.key === key && Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache.models;
  const models = parseRainbowCatalog(await getJson(cfg, '/api/models', signal));
  modelsCache = { at: Date.now(), key, models };
  return models;
}

export async function listRainbowModelsWithWarnings(forceRefresh = false, modality?: ModelModality) {
  const status = await getRainbowAccountStatus(false);
  if (!status.signedIn) return { models: [] as ModelDescriptor[], warnings: [] };
  const wantsVideo = !modality || modality === 'video';
  const wantsText = !modality || modality === 'text';
  const models: ModelDescriptor[] = [];
  const warnings: { providerId: string; modality?: ModelModality; code: 'media_catalog_failed' | 'text_catalog_failed'; message: string }[] = [];

  if (wantsVideo) {
    try {
      models.push(...(await listRainbowCatalog(forceRefresh)).map(toRainbowDescriptor));
    } catch (error) {
      warnings.push({
        providerId: PROVIDER_ID, modality: 'video', code: 'media_catalog_failed',
        message: `Rainbow 模型列表加载失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  if (wantsText) {
    try {
      const { enabled, models: textModels } = await listRainbowTextModels(forceRefresh);
      if (enabled) models.push(...textModels.map(toRainbowTextDescriptor));
    } catch (error) {
      warnings.push({
        providerId: PROVIDER_ID, modality: 'text', code: 'text_catalog_failed',
        message: `Rainbow 文字模型列表加载失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return { models, warnings };
}

// ---------- video ----------

/** API rule: 1-128 chars of letters, digits and ._:- . Keep the caller's key when it already fits. */
export function rainbowClientRequestId(key: string): string {
  if (/^[A-Za-z0-9._:-]{1,128}$/.test(key)) return key;
  return 'rtv-' + createHash('sha256').update(key).digest('hex').slice(0, 40);
}

function imageMime(buf: Buffer): string | undefined {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return undefined;
}

async function readInput(input: string | Buffer): Promise<Buffer> {
  if (Buffer.isBuffer(input)) return input;
  if (/^https?:\/\//i.test(input)) throw new Error('Rainbow 通道只上传本机图片，不转发网络链接。');
  return readFile(input);
}

/**
 * POST /api/assets with the raw bytes. Returns the asset id used in the generation request.
 * `seen` de-duplicates within one request only: the backend deletes an asset once its task ends.
 */
export async function uploadRainbowAsset(cfg: RainbowConfig, input: string | Buffer, signal?: AbortSignal, seen = new Map<string, string>()): Promise<string> {
  const bytes = await readInput(input);
  const mime = imageMime(bytes);
  if (!mime) throw new Error('参考图格式不支持，请使用 PNG、JPEG 或 WebP。没有扣费。');
  if (bytes.length > MAX_ASSET_BYTES) throw new Error(`参考图太大（${(bytes.length / 1024 / 1024).toFixed(1)} MB），上限 10 MB。没有扣费。`);
  // One request may name the same picture twice (frame + reference). Upload it once.
  const digest = createHash('sha256').update(bytes).digest('hex');
  const cached = seen.get(digest);
  if (cached) return cached;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    try {
      const res = await rainbowFetch(cfg.apiUrl + '/api/assets', {
        method: 'POST',
        headers: headers(cfg, { 'Content-Type': mime }),
        body: new Uint8Array(bytes),
        signal: signalWithTimeout(120_000, signal),
      });
      if (!res.ok) throw await errorFrom(res);
      const id = str(obj(await res.json()).id);
      if (!id) throw new Error('Rainbow 素材上传没有返回编号。');
      seen.set(digest, id);
      return id;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof RainbowApiError && error.status < 500 && error.status !== 429) throw new Error(userMessage(error));
      lastError = error;
    }
    await delay(retryDelayMs() * (attempt + 1), undefined, { signal });
  }
  throw new Error('参考图上传到 Rainbow 后台失败，请稍后再试。没有扣费。', { cause: lastError });
}

export function userMessage(error: RainbowApiError): string {
  switch (error.code) {
    case 'model_unavailable':
      return '这个模型已下架或暂不可用，已刷新模型列表，请重新选择模型。没有扣费。';
    case 'insufficient_balance':
      return 'Rainbow 账户余额不足，请先充值。没有扣费。';
    case 'invalid_parameters':
      return `设置超出这个模型的范围（${error.message}），请修改时长、分辨率或参考图。没有扣费。`;
    case 'invalid_request':
      return `请求格式有误：${error.message}。没有扣费。`;
    case 'asset_unavailable':
      return '参考图已失效，请重新运行（会重新上传）。没有扣费。';
    case 'asset_relay_unavailable':
      return '后台暂时无法转交参考图，带参考图的生成暂不可用，请稍后再试或去掉参考图。没有扣费。';
    case 'payload_too_large':
      return '参考图太大，请换一张小于 10 MB 的图片。没有扣费。';
    case 'unsupported_media_type':
      return '参考图格式不支持，请使用 PNG、JPEG 或 WebP。没有扣费。';
    case 'wallet_unavailable':
      return 'Rainbow 余额服务暂时不可用，请稍后再试。没有扣费。';
    case 'spend_cap_reached':
      return '测试花费已到上限，后台停止接单。没有扣费。';
    case 'idempotency_conflict':
      return '这个订单编号已经用于另一个请求，请重新运行节点。';
    case 'unauthorized':
      return 'Rainbow 登录已失效，请重新登录。';
    default:
      if (error.status === 401) return 'Rainbow 登录已失效，请重新登录。';
      if (error.status === 402) return 'Rainbow 账户余额不足，请先充值。没有扣费。';
      return `Rainbow 后台拒绝了请求（${error.code ?? `HTTP ${error.status}`}）：${error.message}`;
  }
}

export class RainbowSubmissionUnknownError extends Error {
  constructor(requestId: string) {
    super(`提交结果暂时无法确认（订单编号 ${requestId}），没有重复下单。请稍后重新运行该节点，客户端会先按原编号查询。`);
    this.name = 'RainbowSubmissionUnknownError';
  }
}

/** GET /api/generations?client_request_id=… — the order this number already created, if any. */
async function findByRequestId(cfg: RainbowConfig, requestId: string, signal?: AbortSignal) {
  const body = await getJson<Record<string, unknown>>(cfg, `/api/generations?client_request_id=${encodeURIComponent(requestId)}`, signal);
  const rows = Array.isArray(body.data) ? body.data : [];
  return rows.map(obj).find(t => t.client_request_id === requestId && str(t.id));
}

/**
 * Submit once (API v1 §6). After a timeout or a dropped connection, first look the order up by its
 * client_request_id; only if it does not exist, send the same request with the same number again.
 */
async function submitOnce(cfg: RainbowConfig, requestId: string, body: Record<string, unknown>, signal?: AbortSignal) {
  for (let attempt = 0; attempt < SUBMIT_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    if (attempt > 0) {
      const found = await findByRequestId(cfg, requestId, signal).catch(() => undefined);
      if (found) return { id: str(found.id)!, task: found, replay: true };
    }
    let res: Response;
    try {
      res = await rainbowFetch(cfg.apiUrl + '/api/generations', {
        method: 'POST',
        headers: headers(cfg, { 'Content-Type': 'application/json', Accept: 'application/json' }),
        body: JSON.stringify(body),
        signal: signalWithTimeout(60_000, signal),
      });
    } catch {
      signal?.throwIfAborted();
      await delay(retryDelayMs() * (attempt + 1), undefined, { signal });
      continue;
    }
    currentGeneration()?.response(res.status);
    if (res.ok) {
      const task = obj(await res.json().catch(() => null));
      const id = str(task.id);
      if (id) return { id, task, replay: task.idempotent_replay === true };
    } else {
      const error = await errorFrom(res);
      // 4xx and the documented "not charged" 503s are final answers.
      if ((res.status < 500 && res.status !== 429) || ['wallet_unavailable', 'spend_cap_reached', 'asset_relay_unavailable'].includes(error.code ?? '')) {
        throw error;
      }
    }
    await delay(retryDelayMs() * (attempt + 1), undefined, { signal });
  }
  throw new RainbowSubmissionUnknownError(requestId);
}

/** API v1 `stage`, derived from `status` for older backends. */
export function rainbowStage(task: Record<string, unknown>): string {
  const stage = str(task.stage);
  if (stage) return stage;
  const status = str(task.status) ?? '';
  if (['created', 'submitting', 'queued'].includes(status)) return 'queued';
  if (['downloading', 'settling'].includes(status)) return 'finishing';
  if (['submit_unknown', 'needs_review'].includes(status)) return 'attention';
  return status;
}

function progressFor(task: Record<string, unknown>, elapsedMs: number): { progress: number; message: string } {
  const stage = rainbowStage(task);
  const mins = Math.floor(elapsedMs / 60_000);
  const secs = Math.round((elapsedMs % 60_000) / 1000);
  const waited = mins ? `${mins} 分 ${secs} 秒` : `${secs} 秒`;
  const reported = num(task.progress);
  const est = Math.min(88, 15 + Math.round(73 * (1 - Math.exp(-elapsedMs / 120_000))));
  const progress = reported !== undefined ? Math.max(15, Math.min(90, Math.round(reported))) : est;
  if (stage === 'queued') {
    const ahead = num(task.queue_position);
    return { progress, message: ahead !== undefined ? `Rainbow 排队中，前面还有 ${ahead} 个（已等待 ${waited}）` : `Rainbow 排队中（已等待 ${waited}）` };
  }
  if (stage === 'finishing') return { progress: Math.max(progress, 88), message: '视频已生成，Rainbow 后台正在取回成片…' };
  if (stage === 'attention') return { progress, message: `Rainbow 后台正在核对这个订单，请勿重新提交（已等待 ${waited}）` };
  return { progress, message: reported !== undefined ? `Rainbow 生成中 ${Math.round(reported)}%（已等待 ${waited}）` : `Rainbow 生成中（已等待 ${waited}）` };
}

function failureMessage(task: Record<string, unknown>, taskId: string) {
  const err = obj(task.error);
  const reason = str(err.message) ?? str(err.code) ?? '未知原因';
  const charged = num(task.charged_quota);
  const refund = charged === 0 ? '没有扣费（预扣已全额退回）。' : charged !== undefined ? `按规则扣费 ${num(task.charged_usd)?.toFixed(2) ?? ''} 美元，其余已退回。` : '';
  return `Rainbow 视频生成失败（任务 ${taskId}）：${reason}。${refund}`;
}

async function readTask(cfg: RainbowConfig, taskId: string, signal?: AbortSignal) {
  return getJson<Record<string, unknown>>(cfg, `/api/generations/${encodeURIComponent(taskId)}`, signal);
}

async function downloadRainbowVideo(cfg: RainbowConfig, taskId: string, expectedSha?: string, signal?: AbortSignal): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    signal?.throwIfAborted();
    try {
      const res = await rainbowFetch(`${cfg.apiUrl}/api/generations/${encodeURIComponent(taskId)}/content`, {
        headers: headers(cfg),
        signal: signalWithTimeout(10 * 60_000, signal),
      });
      if (!res.ok) {
        const err = await errorFrom(res);
        if (err.code === 'content_deleted') throw new Error(`成片已从 Rainbow 后台删除（任务 ${taskId}），无法再次下载。`);
        if (res.status < 500 && res.status !== 429) throw err;
        lastError = err;
      } else {
        const bytes = Buffer.from(await res.arrayBuffer());
        const length = num(res.headers.get('content-length'));
        if (!bytes.length || (length !== undefined && length !== bytes.length)) throw new Error('成片下载不完整。');
        const sha = (expectedSha ?? res.headers.get('x-content-sha256') ?? '').toLowerCase();
        if (sha && createHash('sha256').update(bytes).digest('hex') !== sha) throw new Error('成片校验（SHA-256）不一致。');
        return bytes;
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && !(error instanceof RainbowApiError) && /已从 Rainbow 后台删除/.test(error.message)) throw error;
      if (error instanceof RainbowApiError && error.status < 500 && error.status !== 429) throw error;
      lastError = error;
    }
    await delay(retryDelayMs() * (attempt + 1), undefined, { signal });
  }
  throw new Error('Rainbow 成片下载失败，订单已保存，可稍后点"恢复"重新下载，不会重复扣费。', { cause: lastError });
}

// The app saves a downloaded video right after this module returns it. Listeners run a
// cleanup shortly afterwards, which deletes the backend copy once the order shows as saved.
const downloadedListeners = new Set<(taskId: string) => void>();

export function onRainbowVideoDownloaded(listener: (taskId: string) => void): () => void {
  downloadedListeners.add(listener);
  return () => { downloadedListeners.delete(listener); };
}

function notifyDownloaded(taskId: string) {
  for (const listener of downloadedListeners) {
    try { listener(taskId); } catch { /* a listener must not break delivery */ }
  }
}

/** DELETE /api/generations/{id}/content after the video is saved on this computer. */
export async function deleteRainbowContent(taskId: string): Promise<boolean> {
  const cfg = await requireConfig();
  const res = await call(cfg, 'DELETE', `/api/generations/${encodeURIComponent(taskId)}/content`).catch(() => undefined);
  await res?.body?.cancel().catch(() => undefined);
  return Boolean(res && (res.ok || res.status === 404 || res.status === 410));
}

function contentSha(task: Record<string, unknown>) {
  return str(obj(task.content).sha256);
}

export async function generateRainbowVideo(opts: OpenDesignVideoOptions): Promise<{ buffers: Buffer[]; taskId: string; actualCostUsd?: number; resolution?: string; duration?: number }> {
  if (opts.video) throw new Error('Rainbow 原型通道暂不支持视频输入，请移除参考视频。');
  const cfg = await requireConfig();
  const status = await getRainbowAccountStatus(false);
  if (!status.signedIn || !status.userId) throw new MissingProviderCredentialsError('Rainbow account is not signed in');
  const accountId = status.userId;
  const wireModel = opts.model.startsWith(RAINBOW_MODEL_PREFIX) ? opts.model.slice(RAINBOW_MODEL_PREFIX.length) : opts.model;

  // The backend list is authoritative: re-read it right before ordering, so a model hidden
  // a moment ago is refused here without uploading anything or placing an order.
  opts.onQueueEntered?.();
  currentGeneration()?.move('prepare');
  const catalog = await listRainbowCatalog(true, opts.signal);
  const model = catalog.find(m => m.id === wireModel);
  if (!model) throw new RainbowApiError(409, 'model_unavailable', userMessage(new RainbowApiError(409, 'model_unavailable', '')));
  const def = rainbowDefaults(model);
  const duration = opts.duration ?? def.seconds;
  const resolution = opts.resolution && model.resolutions.includes(opts.resolution) ? opts.resolution : def.resolution;
  if (duration === undefined || !resolution) throw new Error('无法确定这个模型的时长或分辨率，请刷新模型列表。');
  const durations = rainbowDurations(model);
  if (durations.length && !durations.includes(duration)) {
    throw new Error(`${model.displayName} 不支持 ${duration} 秒，可选 ${durations[0]}–${durations.at(-1)} 秒。没有扣费。`);
  }

  // Reference fields per API v1 §4/§5: first frame -> input_reference, last frame -> last_frame,
  // other pictures -> reference_images. A model that has no frame input gets the frame as a reference.
  const requestId = rainbowClientRequestId(opts.idempotencyKey?.trim() || `rtv-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const refs: { input_reference?: string; last_frame?: string; reference_images: string[] } = { reference_images: [] };
  const uploaded = new Map<string, string>();
  const upload = (input: string | Buffer) => uploadRainbowAsset(cfg, input, opts.signal, uploaded);
  if (opts.image || opts.lastImage || opts.referenceImages?.length) {
    opts.onProgress?.(5, '正在把本机参考图上传到 Rainbow 后台…');
    if (opts.image) {
      const id = await upload(opts.image);
      if (accepts(model, 'input_reference')) refs.input_reference = id;
      else refs.reference_images.push(id);
    }
    if (opts.lastImage) {
      if (!accepts(model, 'last_frame')) throw new Error(`${model.displayName} 不支持尾帧，请移除尾帧图片。没有扣费。`);
      refs.last_frame = await upload(opts.lastImage);
    }
    for (const ref of opts.referenceImages ?? []) {
      if (ref === opts.image || ref === opts.lastImage) continue;
      if (!accepts(model, 'reference_images')) throw new Error(`${model.displayName} 不支持参考图，请移除多余图片。没有扣费。`);
      const id = await upload(ref);
      if (id !== refs.input_reference && id !== refs.last_frame && !refs.reference_images.includes(id)) refs.reference_images.push(id);
    }
  }

  const body: Record<string, unknown> = {
    client_request_id: requestId,
    model: model.id,
    prompt: opts.prompt,
    duration,
    resolution,
    ...(def.quality ? { quality: def.quality } : {}),
    ...(opts.aspectRatio && model.ratios?.includes(opts.aspectRatio) ? { ratio: opts.aspectRatio } : {}),
    ...(refs.input_reference ? { input_reference: refs.input_reference } : {}),
    ...(refs.last_frame ? { last_frame: refs.last_frame } : {}),
    ...(refs.reference_images.length ? { reference_images: refs.reference_images } : {}),
  };
  const spec = { durationSec: duration, resolution };
  opts.signal?.throwIfAborted();
  await opts.beforeDispatch?.(undefined, spec);
  currentGeneration()?.move('submit');
  let submitted: Awaited<ReturnType<typeof submitOnce>>;
  try {
    submitted = await submitOnce(cfg, requestId, body, opts.signal);
  } catch (error) {
    opts.onTerminalError?.(error);
    if (error instanceof RainbowApiError) {
      if (error.code === 'model_unavailable') modelsCache = null;
      throw new RainbowApiError(error.status, error.code, userMessage(error));
    }
    throw error;
  }
  const taskId = submitted.id;
  currentGeneration()?.accepted(taskId);
  const receipt = {
    taskId,
    taskUrl: `${cfg.apiUrl}/api/generations/${encodeURIComponent(taskId)}`,
    accountHash: rainbowAccountHash(cfg, accountId),
    modelId: opts.model,
  };
  await opts.onReceipt?.({ ...receipt, status: 'pending' }, spec);
  await opts.onQueueState?.({ status: 'running', reason: 'accepted' });
  opts.onProgress?.(15, submitted.replay ? `已找到原订单（${taskId}），继续查询进度，没有重复下单…` : '已提交 Rainbow 后台，正在排队…');

  const startedAt = Date.now();
  let task = submitted.task;
  while (true) {
    const stage = rainbowStage(task);
    if (stage === 'succeeded') break;
    if (stage === 'failed') {
      await opts.onReceipt?.({ ...receipt, status: 'failed' }, spec);
      const error = new Error(failureMessage(task, taskId));
      opts.onTerminalError?.(error);
      throw error;
    }
    if (Date.now() - startedAt > localWaitMs()) {
      // Stop waiting here; the order stays pending and can be recovered later. Never re-submit.
      const reason = stage === 'attention' ? 'needs_reconciliation' as const : true;
      await opts.onReceipt?.({ ...receipt, status: 'pending', waitTimedOut: reason }, spec);
      const error = new VideoPendingError(taskId, reason);
      opts.onTerminalError?.(error);
      throw error;
    }
    const shown = progressFor(task, Date.now() - startedAt);
    opts.onProgress?.(shown.progress, shown.message);
    const wait = Math.max(pollFloorMs(), Math.min(num(task.poll_after_ms) ?? 0, 30_000));
    await delay(wait, undefined, { signal: opts.signal });
    try {
      task = await readTask(cfg, taskId, opts.signal);
    } catch (error) {
      opts.signal?.throwIfAborted();
      if (error instanceof RainbowApiError && error.status === 401) throw new Error(userMessage(error));
      // Temporary outage: keep asking about the same task.
    }
  }

  currentGeneration()?.move('save');
  const actualCostUsd = num(task.charged_usd);
  currentGeneration()?.recordCharge(actualCostUsd);
  accountCache = null;
  await opts.onReceipt?.({ ...receipt, status: 'succeeded', ...(actualCostUsd !== undefined ? { actualCostUsd } : {}) }, spec);
  opts.onProgress?.(92, '视频已生成，正在下载成片到本机…');
  const buf = await downloadRainbowVideo(cfg, taskId, contentSha(task), opts.signal);
  notifyDownloaded(taskId);
  return {
    buffers: [buf],
    taskId,
    resolution,
    duration: num(task.billed_seconds) ?? num(task.actual_seconds) ?? duration,
    ...(actualCostUsd !== undefined ? { actualCostUsd } : {}),
  };
}

/** Status read and download only. Never submits a generation. */
export async function recoverRainbowVideo(
  order: VideoOrder,
  update: (status: 'succeeded' | 'failed' | 'pending', cost?: number) => Promise<void>,
): Promise<Buffer | undefined> {
  const cfg = await requireConfig();
  const status = await getRainbowAccountStatus(false);
  if (!status.signedIn || !status.userId) throw new VideoRecoveryAccessError(401);
  if (rainbowAccountHash(cfg, status.userId) !== order.accountHash) throw new VideoRecoveryAccessError(403);
  const task = await readTask(cfg, order.taskId);
  if (order.status === 'pending') {
    const stage = rainbowStage(task);
    if (stage === 'failed') {
      await update('failed');
      return undefined;
    }
    if (stage !== 'succeeded') {
      const reason = stage === 'attention' ? 'needs_reconciliation' as const : true;
      if (order.waitTimedOut !== reason) {
        order.waitTimedOut = reason;
        await update('pending');
      }
      return undefined;
    }
    accountCache = null;
    await update('succeeded', num(task.charged_usd));
  }
  const buf = await downloadRainbowVideo(cfg, order.taskId, contentSha(task));
  notifyDownloaded(order.taskId);
  return buf;
}


// ---------- redeem codes (M4-A) ----------

/** Codes POST /api/redeem can answer with (docs/cloud/rainbow-api-v1.md §2), plus two that only exist on this computer. */
export type RainbowRedeemErrorCode =
  | 'invalid_request' | 'redeem_code_invalid_format' | 'redeem_code_not_found' | 'redeem_code_used' | 'redeem_code_expired'
  | 'redeem_code_void' | 'redeem_rate_limited' | 'wallet_unavailable' | 'redeem_pending_review' | 'unauthorized' | 'backend_unreachable';

export const REDEEM_MESSAGES: Record<RainbowRedeemErrorCode, string> = {
  invalid_request: '请输入兑换码。',
  redeem_code_invalid_format: '兑换码格式不对，请检查有没有输错或漏掉字符（字母和数字不区分大小写）。',
  redeem_code_not_found: '没有找到这个兑换码，请核对后重新输入。',
  redeem_code_used: '这个兑换码已经被使用过了。',
  redeem_code_expired: '这个兑换码已过期。',
  redeem_code_void: '这个兑换码已作废，请联系客服。',
  redeem_rate_limited: '输错次数太多，已暂时限制兑换，请稍后再试。',
  wallet_unavailable: '余额服务暂时不可用，没有充值成功，兑换码仍然有效，请稍后再试。',
  redeem_pending_review: '充值结果还没有确认，请不要重复输入，联系客服核对。',
  unauthorized: 'Rainbow 登录已失效，请重新登录。',
  backend_unreachable: '连不上 Rainbow 后台，请检查网络后再试。',
};

export class RainbowRedeemError extends Error {
  readonly code: RainbowRedeemErrorCode;
  readonly status: number;
  readonly retryAfterMs?: number;
  constructor(code: RainbowRedeemErrorCode, status: number, retryAfterMs?: number) {
    super(REDEEM_MESSAGES[code]);
    this.name = 'RainbowRedeemError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface RainbowRedeemResult {
  /** Face value of the code, in yuan, as text ("100.00"). */
  faceValueCny: string;
  /** New balance in yuan ("99.99"), when the backend could read it right after the top-up. */
  balanceCny?: string;
  balanceUsd?: number;
  account: AccountStatus;
}

/** Redeem a top-up code for the signed-in account. The code is sent once to the Rainbow backend and never stored here. */
export async function redeemRainbowCode(code: string): Promise<RainbowRedeemResult> {
  if (!code.trim()) throw new RainbowRedeemError('invalid_request', 400);
  const cfg = await requireConfig();
  if (!cfg.token) throw new RainbowRedeemError('unauthorized', 401);
  let res: Response;
  try {
    res = await rainbowFetch(`${cfg.apiUrl}/api/redeem`, {
      method: 'POST',
      headers: headers(cfg, { Accept: 'application/json', 'Content-Type': 'application/json' }),
      body: JSON.stringify({ code }),
      signal: signalWithTimeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    // The request may or may not have arrived. Say so rather than "failed": the customer can look at the balance.
    throw new RainbowRedeemError('backend_unreachable', 503);
  }
  if (!res.ok) {
    let retryAfterMs: number | undefined;
    try { retryAfterMs = num(obj((await res.clone().json() as Record<string, unknown>).error).retry_after_ms); } catch { /* none */ }
    const err = await errorFrom(res);
    const known = Object.hasOwn(REDEEM_MESSAGES, err.code ?? '') ? err.code as RainbowRedeemErrorCode : undefined;
    if (known) throw new RainbowRedeemError(known, err.status, retryAfterMs);
    if (err.status === 401) throw new RainbowRedeemError('unauthorized', 401);
    throw new RainbowRedeemError('backend_unreachable', err.status >= 500 ? 503 : err.status);
  }
  const body = await res.json() as Record<string, unknown>;
  const redeemed = obj(body.redeemed);
  const balance = obj(body.balance);
  clearRainbowCaches();
  const account = await getRainbowAccountStatus(true);
  return {
    faceValueCny: str(obj(redeemed.face_value).cny) ?? '',
    ...(str(balance.cny) ? { balanceCny: str(balance.cny) } : {}),
    ...(num(balance.usd) !== undefined ? { balanceUsd: num(balance.usd) } : {}),
    account,
  };
}

// ---------- text AI ----------

/** A text model the Rainbow backend sells (GET /api/text/models). `id` is the public tier key. */
export interface RainbowTextModel {
  id: string;
  tier: 'default' | 'pro';
  displayName: string;
  upstreamModel: string;
  priceUsdPer1mInput?: number;
  priceUsdPer1mOutput?: number;
  maxOutputTokens?: number;
}

let textModelsCache: { at: number; key: string; models: RainbowTextModel[]; enabled: boolean } | null = null;

export function clearRainbowTextModelsCache() { textModelsCache = null; }

export function parseRainbowTextModels(payload: unknown): { enabled: boolean; models: RainbowTextModel[] } {
  const root = obj(payload);
  const enabled = root.enabled === true;
  const data = Array.isArray(root.data) ? root.data : [];
  const models: RainbowTextModel[] = [];
  for (const raw of data) {
    const m = obj(raw);
    const id = str(m.id);
    if (!id) continue;
    const price = obj(m.price);
    models.push({
      id,
      tier: m.tier === 'pro' ? 'pro' : 'default',
      displayName: str(m.display_name) ?? str(m.upstream_model) ?? id,
      upstreamModel: str(m.upstream_model) ?? id,
      ...(num(price.usd_per_1m_input_tokens) !== undefined ? { priceUsdPer1mInput: num(price.usd_per_1m_input_tokens) } : {}),
      ...(num(price.usd_per_1m_output_tokens) !== undefined ? { priceUsdPer1mOutput: num(price.usd_per_1m_output_tokens) } : {}),
      ...(num(m.max_output_tokens) !== undefined ? { maxOutputTokens: num(m.max_output_tokens) } : {}),
    });
  }
  return { enabled, models };
}

export function toRainbowTextDescriptor(m: RainbowTextModel): ModelDescriptor {
  // Use the upstream model id as the client-visible id when we have one, so existing
  // callers that ask for 'deepseek-v4.1-flash' resolve directly; fall back to the tier key.
  const clientId = m.upstreamModel || m.id;
  return {
    id: RAINBOW_MODEL_PREFIX + clientId,
    name: m.displayName,
    displayName: m.displayName,
    providerId: PROVIDER_ID,
    providerKind: 'opendesign-account',
    modality: 'text' as ModelModality,
    categories: ['LLM', m.tier === 'pro' ? 'PREMIUM' : 'FAST'],
    costTier: m.tier === 'pro' ? 'standard' : 'budget-10x',
    ...(m.priceUsdPer1mOutput !== undefined ? { priceUsd: m.priceUsdPer1mOutput, priceUnit: '1m-tokens' as const } : {}),
    priceLabel: 'Rainbow',
    supportedModes: ['chat', 'director'],
    aliases: [m.id, m.upstreamModel].filter((x): x is string => Boolean(x) && x !== clientId),
    isDefault: m.tier === 'default',
    available: true,
  };
}

export async function listRainbowTextModels(forceRefresh = false, signal?: AbortSignal): Promise<{ enabled: boolean; models: RainbowTextModel[] }> {
  const cfg = await requireConfig();
  const key = configKey(cfg);
  if (!forceRefresh && textModelsCache?.key === key && Date.now() - textModelsCache.at < MODELS_TTL_MS) {
    return { enabled: textModelsCache.enabled, models: textModelsCache.models };
  }
  const payload = await getJson(cfg, '/api/text/models', signal);
  const parsed = parseRainbowTextModels(payload);
  textModelsCache = { at: Date.now(), key, ...parsed };
  return parsed;
}

export interface RainbowTextResult {
  content: string;
  reasoning?: string;
  toolCalls?: unknown[];
  finishReason?: string;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number; costUsd?: number };
  modelId: string;
  providerId: string;
}

/**
 * POST /api/text/chat on the Rainbow backend. The backend proxies to our own
 * sub2api gateway, meters tokens and bills gift/balance; the client never sees
 * the gateway key. `model` is the public tier id ('default' | 'pro' | upstream id).
 */
export async function generateRainbowText(opts: {
  model?: string;
  messages: Array<Record<string, unknown>>;
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  responseFormat?: { type: 'json_object' | 'text' };
  tools?: unknown[];
  onDelta?: (delta: string) => void | Promise<void>;
  onReasoningDelta?: (delta: string) => void | Promise<void>;
  clientRequestId?: string;
  signal?: AbortSignal;
}): Promise<RainbowTextResult> {
  const cfg = await requireConfig();
  if (!cfg.token) throw new MissingProviderCredentialsError('Rainbow 登录已失效，请重新登录。');
  const wantStream = Boolean(opts.stream || opts.onDelta);
  const res = await rainbowFetch(`${cfg.apiUrl}/api/text/chat`, {
    method: 'POST',
    headers: headers(cfg, { Accept: wantStream ? 'text/event-stream' : 'application/json', 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      ...(opts.model ? { model: opts.model } : {}),
      messages: opts.messages,
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
      ...(opts.responseFormat ? { response_format: opts.responseFormat } : {}),
      ...(opts.tools?.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
      ...(opts.clientRequestId ? { client_request_id: opts.clientRequestId } : {}),
      stream: wantStream,
    }),
    signal: signalWithTimeout(300_000, opts.signal),
  });
  if (!res.ok) {
    const err = await errorFrom(res);
    // 402 = balance exhausted; give the client a code it can show as "余额不足".
    if (err.status === 402 || err.code === 'insufficient_balance') {
      throw new RainbowApiError(402, 'insufficient_balance', '余额不足，请充值或兑换码充值后再试。');
    }
    if (err.status === 503 && (err.code === 'text_unavailable' || err.code === 'hold_outcome_unknown')) {
      throw new RainbowApiError(503, 'text_unavailable', '文字 AI 暂不可用，请稍后再试。');
    }
    throw err;
  }
  const ct = res.headers.get('content-type') ?? '';
  if (wantStream && ct.includes('text/event-stream') && res.body) {
    return readRainbowTextStream(res.body, opts);
  }
  const json = await res.json() as Record<string, unknown>;
  const choice = (json.choices as any[])?.[0];
  const rainbow = obj(json.rainbow);
  const usageRaw = obj(rainbow.usage);
  return {
    content: choice?.message?.content ?? '',
    ...(choice?.message?.reasoning_content ? { reasoning: choice.message.reasoning_content } : {}),
    ...(Array.isArray(choice?.message?.tool_calls) ? { toolCalls: choice.message.tool_calls } : {}),
    ...(typeof choice?.finish_reason === 'string' ? { finishReason: choice.finish_reason } : {}),
    usage: {
      ...(num(usageRaw.prompt_tokens) !== undefined ? { promptTokens: num(usageRaw.prompt_tokens) } : {}),
      ...(num(usageRaw.completion_tokens) !== undefined ? { completionTokens: num(usageRaw.completion_tokens) } : {}),
    },
    modelId: str(json.model) ?? opts.model ?? 'default',
    providerId: PROVIDER_ID,
  };
}

async function readRainbowTextStream(body: ReadableStream<Uint8Array>, opts: { onDelta?: (d: string) => void | Promise<void>; onReasoningDelta?: (d: string) => void | Promise<void>; signal?: AbortSignal }): Promise<RainbowTextResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let reasoning = '';
  let finishReason: string | undefined;
  let usage: RainbowTextResult['usage'];
  const toolCalls: unknown[] = [];
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (raw === '[DONE]') continue;
        let chunk: any;
        try { chunk = JSON.parse(raw); } catch { continue; }
        if (chunk?.error) {
          const e = chunk.error as { code?: string; message?: string };
          throw new RainbowApiError(502, e.code, e.message ?? 'text upstream error');
        }
        const rainbowUsage = obj(obj(chunk).rainbow).usage;
        const u = rainbowUsage && typeof rainbowUsage === 'object' ? rainbowUsage as Record<string, unknown> : undefined;
        if (u) {
          usage = {
            ...(num(u.prompt_tokens) !== undefined ? { promptTokens: num(u.prompt_tokens) } : {}),
            ...(num(u.completion_tokens) !== undefined ? { completionTokens: num(u.completion_tokens) } : {}),
          };
        }
        const choice = chunk?.choices?.[0];
        if (!choice) continue;
        if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
        const delta = choice.delta ?? {};
        const piece = typeof delta.content === 'string' ? delta.content : '';
        if (piece) { content += piece; await opts.onDelta?.(piece); }
        const rPiece = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
        if (rPiece) { reasoning += rPiece; await opts.onReasoningDelta?.(rPiece); }
        if (Array.isArray(delta.tool_calls)) toolCalls.push(...delta.tool_calls);
      }
    }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* noop */ }
  }
  return {
    content, ...(reasoning ? { reasoning } : {}), ...(toolCalls.length ? { toolCalls } : {}),
    ...(finishReason ? { finishReason } : {}), ...(usage ? { usage } : {}),
    modelId: 'default', providerId: PROVIDER_ID,
  };
}
