import { BRAND } from '../../../shared/brand.ts';

export const enAccountChannel = {
  accountBalanceTitle: `${BRAND.accountName} account balance`,
  cloudWorkspaceTitle: `${BRAND.accountName} Cloud Workspace & Balance`,
  rainbowVisionIntro: `Real-time voice and screen control. Uses your signed-in ${BRAND.accountName} account, or the built-in offline vision model.`,
  cloudVisionIntro: `Real-time voice and screen control. Reuse your ${BRAND.accountName} account or configured BYOK providers, or run the built-in offline MLX vision model with zero Ollama dependency.`,
  visionBalance: `Uses your ${BRAND.accountName} account balance.`,
  visionSignIn: `Sign in with your ${BRAND.accountName} account to use cloud vision models.`,
};

export const zhAccountChannel = {
  accountBalanceTitle: `${BRAND.accountName} 账户余额`,
  cloudWorkspaceTitle: `${BRAND.accountName} 云端工作区与余额`,
  rainbowVisionIntro: `实时语音与操控屏幕配置。直接使用已登录的 ${BRAND.accountName} 账户，也支持一键下载内置纯离线视觉模型。`,
  cloudVisionIntro: `实时语音与操控屏幕配置。直接复用软件内已登录的 ${BRAND.accountName} 账户或自定义 BYOK 供应商，也支持一键下载内置纯离线视觉模型（免装 Ollama）。`,
  visionBalance: `使用你的 ${BRAND.accountName} 账户额度。`,
  visionSignIn: `登录 ${BRAND.accountName} 账户后即可使用云端视觉模型。`,
};
