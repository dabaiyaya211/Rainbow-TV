// M10 (RAI-30, reworked in RAI-34): the Jimeng (即梦) connection state, read from the local server. Rainbow-only file.
// The server asks the official `dreamina-canvas` tool; this hook only shows what it says. No account data is kept here.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { JimengComponentProgress, JimengLoginProgress, JimengStatus } from '@shared/jimeng';
import { isAllowedJimengAuthUrl } from '@shared/jimeng';
import { apiFetch } from '@/api/transport';
import { external, getHost } from '../../host';
import { createAutoOpenGate } from './authAutoOpen';

export interface JimengView extends JimengStatus {
  login: JimengLoginProgress;
  component: JimengComponentProgress;
}

export type JimengComponentRoute = 'install' | 'update' | 'repair' | 'uninstall' | 'check-update';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
type Answer = Partial<JimengView>;

async function call(path: string, method: 'GET' | 'POST', body: object = {}): Promise<Answer> {
  const response = await apiFetch(path, method === 'POST' ? { method, body: JSON.stringify(body), headers: JSON_HEADERS } : { method });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/**
 * The hook re-checks every 2 s while a sign-in is waiting or a component action is running, so the card
 * flips to "已连接" / finishes by itself.
 */
export function useJimengStatus(options: { enabled?: boolean } = {}) {
  const enabled = options.enabled ?? true;
  const [view, setView] = useState<JimengView | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // A status answer replaces everything (a missing `credits` means "not readable now"); a partial answer
  // (login-only or component-only) just updates its own part.
  const apply = useCallback((next: Answer) => {
    if (!alive.current) return;
    setFailed(false);
    setView((prev) => {
      if (next.state) {
        return {
          ...next,
          login: next.login ?? prev?.login ?? { phase: 'idle' },
          component: next.component ?? prev?.component ?? { phase: 'idle' },
        } as JimengView;
      }
      return prev ? { ...prev, login: next.login ?? prev.login, component: next.component ?? prev.component } : prev;
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      apply(await call('/jimeng/status', 'GET'));
    } catch {
      if (alive.current) setFailed(true);
    }
  }, [apply]);

  useEffect(() => {
    if (enabled) void refresh();
  }, [enabled, refresh]);

  const active = view?.login.phase === 'waiting' || view?.component.phase === 'running';
  // Faster while the authorization link is still being fetched, so the window shows it right away.
  const everyMs = view?.login.phase === 'waiting' && !view.login.authUrl ? 600 : 2000;
  useEffect(() => {
    if (!enabled || !active) return undefined;
    const timer = window.setInterval(() => { void refresh(); }, everyMs);
    return () => window.clearInterval(timer);
  }, [enabled, active, everyMs, refresh]);

  const act = useCallback(async (path: string, after: 'refresh' | 'none' = 'refresh', body?: object): Promise<Answer | undefined> => {
    setBusy(true);
    try {
      const answer = await call(path, 'POST', body);
      apply(answer);
      if (after === 'refresh') await refresh();
      return answer;
    } catch {
      if (alive.current) setFailed(true);
      return undefined;
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [apply, refresh]);

  // RAI-49: in the desktop app the window opens the page through the app's own main process (Electron
  // `shell.openExternal`), which security software lets through; a background helper process may be blocked.
  // The result is reported to the server so the window can say honestly whether the browser opened.
  const native = getHost().available(external);
  const openNatively = useCallback(async (url: string | undefined) => {
    let opened = false;
    let reason: string | undefined;
    if (!isAllowedJimengAuthUrl(url)) reason = 'invalid_address';
    else {
      try {
        const result = await getHost().invoke<{ ok: boolean }>(external, 'openExternal', { url });
        opened = result.ok && result.data.ok;
        if (!opened) reason = 'blocked_or_failed';
      } catch {
        reason = 'host_unavailable';
      }
    }
    await act('/jimeng/login/open', 'none', { clientOpened: opened, reason });
  }, [act]);

  // Only the instance that started the sign-in (its `login()` armed the gate) opens the page, once. Other
  // instances (the points label on the canvas) and a remounted card never open it by themselves.
  const gate = useRef(createAutoOpenGate()).current;
  useEffect(() => {
    if (native) gate.offer(view?.login, (url) => { void openNatively(url); });
  }, [native, gate, view?.login, openNatively]);

  return {
    view,
    failed,
    busy,
    refresh,
    login: async () => {
      if (native) gate.arm();
      const answer = await act('/jimeng/login', 'refresh', native ? { clientOpens: true } : undefined);
      if (native && answer?.login?.phase !== 'waiting') gate.disarm();
    },
    openAuthPage: async () => {
      if (!native) { await act('/jimeng/login/open', 'none'); return; }
      await openNatively(view?.login.phase === 'waiting' ? view.login.authUrl : undefined);
    },
    cancelLogin: () => act('/jimeng/login/cancel'),
    dismissLogin: () => act('/jimeng/login/dismiss', 'none'),
    logout: () => act('/jimeng/logout', 'none'),
    component: (route: JimengComponentRoute) => act(`/jimeng/component/${route}`),
    dismissComponent: () => act('/jimeng/component/dismiss', 'none'),
  };
}
