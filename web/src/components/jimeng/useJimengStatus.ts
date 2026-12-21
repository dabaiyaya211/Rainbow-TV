// M10 (RAI-30): the Jimeng (即梦) connection state, read from the local server. Rainbow-only file.
// The server asks the official `dreamina` tool; this hook only shows what it says. No account data is kept here.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { JimengLoginProgress, JimengStatus } from '@shared/jimeng';
import { apiFetch } from '@/api/transport';

export interface JimengView extends JimengStatus {
  login: JimengLoginProgress;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function call(path: string, method: 'GET' | 'POST'): Promise<Partial<JimengView> & { login?: JimengLoginProgress }> {
  const response = await apiFetch(path, method === 'POST' ? { method, body: '{}', headers: JSON_HEADERS } : { method });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/**
 * `watch` makes the hook re-check while a sign-in is waiting (every 2 s) so the page flips to
 * "已登录" by itself once the browser step is done.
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

  // A status answer replaces everything (a missing `credits` means "not readable now"); a login-only answer
  // just updates the sign-in progress.
  const apply = useCallback((next: Partial<JimengView>) => {
    if (!alive.current) return;
    setFailed(false);
    setView((prev) => {
      if (next.state) return { ...next, login: next.login ?? prev?.login ?? { phase: 'idle' } } as JimengView;
      return prev ? { ...prev, login: next.login ?? prev.login } : prev;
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

  const waiting = view?.login.phase === 'waiting';
  useEffect(() => {
    if (!enabled || !waiting) return undefined;
    const timer = window.setInterval(() => { void refresh(); }, 2000);
    return () => window.clearInterval(timer);
  }, [enabled, waiting, refresh]);

  const act = useCallback(async (path: string) => {
    setBusy(true);
    try {
      apply(await call(path, 'POST'));
      if (path !== '/jimeng/logout') await refresh();
    } catch {
      if (alive.current) setFailed(true);
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [apply, refresh]);

  return {
    view,
    failed,
    busy,
    refresh,
    login: () => act('/jimeng/login'),
    cancelLogin: () => act('/jimeng/login/cancel'),
    logout: () => act('/jimeng/logout'),
  };
}
