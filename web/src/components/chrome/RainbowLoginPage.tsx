import { useState, type FormEvent } from 'react';
import { Button } from 'open-design-ui/button';
import { BRAND } from '@shared/brand';
import { ApiError } from '../../api/job-poll';
import { api } from '../../api/client';
import { rainbowLogin, rainbowLoginMessage } from '../../i18n/rainbow-login';
import { useAppStore } from '../../store/useAppStore';
import { OpenTvMark } from '../common/OpenTvMark';
import './rainbow-login.css';

function errorCodeOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const body = error.body as { error?: { code?: unknown } } | undefined;
  return typeof body?.error?.code === 'string' ? body.error.code : undefined;
}

/**
 * Full-screen sign-in shown whenever this build needs a Rainbow account and none is signed in.
 * Nothing else in the app is reachable until the customer signs in, so nothing can be submitted.
 */
export function RainbowLoginPage() {
  const locale = useAppStore(s => s.locale);
  const account = useAppStore(s => s.accountStatus);
  const refreshAccount = useAppStore(s => s.refreshAccount);
  const text = rainbowLogin[locale] ?? rainbowLogin['en-US'];
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.signInRainbow(username.trim(), password);
      setPassword('');
      await refreshAccount(true);
    } catch (e) {
      const code = errorCodeOf(e);
      // No code at all means the app's own service did not answer.
      setError(e instanceof ApiError ? rainbowLoginMessage(text, code) : text.backend_unreachable);
    } finally {
      setBusy(false);
    }
  };

  // The server could not check a saved login (backend down) – say so instead of looking like a bad password.
  const notice = error ?? (account?.error ? text.backend_unreachable : undefined);

  return (
    <main className="otv-rainbow-login" data-testid="rainbow-login">
      <form className="otv-rainbow-login-card" onSubmit={e => void submit(e)} noValidate>
        <OpenTvMark size={44} />
        <h1>{BRAND.displayName}</h1>
        <p className="otv-rainbow-login-sub">{text.subtitle}</p>
        <label>
          <span>{text.username}</span>
          <input
            className="otv-input" name="username" autoComplete="username" autoFocus
            data-testid="rainbow-login-username"
            value={username} onChange={e => setUsername(e.target.value)} disabled={busy}
          />
        </label>
        <label>
          <span>{text.password}</span>
          <span className="otv-rainbow-login-pw">
            <input
              className="otv-input" name="password" autoComplete="current-password"
              data-testid="rainbow-login-password"
              type={reveal ? 'text' : 'password'}
              value={password} onChange={e => setPassword(e.target.value)} disabled={busy}
            />
            <button type="button" className="otv-rainbow-login-toggle" onClick={() => setReveal(v => !v)}>
              {reveal ? text.hidePassword : text.showPassword}
            </button>
          </span>
        </label>
        {notice && <div role="alert" className="otv-rainbow-login-error" data-testid="rainbow-login-error">{notice}</div>}
        <Button type="submit" variant="primary" disabled={busy} data-testid="rainbow-login-submit">
          {busy ? text.submitting : text.submit}
        </Button>
        {!error && account?.error && (
          <Button type="button" variant="ghost" onClick={() => void refreshAccount(true)}>{text.recheck}</Button>
        )}
        <p className="otv-rainbow-login-help">{text.help}</p>
      </form>
    </main>
  );
}
