# M1-A 品牌检查

## Windows 免安装版首轮实测（RAI-16）

按 [Windows 指南](../BUILD_WINDOWS.md) 对 `4e3832e4` 执行 `-DirOnly`。首次下载 FFmpeg 时 TLS 中断，补设小写代理变量后构建成功。未签名的 `RainbowTV.exe` 文件版本为 `0.1.3.0`。脱敏截图见内部任务 RAI-12，未将本机账户截图或目录清单提交到仓库。

- 首页和关于页截图确认了光拱图标、RainbowTV 名称、版权、版本和 Apache-2.0 来源声明。测试员确认窗口标题和任务栏图标，窗口截图未包含任务栏。免安装版不创建桌面快捷方式。
- 首次启动创建了 `%APPDATA%\RainbowTV` 和 `%USERPROFILE%\.rainbowtv`。原版 `%APPDATA%\OpenTV` 保持 3134 项，`%USERPROFILE%\.opentv` 保持 26 项，没有增删或大小变化。前者 5 个文件夹的修改时间有差异，严格比较未通过，原因未证实。
- **账户隔离未通过**：未主动登录即出现旧账户及已配置的 OpenDesign 供应商。M1-B 须阻断旧凭据导入并复测。独立的数据目录不能证明登录状态独立。

## Linux Chromium 界面对比

旧版使用 `74c7daee` 的前端；两版均接本地测试服务，未登录。

| 页面 | 原版 | RainbowTV |
|---|---|---|
| 首页 | ![原首页](before-home.png) | ![新首页](after-home.png) |
| 关于 | ![原关于](before-about.png) | ![新关于](after-about.png) |

## Logo 备选

| 方案 | 预览（含 Windows 任务栏模拟，非实机） | 源文件 | 1024 px |
|---|---|---|---|
| 1 · 光拱（暂用） | [三色圆拱，深色间隔便于小尺寸辨认](preview-1.png) | [SVG](../../../shared/brand-mark.svg) | [PNG](logo-1.png) |
| 2 · 折带 | [彩色胶片折成字母 R，斜切面表达剪辑节奏](preview-2.png) | [SVG](ribbon.svg) | [PNG](logo-2.png) |

## 界面源码残留

`git grep -nE 'OpenTV|OpenDesign' -- web/src desktop/src`，按文件与理由合并行号。仅检查源码，不涵盖远端返回的文案。

