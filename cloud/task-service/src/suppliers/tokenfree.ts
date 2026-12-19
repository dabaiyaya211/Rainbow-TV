// Adapter for 造片工厂·统一视频 (TokenFree Creative).
//
//   POST /v1/videos              -> { id, request_id, poll_interval_seconds }
//   GET  /v1/videos/{id}         -> { id, status, error?, video?: { duration } , ... }
//   GET  /v1/videos/{id}/content -> video bytes, possibly via redirect to another host
//   GET  /v1/models              -> model catalog
// One Bearer key for all calls. A 200/202 or an id does NOT mean success —
// only status done/completed does.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { networkErrorMayHaveBeenDelivered } from '../wallet.ts';
import type { DownloadResult, GenerationRequest, PollResult, SubmitResult, SupplierAdapter, UpstreamModel } from './types.ts';
import { parseRetryAfter } from './types.ts';

export interface TokenFreeOptions {
  id?: string;
  baseUrl: string;
  apiKey: string | undefined;
  submitTimeoutMs: number;
  requestTimeoutMs: number;
  downloadTimeoutMs: number;
  maxVideoBytes: number;
}

const QUEUED = new Set(['pending', 'queued', 'submitted']);
const RUNNING = new Set(['processing', 'in_progress', 'running', 'generating']);
const DONE = new Set(['done', 'completed', 'succeeded', 'success']);
const FAILED = new Set(['failed', 'error', 'cancelled', 'canceled', 'expired']);

const toNum = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? (v.trim() === '' ? NaN : Number(v)) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};

export class TokenFreeAdapter implements SupplierAdapter {
  readonly id: string;
  readonly displayName = '造片工厂·统一视频 (TokenFree Creative)';
  private readonly base: string;
  private readonly origin: string;

  private readonly o: TokenFreeOptions;

  constructor(o: TokenFreeOptions) {
    this.o = o;
    this.id = o.id ?? 'tokenfree';
    this.base = o.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    this.origin = new URL(this.base).origin;
  }

  private authHeaders(): Record<string, string> {
    if (!this.o.apiKey) throw new Error(`supplier ${this.id}: API key not configured`);
    return { authorization: `Bearer ${this.o.apiKey}` };
  }

  async listModels(): Promise<UpstreamModel[]> {
    const res = await fetch(`${this.base}/v1/models`, { headers: this.authHeaders(), signal: AbortSignal.timeout(this.o.requestTimeoutMs) });
    if (!res.ok) throw new Error(`GET /v1/models: HTTP ${res.status}`);
    const body = await res.json() as { data?: unknown[] } | unknown[];
    const list = (Array.isArray(body) ? body : body.data ?? []) as Record<string, any>[];
    return list.filter((m) => typeof m?.id === 'string').map((m) => parseModel(m));
  }

  /** GET /v1/usage: wallet balance in USD (checked 2026-12-19: {balance, remaining, unit: "USD", usage: {...}}). */
  async usage(): Promise<{ balanceUsd: number | null; raw: unknown }> {
    const res = await fetch(`${this.base}/v1/usage`, { headers: this.authHeaders(), signal: AbortSignal.timeout(this.o.requestTimeoutMs) });
    if (!res.ok) { await res.body?.cancel(); throw new Error(`GET /v1/usage: HTTP ${res.status}`); }
    const body = await res.json() as Record<string, any>;
    const unit = String(body.unit ?? 'USD').toUpperCase();
    const bal = toNum(body.remaining) ?? toNum(body.balance);
    return { balanceUsd: unit === 'USD' && bal !== undefined ? bal : null, raw: { balance: body.balance, remaining: body.remaining, unit: body.unit, usage_total: body.usage?.total ?? null } };
  }

