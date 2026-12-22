import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import './reports-dialog.css';

export default function ReportsDialog() {
  const text = useI18n().telemetry;
  const update = useAppStore(state => state.updateUserSettings);
  const dialog = useRef<HTMLDialogElement>(null);
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  async function save(allow: boolean) {
    if (saving) return;
    setSaving(true);
    setFailed(!await update({ rainbowReports: allow }));
    setSaving(false);
  }
  return (
    <dialog ref={dialog} className="rainbow-reports" aria-labelledby="reports-title" aria-describedby="reports-body"
      onCancel={event => { event.preventDefault(); void save(false); }}>
      <h2 id="reports-title">{text.reports}</h2>
      <p id="reports-body">{text.explain}</p>
      <label><input type="checkbox" checked={checked} disabled={saving} onChange={event => setChecked(event.target.checked)} /> {text.agree}</label>
      {failed && <p role="alert">{text.failed}</p>}
      <footer>
        <Button disabled={saving} onClick={() => save(false)}>{text.decline}</Button>
        <Button disabled={saving || !checked} onClick={() => save(true)}>{text.confirm}</Button>
      </footer>
    </dialog>
  );
}
