import { BRAND } from '../../../shared/brand.ts';

export const enTelemetry = {
  reports: 'Anonymous usage and error counts',
  explain: 'Send the app version and counts of launches, successful sign-ins, generation requests and results, crashes and errors to a service on this computer. No account details, work, paths, keys or error text. Saying no does not affect use. Change this anytime in Settings → Privacy & data.',
  agree: 'I agree to share these counts',
  decline: 'No thanks',
  confirm: 'Allow',
  failed: 'Could not save. Please try again.',
  usage: 'Usage statistics',
  usageHint: `Share feature usage and sampled performance data to help improve ${BRAND.displayName}.`,
  basic: 'Basic diagnostics',
  basicHint: 'Send redacted desktop crash and freeze reports. Turn off both switches to stop all telemetry.',
  locked: 'Telemetry is disabled in this environment.',
  dnt: 'Your browser’s privacy settings have paused usage statistics.',
};

export const zhTelemetry = {
  reports: '匿名使用统计和错误报告',
  explain: '是否允许把软件版本和以下情况的次数发给本机统计服务？包括启动、登录成功、提交生成、生成成功或失败、闪退和出错。不发送账号、作品、文件路径、密钥或报错原文。拒绝不影响使用，随时可在“设置 → 隐私与数据”中更改。',
  agree: '我同意发送上述匿名统计和错误报告',
  decline: '不同意',
  confirm: '允许发送',
  failed: '保存失败，请重试。',
  usage: '使用统计',
  usageHint: `分享功能使用情况和抽样性能数据，帮助改进 ${BRAND.displayName}。`,
  basic: '基础诊断',
  basicHint: '发送脱敏的桌面崩溃和卡顿报告。关闭这两个开关即可停止全部遥测。',
  locked: '当前环境已禁用遥测。',
  dnt: '浏览器隐私设置已暂停使用统计。',
};