| 文件 | 行号 | 保留理由 |
|---|---|---|
| `desktop/src/import-bundle.ts` | 19 | 本地 HTTP 请求头，与服务端鉴权、账户范围或隐私协议一致。 |
| `desktop/src/logger.ts` | 30 | 识别服务端原始启动日志。 |
| `desktop/src/preload.ts` | 30, 112 | 预加载桥接类型名，不用于显示。 |
| `desktop/src/saveMedia.ts` | 74 | 本地 HTTP 请求头，与服务端鉴权、账户范围或隐私协议一致。 |
| `desktop/src/secret-bridge.ts` | 9 | 已加密凭据的格式前缀，不是应用配置路径。 |
| `desktop/src/storage.ts` | 17 | 旧更新包清理白名单，不注册旧协议或文件关联。 |
| `desktop/src/updatePolicy.ts` | 7 | 本地 HTTP 请求头，与服务端鉴权、账户范围或隐私协议一致。 |
| `desktop/src/window-security.ts` | 50, 146 | 本地 HTTP 请求头，与服务端鉴权、账户范围或隐私协议一致。 |
| `web/src/api/client.ts` | 278, 279, 334, 345, 590, 603, 836, 991, 1007, 1047, 1091, 1227 | 本地 HTTP 请求头，与服务端鉴权、账户范围或隐私协议一致。 |
| `web/src/api/remake.ts` | 221, 222 | 本地 HTTP 请求头，与服务端鉴权、账户范围或隐私协议一致。 |
| `web/src/assets/brands/NOTICE.md` | 44 | 第三方图标出处链接，保留原署名。 |
| `web/src/components/billing/Billing.tsx` | 147, 242 | 本地 HTTP 请求头，与服务端鉴权、账户范围或隐私协议一致。 |
| `web/src/components/billing/Billing.tsx` | 188 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/canvas/NodeParamDock.tsx` | 7, 887, 1100, 1102, 1115, 1118, 1119, 3427, 3592 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/canvas/canvas-enhancements.css` | 1 | 源代码注释，不是页面文字。 |
| `web/src/components/canvas/nodeModeSelection.ts` | 6, 457, 469, 470 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/canvas/nodeModelAvailability.ts` | 18, 20, 82, 141, 208, 484, 516, 550, 616, 697, 703, 928, 947, 1029, 1044, 1049, 1050, 1061, 1081 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/canvas/nodeModelAvailability.ts` | 894 | 源代码注释，不是页面文字。 |
| `web/src/components/canvas/nodes/NodeFrame.tsx` | 89, 568 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/canvas/useDockCostLabel.ts` | 37 | 本地 HTTP 请求头，与服务端鉴权、账户范围或隐私协议一致。 |
| `web/src/components/canvas/workspace-panels.css` | 1 | 源代码注释，不是页面文字。 |
| `web/src/components/chrome/GlobalAccountMenu.tsx` | 46, 47, 48, 141, 294, 390, 404 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/common/ConfirmBillingWorkspace.tsx` | 9 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/home/HomeShell.tsx` | 99, 100, 261, 456, 470 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/home/UsageView.tsx` | 95, 253 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/home/UsageView.tsx` | 220 | 源代码注释，不是页面文字。 |
| `web/src/components/home/skills-view.css` | 1 | 源代码注释，不是页面文字。 |
| `web/src/components/modals/PricingModal.tsx` | 41, 287 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/modals/ProviderSetupModal.tsx` | 21, 83, 139, 174, 190, 194, 468 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/modals/ProviderSetupModal.tsx` | 454 | 源代码注释，不是页面文字。 |
| `web/src/components/remake/ProductionSettings.tsx` | 51 | 匹配并隐藏旧接口返回的价格占位符。 |
| `web/src/components/settings/ModelManagerPanel.tsx` | 39, 40, 256, 266 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/settings/ModelManagerPanel.tsx` | 225 | 源代码注释，不是页面文字。 |
| `web/src/components/settings/SettingsCenter.tsx` | 101, 102, 103, 204, 366, 433 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/components/settings/SettingsCenter.tsx` | 1491, 1492 | 关于页中英文来源声明，按要求保留。 |
| `web/src/components/settings/settings-center.css` | 1175 | 源代码注释，不是页面文字。 |
| `web/src/components/voice/voice-companion.css` | 815 | 源代码注释，不是页面文字。 |
| `web/src/components/workbenches/director3d/mannequin.ts` | 345 | 源代码注释，不是页面文字。 |
| `web/src/layouts/RootLayout.tsx` | 81, 489 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/platform/models.ts` | 12 | 源代码注释，不是页面文字。 |
| `web/src/store/useAppStore.ts` | 59, 574, 1010, 1011, 1012, 3845, 3887, 3912, 3915, 3973 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/store/useAppStore.ts` | 1193 | 源代码注释，不是页面文字。 |
| `web/src/store/workflowActions.ts` | 133, 136, 137, 144, 145, 149, 223 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/styles/loading.css` | 1 | 源代码注释，不是页面文字。 |
| `web/src/styles/tokens.css` | 1 | 源代码注释，不是页面文字。 |
| `web/src/tracking/browser-guards.ts` | 109, 110 | 本地 HTTP 请求头，与服务端鉴权、账户范围或隐私协议一致。 |
| `web/src/tracking/tracert.ts` | 6, 823, 829 | 归因工具函数名；云端及统计由 M1-B 处理。 |
| `web/src/utils/accountBilling.ts` | 1, 79 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
| `web/src/utils/errorDisplay.ts` | 72, 73 | 识别旧接口报错，转换为本地化提示。 |
| `web/src/utils/errorDisplay.ts` | 359 | 源代码注释，不是页面文字。 |
| `web/src/utils/hostChrome.ts` | 6 | 源代码注释，不是页面文字。 |
| `web/src/utils/providerReadiness.ts` | 10, 110, 131, 221 | 账户、工作区或模型选择的内部 API / 类型标识，不改通道逻辑。 |
