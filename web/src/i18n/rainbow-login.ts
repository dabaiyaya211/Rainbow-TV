// Rainbow sign-in page copy (M1-B, RAI-13). Error codes come from docs/cloud/rainbow-api-v1.md §1.
const copy = {
  'zh-CN': {
    title: '登录',
    subtitle: '请使用你的账号邮箱登录后开始创作。',
    email: '邮箱',
    password: '密码',
    submit: '登录',
    submitting: '正在登录…',
    showPassword: '显示密码',
    hidePassword: '隐藏密码',
    recheck: '重新检查',
    invalid_request: '请输入邮箱和密码。',
    invalid_credentials: '邮箱或密码错误，或账号已停用。',
    login_verification_required: '该账号开启了二次验证，客户端暂不支持，请联系客服。',
    login_unavailable: '服务暂时不可用，请稍后再试。',
    credential_persist_error: '无法保存登录信息，请检查系统钥匙串或文件写入权限。',
    backend_unreachable: '后台暂时无法连接，请检查网络后重试。',
    expired: '登录已失效，请重新登录。',
    help: '没有账号或忘记密码？请联系客服。',
  },
  'en-US': {
    title: 'Sign in',
    subtitle: 'Sign in with your account e-mail to start creating.',
    email: 'E-mail',
    password: 'Password',
    submit: 'Sign in',
    submitting: 'Signing in…',
    showPassword: 'Show password',
    hidePassword: 'Hide password',
    recheck: 'Check again',
    invalid_request: 'Enter your e-mail address and password.',
    invalid_credentials: 'Wrong e-mail or password, or the account is disabled.',
    login_verification_required: 'This account uses a second sign-in step, which this app does not support yet. Please contact support.',
    login_unavailable: 'The service is unavailable. Please try again later.',
    credential_persist_error: 'Could not save the sign-in. Check the system keychain or file permissions.',
    backend_unreachable: 'Cannot reach the service. Check your network and try again.',
    expired: 'Your sign-in expired. Please sign in again.',
    help: 'No account, or forgot your password? Please contact support.',
  },
};

export type RainbowLoginCopy = typeof copy['zh-CN'];
export const rainbowLogin = { ...copy, 'ja-JP': copy['en-US'], 'ko-KR': copy['en-US'] };

const KNOWN = new Set(['invalid_request', 'invalid_credentials', 'login_verification_required', 'login_unavailable', 'credential_persist_error']);

/** Pick the message for a server error code. Unknown codes read as "service unavailable". */
export function rainbowLoginMessage(text: RainbowLoginCopy, code: string | undefined): string {
  return code && KNOWN.has(code) ? text[code as keyof RainbowLoginCopy] : text.login_unavailable;
}
