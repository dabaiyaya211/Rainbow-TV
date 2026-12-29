// Rainbow text AI channel (RAI-57, contract RAI-55 v1).
//
// The client never talks to sub2api directly and never holds a gateway key.
// All text completions go through the Rainbow backend at `{apiUrl}/api/text/v1`
// with the customer's own session token (`rtv_...`), exactly like OpenTV's
// original Link profile but pointed at our gateway.
//
// Contract: RAI-55 `text-ai-contract` v1 — OpenAI-compatible
// `/models` + `/chat/completions`, plus `/account` for balance + gift quota.
import { createHash } from 'node:crypto';
import { MissingProviderCredentialsError } from './errors.ts';
import type { ModelDescriptor, ModelModality } from '../../shared/types.ts';
import type { ChatMessage, ChatToolCall } from './atlascloud.ts';
import { loopbackFetch } from '../loopback-fetch.ts';
import { readRainbowConfig, RainbowApiError, RAINBOW_MODEL_PREFIX } from './rainbow-account.ts';
import { loadRainbowToken } from './rainbow-session.ts';
import { RAINBOW_DEFAULT_API_URL } from '../../shared/rainbow-config.ts';

const MODELS_TTL_MS = 60_000;
const ACCOUNT_TTL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 300_000;

export interface RainbowTextConfig {
  apiUrl: string;
  token: string;
}

async function requireTextConfig(): Promise<RainbowTextConfig> {
  const cfg = readRainbowConfig(process.env, RAINBOW_DEFAULT_API_URL);
  if (!cfg) throw new Error('Rainbow account channel is not configured.');
  const stored = await loadRainbowToken(cfg.apiUrl);
  return { ...cfg, token: stored || cfg.token };
}

function textFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return new URL(url).hostname === '127.0.0.1' ? loopbackFetch(url, init) : fetch(url, init);
}

function textHeaders(cfg: RainbowTextConfig, extra: Record<string, string> = {}) {
  return { Authorization: `Bearer ${cfg.token}`, ...extra };
}

