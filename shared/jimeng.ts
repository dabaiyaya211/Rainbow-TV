// M10 (RAI-30): Jimeng (即梦) account connection through the OFFICIAL `dreamina` command-line tool.
//
// Rainbow-only file. Pure types and wording, no Node imports, so the server and the web share it.
//
// Scheme A: the customer logs in to their OWN Jimeng account on their OWN computer. The login state
// stays in the official tool's own folder; Rainbow servers never see it. Jimeng generation spends the
// customer's Jimeng points, never Rainbow quota, and Rainbow does not charge for it.

import copy from './jimeng-copy.json' with { type: 'json' };

export const JIMENG_PROVIDER_ID = 'jimeng-cli';
export const JIMENG_MODEL_PREFIX = 'jimeng/';
/** Official install page (China). The app never bundles or downloads the tool itself. */
export const JIMENG_INSTALL_URL = 'https://jimeng.jianying.com/ai-tool/install';

export type JimengState =
  | 'not_installed' // the `dreamina` program was not found on this computer
  | 'logged_out' // installed, no Jimeng account signed in
  | 'logged_in' // installed and signed in
  | 'error'; // installed, but the tool failed (message tells which)

/** What went wrong, in a form the interface can turn into a Chinese hint. Never carries raw tool output. */
export type JimengErrorKind =
  | 'not_installed'
  | 'not_logged_in'
  | 'insufficient_credit'
  | 'vip_required'
  | 'compliance_required'
  | 'login_cancelled'
  | 'login_timeout'
  | 'network'
  | 'unsupported_input'
  | 'empty_result'
  | 'tool_error';

export interface JimengStatus {
  state: JimengState;
  /** First line of `dreamina version`, only when installed. */
  version?: string;
  /** Jimeng points left, only when the official tool could report them. */
  credits?: number;
  /** Set when state is `error` (or a credit lookup failed while signed in). */
  error?: JimengErrorKind;
  installUrl: string;
}

export type JimengLoginPhase = 'idle' | 'waiting' | 'success' | 'failed';

export interface JimengLoginProgress {
  phase: JimengLoginPhase;
  /** Page the official tool asked the user to open, when the browser could not be opened for them. */
  verificationUrl?: string;
  error?: JimengErrorKind;
}

/** Customer-facing wording lives in jimeng-copy.json (zh-CN and en-US). */
export const JIMENG_ERROR_MESSAGES_ZH: Record<JimengErrorKind, string> = copy['zh-CN'].errors;
export const JIMENG_ERROR_MESSAGES_EN: Record<JimengErrorKind, string> = copy['en-US'].errors;

/** Thrown by the server when a Jimeng step fails; `kind` is safe to show, `message` is the Chinese hint. */
export class JimengError extends Error {
  kind: JimengErrorKind;
  constructor(kind: JimengErrorKind) {
    super(JIMENG_ERROR_MESSAGES_ZH[kind]);
    this.name = 'JimengError';
    this.kind = kind;
  }
}

export function isJimengModelId(modelId: string | undefined | null): boolean {
  return typeof modelId === 'string' && modelId.startsWith(JIMENG_MODEL_PREFIX);
}

/** The two spend sources, in the words customers see. Used by the settings page and the canvas. */
export const SPEND_SOURCE_LABELS = {
  rainbow: { zh: copy['zh-CN'].sources.rainbow, en: copy['en-US'].sources.rainbow },
  jimeng: { zh: copy['zh-CN'].sources.jimeng, en: copy['en-US'].sources.jimeng },
} as const;

/** One line shown next to the run button before a generation is submitted. */
export function spendSourceNotice(source: 'rainbow' | 'jimeng', locale: 'zh-CN' | 'en-US' = 'zh-CN'): string {
  const sources = copy[locale].sources;
  return source === 'jimeng' ? sources.noticeJimeng : sources.noticeRainbow;
}

export const JIMENG_COPY = copy;
