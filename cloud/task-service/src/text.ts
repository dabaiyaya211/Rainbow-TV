// Text AI (chat completions) sold through this service.
//
//   POST /api/text/chat  ->  our sub2api gateway  ->  upstream model
//
// Billing model (same ledger discipline as video tasks):
//   1. Price the request from the configured per-tier token prices.
//   2. Hold an estimate on the wallet (prompt estimate + max output tokens).
//   3. Call the upstream once. On success, charge actual token usage:
//      gift quota first (one-time signup gift), the rest from the wallet hold.
//      Release whatever the hold did not use.
//   4. Upstream failure / rejection -> release the whole hold, gift untouched.
//   5. Anything we cannot classify -> needs_review, hold kept for an operator.
//
// The gift is one row per account (gift_grants), created lazily on first use,
// so "first registration" = first time we see the account ask for text AI.
import { createHash, randomUUID } from 'node:crypto';
import type { Store, TextLedgerRow, TextRequestRow } from './db.ts';
import type { Pricing, TextModelConfig } from './config.ts';
import type { Wallet, WalletOutcome } from './wallet.ts';
import { cnyView } from './money.ts';

export interface TextTier {
  key: string;
  cfg: TextModelConfig;
  priceIn: number;   // USD per 1M input tokens (customer price)
  priceOut: number;  // USD per 1M output tokens
  costIn: number;    // USD per 1M input tokens (our cost, internal)
  costOut: number;
}

interface ResolvedPricing {
  giftUsd: number;
  defaultMaxOut: number;
  markup: number;
  defaultTier: string;
  proTier: string;
  tiers: Map<string, TextTier>;
}

function resolveTextPricing(p: Pricing | undefined): ResolvedPricing | null {
  const t = p?.text;
  if (!t?.models?.tiers) return null;
  const tiers = new Map<string, TextTier>();
  for (const [key, m] of Object.entries(t.models.tiers)) {
    if (!m?.upstream_model) continue; // unconfigured tier = hidden
    const costIn = m.cost_usd_per_1m_input_tokens ?? (m.price_usd_per_1m_input_tokens || 0) / (t.default_markup ?? 1.5);
    const costOut = m.cost_usd_per_1m_output_tokens ?? (m.price_usd_per_1m_output_tokens || 0) / (t.default_markup ?? 1.5);
    tiers.set(key, {
      key, cfg: m,
      priceIn: m.price_usd_per_1m_input_tokens, priceOut: m.price_usd_per_1m_output_tokens,
      costIn, costOut,
    });
  }
  return {
    giftUsd: t.gift_usd ?? 0,
    defaultMaxOut: t.default_max_output_tokens ?? 4096,
    markup: t.default_markup ?? 1.5,
    defaultTier: t.models.default_tier ?? 'default',
    proTier: t.models.pro_tier ?? 'pro',
    tiers,
  };
}

export interface ChatRequest {
  model?: string;          // public tier key or upstream model id
  messages: unknown[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  [k: string]: unknown;
}

export class TextService {
  private accountChains = new Map<string, Promise<unknown>>();
  private locks = new Map<string, Promise<void>>();
  readonly store: Store;
  readonly wallet: Wallet;
  private readonly pricing: () => Pricing | undefined;
  private readonly env: { upstreamUrl: string; upstreamKey?: string; enabled: boolean; timeoutMs: number };
  private readonly quotaPerUsd: number;
  private readonly cny: Pricing['cny'];

  constructor(
    store: Store,
    wallet: Wallet,
    pricing: () => Pricing | undefined,
    env: { upstreamUrl: string; upstreamKey?: string; enabled: boolean; timeoutMs: number },
    quotaPerUsd: number,
    cny: Pricing['cny'],
  ) {
    this.store = store;
    this.wallet = wallet;
    this.pricing = pricing;
    this.env = env;
    this.quotaPerUsd = quotaPerUsd;
    this.cny = cny;
  }

  private get rp(): ResolvedPricing | null {
    return resolveTextPricing(this.pricing());
  }

  get enabled(): boolean {
    return this.env.enabled && !!this.env.upstreamUrl && !!this.env.upstreamKey && !!this.rp;
  }

  private withAccountLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.accountChains.get(accountId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.accountChains.set(accountId, tail);
    void tail.then(() => { if (this.accountChains.get(accountId) === tail) this.accountChains.delete(accountId); });
    return next;
  }

