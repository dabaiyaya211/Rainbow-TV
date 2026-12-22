import { useState, type FormEvent } from 'react';
import { Button } from 'open-design-ui/button';
import { ApiError } from '../../api/job-poll';
import { api } from '../../api/client';
import { rainbowRedeem, rainbowRedeemMessage } from '../../i18n/rainbow-redeem';
import { useAppStore } from '../../store/useAppStore';
import './rainbow-redeem.css';

function errorCodeOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const body = error.body as { error?: { code?: unknown } } | undefined;
  return typeof body?.error?.code === 'string' ? body.error.code : undefined;
}

/**
 * "Redeem a top-up code" (M4-A, beta). The code goes to the Rainbow backend through the local
 * app service and is not kept here. On success the new balance is shown and the account
 * status (balance in the sidebar and menus) is refreshed.
 */
export function RainbowRedeemCard() {
  const locale = useAppStore(s => s.locale);
  const refreshAccount = useAppStore(s => s.refreshAccount);
  const text = rainbowRedeem[locale] ?? rainbowRedeem['en-US'];
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string }>();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!code.trim()) { setResult({ ok: false, message: text.invalid_request }); return; }
    setBusy(true);
    setResult(undefined);
    try {
      const r = await api.redeemRainbowCode(code.trim());
      setCode('');
      setResult({ ok: true, message: text.success(r.faceValueCny, r.balanceCny) });
      await refreshAccount(true);
    } catch (e) {
      // No error code at all means the app's own service did not answer.
      setResult({ ok: false, message: e instanceof ApiError ? rainbowRedeemMessage(text, errorCodeOf(e)) : text.backend_unreachable });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="otv-rainbow-redeem" data-testid="rainbow-redeem" onSubmit={e => void submit(e)} noValidate>
      <h3 className="otv-rainbow-redeem-title">{text.title}</h3>
      <p className="otv-kpi-sub">{text.hint}</p>
      <div className="otv-rainbow-redeem-row">
        <input
          className="otv-input"
          data-testid="rainbow-redeem-code"
          aria-label={text.inputLabel}
          placeholder={text.placeholder}
          value={code}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={40}
          disabled={busy}
          onChange={e => setCode(e.target.value)}
        />
        <Button type="submit" variant="primary" size="sm" loading={busy} data-testid="rainbow-redeem-submit">
          {busy ? text.submitting : text.submit}
        </Button>
      </div>
      {result && (
        <p
          className={result.ok ? 'otv-rainbow-redeem-ok' : 'otv-rainbow-redeem-error'}
          role={result.ok ? 'status' : 'alert'}
          data-testid={result.ok ? 'rainbow-redeem-success' : 'rainbow-redeem-error'}
        >
          {result.message}
        </p>
      )}
    </form>
  );
}
