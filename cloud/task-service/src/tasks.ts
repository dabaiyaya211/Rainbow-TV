// Generation task lifecycle + billing ledger.
//
//   hold (预扣)  ->  submit ONCE  ->  poll same upstream id  ->  download  ->  settle
//                                                                           |- capture actual seconds (扣费)
//                                                                           '- release the rest     (退回)
//   upstream failure      ->  per-supplier rule (pricing file): default release the whole hold (失败退回);
//                             follow_upstream charges what the supplier says it charged us
//   submit rejected / operator failure -> release the whole hold
//   any "we can't tell"   ->  stop and keep the hold for an operator (never resend / never double-refund)
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ASSET_ID_RE, type AssetService } from './assets.ts';
import type { Catalog, CatalogModel } from './catalog.ts';
import { type Config, failureRule } from './config.ts';
import type { LedgerRow, Store, TaskRow } from './db.ts';
import type { GenerationRequest, PollResult, SupplierAdapter } from './suppliers/types.ts';
import type { Wallet } from './wallet.ts';

export interface HttpResult { status: number; body: unknown }

const FINAL = new Set(['succeeded', 'failed']);
/** How often a client should ask about a running generation. */
export const CLIENT_POLL_MS = 5_000;
/** Simplified status for clients. */
const STAGE: Record<string, string> = {
  created: 'queued', submitting: 'queued', queued: 'queued', running: 'running',
  downloading: 'finishing', settling: 'finishing', succeeded: 'succeeded', failed: 'failed',
  submit_unknown: 'attention', needs_review: 'attention',
};
const STRING_LIST_FIELDS = ['reference_images', 'reference_videos', 'reference_audios'] as const;
const URL_FIELDS = ['input_reference', 'last_frame'] as const;

/** A reference input: one of the customer's uploaded assets, or a public HTTPS link. */
const isRef = (v: unknown): boolean => (typeof v === 'string' && ASSET_ID_RE.test(v)) || isHttpsUrl(v);

function isHttpsUrl(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch { return false; }
}

/** As sent by the client: duration / resolution / quality may be left out (catalog defaults apply). */
type ClientGen = Omit<GenerationRequest, 'model' | 'duration' | 'resolution'> & { duration?: number; resolution?: string };
interface ValidRequest { clientRequestId: string; model: string; gen: ClientGen }

export function validateCreate(body: unknown): ValidRequest | { error: string } {
  if (!body || typeof body !== 'object') return { error: 'JSON body required' };
  const b = body as Record<string, unknown>;
  const crid = b.client_request_id;
  if (typeof crid !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(crid)) {
    return { error: 'client_request_id is required (1-128 chars, letters/digits/._:-). Reuse the same value when retrying the same request.' };
  }
  if (typeof b.model !== 'string' || !b.model) return { error: 'model is required' };
  if (typeof b.prompt !== 'string' || !b.prompt.trim()) return { error: 'prompt is required' };
  if (b.duration !== undefined && (typeof b.duration !== 'number' || !Number.isFinite(b.duration) || b.duration <= 0)) return { error: 'duration must be a positive number of seconds (or left out for the model default)' };
  if (b.resolution !== undefined && (typeof b.resolution !== 'string' || !b.resolution)) return { error: 'resolution must be a string (or left out for the model default)' };
  if (b.quality !== undefined && (typeof b.quality !== 'string' || !b.quality)) return { error: 'quality must be a string (or left out for the model default)' };
  if (b.ratio !== undefined && typeof b.ratio !== 'string') return { error: 'ratio must be a string' };
  const gen: ClientGen = { prompt: b.prompt };
  if (b.duration !== undefined) gen.duration = b.duration as number;
  if (b.resolution !== undefined) gen.resolution = b.resolution as string;
  if (b.quality !== undefined) gen.quality = b.quality as string;
  if (b.ratio !== undefined) gen.ratio = b.ratio as string;
  for (const k of STRING_LIST_FIELDS) {
    const v = b[k];
    if (v === undefined) continue;
    // Only images can be uploaded in phase 0; videos/audios must already be public HTTPS links.
    const ok = k === 'reference_images' ? isRef : isHttpsUrl;
    if (!Array.isArray(v) || v.length > 9 || !v.every(ok)) return { error: k === 'reference_images' ? `${k} must be an array (max 9) of asset ids from POST /api/assets or public HTTPS URLs` : `${k} must be an array of public HTTPS URLs` };
    gen[k] = v as string[];
  }
  for (const k of URL_FIELDS) {
    const v = b[k];
    if (v === undefined) continue;
    if (!isRef(v)) return { error: `${k} must be an asset id from POST /api/assets or a public HTTPS URL` };
    gen[k] = v as string;
  }
  return { clientRequestId: crid, model: b.model, gen };
}

function requestHash(model: string, gen: object): string {
  const sorted = JSON.stringify(gen, Object.keys(gen).sort());
  return createHash('sha256').update(`${model}\n${sorted}`).digest('hex');
}

export class TaskService {
  private accountChains = new Map<string, Promise<unknown>>();
  /** One actor per task at a time (worker, operator action or the creating request). */
  private taskLocks = new Map<string, Promise<void>>();
  private ticking = false;
  private lastSweep = 0;

  readonly store: Store;
  readonly wallet: Wallet;
  readonly suppliers: Map<string, SupplierAdapter>;
  readonly catalog: Catalog;
  readonly cfg: Config;
  readonly assets: AssetService | undefined;

  constructor(store: Store, wallet: Wallet, suppliers: Map<string, SupplierAdapter>, catalog: Catalog, cfg: Config, assets?: AssetService) {
    this.assets = assets;
    this.store = store;
    this.wallet = wallet;
    this.suppliers = suppliers;
    this.catalog = catalog;
    this.cfg = cfg;
  }

