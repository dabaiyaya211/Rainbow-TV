# Windows 打包版复核：怎么做、怎么留证据（QA_WINDOWS）

> 作者：测试与打包工程师（RAI-19）。给 RAI-14 整体验收和以后每次发版复核直接复用。
> 不懂代码也能照做：每一步都写了要敲的命令和"看到什么算通过"。
> 所有脚本都**不碰真实账户、不连官方服务、不做真实付费生成**：数据全放在单独的试验文件夹里，后台用本机的**模拟上游**。

## 0. 一眼看懂

| 步骤 | 做什么 | 工具 | 产出 |
|---|---|---|---|
| 1 | 取源码、打 Windows 安装包 | `scripts\rainbow\qa-windows.ps1 -Action Package` | 安装包 + SHA-256 |
| 2 | 启动测试后台（模拟上游） | `cloud/` 里的启动脚本 | 本机 3310 端口 |
| 3 | 带"抓网络"的方式启动客户端 | `qa-windows.ps1 -Action Start` | 抓包日志在试验文件夹 |
| 4 | 按清单点一遍界面、截图 | 手点，或 `scripts\rainbow\qa\cdp.mjs` | 截图 |
| 5 | 关掉并出网络结论 | `qa-windows.ps1 -Action Stop` | `net-report.md`：通过/不通过 |
| 6 | （可选）合成旧账户首次启动检查 | `-Start -SeedLegacy` | 同上 |

## 1. 打安装包（不签名）

1. 把要测的提交导出成一个**路径里没有空格**的文件夹。在 WSL（或装了 Git 的 Windows）里：
   ```bash
   mkdir -p /mnt/c/work/qa/rtv-main
   git -C <仓库> archive <提交号或 origin/main> | tar -x -C /mnt/c/work/qa/rtv-main
   git -C <仓库> rev-parse <提交号或 origin/main> > /mnt/c/work/qa/COMMIT.txt   # 记下测的是哪个提交
   ```
2. 打包。**必须在命令行层面把输出重定向到日志**，不要在 PowerShell 里用 `*>` 或 `2>&1`：
   `build-windows.ps1` 用了"遇到错误就停"，PowerShell 会把 pacman / npm 往错误通道写的进度文字当成错误，导致第一步就悄悄退出（我们踩过这个坑）。
   ```bat
   cd C:\work\qa\rtv-main
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\rainbow\qa-windows.ps1 -Action Package > C:\work\qa\build.log 2>&1
   ```
   第一次约 15–30 分钟（要编译 FFmpeg），之后很快。
3. 产物：`desktop\release\<名字>-<版本>-win-x64-setup.exe`，同目录 `SHA256.txt` 里有它的 SHA-256（安装包**没有签名**，Windows 会弹 SmartScreen，属正常；证书是以后的事项）。
4. 只想要免安装版：`build-windows.ps1 -DirOnly`，产物 `desktop\release\win-unpacked\`。

## 2. 测试后台

按 `docs/cloud/M0-B-test-backend.md` 启动 New API 和任务服务。**不要设置造片工厂密钥**时，任务服务会自动用模拟上游，没有任何费用。
启动后确认：`http://127.0.0.1:3310` 能打开（返回 401/404 都说明服务在），`http://127.0.0.1:3320` 是模拟上游。
测试账号 `demo-customer` 的密码在测试环境目录的 `admin.secret.env` 里（不在仓库，**不要贴到评论或文档里**）。

## 3. 带"抓网络"的方式启动客户端

```bat
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\rainbow\qa-windows.ps1 -Action Start ^
   -Exe C:\work\qa\rtv-main\desktop\release\win-unpacked\RainbowTV.exe -RunDir C:\work\qa\run1
```
（装好的版本：`-Exe` 指向安装目录里的程序。）它会：
- 把客户端的数据文件夹、"用户主目录"都指向 `RunDir` 里的空文件夹——**像一台全新电脑**，也保证不会碰到真实的 OpenTV / OpenDesign 登录；
- 启动一个**拒绝一切对外访问并记录**的代理（`deny-proxy.mjs`）：只放行本机后台地址，其他一律 403 并写入 `proxy.jsonl`（试图连接也算证据）；
- 启动连接采样器（`net-sample.ps1`）：每 0.3 秒记录客户端**所有进程**的对外 TCP 连接和新出现的 DNS 记录——代理拦不到的连接（例如后台子进程直连）也逃不掉；
- 让 Chromium 自带的网络日志写入 `netlog.json`；
- 客户端不带任何 `RAINBOW_*` 环境变量，等于客户双击图标的场景。