  async submit(req: GenerationRequest, ctx: { taskId: string }): Promise<SubmitResult> {
    const payload: Record<string, unknown> = {
      model: req.model, prompt: req.prompt, duration: req.duration, resolution: req.resolution,
    };
    for (const k of ['ratio', 'reference_images', 'reference_videos', 'reference_audios', 'input_reference', 'last_frame'] as const) {
      if (req[k] !== undefined) payload[k] = req[k];
    }
    let res: Response;
    try {
      res = await fetch(`${this.base}/v1/videos`, {
        method: 'POST',
        // Idempotency-Key is harmless if unsupported and lets the supplier dedupe if it does support it.
        headers: { ...this.authHeaders(), 'content-type': 'application/json', 'idempotency-key': ctx.taskId, 'x-client-request-id': ctx.taskId },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.o.submitTimeoutMs),
      });
    } catch (err) {
      const reason = `network: ${(err as Error).name}${(err as { cause?: { code?: string } }).cause?.code ? ` ${(err as { cause: { code: string } }).cause.code}` : ''}`;
      if (!networkErrorMayHaveBeenDelivered(err)) return { kind: 'rejected', code: 'upstream_unreachable', message: reason };
      return { kind: 'unknown', reason };
    }
    let body: Record<string, any> = {};
    let bodyOk = true;
    try { body = await res.json() as Record<string, any>; } catch { bodyOk = false; }
    if (res.status >= 200 && res.status < 300) {
      if (bodyOk && typeof body.id === 'string' && body.id) {
        const pollSecs = toNum(body.poll_interval_seconds);
        return { kind: 'accepted', upstreamId: body.id, pollAfterMs: pollSecs !== undefined ? pollSecs * 1000 : undefined };
      }
      return { kind: 'unknown', reason: `HTTP ${res.status} without task id` };
    }
    if (res.status >= 500 || res.status === 408) return { kind: 'unknown', reason: `HTTP ${res.status}` };
    const err = errorOf(body);
    const code = res.status === 404 ? 'model_not_configured' : res.status === 400 ? 'invalid_parameters' : res.status === 429 ? 'upstream_rate_limited' : err.code || `upstream_http_${res.status}`;
    return { kind: 'rejected', httpStatus: res.status, code, message: err.message || `HTTP ${res.status}` };
  }

  async poll(upstreamId: string): Promise<PollResult> {
    let res: Response;
    try {
      res = await fetch(`${this.base}/v1/videos/${encodeURIComponent(upstreamId)}`, { headers: this.authHeaders(), signal: AbortSignal.timeout(this.o.requestTimeoutMs) });
    } catch (err) {
      return { kind: 'transient', reason: `network: ${(err as Error).name}` };
    }
    const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
    if (!res.ok) {
      // 造片工厂 accepts a POST first and validates later (seen 2026-12-19): a task with bad
      // input then answers the status query with HTTP 400 {error:{message,type}, task_id}.
      // That is a final failure of this task, not a hiccup: stop polling and settle it.
      if (res.status === 400 || res.status === 422) {
        let body: Record<string, any> | undefined;
        try { body = await res.json() as Record<string, any>; } catch { /* not JSON */ }
        if (body && body.error) {
          const e = errorOf(body);
          return { kind: 'failed', upstreamStatus: `http_${res.status}`, code: e.code || 'upstream_rejected', message: e.message || `HTTP ${res.status}`, raw: trimRaw(body) };
        }
        return { kind: 'transient', httpStatus: res.status, retryAfterMs, reason: `HTTP ${res.status}` };
      }
      await res.body?.cancel();
      return { kind: 'transient', httpStatus: res.status, retryAfterMs, reason: `HTTP ${res.status}` };
    }
    let body: Record<string, any>;
    try { body = await res.json() as Record<string, any>; } catch { return { kind: 'transient', httpStatus: res.status, reason: 'invalid JSON' }; }
    const status = String(body.status ?? '').toLowerCase();
    if (QUEUED.has(status)) return { kind: 'queued', upstreamStatus: status, progress: toNum(body.progress) };
    if (RUNNING.has(status)) return { kind: 'running', upstreamStatus: status, progress: toNum(body.progress) };
    if (DONE.has(status)) {
      // Bill by what was actually generated; prefer video.duration.
      const actual = toNum(body.video?.duration) ?? toNum(body.duration) ?? toNum(body.seconds);
      return { kind: 'succeeded', upstreamStatus: status, actualSeconds: actual, raw: trimRaw(body) };
    }
    if (FAILED.has(status)) {
      const e = errorOf(body);
      // Whether/what 造片工厂 bills for failed tasks is not documented yet (to be confirmed in M0-C).
      // These fields are only used if the pricing file sets failure_billing=follow_upstream.
      const chargedSeconds = toNum(body.billed_seconds) ?? toNum(body.charged_seconds) ?? toNum(body.usage?.seconds);
      const chargedUsd = toNum(body.charged_usd) ?? toNum(body.cost_usd) ?? toNum(body.usage?.cost_usd);
      return { kind: 'failed', upstreamStatus: status, code: e.code || 'upstream_failed', message: e.message || status, chargedSeconds, chargedUsd, raw: trimRaw(body) };
    }
    return { kind: 'transient', httpStatus: res.status, retryAfterMs, reason: `unrecognized status "${status}"` };
  }

  async download(upstreamId: string, destPath: string): Promise<DownloadResult> {
    let url = `${this.base}/v1/videos/${encodeURIComponent(upstreamId)}/content`;
    let res: Response | undefined;
    for (let hop = 0; hop <= 5; hop++) {
      // Only send our key to the supplier's own origin. If the supplier redirects
      // to storage on another host (CDN / signed URL), the key must not follow.
      const sameOrigin = new URL(url).origin === this.origin;
      try {
        res = await fetch(url, { headers: sameOrigin ? this.authHeaders() : {}, redirect: 'manual', signal: AbortSignal.timeout(this.o.downloadTimeoutMs) });
      } catch (err) {
        return { ok: false, transient: true, reason: `network: ${(err as Error).name}` };
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel();
        if (!loc) return { ok: false, transient: true, httpStatus: res.status, reason: 'redirect without Location' };
        const next = new URL(loc, url);
        if (next.protocol !== 'https:' && !(next.protocol === 'http:' && new URL(url).protocol === 'http:')) {
          return { ok: false, transient: false, reason: 'refusing redirect downgrade to non-HTTPS' };
        }
        url = next.toString();
        continue;
      }
      break;
    }
    if (!res) return { ok: false, transient: true, reason: 'no response' };
    if (res.status >= 300 && res.status < 400) return { ok: false, transient: false, reason: 'too many redirects' };
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      // 404/410 usually means the temporary file expired: retrying will not help.
      const transient = res.status === 429 || res.status >= 500 || res.status === 408;
      return { ok: false, transient, httpStatus: res.status, reason: `HTTP ${res.status}` };
    }
    const declared = toNum(res.headers.get('content-length'));
    if (declared !== undefined && declared > this.o.maxVideoBytes) {
      await res.body.cancel();
      return { ok: false, transient: false, reason: `video too large (${declared} bytes)` };
    }
    const hash = createHash('sha256');
    let bytes = 0;
    const max = this.o.maxVideoBytes;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        if (bytes > max) { cb(new Error('video exceeds size limit')); return; }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    const tmp = `${destPath}.part`;
    try {
      await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), meter, createWriteStream(tmp));
      if (declared !== undefined && declared !== bytes) throw new Error(`truncated download (${bytes}/${declared} bytes)`);
      await rename(tmp, destPath);
    } catch (err) {
      await rm(tmp, { force: true });
      return { ok: false, transient: true, reason: (err as Error).message };
    }
    return { ok: true, bytes, sha256: hash.digest('hex'), contentType: res.headers.get('content-type') };
  }
}

