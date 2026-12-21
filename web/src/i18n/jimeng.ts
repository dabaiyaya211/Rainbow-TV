// Rainbow M10 (RAI-30): Jimeng account page, canvas spend-source line and error hints. The wording
// itself is in shared/jimeng-copy.json so the local server and the interface say the same thing.
import { JIMENG_COPY } from '../../../shared/jimeng.ts';

export type JimengCopy = (typeof JIMENG_COPY)['zh-CN'];

export function jimengCopy(locale: string): JimengCopy {
  return locale === 'zh-CN' ? JIMENG_COPY['zh-CN'] : JIMENG_COPY['en-US'];
}

export function jimengLocale(locale: string): 'zh-CN' | 'en-US' {
  return locale === 'zh-CN' ? 'zh-CN' : 'en-US';
}

/** Replaces {name} markers in a copy string. */
export function fillCopy(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
}
