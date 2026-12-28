// Customer wallet = where the spendable balance lives.
//
//  - Sub2ApiWallet: the balance of a sub2api user (sub2api keeps it in USD with
//    8 decimals; our ledger keeps integer "quota", 1 USD = quota_per_usd). We only
//    move money with sub2api's admin endpoint POST /api/v1/admin/users/{id}/balance
//    (operation add / subtract): one atomic SQL update on sub2api's side that
//    refuses to go below zero and writes its own balance-history record. Every call
//    carries an Idempotency-Key, so repeating a call whose answer was lost cannot
//    move the money twice.
//  - LocalWallet: a table in our own SQLite file, used by automated tests.
//
// Every wallet call returns one of three outcomes. "unknown" means the request
// may or may not have been applied (e.g. timeout); callers must NOT retry it
// automatically — that is how money gets moved twice.
import { randomUUID } from 'node:crypto';
import type { Store } from './db.ts';

export type WalletOutcome =
  | { kind: 'applied' }
  | { kind: 'insufficient'; balance: number }
  | { kind: 'failed'; reason: string }   // definitely not applied; safe to retry later
  | { kind: 'unknown'; reason: string }; // may have been applied; needs a human

export interface Wallet {
  readonly kind: string;
  balance(accountId: string): Promise<number>;
  /** Move `amount` out of the spendable balance (fails with "insufficient" if not enough). `note` is only for the wallet's own history. */
  debit(accountId: string, amount: number, note?: string): Promise<WalletOutcome>;
  /** Give `amount` back to the spendable balance. */
  credit(accountId: string, amount: number, note?: string): Promise<WalletOutcome>;
}

export class LocalWallet implements Wallet {
  readonly kind = 'local';
  private readonly store: Store;
  constructor(store: Store) { this.store = store; }

  setBalance(accountId: string, quota: number): void {
    this.store.db.prepare(`INSERT INTO local_wallets (account_id, balance_quota) VALUES (?, ?)
      ON CONFLICT(account_id) DO UPDATE SET balance_quota = excluded.balance_quota`).run(accountId, quota);
  }
  async balance(accountId: string): Promise<number> {
    const row = this.store.db.prepare('SELECT balance_quota FROM local_wallets WHERE account_id = ?').get(accountId) as { balance_quota: number } | undefined;
    return row?.balance_quota ?? 0;
  }
  async debit(accountId: string, amount: number): Promise<WalletOutcome> {
    const r = this.store.db.prepare('UPDATE local_wallets SET balance_quota = balance_quota - ? WHERE account_id = ? AND balance_quota >= ?')
      .run(amount, accountId, amount);
    if (Number(r.changes) === 1) return { kind: 'applied' };
    return { kind: 'insufficient', balance: await this.balance(accountId) };
  }
  async credit(accountId: string, amount: number): Promise<WalletOutcome> {
    const r = this.store.db.prepare('UPDATE local_wallets SET balance_quota = balance_quota + ? WHERE account_id = ?').run(amount, accountId);
    return Number(r.changes) === 1 ? { kind: 'applied' } : { kind: 'failed', reason: 'no such wallet' };
  }
}

/** Classify a fetch() failure: was the request possibly delivered? */
export function networkErrorMayHaveBeenDelivered(err: unknown): boolean {
  const e = err as { name?: string; cause?: { code?: string } };
  const code = e?.cause?.code;
  // Connection was never established => request never reached the server.
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'UND_ERR_CONNECT_TIMEOUT') return false;
  return true; // timeouts, resets, socket closed mid-flight: unknown
}

export class Sub2ApiWallet implements Wallet {
  readonly kind = 'sub2api';
  private readonly base: string;
  private readonly adminKey: string;
  private readonly quotaPerUsd: number;
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;
  constructor(url: string, adminKey: string, quotaPerUsd: number, opts: { timeoutMs?: number; retryDelayMs?: number } = {}) {
    // sub2api stores 8 decimals of a dollar; a quota step must be a whole number of those, or amounts would be rounded.
    if (!Number.isInteger(quotaPerUsd) || quotaPerUsd <= 0 || 100_000_000 % quotaPerUsd !== 0) {
      throw new Error(`quota_per_usd (${quotaPerUsd}) must divide 100000000 so that every quota amount is exact in sub2api`);
    }
    this.base = url.replace(/\/+$/, '');
    this.adminKey = adminKey;
    this.quotaPerUsd = quotaPerUsd;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.retryDelayMs = opts.retryDelayMs ?? 1_000;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { 'x-api-key': this.adminKey, 'content-type': 'application/json', ...extra };
  }

