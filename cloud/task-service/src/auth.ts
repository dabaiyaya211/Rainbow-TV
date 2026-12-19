// Customer login for the Rainbow API.
//
// The customer's account and password live in New API (we do not copy them).
// POST /api/session checks them against New API's own login endpoint and, if
// they are right, gives the client a Rainbow session token. The client keeps
// only that token: no supplier key, no New API admin token, no shared key.
// We store only the token's SHA-256, so a copy of our database cannot be used
// to log in.
import { createHash, randomBytes } from 'node:crypto';
import type { Store } from './db.ts';
import { HttpError } from './assets.ts';

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export interface Session { token: string; account_id: string; expires_at: number }

export class Sessions {
  private readonly store: Store;
  private readonly ttlMs: number;
  /** New API base URL for password checks; undefined when the wallet is local (tests). */
  private readonly newApiUrl: string | undefined;

  constructor(store: Store, ttlMs: number, newApiUrl: string | undefined) {
    this.store = store;
    this.ttlMs = ttlMs;
    this.newApiUrl = newApiUrl?.replace(/\/+$/, '');
  }

  issue(accountId: string, source: string): Session {
    const token = `rtv_${randomBytes(32).toString('base64url')}`;
    const now = Date.now();
    const expires_at = now + this.ttlMs;
    this.store.insertSession({ token_sha256: sha256(token), account_id: accountId, source, created_at: now, expires_at });
    return { token, account_id: accountId, expires_at };
  }

  accountFor(token: string): string | undefined {
    if (!token.startsWith('rtv_')) return undefined;
    return this.store.sessionAccount(sha256(token), Date.now());
  }

  revoke(token: string): void { this.store.revokeSession(sha256(token)); }

  /** Check username + password with New API and open a session for that New API user id. */
  async login(body: unknown): Promise<Session> {
    if (!this.newApiUrl) throw new HttpError(501, 'login_unavailable', 'password login needs the New API wallet (RTV_WALLET=newapi)');
    const b = (body ?? {}) as Record<string, unknown>;
    if (typeof b.username !== 'string' || !b.username || typeof b.password !== 'string' || !b.password) {
      throw new HttpError(400, 'invalid_request', 'username and password are required');
    }
    let res: Response;
    try {
      res = await fetch(`${this.newApiUrl}/api/user/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: b.username, password: b.password }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new HttpError(503, 'login_unavailable', 'account service unavailable, try again later');
    }
    let out: { success?: boolean; data?: { user?: { id?: number; status?: number } } } = {};
    try { out = await res.json() as typeof out; } catch { /* not JSON */ }
    if (res.status >= 500) throw new HttpError(503, 'login_unavailable', 'account service unavailable, try again later');
    const id = out.data?.user?.id;
    if (!res.ok || !out.success) throw new HttpError(401, 'invalid_credentials', 'wrong username or password, or the account is disabled');
    // New API answers success without a user when it wants a second step (2FA / passkey). Not supported in phase 0.
    if (typeof id !== 'number' || id <= 0) throw new HttpError(403, 'login_verification_required', 'this account needs a second login step, which the client does not support yet');
    return this.issue(String(id), 'password');
  }
}
