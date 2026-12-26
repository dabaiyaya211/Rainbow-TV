# Rainbow-TV 定制清单（初版）

> 基线：OpenTV **v0.1.4**（官方提交 `26d8969d`，2026-12-18）。行号按这个版本记录，官方升级后行号可能会变，以文件和符号名为准。
> 编写：M0-A（RAI-1），2026-12-19。后续每做一项定制，都要在本清单里更新"状态"列，并写上 PR 链接。
> 原则：改动尽量**少、集中、可追踪**，能新增文件就不改官方文件，方便以后合并官方新版本（见 [UPSTREAM_SYNC.md](UPSTREAM_SYNC.md)）。

## 怎么读这份清单

- **位置**：要改的文件和行号（仓库根目录的相对路径）。
- **建议改法**：最窄的改动点。目前只是建议，具体以对应模块（M1 等）的方案为准。
- **阶段**：建议在哪个模块处理。M1 = 品牌化与去 OpenDesign 化；M0-C = 统一接口与视频验证；"Rainbow 账户" = 新增账户通道模块。
- **状态**：`未开始` / `进行中` / `已完成（PR 链接）`。

---

## 0. 已有的 Rainbow 定制（M0-A 新增，全部是新文件，没有改官方文件）

| 文件 | 用途 | 状态 |
|---|---|---|
| `docs/rainbow/README.md` | Rainbow 文档入口 | 已完成（M0-A） |
| `docs/rainbow/UPSTREAM_SYNC.md` | 怎么同步官方新版本 | 已完成（M0-A） |
| `docs/rainbow/BUILD_WINDOWS.md` | Windows 构建与运行步骤 | 已完成（M0-A） |
| `docs/rainbow/CUSTOMIZATION_LIST.md` | 本清单 | 已完成（M0-A） |
| `scripts/rainbow/build-windows.ps1` | Windows 一键构建脚本（自动准备 MSYS2/gcc） | 已完成（M0-A） |

合并时唯一改动的官方文件是 `README.md`：仓库原来的一行 `# Rainbow-TV` 被官方 README 替换了，内容与官方完全一致。

## 0.1 "Rainbow 账户"通道原型（M0-C 客户端部分，RAI-4）

说明见 [RAINBOW_ACCOUNT_CHANNEL.md](RAINBOW_ACCOUNT_CHANNEL.md)。只有设置了环境变量 `RAINBOW_API_URL` 才启用；不设置时行为与官方完全一致。

| 文件 | 类型 | 改动 | 状态 |
|---|---|---|---|
| `server/providers/rainbow-account.ts` | 新增 | 通道全部逻辑（登录令牌、模型目录、素材上传、提交/轮询/下载、恢复） | 原型完成（RAI-4） |
| `server/rainbow-recovery.ts` | 新增 | 启动后自动恢复未完成订单、存好后删除后台副本 | 原型完成（RAI-4） |
| `server/providers/opendesign.ts` | **官方文件** | +28 行：13 个入口各一行委托给 Rainbow（每行上方有 `// Rainbow` 注释）+ 1 行 import。入口：`withWorkflowAccount`、`clearOpenDesignCaches`、`getAgentLinkProfile`、`getAgentSessionIdentity`、`getOpenDesignBearer`、`getAccountStatus`、`startLogin`、`logoutOpenDesign`、`listOpenDesignModelsWithWarnings`、`listOpenDesignMediaModelsDetailed`、`recoverOpenDesignVideo`、`generateOpenDesignVideo` | 原型完成（RAI-4） |
| `server/index.ts` | **官方文件** | +4 行：import、启动和停止自动恢复（带 `// Rainbow` 注释） | 原型完成（RAI-4） |
| `server/index.ts`（兑换码入口） | **官方文件** | M4-A（RAI-32）再加一个路由 `POST /account/rainbow/redeem`（带 `// Rainbow` 注释）和 1 处 import；逻辑在 `server/providers/rainbow-account.ts` 末尾的 `redeemRainbowCode` | M4-A |
| `web/src/components/home/RainbowRedeemCard.tsx`、`rainbow-redeem.css`、`web/src/i18n/rainbow-redeem.ts` | 新增 | "兑换码充值"卡片（用量与费用页），中英文案和错误码对应 | M4-A |
| `web/src/utils/accountBilling.ts`（`formatBalance`、`formatCnyFen`）、`UsageView.tsx`、`HomeShell.tsx`、`GlobalAccountMenu.tsx` | **官方文件** | 余额有 `balanceCnyFen` 时显示人民币（¥）；`UsageView.tsx` 里加一行 `<RainbowRedeemCard />`；`NodeFrame.tsx`、`i18n/account-channel.ts` 的"余额不足"提示改为指向兑换码 | M4-A |
| `scripts/rainbow/start-rainbow-client.ps1` | 新增 | Windows 启动脚本：向 Rainbow 后台登录、隔离设置和项目目录 | 原型完成（RAI-4） |
| `scripts/rainbow/client-e2e.ts` | 新增 | 连真实 Rainbow 后台的端到端检查，生成验收记录 | 原型完成（RAI-4） |
| `tests/rainbow-account.test.ts`、`tests/fixtures/rainbow-backend.ts` | 新增 | 自动化测试 15 项 | 原型完成（RAI-4） |

### 0.2 品牌残留排查与文字 AI 网关占位（RAI-35）

详见 [BRAND_AUDIT.md](BRAND_AUDIT.md)。合并官方新版本时会冲突/需要复查的点：

| 文件 | 类型 | 改动 |
|---|---|---|
| `shared/voice-assistant.ts` | 新增 | 语音助手的显示名 RainbowMuse（一处改全局） |
| `shared/rainbow-config.ts` | Rainbow 专用 | `RAINBOW_TEXT_AI_AVAILABLE`/`textAiNotOpen()`；`rainbowizeAccountWording` 扩展了规则 |
| `server/providers/link.ts`、`server/providers/opendesign.ts`（`requireLinkProfile` 一行） | **官方文件** | 网关错误文字去品牌；Rainbow 模式下抛"内测未开放"专用错误 |
| `server/remake/adapt.ts`、`server/agents/pi-models.ts`、`web/src/components/remake/AdaptStudio.tsx`、`web/src/components/agent/AgentFeedback.tsx` | **官方文件** | 拆解/Agent 的"内测未开放"提示 |
| `web/src/api/job-poll.ts`、`web/src/utils/errorDisplay.ts` | **官方文件** | 界面显示前统一改写旧品牌字样 |
| `skills/catalog.json`、`templates/workflows/*`、`shared/interactive-templates.json` | 官方数据 | 只改显示文字；技能编号/工具名未动 |
| `tests/brand-residue.test.ts`、`tests/fixtures/brand-residue-allowlist.json`、`scripts/rainbow/brand-audit-shots.mjs` | 新增 | 自动检查（合并官方新版本后若失败，说明新增了带旧品牌的文字） |

合并官方新版本后检查：`git grep -n "Rainbow" server/providers/opendesign.ts server/index.ts` 应能找到全部委托行；然后跑 `tests/rainbow-account.test.ts`。

---

## 1. 品牌配置

**结论**：主要品牌信息集中在 **`shared/brand.json`** 一个文件，`shared/brand.ts` 是它的类型包装，约 136 个源文件通过 `BRAND` 引用。但打包身份、协议名、Logo 和界面上"OpenDesign"字样还散落在其他地方，需要分别处理。

