// Customer wallet = where the spendable balance lives.
//
//  - NewApiWallet: the balance ("quota") of a New API user. We only move money
//    with New API's admin endpoint POST /api/user/manage {action:"add_quota"},
//    which is an atomic add/subtract inside one DB transaction on New API's side.
//  - LocalWallet: a table in our own SQLite file, used by automated tests.
//
// Every wallet call returns one of three outcomes. "unknown" means the request
// may or may not have been applied (e.g. timeout); callers must NOT retry it
// automatically — that is how money gets moved twice.
import type { Store } from './db.ts';

export type WalletOutcome =
  | { kind: 'applied' }
  | { kind: 'insufficient'; balance: number }
  | { kind: 'failed'; reason: string }   // definitely not applied; safe to retry later
  | { kind: 'unknown'; reason: string }; // may have been applied; needs a human

export interface Wallet {
  readonly kind: string;
  balance(accountId: string): Promise<number>;
  /** Move `amount` out of the spendable balance (fails with "insufficient" if not enough). */
  debit(accountId: string, amount: number): Promise<WalletOutcome>;
  /** Give `amount` back to the spendable balance. */
  credit(accountId: string, amount: number): Promise<WalletOutcome>;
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

export class NewApiWallet implements Wallet {
  readonly kind = 'newapi';
  private readonly base: string;
  private readonly pat: string;
  private readonly timeoutMs: number;
  constructor(url: string, pat: string, timeoutMs = 15_000) {
    this.base = url.replace(/\/$/, '');
    this.pat = pat;
    this.timeoutMs = timeoutMs;
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.pat}`, 'content-type': 'application/json' };
  }

  async balance(accountId: string): Promise<number> {
    const res = await fetch(`${this.base}/api/user/${encodeURIComponent(accountId)}`, { headers: this.headers(), signal: AbortSignal.timeout(this.timeoutMs) });
    const body = await res.json() as { success?: boolean; message?: string; data?: { quota?: number } };
    if (!res.ok || !body.success || typeof body.data?.quota !== 'number') {
      throw new Error(`New API balance lookup failed: HTTP ${res.status} ${body.message ?? ''}`);
    }
    return body.data.quota;
  }

  private async adjust(accountId: string, mode: 'add' | 'subtract', amount: number): Promise<WalletOutcome> {
    if (amount <= 0) return { kind: 'applied' };
    let res: Response;
    try {
      res = await fetch(`${this.base}/api/user/manage`, {
        method: 'POST', headers: this.headers(), signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({ id: Number(accountId), action: 'add_quota', mode, value: amount }),
      });
    } catch (err) {
      const reason = `network: ${(err as Error).name}`;
      return networkErrorMayHaveBeenDelivered(err) ? { kind: 'unknown', reason } : { kind: 'failed', reason };
    }
    let body: { success?: boolean; message?: string } = {};
    try { body = await res.json() as typeof body; } catch { /* non-JSON */ }
    if (res.ok && body.success) return { kind: 'applied' };
    if (res.status >= 500) return { kind: 'unknown', reason: `HTTP ${res.status}` };
    return { kind: 'failed', reason: `HTTP ${res.status} ${body.message ?? ''}`.trim() };
  }

  async debit(accountId: string, amount: number): Promise<WalletOutcome> {
    // New API's subtract does not refuse to go negative, so check first. Two
    // concurrent holds for the same customer can both pass this check; the
    // overdraft is bounded by one task's hold and shows up in reconciliation.
    // A production version should serialize holds per account.
    let balance: number;
    try { balance = await this.balance(accountId); } catch (err) { return { kind: 'failed', reason: (err as Error).message }; }
    if (balance < amount) return { kind: 'insufficient', balance };
    return this.adjust(accountId, 'subtract', amount);
  }

  async credit(accountId: string, amount: number): Promise<WalletOutcome> {
    return this.adjust(accountId, 'add', amount);
  }
}