  // ---------- helpers ----------
  private withAccountLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.accountChains.get(accountId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.accountChains.set(accountId, tail);
    void tail.then(() => { if (this.accountChains.get(accountId) === tail) this.accountChains.delete(accountId); });
    return next;
  }

  /**
   * Run fn while holding the task's lock. With skipIfBusy (the worker) a busy
   * task is simply skipped this tick; otherwise (operator actions) we wait.
   */
  private async lockTask<T>(id: string, fn: () => Promise<T>, skipIfBusy = false): Promise<T | undefined> {
    while (this.taskLocks.has(id)) {
      if (skipIfBusy) return undefined;
      await this.taskLocks.get(id);
    }
    let release!: () => void;
    this.taskLocks.set(id, new Promise<void>((r) => { release = r; }));
    try {
      return await fn();
    } finally {
      this.taskLocks.delete(id);
      release();
    }
  }

  private reload(id: string): TaskRow {
    const t = this.store.getTask(id);
    if (!t) throw new Error(`task ${id} vanished`);
    return t;
  }

  private adapterFor(task: TaskRow): SupplierAdapter {
    const a = this.suppliers.get(task.supplier);
    if (!a) throw new Error(`supplier ${task.supplier} not configured`);
    return a;
  }

  private pollInterval(hintMs: number | undefined): number {
    const want = hintMs ?? this.cfg.pollMinMs;
    return Math.min(this.cfg.pollMaxMs, Math.max(this.cfg.pollMinMs, want));
  }

  private backoff(task: TaskRow, errors: number, retryAfterMs?: number): number {
    const exp = Math.min(this.cfg.pollBackoffMaxMs, task.poll_interval_ms * 2 ** Math.min(errors - 1, 6));
    return Math.max(retryAfterMs ?? 0, exp, this.cfg.pollMinMs);
  }

  private needsReview(task: TaskRow, reason: string, extra: Partial<TaskRow> = {}): void {
    this.store.updateTask(task.id, { ...extra, status: 'needs_review', review_reason: reason, next_poll_at: null });
    this.store.event(task.id, 'needs_review', { reason });
  }

  // ---------- create ----------
  async create(accountId: string, body: unknown): Promise<HttpResult> {
    const v = validateCreate(body);
    if ('error' in v) return { status: 400, body: { error: { code: 'invalid_request', message: v.error } } };

    const replay = this.replayIfExists(accountId, v);
    if (replay) return replay;

    // Hidden, unknown, alias and unpriced models are all "not on sale": one fixed code,
    // so a client with a stale catalog knows to refresh it. Nothing is held or sent.
    const model = await this.catalog.resolve(v.model);
    if ('error' in model || !model.available) {
      return { status: 409, body: { error: { code: 'model_unavailable', message: `model "${v.model}" is not available; refresh the model list (GET /api/models)` } } };
    }
    const full: Omit<GenerationRequest, 'model'> = {
      ...v.gen,
      duration: v.gen.duration ?? model.defaults.seconds,
      resolution: v.gen.resolution ?? model.defaults.resolution ?? '',
      quality: v.gen.quality ?? model.defaults.quality,
    };
    if (!full.resolution) return { status: 400, body: { error: { code: 'invalid_parameters', message: `resolution is required for ${model.id}` } } };
    const bad = this.checkModelLimits(model, full);
    if (bad) return { status: 400, body: { error: { code: 'invalid_parameters', message: bad } } };

    // Uploaded assets -> signed links the supplier can fetch.
    const refs = this.resolveAssets(accountId, full);
    if ('error' in refs) return refs.error;

    // Test spend cap on our purchase cost: checked and the task row written with no await
    // in between, so two simultaneous requests cannot both slip under the cap.
    const estimateMicros = Math.round(model.costUsdMicrosPerSecond * full.duration);
    if (this.cfg.spendCapUsd !== undefined) {
      const committed = this.spendCommittedMicros();
      const capMicros = Math.round(this.cfg.spendCapUsd * 1e6);
      if (committed + estimateMicros > capMicros) {
        return { status: 503, body: { error: { code: 'spend_cap_reached', message: `test spend cap reached: committed $${(committed / 1e6).toFixed(4)} + this generation ~$${(estimateMicros / 1e6).toFixed(4)} > cap $${this.cfg.spendCapUsd}` } } };
      }
    }

    const gen: GenerationRequest = { model: model.model, ...refs.gen };
    const now = Date.now();
    const id = `gen_${randomUUID().replace(/-/g, '')}`;
    try {
      this.store.tx(() => {
        this.store.insertTask({
          id, account_id: accountId, client_request_id: v.clientRequestId, request_hash: requestHash(model.id, v.gen),
          supplier: model.supplier, model: model.id, request_json: JSON.stringify(gen), status: 'created',
          requested_seconds: full.duration, price_quota_per_second: model.priceQuotaPerSecond,
          cost_usd_micros_per_second: model.costUsdMicrosPerSecond, deadline_at: now + this.cfg.taskDeadlineMs,
          created_at: now, updated_at: now,
        });
        for (const r of refs.used) this.store.linkAsset(id, r.assetId, r.field);
      });
    } catch (err) {
      // Two identical requests raced past the replay check: the UNIQUE constraint picked one winner.
      if (String((err as Error).message).includes('UNIQUE')) {
        const again = this.replayIfExists(accountId, v);
        if (again) return again;
      }
      throw err;
    }
    this.store.event(id, 'created', { model: model.id, requested_seconds: full.duration, resolution: full.resolution, quality: full.quality, assets: refs.used.map((r) => `${r.field}:${r.assetId}`), estimated_cost_usd: estimateMicros / 1e6 });

    const holdAmount = Math.ceil(model.priceQuotaPerSecond * full.duration);
    const result = await this.lockTask(id, async (): Promise<HttpResult> => {
      const held = await this.withAccountLock(accountId, () => this.applyHold(id, holdAmount));
      if (held !== 'ok') return held;
      await this.submitOnce(id);
      return { status: 202, body: this.view(this.reload(id)) };
    });
    return result!;
  }