  private async lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    while (this.locks.has(key)) await this.locks.get(key);
    let release!: () => void;
    this.locks.set(key, new Promise<void>((r) => { release = r; }));
    try { return await fn(); } finally { this.locks.delete(key); release(); }
  }

  // ---------- catalog ----------
  listModels(): Record<string, unknown> {
    const rp = this.rp;
    const q = this.quotaPerUsd;
    const tiers: Record<string, unknown>[] = [];
    if (rp) {
      for (const key of [rp.defaultTier, rp.proTier]) {
        const t = rp.tiers.get(key);
        if (!t) continue;
        tiers.push({
          id: key, tier: key === rp.defaultTier ? 'default' : 'pro',
          display_name: t.cfg.display_name ?? t.cfg.upstream_model,
          upstream_model: t.cfg.upstream_model,
          price: {
            usd_per_1m_input_tokens: t.priceIn, usd_per_1m_output_tokens: t.priceOut,
            quota_per_1m_input_tokens: Math.round(t.priceIn * q), quota_per_1m_output_tokens: Math.round(t.priceOut * q),
          },
          max_output_tokens: t.cfg.max_output_tokens,
        });
      }
    }
    return { object: 'list', enabled: this.enabled, data: tiers };
  }

  // ---------- gift ----------
  /** Lazily create the one-time gift. Returns remaining gift quota for the account (0 when disabled/already granted). */
  private ensureGift(accountId: string): number {
    const rp = this.rp;
    if (!rp || rp.giftUsd <= 0) return this.store.getGiftGrant(accountId)?.remaining_quota ?? 0;
    const amount = Math.round(rp.giftUsd * this.quotaPerUsd);
    const row = this.store.ensureGiftGrant(accountId, amount, 'signup gift (text AI)');
    return row.remaining_quota;
  }

  giftView(accountId: string): Record<string, unknown> {
    const row = this.store.getGiftGrant(accountId);
    const rp = this.rp;
    const q = this.quotaPerUsd;
    const granted = row?.amount_quota ?? 0;
    const remaining = row?.remaining_quota ?? 0;
    return {
      enabled: this.enabled,
      granted_quota: granted,
      remaining_quota: remaining,
      granted_usd: granted / q,
      remaining_usd: remaining / q,
      remaining_cny: cnyView(remaining, q, this.cny),
      gift_usd_configured: rp?.giftUsd ?? 0,
    };
  }

  // ---------- pricing helpers ----------
  private estimateInTokens(messages: unknown[]): number {
    try {
      // UTF-8 bytes / 3: conservative for CJK (~1 token/char) and adequate for English (~4 chars/token).
      const bytes = Buffer.byteLength(JSON.stringify(messages ?? []), 'utf8');
      return Math.max(1, Math.ceil(bytes / 3));
    } catch { return 1_000; }
  }

  private priceFor(tier: TextTier, promptTokens: number, completionTokens: number): { chargeUsd: number; costUsd: number } {
    const chargeUsd = (promptTokens * tier.priceIn + completionTokens * tier.priceOut) / 1_000_000;
    const costUsd = (promptTokens * tier.costIn + completionTokens * tier.costOut) / 1_000_000;
    return { chargeUsd, costUsd };
  }

  private holdEstimate(tier: TextTier, messages: unknown[], maxOut: number): number {
    const inTok = this.estimateInTokens(messages);
    const { chargeUsd } = this.priceFor(tier, inTok, maxOut);
    // quota, rounded up; never below 1 quota when any charge is possible
    return Math.max(1, Math.ceil(chargeUsd * this.quotaPerUsd));
  }

  // ---------- request validation ----------
  private resolveTier(requested: string | undefined): TextTier | { error: string } {
    const rp = this.rp;
    if (!rp) return { error: 'text AI is not configured' };
    const want = (requested ?? '').trim() || rp.defaultTier;
    // Accept tier key, public model id, or the raw upstream model id.
    const byKey = rp.tiers.get(want);
    if (byKey) return byKey;
    for (const t of rp.tiers.values()) {
      if (t.cfg.upstream_model === want || t.cfg.display_name === want) return t;
    }
    const names = [...rp.tiers.values()].map((t) => t.cfg.upstream_model).join(', ');
    return { error: `unknown text model "${want}"; available: ${names}` };
  }

