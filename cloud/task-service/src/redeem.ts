// Redeem codes (M4-A): the beta-phase way to top up a customer balance without online payment.
//
// An administrator makes a batch of codes (face value in yuan, expiry, note). A customer types
// one in the client; if it is valid the balance rises at once and a top-up record is written.
//
// Rules that keep the money right:
//  - a code can be used once: the claim is a single "UPDATE ... WHERE status = 'unused'", so two
//    requests at the same time cannot both win (tested with parallel requests);
//  - only the SHA-256 of a code is stored, so a copy of the database holds no usable codes;
//  - the claim and its top-up record are written BEFORE the wallet is called, and the wallet is
//    never retried automatically when its answer is unknown (that is how money is paid twice);
//  - a wallet that definitely did nothing puts the code back to unused;
//  - wrong attempts are counted per account and per source address and blocked for a while.
import { createHash, randomBytes } from 'node:crypto';
import { HttpError } from './assets.ts';
import type { Config, RedeemLimits } from './config.ts';
import type { Store } from './db.ts';
import { cnyView, fenToQuota, fenToYuanString, rateMicros } from './money.ts';
import type { Wallet } from './wallet.ts';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // 32 symbols, no I L O U
const PREFIX = 'RB';
const BODY_LEN = 16; // 16 x 5 bits = 80 random bits
const CHECK_LEN = 2; // 10 bits: catches typing mistakes (not a security feature)

export const DEFAULT_LIMITS: RedeemLimits = { maxFailsPerAccount: 5, maxFailsPerSource: 20, windowMs: 10 * 60_000, trustProxy: false };

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

function checkChars(body: string): string {
  const h = createHash('sha256').update(`${PREFIX}:${body}`).digest();
  const n = (h[0] << 8) | h[1];
  return ALPHABET[(n >> 11) & 31] + ALPHABET[(n >> 6) & 31];
}

/** Make one new code: RB-XXXX-XXXX-XXXX-XXXX-XX (random body + two check characters). */
export function generateCode(): string {
  const bytes = randomBytes(10);
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let body = '';
  for (let i = BODY_LEN - 1; i >= 0; i--) body += ALPHABET[Number((bits >> BigInt(i * 5)) & 31n)];
  return formatCode(body + checkChars(body));
}

function formatCode(bodyAndCheck: string): string {
  const parts = bodyAndCheck.match(/.{1,4}/g)!;
  return `${PREFIX}-${parts.join('-')}`;
}

/**
 * Clean up what a person typed (case, spaces, dashes of any kind, O/0 and I/L/1 mix-ups) and
 * check the format and check characters. Returns the canonical 18 characters, or null.
 */
export function normalizeCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 100) return null;
  let s = input.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (!s.startsWith(PREFIX)) return null;
  s = s.slice(PREFIX.length);
  if (s.length !== BODY_LEN + CHECK_LEN) return null;
  for (const ch of s) if (!ALPHABET.includes(ch)) return null;
  const body = s.slice(0, BODY_LEN);
  return checkChars(body) === s.slice(BODY_LEN) ? s : null;
}

interface CodeRow {
  id: string; batch_id: string; code_sha256: string; code_hint: string; face_cny_fen: number; expires_at: number;
  status: 'unused' | 'redeemed' | 'void'; account_id: string | null; redeemed_at: number | null; topup_id: number | null;
  void_reason: string | null; created_at: number;
}
interface TopupRow {
  id: number; account_id: string; kind: string; code_id: string | null; face_cny_fen: number; amount_quota: number;
  quota_per_usd: number; cny_per_usd_micros: number; pricing_version: string; wallet_status: string; wallet_error: string | null;
  note: string | null; created_at: number; updated_at: number;
}
interface BatchRow { id: string; note: string | null; face_cny_fen: number; count: number; expires_at: number; created_at: number }

const ERRORS = {
  format: { status: 400, code: 'redeem_code_invalid_format', message: 'the code is not typed correctly (check the letters and digits)' },
  not_found: { status: 404, code: 'redeem_code_not_found', message: 'this code does not exist' },
  used: { status: 409, code: 'redeem_code_used', message: 'this code was already used' },
  expired: { status: 410, code: 'redeem_code_expired', message: 'this code has expired' },
  void: { status: 410, code: 'redeem_code_void', message: 'this code was cancelled' },
} as const;

export class RedeemService {
  private readonly store: Store;
  private readonly wallet: Wallet;
  private readonly cfg: Config;
  private readonly limits: RedeemLimits;