## 4. 界面清单（每步截图，文件名按序号）

**自动走一遍**（推荐，约 3–5 分钟；用 Windows 自带的 node 运行——WSL 里的 node 连不到 Windows 的 9444 端口）：
```bat
set RTV_QA_USER=demo-customer
set RTV_QA_PASSWORD=<测试账号密码，从 admin.secret.env 取，别贴到别处>
set RTV_QA_REF_IMAGE=C:\work\qa\ref-synthetic.png
node scripts\rainbow\qa\full-flow.mjs C:\work\qa\shots C:\work\qa\run1\projects
```
它按下表 1–6 步操作客户端、每步截图到 `shots`，把每步 PASS/FAIL 写进 `shots\results.json`。参考图随便放一张本机 PNG（不要用真实素材）。
**只能对接"模拟上游"的测试后台运行**：它会真的点"生成"，对着接真实供应商的后台会花钱。

也可以手点，或用 `scripts\rainbow\qa\flow.mjs` 的零散步骤（`wrong`、`login`、`tap`、`seq`、`type`、`chooser`、`shot`、`eval`）。截图也可以直接按 Win+Shift+S。

| # | 步骤 | 通过标准 |
|---|---|---|
| 1 | 首次启动 | 只出现 Rainbow 登录页；没有 OpenDesign 登录、没有"安装 vela"、没有促销横幅 |
| 2 | 输入错误账号或密码 | 中文提示"账号或密码错误，或账号已停用。"，没有英文堆栈 |
| 3 | 用测试账号登录 | 进入主界面，能看到余额 |
| 4 | 打开设置逐页看（共 12 页） | 没有第三方密钥（API Key）的按钮或输入框；价格/充值入口隐藏。自动脚本会列出每页含"API Key / 自带 Key / BYOK / OpenDesign"的文案 |
| 5 | 画布里新建视频节点，写提示词，附一张本机参考图，点生成（**模拟上游**） | 出现"Rainbow 排队中"，完成后成片落在项目目录 `assets\videos\*.mp4`，余额减少；模拟上游日志里有这一次任务 |
| 6 | 退出登录 | 回到登录页 |

## 5. 网络检查结论

```bat
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\rainbow\qa-windows.ps1 -Action Stop -RunDir C:\work\qa\run1
```
它会关掉客户端，然后运行 `net-report.mjs`，把 4 份证据（`proxy.jsonl`、`netlog.json`、`netstat-samples.tsv`、`dns-new-entries.tsv`）逐份扫描：
**只要任何一份里出现下面任何一项，就是不通过**，并生成 `net-report.md`（含去重后的全部对外目的地）：
`*.open-design.ai`、`opendesign.tv`、`tracert-analytics.com`、`api.github.com/repos/nexu-io/*`、Sentry。
命令行退出码 0 = 通过，1 = 不通过。

注意：
- 报告还会列出**其他**对外目的地（例如 Chromium 自带的 Google 组件更新 `gvt1.com`）。它们不在禁止名单里，但要逐条在验收报告中说明来源。
- 这套检查对"错误方向"有效：用旧版本（会连 OpenDesign 的构建）跑一次，报告会判不通过——换版本前可以用旧日志验证一下检查本身没坏。

## 6. 合成旧账户检查（RAI-16 发现的问题）

```bat
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\rainbow\qa-windows.ps1 -Action Start -SeedLegacy -Exe <客户端程序> -RunDir C:\work\qa\run-legacy
```
`-SeedLegacy` 会在试验文件夹的"假主目录"里写一个**合成的**旧 OpenDesign 账户（`.amr\config.json`，密钥是明显的假字符串，邮箱是 `@example.invalid`），不使用任何真实凭据。
通过标准：首次启动仍然只有 Rainbow 登录页；没有旧账户名、"OpenDesign 官方已配置"、OpenDesign Cloud、促销横幅、定价/学院/挑战赛入口；网络检查仍通过。
这一项不通过只记录，修复在 RAI-17 里做。

## 7. 常见问题

