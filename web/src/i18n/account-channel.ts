import { BRAND } from '../../../shared/brand.ts';

export const enAccountChannel = {
  expiredSessionSummary: `${BRAND.accountName} session expired (prompt preserved)`,
  accountPlanLimit: `${BRAND.accountName} plan limit reached. `,
  accountAllowanceLow: `Insufficient ${BRAND.accountName} credits or plan allowance. `,
  planReset: (time: string) => `Plan allowance resets at ${time}. `,
  supportPlanLimit: 'Plan limit reached. Please contact support.',
  supportBalanceLow: `Insufficient ${BRAND.accountName} account balance. Please contact support to top up.`,
  supportReset: (time: string) => ` Allowance resets at ${time}.`,
  topUpOrUpgrade: 'Top up or upgrade',
  accountBalanceTitle: `${BRAND.accountName} account balance`,
  cloudWorkspaceTitle: `${BRAND.accountName} Cloud Workspace & Balance`,
  rainbowVisionIntro: `Real-time voice and screen control. Uses your signed-in ${BRAND.accountName} account, or the built-in offline vision model.`,
  cloudVisionIntro: `Real-time voice and screen control. Reuse your ${BRAND.accountName} account or configured BYOK providers, or run the built-in offline MLX vision model with zero Ollama dependency.`,
  visionBalance: `Uses your ${BRAND.accountName} account balance.`,
  visionSignIn: `Sign in with your ${BRAND.accountName} account to use cloud vision models.`,
};

export const zhAccountChannel = {
  expiredSessionSummary: `${BRAND.accountName} 登录已过期，提示词已保留`,
  accountPlanLimit: `已达到 ${BRAND.accountName} 套餐限额。`,
  accountAllowanceLow: `${BRAND.accountName} 余额或套餐额度不足。`,
  planReset: (time: string) => `套餐额度将于 ${time} 重置。`,
  supportPlanLimit: '已达到套餐限额，请联系客服。',
  supportBalanceLow: `${BRAND.accountName} 账户余额不足，请联系客服充值。`,
  supportReset: (time: string) => ` 额度将于 ${time} 重置。`,
  topUpOrUpgrade: '充值或升级套餐',
  accountBalanceTitle: `${BRAND.accountName} 账户余额`,
  cloudWorkspaceTitle: `${BRAND.accountName} 云端工作区与余额`,
  rainbowVisionIntro: `实时语音与操控屏幕配置。直接使用已登录的 ${BRAND.accountName} 账户，也支持一键下载内置纯离线视觉模型。`,
  cloudVisionIntro: `实时语音与操控屏幕配置。直接复用软件内已登录的 ${BRAND.accountName} 账户或自定义 BYOK 供应商，也支持一键下载内置纯离线视觉模型（免装 Ollama）。`,
  visionBalance: `使用你的 ${BRAND.accountName} 账户额度。`,
  visionSignIn: `登录 ${BRAND.accountName} 账户后即可使用云端视觉模型。`,
};