  // ---------- main entry ----------
  async chat(accountId: string, body: unknown): Promise<{ status: number; body: unknown } | { stream: Response }> {
    if (!this.enabled) {
      return { status: 503, body: { error: { code: 'text_unavailable', message: 'text AI is not enabled on this backend' } } };
    }
    const b = (body ?? {}) as Record<string, unknown>;
    const messages = b.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      return { status: 400, body: { error: { code: 'invalid_request', message: 'messages must be a non-empty array' } } };
    }
    const tierOrErr = this.resolveTier(typeof b.model === 'string' ? b.model : undefined);
    if ('error' in tierOrErr) return { status: 400, body: { error: { code: 'invalid_request', message: tierOrErr.error } } };
    const tier = tierOrErr;
    const maxOut = Math.min(
      tier.cfg.max_output_tokens,
      Number(b.max_tokens ?? b.max_completion_tokens ?? this.rp!.defaultMaxOut) || this.rp!.defaultMaxOut,
    );

    // Idempotent replay on client_request_id.
    const crid = typeof b.client_request_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(b.client_request_id)
      ? b.client_request_id : `auto-${randomUUID()}`;
    const hash = createHash('sha256')
      .update(JSON.stringify({ model: tier.key, messages, maxOut }))
      .digest('hex');
    const existing = this.store.findTextByClientRequest(accountId, crid);
    if (existing) {
      if (existing.request_hash !== hash) {
        return { status: 409, body: { error: { code: 'idempotency_conflict', message: 'client_request_id was already used for a different request' }, request_id: existing.id } };
      }
      return { status: 200, body: { ...this.view(existing), idempotent_replay: true } };
    }