- **客户端已经在运行**：客户端只允许开一份，先在任务管理器里结束它。
- **构建第一步就退出、日志只有一行"正在同步软件包数据库"**：见第 1 节第 2 点（重定向方式不对）。
- **这台机器有系统代理（例如 127.0.0.1:7897）和 `NODE_USE_ENV_PROXY=1`**：`qa-windows.ps1 -Action Start` 已经把 `HTTP(S)_PROXY`、`ALL_PROXY` 改成拦截代理，所以客户端的出站流量都会先到拦截代理。换一台机器照样适用；但如果报告里"本机回环连接"出现了 3310、18888、9444 之外的固定端口（比如 7897），说明有流量走了本机其它代理，要查清。
- **不要在装着官方 OpenTV 的机器上运行安装程序**：品牌改名（PR #11）前，我们的安装包和官方用同一个名字和应用标识，会覆盖官方那一份。先用免安装版（`win-unpacked`）测；测安装/卸载用干净虚拟机，或等改名后的新应用标识。
- **后台连不上**：客户端读的是写死在安装包里的后台地址（现为 `http://127.0.0.1:3310`），确认测试后台在运行。
- **留证据时保护隐私**：截图前隐去 Windows 用户名；不要把测试账号密码、令牌写进评论、文档或日志摘要。

## 8. 脚本一览（`scripts/rainbow/`）

| 文件 | 作用 |
|---|---|
| `qa-windows.ps1` | `-Action Package / Start / Stop` 三个动作；`-SeedLegacy` 写合成旧账户 |
| `qa/deny-proxy.mjs` | 拒绝并记录一切对外连接的代理（只放行测试后台） |
| `qa/net-sample.ps1` | 每 0.3 秒记录客户端进程树的 TCP 对端和新增 DNS 记录 |
| `qa/net-report.mjs` | 扫描证据，输出通过 / 不通过 / 需人工确认（退出码 0 / 1 / 3） |
| `qa/cdp.mjs`、`qa/flow.mjs`、`qa/full-flow.mjs` | 通过 Chrome DevTools 端口操作客户端、截图、走完整流程 |
| `qa/state-probe.js` | 在客户端页面里查 `/api/account/status`、`/api/providers` 等（旧账户检查用，用 `flow.mjs eval`） |

第一轮（RAI-19）的实测记录、截图和网络证据在 `docs/rainbow/qa-evidence/RAI-19/`。

## 9. 安装版整体验收的补充做法（RAI-14）

第 1–8 节测的是免安装版。整体验收在其基础上加了下面几项，步骤和结果写在 [M1.md](M1.md)，证据在 `qa-evidence/RAI-14/`：

- **装好的版本**：`qa-windows.ps1 -Action Start -Exe %LOCALAPPDATA%\Programs\RainbowTV\RainbowTV.exe` 同样适用；也要普通启动一次（不拦截），确认数据落在真实的 `%APPDATA%\RainbowTV`、`%USERPROFILE%\.rainbowtv`，而不是官方目录。
- **中途强关再打开**：`qa/resume-flow.mjs start` → `qa-windows.ps1 -Action Stop` → 同一个 `-RunDir` 再 `Start` → `qa/resume-flow.mjs resume`。每次 Stop 先把 `net-report.md` 另存（再 Start 会覆盖采样文件）。
- **中英文字样检查**：登录后运行 `node scripts\rainbow\qa\ui-wording-scan.mjs <zh|en> <输出目录>`，按位置点遍侧边栏和设置页，列出 OpenTV/OpenDesign 字样（"关于"页的来源声明允许）。
- **共存与卸载前后对比**：`qa/data-snapshot.ps1 -Out <文件>` 只记名称、大小、时间，不读内容。单独运行一个程序前后各拍一次，看另一个程序的文件夹有没有变化。注意 Chromium 的 `Code Cache` 目录时间会在程序结束后延迟更新，不算互相写入。
- **SmartScreen**：把安装包副本写入 `Zone.Identifier`（`ZoneId=3`），再用 `explorer.exe <路径>` 启动才会出现蓝色"Windows 已保护你的电脑"窗口；用脚本直接启动只会出现旧式"打开文件 - 安全警告"。
- **官方 OpenTV 只在需要时才运行，且让它的网络全部走"拒绝一切"代理**：官方版会自动沿用电脑里共用的旧登录，不加代理会带着真实账号上网。
- **卸载前先清理集成**：RainbowTV 第一次启动会往 `~/.claude.json`、`~/.codex/config.toml` 写 MCP 条目；测试后在"设置 → 通用 → 断开并清理"里清掉，再核对两个文件里 `rainbowtv` 条目数为 0。

