# RAI-19 第一轮独立复核记录（2026-12-21）

测试人：测试与打包工程师。**测的是**：`main` 的 `002cd49e`（RAI-13 / PR #12 合并后）+ 修复 PR #16 里的 2 个文件（没有它打不出安装包，见问题 1）。品牌 PR #11（RainbowTV 改名/Logo）**还没合并**，所以这一版程序名仍是 OpenTV，品牌检查留给 RAI-14。

## 安装包

| 项目 | 内容 |
|---|---|
| 文件 | `OpenTV-0.1.3-win-x64-setup.exe`，150.9 MB（158,204,061 字节） |
| SHA-256 | `5f2c0ff1440bec63cbac70b30cc4d9f4a4593655c3cce842fe8fa906c832cdf3` |
| 位置（测试机） | `C:\work\qa\artifacts\OpenTV-0.1.3-win-x64-setup.exe`（按此 SHA-256 为准；重新构建会得到不同的哈希） |
| 签名 | **未签名**（证书还没办），Windows 会弹 SmartScreen |
| 实测用的程序 | 同一次构建的免安装版 `win-unpacked\OpenTV.exe`（原因见"没做的"） |

## 通过 / 不通过

| # | 项目 | 结果 | 证据 |
|---|---|---|---|
| 1 | 从 main 构建 Windows 安装包 | ⚠️ **直接构建不通过**，加 PR #16 的修复后通过 | 问题 1 |
| 2 | 首次启动是登录页 | ✅ | `shots/01-first-launch-login.png` |
| 3 | 错误账号的中文提示（"账号或密码错误，或账号已停用。"） | ✅ | `shots/02-wrong-account.png` |
| 4 | 测试账号登录后显示余额（$3.375） | ✅ | `shots/03-logged-in-balance.png` |
| 5 | 设置里看不到第三方密钥入口 | ❌ **不通过**：OpenSkydive 页仍有"配置供应商 / API Key""去添加 API Key"按钮 | `shots/04-settings-04-OpenSkydive.png`，问题 2 |
| 6 | 用模拟上游生成一次，成片存回本机 | ✅ 余额 3.375 → 3.125（模拟扣 $0.25），成片 `node-video-…-84a1e1.mp4` 68,000 字节存在项目目录 | `shots/05a/05b/05c-*.png`，`results.json` |
| 7 | 退出登录回到登录页 | ✅ | `shots/06-after-logout.png` |
| 8 | 网络检查：没有连 open-design.ai / opendesign.tv / tracert-analytics.com / nexu-io / Sentry | ✅ 4 份证据全部没有命中 | `network/` |
| 9 | 合成旧账户状态下首次启动只出现 Rainbow 登录页 | ✅ 登录页；旧账户没有被导入（登录前 `signedIn:false`，登录后是 Rainbow 账户，界面无合成账号的任何字样）。⚠️ 但后台接口 `/api/providers` 仍列出启用状态的"OpenDesign"官方供应商（备注"Official account · Uses @powerformer/vela-cli OAuth session"）——属 RAI-17 | `legacy/*.png`，问题 4 |

## 网络检查：用什么、怎么做

工具和方法（脚本都在 `scripts/rainbow/qa/`，步骤见 `docs/rainbow/QA_WINDOWS.md`）：
1. **拒绝并记录的代理**（`deny-proxy.mjs`）：客户端用 `--proxy-server` 和 `HTTP(S)_PROXY`/`ALL_PROXY` 强制走它；只放行测试后台 `127.0.0.1:3310`，其他一律返回 403，**并记录每一次试图连接**。
2. **Chromium 网络日志**（`--log-net-log`）：记录客户端界面进程的所有请求和域名解析。
3. **连接采样器**（`net-sample.ps1`）：每 0.3 秒记录客户端**整个进程树**的所有 TCP 对端和新增的 Windows DNS 缓存——抓代理拦不到的直连。已用"故意直连 example.com 的程序"做过正向对照，能抓到。
4. **客户端环境**：不带任何 RAINBOW_* 变量，数据目录和"用户主目录"指向全新的空目录，像一台新电脑。
5. `net-report.mjs` 对 4 份证据扫描禁止名单并出结论。

