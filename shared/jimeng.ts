// M10 (RAI-30, reworked in RAI-34): Jimeng (即梦) account connection through the OFFICIAL
// "即梦全能画布 CLI" (program `dreamina-canvas`, auth name `canvas_cli`).
//
// Rainbow-only file. Pure types and wording, no Node imports, so the server and the web share it.
//
// Scheme A: the customer logs in to their OWN Jimeng account on their OWN computer. The login state
// stays in the official tool's own folder; Rainbow servers never see it. Jimeng generation spends the
// customer's Jimeng points, never Rainbow quota, and Rainbow does not charge for it.

import copy from './jimeng-copy.json' with { type: 'json' };

export const JIMENG_PROVIDER_ID = 'jimeng-cli';
export const JIMENG_MODEL_PREFIX = 'jimeng/';
/** The only web address Rainbow ever opens for Jimeng sign-in. Anything else is refused. */
export const JIMENG_AUTH_ORIGIN = 'https://jimeng.jianying.com';
/** Official installer scripts. Rainbow downloads them from here (after asking the customer), never from anywhere else. */
export const JIMENG_INSTALL_SCRIPTS = {
  sh: 'https://jimeng.jianying.com/canvas-cli/install.sh',
  ps1: 'https://jimeng.jianying.com/canvas-cli/install.ps1',
  bat: 'https://jimeng.jianying.com/canvas-cli/install.bat',
} as const;
/** Shown as the "manual install" address when the one-click install fails. */
export const JIMENG_INSTALL_URL = JIMENG_INSTALL_SCRIPTS.sh;
/** Largest Jimeng-point amount one Rainbow generation may spend (passed to the tool as the approved ceiling). */
export const JIMENG_DEFAULT_CREDIT_CEILING = 200;

export type JimengState =
  | 'not_installed' // the `dreamina-canvas` program was not found on this computer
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
  | 'login_denied'
  | 'login_expired'
  | 'unsafe_auth_url'
  | 'install_failed'
  | 'update_failed'
  | 'uninstall_failed'
  | 'credit_limit'
  | 'busy'
  | 'network'
  | 'unsupported_input'
  | 'empty_result'
  | 'unsafe_result_path'
  | 'tool_error';

export interface JimengAccountInfo {
  /** Display name of the signed-in Jimeng account (as the official tool reports it). */
  name?: string;
  /** Membership: true/false when the tool said so, undefined when it did not. */
  vip?: boolean;
  vipLevel?: string;
}

export interface JimengStatus {
  state: JimengState;
  /** Component version (`dreamina-canvas version`), only when installed. */
  version?: string;
  account?: JimengAccountInfo;
  /** Display names of the models this account can use, when the tool listed them. */
  models?: string[];
  /** Result of the last "检查更新", kept until the component changes. */
  update?: { latest: string; available: boolean };
  /** Jimeng points left, only when the official tool could report them. */
  credits?: number;
  /** Set when state is `error` (or a credit lookup failed while signed in). */
  error?: JimengErrorKind;
  installUrl: string;
}

export type JimengLoginPhase = 'idle' | 'waiting' | 'success' | 'failed';

export interface JimengLoginProgress {
  phase: JimengLoginPhase;
  /** Authorization page (always on jimeng.jianying.com). Shown in the "正在等你点「允许」" window. */
  authUrl?: string;
  /** When the authorization request expires (ISO time). */
  expiresAt?: string;
  /** True once the system browser was asked to open the page. */
  browserOpened?: boolean;
  error?: JimengErrorKind;
}

export type JimengComponentAction = 'install' | 'update' | 'repair' | 'uninstall' | 'check_update';

/** Progress of the one component action running at a time (install / update / repair / uninstall). */
export interface JimengComponentProgress {
  phase: 'idle' | 'running' | 'success' | 'failed';
  action?: JimengComponentAction;
  error?: JimengErrorKind;
}

/** Only addresses on jimeng.jianying.com over https may be opened for sign-in. */
export function isAllowedJimengAuthUrl(raw: string | undefined | null): raw is string {
  if (typeof raw !== 'string' || raw.length > 4096) return false;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.origin === JIMENG_AUTH_ORIGIN && !url.username && !url.password;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

/** Customer-facing wording lives in jimeng-copy.json (zh-CN and en-US). */
export const JIMENG_ERROR_MESSAGES_ZH: Record<JimengErrorKind, string> = copy['zh-CN'].errors;
export const JIMENG_ERROR_MESSAGES_EN: Record<JimengErrorKind, string> = copy['en-US'].errors;

/** Thrown by the server when a Jimeng step fails; `kind` is safe to show, `message` is the Chinese hint. */
export class JimengError extends Error {
  kind: JimengErrorKind;
  constructor(kind: JimengErrorKind, vars?: Record<string, string | number>) {
    super(vars ? JIMENG_ERROR_MESSAGES_ZH[kind].replace(/\{(\w+)\}/g, (whole, key: string) => (key in vars ? String(vars[key]) : whole)) : JIMENG_ERROR_MESSAGES_ZH[kind]);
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