function signalWithTimeout(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function errorFrom(res: Response): Promise<RainbowApiError> {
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

async function getJson<T>(cfg: RainbowTextConfig, path: string, signal?: AbortSignal): Promise<T> {
  const res = await textFetch(cfg.apiUrl + path, {
    headers: textHeaders(cfg, { Accept: 'application/json' }),
    signal: signalWithTimeout(30_000, signal),
  });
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

// ---------- model catalog ----------

export interface RainbowTextTierModel {
  id: string;
  tier: 'default' | 'premium';
  displayName: string;
  isDefault: boolean;
  /** Upstream id used for routing; the client never calls it directly. */
  upstreamModel?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supports: { stream: boolean; tools: boolean; vision: boolean };
  pricePerMillionTokens?: {
    inputUsd?: number;
    outputUsd?: number;
    inputCny?: number;
    outputCny?: number;
  };
  available: boolean;
}

let textModelsCache: { at: number; key: string; models: RainbowTextTierModel[]; defaultModel: string } | null = null;

export function clearRainbowTextModelsCache() { textModelsCache = null; }

export function parseRainbowTextModels(payload: unknown): { models: RainbowTextTierModel[]; defaultModel: string } {
  const root = obj(payload);
  const data = Array.isArray(root.data) ? root.data : [];
  const models: RainbowTextTierModel[] = [];
  for (const raw of data) {
    const m = obj(raw);
    const id = str(m.id);
    if (!id) continue;
    const tier = m.tier === 'premium' ? 'premium' : 'default';
    const price = obj(m.price_per_million_tokens);
    const supports = obj(m.supports);
    models.push({
      id,
      tier,
      displayName: str(m.display_name) ?? id,
      isDefault: m.is_default === true,
      ...(str(m.upstream_model) ? { upstreamModel: str(m.upstream_model) } : {}),
      ...(num(m.context_window) !== undefined ? { contextWindow: num(m.context_window) } : {}),
      ...(num(m.max_output_tokens) !== undefined ? { maxOutputTokens: num(m.max_output_tokens) } : {}),
      supports: {
        stream: supports.stream !== false,
        tools: supports.tools !== false,
        vision: supports.vision === true,
      },
      ...(Object.keys(price).length ? {
        pricePerMillionTokens: {
          ...(num(price.input_usd) !== undefined ? { inputUsd: num(price.input_usd) } : {}),
          ...(num(price.output_usd) !== undefined ? { outputUsd: num(price.output_usd) } : {}),
          ...(num(price.input_cny) !== undefined ? { inputCny: num(price.input_cny) } : {}),
          ...(num(price.output_cny) !== undefined ? { outputCny: num(price.output_cny) } : {}),
        },
      } : {}),
      available: m.available !== false,
    });
  }
  const defaultModel = str(root.default_model) ?? models.find(m => m.isDefault)?.id ?? '';
  return { models, defaultModel };
}

export async function listRainbowTextModels(forceRefresh = false, signal?: AbortSignal): Promise<{ models: RainbowTextTierModel[]; defaultModel: string }> {
  const cfg = await requireTextConfig();
  const key = createHash('sha256').update(JSON.stringify([cfg.apiUrl, cfg.token])).digest('hex');
  if (!forceRefresh && textModelsCache?.key === key && Date.now() - textModelsCache.at < MODELS_TTL_MS) {
    return { models: textModelsCache.models, defaultModel: textModelsCache.defaultModel };
  }
  const payload = await getJson(cfg, '/api/text/v1/models', signal);
  const parsed = parseRainbowTextModels(payload);
  textModelsCache = { at: Date.now(), key, ...parsed };
  return parsed;
}

export function toRainbowTextDescriptor(m: RainbowTextTierModel): ModelDescriptor {
  return {
    id: RAINBOW_MODEL_PREFIX + m.id,
    name: m.displayName,
    displayName: m.displayName,
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account',
    modality: 'text' as ModelModality,
    categories: ['LLM', m.tier === 'premium' ? 'PREMIUM' : 'FAST'],
    costTier: m.tier === 'premium' ? 'standard' : 'budget-10x',
    ...(m.pricePerMillionTokens?.outputUsd !== undefined ? { priceUsd: m.pricePerMillionTokens.outputUsd, priceUnit: '1m-tokens' as const } : {}),
    priceLabel: 'Rainbow',
    supportedModes: ['chat', 'director'],
    isDefault: m.isDefault,
    available: m.available,
    ...(m.available ? {} : { disabledReason: '暂不可用' }),
  };
}

// ---------- account / balance ----------

export interface RainbowTextAccount {
  balanceQuota?: number;
  balanceUsd?: number;
  balanceCnyFen?: number;
  quotaPerUsd?: number;
  grant?: {
    granted: boolean;
    grantedAt?: number;
    initialQuota?: number;
    initialUsd?: number;
    remainingQuota?: number;
  };
  heldQuota?: number;
  usage30d?: {
    requests?: number;
    promptTokens?: number;
    completionTokens?: number;
    chargedQuota?: number;
  };
}

let textAccountCache: { at: number; key: string; account: RainbowTextAccount } | null = null;

export function clearRainbowTextAccountCache() { textAccountCache = null; }

export function parseRainbowTextAccount(payload: unknown): RainbowTextAccount {
  const root = obj(payload);
  const balance = obj(root.balance);
  const grant = obj(root.grant);
  const usage = obj(root.usage_30d);
  return {
    ...(num(balance.quota) !== undefined ? { balanceQuota: num(balance.quota) } : {}),
    ...(num(balance.usd) !== undefined ? { balanceUsd: num(balance.usd) } : {}),
    ...(num(balance.cny_fen) !== undefined ? { balanceCnyFen: num(balance.cny_fen) } : {}),
    ...(num(root.quota_per_usd) !== undefined ? { quotaPerUsd: num(root.quota_per_usd) } : {}),
    grant: {
      granted: grant.granted === true,
      ...(num(grant.granted_at) !== undefined ? { grantedAt: num(grant.granted_at) } : {}),
      ...(num(grant.initial_quota) !== undefined ? { initialQuota: num(grant.initial_quota) } : {}),
      ...(num(grant.initial_usd) !== undefined ? { initialUsd: num(grant.initial_usd) } : {}),
      ...(num(grant.remaining_quota) !== undefined ? { remainingQuota: num(grant.remaining_quota) } : {}),
    },
    ...(num(root.held_quota) !== undefined ? { heldQuota: num(root.held_quota) } : {}),
    usage30d: {
      ...(num(usage.requests) !== undefined ? { requests: num(usage.requests) } : {}),
      ...(num(usage.prompt_tokens) !== undefined ? { promptTokens: num(usage.prompt_tokens) } : {}),
      ...(num(usage.completion_tokens) !== undefined ? { completionTokens: num(usage.completion_tokens) } : {}),
      ...(num(usage.charged_quota) !== undefined ? { chargedQuota: num(usage.charged_quota) } : {}),
    },
  };
}

export async function getRainbowTextAccount(forceRefresh = false, signal?: AbortSignal): Promise<RainbowTextAccount> {
  const cfg = await requireTextConfig();
  const key = createHash('sha256').update(JSON.stringify([cfg.apiUrl, cfg.token])).digest('hex');
  if (!forceRefresh && textAccountCache?.key === key && Date.now() - textAccountCache.at < ACCOUNT_TTL_MS) {
    return textAccountCache.account;
  }
  const payload = await getJson(cfg, '/api/text/v1/account', signal);
  const account = parseRainbowTextAccount(payload);
  textAccountCache = { at: Date.now(), key, account };
  return account;
}

// ---------- chat completions ----------

export interface RainbowTextResult {
  content: string;
  reasoning?: string;
  toolCalls: ChatToolCall[];
  finishReason?: string;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number; costUsd?: number };
  modelId: string;
  providerId: string;
  rainbow?: { chargedQuota?: number; balanceQuota?: number; requestId?: string };
}

/**
 * POST /api/text/v1/chat/completions on the Rainbow backend.
 * `model` is the public model id from the catalog (e.g. 'deepseek-v4.1-flash').
 * The backend proxies to sub2api, meters tokens and bills gift/balance.
 */
export async function generateRainbowText(opts: {
  model?: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  responseFormat?: { type: 'json_object' | 'text' };
  tools?: unknown[];
  onDelta?: (delta: string) => void | Promise<void>;
  onReasoningDelta?: (delta: string) => void | Promise<void>;
  signal?: AbortSignal;
}): Promise<RainbowTextResult> {
  const cfg = await requireTextConfig();
  if (!cfg.token) throw new MissingProviderCredentialsError('Rainbow 登录已失效，请重新登录。');

  const wantStream = Boolean(opts.stream || opts.onDelta || opts.onReasoningDelta);
  const url = `${cfg.apiUrl}/api/text/v1/chat/completions`;

  const res = await textFetch(url, {
    method: 'POST',
    headers: textHeaders(cfg, {
      Accept: wantStream ? 'text/event-stream' : 'application/json',
      'Content-Type': 'application/json',
    }),
    body: JSON.stringify({
      ...(opts.model ? { model: opts.model } : {}),
      messages: opts.messages,
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
      ...(opts.responseFormat ? { response_format: opts.responseFormat } : {}),
      ...(opts.tools?.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
      stream: wantStream,
      ...(wantStream ? { stream_options: { include_usage: true } } : {}),
    }),
    signal: signalWithTimeout(REQUEST_TIMEOUT_MS, opts.signal),
    redirect: 'error',
  });

  if (!res.ok) {
    const err = await errorFrom(res);
    // Contract §4: map backend error codes to user-facing messages.
    if (err.status === 402 || err.code === 'insufficient_balance') {
      throw new RainbowApiError(402, 'insufficient_balance', '余额不足，请充值或兑换码充值后再试。');
    }
    if (err.status === 503 && (err.code === 'model_unavailable' || err.code === 'wallet_unavailable')) {
      throw new RainbowApiError(503, err.code, '文字 AI 暂不可用，请稍后再试。');
    }
    if (err.status === 401 || err.code === 'unauthorized') {
      throw new RainbowApiError(401, 'unauthorized', 'Rainbow 登录已失效，请重新登录。');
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
  const usageRaw = obj(json.usage);
  return {
    content: choice?.message?.content ?? '',
    ...(choice?.message?.reasoning_content ? { reasoning: choice.message.reasoning_content } : {}),
    toolCalls: Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [],
    ...(typeof choice?.finish_reason === 'string' ? { finishReason: choice.finish_reason } : {}),
    usage: {
      ...(num(usageRaw.prompt_tokens) !== undefined ? { promptTokens: num(usageRaw.prompt_tokens) } : {}),
      ...(num(usageRaw.completion_tokens) !== undefined ? { completionTokens: num(usageRaw.completion_tokens) } : {}),
      ...(num(usageRaw.total_tokens) !== undefined ? { totalTokens: num(usageRaw.total_tokens) } : {}),
    },
    modelId: str(json.model) ?? opts.model ?? '',
    providerId: 'opendesign-account',
    ...(Object.keys(rainbow).length ? {
      rainbow: {
        ...(num(rainbow.charged_quota) !== undefined ? { chargedQuota: num(rainbow.charged_quota) } : {}),
        ...(num(rainbow.balance_quota) !== undefined ? { balanceQuota: num(rainbow.balance_quota) } : {}),
        ...(str(rainbow.request_id) ? { requestId: str(rainbow.request_id) } : {}),
      },
    } : {}),
  };
}

async function readRainbowTextStream(
  body: ReadableStream<Uint8Array>,
  opts: { onDelta?: (d: string) => void | Promise<void>; onReasoningDelta?: (d: string) => void | Promise<void>; signal?: AbortSignal },
): Promise<RainbowTextResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let reasoning = '';
  let finishReason: string | undefined;
  let usage: RainbowTextResult['usage'];
  let rainbow: RainbowTextResult['rainbow'];
  let modelId = '';
  const toolCalls: ChatToolCall[] = [];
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
        if (typeof chunk?.model === 'string') modelId = chunk.model;
        const rainbowChunk = obj(chunk?.rainbow);
        if (Object.keys(rainbowChunk).length) {
          rainbow = {
            ...(num(rainbowChunk.charged_quota) !== undefined ? { chargedQuota: num(rainbowChunk.charged_quota) } : {}),
            ...(num(rainbowChunk.balance_quota) !== undefined ? { balanceQuota: num(rainbowChunk.balance_quota) } : {}),
            ...(str(rainbowChunk.request_id) ? { requestId: str(rainbowChunk.request_id) } : {}),
          };
        }
        const chunkUsage = obj(chunk?.usage);
        if (Object.keys(chunkUsage).length) {
          usage = {
            ...(num(chunkUsage.prompt_tokens) !== undefined ? { promptTokens: num(chunkUsage.prompt_tokens) } : {}),
            ...(num(chunkUsage.completion_tokens) !== undefined ? { completionTokens: num(chunkUsage.completion_tokens) } : {}),
            ...(num(chunkUsage.total_tokens) !== undefined ? { totalTokens: num(chunkUsage.total_tokens) } : {}),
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
        if (Array.isArray(delta.tool_calls)) toolCalls.push(...(delta.tool_calls as ChatToolCall[]));
      }
    }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* noop */ }
  }
  return {
    content, ...(reasoning ? { reasoning } : {}), toolCalls,
    ...(finishReason ? { finishReason } : {}), ...(usage ? { usage } : {}),
    modelId, providerId: 'opendesign-account', ...(rainbow ? { rainbow } : {}),
  };
}