  private static userPath(accountId: string): string {
    if (!/^\d{1,18}$/.test(accountId) || Number(accountId) <= 0) throw new Error('sub2api account ids are positive integers');
    return `/api/v1/admin/users/${accountId}`;
  }

  async balance(accountId: string): Promise<number> {
    const res = await fetch(this.base + Sub2ApiWallet.userPath(accountId), { headers: this.headers(), signal: AbortSignal.timeout(this.timeoutMs) });
    let body: { code?: number; message?: string; data?: { balance?: number } } = {};
    try { body = await res.json() as typeof body; } catch { /* non-JSON */ }
    if (!res.ok || body.code !== 0 || typeof body.data?.balance !== 'number') {
      throw new Error(`sub2api balance lookup failed: HTTP ${res.status} ${body.message ?? ''}`.trim());
    }
    return Math.round(body.data.balance * this.quotaPerUsd);
  }

  /** One attempt. `applied` also covers an idempotent replay of an earlier success. */
  private async attempt(accountId: string, operation: 'add' | 'subtract', amount: number, key: string, note: string): Promise<WalletOutcome | { kind: 'network'; reason: string; maybeDelivered: boolean }> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${Sub2ApiWallet.userPath(accountId)}/balance`, {
        method: 'POST', headers: this.headers({ 'idempotency-key': key }), signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({ balance: Number((amount / this.quotaPerUsd).toFixed(8)), operation, notes: note }),
      });
    } catch (err) {
      return { kind: 'network', reason: `network: ${(err as Error).name}`, maybeDelivered: networkErrorMayHaveBeenDelivered(err) };
    }
    let body: { code?: number | string; message?: string } = {};
    try { body = await res.json() as typeof body; } catch { /* non-JSON */ }
    if (res.ok && body.code === 0) return { kind: 'applied' };
    // 409 = a call with the same key is still running or just failed: not known to be applied.
    if (res.status >= 500 || res.status === 409) return { kind: 'unknown', reason: `HTTP ${res.status}` };
    return { kind: 'failed', reason: `HTTP ${res.status} ${body.message ?? ''}`.trim() };
  }

  private async adjust(accountId: string, operation: 'add' | 'subtract', amount: number, note: string): Promise<WalletOutcome> {
    if (amount <= 0) return { kind: 'applied' };
    const key = randomUUID();
    let out = await this.attempt(accountId, operation, amount, key, note);
    if (out.kind === 'network' && out.maybeDelivered) {
      // The answer was lost. Ask again with the SAME key: if the first call was applied, sub2api
      // replays its success; if it was not, this call applies it once. Never a double move.
      if (this.retryDelayMs > 0) await new Promise((r) => setTimeout(r, this.retryDelayMs));
      out = await this.attempt(accountId, operation, amount, key, note);
    }
    if (out.kind === 'network') return out.maybeDelivered ? { kind: 'unknown', reason: out.reason } : { kind: 'failed', reason: out.reason };
    return out;
  }

  async debit(accountId: string, amount: number, note = 'rainbow-tv debit'): Promise<WalletOutcome> {
    let balance: number;
    try { balance = await this.balance(accountId); } catch (err) { return { kind: 'failed', reason: (err as Error).message }; }
    if (balance < amount) return { kind: 'insufficient', balance };
    const out = await this.adjust(accountId, 'subtract', amount, note);
    // sub2api refuses a subtract that would go below zero (a concurrent spend got there first),
    // but answers HTTP 500 "internal error" for it. Read the balance again to tell the two apart.
    if (out.kind === 'unknown' && /^HTTP 500\b/.test(out.reason)) {
      try {
        const now = await this.balance(accountId);
        if (now < amount) return { kind: 'insufficient', balance: now };
      } catch { /* keep "unknown" */ }
    }
    return out;
  }

  async credit(accountId: string, amount: number, note = 'rainbow-tv credit'): Promise<WalletOutcome> {
    return this.adjust(accountId, 'add', amount, note);
  }
}