    return this.withAccountLock(accountId, async () => {
      // ensure gift exists (lazy grant on first use)
      this.ensureGift(accountId);
      const id = `txt_${randomUUID().replace(/-/g, '')}`;
      const now = Date.now();
      const req: TextRequestRow = {
        id, account_id: accountId, client_request_id: crid, request_hash: hash,
        tier: tier.key, upstream_model: tier.cfg.upstream_model,
        request_json: JSON.stringify(b), status: 'created',
        prompt_tokens: null, completion_tokens: null, charge_quota: null,
        gift_quota: null, wallet_quota: null, hold_quota: 0, gift_hold_quota: 0,
        wallet_status: 'none', error_code: null, error_message: null,
        created_at: now, completed_at: null,
      };
      try {
        this.store.insertTextRequest(req);
      } catch (err) {
        if (String((err as Error).message).includes('UNIQUE')) {
          const again = this.store.findTextByClientRequest(accountId, crid);
          if (again) return { status: 200, body: { ...this.view(again), idempotent_replay: true } };
        }
        throw err;
      }

      // Reserve gift first (atomic, inside the account lock), then hold wallet for the remainder.
      // Reserving here — not at settle — means concurrent requests each see the reduced gift balance,
      // so they cannot all assume the full gift covers them and skip the wallet hold.
      const estimate = this.holdEstimate(tier, messages, maxOut);
      const giftHold = this.store.takeGift(accountId, estimate);
      if (giftHold > 0) this.store.updateTextRequest(id, { gift_hold_quota: giftHold });
      const walletHold = estimate - giftHold;
      if (walletHold > 0) {
        const held = await this.applyHold(id, accountId, walletHold);
        if (held !== 'ok') {
          // Return the reserved gift since we are not calling upstream.
          this.store.returnGift(accountId, giftHold);
          this.store.updateTextRequest(id, { gift_hold_quota: 0 });
          return held;
        }
      } else {
        this.store.updateTextRequest(id, { status: 'calling' });
      }

      if (b.stream === true) {
        return this.callUpstreamStream(id, accountId, tier, b, maxOut);
      }
      return this.callUpstreamOnce(id, accountId, tier, b, maxOut);
    });
  }

  private async applyHold(id: string, accountId: string, amount: number): Promise<'ok' | { status: number; body: unknown }> {
    const ledgerId = this.store.addTextLedger({ request_id: id, account_id: accountId, type: 'hold', amount_quota: amount, cost_usd_micros: 0, wallet_status: 'pending', note: null });
    const out = await this.wallet.debit(accountId, amount, `rainbow text ${id} hold`);
    switch (out.kind) {
      case 'applied':
        this.store.updateTextRequest(id, { hold_quota: amount, status: 'calling', wallet_status: 'applied' });
        return 'ok';
      case 'insufficient':
        this.store.setTextLedgerWallet(ledgerId, 'failed', 'insufficient balance');
        this.store.updateTextRequest(id, { status: 'failed', error_code: 'insufficient_balance', error_message: `need ${amount}, have ${out.balance}`, completed_at: Date.now() });
        return { status: 402, body: { error: { code: 'insufficient_balance', message: 'Not enough balance for this text request', required_quota: amount, balance_quota: out.balance }, request_id: id } };
      case 'failed':
        this.store.setTextLedgerWallet(ledgerId, 'failed', out.reason);
        this.store.updateTextRequest(id, { status: 'failed', error_code: 'wallet_unavailable', error_message: out.reason, completed_at: Date.now() });
        return { status: 503, body: { error: { code: 'wallet_unavailable', message: 'Balance service unavailable, nothing was charged' } } };
      case 'unknown':
        this.store.setTextLedgerWallet(ledgerId, 'unknown', out.reason);
        this.store.updateTextRequest(id, { status: 'needs_review', error_code: 'hold_outcome_unknown', error_message: out.reason });
        return { status: 503, body: { error: { code: 'hold_outcome_unknown', message: 'Balance service did not confirm; an operator will check' } } };
    }
  }

  // ---------- upstream calls ----------
  private upstreamPayload(tier: TextTier, b: Record<string, unknown>, maxOut: number, stream: boolean): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      model: tier.cfg.upstream_model,
      messages: b.messages,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    };
    for (const k of ['temperature', 'top_p', 'presence_penalty', 'frequency_penalty', 'stop', 'response_format', 'tools', 'tool_choice', 'user'] as const) {
      if (b[k] !== undefined) payload[k] = b[k];
    }
    const maxTok = Number(b.max_tokens ?? b.max_completion_tokens);
    payload.max_tokens = Number.isFinite(maxTok) && maxTok > 0 ? Math.min(Math.floor(maxTok), maxOut) : maxOut;
    return payload;
  }

  private async callUpstreamOnce(id: string, accountId: string, tier: TextTier, b: Record<string, unknown>, maxOut: number): Promise<{ status: number; body: unknown }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.env.timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.env.upstreamUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.env.upstreamKey}` },
        body: JSON.stringify(this.upstreamPayload(tier, b, maxOut, false)),
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = (err as Error).message;
      this.store.updateTextRequest(id, { status: 'failed', error_code: 'upstream_unreachable', error_message: msg, completed_at: Date.now() });
      await this.releaseHold(id, accountId, 'upstream unreachable');
      return { status: 502, body: { error: { code: 'upstream_error', message: 'text upstream is unreachable' } } };
    }
    // Keep the timer running until the body is fully read; clearing here would leave
    // a stalled body read hanging indefinitely if the upstream stops responding mid-body.

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      clearTimeout(timer);
      const fail = this.classifyUpstreamError(res.status, text);
      this.store.updateTextRequest(id, { status: 'failed', error_code: fail.code, error_message: fail.message, completed_at: Date.now() });
      await this.releaseHold(id, accountId, `upstream HTTP ${res.status}`);
      return { status: fail.clientStatus, body: { error: { code: fail.code, message: fail.message } } };
    }

    let data: any;
    try { data = await res.json(); clearTimeout(timer); } catch {
      clearTimeout(timer);
      this.store.updateTextRequest(id, { status: 'failed', error_code: 'upstream_bad_response', error_message: 'non-JSON upstream response', completed_at: Date.now() });
      await this.releaseHold(id, accountId, 'bad upstream response');
      return { status: 502, body: { error: { code: 'upstream_error', message: 'upstream returned a non-JSON response' } } };
    }

    const usage = data?.usage ?? {};
    const promptTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
    const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
    await this.settle(id, accountId, tier, promptTokens, completionTokens, 'succeeded', data);
    const row = this.store.getTextRequest(id)!;
    // Return the upstream body but replace model with our public tier id and add our request id.
    return { status: 200, body: { ...data, id: id, model: tier.key, rainbow: { request_id: id, tier: tier.key, usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens }, charge_quota: row.charge_quota, gift_quota: row.gift_quota, wallet_quota: row.wallet_quota } } };
  }

  /** Streaming: pipe SSE through, capture usage from the final chunk, settle at end. */
  private async callUpstreamStream(id: string, accountId: string, tier: TextTier, b: Record<string, unknown>, maxOut: number): Promise<{ stream: Response }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.env.timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.env.upstreamUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.env.upstreamKey}` },
        body: JSON.stringify(this.upstreamPayload(tier, b, maxOut, true)),
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      this.store.updateTextRequest(id, { status: 'failed', error_code: 'upstream_unreachable', error_message: (err as Error).message, completed_at: Date.now() });
      await this.releaseHold(id, accountId, 'upstream unreachable');
      // Return a JSON error in-stream shape so clients get a clean failure.
      const errBody = JSON.stringify({ error: { code: 'upstream_error', message: 'text upstream is unreachable' } });
      return { stream: new Response(errBody, { status: 502, headers: { 'content-type': 'application/json' } }) };
    }
    clearTimeout(timer);

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      const fail = this.classifyUpstreamError(res.status, text);
      this.store.updateTextRequest(id, { status: 'failed', error_code: fail.code, error_message: fail.message, completed_at: Date.now() });
      await this.releaseHold(id, accountId, `upstream HTTP ${res.status}`);
      const errBody = JSON.stringify({ error: { code: fail.code, message: fail.message } });
      return { stream: new Response(errBody, { status: fail.clientStatus, headers: { 'content-type': 'application/json' } }) };
    }

    const upstream = res.body;
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
    let settled = false;
    let hasNeedsReview = false;
    const finish = async (promptTokens: number, completionTokens: number) => {
      if (settled || hasNeedsReview) return;
      settled = true;
      await this.settle(id, accountId, tier, promptTokens, completionTokens, 'succeeded', null);
    };

    // `this` inside the ReadableStream source methods is the source object, not the service.
    const self = this;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const reader = upstream.getReader();
        let buf = '';
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
            buf += decoder.decode(value, { stream: true });
            // Parse SSE lines for a usage chunk ("data: {...}" with usage field).
            let idx: number;
            while ((idx = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (!payload || payload === '[DONE]') continue;
              try {
                const j = JSON.parse(payload);
                if (j?.usage) usage = j.usage;
              } catch { /* partial JSON; ignore */ }
            }
          }
        } catch (err) {
          // Client disconnected or upstream broke mid-stream: we cannot tell if it finished.
          hasNeedsReview = true;
          self.store.updateTextRequest(id, { status: 'needs_review', error_code: 'stream_interrupted', error_message: (err as Error).message });
          return;
        } finally {
          clearTimeout(timer);
          try { controller.close(); } catch { /* already closed */ }
          if (hasNeedsReview) return; // interrupted: row stays needs_review for an operator
          const pt = Number(usage?.prompt_tokens ?? 0) || 0;
          const ct = Number(usage?.completion_tokens ?? 0) || 0;
          if (pt + ct > 0) await finish(pt, ct);
          else {
            // No usage reported: charge nothing, release the whole hold.
            settled = true;
            self.store.updateTextRequest(id, { status: 'succeeded', error_code: 'usage_missing', completed_at: Date.now() });
            await self.releaseHold(id, accountId, 'stream ended without usage');
          }
        }
      },
      cancel() {
        ctrl.abort();
      },
    });
    return { stream: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'connection': 'keep-alive' } }) };
  }

  private classifyUpstreamError(status: number, text: string): { code: string; message: string; clientStatus: number } {
    const msg = text.slice(0, 400);
    if (status === 401 || status === 403) return { code: 'upstream_auth', message: 'text upstream rejected our credentials', clientStatus: 502 };
    if (status === 429) return { code: 'upstream_busy', message: 'text upstream is busy, try again shortly', clientStatus: 503 };
    if (status >= 500) return { code: 'upstream_error', message: 'text upstream failed', clientStatus: 502 };
    // 4xx: the request itself was rejected (bad model, context too long, etc). Nothing was billed upstream.
    return { code: 'upstream_rejected', message: `text upstream rejected the request (HTTP ${status})`, clientStatus: status === 400 ? 400 : 502 };
  }

  // ---------- settlement ----------
  private async settle(id: string, accountId: string, tier: TextTier, promptTokens: number, completionTokens: number, final: 'succeeded', _data: unknown): Promise<void> {
    const { chargeUsd, costUsd } = this.priceFor(tier, promptTokens, completionTokens);
    const chargeQuota = Math.max(0, Math.ceil(chargeUsd * this.quotaPerUsd));
    const costMicros = Math.round(costUsd * 1e6);
    const row = this.store.getTextRequest(id)!;
    const hold = row.hold_quota;

    // Gift was already reserved (gift_hold_quota) at request time.
    // Apply as much of the reserved gift as needed, return any unused portion.
    // If the actual charge exceeds the reserved gift, also take more from the remaining pool.
    const giftHold = row.gift_hold_quota ?? 0;
    let giftPart = Math.min(chargeQuota, giftHold);
    const giftRefund = giftHold - giftPart;
    const walletNeeded = chargeQuota - giftPart;
    const walletPart = Math.min(walletNeeded, hold);
    const release = hold - walletPart;
    // Shortfall: charge exceeded gift_hold + wallet_hold (estimate undershot). Try to take extra gift.
    const shortfall = walletNeeded - walletPart;
    const extraGift = shortfall > 0 ? this.store.takeGift(accountId, shortfall) : 0;
    giftPart += extraGift;
    const uncollected = shortfall - extraGift;

    this.store.tx(() => {
      if (giftRefund > 0) this.store.returnGift(accountId, giftRefund);
      if (giftPart > 0) {
        this.store.addTextLedger({ request_id: id, account_id: accountId, type: 'gift', amount_quota: giftPart, cost_usd_micros: costMicros, wallet_status: 'none', note: 'signup gift used' });
      }
      if (walletPart > 0 || chargeQuota > 0) {
        this.store.addTextLedger({ request_id: id, account_id: accountId, type: 'capture', amount_quota: walletPart, cost_usd_micros: costMicros, wallet_status: 'none', note: uncollected > 0 ? `estimate overshot: ${uncollected} quota uncollected` : null });
      }
      if (release > 0) {
        this.store.addTextLedger({ request_id: id, account_id: accountId, type: 'release', amount_quota: release, cost_usd_micros: 0, wallet_status: 'pending', note: 'unused part of hold' });
      }
      this.store.updateTextRequest(id, {
        prompt_tokens: promptTokens, completion_tokens: completionTokens,
        charge_quota: chargeQuota, gift_quota: giftPart, wallet_quota: walletPart, gift_hold_quota: 0,
        completed_at: Date.now(),
      });
    });
    await this.applyPendingReleases(id);
    this.store.updateTextRequest(id, { status: 'succeeded' });
  }

  private async releaseHold(id: string, accountId: string, reason: string): Promise<void> {
    const row = this.store.getTextRequest(id);
    if (!row) return;
    // Return any reserved gift quota that was not consumed.
    if ((row.gift_hold_quota ?? 0) > 0) {
      this.store.returnGift(accountId, row.gift_hold_quota);
      this.store.updateTextRequest(id, { gift_hold_quota: 0 });
    }
    const release = row.hold_quota;
    if (release <= 0) return;
    this.store.addTextLedger({ request_id: id, account_id: accountId, type: 'release', amount_quota: release, cost_usd_micros: 0, wallet_status: 'pending', note: reason });
    await this.applyPendingReleases(id);
  }

  private async applyPendingReleases(id: string): Promise<void> {
    const rows = this.store.pendingTextReleases(id);
    for (const row of rows) {
      const out = await this.wallet.credit(row.account_id, row.amount_quota, `rainbow text ${id} refund`);
      if (out.kind === 'applied') {
        this.store.setTextLedgerWallet(row.id, 'applied');
      } else if (out.kind === 'unknown') {
        this.store.setTextLedgerWallet(row.id, 'unknown', out.reason);
        this.store.updateTextRequest(id, { status: 'needs_review', error_code: 'refund_outcome_unknown', error_message: out.reason });
        return;
      } else {
        this.store.setTextLedgerWallet(row.id, 'pending', out.kind === 'failed' ? out.reason : 'credit refused');
        return;
      }
    }
  }

  // ---------- views ----------
  view(r: TextRequestRow): Record<string, unknown> {
    const q = this.quotaPerUsd;
    return {
      id: r.id, object: 'text_request', client_request_id: r.client_request_id,
      status: r.status, tier: r.tier, model: r.tier,
      prompt_tokens: r.prompt_tokens, completion_tokens: r.completion_tokens,
      charge_quota: r.charge_quota, charge_usd: r.charge_quota !== null ? r.charge_quota / q : null,
      gift_quota: r.gift_quota, wallet_quota: r.wallet_quota,
      error: r.error_code ? { code: r.error_code, message: r.error_message } : null,
      created_at: r.created_at, completed_at: r.completed_at,
    };
  }

  adminView(r: TextRequestRow): Record<string, unknown> {
    return {
      ...this.view(r), account_id: r.account_id, upstream_model: r.upstream_model,
      request: JSON.parse(r.request_json), ledger: this.store.textLedgerFor(r.id),
    };
  }

  listForAccount(accountId: string, limit = 50): Record<string, unknown>[] {
    return this.store.listTextRequests(accountId, limit).map((r) => this.view(r));
  }
}
