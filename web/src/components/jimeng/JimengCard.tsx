// M10 (RAI-30): "即梦账号" settings card. Rainbow-only file.
// The customer signs in to THEIR OWN Jimeng account on THIS computer, through the official `dreamina`
// tool. Rainbow never sees the account; Jimeng generation spends the customer's Jimeng points and
// does not touch Rainbow quota. All wording comes from shared/jimeng-copy.json.
import { useEffect, useRef } from 'react';
import RiCheckLine from 'open-design-ui/icons/check-line';
import RiExternalLinkLine from 'open-design-ui/icons/external-link-line';
import RiLoader4Line from 'open-design-ui/icons/loader-4-line';
import { Button, buttonClasses, buttonSizes } from 'open-design-ui/button';
import { useAppStore } from '@/store/useAppStore';
import { fillCopy, jimengCopy } from '../../i18n/jimeng';
import { useJimengStatus } from './useJimengStatus';

export function JimengCard() {
  const locale = useAppStore((s) => s.locale);
  const refreshModels = useAppStore((s) => s.refreshModels);
  const { view, failed, busy, refresh, login, cancelLogin, logout } = useJimengStatus();
  const c = jimengCopy(locale);

  // The canvas model list follows the sign-in state.
  const lastState = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!view) return;
    if (lastState.current !== undefined && lastState.current !== view.state) void refreshModels({ refresh: true });
    lastState.current = view.state;
  }, [view, refreshModels]);

  const state = view?.state;
  const waiting = view?.login.phase === 'waiting';
  const loginError = view?.login.phase === 'failed' ? view.login.error : undefined;
  const hint = failed ? c.card.readFailed
    : state === 'error' && view?.error ? c.errors[view.error]
    : loginError ? c.errors[loginError]
    : undefined;

  const statusText = !view ? c.card.checking
    : state === 'not_installed' ? c.card.statusNotInstalled
    : state === 'logged_in' ? c.card.statusLoggedIn
    : state === 'logged_out' ? c.card.statusLoggedOut
    : c.card.statusError;
  const tone = state === 'logged_in' ? 'success' : state === 'error' || state === 'not_installed' ? 'warning' : undefined;
  const loginDesc = waiting ? c.card.loginDescWaiting : c.card.loginDescIdle;

  return (
    <div className="otv-sc-card" data-testid="jimeng-card" data-jimeng-state={state ?? 'checking'}>
      <div className="otv-sc-row">
        <div className="otv-sc-row-info">
          <div className="otv-sc-row-label">
            {c.card.connection}{' '}
            <span className={`otv-sc-pill${tone ? ` otv-sc-pill--${tone}` : ''}`} data-testid="jimeng-status">{statusText}</span>
          </div>
          <div className="otv-sc-row-desc">{c.card.privacy}</div>
        </div>
        <div className="otv-sc-row-actions">
          <Button type="button" variant="secondary" size="sm" disabled={busy || waiting} onClick={() => void refresh()} data-testid="jimeng-recheck">
            {c.card.recheck}
          </Button>
        </div>
      </div>

      {hint && (
        <div role="alert" className="otv-go-notice otv-sc-provider-error" data-testid="jimeng-hint">{hint}</div>
      )}

      {state === 'not_installed' && (
        <div className="otv-sc-row" data-testid="jimeng-install-guide">
          <div className="otv-sc-row-info">
            <div className="otv-sc-row-label">{c.card.installTitle}</div>
            <div className="otv-sc-row-desc">
              <ol className="otv-jimeng-steps">
                <li>{c.card.installStep1}</li>
                <li>{c.card.installStep2}</li>
                <li>{c.card.installStep3}</li>
              </ol>
            </div>
          </div>
          <div className="otv-sc-row-actions">
            <a
              href={view?.installUrl}
              target="_blank"
              rel="noreferrer"
              data-odui-component="button"
              className={buttonClasses('primary', buttonSizes.sm)}
              data-testid="jimeng-install-link"
            >
              <RiExternalLinkLine size={13} aria-hidden="true" />
              <span>{c.card.installButton}</span>
            </a>
          </div>
        </div>
      )}

      {(state === 'logged_out' || (state === 'error' && view?.error === 'not_logged_in')) && (
        <div className="otv-sc-row" data-testid="jimeng-login-row">
          <div className="otv-sc-row-info">
            <div className="otv-sc-row-label">{c.card.loginTitle}</div>
            <div className="otv-sc-row-desc">
              {loginDesc}
              {waiting && view?.login.verificationUrl && (
                <>
                  {' '}
                  <a href={view.login.verificationUrl} target="_blank" rel="noreferrer" data-testid="jimeng-login-link">
                    {c.card.loginLinkFallback}
                  </a>
                </>
              )}
            </div>
          </div>
          <div className="otv-sc-row-actions">
            {waiting ? (
              <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void cancelLogin()} data-testid="jimeng-cancel-login">
                {c.card.cancelLogin}
              </Button>
            ) : (
              <Button type="button" variant="primary" size="sm" disabled={busy} onClick={() => void login()} data-testid="jimeng-login">
                {busy && <RiLoader4Line size={13} aria-hidden="true" />}
                <span>{c.card.loginButton}</span>
              </Button>
            )}
          </div>
        </div>
      )}

      {state === 'logged_in' && (
        <>
          <div className="otv-sc-row" data-testid="jimeng-signed-in">
            <div className="otv-sc-row-info">
              <div className="otv-sc-row-label">
                <RiCheckLine size={14} aria-hidden="true" />{' '}
                {c.sources.jimeng}
                {': '}
                <strong data-testid="jimeng-credits">{view?.credits ?? c.card.creditsUnavailable}</strong>
              </div>
              <div className="otv-sc-row-desc">
                {c.card.creditsDesc}
                {view?.version ? ` · ${view.version}` : ''}
              </div>
            </div>
            <div className="otv-sc-row-actions">
              <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void logout()} data-testid="jimeng-logout">
                {c.card.logout}
              </Button>
            </div>
          </div>
          <div className="otv-sc-row">
            <div className="otv-sc-row-info">
              <div className="otv-sc-row-label">{c.card.canvasTitle}</div>
              <div className="otv-sc-row-desc">{c.card.canvasDesc}</div>
            </div>
          </div>
        </>
      )}

      <div className="otv-sc-row">
        <div className="otv-sc-row-info">
          <div className="otv-sc-row-label">{c.card.sourcesTitle}</div>
          <div className="otv-sc-row-desc" data-testid="jimeng-sources">
            {fillCopy(c.card.sourcesDesc, { rainbow: c.sources.rainbow, jimeng: c.sources.jimeng })}
          </div>
        </div>
      </div>
    </div>
  );
}