  private replayIfExists(accountId: string, v: ValidRequest): HttpResult | undefined {
    const existing = this.store.findByClientRequest(accountId, v.clientRequestId);
    if (!existing) return undefined;
    const sameModel = existing.model === v.model || existing.model.endsWith(`/${v.model}`);
    if (!sameModel || existing.request_hash !== requestHash(existing.model, v.gen)) {
      return { status: 409, body: { error: { code: 'idempotency_conflict', message: 'client_request_id was already used for a different request' }, generation: this.view(existing) } };
    }
    this.store.event(existing.id, 'idempotent_replay');
    return { status: 200, body: { ...this.view(existing), idempotent_replay: true } };
  }

  private checkModelLimits(m: CatalogModel, gen: Omit<GenerationRequest, 'model'>): string | null {
    if (m.allowedSeconds && !m.allowedSeconds.includes(gen.duration)) return `duration must be one of ${m.allowedSeconds.join(', ')}s for ${m.id}`;
    if (gen.quality !== undefined && !m.qualities.includes(gen.quality)) return `quality must be one of ${m.qualities.join(', ')} for ${m.id}`;
    if (gen.ratio !== undefined && m.ratios && !m.ratios.includes(gen.ratio)) return `ratio must be one of ${m.ratios.join(', ')} for ${m.id}`;
    for (const k of ['reference_images', 'input_reference', 'last_frame'] as const) {
      if (gen[k] !== undefined && !m.inputs.includes(k)) return `${m.id} does not accept ${k}`;
    }
    if (m.minSeconds !== undefined && gen.duration < m.minSeconds) return `duration must be >= ${m.minSeconds}s for ${m.id}`;
    if (m.maxSeconds !== undefined && gen.duration > m.maxSeconds) return `duration must be <= ${m.maxSeconds}s for ${m.id}`;
    if (m.resolutions && !m.resolutions.includes(gen.resolution)) return `resolution must be one of ${m.resolutions.join(', ')} for ${m.id}`;
    return null;
  }

  /** Replace asset ids by signed links; check the customer owns them and they still exist. */
  private resolveAssets(accountId: string, gen: Omit<GenerationRequest, 'model'>): { gen: Omit<GenerationRequest, 'model'>; used: { field: string; assetId: string }[] } | { error: HttpResult } {
    const used: { field: string; assetId: string }[] = [];
    const out: Omit<GenerationRequest, 'model'> = { ...gen };
    const swap = (field: string, v: string): string | HttpResult => {
      if (!ASSET_ID_RE.test(v)) return v;
      const a = this.assets?.usable(accountId, v);
      if (!a) return { status: 400, body: { error: { code: 'asset_unavailable', message: `asset ${v} does not exist, belongs to another account or was already deleted; upload it again` } } };
      if (!this.assets!.linksUsable) return { status: 503, body: { error: { code: 'asset_relay_unavailable', message: 'reference uploads are not available right now (no public link host configured); nothing was charged' } } };
      used.push({ field, assetId: a.id });
      return this.assets!.signedUrl(a).url;
    };
    if (gen.reference_images) {
      const list: string[] = [];
      for (const v of gen.reference_images) {
        const r = swap('reference_images', v);
        if (typeof r !== 'string') return { error: r };
        list.push(r);
      }
      out.reference_images = list;
    }
    for (const k of ['input_reference', 'last_frame'] as const) {
      if (gen[k] === undefined) continue;
      const r = swap(k, gen[k]!);
      if (typeof r !== 'string') return { error: r };
      out[k] = r;
    }
    return { gen: out, used };
  }

  /**
   * Purchase cost already committed (micro-USD): actual cost of settled tasks, and
   * for anything not settled yet the larger of the recorded and the estimated cost
   * (requested seconds x purchase price), so in-flight work counts against the cap.
   */
  spendCommittedMicros(): number {
    let sum = 0;
    for (const t of this.store.listTasks(1_000_000)) {
      if (FINAL.has(t.status) || t.status === 'settling') sum += t.cost_usd_micros;
      else sum += Math.max(t.cost_usd_micros, Math.round(t.cost_usd_micros_per_second * t.requested_seconds));
    }
    return sum;
  }

  spendSummary(): Record<string, unknown> {
    const tasks = this.store.listTasks(1_000_000);
    const settled = tasks.filter((t) => FINAL.has(t.status) || t.status === 'settling');
    const committed = this.spendCommittedMicros();
    return {
      cap_usd: this.cfg.spendCapUsd ?? null,
      committed_usd: committed / 1e6,
      settled_cost_usd: settled.reduce((s, t) => s + t.cost_usd_micros, 0) / 1e6,
      in_flight_estimate_usd: (committed - settled.reduce((s, t) => s + t.cost_usd_micros, 0)) / 1e6,
      remaining_usd: this.cfg.spendCapUsd === undefined ? null : Math.max(0, this.cfg.spendCapUsd - committed / 1e6),
      tasks: tasks.map((t) => ({ id: t.id, model: t.model, status: t.status, requested_seconds: t.requested_seconds, billed_seconds: t.billed_seconds, actual_seconds: t.actual_seconds, cost_usd: t.cost_usd_micros / 1e6, charged_quota: t.charged_quota, upstream_id: t.upstream_id })),
    };
  }