| # | 位置 | 现状 | 建议改法 | 阶段 | 状态 |
|---|---|---|---|---|---|
| 1.1 | `shared/brand.json` | 产品名 `OpenTV`、网站 `opendesign.tv`、仓库 `nexu-io/opentv`、appId `io.opentv.desktop`、数据目录 `.opentv`、Electron 配置名 `OpenTV`、CLI 命令 `opentv`、协议 `opendesign-tv`、更新源 `releases.open-design.ai`、Sentry 前缀等全部在这里 | 改成 Rainbow 的值，然后运行 `node --experimental-strip-types scripts/brand/sync-brand.ts`，把值同步到派生文件 | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)）；署名和目录见 [PR #20](https://github.com/dabaiyaya211/Rainbow-TV/pull/20) |
| 1.2 | `scripts/brand/sync-brand.ts` | 把 brand.json 的值写入 `package.json`、`desktop/package.json`、`packages/opentv/open-design.json`、`web/public/site.webmanifest`/`robots.txt`/`sitemap.xml`、插件清单（`.claude-plugin` 等）、`desktop/build/brand.nsh` 等 | 从品牌配置生成桌面端中文描述，改完 1.1 后重新同步 | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)）；同步中文描述见 [PR #20](https://github.com/dabaiyaya211/Rainbow-TV/pull/20) |
| 1.3 | `desktop/scripts/channel.cjs`（约 37–68 行） | electron-builder 的打包身份（appId、productName、版权、安装包文件名、NSIS 快捷方式名、协议、文件关联）都从 brand.json 派生，但 `.odtv`/`.opendesign-tv.zip` 文件关联和 MIME 类型 `application/x-opendesign-tv*` 是写死的 | 文件关联决定是否保留；MIME 改为 Rainbow 名 | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)） |
| 1.4 | `desktop/electron-builder.yml` | 写死的有：`publish.url`（第 6 行，更新源）、`win.executableName: OpenTV`（107）、`win.signtoolOptions.publisherName: 上海智启心源人工智能科技有限公司`（105，签名主体）、`mac.extendInfo.CFBundleExecutable`、`linux.executableName` | 改为 Rainbow 名称和我方签名主体（签名证书需 CEO 审批） | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)） |
| 1.5 | `desktop/package.json` | `name`、`productName: OpenTV`、`author: 上海智启心源人工智能科技有限公司`、`homepage` | 改为我方公司和名称 | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)）；作者与快捷方式见 [PR #20](https://github.com/dabaiyaya211/Rainbow-TV/pull/20) |
| 1.6 | `desktop/src/main.ts:83` | Windows AppUserModelId **写死** `io.opentv.desktop`，没读 brand.json | 改为读 `BRAND.internal.appId` | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)） |
| 1.7 | `desktop/src/activation.ts:10-11`、`server/mcp/preview.ts:12` | 深链协议 `opendesign-tv://` 在正则里**写死** | 改为从 `BRAND.internal.deepLinkSchemes` 生成 | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)） |
| 1.8 | Logo：`scripts/build-brand-assets.mjs`（第 35 行起的路径常量）、`web/src/components/common/OpenTvMark.tsx`、`web/src/components/settings/SettingsCenter.tsx` "关于"页里的内联 SVG | Logo 矢量路径分在 3 处 | 换成 Rainbow Logo，然后运行 `npm run build:brand` 重新生成图标（`desktop/build/icon.png`、`web/public/*`） | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)） |
| 1.9 | 界面文字 | `web/src/i18n/` 里约 32 处写死的 "OpenDesign/OpenTV"；另外约 41 个组件文件里还有约 169 处（最多的是 `canvas/nodeModelAvailability.ts`、`settings/SettingsCenter.tsx`、`api/client.ts`、`utils/errorDisplay.ts`）；`.opendesign-tv.zip` 字样出现在导出/导入相关页面 | 统一改成引用 `BRAND.displayName`，或新增 Rainbow 文案文件后集中替换。这是改动面最大的一项，建议单独一个 PR | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)）；设置文案及路径见 [PR #20](https://github.com/dabaiyaya211/Rainbow-TV/pull/20) |
| 1.10 | `web/index.html`、`web/vite.config.ts`（`opentv:brand` 插件） | 标题和网站地址用占位符，但中英文营销文案写死 | 改文案 | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)） |
| 1.11 | 社区入口：`web/src/components/common/CommunityChat.tsx:16`（Discord 链接）、首页右上角"飞书交流群"、GitHub 星标（`server/github-stars.ts:10`、`web/src/utils/githubRepository.ts:7` 访问 `api.github.com/repos/nexu-io/opentv`） | 指向官方社区和官方仓库 | 换成我方渠道或隐藏 | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)）；首页空容器见 [PR #20](https://github.com/dabaiyaya211/Rainbow-TV/pull/20) |
| 1.12 | `README*.md`、`docs/assets/readme/badges/*opendesign*` | 官方介绍和 OpenDesign 徽标 | 仓库 README 可以改为 Rainbow 介绍；徽标不随包发行（不在安装包内） | M1 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)） |

**M1-A 维护步骤（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)）**

- 换 Logo：只替换 `shared/brand-mark.svg`（默认[光拱](m1a/preview-1.png)，备选[折带](m1a/preview-2.png)的源文件为 `m1a/ribbon.svg`）。保留正方形 viewBox，背景矩形标 `data-tile="true"` 供单色遮罩移除。运行 `npm run build:brand`，再重建前端和桌面包。关于页和 `OpenTvMark` 直接读取同一文件，勿手改派生图标。
- 改公司名：只改 `shared/brand.json` 的 `brand.maintainer`（名称）和 `brand.copyright`（完整版权行），运行 `node --experimental-strip-types scripts/brand/sync-brand.ts` 并重建。同步脚本更新桌面 author、NOTICE 首行；NSIS 读取 author 和配置版权，关于页直接读取版权。未取得证书前不设置 `publisherName`。不要改应用 ID 或数据目录。

> **M1-A 验收（历史记录，已被 RAI-14 取代，见 [M1.md](M1.md)）**：Windows 首轮已确认 `%APPDATA%\RainbowTV`、`~/.rainbowtv` 独立生成。原版 5 个文件夹时间戳存在差异，且未主动登录即显示旧账户，不能判定共存通过。见[实测记录与残留清单](m1a/README.md)。

---

## 2. OpenDesign 云端地址配置

**结论**：主要地址集中在 **`shared/api-environment.ts` 的 `API_ENDPOINTS`**（第 7–26 行），分 `prod` 和 `test` 两套。另有十几处写死的地址需要一并处理。

| # | 位置 | 现状 | 建议改法 | 阶段 |
|---|---|---|---|---|
| 2.1 | `shared/api-environment.ts:7-26` | `prod.api = amr-api.open-design.ai`（账户、媒体、计费）、`prod.link = amr-link.open-design.ai`（模型网关）、`prod.web = open-design.ai`（登录、充值页）、`prod.go = go.open-design.ai`、`prism`、`releases`、`tracert` | 指向 Rainbow 后台；不需要的项设为 `null`（代码已支持用 null 关闭，test 环境就是这么做的） | M1 / M0-C |
| 2.2 | `shared/prism-templates.ts:16,19` | `r.open-design.ai`（模板库 CMS）、`releases.open-design.ai`（模板包、技能目录） | 指向自建地址，或设为 null 关闭 | M1 |
| 2.3 | `shared/link-billing.ts:19-38`（`AMR_PROFILE_ENDPOINTS`） | 登录页地址 `web + /cloud/login`、充值地址 | 随 2.1 一起改 | Rainbow 账户 |
| 2.4 | `shared/api-environment.ts:63`（`isProductionHost`） | 用正则 `open-design.ai` 判断是否是生产地址 | 改为 Rainbow 域名 | M1 |
| 2.5 | 写死地址的其他文件：`desktop/src/updateFeed.ts:5,8`、`cli/update-check.ts:9`、`desktop/scripts/update-channel.mjs:20`、`desktop/electron-builder.yml:6`、`skills/catalog.json:6`、`server/providers/opendesign.ts:635`（`go.open-design.ai/models/`）、`shared/prism-pricing.ts:74,122,127`（客服邮箱、图标来源）、`web/src/components/billing/go-pricing.json`（95 个图标链接）、`shared/brand.json:34` | 不走 `API_ENDPOINTS` | 逐个改；其中更新相关的见第 5 节 | M1 |
| 2.6 | `shared/test-endpoints.ts`、环境变量 `OPENTV_API_ENV=test`、`OPENTV_TEST_ENDPOINTS` | 官方已支持构建"测试环境"版本，把地址换成 JSON 里给出的五个地址（不允许 open-design.ai） | M0-C 最终**没有用**这个办法（它要求我方后台模仿 AMR 接口）；改为 `RAINBOW_API_URL`，见 0.1 节 | M0-C |
| 2.7 | `server/signed-config/store.ts:136`、`desktop/config/runtime-config-roots.json` | 打包版每 2 分钟从 `releases.open-design.ai/opentv/desktop/config/<channel>.json` 拉取 OpenDesign 签名的远程开关（功能开关、紧急关闭开关、最低版本） | 把两个公钥设为 `null` 就会关闭（`docs/runtime-config.md` 有说明）；以后需要远程开关时，用我方密钥和地址 | M1 |

