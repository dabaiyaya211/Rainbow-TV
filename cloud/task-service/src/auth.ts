// Customer login for the Rainbow API.
//
// The customer's account and password live in sub2api (we do not copy them).
// POST /api/session checks them against sub2api's own login endpoint and, if
// they are right, gives the client a Rainbow session token. The client keeps
// only that token: no supplier key, no sub2api admin key, no shared key.
// sub2api signs customers in by e-mail address, so the Rainbow API login takes
// the same thing: an "email" field and a password.
// We store only the token's SHA-256, so a copy of our database cannot be used
// to log in.
import { createHash, randomBytes } from 'node:crypto';
import type { Store } from './db.ts';
import { HttpError } from './assets.ts';

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface Session { token: string; account_id: string; expires_at: number }

export class Sessions {
  private readonly store: Store;
  private readonly ttlMs: number;
  /** sub2api base URL for password checks; undefined when the wallet is local (tests). */
  private readonly sub2apiUrl: string | undefined;

  constructor(store: Store, ttlMs: number, sub2apiUrl: string | undefined) {
    this.store = store;
    this.ttlMs = ttlMs;
    this.sub2apiUrl = sub2apiUrl?.replace(/\/+$/, '');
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

  /**
   * Check e-mail + password with sub2api and open a session for that sub2api user id.
   * `clientIp` is passed on as X-Forwarded-For so sub2api's own per-address login limit
   * (20 a minute) counts each customer's address, not our server's.
   */
  async login(body: unknown, clientIp?: string): Promise<Session> {
    if (!this.sub2apiUrl) throw new HttpError(501, 'login_unavailable', 'password login needs the sub2api wallet (RTV_WALLET=sub2api)');
    const b = (body ?? {}) as Record<string, unknown>;
    const email = b.email;
    if (typeof email !== 'string' || !email || typeof b.password !== 'string' || !b.password) {
      throw new HttpError(400, 'invalid_request', 'email and password are required');
    }
    if (!EMAIL.test(email.trim())) throw new HttpError(400, 'invalid_request', 'sign in with the e-mail address of the account');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (clientIp) headers['x-forwarded-for'] = clientIp;
    let res: Response;
    try {
      res = await fetch(`${this.sub2apiUrl}/api/v1/auth/login`, {
        method: 'POST', headers,
        body: JSON.stringify({ email: email.trim(), password: b.password }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new HttpError(503, 'login_unavailable', 'account service unavailable, try again later');
    }
    let out: { code?: number; data?: { requires_2fa?: boolean; refresh_token?: string; user?: { id?: number; status?: string } } } = {};
    try { out = await res.json() as typeof out; } catch { /* not JSON */ }
    if (res.status === 429) throw new HttpError(429, 'too_many_attempts', 'too many sign-in attempts, wait a minute and try again');
    if (res.status >= 500) throw new HttpError(503, 'login_unavailable', 'account service unavailable, try again later');
    // Wrong password, unknown account, disabled account: sub2api answers 401 / 403. Same answer for all, on purpose.
    if (res.status === 401 || res.status === 403) throw new HttpError(401, 'invalid_credentials', 'wrong e-mail or password, or the account is disabled');
    if (!res.ok || out.code !== 0) throw new HttpError(503, 'login_unavailable', 'account service unavailable, try again later');
    // sub2api asks for a second step (authenticator code) instead of giving a user. Not supported in phase 0.
    if (out.data?.requires_2fa) throw new HttpError(403, 'login_verification_required', 'this account needs a second login step, which the client does not support yet');
    const id = out.data?.user?.id;
    if (typeof id !== 'number' || id <= 0) throw new HttpError(503, 'login_unavailable', 'account service unavailable, try again later');
    const accountId = String(id);
    const session = this.issue(accountId, 'password');
    // RAI-52: keep the sub2api refresh token so the text gateway can mint the
    // per-account `sk-` key lazily. The refresh token is a credential: it lives
    // only in this database, never in logs or client responses.
    const refreshToken = typeof out.data?.refresh_token === 'string' ? out.data.refresh_token : '';
    if (refreshToken) this.store.putTextAuth(accountId, refreshToken);
    return session;
  }
}
