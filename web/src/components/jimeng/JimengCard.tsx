// M10 (RAI-30, reworked in RAI-34): "即梦" settings card. Rainbow-only file.
// The customer connects THEIR OWN Jimeng account on THIS computer through the official 全能画布 component:
// "登录" opens Jimeng's own web authorization page, the customer clicks "允许", and this card turns "已连接".
// Rainbow never sees the account; Jimeng generation spends the customer's Jimeng points and does not touch
// Rainbow quota. All wording comes from shared/jimeng-copy.json.
import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import RiLoader4Line from 'open-design-ui/icons/loader-4-line';
import { JIMENG_INSTALL_SCRIPTS, type JimengComponentAction } from '@shared/jimeng';
import { useAppStore } from '@/store/useAppStore';
import { ConfirmDialog } from '../common/ConfirmDialog';
import { ModalDialog, ModalTitle } from '../modals/ModalDialog';
import { fillCopy, jimengCopy } from '../../i18n/jimeng';
import { useJimengStatus, type JimengComponentRoute } from './useJimengStatus';

type Confirming = 'install' | 'update' | 'repair' | 'uninstall' | undefined;

const ACTION_ROUTE: Record<Exclude<Confirming, undefined>, JimengComponentRoute> = {
  install: 'install', update: 'update', repair: 'repair', uninstall: 'uninstall',
};

function runningLabel(c: ReturnType<typeof jimengCopy>['card'], action: JimengComponentAction | undefined): string {
  switch (action) {
    case 'install': return c.installing;
    case 'update': return c.updating;
    case 'repair': return c.repairing;
    case 'uninstall': return c.removing;
    default: return c.checking_update;
  }
}

function AuthWindow({ c, authUrl, browserOpened, error, onOpen, onClose }: {
  c: ReturnType<typeof jimengCopy>;
  authUrl?: string;
  browserOpened?: boolean;
  error?: string;
  onOpen: () => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!authUrl) return;
    try {
      await navigator.clipboard.writeText(authUrl);
      setCopied(true);
    } catch {
      // fail-open: the clipboard may be blocked; the link stays selectable in the box.
    }
  };
  return (
    <ModalDialog onDismiss={onClose} className="otv-modal otv-modal-sm otv-confirm-dialog" testId="jimeng-auth-dialog">
      <div className="otv-modal-header">
        <ModalTitle className="otv-modal-title">{error ? c.dialog.failedTitle : c.dialog.waitTitle}</ModalTitle>
      </div>
      <div className="otv-modal-body otv-confirm-body">
        {error ? (
          <p className="otv-confirm-description" role="alert" data-testid="jimeng-auth-error">{error}</p>
        ) : (
          <>
            <p className="otv-confirm-description" data-testid="jimeng-auth-body">
              {browserOpened === false ? c.dialog.waitBodyNoBrowser : c.dialog.waitBody}
            </p>
            <div className="otv-jimeng-link">
              <input readOnly value={authUrl ?? ''} aria-label={c.dialog.linkLabel} data-testid="jimeng-auth-link" onFocus={(e) => e.currentTarget.select()} />
              <Button type="button" variant="secondary" size="sm" onClick={() => void copy()} data-testid="jimeng-auth-copy">
                {copied ? c.dialog.copied : c.dialog.copy}
              </Button>
            </div>
          </>
        )}
      </div>
      <div className="otv-modal-footer">
        {!error && (
          <Button type="button" variant="secondary" size="sm" onClick={onOpen} data-testid="jimeng-auth-open">
            {c.dialog.openPage}
          </Button>
        )}
        <Button type="button" variant="primary" size="sm" onClick={onClose} data-testid="jimeng-auth-ok">
          {c.dialog.gotIt}
        </Button>
      </div>
    </ModalDialog>
  );
}