---

## 3. 官方账户通道（"Rainbow 账户"通道的参考实现）

**结论**：OpenDesign 账户不是可插拔的适配器，而是一个大模块 **`server/providers/opendesign.ts`**（3744 行），另外在约 52 个文件里有 `kind === 'opendesign-account'` 分支。视频排队、恢复和计费展示**只有这个通道有**，自带密钥（BYOK）的通道都没有。

### 3.1 关键位置（服务端）

| 功能 | 位置 |
|---|---|
| 登录状态、登录/登出 | `server/providers/opendesign.ts`：`getAccountStatus`（约 1144 行）、`startLogin`（1359，启动 vela 登录）、`cancelPendingLogin`（1341）、`logoutOpenDesign`（1569）；凭证在 `server/providers/desktop-account.ts`（加密保存在 `~/.opentv/<env>/desktop-account/`）、`desktop-secrets.ts`（通过 Electron safeStorage 加密） |
| 工作区、余额、计费 | `opendesign.ts`：`getAccountBalanceUsd`（1059）、`readAvailableBalance`（1019）、`/workspaces/{id}/billing/snapshot`（709）、`fetchOpenDesignJson`（654） |
| 模型列表、价格预估 | `listOpenDesignModels`（2246，`/api/v1/media/models`）、价格预估 `/api/v1/media/pricing/estimate`（2290） |
| **视频提交、排队、轮询** | `generateOpenDesignVideo`（3220）：先进入排队（`acquire`，3278），然后 `POST /api/v1/media/videos/tasks`（3418），再轮询 `/videos/tasks/{id}`（3486），最后回调 pending/failed/succeeded 回执（3497–3538） |
| 排队器 | `server/providers/opendesign-video-queue.ts`：内存排队，默认并发 3（1–4），处理 429 和 Retry-After；**不持久化** |
| **视频恢复** | `recoverOpenDesignVideo`（3164）；`server/providers/media-recovery.ts`；订单回执保存在项目 `project.json` 的 `videoOrders` 里（`server/projects/store.ts` `addProjectCost`）；`server/workflows/executor.ts` 的 `recordVideoOrder`/`recoverVideoOrder`/`restoreVideoOrder`（2063–2092）。**没有启动时自动恢复**，由界面触发（`VideoNode.tsx`、`CanvasSubBar.tsx`、`AdaptProductionStage.tsx`） |
| 图片、音频、文字 | 图片（2886）、音频（3573）、文字走 Link 网关（3704，`server/providers/link.ts`） |
| 对外接口（路由） | `server/index.ts`：`/account/status`（2491）、`/account/balance`、`/account/login`、`/account/login/cancel`、`/account/logout`、`/account/workspace`、`/projects/:id/video-orders/:orderId/recover`（1573）、`/billing/*`（3575 起，受远程开关 `pricingPageEnabled` 控制）、`/pricing/go`、`/pricing/config` |
| 充值 | `server/recharge.ts`（创建 `/api/v1/auth/intents` 意图，然后打开浏览器去 `loginUrl?intentId=`）、`server/recharge-wallet.ts` |
| 价格页 | `server/pricing-client.ts`，使用 **`@powerformer/prism-client`（UNLICENSED，私有包）** |
| 统一调度 | `server/providers/store.ts` 的 `ProviderService`：`getAccountStatus`（1183，`mode` = opendesign / byok / hybrid）、`startAccountLogin`（1260）、`recoverVideo`（2994）、`generateVideo` 里的 opendesign-account 分支（3088–3145） |

### 3.2 关键位置（界面）

- **`web/src/platform/capabilities.ts`（18–36 行）**：账户、计费、模型、登录的能力接口，是界面侧最干净的接入点。
- `web/src/store/useAppStore.ts`：`accountStatus`、`loginOpenDesign`、`logoutOpenDesign`、`refreshAccount`。
- 组件：`chrome/LoginNotice.tsx`、`chrome/GlobalAccountMenu.tsx`、`common/HostedBillingSummary.tsx`、`billing/Billing.tsx`（充值）、`modals/PricingModal.tsx`、`pages/PricingPage.tsx`、`home/UsageView.tsx`。
- 文案：`web/src/i18n/membership.ts`、`pricing.ts`、`video-orders.ts`。

### 3.3 BYOK（自带密钥）通道作为对照

- 类型：`shared/types.ts` 里的 `ProviderKind`（585–592）、`AccountStatus`（751，字段按 OpenDesign 设计）。
- 适配器只是普通函数，没有统一接口：`server/providers/fal.ts`、`wavespeed.ts`、`atlascloud.ts`、`compatible.ts`（OpenAI 兼容、火山方舟）、`local-video.ts`。
- 注册与分发都在 `server/providers/store.ts`：`buildDefaultProviders`（594）、`generateVideo`（2998）等，每种通道都有若干 `if (kind === …)` 分支。

### 3.4 "Rainbow 账户"通道建议路线

> **M0-C 原型实际采用的做法（RAI-4）**：介于路线 A 和 B 之间——仍沿用 `opendesign-account` 类型名（界面、排队、订单恢复全部复用），但**不要求后台模仿 AMR 接口**；客户端在 `opendesign.ts` 的入口处把请求转给新文件 `rainbow-account.ts`，由它按《Rainbow 统一接口 v1》调用我方后台。见 0.1 节。正式版是否保留这个做法，由 Rainbow 账户模块定方案。

- **路线 A（改动最小，推荐先评估）**：我方后台提供和 AMR 同形的接口（`/api/v1/me`、`/workspaces`、`/billing/summary`、`/api/v1/media/*/tasks`、`/api/v1/media/models`、`/api/v1/auth/intents`，以及 Link 网关的 `/v1/models`）。客户端只需三处改动：
  1. 把 `API_ENDPOINTS`/`AMR_PROFILE_ENDPOINTS` 指向我方；
  2. 替换 `opendesign.ts` 里通过 vela 登录、登出、whoami 的那一段（约 790–1600 行），改为我方登录方式；
  3. 内部仍沿用 `opendesign-account` 这个类型名。
  这样排队、恢复、计费展示全部可以复用。
- **路线 B**：新增一种 provider kind（例如 `rainbow-account`）。要改约 52 个文件，以后合并官方版本的冲突会多很多，不推荐。
- 无论哪条路线，**上游模型密钥都只放在我方后台**，客户端只保存用户登录我方后台得到的令牌（沿用 `desktop-account.ts` 加 safeStorage 的加密存储）。

---

## 4. 私有登录程序（vela）

> **状态（RAI-18，2026-12-21）：4.1–4.6 已全部处理，见第 11 节。**

**结论**：`@powerformer/vela-cli` 0.1.14 是 OpenDesign 的**私有（UNLICENSED）**原生程序，安装包会把它打进 `resources/app-server/connector/vela.exe`。它只用来登录、登出、whoami 和查版本。发行版必须移除。

