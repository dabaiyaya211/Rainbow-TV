# 即梦「全能画布 CLI」调研笔记（RAI-34）

> 本文是工程笔记，用自己的话写；不含任何账号、用户码或密钥。事实来自 2026-12-22 在测试机上按官方方式安装后的实测（安装、读配套说明、看命令帮助和契约、只做"拿授权链接"这一步，**没有在隔离环境里登录任何账号，没有生成任何内容，没有花积分**）。

## 1. 它是什么

| 项目 | 事实 |
|---|---|
| 官方名称 | 即梦全能画布 CLI（授权页里的程序名 `canvas_cli`） |
| 程序名 | `dreamina-canvas`（Windows 为 `dreamina-canvas.exe`） |
| 本次实测版本 | 1.6.0（构建于 2026-12-18，区域 cn） |
| 和旧方案的区别 | **不是**旧的 `dreamina`（`text2image` / `query_result` 那一套）。它是"画布"类工具：先有画布（canvas），再往画布里放节点（node）、运行、等结果、下载资源。 |
| 输出格式 | 加 `--format json` 后，每次调用输出**一行 JSON**：成功是 `ok:true` 加 `data`；失败是 `ok:false` 加 `error`（`code` 数字、`message` 英文、有时带 `reason`）。不加时是给人看的中文文字。 |
| 退出码 | 0 成功；3 要先登录；10 停在"报价之后、扣费之前"（需要批准积分）；20 等待超时仍在进行；2 参数错；11、13 等是服务端/限额类错误。 |
| 全局开关 | `--format json|table`、`--non-interactive`（不提问）、`--profile`（登录状态隔离名，默认 default）、`--region cn`、`--yes`。 |

## 2. 安装（官方方式）

官方给了三个入口：macOS/Linux 用 `install.sh`，Windows PowerShell 用 `install.ps1`，Windows CMD 用 `install.bat`，地址都在 `https://jimeng.jianying.com/canvas-cli/` 下。

- 这几个地址**会跳转**：先到 `jimeng.jianying.com/canvas-cli/install/…`，再 302 到官方下载站 `lf3-lv-buz.vlabstatic.com`（脚本里写死了版本目录，例如 1_6_0_…）。所以 RainbowTV 下载安装脚本时，只接受 `jimeng.jianying.com` 和 `*.vlabstatic.com` 这两类 https 地址，其他一律拒绝。
- 脚本做的事：按系统挑平台包，下载程序和一份配套说明包（`skill.tar.gz`），先试运行程序确认能跑，再放到位。**不要管理员权限。**
  - macOS/Linux：程序放 `~/.local/bin/dreamina-canvas`；说明放 `~/.agents/skills/dreamina-canvas-cli/`。
  - Windows：程序放 `%USERPROFILE%\bin\dreamina-canvas.exe`；说明放 `%USERPROFILE%\.agents\skills\dreamina-canvas-cli\`；默认会改**用户** PATH。
  - 可用环境变量改位置：`DREAMINA_CANVAS_INSTALL_DIR`、`DREAMINA_CANVAS_SKILL_DIR`；Windows 上 `DREAMINA_CANVAS_SKIP_PATH=1` 可不改 PATH。
- 安装脚本最后会用 `DREAMINA_CANVAS_INSTALL_EVENT` 调一次 version，作为"安装完成"的统计（官方自己的遥测，尽力而为、不影响结果）。这是官方脚本的行为，RainbowTV 不改脚本。
- 重复运行同一个脚本就是"重装/覆盖安装"（修复用）。升级失败时，脚本会还原旧版本和旧说明。
- Windows 真机验证：用 `install.ps1`（加 `-NoProfile -ExecutionPolicy Bypass -File`，并设 SKIP_PATH）安装成功，装好后 `version` 能跑。
- 没有官方的"卸载"命令。卸载 = 删程序文件 + 删说明文件夹（RainbowTV 先退出登录再删）。

## 3. 配套说明（Skill）里和我们有关的规则

配套说明是写给 AI 助手看的使用手册，要点：

- 登录、等待授权、查账号都用 `auth` 下的命令；生成用 `node create … --run`；等结果用 `operation wait`；下载用 `resource download`。
- **登录是"设备码"流程**：`auth login` 给出授权链接和一个设备引用；用户在网页点「允许」；`auth wait --device-code <设备引用>` 由工具自己轮询并保存登录状态。**不能用"反复查状态"代替 `auth wait`**。
- 等待总时长建议不超过 5 分钟；单次等待用完（错误码 40011）要沿用同一个设备引用继续等；链接过期（40014）才重新 `auth login`。
- 不要因为"还没授权完"就重新登录或加 `--force`（`--force` 会清掉现有登录）。
- 生成要花积分：`node create … --run` 会"保存→报价→批准→运行"。没人批准时命令停在报价后、退出码 10，**此时没有扣费**。批准方式有 `--credit-ceiling <n>`（只在报价不超过 n 时继续）、令牌、交互确认、`--yes`（无上限，官方要求必须由用户明确授权才能用）。
- 提交后要用同一个提交号反复查询，**不能重新提交**。
- 对用户说话要用"即梦"、模型展示名，不暴露内部编号。

## 4. 登录相关命令（已实测输出形状）

| 目的 | 命令 | 输出要点 |
|---|---|---|
| 查版本 | `version` | `data.version` 等 |
| 查登录状态 | `auth status` | `data.loggedIn` 布尔值（未登录也是 ok:true） |
| 发起授权 | `auth login --no-browser` | 未登录：`data.status = authorization_required`，`data.challenge` 里有 `verificationUriComplete`（完整授权链接）、`verificationUri`、`userCode`（用户码）、`deviceCode`（设备引用）、`pollSeconds`、`expiresAt`；已登录：`status = reused`。`--no-browser` 让工具不自己开浏览器——RainbowTV 先检查链接再自己开。 |
| 等授权 | `auth wait --device-code <设备引用> --timeout <时长>` | 成功：`data.status = logged_in`。单次等待用完：错误码 40011；过期：40014。 |
| 查账号 | `auth account` | 未登录：错误码 3。已登录：`displayName`、`isVip`、`vipLevel`（可缺）、`availableCredits` 与 `credits.available`（字符串形式的积分）、`userId`、团队空间信息。 |
| 退出登录 | `auth logout` | 清掉当前 profile 的登录 |

授权链接的样子：`https://jimeng.jianying.com/ai-tool/cli-auth?cli_name=canvas_cli&…&verification_uri=…`。**链接和用户码每次不同，不写进仓库。** 实测链接都在 `https://jimeng.jianying.com/` 下，RainbowTV 因此只打开这个来源的地址。