/**
 * The supplier's final status answer, kept in the task's event log so billing can be
 * checked against what the supplier said (duration, usage, cost fields). Signed
 * download URLs are shortened: they are temporary and not needed for billing.
 */
function trimRaw(body: Record<string, any>): unknown {
  const text = JSON.stringify(body, (_k, v) => (typeof v === 'string' && /^https?:\/\//.test(v) ? v.split('?')[0] : v));
  return text.length <= 4000 ? JSON.parse(text) : { truncated: text.slice(0, 4000) };
}

function errorOf(body: Record<string, any>): { code: string; message: string } {
  const e = body?.error;
  if (typeof e === 'string') return { code: '', message: e };
  if (e && typeof e === 'object') return { code: String(e.code ?? e.type ?? ''), message: String(e.message ?? '') };
  return { code: String(body?.code ?? ''), message: String(body?.message ?? '') };
}

/** The exact /v1/models fields are not documented yet; accept the common shapes. */
function parseModel(m: Record<string, any>): UpstreamModel {
  const d = m.duration ?? m.durations ?? m.limits?.duration ?? {};
  const minSeconds = toNum(m.min_duration) ?? toNum(d.min) ?? toNum(m.limits?.min_duration);
  const maxSeconds = toNum(m.max_duration) ?? toNum(d.max) ?? toNum(m.limits?.max_duration);
  const res = m.resolutions ?? m.supported_resolutions ?? m.limits?.resolutions;
  const cost = toNum(m.price_per_second) ?? toNum(m.pricing?.per_second) ?? toNum(m.pricing?.usd_per_second);
  return {
    id: m.id,
    minSeconds, maxSeconds,
    resolutions: Array.isArray(res) ? res.map(String) : typeof m.resolution === 'string' ? [m.resolution] : undefined,
    displayName: typeof m.display_name === 'string' && m.display_name ? m.display_name : undefined,
    costUsdPerSecond: cost,
  };
}