export function JimengCard() {
  const locale = useAppStore((s) => s.locale);
  const refreshModels = useAppStore((s) => s.refreshModels);
  const jimeng = useJimengStatus();
  const { view, failed, busy, refresh } = jimeng;
  const c = jimengCopy(locale);
  const [confirming, setConfirming] = useState<Confirming>(undefined);
  const [windowOpen, setWindowOpen] = useState(false);

  // The canvas model list follows the sign-in state.
  const lastState = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!view) return;
    if (lastState.current !== undefined && lastState.current !== view.state) void refreshModels({ refresh: true });
    lastState.current = view.state;
  }, [view, refreshModels]);

  const state = view?.state;
  const login = view?.login;
  const waiting = login?.phase === 'waiting';
  const component = view?.component;
  const working = component?.phase === 'running';
  const loginFailed = login?.phase === 'failed' ? login.error : undefined;

  // The authorization window follows the sign-in: shown while waiting, closed by itself on success.
  // A failure from an earlier attempt is never shown: only one that ends while this window is waiting.
  const sawWaiting = useRef(false);
  const [attemptFailed, setAttemptFailed] = useState(false);
  useEffect(() => {
    if (waiting) { sawWaiting.current = true; setAttemptFailed(false); return; }
    if (login?.phase === 'success') { setWindowOpen(false); void jimeng.dismissLogin(); }
    if (login?.phase === 'failed' && sawWaiting.current && login.error !== 'login_cancelled') { setAttemptFailed(true); setWindowOpen(true); }
    sawWaiting.current = false;
  }, [waiting, login?.phase, login?.error, jimeng]);

  const hint = failed ? c.card.readFailed
    : component?.phase === 'failed' && component.error ? c.errors[component.error]
    : state === 'error' && view?.error ? c.errors[view.error]
    : loginFailed && !windowOpen ? c.errors[loginFailed]
    : undefined;
  const manualGuide = component?.phase === 'failed' && component.error === 'install_failed';

  const statusText = !view ? c.card.checking
    : state === 'not_installed' ? c.card.statusNotInstalled
    : state === 'logged_in' ? c.card.statusLoggedIn
    : state === 'logged_out' ? c.card.statusLoggedOut
    : c.card.statusError;
  const tone = state === 'logged_in' ? 'success' : state === 'error' || state === 'not_installed' ? 'warning' : undefined;
  const connected = state === 'logged_in';
  const installed = state !== undefined && state !== 'not_installed';

  const account = view?.account;
  const models = view?.models ?? [];
  const modelText = models.length === 0 ? c.card.unknown
    : models.length > 4 ? `${models.slice(0, 4).join('、')} ${fillCopy(c.card.modelsMore, { count: models.length })}` : models.join('、');
  const membership = account?.vip === undefined ? c.card.unknown : account.vip ? `${c.card.vip}${account.vipLevel ? `（${account.vipLevel}）` : ''}` : c.card.notVip;
  const placeholder = c.card.notConnectedValue;
  const componentText = !installed ? c.card.statusNotInstalled : view?.version ?? c.card.unknown;
  const update = view?.update;
  const updateNote = update ? (update.available ? fillCopy(c.card.updateAvailable, { latest: update.latest }) : c.card.upToDate) : undefined;

  const fields: Array<[string, string, string]> = [
    [c.card.account, connected ? account?.name ?? c.card.unknown : placeholder, 'account'],
    [c.card.membership, connected ? membership : placeholder, 'membership'],
    [c.card.models, connected ? modelText : placeholder, 'models'],
    [c.card.credits, connected ? String(view?.credits ?? c.card.unknown) : placeholder, 'credits'],
    [c.card.component, componentText, 'component'],
  ];

  const startLogin = async () => {
    setAttemptFailed(false);
    setWindowOpen(true);
    await jimeng.login();
  };
  const closeWindow = () => {
    setWindowOpen(false);
    if (login?.phase === 'failed') { setAttemptFailed(false); void jimeng.dismissLogin(); }
  };
  const dialogs = {
    install: [c.install.confirmTitle, c.install.confirmBody, c.install.confirmOk, 'primary'],
    update: [c.install.updateConfirmTitle, c.install.updateConfirmBody, c.install.updateOk, 'primary'],
    repair: [c.install.repairConfirmTitle, c.install.repairConfirmBody, c.install.repairOk, 'primary'],
    uninstall: [c.install.removeConfirmTitle, c.install.removeConfirmBody, c.install.removeOk, 'danger'],
  } as const;
  const pending = confirming ? dialogs[confirming] : undefined;

  return (
    <div className="otv-sc-card" data-testid="jimeng-card" data-jimeng-state={state ?? 'checking'}>
      <div className="otv-sc-row">
        <div className="otv-sc-row-info">
          <div className="otv-sc-row-label">
            {c.card.title}{' '}
            <span className="otv-sc-row-desc" style={{ display: 'inline' }}>{c.card.subtitle}</span>
          </div>
          <div className="otv-sc-row-desc">{c.card.privacy}</div>
        </div>
        <div className="otv-sc-row-actions">
          <span className={`otv-sc-pill${tone ? ` otv-sc-pill--${tone}` : ''}`} data-testid="jimeng-status">{statusText}</span>
        </div>
      </div>

      {fields.map(([label, value, key]) => (
        <div className="otv-sc-row" key={key} data-testid={`jimeng-field-${key}`}>
          <div className="otv-sc-row-info"><div className="otv-sc-row-label">{label}</div></div>
          <div className="otv-sc-row-actions">
            <span className="otv-sc-row-desc" data-testid={`jimeng-value-${key}`}>
              {value}
              {key === 'component' && updateNote ? ` · ${updateNote}` : ''}
            </span>
          </div>
        </div>
      ))}

      {hint && <div role="alert" className="otv-go-notice otv-sc-provider-error" data-testid="jimeng-hint">{hint}</div>}

      {manualGuide && (
        <div className="otv-sc-row" data-testid="jimeng-manual-install">
          <div className="otv-sc-row-info">
            <div className="otv-sc-row-label">{c.install.manualTitle}</div>
            <div className="otv-sc-row-desc">
              <p>{c.install.manualIntro}</p>
              <ol className="otv-jimeng-steps">
                <li>{fillCopy(c.install.manualMac, { sh: JIMENG_INSTALL_SCRIPTS.sh })}</li>
                <li>{fillCopy(c.install.manualWin, { ps1: JIMENG_INSTALL_SCRIPTS.ps1, bat: JIMENG_INSTALL_SCRIPTS.bat })}</li>
                <li>{c.install.manualDone}</li>
              </ol>
            </div>
          </div>
        </div>
      )}

      {waiting && !windowOpen && (
        <div className="otv-sc-row" data-testid="jimeng-waiting-row">
          <div className="otv-sc-row-info"><div className="otv-sc-row-label"><RiLoader4Line size={13} aria-hidden="true" /> {c.dialog.waitTitle}</div></div>
          <div className="otv-sc-row-actions">
            <Button type="button" variant="secondary" size="sm" onClick={() => setWindowOpen(true)} data-testid="jimeng-show-window">{c.dialog.openPage}</Button>
            <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void jimeng.cancelLogin()} data-testid="jimeng-cancel-login">{c.dialog.cancel}</Button>
          </div>
        </div>
      )}

      <div className="otv-sc-row">
        <div className="otv-sc-row-info">
          {working && <div className="otv-sc-row-desc" role="status" data-testid="jimeng-working"><RiLoader4Line size={13} aria-hidden="true" /> {runningLabel(c.card, component?.action)}</div>}
        </div>
        <div className="otv-sc-row-actions otv-jimeng-actions">
          {!installed && state !== undefined && (
            <Button type="button" variant="primary" size="sm" disabled={busy || working} onClick={() => setConfirming('install')} data-testid="jimeng-install">
              {c.card.installButton}
            </Button>
          )}
          {installed && !connected && (
            <Button type="button" variant="primary" size="sm" disabled={busy || working || waiting} onClick={() => void startLogin()} data-testid="jimeng-login">
              {busy && <RiLoader4Line size={13} aria-hidden="true" />}
              <span>{c.card.login}</span>
            </Button>
          )}
          {connected && (
            <Button type="button" variant="secondary" size="sm" disabled={busy || working} onClick={() => void jimeng.logout()} data-testid="jimeng-logout">
              {c.card.logout}
            </Button>
          )}
          {installed && (
            <>
              <Button type="button" variant="secondary" size="sm" disabled={busy || working} onClick={() => (update?.available ? setConfirming('update') : void jimeng.component('check-update'))} data-testid="jimeng-check-update">
                {update?.available ? c.install.updateOk : c.card.checkUpdate}
              </Button>
              <Button type="button" variant="secondary" size="sm" disabled={busy || working} onClick={() => setConfirming('repair')} data-testid="jimeng-repair">
                {c.card.repair}
              </Button>
              <Button type="button" variant="danger" size="sm" disabled={busy || working} onClick={() => setConfirming('uninstall')} data-testid="jimeng-remove">
                {c.card.remove}
              </Button>
            </>
          )}
          <Button type="button" variant="secondary" size="sm" disabled={busy || waiting || working} onClick={() => void refresh()} data-testid="jimeng-recheck">
            {c.card.recheck}
          </Button>
        </div>
      </div>

      {connected && (
        <div className="otv-sc-row">
          <div className="otv-sc-row-info">
            <div className="otv-sc-row-label">{c.card.canvasTitle}</div>
            <div className="otv-sc-row-desc">{c.card.canvasDesc}</div>
          </div>
        </div>
      )}

      <div className="otv-sc-row">
        <div className="otv-sc-row-info">
          <div className="otv-sc-row-label">{c.card.sourcesTitle}</div>
          <div className="otv-sc-row-desc" data-testid="jimeng-sources">
            {fillCopy(c.card.sourcesDesc, { rainbow: c.sources.rainbow, jimeng: c.sources.jimeng })}
          </div>
        </div>
      </div>

      {(windowOpen && (waiting || (attemptFailed && loginFailed))) && (
        <AuthWindow
          c={c}
          authUrl={login?.authUrl}
          browserOpened={login?.browserOpened}
          error={attemptFailed && loginFailed ? c.errors[loginFailed] : undefined}
          onOpen={() => void jimeng.openAuthPage()}
          onClose={closeWindow}
        />
      )}

      <ConfirmDialog
        open={!!pending}
        title={pending?.[0] ?? ''}
        description={pending?.[1] ?? ''}
        confirmLabel={pending?.[2] ?? ''}
        cancelLabel={c.install.cancel}
        closeLabel={c.install.cancel}
        confirmVariant={pending?.[3] === 'danger' ? 'danger' : 'primary'}
        testId="jimeng-confirm"
        onCancel={() => setConfirming(undefined)}
        onConfirm={() => {
          const action = confirming;
          setConfirming(undefined);
          if (action) void jimeng.component(ACTION_ROUTE[action]);
        }}
      />
    </div>
  );
}
