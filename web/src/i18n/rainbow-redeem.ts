// Redeem-code top-up copy (M4-A). Error codes come from docs/cloud/rainbow-api-v1.md §2.
const copy = {
  'zh-CN': {
    title: '兑换码充值',
    hint: '输入收到的兑换码，到账后余额立刻增加。字母不区分大小写，中间的短横线可以不输。',
    placeholder: 'RB-XXXX-XXXX-XXXX-XXXX-XX',
    submit: '兑换',
    submitting: '正在兑换…',
    inputLabel: '兑换码',
    success: (face: string, balance?: string) => `充值成功：到账 ¥${face}${balance ? `，当前余额 ¥${balance}` : ''}。`,
    invalid_request: '请输入兑换码。',
    redeem_code_invalid_format: '兑换码格式不对，请检查有没有输错或漏掉字符（字母和数字不区分大小写）。',
    redeem_code_not_found: '没有找到这个兑换码，请核对后重新输入。',
    redeem_code_used: '这个兑换码已经被使用过了。',
    redeem_code_expired: '这个兑换码已过期。',
    redeem_code_void: '这个兑换码已作废，请联系客服。',
    redeem_rate_limited: '输错次数太多，已暂时限制兑换，请稍后再试。',
    wallet_unavailable: '余额服务暂时不可用，没有充值成功，兑换码仍然有效，请稍后再试。',
    redeem_pending_review: '充值结果还没有确认，请不要重复输入，联系客服核对。',
    unauthorized: '登录已失效，请重新登录。',
    backend_unreachable: '连不上 Rainbow 后台，请检查网络后再试。',
    unknown: '兑换失败，请稍后再试。',
  },
  'en-US': {
    title: 'Redeem a top-up code',
    hint: 'Enter the code you received. Your balance goes up right away. Letters are not case-sensitive and the dashes are optional.',
    placeholder: 'RB-XXXX-XXXX-XXXX-XXXX-XX',
    submit: 'Redeem',
    submitting: 'Redeeming…',
    inputLabel: 'Top-up code',
    success: (face: string, balance?: string) => `Top-up done: ¥${face} added${balance ? `, balance now ¥${balance}` : ''}.`,
    invalid_request: 'Enter a code.',
    redeem_code_invalid_format: 'The code is not typed correctly. Check for mistakes or missing characters.',
    redeem_code_not_found: 'This code was not found. Check it and try again.',
    redeem_code_used: 'This code has already been used.',
    redeem_code_expired: 'This code has expired.',
    redeem_code_void: 'This code was cancelled. Please contact support.',
    redeem_rate_limited: 'Too many wrong codes. Redeeming is paused for a while; try again later.',
    wallet_unavailable: 'The balance service is unavailable. Nothing was added and the code is still valid. Try again later.',
    redeem_pending_review: 'The top-up result is not confirmed yet. Do not enter the code again; contact support.',
    unauthorized: 'Your sign-in expired. Please sign in again.',
    backend_unreachable: 'Cannot reach the Rainbow service. Check your network and try again.',
    unknown: 'Redeeming failed. Please try again later.',
  },
};

export type RainbowRedeemCopy = typeof copy['zh-CN'];
export const rainbowRedeem = { ...copy, 'ja-JP': copy['en-US'], 'ko-KR': copy['en-US'] };

const KNOWN = new Set([
  'invalid_request', 'redeem_code_invalid_format', 'redeem_code_not_found', 'redeem_code_used', 'redeem_code_expired', 'redeem_code_void',
  'redeem_rate_limited', 'wallet_unavailable', 'redeem_pending_review', 'unauthorized', 'backend_unreachable',
]);

/** Message for a server error code; an unknown code reads as a generic failure. */
export function rainbowRedeemMessage(text: RainbowRedeemCopy, code: string | undefined): string {
  return code && KNOWN.has(code) ? (text[code as keyof RainbowRedeemCopy] as string) : text.unknown;
}