  private async applyHold(id: string, amount: number): Promise<'ok' | HttpResult> {
    const task = this.reload(id);
    const ledgerId = this.store.addLedger({ task_id: id, account_id: task.account_id, type: 'hold', amount_quota: amount, seconds: task.requested_seconds, cost_usd_micros: 0, wallet_status: 'pending', note: null });
    const out = await this.wallet.debit(task.account_id, amount, `rainbow task ${id} hold`);
    switch (out.kind) {
      case 'applied':
        this.store.tx(() => {
          this.store.setLedgerWallet(ledgerId, 'applied');
          this.store.updateTask(id, { hold_quota: amount, status: 'submitting', submit_started_at: Date.now() });
          this.store.event(id, 'hold_applied', { amount_quota: amount });
        });
        return 'ok';
      case 'insufficient':
        this.store.setLedgerWallet(ledgerId, 'failed', 'insufficient balance');
        this.store.updateTask(id, { status: 'failed', final_status: 'failed', error_code: 'insufficient_balance', error_message: `need ${amount}, have ${out.balance}`, completed_at: Date.now() });
        this.store.event(id, 'hold_rejected', { amount_quota: amount, balance: out.balance });
        return { status: 402, body: { error: { code: 'insufficient_balance', message: 'Not enough balance for this generation', required_quota: amount, balance_quota: out.balance }, generation: this.view(this.reload(id)) } };
      case 'failed':
        this.store.setLedgerWallet(ledgerId, 'failed', out.reason);
        this.store.updateTask(id, { status: 'failed', final_status: 'failed', error_code: 'wallet_unavailable', error_message: out.reason, completed_at: Date.now() });
        this.store.event(id, 'hold_failed', { reason: out.reason });
        return { status: 503, body: { error: { code: 'wallet_unavailable', message: 'Balance service unavailable, nothing was charged' }, generation: this.view(this.reload(id)) } };
      case 'unknown':
        this.store.setLedgerWallet(ledgerId, 'unknown', out.reason);
        this.needsReview(task, 'hold_outcome_unknown');
        return { status: 503, body: { error: { code: 'hold_outcome_unknown', message: 'Balance service did not confirm; an operator will check' }, generation: this.view(this.reload(id)) } };
    }
  }

  /** The one and only upstream POST for this task. Never called twice for the same task. */
  private async submitOnce(id: string): Promise<void> {
    const task = this.reload(id);
    if (task.status !== 'submitting' || task.upstream_id) throw new Error(`submitOnce on ${id} in state ${task.status}`);
    const adapter = this.adapterFor(task);
    const gen = JSON.parse(task.request_json) as GenerationRequest;
    this.store.event(id, 'submit_sent');
    let r: Awaited<ReturnType<SupplierAdapter['submit']>>;
    try {
      r = await adapter.submit(gen, { taskId: id });
    } catch (err) {
      r = { kind: 'unknown', reason: `adapter error: ${(err as Error).message}` };
    }
    if (r.kind === 'accepted') {
      const interval = this.pollInterval(r.pollAfterMs);
      this.store.updateTask(id, { upstream_id: r.upstreamId, status: 'queued', poll_interval_ms: interval, next_poll_at: Date.now() + interval });
      this.store.event(id, 'submit_accepted', { upstream_id: r.upstreamId, poll_interval_ms: interval });
    } else if (r.kind === 'rejected') {
      this.store.event(id, 'submit_rejected', { http_status: r.httpStatus, code: r.code, message: r.message });
      await this.finalize(id, 'failed', { chargeQuota: 0, costMicros: 0, billedSeconds: 0, errorCode: r.code, errorMessage: r.message });
    } else {
      this.store.updateTask(id, { status: 'submit_unknown', review_reason: `submit outcome unknown: ${r.reason}` });
      this.store.event(id, 'submit_unknown', { reason: r.reason, note: 'not resent automatically; hold kept until an operator attaches the upstream id or confirms nothing was created' });
    }
  }

  // ---------- settlement ----------
  private async finalize(id: string, final: 'succeeded' | 'failed', o: { chargeQuota: number; costMicros: number; billedSeconds: number; errorCode?: string; errorMessage?: string }): Promise<void> {
    const task = this.reload(id);
    const charge = Math.min(task.hold_quota, Math.max(0, o.chargeQuota));
    const release = task.hold_quota - charge;
    this.store.tx(() => {
      if (final === 'succeeded' || charge > 0 || o.costMicros > 0) {
        const note = final === 'succeeded' ? null : charge > 0 ? 'failed generation: supplier billed it, customer charged per failure rule' : 'failed generation: supplier billed us, customer refunded';
        this.store.addLedger({ task_id: id, account_id: task.account_id, type: 'capture', amount_quota: charge, seconds: o.billedSeconds, cost_usd_micros: o.costMicros, wallet_status: 'none', note });
      }
      if (release > 0) {
        this.store.addLedger({ task_id: id, account_id: task.account_id, type: 'release', amount_quota: release, seconds: null, cost_usd_micros: 0, wallet_status: 'pending', note: final === 'failed' ? (charge > 0 ? 'refund: generation failed (uncharged part)' : 'refund: generation failed') : 'unused part of hold' });
      }
      this.store.updateTask(id, {
        status: 'settling', final_status: final, charged_quota: charge, billed_seconds: o.billedSeconds, cost_usd_micros: o.costMicros,
        error_code: o.errorCode ?? null, error_message: o.errorMessage ?? null, next_poll_at: null,
      });
      this.store.event(id, 'settle_started', { final, charge_quota: charge, release_quota: release, cost_usd: o.costMicros / 1e6, billed_seconds: o.billedSeconds });
    });
    await this.applyPendingReleases(id);
  }