| # | 位置 | 说明 | 建议改法 | 阶段 |
|---|---|---|---|---|
| 4.1 | `package.json`（依赖 `@powerformer/vela-cli: 0.1.14`）、`package-lock.json` | 根依赖，附带 5 个平台包 | 移除依赖 | M1 |
| 4.2 | `desktop/scripts/check-vela.mjs`、`desktop/package.json` 的 `prebuild` | 构建前强制检查，缺了就构建失败 | 删除检查或改为可选 | M1 |
| 4.3 | `desktop/scripts/build.mjs:16, 217-220` | 把 vela 复制到 `.stage/connector/` | 删除复制 | M1 |
| 4.4 | `desktop/electron-builder.yml:83`、`desktop/scripts/sign-windows.mjs:72`、`scripts/windows-signing/Verify-Installer.ps1:60`、`desktop/scripts/licenses.mjs:85-95`（UNLICENSED 白名单）、`NOTICE` 第 3 节 | 签名、校验、许可证白名单 | 同步删除 | M1 |
| 4.5 | `server/providers/opendesign.ts`：`resolveVelaBinary`（797–810）、`buildVelaEnv`（818–833）；调用点 1004（whoami）、1039（billing summary）、1088（--version）、1417/1445（login）、1587/1596（logout）；`server/providers/vela-login.ts`、`vela-profile.ts` | **所有调用都在这一个文件里** | 由"Rainbow 账户"登录替换（见 3.4）。M0-C 原型在 Rainbow 模式下已不调用 vela（登录状态、登录、退出都走 Rainbow），但 vela 仍在安装包里，删除属于 M1 | Rainbow 账户；非生产隔离目录见 [PR #20](https://github.com/dabaiyaya211/Rainbow-TV/pull/20) |
| 4.6 | 去掉后的影响 | 构建前检查失败；运行时无法新登录（`vela_binary_missing`）；余额不显示；界面 `LoginNotice.tsx`、MCP 工具 `server/mcp/account.ts` 会提示"安装 vela" | 和 4.5 一起做，不能只删不替换 | M1 + Rainbow 账户 |

---

## 5. 统计、错误报告、自动更新

**M8-A（RAI-31）**：新增独立的 `services/ops/`，仅按北京时间、版本、固定类别计数。[本机演示与部署](M8.md)。M8-B 已加入中文首次同意、拒绝、撤回和白名单上报；旧 Tracert 不接 Rainbow 自建服务。M8-C 与上报共用 `shared/rainbow-ops.ts` 本机构建地址，实装须独立取证。

| # | 功能 | 位置 | 现状 | 建议改法 | 阶段 |
|---|---|---|---|---|---|
| 5.1 | 使用统计（Tracert） | Rainbow 发布配置将 `API_ENDPOINTS.prod.tracert` 设为 `null`；上游 SDK 与埋点代码仍保留给非 Rainbow 模式 | Rainbow 发布不连官方 Tracert | 不为 Rainbow 构建注入 Tracert 地址。匿名自建分类只向用户本机服务发送，并需首次明确同意；设置可撤回 | M8-B |
| 5.2 | 错误/崩溃上报（Sentry） | `desktop/src/sentry.ts`（上游 Sentry 客户端）、`desktop/src/observability.ts`；发行构建在 `desktop/scripts/build.mjs` 锁空 DSN 并关闭原生 minidump 上传 | Rainbow 发行构建不连 Sentry，不发原始崩溃转储；获同意后只报 M8 允许的分类及版本 | 不向 Rainbow 发行包注入第三方 DSN 或原生上传开关。部署指引见 [M8](M8.md) | M8-B |
| 5.3 | 自动更新 | `desktop/src/updateFeed.ts`、`desktop/scripts/update-channel.mjs`、`scripts/rainbow/update-feed.mjs`、`services/ops/updates.ts` | 普通包默认关闭，Rainbow CLI 跳过检查；`build-windows.ps1 -LocalUpdateTest` 使用本机测试源、独立缓存与预置下一包指纹；手动下载地址按发布通道生成 | [验收与证书步骤](M8.md)，仅限未签名本机单跳演练 | M8-C（RAI-38，[PR #35](https://github.com/dabaiyaya211/Rainbow-TV/pull/35)） |
| 5.4 | 远程签名配置 | 见 2.7 | 打包版默认拉取 | 公钥设为 null | M1 |
| 5.5 | 在线技能目录 | `shared/skill-catalog.ts:6-8`、`server/skills/store.ts:473-484` | 打包版默认从 `releases.open-design.ai` 拉取；`endpoints.releases` 为 null 时改用内置 `skills/` | 随 2.1/2.2 设 null | M1 |
| 5.6 | 在线模板库 | `server/projects/prism-templates.ts`（`resolvePrismMode` 第 80 行默认 `prod`） | 首页"精选模板"（实测显示 139 个）来自 OpenDesign CMS | 设 `OPENTV_PRISM_ENV=off` 或默认改为 off；`endpoints.prism` 设为 null 前要检查第 314 行的空值处理 | M1 |
| 5.7 | 账户请求里的追踪头 | `server/providers/amr-request.ts`（`X-AMR-Client-Source: opentv`、`traceparent`） | 发往 AMR | 随"Rainbow 账户"通道改为我方需要的头 | Rainbow 账户 |
| 5.8 | 官方 GitHub Actions | `.github/workflows/`（17 个工作流，部分使用官方专用的 `blacksmith-*` 机器、R2、飞书等密钥） | 合入后会在本仓库触发；大多数带 `github.repository` 判断或缺密钥，不会真正发布，但可能出现失败或一直排队的检查 | 决定是关闭 Actions、删掉官方工作流，还是新建 Rainbow 自己的 CI（建议 M1 新建 `rainbow-*.yml`，官方工作流保留不动或整体禁用） | M1 |

---

## 6. 本地命令行工具（CLI）调用机制

**结论**：OpenTV 会在用户电脑上查找并启动本地命令行工具。新增"即梦官方 CLI 登录入口"可以参照 vela 的模式。

| 类别 | 位置 |
|---|---|
| AI 编程助手注册表 | `server/agents/discovery.ts:45` 的 `BUILTIN_LOCAL_AGENTS`（约 29 个：claude、codex、gemini、qwen、kimi、cursor-agent、trae-cli 等），字段包括 `bin`、`loginArgs`、`loginHint`；查找 `resolveCliBinary`（529），探测 `spawnProbe`（566），发现 `discoverLocalAgents`（2209，结果缓存 24 小时） |
| 启动适配器 | `server/agents/adapters.ts`（Codex、Claude、ACP 通用、Pi、通用命令行 `runCliFallbackAdapter` 第 2287 行等）；分发在 `server/agents/runtime.ts:3977` `runLocalCliTurn` |
| PATH 查找 | `server/executables.ts`（只接受绝对路径）、`server/toolchain.ts:71`（加上 nvm、scoop、winget 等常见目录）；每个工具都可以用 `<名称>_BIN` 环境变量覆盖 |
| Windows .cmd/.bat 处理 | `server/agents/invocation.ts` |
| 其他工具 | ffmpeg：`server/media/ffmpeg.ts:208`（优先用安装包内置的）；yt-dlp：`server/remake/url-ingest.ts:70`（只从 PATH 查找）；本地视频模型 H3：`server/providers/h3-*.ts`（会从 huggingface/GitHub 下载） |
| "在 CLI 里用 OpenTV 模型"改写器 | `server/agent-models/adapters/index.ts`：会**改写用户本机 codex/claude 等工具的配置文件**，把请求转到 `amr-link.open-design.ai` |
| 安全控制 | `server/agents/environment.ts`（清理传给子进程的环境变量）、`server/local-auth.ts`（会话令牌）、`server/request-guard.ts`（只允许本机访问）、`server/agents/turn-guard.ts` |
| 自定义 CLI | `server/providers/store.ts:135` `CustomAgentConfig`，用户可以自己添加 |

**建议**：
- 即梦 CLI 如果是"生成视频的工具"，可参照 vela 的模式，在 `server/providers/` 下新增一个文件（负责查找、登录、环境三个函数），并在 `store.ts` 里注册。
- 如果是"对话型 agent"，则在 `BUILTIN_LOCAL_AGENTS` 里加一条，并复用 `runCliFallbackAdapter`。
- 上表中"在 CLI 里用 OpenTV 模型"改写器的目标地址要改为我方网关，否则不要开放。

阶段：即梦 CLI 模块 / M1。

---

## 7. 内置模板与示例素材（版权待核对）

| # | 内容 | 是否进安装包 | 版权情况 | 建议 | 状态 |
|---|---|---|---|---|---|
| 7.1 | 在线模板库（官方 README 称 194 个，界面显示 139 个） | 否，运行时从 `r.open-design.ai` 下载 | `docs/TEMPLATE_CREDITS.md` 明确写着：**版权归原作者，不属于 Apache-2.0**；其中 14 部短剧"待署名"，7 个 YouTube 频道是转载 | 发行版关闭在线模板库（5.6），**不得镜像**；以后用自有或已获授权的模板 | ⚠️ 版权待核对 |
| 7.2 | `examples/comic-drama-cyber-changan/`、`examples/short-drama-neon-rain/` | **会进安装包**：两段 `final.mp4` 和 `thumb-1.webp`（见 `desktop/scripts/package-resources.json`，供 `server/example-previews.ts` 使用） | 用第三方模型生成，作者和授权都没写明 | 发行前从 `package-resources.json` 中移除，或换成我方素材 | ⚠️ 版权待核对 |
| 7.3 | `templates/workflows/`（4 个 `template.json`，标注作者 OpenTV）和 `server/projects/templates.ts:27` 的 4 个内置工作流模板 | 后者会进安装包（代码） | 只是流程定义，属于 Apache-2.0 代码 | 可以保留，改品牌文案 | 低风险 |
| 7.4 | `web/public/covers/*.jpg`（8 张）、`web/public/stills/*` | **会进安装包**（前端资源） | `docs/assets/readme/stills/README.md` 说是 GPT Image 生成的，但没覆盖到全部 8 张封面 | 换成我方素材，或逐张确认后保留 | ⚠️ 版权待核对 |
| 7.5 | `web/public/model-icons/*.svg`（可灵、OpenAI、Seedance 等厂商 Logo） | 会进安装包 | 第三方商标 | 按商标使用规范保留或替换为文字 | ⚠️ 商标待核对 |
| 7.6 | `examples/last-ferry/`、`examples/sets/` | 否 | 自称原创，但没写授权 | 不随包发行；仓库内保留 | 低风险 |
| 7.7 | `docs/assets/`（截图、README 图片、OpenDesign 徽标、第三方 Logo） | 否 | 含 OpenDesign 品牌 | 不随包发行；仓库 README 改版时替换 | M1 |
| 7.8 | 私有依赖 `@powerformer/prism-client` 1.0.1、`@powerformer/vela-cli` 0.1.14 | 会进安装包 | **UNLICENSED**；`desktop/scripts/licenses.mjs:85-95` 把它们写进了白名单 | 两个都移除（见 3、4 节），并从白名单删掉 | ✅ 已移除（RAI-18，见第 11 节） |
| 7.9 | FFmpeg 8.1.4 + OpenH264 2.7.0 + zlib 1.4（从源码构建，LGPL 2.1+） | 会进安装包（`resources/app-server/media`，自带源码和许可证） | 官方文档提醒：发布前要评估 H.264/AAC 专利许可，并提供源码获取方式 | 保留 `MEDIA.txt`、`SOURCES.txt`、`sources/`；专利问题发布前请 CEO 确认 | ⚠️ 发布前确认 |
| 7.10 | `LICENSE`、`NOTICE`、`THIRD_PARTY_LICENSES` | 会进安装包 | Apache-2.0 要求保留 | **必须保留**；NOTICE 里加上 Rainbow 的修改声明，删掉 vela/prism 相关段落 | 已完成（[PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)） |

---

## 8. 后续合并官方版本时要特别留意的"热点文件"

这些文件我方一定会改、官方也经常改，合并时最容易冲突，合并后要逐项复查：

`shared/brand.json`、`shared/api-environment.ts`、`shared/prism-templates.ts`、`shared/tracking-config.json`、`desktop/electron-builder.yml`、`desktop/package.json`、`desktop/scripts/build.mjs`、`desktop/src/main.ts`、`desktop/src/updateFeed.ts`、`server/providers/opendesign.ts`、`server/providers/store.ts`、`package.json`/`package-lock.json`、`web/src/i18n/*`。

查看官方在这些文件上改了什么：

```sh
git diff v0.1.4 <新版本标签> -- shared/brand.json shared/api-environment.ts desktop/electron-builder.yml server/providers/opendesign.ts
```

---

## 9. 阶段 1（M1-B，RAI-13）：去 OpenDesign 化 + Rainbow 登录

> 编写：客户端工程师，2026-12-21。逐项对应上面第 2、4、5、6、7 节的编号。PR：**PR-A** = 断开官方服务 + 登录界面 + 隐藏第三方入口 + CI；**PR-B** = 移除 vela 与 prism-client。链接见任务 RAI-13（合并后补）。
> 集中开关都在一个新文件 **`shared/rainbow-config.ts`**：后台地址 `RAINBOW_DEFAULT_API_URL`、Rainbow 模式 `rainbowModeEnabled()`、第三方密钥入口 `SHOW_THIRD_PARTY_KEY_ENTRIES`、在线支付 `SHOW_ONLINE_BILLING`、官方社区入口 `showOfficialCommunityEntries()`。
> `RAINBOW_MODE=off`（只在开发检出里有效，打包版构建时写死为开）能恢复官方行为：官方自动化测试用它跑（`tests/rainbow-test-mode.mjs`），合并官方新版本后可以用来对照。

| 清单编号 | 改了什么 | 位置 | 状态 |
|---|---|---|---|
| 2.1 | prod 的 api/link/web/go 换成永不解析的 `https://disabled.invalid`；prism / releases / tracert 为 `null`（Rainbow 模式下） | `shared/api-environment.ts` | 已完成（PR-A） |
| 2.2 | 模板库地址不再进入 prod 配置；`resolvePrismMode` 在没有地址时关闭在线模板库（不镜像官方模板） | `server/projects/prism-templates.ts` | 已完成（PR-A） |
| 2.3 | 登录页/充值页地址随 2.1 失效；Rainbow 模式下不走 | `shared/link-billing.ts`（未改，随 2.1） | 已完成（PR-A） |
| 2.4 | `isProductionHost`：Rainbow 模式下不信任任何官方域名（有了 Rainbow 域名再填） | `shared/api-environment.ts` | 已完成（PR-A） |
| 2.5 | 更新源、`skills/catalog.json`、`go.open-design.ai` 等写死地址：更新通道默认 `none`（不连）；CLI 更新检查在 Rainbow 模式下跳过；其余在 Rainbow 模式下不可达，由网络检查证明 | `cli/update-check.ts` 等 | 已完成（PR-A）；网络检查见 `docs/rainbow/M1B-network-check.md` |
| 2.7 | 远程签名配置两个公钥设为 `null`（不再拉取远程开关） | `desktop/config/runtime-config-roots.json` | 已完成（PR-A） |
| 3.x | Rainbow 成为发行版默认；登录页；令牌加密保存；401 回到登录页；退出 | `server/providers/rainbow-account.ts`、`rainbow-session.ts`（新增）、`server/index.ts`（+1 路由 +1 import）、`web/src/components/chrome/RainbowLoginPage.tsx`（新增）、`web/src/layouts/RootLayout.tsx`（外面包一层门） | 已完成（PR-A） |
| 4.1–4.6 | 移除 vela：依赖、构建前检查、打包复制、签名/校验/许可证白名单、NOTICE、界面提示 | 见 PR-B | PR-B |
| 5.1 | 统计：`API_ENDPOINTS.prod.tracert = null`（Rainbow 模式下），所有端一起关闭并锁定开关 | `shared/api-environment.ts` | 已完成（PR-A） |
| 5.2 | Sentry：构建不注入 DSN；删除 `desktop-release.yml` 里的 sentry-cli 步骤和 `desktop-candidate.yml` 里的两个 DSN 变量 | `.github/workflows/` | 已完成（PR-A） |
| 5.3 | 自动更新：`OPENTV_UPDATE_CHANNEL` 默认 `none`，保持不变；CLI 检查关闭（见 2.5） | — | 已完成（PR-A） |
| 5.4 | 同 2.7 | — | 已完成（PR-A） |
| 5.5 | 技能目录：`hostedSkillsCatalogEnabled` 默认 `false`，`releases = null`，改用内置 `skills/` | `shared/runtime-config.ts` | 已完成（PR-A） |
| 5.6 | 在线模板库关闭（见 2.2） | — | 已完成（PR-A） |
| 5.8 | 官方 17 个工作流在仓库 Actions 设置里**手动停用**（文件原样保留）；新增 `rainbow-ci.yml`（类型检查 + `npm test`） | `.github/workflows/rainbow-ci.yml` | 已完成（PR-A） |
| 6 | "在 CLI 里用 OpenTV 模型"改写器：Rainbow 模式下强制关闭 | `server/agent-models/service.ts` | 已完成（PR-A） |
| 1.11 | GitHub 星标、Discord / 飞书入口隐藏，星标不再访问 `api.github.com` | `ProjectTabBar.tsx`、`CommunityChat.tsx`、`githubRepository.ts`、`server/github-stars.ts` | 已完成（PR-A） |
| 7.1 | 在线模板库关闭，不镜像 | 同 2.2 | 已完成（PR-A） |
| 7.2 | 两段示例 `final.mp4` 和缩略图移出安装包 | `desktop/electron-builder.yml`、`desktop/scripts/package-resources.json` | 已完成（PR-A） |
| 7.4 | `web/public/covers/*.jpg`、`stills/*.webp` 换成中性占位图 | `web/public/` | 已完成（PR-A） |
| 7.5 | `web/public/model-icons/` 删除（只有价格页用，价格页已隐藏） | — | 已完成（PR-A） |
| 7.8 | `@powerformer/prism-client`、`@powerformer/vela-cli` 移除 | 见第 11 节 | 已完成（RAI-18） |
| — | 隐藏第三方密钥入口（设置里的"模型供应商"、引导弹窗里的"自带 Key"）；价格页/充值入口隐藏（`pricingPageEnabled` 默认值） | `SettingsNavRail.tsx`、`SettingsCenter.tsx`、`ProviderSetupModal.tsx`、`useAppStore.ts`、`shared/runtime-config.ts` | 已完成（PR-A） |

合并官方新版本后检查：`git grep -n "rainbow-config" -- . ':!docs'` 列出所有接入点；跑 `RAINBOW_MODE=off npm test`（官方行为）和 `node --experimental-strip-types --test tests/rainbow-*.test.ts`（Rainbow 行为）。

## 10. 阶段 1（M1-B2，RAI-17）：首次启动阻断旧账户/旧凭据，隐藏上游促销入口

> 编写：客户端工程师，2026-12-21。PR：https://github.com/dabaiyaya211/Rainbow-TV/pull/15。自动测试：`tests/rainbow-legacy-block.test.ts`（用**合成的**旧凭据 + 本地模拟后台，不读写任何真实凭据）。
> 新增开关（都在 `shared/rainbow-config.ts`）：`showUpstreamPromoEntries()`、`accountChannelLabel()`、`rainbowizeAccountWording()`、`isBlockedUpstreamUrl()`。`RAINBOW_MODE=off` 时全部恢复官方行为。

| 位置 | 改了什么 | 状态 |
|---|---|---|
| `server/providers/opendesign.ts` `resolveActiveCredentials` | Rainbow 模式下直接返回"没有账户"：不再读取 `~/.amr`、`AMR_HOME`、共享的 OpenDesign 凭据目录、desktop-account（含加密缓存）。这是读取旧凭据的唯一入口，一处挡住所有路径 | 已完成 |
| `server/providers/link.ts` `amrFetch` | 旧账户传输层最后一道防线：Rainbow 模式下，访问 `*.open-design.ai`、`opendesign.tv`、`tracert-analytics.com`、Sentry、`api.github.com/repos/nexu-io/*` 一律拒绝（含重定向） | 已完成 |
| `server/providers/store.ts`（`loadInternalProviders`） | Rainbow 模式下，旧配置里的"OpenDesign"账户条目显示为"Rainbow"（说明文字也换成 Rainbow 账户），并且保持启用；旧配置里缓存的自带密钥供应商仍然是关闭的。注意：这是同一个内部通道（`opendesign-account`），不是把旧供应商改名 | 已完成 |
| `shared/account-models.ts` | "当前 OpenDesign 账号没有……模型"一类提示，在 Rainbow 模式下改为"Rainbow 账户" | 已完成 |
| `web/src/components/home/HomeShell.tsx`、`web/src/router/index.tsx` | 侧栏和路由隐藏"学院""挑战赛"（直接输入地址也是"找不到页面"）；账户小卡片不再写"OpenDesign Cloud" | 已完成 |
| `web/src/components/chrome/ProjectTabBar.tsx` | 促销横幅在 Rainbow 模式下明确关闭（原来只靠价格开关间接关闭） | 已完成 |
| `UsageView.tsx`、`OpenSkydiveSettingsSection.tsx`、`ProviderSetupModal.tsx`、`ModelManagerPanel.tsx` | 界面上"OpenDesign Cloud / 云端账号"字样在 Rainbow 模式下换成 Rainbow | 已完成 |
| `web/src/i18n/zh.ts`、`en.ts` 里剩余的 "OpenDesign" 字样 | 属于 M1-A/M1-C 的全局文案替换，这个 PR 不动（避免和 PR #11 冲突） | 未做（归 M1-C 验收时逐页核对） |

**RAI-19 第一轮复核后追加（同一个 PR #15）**

| 位置 | 改了什么 | 状态 |
|---|---|---|
| `OpenSkydiveSettingsSection.tsx` | Rainbow 模式下隐藏"配置供应商 / API Key"和"自有 API Key"整行；账户行说明改为 Rainbow 账户的说法，不再提 DeepSeek/Gemini/GPT/Claude 同步 | 已完成 |
| `NodeParamDock.tsx`、`nodeModelAvailability.ts`、`shared/rainbow-config.ts` | 画布"没有可用模型"提示不再带"配置自带 Key"按钮，文案经 `rainbowizeAccountWording` 去掉 OpenDesign 和"自带 Key" | 已完成 |
| `/api/providers` 里的"OpenDesign"官方供应商 | 该条目是 Rainbow 通道的内部载体，Rainbow 模式下名称/说明显示为 Rainbow（RAI-19 测的是 #15 之前的包，需重测确认） | 已完成，待复测 |
| 画布点"上传"弹"网络连接异常" | 未复现、未改：需要 RAI-19 提供复现步骤和日志，怀疑是没有可用图片模型时错误被通用网络文案覆盖 | 未做 |

## 11. 阶段 1（M1-B3，RAI-18）：移除 vela 私有登录程序和 prism-client，价格页/充值入口隐藏

> 编写：客户端工程师，2026-12-21。PR：https://github.com/dabaiyaya211/Rainbow-TV/pull/18。自动测试：`tests/rainbow-no-private-deps.test.ts`（4 项）。
> **检查命令**（任何构建产物都可以查）：`bash scripts/rainbow/check-no-private-deps.sh desktop/.stage desktop/dist web/dist`；Windows 安装包解包后的目录（如 `win-unpacked`）也能作为参数。退出码 0 = 找不到；脚本检查：依赖清单、源码引用、`node_modules`、产物里名字叫 vela / prism-client 的文件、`app-server/connector` 目录、以及文件内容里的包名。

| 清单编号 | 改了什么 | 位置 | 状态 |
|---|---|---|---|
| 4.1 | 根依赖里删掉 `@powerformer/vela-cli`（连同 5 个平台包）和 `@powerformer/prism-client`，`package-lock.json` 同步（只删不加） | `package.json`、`package-lock.json` | 已完成 |
| 4.2 | 构建前强制检查删除 | `desktop/scripts/check-vela.mjs`（已删）、`desktop/package.json` 的 `prebuild` | 已完成 |
| 4.3 | 不再复制 vela 到 `.stage/connector/`；安装包里没有 `app-server/connector` 目录 | `desktop/scripts/build.mjs` | 已完成 |
| 4.4 | macOS 签名列表、Windows 签名放行名单、安装后校验、CI 校验里的 vela 全部去掉；许可证白名单整段删除——今后任何 `UNLICENSED` 依赖都会让构建失败；`NOTICE` 第 3 节（vela 声明）删除并重新编号 | `desktop/electron-builder.yml`、`desktop/scripts/sign-windows.mjs`、`scripts/windows-signing/Verify-Installer.ps1`、`.github/workflows/desktop-candidate.yml`、`desktop/scripts/licenses.mjs`、`NOTICE` | 已完成 |
| 4.5 | `resolveVelaBinary()`：Rainbow 模式（所有发行版）永远返回"没有"，所以任何 vela 调用都不可达；不再查找安装包里的 `connector/` 和 `node_modules/.bin/vela`。仅开发检出且 `RAINBOW_MODE=off` 时还能用环境变量/PATH 指向自己装的程序（给官方测试的模拟程序用）。`vela-login.ts`、`vela-profile.ts` 是我们仓库里的纯逻辑文件，不含私有程序，保留 | `server/providers/opendesign.ts` | 已完成（不可达） |
| 4.6 | 界面和 MCP 工具里不再出现"安装 vela / @powerformer/vela-cli"：登录提示、MCP 账户工具的报错、设置里的"vela CLI 版本"徽标、模型管理里的 "vela CLI: Not detected" 都改成中性说法或删除 | `LoginNotice.tsx`、`server/mcp/account.ts`、`SettingsCenter.tsx`、`ModelManagerPanel.tsx`、`server/providers/store.ts`（说明文字） | 已完成 |
| 7.8 / 3.1 | 价格页的 `@powerformer/prism-client` 移除：`server/pricing-client.ts` 改成不发任何请求的替身，`go-pricing.ts`/`pricing-cms.ts` 自动退回内置默认值；构建脚本里对 SDK 地址的替换插件删除 | `server/pricing-client.ts`、`desktop/scripts/build.mjs` | 已完成 |
| 3.1 价格页/充值 | 价格页、定价弹窗、"查看会员方案"等入口在 RAI-13 已由 `pricingPageEnabled` 关闭；本任务补上余额不足时的两处"充值"入口：画布节点的"充值 / 升级""升级 Plus"按钮和对话里的"充值或升级套餐"链接，Rainbow 模式下改为文字"余额不足，请联系客服充值" | `NodeFrame.tsx`、`BillingNotice.tsx` | 已完成 |

**测试改动**：`tests/go-pricing.test.ts`、`tests/pricing-cms.test.ts` 里测 SDK 远程取价的用例改成"只用内置默认值、零网络请求"；`tests/supply-chain.test.ts` 的 SBOM 用例不再拿 vela 平台包当例子，改成断言私有包不在 SBOM 里；`tests/mcp-agent.test.ts` 的账户报错断言去掉 vela 字样；`desktop/scripts/*.test.mjs` 的签名文件列表和许可证断言去掉 vela/prism。
**构建产物里还会看到的字样**：`opentv-vela`（内部模型来源编号）、`x-vela-workspace-id`（发给模型网关的请求头名）、`vela_binary_missing`（内部错误代码）、`velaHome`（目录变量名）、`resolveVelaBinary` 里的文件名 `vela.exe`——都只是名字或不可达代码，不是私有程序；检查脚本查的是包名和文件。`skills/opentv-cli/SKILL.md` 里仍有一句"vela login"介绍文字，因其内容哈希写在技能目录 `skills/catalog.json` 里，改它要重签目录，留到后续。

## 12. 阶段 1（M1-D，RAI-15）：Windows 发布清单

保留 `scripts/rainbow/build-windows.ps1` 的打包后步骤、`release-manifest.mjs`、`site/download/render.mjs` 及 `shared/brand.json` 的 `download` 配置。升级时核对安装包命名、签名状态和二次校验，见 [发布流程](RELEASE.md) 与 `tests/rainbow-release.test.ts`。

## 13. 阶段 1 整体验收（M1-C，RAI-14）：M1 项逐项确认

> 验收人：测试与打包工程师。测的是 `main` `7de007e2` 打出的未签名安装包，结果和截图见 [M1.md](M1.md)、[`qa-evidence/RAI-14/`](qa-evidence/RAI-14/README.md)。"确认"指在**安装包里**核对过，不只是看代码。

| 清单编号 | 确认结果 | PR / 依据 | 没做完的写明原因和归属 |
|---|---|---|---|
| 1.1、1.2 品牌配置与同步 | ✅ 安装包产品名、公司名、版本信息、卸载项全部是 RainbowTV / Rainbow Ai | [PR #11](https://github.com/dabaiyaya211/Rainbow-TV/pull/11)、[#20](https://github.com/dabaiyaya211/Rainbow-TV/pull/20) | 公司法定名称待老板提供，只改 `shared/brand.json` |
| 1.3 文件关联/MIME | ✅ 协议注册只有 `rainbowtv`，没有 `opendesign-tv` | PR #11 | — |
| 1.4 electron-builder | ✅ 可执行文件 `RainbowTV.exe`；更新地址是永不解析的 `rainbowtv.invalid`；未设置签名主体 | PR #11 | 签名主体等证书办好（M5，蝴蝶；需 CEO 批准花钱） |
| 1.5、1.6 package.json、AppUserModelId | ✅ 任务栏图标、窗口标题是 RainbowTV；与官方同时运行互不干扰 | PR #11、#20 | — |
| 1.7 深链协议 | ✅ 代码里已没有写死的 `opendesign-tv` | PR #11 | — |
| 1.8 Logo | ✅ 安装程序标题栏、exe、任务栏、登录页、关于页 | PR #11 | 安装程序左侧大图仍是通用图案，归 M5 发行（蝴蝶） |
| 1.9 界面文字 | ⚠️ **部分完成**：主界面、设置已是 RainbowTV；技能目录、互动影游样片里还有 OpenTV 字样 | PR #11、#20 | `skills/catalog.json`、`shared/interactive-templates.json`；归蝴蝶（品牌）+ 客户端工程师（CLI/MCP 名称），待 CEO 定对外名称 |
| 1.10 web/index.html | ✅ | PR #11 | — |
| 1.11 社区入口、GitHub 星标 | ✅ 隐藏，没有访问 `api.github.com` | PR #11、#20 | — |
| 1.12 README | ✅ 仓库 README 已改；`docs/assets/readme/badges` 里的官方徽标不进安装包 | PR #11 | 徽标文件保留在仓库文档目录，发布前由蝴蝶清理 |
| 2.1–2.5、2.7 云端地址 | ✅ 6 次运行的网络记录里没有 open-design.ai / opendesign.tv | [RAI-13](https://github.com/dabaiyaya211/Rainbow-TV/pull/12) | — |
| 2.6 官方测试环境开关 | 不适用（M0-C 改用 `RAINBOW_API_URL`） | — | — |
| 4.1–4.6 vela | ✅ 安装包里没有 `connector/`，`check-no-private-deps.sh` 对 `win-unpacked` 退出码 0 | [PR #18](https://github.com/dabaiyaya211/Rainbow-TV/pull/18) | — |
| 5.1 统计 | ✅ 网络记录里没有 tracert | PR #12 | 自建统计服务归 M8（蝴蝶） |
| 5.2 Sentry | ✅ 构建不带 DSN，网络记录里没有 Sentry | PR #12 | 自建上报归 M8 |
| 5.3 自动更新 | ✅ 更新地址不可解析、没有请求 | PR #12 | 自建更新源归 M8 |
| 5.4–5.6 远程配置、技能目录、模板库 | ✅ 不联网；首页"精选模板"来自内置数据，没有联网请求 | PR #12 | — |
| 5.7 追踪头 | 未单独核对 | — | 归"Rainbow 账户"（M3） |
| 5.8 官方 GitHub Actions | ✅ 新增 `rainbow-ci.yml`（本仓库 CI 在跑）；官方工作流的停用按第 9 节记录，本次未在 GitHub 设置里逐个核对 | PR #12 | — |
| 7.1 在线模板库 | ✅ 关闭（不镜像） | PR #12 | 版权待核对，换自有模板（后续） |
| 7.2 示例视频 | ✅ 安装包的 `resources` 里没有任何 `.mp4` | PR #12 | — |
| 7.3 内置工作流模板 | 低风险，保留 | — | 随 1.9 一起改品牌字样 |
| 7.4、7.5 封面、厂商图标 | ✅ 封面已换占位图；`model-icons` 目录不在安装包里 | PR #12 | — |
| 7.6、7.7 | 不进安装包 | — | 仓库 README/文档改版时处理（蝴蝶） |
| 7.8 私有依赖 | ✅ 已移除 | PR #18 | — |
| 7.9 FFmpeg / H.264 | 未变化（保留 `MEDIA.txt`、`SOURCES.txt`） | — | 专利许可发布前请 CEO 确认（M5） |
| 7.10 LICENSE / NOTICE | ✅ 安装包带 LICENSE、NOTICE、THIRD_PARTY_LICENSES；关于页有 Apache-2.0 来源声明 | PR #11、#18 | — |

**RAI-14 新发现、尚无归属的问题**：第一次启动会写入真实 Claude Code / Codex 配置、卸载程序不清理（M1.md 问题 2）；一次运行里出现第三方 AI 厂商域名连接尝试（问题 3）。

---

## 14. M10（RAI-30、RAI-34）：即梦账号连接入口（方案 A，官方「即梦全能画布 CLI」dreamina-canvas）

验收说明见 [M10.md](M10.md)，截图见 `qa-evidence/M10/`。只在 Rainbow 模式生效；`RAINBOW_MODE=off` 时全部不出现。

**新增文件（不影响合并官方版本）**：`shared/jimeng.ts`、`shared/jimeng-copy.json`、`server/providers/jimeng-cli.ts`、`server/providers/jimeng-install.ts`（RAI-34 新增：安装/更新/修复/卸载；RAI-47：Windows 改为程序自己下载官方文件、不启动 PowerShell）、`server/providers/jimeng-tar.ts`（RAI-47 新增：读官方技能包）、`server/jimeng-routes.ts`、`web/src/components/jimeng/`（`JimengCard.tsx`、`SpendSourceChip.tsx`、`useJimengStatus.ts`）、`web/src/i18n/jimeng.ts`、`tests/jimeng-cli.test.ts`、`tests/jimeng-canvas.test.ts`、`tests/fixtures/fake-dreamina-canvas.mjs`（仅测试）、`scripts/rainbow/m10-shots.mjs`、`docs/rainbow/M10.md`。

**改动官方文件（合并官方新版本时要留意）**：

| # | 文件 | 改了什么 |
|---|---|---|
| 14.1 | `shared/types.ts` | `ProviderKind` 加 `'jimeng-cli'` |
| 14.2 | `server/providers/store.ts` | ① 默认供应商列表在 Rainbow 模式加一条 `jimeng-cli`；② Rainbow 模式的"关闭自带密钥供应商"过滤放行它；③ 模型目录：已登录即梦才列出即梦模型；④ `checkProviderSupport` 不支持文本/音频；⑤ `generateImage` / `generateVideo` 各加一段分发到 `jimeng-cli.ts`（成本记 0，不碰 Rainbow 额度）；⑥ `resolveModel` 里即梦模型不可用时给出"没装/没登录"的中文原因 |
| 14.3 | `server/index.ts` | 一行 import + 一行 `registerJimengRoutes(api, env)` |
| 14.4 | `shared/model-capabilities.ts`、`web/src/components/canvas/nodeModelAvailability.ts` | 把 `jimeng-cli` 当作"本地已就绪的通道"（共 4 处判断） |
| 14.5 | `web/src/components/canvas/NodeParamDock.tsx`、`workspace-panels.css` | 运行按钮旁加 `<SpendSourceChip>`（"花的是：即梦积分 / Rainbow 额度"）和样式 |
| 14.6 | `web/src/store/useAppStore.ts`、`SettingsCenter.tsx`、`SettingsNavRail.tsx`、`web/src/i18n/settings-nav.ts`、`settings-center.css` | 设置里新增"即梦账号"页和导航项（仅 Rainbow 模式） |
| 14.7 | `tests/rainbow-login.test.ts` | "只有 Rainbow 通道启用"的断言改为允许 `jimeng-cli` |
| 14.8 | `desktop/src/logger.ts` | RAI-47：新增 `jimengInstallPhase()`，让 sidecar 日志能记下"即梦一键安装失败在哪一步、已知原因、退出码"（只复制固定词和数字，不记自由文本）；插在原有 `phase` 判断链的最后一项 |

**不做**：不打包官方组件，安装只在客户点同意后运行**官方安装脚本**（只从 jimeng.jianying.com 与 *.vlabstatic.com 下载）；不读、不存、不转发即梦登录凭据；不做账号池；不对即梦生成计费。

**RAI-34 改动说明**：旧的 `dreamina` 方案（命令 `login`/`text2image`/`query_result`…）已被官方「全能画布 CLI」完全取代并移除，不并存（两者命令体系不同）。登录改为网页授权（`auth login --no-browser` → 校验链接只在 `https://jimeng.jianying.com/` → 系统浏览器打开 → `auth wait`）。设置页卡片、授权弹窗、安装/更新/修复/删除按钮在 `web/src/components/jimeng/JimengCard.tsx`。官方文件改动无新增（仍是上表 14.1–14.7）；`settings-center.css` 末尾追加了授权弹窗样式。

**测试替身**：`tests/fixtures/fake-dreamina-canvas.mjs` 是 Node 脚本，通过 `DREAMINA_CANVAS_BIN` 指向它，应用对 `.mjs` 用 Node 启动，所以 Windows 上也能跑（旧替身在 Windows 上被跳过）。

**已知限制**：Windows 上若官方只给 `.cmd` 启动器，Node 不开 shell 无法启动；官方安装脚本装的是 `dreamina-canvas.exe`，不受影响。

**路由快照**：`tests/http-contract.test.ts.snapshot` 新增 16 条（`/api/jimeng/*` 和 `/api/opentv/jimeng/*` 各 8 条；RAI-34 新增 `login/open`、`login/dismiss`、`component/:action`、`component/dismiss` 各两套）。

## RAI-46：RAI-36 后续小修

| # | 文件 | 改动 |
|---|---|---|
| 46.1 | `server/providers/jimeng-cli.ts`、`shared/jimeng.ts`、`shared/jimeng-copy.json` | 即梦生成结果：读取官方组件回报的文件前，解析成真实路径并确认在 Rainbow 自己的临时文件夹内（含 `..`、指向外部的链接），否则拒绝并给中文提示（新增错误类型 `unsafe_result_path`） |
| 46.2 | `tests/jimeng-cli.test.ts`、`tests/fixtures/fake-dreamina-canvas.mjs` | 上一项的单元测试；测试替身可模拟"回报了别处的路径" |
| 46.3 | `desktop/scripts/shutdown-health.mjs`、`tracking-profile.mjs`、`updates.test.mjs` | 6 项原本失败的测试改写（不删除）：有无错误上报地址/统计地址两种情况都覆盖 |
| 46.4 | `web/src/utils/canvasInput.ts`、`VoiceDock.tsx`、`VoiceCompanion.tsx`、`OpenSkydiveSettingsSection.tsx`、`web/src/i18n/openskydive.ts` | 语音助手按键提示：Mac 显示 ⌥Space，Linux 显示 Alt+Space，**Windows 不显示**（Windows 上 Alt+Space 是系统窗口菜单，该快捷键本来就被禁用） |
| 46.5 | `web/src/i18n/account-channel.ts`、`OpenSkydiveSettingsSection.tsx` | 非 Mac 电脑上，语音助手设置页不再说"内置离线视觉模型仍可使用"（该模型只支持 Apple 芯片 Mac） |

## RAI-49：即梦登录在桌面版里由程序自己的主进程打开浏览器

原因：以前"登录"和"打开授权网页"都由后台服务启动 `rundll32` 去开浏览器，Windows 上被 360 之类的安全软件拦下后，界面仍当作已打开。现在桌面版改走主进程已有的 `shell.openExternal`，并如实报告结果；网页版/命令行版保持原方式。

| # | 文件 | 改动 |
|---|---|---|
| 49.1 | `server/providers/jimeng-cli.ts` | `startJimengLogin` 新增选项 `clientOpens`（桌面窗口自己开网页时，服务端不再启动浏览器）；`reopenJimengAuthPage` 可接收窗口回报的"开成功/没开成"；只记录固定的原因类别（`blocked_or_failed` / `host_unavailable` / `invalid_address` / `server_launch_failed`），日志里不写授权地址 |
| 49.2 | `server/jimeng-routes.ts` | `POST /jimeng/login` 可带 `clientOpens`；`POST /jimeng/login/open` 可带 `clientOpened`、`reason`。没有新增路由 |
| 49.3 | `web/src/components/jimeng/useJimengStatus.ts` | 桌面版：授权地址出现后自动通过 `openExternal` 打开（每个地址一次）；"打开授权网页"同样走它；打开前先用 `isAllowedJimengAuthUrl` 校验只允许即梦官方授权地址；结果回报服务端，没打开时窗口显示"请复制下面的地址" |
| 49.4 | `tests/jimeng-cli.test.ts` | 两条新测试（窗口负责打开时服务端不启动浏览器并记录回报、日志不含地址；服务端启动失败时记录原因类别） |
| 49.5 | `web/src/components/jimeng/authAutoOpen.ts`（新增）、`useJimengStatus.ts`、`tests/jimeng-auto-open.test.ts` | 审核后收紧：自动打开只发生在"点了登录"的那个窗口实例里，且每次登录只一次；画布上的即梦积分小标签、离开再回到设置页都不会再弹浏览器。"打开授权网页"按钮不受影响 |
