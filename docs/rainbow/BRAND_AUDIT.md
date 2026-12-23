# 品牌残留全面排查（RAI-35）

> 测试与打包工程师编写，2026-12-23。起因：老板装了安装包后发现两处残留——语音副驾面板标题"OpenSkydive"、短剧改编"开始拆解"报"请重新登录 OpenDesign"。
> 本次修的是**文字类**问题；"功能还在走旧网关"的问题只列清单（第 3 节），不在本任务里修。截图在 [`qa-evidence/RAI-35/`](qa-evidence/RAI-35/)，中英文各 35 个页面/状态（JPEG，文件名 `<语言>-<页面>.jpg`）。
> 排查方法：① 在代码里按"整词"搜 OpenTV / OpenDesign / Open Design / OpenSkydive / OpenDive / Skydive / nexu；② 用真实浏览器（Chrome）在 Rainbow 模式 + 模拟后台下，把每个页面、设置各页、画布、故事板、互动影游、语音助手、Agent 发送一次，中文和英文各走一遍，自动抽取屏幕文字和提示文字并比对；③ 记录页面发出的所有网络请求的目标主机。
> 英文界面通过写入界面语言偏好切换（脚本会打印每次实际的 `html lang`，中文 zh-CN、英文 en，已核对）；英文截图里侧栏的"Rainbow 账户 2"是**模拟后台**返回的测试账号名，不是代码里的文字。
> 复跑办法见本文最后一节。没有任何真实付费生成，没有真实账号，所有账号/后台都是模拟的。

## 1. 结论（一句话）

- 老板看到的两处都已查清并处理：**语音副驾**现在统一叫 **RainbowMuse**（老板 2026-12-22 定的正式名，中英文界面相同），名字只在 `shared/voice-assistant.ts` 一处；**短剧拆解**在 Rainbow 模式下**不再让用户点了报错**，页面直接提示"AI 拆解/改编功能内测期间暂未开放，敬请期待"，"开始拆解"按钮置灰。
- CEO 的判断**成立**：401 不是连上了官方服务。Rainbow 模式下文字 AI 网关根本没接（`getAgentLinkProfile` 直接返回空），代码在发请求之前就在本地抛出"401"，文字是旧品牌写死的。详见第 3 节。
- 界面上所有页面（中/英各 35 个）扫描后，除"关于"页的开源来源声明（保留）外，没有可见的 OpenTV/OpenDesign/OpenSkydive 字样；唯一还在界面里出现的旧编号是插件扩展页里的 **技能编号 `opentv-director` 等**（内部编号，见第 4 节"需要 CEO 决定"）。
- 新增自动检查 `tests/brand-residue.test.ts`（5 项），以后再混进旧品牌字样会让测试失败。

## 2. 逐条记录（位置 / 原文 / 处理）

