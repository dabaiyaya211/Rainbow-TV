// M10 (RAI-30, reworked in RAI-34): local API for the "即梦" settings card. Rainbow-only file; index.ts mounts it with one line.
//
// Every answer is a small status object. Raw output of the official tool is never returned or logged.
// The routes live under /api, so request-guard.ts still limits them to this computer.
import type { Hono } from 'hono';
import {
  cancelJimengLogin,
  configureJimengEnv,
  dismissJimengLogin,
  forgetJimengStatus,
  getJimengLoginProgress,
  getJimengStatus,
  logoutJimeng,
  reopenJimengAuthPage,
  startJimengLogin,
} from './providers/jimeng-cli.ts';
import { dismissJimengComponentProgress, getJimengComponentProgress, startJimengComponentAction } from './providers/jimeng-install.ts';
import type { JimengComponentAction } from '../shared/jimeng.ts';

const ACTIONS: Record<string, JimengComponentAction> = {
  install: 'install',
  update: 'update',
  repair: 'repair',
  uninstall: 'uninstall',
  'check-update': 'check_update',
};

export function registerJimengRoutes(api: Hono, env: NodeJS.ProcessEnv): void {
  configureJimengEnv(env);
  // Progress is read before the slower status check, so a "finished" answer never comes with an older status.
  const snapshot = async (signal?: AbortSignal) => {
    const component = getJimengComponentProgress();
    const login = getJimengLoginProgress();
    return { ...(await getJimengStatus(env, signal)), login, component };
  };

  api.get('/jimeng/status', async (c) => c.json(await snapshot(c.req.raw.signal)));

  // RAI-49: the desktop window opens the page itself (`clientOpens`) and reports the outcome to `/login/open`.
  api.post('/jimeng/login', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { clientOpens?: unknown } | null;
    forgetJimengStatus();
    return c.json({ login: await startJimengLogin(env, { clientOpens: body?.clientOpens === true }) });
  });
  api.post('/jimeng/login/open', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { clientOpened?: unknown; reason?: unknown } | null;
    const report = typeof body?.clientOpened === 'boolean'
      ? { opened: body.clientOpened, reason: typeof body.reason === 'string' ? body.reason.slice(0, 40) : undefined }
      : undefined;
    return c.json({ login: await reopenJimengAuthPage(report) });
  });
  api.post('/jimeng/login/cancel', async (c) => c.json({ login: await cancelJimengLogin() }));
  api.post('/jimeng/login/dismiss', (c) => c.json({ login: dismissJimengLogin() }));

  api.post('/jimeng/logout', async (c) => {
    const result = await logoutJimeng(env);
    return c.json({ ...result, ...(await snapshot(c.req.raw.signal)) });
  });

  // install / update / repair / uninstall / check-update: start and return; the card polls /jimeng/status.
  api.post('/jimeng/component/dismiss', (c) => c.json({ component: dismissJimengComponentProgress() }));
  api.post('/jimeng/component/:action', (c) => {
    const action = ACTIONS[c.req.param('action')];
    if (!action) return c.json({ error: 'unknown action' }, 404);
    return c.json({ component: startJimengComponentAction(action, env) });
  });
}