  constructor(store: Store, wallet: Wallet, cfg: Config) {
    this.store = store;
    this.wallet = wallet;
    this.cfg = cfg;
    this.limits = { ...DEFAULT_LIMITS, ...(cfg.redeem ?? {}) };
  }

  /**
   * Called once when the service starts. A top-up still "in_flight" belongs to a process that died
   * between claiming the code and hearing back from the wallet, so nobody knows whether the money
   * moved. Mark it "unknown" (never retried automatically) so reconcile reports it and an
   * administrator can settle it with POST /admin/topups/{id}/resolve.
   */
  recoverOnStartup(): number {
    const r = this.store.db.prepare(`UPDATE topups SET wallet_status = 'unknown', wallet_error = 'service restarted while the top-up was in flight', updated_at = ? WHERE wallet_status = 'in_flight'`).run(Date.now());
    return Number(r.changes);
  }

  get trustProxy(): boolean { return this.limits.trustProxy; }

  // ---------- administrator: make codes ----------
  createBatch(input: unknown): { batch: Record<string, unknown>; codes: string[] } {
    const b = (input ?? {}) as Record<string, unknown>;
    const yuan = Number(b.face_value_cny);
    const fen = Math.round(yuan * 100);
    if (!Number.isFinite(yuan) || fen < 1 || fen > 1_000_000 || Math.abs(yuan * 100 - fen) > 1e-6) {
      throw new HttpError(400, 'invalid_request', 'face_value_cny must be a yuan amount with at most 2 decimals, 0.01 to 10000');
    }
    const count = Number(b.count);
    if (!Number.isInteger(count) || count < 1 || count > 1000) throw new HttpError(400, 'invalid_request', 'count must be a whole number from 1 to 1000');
    const now = Date.now();
    let expiresAt: number;
    if (b.expires_at !== undefined) {
      expiresAt = Number(b.expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new HttpError(400, 'invalid_request', 'expires_at must be a future time (milliseconds since 1970)');
    } else {
      const days = b.valid_days === undefined ? 30 : Number(b.valid_days);
      if (!Number.isFinite(days) || days <= 0 || days > 730) throw new HttpError(400, 'invalid_request', 'valid_days must be between 1 and 730');
      expiresAt = now + Math.round(days * 24 * 3600_000);
    }
    const note = b.note === undefined ? null : String(b.note).slice(0, 200);
    const batchId = `rb_${randomBytes(6).toString('hex')}`;
    const codes: string[] = [];
    this.store.tx(() => {
      this.store.db.prepare('INSERT INTO redeem_batches (id, note, face_cny_fen, count, expires_at, created_at) VALUES (?,?,?,?,?,?)').run(batchId, note, fen, count, expiresAt, now);
      const ins = this.store.db.prepare(`INSERT INTO redeem_codes (id, batch_id, code_sha256, code_hint, face_cny_fen, expires_at, status, created_at) VALUES (?,?,?,?,?,?, 'unused', ?)`);
      while (codes.length < count) {
        const code = generateCode();
        const canon = normalizeCode(code)!;
        const r = this.store.db.prepare('SELECT 1 FROM redeem_codes WHERE code_sha256 = ?').get(sha256(canon));
        if (r) continue; // astronomically unlikely
        ins.run(`rc_${randomBytes(6).toString('hex')}`, batchId, sha256(canon), canon.slice(-4), fen, expiresAt, now);
        codes.push(code);
      }
    });
    return { batch: this.batchView(this.store.db.prepare('SELECT * FROM redeem_batches WHERE id = ?').get(batchId) as unknown as BatchRow), codes };
  }

  // ---------- customer: redeem ----------
  async redeem(account: string, source: string, body: unknown): Promise<Record<string, unknown>> {
    const now = Date.now();
    this.enforceLimit(account, source, now);
    const raw = (body ?? {}) as Record<string, unknown>;
    if (typeof raw.code !== 'string' || !raw.code.trim()) throw new HttpError(400, 'invalid_request', 'code is required');
    const canon = normalizeCode(raw.code);
    if (!canon) return this.fail(account, source, 'bad_format');
    const row = this.store.db.prepare('SELECT * FROM redeem_codes WHERE code_sha256 = ?').get(sha256(canon)) as unknown as CodeRow | undefined;
    if (!row) return this.fail(account, source, 'not_found');

    // Claim the code and write its top-up record in one transaction, before touching the wallet.
    const pricing = this.cfg.pricing;
    const micros = rateMicros(pricing.cny);
    const quota = fenToQuota(row.face_cny_fen, pricing.quota_per_usd, micros);
    let topupId = 0;
    const claim = this.store.tx((): 'ok' | 'used' | 'expired' | 'void' => {
      const r = this.store.db.prepare(`UPDATE redeem_codes SET status = 'redeemed', account_id = ?, redeemed_at = ? WHERE id = ? AND status = 'unused' AND expires_at > ?`)
        .run(account, now, row.id, now);
      if (Number(r.changes) !== 1) {
        const cur = this.store.db.prepare('SELECT status, expires_at FROM redeem_codes WHERE id = ?').get(row.id) as { status: string; expires_at: number };
        if (cur.status === 'redeemed') return 'used';
        if (cur.status === 'void') return 'void';
        return 'expired';
      }
      const t = this.store.db.prepare(`INSERT INTO topups (account_id, kind, code_id, face_cny_fen, amount_quota, quota_per_usd, cny_per_usd_micros, pricing_version, wallet_status, created_at, updated_at)
        VALUES (?, 'redeem', ?, ?, ?, ?, ?, ?, 'in_flight', ?, ?)`).run(account, row.id, row.face_cny_fen, quota, pricing.quota_per_usd, micros, pricing.cny.version, now, now);
      topupId = Number(t.lastInsertRowid);
      this.store.db.prepare('UPDATE redeem_codes SET topup_id = ? WHERE id = ?').run(topupId, row.id);
      return 'ok';
    });
    if (claim !== 'ok') return this.fail(account, source, claim);

    const outcome = await this.wallet.credit(account, quota, `rainbow redeem top-up ${topupId}`);
    if (outcome.kind === 'applied') {
      this.setTopupStatus(topupId, 'applied', null);
      let balance: unknown = null;
      try { balance = this.balanceView(await this.wallet.balance(account)); } catch { /* the credit is done; the client can ask for the balance again */ }
      return {
        object: 'redemption',
        redeemed: {
          topup_id: topupId, code_hint: row.code_hint,
          face_value: { cny_fen: row.face_cny_fen, cny: fenToYuanString(row.face_cny_fen), currency: 'CNY' },
          credited_quota: quota, credited_usd: quota / pricing.quota_per_usd,
          pricing_version: pricing.cny.version,
        },
        balance,
      };
    }
    if (outcome.kind === 'failed' || outcome.kind === 'insufficient') {
      // Definitely not applied: give the code back so the customer can try again.
      this.store.tx(() => {
        this.store.db.prepare(`UPDATE redeem_codes SET status = 'unused', account_id = NULL, redeemed_at = NULL, topup_id = NULL WHERE id = ? AND status = 'redeemed'`).run(row.id);
        this.setTopupStatus(topupId, 'failed', outcome.kind === 'failed' ? outcome.reason : 'insufficient');
      });
      throw new HttpError(503, 'wallet_unavailable', 'the balance service is unavailable; nothing was changed, the code is still valid, try again later');
    }
    // unknown: the wallet may or may not have added the money. Keep the code used and ask a person to check.
    this.setTopupStatus(topupId, 'unknown', outcome.reason);
    throw new HttpError(503, 'redeem_pending_review', 'the balance service did not confirm the top-up; do not try again, contact support (top-up #' + topupId + ')');
  }

  balanceView(quota: number): Record<string, unknown> {
    const p = this.cfg.pricing;
    const c = cnyView(quota, p.quota_per_usd, p.cny);
    return { quota, usd: quota / p.quota_per_usd, cny_fen: c.fen, cny: c.yuan, currency: 'CNY', pricing_version: p.cny.version };
  }

  topupsForAccount(account: string, limit = 50): Record<string, unknown>[] {
    const rows = this.store.db.prepare('SELECT * FROM topups WHERE account_id = ? ORDER BY id DESC LIMIT ?').all(account, limit) as unknown as TopupRow[];
    return rows.map((t) => this.topupView(t, false));
  }

  // ---------- wrong-attempt limiting ----------
  private enforceLimit(account: string, source: string, now: number): void {
    const since = now - this.limits.windowMs;
    const check = (col: 'account_id' | 'source', value: string, max: number): number => {
      const rows = this.store.db.prepare(`SELECT at FROM redeem_attempts WHERE ${col} = ? AND at > ? ORDER BY at DESC LIMIT ?`).all(value, since, max) as { at: number }[];
      // blocked while the max-th most recent failure is still inside the window
      return rows.length >= max ? rows[rows.length - 1].at + this.limits.windowMs - now : 0;
    };
    const wait = Math.max(check('account_id', account, this.limits.maxFailsPerAccount), check('source', source, this.limits.maxFailsPerSource));
    if (wait > 0) {
      throw new HttpError(429, 'redeem_rate_limited', `too many wrong codes; try again in ${Math.ceil(wait / 60_000)} minute(s)`)
        .withExtra({ retry_after_ms: wait });
    }
  }

  private fail(account: string, source: string, result: keyof typeof ERRORS | 'bad_format'): never {
    const key = result === 'bad_format' ? 'format' : result;
    this.store.db.prepare('INSERT INTO redeem_attempts (at, account_id, source, result) VALUES (?,?,?,?)').run(Date.now(), account, source, result);
    // keep the table small
    this.store.db.prepare('DELETE FROM redeem_attempts WHERE at < ?').run(Date.now() - 24 * 3600_000);
    const e = ERRORS[key];
    throw new HttpError(e.status, e.code, e.message);
  }

  // ---------- administrator: look up and manage ----------
  listBatches(): Record<string, unknown>[] {
    const rows = this.store.db.prepare('SELECT * FROM redeem_batches ORDER BY created_at DESC LIMIT 200').all() as unknown as BatchRow[];
    return rows.map((b) => this.batchView(b));
  }

  listCodes(q: { status?: string; batch_id?: string; account_id?: string; limit?: number }): Record<string, unknown>[] {
    const where: string[] = []; const args: (string | number)[] = [];
    if (q.status) { where.push('status = ?'); args.push(q.status); }
    if (q.batch_id) { where.push('batch_id = ?'); args.push(q.batch_id); }
    if (q.account_id) { where.push('account_id = ?'); args.push(q.account_id); }
    const rows = this.store.db.prepare(`SELECT * FROM redeem_codes ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id LIMIT ?`)
      .all(...args, Math.min(5000, q.limit ?? 500)) as unknown as CodeRow[];
    return rows.map((c) => this.codeView(c));
  }

  /** Find a code by what a person sends (full code), or by its id. */
  findCode(codeOrId: string): CodeRow | undefined {
    if (/^rc_[0-9a-f]{12}$/.test(codeOrId)) return this.store.db.prepare('SELECT * FROM redeem_codes WHERE id = ?').get(codeOrId) as unknown as CodeRow | undefined;
    const canon = normalizeCode(codeOrId);
    return canon ? this.store.db.prepare('SELECT * FROM redeem_codes WHERE code_sha256 = ?').get(sha256(canon)) as unknown as CodeRow | undefined : undefined;
  }

  codeDetail(row: CodeRow): Record<string, unknown> {
    const t = row.topup_id ? this.store.db.prepare('SELECT * FROM topups WHERE id = ?').get(row.topup_id) as unknown as TopupRow | undefined : undefined;
    return { ...this.codeView(row), topup: t ? this.topupView(t, true) : null };
  }

  voidCode(id: string, reason: unknown): Record<string, unknown> {
    const r = this.store.db.prepare(`UPDATE redeem_codes SET status = 'void', void_reason = ? WHERE id = ? AND status = 'unused'`).run(typeof reason === 'string' ? reason.slice(0, 200) : 'cancelled by administrator', id);
    const row = this.findCode(id);
    if (!row) throw new HttpError(404, 'not_found', 'no such code');
    if (Number(r.changes) !== 1) throw new HttpError(409, 'code_not_unused', `code is already ${row.status}; only unused codes can be cancelled`);
    return this.codeDetail(row);
  }

  listTopups(limit = 200): Record<string, unknown>[] {
    const rows = this.store.db.prepare('SELECT * FROM topups ORDER BY id DESC LIMIT ?').all(limit) as unknown as TopupRow[];
    return rows.map((t) => this.topupView(t, true));
  }

  /** A person checked the wallet after an "unknown" top-up and says whether the money arrived. */
  async resolveTopup(id: number, body: unknown): Promise<Record<string, unknown>> {
    const t = this.store.db.prepare('SELECT * FROM topups WHERE id = ?').get(id) as unknown as TopupRow | undefined;
    if (!t) throw new HttpError(404, 'not_found', 'no such top-up');
    if (t.wallet_status !== 'unknown') throw new HttpError(409, 'not_unknown', `top-up is ${t.wallet_status}; only unknown top-ups need a decision`);
    const outcome = (body as { outcome?: unknown } | undefined)?.outcome;
    if (outcome === 'applied') {
      this.setTopupStatus(id, 'applied', null, 'operator: confirmed the money arrived');
    } else if (outcome === 'not_applied') {
      this.store.tx(() => {
        this.setTopupStatus(id, 'failed', null, 'operator: confirmed the money did not arrive; code released');
        this.store.db.prepare(`UPDATE redeem_codes SET status = 'unused', account_id = NULL, redeemed_at = NULL, topup_id = NULL WHERE id = ? AND status = 'redeemed'`).run(t.code_id);
      });
    } else {
      throw new HttpError(400, 'invalid_request', 'outcome must be "applied" or "not_applied"');
    }
    return this.topupView(this.store.db.prepare('SELECT * FROM topups WHERE id = ?').get(id) as unknown as TopupRow, true);
  }

  reconcile(): { ok: boolean; totals: Record<string, unknown>; problems: unknown[] } {
    const problems: unknown[] = [];
    const topups = this.store.db.prepare('SELECT * FROM topups').all() as unknown as TopupRow[];
    let applied = 0; let appliedFen = 0;
    for (const t of topups) {
      if (t.wallet_status === 'applied') { applied += t.amount_quota; appliedFen += t.face_cny_fen; }
      if (t.wallet_status === 'unknown' || t.wallet_status === 'in_flight') problems.push({ topup: t.id, problem: `top-up ${t.wallet_status}`, account: t.account_id, amount_quota: t.amount_quota });
    }
    const orphans = this.store.db.prepare(`SELECT c.id FROM redeem_codes c LEFT JOIN topups t ON t.id = c.topup_id WHERE c.status = 'redeemed' AND (t.id IS NULL OR t.wallet_status = 'failed')`).all() as { id: string }[];
    for (const o of orphans) problems.push({ code: o.id, problem: 'code is used but has no successful top-up' });
    const dupes = this.store.db.prepare(`SELECT code_id, COUNT(*) AS n FROM topups WHERE wallet_status IN ('applied','unknown','in_flight') GROUP BY code_id HAVING n > 1`).all() as { code_id: string }[];
    for (const d of dupes) problems.push({ code: d.code_id, problem: 'code paid out more than once' });
    return { ok: problems.length === 0, totals: { topups: topups.length, applied_quota: applied, applied_face_cny_fen: appliedFen }, problems };
  }

  // ---------- internals ----------
  private setTopupStatus(id: number, status: string, error: string | null, note?: string): void {
    this.store.db.prepare('UPDATE topups SET wallet_status = ?, wallet_error = ?, note = COALESCE(?, note), updated_at = ? WHERE id = ?').run(status, error, note ?? null, Date.now(), id);
  }

  private batchView(b: BatchRow): Record<string, unknown> {
    const st = this.store.db.prepare(`SELECT status, COUNT(*) AS n FROM redeem_codes WHERE batch_id = ? GROUP BY status`).all(b.id) as { status: string; n: number }[];
    const by = Object.fromEntries(st.map((s) => [s.status, s.n]));
    return {
      id: b.id, note: b.note, face_value: { cny_fen: b.face_cny_fen, cny: fenToYuanString(b.face_cny_fen) }, count: b.count, expires_at: b.expires_at, created_at: b.created_at,
      unused: by.unused ?? 0, redeemed: by.redeemed ?? 0, void: by.void ?? 0,
    };
  }

  private codeView(c: CodeRow): Record<string, unknown> {
    const expired = c.status === 'unused' && c.expires_at <= Date.now();
    return {
      id: c.id, batch_id: c.batch_id, code_hint: `…${c.code_hint}`, face_value: { cny_fen: c.face_cny_fen, cny: fenToYuanString(c.face_cny_fen) },
      status: expired ? 'expired' : c.status, expires_at: c.expires_at, account_id: c.account_id, redeemed_at: c.redeemed_at, topup_id: c.topup_id, void_reason: c.void_reason, created_at: c.created_at,
    };
  }

  private topupView(t: TopupRow, admin: boolean): Record<string, unknown> {
    const code = t.code_id ? this.store.db.prepare('SELECT code_hint FROM redeem_codes WHERE id = ?').get(t.code_id) as { code_hint: string } | undefined : undefined;
    return {
      id: t.id, kind: t.kind, status: t.wallet_status,
      face_value: { cny_fen: t.face_cny_fen, cny: fenToYuanString(t.face_cny_fen), currency: 'CNY' },
      amount_quota: t.amount_quota, amount_usd: t.amount_quota / t.quota_per_usd,
      code_hint: code ? `…${code.code_hint}` : null, pricing_version: t.pricing_version, created_at: t.created_at,
      ...(admin ? { account_id: t.account_id, code_id: t.code_id, quota_per_usd: t.quota_per_usd, cny_per_usd: t.cny_per_usd_micros / 1e6, wallet_error: t.wallet_error, note: t.note } : {}),
    };
  }
}
