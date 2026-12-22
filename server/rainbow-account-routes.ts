import type { Context, Hono } from 'hono';
import type { AgentRuntime } from './agents/runtime.ts';
import type { OpenTvTracker } from './tracking.ts';
import { isRainbowAccountEnabled, RainbowLoginError, RainbowRedeemError, REDEEM_MESSAGES, redeemRainbowCode, signInRainbowWithPassword } from './providers/rainbow-account.ts';
import LOGIN_MESSAGES from './rainbow-login.zh-CN.json' with { type: 'json' };

async function accountBody(context: Context) {
  try {
    return await context.req.json<{ username?: unknown; password?: unknown; code?: unknown }>();
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function registerRainbowAccount(api: Hono, agentRuntime: AgentRuntime, tracker: OpenTvTracker) {
  // Rainbow: sign in with an account name and password (docs/cloud/rainbow-api-v1.md §1).
  api.post('/account/rainbow/session', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!isRainbowAccountEnabled()) return c.json({ error: { code: 'rainbow_disabled', message: 'Rainbow account is not enabled.' } }, 404);
    const body = await accountBody(c);
    if (!body) return c.json({ error: { code: 'invalid_request', message: LOGIN_MESSAGES.invalid_request } }, 400);
    try {
      agentRuntime.invalidateAccountTurns();
      const account = await signInRainbowWithPassword(
        typeof body.username === 'string' ? body.username : '',
        typeof body.password === 'string' ? body.password : '',
      );
      await agentRuntime.refreshAgentAccount();
      tracker.rainbowReport?.('login_success');
      return c.json({ account });
    } catch (error) {
      if (error instanceof RainbowLoginError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.status as 400 | 401 | 403 | 500 | 503);
      }
      return c.json({ error: { code: 'login_unavailable', message: LOGIN_MESSAGES.login_unavailable } }, 503);
    }
  });

  // Rainbow: top up with a redeem code (docs/cloud/M4-A.md). The code goes to the Rainbow backend only.
  api.post('/account/rainbow/redeem', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!isRainbowAccountEnabled()) return c.json({ error: { code: 'rainbow_disabled', message: 'Rainbow account is not enabled.' } }, 404);
    const body = await accountBody(c);
    if (!body) return c.json({ error: { code: 'invalid_request', message: REDEEM_MESSAGES.invalid_request } }, 400);
    try {
      const result = await redeemRainbowCode(typeof body.code === 'string' ? body.code : '');
      return c.json(result);
    } catch (error) {
      if (error instanceof RainbowRedeemError) {
        return c.json({ error: { code: error.code, message: error.message, ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}) } }, error.status as 400 | 401 | 404 | 409 | 410 | 429 | 503);
      }
      return c.json({ error: { code: 'backend_unreachable', message: REDEEM_MESSAGES.backend_unreachable } }, 503);
    }
  });
}