  private async applyPendingReleases(id: string): Promise<void> {
    const rows = this.store.ledgerForTask(id).filter((r) => r.type === 'release' && r.wallet_status === 'pending');
    for (const row of rows) {
      // Atomically claim the row so the same refund can never be sent twice,
      // even if two code paths (or two processes) look at it at once.
      if (!this.store.claimLedger(row.id, 'pending', 'in_flight')) continue;
      const out = await this.wallet.credit(row.account_id, row.amount_quota, `rainbow task ${id} refund`);
      if (out.kind === 'applied') {
        this.store.tx(() => {
          this.store.setLedgerWallet(row.id, 'applied');
          const t = this.reload(id);
          this.store.updateTask(id, { released_quota: t.released_quota + row.amount_quota });
          this.store.event(id, 'release_applied', { amount_quota: row.amount_quota });
        });
      } else if (out.kind === 'unknown') {
        this.store.setLedgerWallet(row.id, 'unknown', out.reason);
        this.needsReview(this.reload(id), 'refund_outcome_unknown');
        return;
      } else {
        // Definitely not applied: leave pending, worker retries on the next tick.
        this.store.setLedgerWallet(row.id, 'pending', out.kind === 'failed' ? out.reason : 'credit refused');
        this.store.event(id, 'release_retry_later', { reason: out.kind === 'failed' ? out.reason : out.kind });
        return;
      }
    }
    const t = this.reload(id);
    const outstanding = this.store.ledgerForTask(id).some((r) => r.type === 'release' && r.wallet_status !== 'applied');
    if (!outstanding && t.status === 'settling' && t.final_status) {
      this.store.updateTask(id, { status: t.final_status as TaskRow['status'], completed_at: Date.now() });
      this.store.event(id, t.final_status);
    }
  }

  /** Turn "the supplier billed us N seconds / $X" into a customer charge and our cost. */
  private failureCharge(task: TaskRow, seconds: number | undefined, usd: number | undefined): { chargeQuota: number; costMicros: number; billedSeconds: number } | undefined {
    let secs = seconds;
    if (secs === undefined && usd !== undefined) {
      if (usd <= 0) secs = 0;
      else if (task.cost_usd_micros_per_second > 0) secs = (usd * 1e6) / task.cost_usd_micros_per_second;
    }
    if (secs === undefined || !Number.isFinite(secs)) return undefined;
    secs = Math.max(0, secs);
    const billed = Math.min(secs, task.requested_seconds);
    return {
      chargeQuota: Math.ceil(task.price_quota_per_second * billed),
      costMicros: usd !== undefined ? Math.max(0, Math.round(usd * 1e6)) : Math.round(task.cost_usd_micros_per_second * secs),
      billedSeconds: billed,
    };
  }

  /**
   * Upstream said "failed". What the customer pays follows the supplier's
   * failure rule from the pricing file (read now, so edits apply immediately):
   *  - refund_all (default): customer gets everything back; if the supplier still
   *    billed us, that cost is recorded so reconciliation shows the loss.
   *  - follow_upstream: customer pays exactly what the supplier billed us
   *    (converted at this task's price); 0 -> full refund. If the supplier does not
   *    say, failure_charge_unreported picks full refund or operator review.
   */
  private async settleUpstreamFailure(task: TaskRow, r: Extract<PollResult, { kind: 'failed' }>): Promise<void> {
    const rule = failureRule(this.catalog.pricing(), task.supplier);
    const reported = this.failureCharge(task, r.chargedSeconds, r.chargedUsd);
    const fail = { errorCode: r.code, errorMessage: r.message };
    if (rule.failure_billing === 'follow_upstream') {
      if (reported) {
        this.store.event(task.id, 'failure_rule', { rule: 'follow_upstream', supplier_charged_seconds: reported.billedSeconds, charge_quota: reported.chargeQuota });
        await this.finalize(task.id, 'failed', { ...reported, ...fail });
        return;
      }
      if (rule.failure_charge_unreported === 'review') {
        this.store.event(task.id, 'failure_rule', { rule: 'follow_upstream', note: 'supplier did not report a charge; operator to decide' });
        this.needsReview(task, 'failure_charge_unreported', { error_code: r.code, error_message: r.message });
        return;
      }
    }
    this.store.event(task.id, 'failure_rule', { rule: rule.failure_billing, outcome: 'full refund', supplier_cost_usd: reported ? reported.costMicros / 1e6 : null });
    await this.finalize(task.id, 'failed', { chargeQuota: 0, costMicros: reported?.costMicros ?? 0, billedSeconds: 0, ...fail });
  }