结果（`network/net-report-full-flow.md`）：整个流程（登录页→错误登录→登录→设置全部 12 页→新建画布→生成→退出）里，**唯一**的对外尝试是 `redirector.gvt1.com:443`（Chromium 自带的组件更新，Google 域名，被代理拦下），没有任何禁止目的地。采样器里另有搜狗输入法后台进程（`SogouExe.exe`）的一条连接，是输入法注入窗口产生的，不是客户端的。**这台测试机器本身设了系统代理（127.0.0.1:7897）和 `NODE_USE_ENV_PROXY=1`，脚本已覆盖这些变量，否则会漏记。**

补充（手点）：点击侧栏"模板库 / 技能广场 / 学院 / 创作者挑战赛"和"关于 → 检查更新"，代理日志里没有新增任何记录（检查更新一直显示"检查中…"，不会报告结果）。

## 发现的问题

1. **【已修，PR #16】Windows 打不出安装包**：RAI-13 把示例成片/封面移出了安装包，但翻拍示例列表仍列出它们，打包后自检 404 → `pack:win` 失败；就算跳过，装好的客户端里翻拍页也有打不开的示例卡片。复现：在 Windows 上用 main 的 `002cd49e` 跑 `scripts\rainbow\build-windows.ps1`，最后一步报 `AssertionError … /api/remake/sample-media/sample-neon-rain/cover 404 !== 200`。
2. **设置里仍有第三方密钥入口（归属 RAI-17 / 或补一个小任务）**：设置 → OpenSkydive 页有"配置供应商 / API Key""去添加 API Key"，点击只是跳回账号页（"模型供应商"页已被隐藏）；画布上图片节点没有可用模型时还会出现"配置自带 Key"按钮。复现：登录 → 设置 → OpenSkydive；或画布里"新建画布创作→上传图片→选中图片节点"。
3. **OpenDesign / OpenTV 字样遍布界面**（预期由 M1-A PR #11 和 RAI-14 处理，这里只记录）：账号页"登录 OpenDesign 账号后……本地 BYOK 供应商"、"OpenDesign 云端余额"、订阅与用量页、视频模型名"Muse Video 2.0 (OpenDesign)"、关于页、侧栏"学院/创作者挑战赛"（点开是"COMING SOON"占位页）等。
4. **旧"OpenDesign"供应商仍在后台接口里启用**（RAI-17 范围）：`GET /api/providers` 返回 `opendesign-account`，`GET /api/account/status` 报 `connectorInstalled:true`（vela.exe 仍在包里，RAI-18 待做）。
5. **安装包里的 `resources\app-update.yml` 仍指向 `https://releases.open-design.ai/opentv/desktop/stable/`，并带官方发布者名称**。实测客户端没有去连它（点"检查更新"无请求），但这是遗留的官方地址，应在 M8（自建更新源）或单独任务里清掉。
6. 小问题：在没有可用图片模型时点"上传"会建出一个图片节点并弹出"网络连接异常，请检查网络或代理设置后重试"，文案误导（其实是没有可用的图片模型）；成片播放器在模拟成片上显示 0:00（模拟成片本身的特点，用真实上游时再看）。
7. 余额显示美元（$3.125），客户是人民币客户——定价/币种属 M2/M3，提醒一下。

## 没做的（需要 CEO 决定）

- **没有运行安装程序**。这台机器上装着官方 OpenTV 0.1.7（真实使用中的数据）。这一版安装包还是 OpenTV 名字和同一个应用标识，直接安装会**覆盖/降级官方那一份**。安装、开始菜单、卸载、与官方共存等项请在 RAI-14（M1-A 改名、换应用标识之后）做；若要在这一版上测，建议用干净的 Windows 虚拟机或另一台电脑。
- 手点其它页面（项目、资产等）的完整遍历、关闭重开恢复、中英文界面逐页对比：留给 RAI-14。
