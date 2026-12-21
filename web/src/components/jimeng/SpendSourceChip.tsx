// M10 (RAI-30): before a run, say which balance it spends. Rainbow-only file.
//  - a Jimeng model spends the customer's own Jimeng points (Rainbow quota is not touched, Rainbow does not charge);
//  - a Rainbow account model spends Rainbow quota.
// Other models (local ones) say nothing here.
import { useEffect } from 'react';
import { rainbowModeEnabled } from '@shared/rainbow-config';
import { spendSourceNotice } from '@shared/jimeng';
import type { ModelDescriptor } from '@shared/types';
import { useAppStore } from '@/store/useAppStore';
import { fillCopy, jimengCopy, jimengLocale } from '../../i18n/jimeng';
import { useJimengStatus } from './useJimengStatus';

export function spendSourceOf(model: Pick<ModelDescriptor, 'providerKind'> | undefined): 'jimeng' | 'rainbow' | undefined {
  if (!rainbowModeEnabled() || !model) return undefined;
  if (model.providerKind === 'jimeng-cli') return 'jimeng';
  if (model.providerKind === 'opendesign-account') return 'rainbow';
  return undefined;
}

function JimengChip({ refreshKey }: { refreshKey: boolean }) {
  const locale = useAppStore((s) => s.locale);
  const c = jimengCopy(locale);
  const { view, refresh } = useJimengStatus();
  useEffect(() => { void refresh(); }, [refreshKey, refresh]);
  const credits = view?.state === 'logged_in' ? view.credits : undefined;
  return (
    <span className="otv-dock-source" data-source="jimeng" data-testid="dock-spend-source" title={spendSourceNotice('jimeng', jimengLocale(locale))}>
      {c.chip.spends}
      <strong>{c.sources.jimeng}</strong>
      {credits !== undefined ? fillCopy(c.chip.left, { credits }) : ''}
      {c.chip.notRainbow}
    </span>
  );
}

export function SpendSourceChip({ model, running }: { model: Pick<ModelDescriptor, 'providerKind'> | undefined; running: boolean }) {
  const locale = useAppStore((s) => s.locale);
  const source = spendSourceOf(model);
  if (!source) return null;
  if (source === 'jimeng') return <JimengChip refreshKey={running} />;
  const c = jimengCopy(locale);
  return (
    <span className="otv-dock-source" data-source="rainbow" data-testid="dock-spend-source" title={spendSourceNotice('rainbow', jimengLocale(locale))}>
      {c.chip.spends}
      <strong>{c.sources.rainbow}</strong>
    </span>
  );
}