  // ---------- worker ----------
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = Date.now();
      const due = this.store.tasksDueForPoll(now, 25);
      const downloads = this.store.tasksWithStatus(['downloading']).filter((t) => (t.next_poll_at ?? 0) <= now);
      const settling = this.store.tasksWithStatus(['settling']);
      await Promise.all([
        ...due.map((t) => this.guard(t.id, () => this.pollOne(t.id))),
        ...downloads.map((t) => this.guard(t.id, () => this.downloadOne(t.id))),
        ...settling.map((t) => this.guard(t.id, () => this.applyPendingReleases(t.id))),
      ]);
      if (now - this.lastSweep >= 1_000) {
        this.lastSweep = now;
        await this.sweep();
      }
    } finally {
      this.ticking = false;
    }
  }

  private async guard(id: string, fn: () => Promise<void>): Promise<void> {
    try {
      await this.lockTask(id, fn, true);
    } catch (err) {
      this.store.event(id, 'worker_error', { message: (err as Error).message });
    }
  }

  private async pollOne(id: string): Promise<void> {
    const task = this.reload(id);
    if (!task.upstream_id || (task.status !== 'queued' && task.status !== 'running')) return;
    if (Date.now() > task.deadline_at) {
      this.needsReview(task, 'deadline_exceeded');
      return;
    }
    const r = await this.adapterFor(task).poll(task.upstream_id);
    const pollCount = task.poll_count + 1;
    switch (r.kind) {
      case 'queued':
      case 'running':
        this.store.updateTask(id, { status: r.kind, upstream_status: r.upstreamStatus, poll_count: pollCount, consecutive_poll_errors: 0, next_poll_at: Date.now() + task.poll_interval_ms, ...(r.progress !== undefined ? { progress: r.progress } : {}) });
        if (task.upstream_status !== r.upstreamStatus) this.store.event(id, 'upstream_status', { status: r.upstreamStatus });
        return;
      case 'transient': {
        const errors = task.consecutive_poll_errors + 1;
        const delay = this.backoff(task, errors, r.retryAfterMs);
        this.store.updateTask(id, { poll_count: pollCount, consecutive_poll_errors: errors, next_poll_at: Date.now() + delay });
        this.store.event(id, 'poll_transient', { http_status: r.httpStatus, retry_after_ms: r.retryAfterMs, next_in_ms: delay, reason: r.reason });
        return;
      }
      case 'failed':
        this.store.updateTask(id, { upstream_status: r.upstreamStatus, poll_count: pollCount });
        this.store.event(id, 'upstream_failed', { code: r.code, message: r.message, charged_seconds: r.chargedSeconds ?? null, charged_usd: r.chargedUsd ?? null, upstream: r.raw ?? null });
        await this.settleUpstreamFailure(this.reload(id), r);
        return;
      case 'succeeded':
        this.store.updateTask(id, { status: 'downloading', upstream_status: r.upstreamStatus, poll_count: pollCount, actual_seconds: r.actualSeconds ?? null, progress: 100, next_poll_at: Date.now() });
        this.store.event(id, 'upstream_succeeded', { actual_seconds: r.actualSeconds ?? null, upstream: r.raw ?? null });
        await this.downloadOne(id);
        return;
    }
  }

  private async downloadOne(id: string): Promise<void> {
    const task = this.reload(id);
    if (task.status !== 'downloading' || !task.upstream_id) return;
    const attempts = task.download_attempts + 1;
    const dest = join(this.store.videoDir, `${id}.mp4`);
    const r = await this.adapterFor(task).download(task.upstream_id, dest);
    if (!r.ok) {
      this.store.event(id, 'download_failed', { attempt: attempts, http_status: r.httpStatus, reason: r.reason, transient: r.transient });
      if (r.transient && attempts < this.cfg.downloadMaxAttempts) {
        this.store.updateTask(id, { download_attempts: attempts, next_poll_at: Date.now() + this.backoff(task, attempts) });
      } else {
        // The supplier finished (and likely charged us) but we could not fetch the file. Keep the hold.
        this.needsReview(task, `download_failed: ${r.reason}`, { download_attempts: attempts });
      }
      return;
    }
    this.store.updateTask(id, { download_attempts: attempts, video_path: dest, video_sha256: r.sha256, video_bytes: r.bytes });
    this.store.event(id, 'downloaded', { bytes: r.bytes, sha256: r.sha256 });

    const actual = task.actual_seconds;
    if (actual === null) this.store.event(id, 'actual_duration_missing', { note: 'billed requested duration' });
    const generated = actual ?? task.requested_seconds;
    // Customer never pays for more than they asked for; our cost is what was really generated.
    const billed = Math.min(generated, task.requested_seconds);
    await this.finalize(id, 'succeeded', {
      chargeQuota: Math.ceil(task.price_quota_per_second * billed),
      costMicros: Math.round(task.cost_usd_micros_per_second * generated),
      billedSeconds: billed,
    });
  }

  /** Housekeeping: delete reference uploads nobody needs any more and videos past retention. */
  async sweep(): Promise<void> {
    if (this.assets) {
      const n = await this.assets.sweep();
      if (n) console.log(`[task-service] deleted ${n} relayed asset(s)`);
    }
    for (const t of this.store.videosToExpire(Date.now() - this.cfg.videoRetentionMs)) {
      await this.removeVideo(t, 'retention period over');
    }
  }

  private async removeVideo(t: TaskRow, reason: string): Promise<void> {
    if (t.video_path) await rm(t.video_path, { force: true });
    this.store.updateTask(t.id, { video_deleted_at: Date.now() });
    this.store.event(t.id, 'video_deleted', { reason });
  }

  /** The client saved the video locally: remove our copy (we do not keep customer videos). */
  async deleteContent(accountId: string, id: string): Promise<HttpResult> {
    const t = this.store.getTaskForAccount(accountId, id);
    if (!t) return { status: 404, body: { error: { code: 'not_found' } } };
    if (t.status !== 'succeeded') return { status: 409, body: { error: { code: 'not_ready', message: 'only a finished generation has a video' } } };
    if (!t.video_deleted_at) await this.removeVideo(t, 'client confirmed it saved the video');
    return { status: 200, body: this.view(this.reload(id)) };
  }

  /** After a restart nothing is re-sent: in-flight submissions become "unknown". */
  recoverOnStartup(): void {
    // A refund that was being sent when the process died: we cannot know if it landed.
    for (const row of this.store.allLedger().filter((r) => r.wallet_status === 'in_flight')) {
      this.store.setLedgerWallet(row.id, 'unknown', 'service restarted while the wallet call was in flight');
      const t = this.store.getTask(row.task_id);
      if (t) this.needsReview(t, 'refund_outcome_unknown');
    }
    for (const t of this.store.tasksWithStatus(['submitting'])) {
      this.store.updateTask(t.id, { status: 'submit_unknown', review_reason: 'service restarted while submitting' });
      this.store.event(t.id, 'submit_unknown', { reason: 'service restarted while submitting' });
    }
    for (const t of this.store.tasksWithStatus(['created'])) {
      const hold = this.store.ledgerForTask(t.id).find((r) => r.type === 'hold');
      if (hold && hold.wallet_status === 'pending') {
        this.store.setLedgerWallet(hold.id, 'unknown', 'service restarted during hold');
        this.needsReview(t, 'hold_outcome_unknown');
      } else {
        this.store.updateTask(t.id, { status: 'failed', final_status: 'failed', error_code: 'interrupted', completed_at: Date.now() });
        this.store.event(t.id, 'failed', { reason: 'service restarted before hold' });
      }
    }
  }

  // ---------- operator actions ----------
  async resolve(id: string, body: Record<string, unknown>): Promise<HttpResult> {
    if (!this.store.getTask(id)) return { status: 404, body: { error: { code: 'not_found' } } };
    return (await this.lockTask(id, () => this.resolveLocked(id, body)))!;
  }

  private async resolveLocked(id: string, body: Record<string, unknown>): Promise<HttpResult> {
    const task = this.store.getTask(id);
    if (!task) return { status: 404, body: { error: { code: 'not_found' } } };
    const action = String(body.action ?? '');
    const note = typeof body.note === 'string' ? body.note : null;
    this.store.event(id, 'operator_action', { action, note, upstream_id: body.upstream_id, ledger_id: body.ledger_id });
    const conflict = (msg: string): HttpResult => ({ status: 409, body: { error: { code: 'invalid_state', message: msg } } });

    switch (action) {
      case 'attach_upstream': {
        if (task.status !== 'submit_unknown') return conflict('only for submit_unknown tasks');
        const upstreamId = body.upstream_id;
        if (typeof upstreamId !== 'string' || !upstreamId) return { status: 400, body: { error: { code: 'invalid_request', message: 'upstream_id required' } } };
        const interval = this.pollInterval(undefined);
        this.store.updateTask(id, { upstream_id: upstreamId, status: 'queued', review_reason: null, poll_interval_ms: interval, next_poll_at: Date.now(), deadline_at: Date.now() + this.cfg.taskDeadlineMs });
        break;
      }
      case 'not_submitted':
        if (task.status !== 'submit_unknown') return conflict('only for submit_unknown tasks');
        await this.finalize(id, 'failed', { chargeQuota: 0, costMicros: 0, billedSeconds: 0, errorCode: 'submit_failed', errorMessage: 'operator confirmed the supplier has no task' });
        break;
      case 'resume': {
        if (task.status !== 'needs_review' || !task.upstream_id) return conflict('only for needs_review tasks with an upstream id');
        const toDownload = (task.review_reason ?? '').startsWith('download_failed');
        this.store.updateTask(id, { status: toDownload ? 'downloading' : 'queued', review_reason: null, consecutive_poll_errors: 0, download_attempts: 0, next_poll_at: Date.now(), deadline_at: Date.now() + this.cfg.taskDeadlineMs });
        break;
      }
      case 'fail_and_refund':
        if (task.status !== 'needs_review' && task.status !== 'submit_unknown') return conflict('only for needs_review / submit_unknown tasks');
        if (this.store.ledgerForTask(id).some((r) => r.wallet_status === 'unknown')) return conflict('resolve the unknown wallet operation first');
        await this.finalize(id, 'failed', { chargeQuota: 0, costMicros: 0, billedSeconds: 0, errorCode: 'operator_failed', errorMessage: note ?? 'failed by operator' });
        break;
      case 'fail_and_charge': {
        // For a failed task where the supplier billed us but did not say so in the API
        // (failure_charge_unreported=review): charge what the supplier's bill shows.
        if (task.status !== 'needs_review' && task.status !== 'submit_unknown') return conflict('only for needs_review / submit_unknown tasks');
        if (this.store.ledgerForTask(id).some((r) => r.wallet_status === 'unknown')) return conflict('resolve the unknown wallet operation first');
        const secs = body.supplier_charged_seconds === undefined ? undefined : Number(body.supplier_charged_seconds);
        const usd = body.supplier_charged_usd === undefined ? undefined : Number(body.supplier_charged_usd);
        if ((secs === undefined && usd === undefined) || (secs !== undefined && !(secs >= 0)) || (usd !== undefined && !(usd >= 0))) {
          return { status: 400, body: { error: { code: 'invalid_request', message: 'supplier_charged_seconds or supplier_charged_usd (>= 0) required' } } };
        }
        const c = this.failureCharge(task, secs, usd)!;
        await this.finalize(id, 'failed', { ...c, errorCode: task.error_code ?? 'operator_failed', errorMessage: note ?? task.error_message ?? 'failed by operator; charged per supplier bill' });
        break;
      }
      case 'wallet_applied':
      case 'wallet_not_applied': {
        const row = this.store.getLedger(Number(body.ledger_id));
        if (!row || row.task_id !== id || row.wallet_status !== 'unknown') return conflict('ledger_id must be an unknown wallet operation of this task');
        await this.resolveWalletRow(task, row, action === 'wallet_applied');
        break;
      }
      default:
        return { status: 400, body: { error: { code: 'invalid_request', message: 'action must be attach_upstream | not_submitted | resume | fail_and_refund | fail_and_charge | wallet_applied | wallet_not_applied' } } };
    }
    return { status: 200, body: this.adminView(this.reload(id)) };
  }

  private async resolveWalletRow(task: TaskRow, row: LedgerRow, applied: boolean): Promise<void> {
    if (row.type === 'hold') {
      if (applied) {
        // Money left the wallet but nothing was submitted: give it back.
        this.store.setLedgerWallet(row.id, 'applied');
        this.store.updateTask(task.id, { hold_quota: row.amount_quota });
        await this.finalize(task.id, 'failed', { chargeQuota: 0, costMicros: 0, billedSeconds: 0, errorCode: 'hold_unconfirmed', errorMessage: 'balance service did not confirm in time' });
      } else {
        this.store.setLedgerWallet(row.id, 'failed', 'operator: not applied');
        this.store.updateTask(task.id, { status: 'failed', final_status: 'failed', error_code: 'hold_unconfirmed', completed_at: Date.now(), review_reason: null });
      }
      return;
    }
    if (row.type === 'release') {
      if (applied) {
        this.store.setLedgerWallet(row.id, 'applied');
        this.store.updateTask(task.id, { released_quota: task.released_quota + row.amount_quota });
      } else {
        this.store.setLedgerWallet(row.id, 'pending', 'operator: not applied, retrying');
      }
      this.store.updateTask(task.id, { status: 'settling', review_reason: null });
      await this.applyPendingReleases(task.id);
    }
  }

  // ---------- reporting ----------
  reconcile(): unknown {
    const tasks = this.store.listTasks(100_000);
    const ledger = this.store.allLedger();
    const byTask = new Map<string, LedgerRow[]>();
    for (const r of ledger) (byTask.get(r.task_id) ?? byTask.set(r.task_id, []).get(r.task_id)!).push(r);
    const problems: unknown[] = [];
    const totals = { held_outstanding_quota: 0, captured_quota: 0, released_quota: 0, cost_usd: 0, tasks: tasks.length, by_status: {} as Record<string, number> };
    for (const t of tasks) {
      totals.by_status[t.status] = (totals.by_status[t.status] ?? 0) + 1;
      const rows = byTask.get(t.id) ?? [];
      const hold = rows.filter((r) => r.type === 'hold' && r.wallet_status === 'applied').reduce((s, r) => s + r.amount_quota, 0);
      const capture = rows.filter((r) => r.type === 'capture').reduce((s, r) => s + r.amount_quota, 0);
      const released = rows.filter((r) => r.type === 'release' && r.wallet_status === 'applied').reduce((s, r) => s + r.amount_quota, 0);
      const cost = rows.filter((r) => r.type === 'capture').reduce((s, r) => s + r.cost_usd_micros, 0);
      const outstanding = hold - capture - released;
      totals.captured_quota += capture;
      totals.released_quota += released;
      totals.cost_usd += cost / 1e6;
      if (FINAL.has(t.status)) {
        if (outstanding !== 0) problems.push({ task: t.id, problem: 'final task still holds money', outstanding });
      } else {
        totals.held_outstanding_quota += outstanding;
      }
      if (hold !== t.hold_quota || capture !== t.charged_quota || released !== t.released_quota) {
        problems.push({ task: t.id, problem: 'task totals differ from ledger', ledger: { hold, capture, released }, task_row: { hold: t.hold_quota, charged: t.charged_quota, released: t.released_quota } });
      }
      if (rows.some((r) => r.wallet_status === 'unknown')) problems.push({ task: t.id, problem: 'wallet operation with unknown outcome' });
      if (t.status === 'submit_unknown' || t.status === 'needs_review') problems.push({ task: t.id, problem: t.status, reason: t.review_reason });
    }
    totals.cost_usd = Math.round(totals.cost_usd * 1e6) / 1e6;
    return { ok: problems.length === 0, quota_per_usd: this.cfg.pricing.quota_per_usd, totals, problems };
  }

  view(t: TaskRow): Record<string, unknown> {
    const q = this.cfg.pricing.quota_per_usd;
    const hasVideo = t.status === 'succeeded' && !!t.video_path && !t.video_deleted_at;
    const req = JSON.parse(t.request_json) as GenerationRequest;
    return {
      id: t.id, object: 'generation', client_request_id: t.client_request_id, status: t.status, stage: STAGE[t.status] ?? t.status,
      progress: t.status === 'succeeded' ? 100 : t.progress,
      resolution: req.resolution, quality: req.quality ?? null,
      poll_after_ms: FINAL.has(t.status) ? null : CLIENT_POLL_MS,
      content: hasVideo ? {
        url: `/api/generations/${t.id}/content`, bytes: t.video_bytes, sha256: t.video_sha256, content_type: 'video/mp4',
        expires_at: (t.completed_at ?? t.updated_at) + this.cfg.videoRetentionMs,
      } : null,
      content_deleted_at: t.video_deleted_at,
      model: t.model, requested_seconds: t.requested_seconds, actual_seconds: t.actual_seconds, billed_seconds: t.billed_seconds,
      price_per_second: { quota: t.price_quota_per_second, usd: t.price_quota_per_second / q },
      hold_quota: t.hold_quota, charged_quota: t.charged_quota, released_quota: t.released_quota, charged_usd: t.charged_quota / q,
      error: t.error_code ? { code: t.error_code, message: t.error_message } : null,
      content_url: hasVideo ? `/api/generations/${t.id}/content` : null,
      video: t.video_sha256 ? { bytes: t.video_bytes, sha256: t.video_sha256 } : null,
      created_at: t.created_at, completed_at: t.completed_at,
    };
  }

  adminView(t: TaskRow): Record<string, unknown> {
    return {
      ...this.view(t), account_id: t.account_id, supplier: t.supplier, upstream_id: t.upstream_id, upstream_status: t.upstream_status,
      cost_usd: t.cost_usd_micros / 1e6, review_reason: t.review_reason, poll_count: t.poll_count, download_attempts: t.download_attempts,
      assets: this.store.assetsForTask(t.id).map((a) => ({ id: a.id, field: a.field, bytes: a.bytes, sha256: a.sha256, fetch_count: a.fetch_count, last_fetch_at: a.last_fetch_at, deleted_at: a.deleted_at, delete_reason: a.delete_reason })),
      ledger: this.store.ledgerForTask(t.id), events: this.store.eventsForTask(t.id),
    };
  }
}
