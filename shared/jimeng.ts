// M10 (RAI-30): Jimeng (即梦) account connection through the OFFICIAL `dreamina` command-line tool.
//
// Rainbow-only file. Pure types and wording, no Node imports, so the server and the web share it.
//
// Scheme A: the customer logs in to their OWN Jimeng account on their OWN computer. The login state
// stays in the official tool's own folder; Rainbow servers never see it. Jimeng generation spends the
// customer's Jimeng points, never Rainbow quota, and Rainbow does not charge for it.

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

export const JIMENG_ERROR_MESSAGES_ZH: Record<JimengErrorKind, string> = {
  not_installed: '这台电脑上还没有安装即梦官方命令行工具（dreamina）。请先按页面里的步骤安装。',
  not_logged_in: '还没有登录即梦账号，或登录已过期。请在“设置 → 即梦账号”里点“登录即梦”。',
  insufficient_credit: '你的即梦积分不够了。请到即梦官网充值或领取积分后再试；这次没有扣 Rainbow 额度。',
  vip_required: '这个即梦功能需要即梦会员。请在即梦官网开通会员，或换一个模型再试。',
  compliance_required: '这个模型第一次使用前，需要先在即梦网页上完成官方授权确认。完成后再回来重试。',
  login_cancelled: '登录已取消。需要时可以再点一次“登录即梦”。',
  login_timeout: '登录等待时间太长，已经停止。请再点一次“登录即梦”，并在浏览器里尽快完成。',
  network: '连不上即梦服务，请检查网络后再试。',
  unsupported_input: '这个即梦模型不支持当前的参考素材（例如多图参考、视频或音频输入）。请换成纯文字或首尾帧再试。',
  empty_result: '即梦没有返回结果文件。请稍后再试，积分是否被扣请以即梦账号里的记录为准。',
  tool_error: '即梦官方工具出错了，这次没有生成成功。请稍后再试；如果一直这样，请把现象告诉客服。',
};

export const JIMENG_ERROR_MESSAGES_EN: Record<JimengErrorKind, string> = {
  not_installed: 'The official Jimeng command-line tool (dreamina) is not installed on this computer.',
  not_logged_in: 'Not signed in to Jimeng, or the sign-in expired. Use "Sign in to Jimeng" in Settings.',
  insufficient_credit: 'Not enough Jimeng points. Top up on the Jimeng site and retry. No Rainbow quota was charged.',
  vip_required: 'This Jimeng feature needs a Jimeng membership, or pick another model.',
  compliance_required: 'This model needs a one-time authorization on the Jimeng website first. Then retry.',
  login_cancelled: 'Sign-in cancelled.',
  login_timeout: 'Sign-in took too long and was stopped. Try again.',
  network: 'Cannot reach the Jimeng service. Check the network and retry.',
  unsupported_input: 'This Jimeng model does not support the current reference inputs.',
  empty_result: 'Jimeng returned no result file. Check the Jimeng account record for points.',
  tool_error: 'The official Jimeng tool failed. Try again later.',
};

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
  rainbow: { zh: 'Rainbow 额度', en: 'Rainbow quota' },
  jimeng: { zh: '即梦积分', en: 'Jimeng points' },
} as const;

/** One line shown next to the run button before a generation is submitted. */
export function spendSourceNotice(source: 'rainbow' | 'jimeng', zh = true): string {
  if (source === 'jimeng') {
    return zh ? '消耗你自己的即梦积分，不扣 Rainbow 额度' : 'Uses your own Jimeng points, not Rainbow quota';
  }
  return zh ? '消耗 Rainbow 额度' : 'Uses Rainbow quota';
}