| # | 位置 | 原文（用户看到的） | 处理 |
|---|---|---|---|
| 1 | 语音副驾面板标题、收起/展开/设置按钮、悬停提示、加载失败提示（`web/src/i18n/openskydive.ts`、`web/src/components/voice/VoiceCompanion.tsx`） | OpenSkydive / 展开 OpenSkydive / 打开总设置 → OpenSkydive … | 改成 RainbowMuse，来自 `shared/voice-assistant.ts` |
| 2 | 语音副驾给模型的提示词（`duplexSceneInstructions` 中英、`server/freefall-engine.ts` 的引导/操控两个模式提示） | "你是……的实时语音副驾 OpenSkydive" / "You are OpenSkydive…" | 自称同步改为 RainbowMuse（同一个常量） |
| 3 | 语音助手的屏幕光标标牌（`desktop/src/cursorOverlay.ts`，AI 操控屏幕时在系统层显示） | OpenSkydive | 显示 RainbowMuse |
| 4 | "已中止当前 Agent 执行"、"已急停……"提示 | OpenSkydive：…… | 同上 |
| 5 | 设置 → 存储与缓存（四种语言，`shared/storage.ts`） | 本地权重 / "MiniMax H3 和 OpenSkydive 本地权重"、删除确认 | 同上 |
| 6 | 本地视觉模型未下载/配置无效的报错（`server/local-models.ts`、`server/freefall-engine.ts`） | 请在「设置 → OpenSkydive」…… | 改为「设置 → RainbowMuse」 |
| 7 | 设置左侧导航标题与搜索关键词（`settings-nav.ts`、`account-channel.ts`） | "RainbowMuse"；搜索词里带 openskydive / opendesign | 标题改为常量里的名字（RainbowMuse）；搜索词里去掉旧名、加上 rainbowmuse |
| 8 | 语音助手模型下拉分组名、说明（`server/freefall-engine.ts`） | "OpenDesign 云端账号"、"走 OpenDesign 工作区额度"、"需登录 OpenDesign" | 改为"Rainbow 账户 / 走 Rainbow 账户余额 / 需登录 Rainbow" |
| 9 | 语音助手云端规划未配置时的回复（`server/voice-companion.ts`） | 请先登录 OpenDesign 账号或…添加 API Key | Rainbow 模式：提示"RainbowMuse 的云端规划功能内测期间暂未开放。" |
| 10 | 短剧拆解失败提示（`server/remake/adapt.ts`，老板截图那条） | "AI 拆解/改编服务调用失败：OpenDesign Link HTTP 401: Sign in to OpenDesign again. 请重新登录 OpenDesign。" | 见下面 10a–10c |
| 10a | 文字 AI 网关统一错误（`server/providers/link.ts`） | OpenDesign Link HTTP 401 / Sign in to OpenDesign again | 前缀改为 "AI service"，401 改为"登录状态已失效，请重新登录"；Rainbow 模式下网关没接时是新的专用错误"AI 文字服务内测期间暂未开放" |
| 10b | 短剧拆解页（`AdaptStudio.tsx`），截图 `zh-CN-remake-story.jpg` | 点"开始拆解"才报错 | Rainbow 模式文字 AI 未开放时：显示提示条、"开始拆解"置灰，不会让用户点了再报错；后台就绪后把 `shared/rainbow-config.ts` 的 `RAINBOW_TEXT_AI_AVAILABLE` 改为 `true` 即可放开 |
| 10c | 其它拆解失败原因 | "AI 拆解/改编服务调用失败：……" | 改为"AI 拆解/改编服务暂时不可用，请稍后再试。"，登录失效则"登录状态已失效，请重新登录后再试。" |
| 11 | 所有服务端报错在界面上显示前的"最后一道关"（`web/src/api/job-poll.ts` 的 `ApiError`、`web/src/utils/errorDisplay.ts` 的 `formatUserError`） | 服务端英文/中英混排报错里的 OpenDesign、OpenTV、Vela | Rainbow 模式下统一改成 Rainbow / 产品名（`rainbowizeAccountWording` 扩展了规则）；`opendesign:*` 之类内部编号不受影响 |
| 12a | Agent 发送消息（`server/agents/pi-models.ts`、`AgentFeedback.tsx`） | 已登录 Rainbow 的用户发给 Agent，会看到"请先登录"+登录按钮（误导：其实已登录，只是文字网关没接） | Rainbow 模式下改为专用状态 `text_not_open`，显示"Agent 的 AI 文字功能内测期间暂未开放，敬请期待"；非 Rainbow 模式行为不变 |
| 12 | Agent 的系统提示（`server/agents/runtime.ts`）和 Agent 提示/错误（`shared/agent-utils.ts`、`server/agents/pi-models.ts`、`server/agent-models/*`） | "默认渠道为 OpenDesign 订阅"、"请登录 OpenDesign 或填写 API Key"、"Sign in to OpenDesign GO first"、"使用 OpenDesign GO 期间，Antigravity 无法使用 Google 登录" | 改为 Rainbow 账户 / `BRAND.accountName`（Agent 会把这些话转述给用户） |
| 13 | 连接应用页的手动配置片段（`McpView.tsx`） | `[mcp_servers.opentv]`、`mcpServers: { opentv: … }`、"已有非…托管的 opentv 配置" | 取品牌配置里的 MCP 服务名（`rainbowtv`），与程序真正写入的名字一致（原来写 `opentv` 会让用户照抄后配置对不上） |
| 14 | 语音识别不可用提示（`i18n/zh.ts`/`en.ts`） | "请设置 OPENTV_VOICE_WHISPER_URL 后重启" | 去掉环境变量名，改为"语音识别不可用，请使用文字输入。" |
| 15 | 互动影游样片描述（`shared/interactive-templates.json`） | "基于 OpenTV 真实 AI 短剧实拍视频构建的……" | 去掉品牌名 |
| 16 | 技能广场/插件扩展的标题、摘要、适用场景、所需输入、成果说明、示例提示、作者（`skills/catalog.json`） | "OpenTV 无限画布总导演"、"OpenTV CLI 命令行驱动"、"OpenTV Official"、"已登录 OpenDesign 账号"、"通过 opentv CLI……" | 显示文字改为 RainbowTV / Rainbow 账户 / `rainbowtv`（CLI 命令名与品牌配置一致）；**技能编号和 MCP 工具名不动**，见第 4 节 |
| 17 | 内置模板（`templates/workflows/*/template.json`） | 作者 "OpenTV"；数字人模板台词"欢迎来到 OpenTV，用十分之一成本做出电影级短剧" | 作者改 RainbowTV；台词改"欢迎来到 RainbowTV" |
| 18 | 关于页（`SettingsCenter.tsx`） | 本软件基于开源项目 OpenTV（Apache-2.0）修改。 | **保留**（开源来源声明） |
| 19 | 语音助手设置页里的提示 | "首次启动时将在 `~/.rainbowtv/openskydive/mlx-vlm/.venv` 初始化……" | **保留**：这是真实磁盘目录名，改名会让已下载的本地模型"消失"；仅显示路径，不显示品牌。老板定名后再决定要不要迁移 |

