import { Hono } from 'hono';
import { z } from 'zod';
import { DEFAULT_MIN_CUSTOM_USD } from '../shared/prism-pricing.ts';
import { getRechargeCredentials, resolveAmrProfile, fetchOpenDesignJson } from './providers/opendesign.ts';
import { readRechargeWallet } from './recharge-wallet.ts';

const selection = z.object({
  workspaceId: z.string().min(1),
  amountUsd: z.number().int().min(DEFAULT_MIN_CUSTOM_USD).max(Math.floor(Number.MAX_SAFE_INTEGER / 100)),
}).strict();

type AccountReader = () => Promise<{
  signedIn: boolean;
  accountScope?: string;
  workspaceId?: string;
  workspaceConfirmationRequired?: boolean;
}>;

// The browser confirms the amount and creates the order. This route can only open the wallet.
export function rechargeRoutes(account: AccountReader, credentials = getRechargeCredentials) {
  const routes = new Hono();
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  routes.onError((error, c) => {
    const status = 'status' in error ? error.status : 502;
    switch (status) {
      case 401: case 403: case 409: case 429: case 503: case 504:
        return c.json({ error: 'wallet_unavailable' }, status);
      default: return c.json({ error: 'wallet_unavailable' }, 502);
    }
  });

  async function resolve(scope: string) {
    const current = await account();
    if (!current.signedIn || !scope) throw Object.assign(new Error('Sign in required'), { status: 401 });
    if (current.workspaceConfirmationRequired || current.accountScope !== scope || !current.workspaceId) {
      throw Object.assign(new Error('Account changed'), { status: 409 });
    }
    const { apiUrl, token } = await credentials(scope);
    const wallet = await readRechargeWallet(apiUrl, token);
    if (wallet.workspaceId !== current.workspaceId) {
      throw Object.assign(new Error('Workspace changed'), { status: 409 });
    }
    await credentials(scope);
    return { wallet, apiUrl, token };
  }

  routes.get('/balance', async c => {
    const { wallet } = await resolve(c.req.header('X-OpenTV-Account-Scope') ?? '');
    return c.json(wallet);
  });

  routes.post('/recharge', async c => {
    let input: unknown;
    try {
      input = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_selection' }, 400);
    }
    const parsed = selection.safeParse(input);
    if (!parsed.success) return c.json({ error: 'invalid_selection' }, 400);
    const scope = c.req.header('X-OpenTV-Account-Scope') ?? '';
    const { wallet, apiUrl, token } = await resolve(scope);
    if (parsed.data.workspaceId !== wallet.workspaceId) return c.json({ error: 'workspace_changed' }, 409);
    if (!wallet.canRecharge) return c.json({ error: 'owner_required' }, 403);
    // Never forward an intent across AMR environments or to an untrusted origin.
    const activeProfile = resolveAmrProfile();
    if (apiUrl !== activeProfile.apiUrl) return c.json({ error: 'unknown_cloud_origin' }, 503);
    const query = new URLSearchParams({
      workspaceId: wallet.workspaceId, billing: 'recharge', rechargeAmount: String(parsed.data.amountUsd),
    });
    const response = await fetchOpenDesignJson(`${apiUrl}/api/v1/auth/intents`, token, {
      intent: { target: '/api-keys?' + query },
    });
    if (!response.ok) throw Object.assign(new Error('Intent unavailable'), { status: response.status });
    const intent = z.object({ intentId: z.string().trim().min(1) }).safeParse(response.data);
    if (!intent.success) return c.json({ error: 'invalid_intent' }, 502);
    await credentials(scope);
    return c.json({
      intentId: intent.data.intentId,
      ...(activeProfile.profileName !== 'prod' ? { loginBaseUrl: activeProfile.loginUrl } : {}),
    });
  });
  return routes;
}