## 5. 模型、积分、会员

- `model ls --type image|video`：列出**该账号**可用的模型。每项有 `model`（内部编号，例如 `seedream_5.5`、`seedance_2.5`）、`displayName`（展示名）、`modes`（每个模式一个对象，`name` 是 `t2i`/`i2i`（图片）或 `t2v`/`first_last_frame`/`m2v`（视频）；还带 `vipRequired`、`vipResolutions` 等）。实测一个普通账号能看到约 17 个图片模型、22 个视频模型。
- 官方说明里的默认模型：会员图片 Seedream 5.5、视频 Seedance 2.5；非会员图片 Seedream 5.0 Lite、视频 Seedance 1.0 Fast（编号 `seedance_pro_fast`）。RainbowTV 照此预选。
- 积分：`auth account` 里读（字符串，转成数字）。会员：`isVip`。

## 6. 生成（RainbowTV 用到的那一条链）

1. 建一张画布：`canvas create <名字>`（**不加 `--use`**，不改动用户在即梦里的"当前画布"）。返回 `data.project.projectId`。RainbowTV 在每次运行 App 期间只建一张名为 Rainbow 的画布并复用。
2. 有首帧/尾帧图时：`resource upload --project-id … --file …` 得到资源编号，后面用 `--ref res:<编号>` 引用。
3. 生成：`node create image|video --project-id … --mode … --model … --prompt=… --ratio … --resolution … --count 1 --run --credit-ceiling <上限>`。
   - 图片模式 `t2i`；视频模式 `t2v`（纯文字）或 `first_last_frame`（传一张=首帧，传两张=首尾帧）。`m2v`（多模态参考）RainbowTV 暂不用。
   - 成功受理：`data.submission.submitId`。退出码 10 表示报价超过上限，没提交、没扣费。
4. 等结果：`operation wait <提交号> --project-id … --timeout … --interval …`，返回 `data.state` 与 `data.resources[]`（资源编号和状态）。
5. 下载：`resource download <资源编号> --project-id … --output <本地文件>`，返回实际路径和大小。扩展名要和产物格式一致。

**积分上限**：RainbowTV 每次生成给工具的"批准上限"默认 200 即梦积分，可用环境变量 `RAINBOW_JIMENG_CREDIT_CEILING` 改；报价超过上限就停下，用中文提示"超过 Rainbow 单次上限"，没有扣积分。这是一个需要老板知道的产品决定（见 M10.md）。

## 7. 升级、修复、卸载

| 操作 | 官方方式 |
|---|---|
| 查更新 | `update --check`：`data.currentVersion`、`latestVersion`、`updateAvailable` |
| 升级 | `update`：工具自己下载并换成最新版（连同说明包）；失败会还原旧版 |
| 修复 | 重新运行官方安装脚本（覆盖安装），保留登录状态 |
| 卸载 | 无官方命令：先 `auth logout`，再删程序文件和说明文件夹 |

## 8. 仍需真实账号确认的部分

我没有登录真实账号，也没有生成过内容，下面这些只依据命令契约（`schema`）和配套说明写成，需要老板实测时确认：

- 授权链接在系统浏览器里的实际表现、点「允许」后 `auth wait` 的返回；
- `node create … --run` 受理后 `operation wait` 返回的 `state` 取值、资源状态取值（代码按"含 succe/done/complete/finish 视为成功、含 fail/error/reject/cancel/expire 视为失败"宽松判断）；
- 首帧/尾帧图经 `resource upload` 后的返回字段（代码取 `resourceId`）；
- 一次图片/视频生成的积分报价大小（决定默认上限 200 是否合适）。

> 补充发现：测试机（Windows）的系统里**本来就已经有一个即梦登录状态**（官方工具把登录状态存在系统凭据里，和安装目录无关）。我没有登录过；所以我在这台机器上读状态时看到"已连接"，**没有用它生成任何内容**。老板实测前如果想看"未登录→登录"的完整流程，需要先在设置里点"退出登录"。