不改的"看不见的内部名字"（客户不会看到，改了有兼容风险）：HTTP 头 `X-OpenTV-*`、日志前缀 `[opentv-sidecar]`、环境变量 `OPENTV_*`、函数/类型名（如 `getOpenDesignBearer`）、模型/渠道编号 `opendesign:*` / `opendesign-account`、存储键 `otv_*`、本机加密命名空间 `OpenTV credentials v1`（改了会读不出已存的凭据）、第三方请求头 User-Agent `OpenTV/1.0`、代码注释。自动检查里把这些单独列出（`tests/fixtures/brand-residue-allowlist.json`，每条写明原因，只许减不许增）。

## 3. 功能层：哪些功能在 Rainbow 模式下还在走旧 OpenDesign 网关（交 CEO 另派）

核实方法：读代码 + 在模拟后台上实际点。Rainbow 账户通道目前**只接了视频生成**（`listRainbowModelsWithWarnings` 对非视频直接返回空目录；文字网关 `getAgentLinkProfile` 在 Rainbow 模式下返回空）。

| 入口 | 走哪条路 | 现在用户看到什么 | 需要谁做 |
|---|---|---|---|
| **短剧改编 → 开始拆解 / 改编 / 写分镜**（`server/remake/adapt.ts` → `generateAdaptationText` → `generateOpenDesignText` → `requireLinkProfile`） | 旧文字网关（OpenDesign Link `/v1/chat/completions`）。Rainbow 模式 `runtimeKey` 为空 → 本地直接抛"401"，**没有发出任何网络请求** | 本任务后：页面提示"内测期间暂未开放"，按钮置灰 | 后台提供文字模型接口（兼容 chat completions）+ 客户端把 Rainbow 账户接到 `requireLinkProfile`，然后打开 `RAINBOW_TEXT_AI_AVAILABLE` |
| **首页 / 画布里的 Agent（"智能导演"）发送创意** | 文字模型：默认走 `opendesign-account` 文字网关（`pi-embedded.ts`、`text-target.ts`）；Rainbow 模式没有 BYOK 入口 | 发送后显示"Agent 的 AI 文字功能内测期间暂未开放"（本任务改的，**功能仍不可用**；之前误报"请先登录"）。注：无头浏览器里没能自动点下发送按钮，这一条靠代码核对 + `tests/brand-residue.test.ts` 的状态码测试，没有发送后的截图 | 同上（同一个文字网关） |
| **语音助手**（云端规划、云端视觉） | 云端规划/视觉模型走 `opendesign-account` 文字/视觉网关；本地 Qwen 视觉需要自行下载（只支持 Apple Silicon Mac） | 语音助手回复"云端规划功能内测期间暂未开放"；**但设置页（截图 `*-settings-openskydive.jpg`）仍写着"Rainbow 账户 已登录·可直接调用 / 使用你的 Rainbow 账户额度"**——与实际不符（云端视觉走的也是文字网关），本任务没改这个状态判断，建议和文字网关一起处理 | 同上；老板另需定名 |
| **画布里的"图片/音频/语音"节点生成** | `generateOpenDesignImage` / `generateOpenDesignAudio` 用 Rainbow 令牌访问 `/api/v1/media/...`；但 Rainbow 目录里**没有图片、音频模型**，选择器里选不到 | 没有可选的 Rainbow 图片/音频模型（即梦账号模型除外，见 M10） | 后台补图片/音频模型与接口，或确认只做视频 |
| **视频**（Rainbow 通道，已接） | Rainbow 后台 | 正常 | — |
| **模板库在线更新、技能在线目录、更新检查、统计** | Rainbow 模式下地址全部置空（`shared/api-environment.ts`），不联网；模板用内置的 | 模板库只有内置模板 | — |

