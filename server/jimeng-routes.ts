// M10 (RAI-30): local API for the "即梦账号" settings page. Rainbow-only file; index.ts mounts it with one line.
//
// Every answer is a small status object. Raw output of the official tool is never returned or logged.
// The routes live under /api, so request-guard.ts still limits them to this computer.
import type { Hono } from 'hono';
import {
  cancelJimengLogin,
  configureJimengEnv,
  forgetJimengStatus,
  getJimengLoginProgress,
  getJimengStatus,
  logoutJimeng,
  startJimengLogin,
} from './providers/jimeng-cli.ts';

export function registerJimengRoutes(api: Hono, env: NodeJS.ProcessEnv): void {
  configureJimengEnv(env);
  api.get('/jimeng/status', async (c) => {
    const status = await getJimengStatus(env, c.req.raw.signal);
    return c.json({ ...status, login: getJimengLoginProgress() });
  });

  api.post('/jimeng/login', async (c) => {
    forgetJimengStatus();
    return c.json({ login: await startJimengLogin(env) });
  });

  api.post('/jimeng/login/cancel', async (c) => c.json({ login: await cancelJimengLogin() }));

  api.post('/jimeng/logout', async (c) => {
    const result = await logoutJimeng(env);
    const status = await getJimengStatus(env, c.req.raw.signal);
    return c.json({ ...result, ...status, login: getJimengLoginProgress() });
  });
}