**复现（老板那条报错）**：在 `main` 上，用 Rainbow 模式 + 模拟后台，向 `/api/remake/adapt/analyze` 发一段故事文字，返回的就是老板截图里的原句"AI 拆解/改编服务调用失败：OpenDesign Link HTTP 401: Sign in to OpenDesign again. 请重新登录 OpenDesign。"，而且旧云端和 Rainbow 后台都**没有收到任何请求**。这条检查现在是自动测试：`tests/rainbow-legacy-block.test.ts` 最后一项（RAI-35）。

网络核实：**Rainbow 模式下，界面页面发出的请求只有本机地址**（`localhost`）和 `data:` 内嵌图片，没有 OpenDesign/OpenTV/官方 GitHub/统计/Sentry 的任何请求（见 `qa-evidence/RAI-35/audit-result.json` 的 `requestHosts`）。

> 方法上的一个坑（已写进脚本）：官方地址在服务启动加载代码时就定下来，所以排查脚本必须在 `RAINBOW_MODE=on` 环境下启动。我第一次跑时没设，首页多出 139 个官方模板、并向 `r.open-design.ai` 取图——那是脚本的问题，不是客户端的问题；正式安装包把 Rainbow 模式写死，不受影响。

## 4. 需要 CEO 决定的事（建议）

1. **技能编号与 MCP 工具名仍带 opentv**（`opentv-director`、`opentv_create_project` 等）。"插件扩展"页的示例提示和 Agent 看到的工具名里会出现；`skills/*/SKILL.md` 正文也大量使用 `opentv_*` 工具名和 `opentv` 命令（共约 200 处）。这些是 Agent 与程序之间的接口名，改名要连同 MCP 工具注册、CLI、技能文件及其 SHA-256 清单一起改，属于功能改动。**建议**：先保留（客户几乎不会读到），等老板定了正式名字，由客户端工程师一次性重命名并补迁移；本次已把客户能读到的显示文字改掉。
2. **CLI 命令名**：品牌配置里命令是 `rainbowtv`，但 `cli/commands.ts` 的帮助文字、`skills/opentv-cli/SKILL.md` 仍写 `opentv`。外部 Agent 照着写 `opentv` 会找不到命令。**建议**列入上一条的重命名一起做。
3. **插件清单里的作者名**（`.claude-plugin/*.json` 等 "OpenTV Contributors"）：属于原作者署名，仅在 Claude Code 的插件市场里可见，**建议保留**；如要改需连同 `scripts/brand/sync-brand.ts` 一起改。
4. **语音助手的正式名字**：老板已定为 RainbowMuse，已改好（只改了 `shared/voice-assistant.ts`）；本地模型目录名 `openskydive` 是否迁移另议（迁移要处理已下载的几 GB 模型）。

## 5. 自动检查

`tests/brand-residue.test.ts`（随 `npm test` 运行）：

1. 把中/英/日/韩四种语言的**全部界面文字**逐条检查，出现旧品牌整词就失败（关于页的开源声明除外）。
2. 检查RainbowMuse 名字常量存在，且模型自称与之一致。
3. 扫描界面代码、桌面端、数据文件（技能目录、模板、互动影游）、服务端报错的源码；旧品牌整词只允许出现在 `tests/fixtures/brand-residue-allowlist.json` 里列出的文件和**不超过登记的行数**（登记数只许减不许增，每条写了原因）。
4. 用一批真实的服务端报错原文验证：Rainbow 模式下经过 `rainbowizeAccountWording` / `formatUserError` 后不含旧品牌。
5. 文字网关的两种错误（登录失效、内测未开放）不含旧品牌，且"内测未开放"显示为通俗中文。

屏幕级复查脚本：`scripts/rainbow/brand-audit-shots.mjs`（需要 Chrome，不进 CI）：

```
npm run build
RAINBOW_MODE=on CHROME_PATH=<chrome 路径> node --experimental-strip-types --import ./tests/rainbow-test-mode.mjs \
  scripts/rainbow/brand-audit-shots.mjs <输出目录>
```

输出每页截图（中/英）和 `audit-result.json`（命中的旧品牌文字、请求过的主机）。

## 6. 没测到的 / 局限

- 这次用的是**构建出来的网页界面 + 真实 Chrome + 模拟后台**，没有重新打 Windows 安装包逐页点（桌面壳的托盘菜单、窗口标题、安装器页面 RAI-14 已测过，本次只做了代码检索：桌面端、安装器脚本里没有可见的旧品牌字样）。需要时可由下一个任务用本分支打包后复核。
- 没有点遍所有"出错场景"：已覆盖——短剧拆解未开放、Agent 发送、语音助手展开；其余服务端报错靠第 5 节的原文样本测试覆盖。
- 日文、韩文界面只做了文字字典检查，没有截图。
