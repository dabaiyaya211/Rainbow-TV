# RAI-40 独立验收：PR #32（M8-B 首次使用同意弹窗）

- 测试对象：分支 `rainbow/m8b-consent`，提交 `afb4f32bd8bba6011b3f3b9975e78e1117e0730d`（任务指定的提交）。之后该分支又多了一个提交 `415d95a8`，只改了登录/兑换接口的中文报错（3 个文件），不碰统计和同意逻辑，本次没有重测。
- 对比基线：main `d668e262`。
- 测试日期：2026-12-23（北京时间）。机器：Windows 11 实机 + WSL。
- 安装包**没有签名**（证书未办），Windows 会弹 SmartScreen。
- 全程没有真实付费生成，没有读写真实账户；登录用的是本机合成后台（账号 amy，虚构）。试验数据全部在 `C:\work\rai40\run*` 的临时文件夹里，没碰 `%APPDATA%\RainbowTV`。

## 结论：**通过**（有 1 个小问题、2 条说明，见末尾）

| # | 检查项 | 结果 |
|---|---|---|
| 1 | 正式版、测试版安装包都能打出，体积预算检查通过，安装/启动/卸载正常 | 通过 |
| 2a | 首次启动不勾选/拒绝：无任何对外统计请求，本机接收端 0 条 | 通过 |
| 2b | 同意后：只向 127.0.0.1:8787 发请求，内容只有 `event` + `version` | 通过 |
| 2c | 撤销后：不再发送，重新同意后也不补发 | 通过 |
| 2d | 全程未连 OpenDesign/官方统计、Tracert、Sentry、GitHub | 通过 |
| 3 | 界面是中文、勾选框默认不勾、"允许发送"按钮默认不可点 | 通过 |
| 4 | 完整离线套件的失败在 main 上同样存在，与本 PR 无关 | 确认 |

## 1. 打包

| 包 | 构建方式 | 大小 | SHA-256（未签名） |
|---|---|---|---|
| 正式版 | `OPENTV_API_ENV=prod`（默认） | 147,961,751 字节 | `fb4c73b23e3b63a8a1e16f5dafe7f636169720b203139a6288fe49abfc0f2806` |
| 测试版 | `OPENTV_API_ENV=test`，测试地址用不可路由的 `*.example.invalid` | 147,960,090 字节 | `5890bfa23ef2c95f83586c5f95538f56e3528460e846cb014c73161e77c3adb7` |

- 构建脚本 `scripts\rainbow\build-windows.ps1`，两个都退出码 0。
- 体积预算：`node --experimental-strip-types desktop/scripts/check-budgets.mjs` 两个包都退出码 0、没有"接近上限"警告，输出见 `budget-prod.log`、`budget-test.log`。
- 安装：`/S /D=C:\work\rai40\inst-prod`、`inst-test` 静默安装，退出码 0，启动正常。卸载退出码 0，卸载后注册表条目清零，桌面/开始菜单没有残留快捷方式；真实 `%APPDATA%\RainbowTV` 没有变化。
- 测试版第一次用没给测试地址时构建会报 `Test builds require OPENTV_TEST_ENDPOINTS`，这是上游设计，不是 bug；以后打测试版必须提供这个变量。

## 2. 网络抓包

工具与方法：`scripts/rainbow/qa-windows.ps1 Start/Stop`（拒绝一切对外访问并记录的代理 + 每 0.3 秒的进程连接采样 + Chromium 自带 netlog + DNS 缓存），客户端数据文件夹/主目录指向空的试验文件夹，不带任何 `RAINBOW_*`/`OPENTV_*` 环境变量（等于客户双击）。另外在本机 8787 端口开了一个**逐条记录完整请求**的接收端（`receiver.mjs`，Windows 上的 node），作为"发了什么"的直接证据。

| 轮次 | 场景 | 接收端收到 | 网络报告 |
|---|---|---|---|
| A | 正式版，首次启动，弹窗放着不点 20 秒 → 点"不同意" → 登录 | **0 条** | 通过 |
| B | 正式版，勾选并"允许发送" → 登录 → 再登录 → 在设置里撤销 → 登录两次 → 撤销状态下制造渲染进程崩溃 → 重新同意 → 登录一次 → 制造崩溃 → 撤销 | 见下 | 通过 |
| C | 正式版，撤销状态下重启（不再弹窗，0 条）→ 设置里打开 → 重启 | 重启后 1 条 `startup` | 通过 |
| D | 测试版，勾选并同意 → 登录 | 1 条 `login_success` | 需人工确认（仅 `prism.example.invalid`，见下） |

轮次 B 接收端收到的全部 4 条（`B-consent-receiver.jsonl`）：

```
login_success   （同意后第一次登录）
login_success   （同意状态下再登录一次）
login_success   （撤销后再次同意，登录一次——只有这 1 条，撤销期间的 2 次登录没有补发）
renderer_crash  （同意状态下制造渲染进程崩溃）
```
撤销状态下的 2 次登录、1 次崩溃，**一条都没有发**。每条请求正文都是 `{"event":"<类别>","version":"0.1.3"}`（37–43 字节），请求头只有 `content-type`、`host`、`connection`、`content-length`，没有账号、提示词、路径、令牌、设备标识。目标只有 `127.0.0.1:8787`。

网络报告（`A/B/C2/D-*net-report.md`）：
- 没有命中禁止名单（`*.open-design.ai`、`opendesign.tv`、`tracert-analytics.com`、`nexu-io` 的 GitHub 接口、Sentry）。
- 唯一的对外请求是 Chromium 自带的组件更新 `redirector.gvt1.com:443`（Google 域名，被拦截代理拦下，与以前几轮一致，不是应用代码）。
- 轮次 B 的连接采样里有一条 `SGTool.exe → IPv6:443`：这是本机搜狗输入法的小工具（我在页面里输入账号时出现的），不是客户端的连接；轮次 A、C、D 没有这类记录。
- 轮次 D（测试版）报告里的 `prism.example.invalid:443` 是测试版从我给的"不可用"测试地址发出的请求，被代理拦下，是预期行为（`.invalid` 域名永远解析不了），与统计无关。
- 本机回环的 8787 连接很短，采样器抓不到，所以 8787 上的行为以接收端日志为准。

补充（静态检查）：正式版里仍能 grep 到 `open-design.ai` 之类字符串（上游代码，之前里程碑的范围），但运行时没有任何连接，网络报告已证明。

## 3. 界面对照

截图在本目录：`A1-first.png`（正式版首次弹窗）、`D1-test-first.png`（测试版）、`B1-checked.png`（勾选后）、`B3-settings-privacy-on.png`、`B4-revoked.png`（设置页开/关）、`C1-relaunch-no-dialog.png`（拒绝/撤销后重启不再弹）。
- 弹窗标题"匿名使用统计和错误报告"，正文、按钮全中文，写明发送范围和"不发送账号、作品、文件路径、密钥或报错原文"。
- 勾选框默认不勾；用页面脚本核对：`checked=false`，"允许发送"按钮 `disabled=true`；勾选后变成可点。正式版、测试版一致。
- 与 PR 附带截图（`qa-evidence/M8-B/first.png`、`enabled.png`）一致。

## 4. 离线套件对比

`npm run test:offline`，分别在 PR（afb4f32b）和 main（d668e262）上各跑一遍（WSL，Node 24）：
- 两边失败项的**名称集合完全相同**（各 415 个，列表见 `suite-pr-failing-tests.txt`、`suite-main-failing-tests.txt`，`comm` 比对为空）。节点套件：PR 1950 个测试、216 失败；main 1946 个、216 失败；PR 比 main 多的 4 个都是本 PR 新增并通过。浏览器套件两边都是 615 个、170 失败。
- 这批失败是在 WSL 里跑才有的（没有 Chrome、工作区/OpenDesign 账户相关用例等），PR 自己在 GitHub 上的 CI "Types and tests" 是**通过**的。所以实现者说的"无关失败"属实，不是本 PR 引起。
- 本 PR 相关的聚焦测试 `rainbow-reports`、`rainbow-ops`、`tracert-tracking`：30 个，29 通过，0 失败，1 个按设计跳过。
- `node services/ops/client-demo.ts`（模拟 8 个事件，含提交/成功/失败生成）：输出 `8 reports, only 127.0.0.1:8787, exact two-field bodies, no replay`，退出码 0。

## 发现的问题与说明

1. **（小问题）首次同意的那次启动不会补记 `startup`。** 复现：全新数据文件夹启动 → 弹窗点"允许发送" → 接收端没有 `startup`（轮次 B、C 都复现），要等下次启动才有。原因是启动时读设置就把"已初始化"标记置上了，当时还没同意所以没发，后来同意时不再触发。影响：启动次数在每个新用户身上少记 1 次；不涉及隐私，也没有多发。若要补记，在 `desktop/src/rainbowReports.ts` 里只在真正发出 `startup` 后再置 `initialized`。建议随下一个修改一起做，不阻塞合并。
2. **未在安装包里实测的项：** `generation_submitted/success/failure` 需要走完整的生成流程（合成后台只模拟登录和余额），本次用 `client-demo.ts` 和单元测试验证，没有在打包版里点生成。`DNT`/`Sec-GPC`（浏览器隐私模式）阻止发送的路径也只靠单元测试。
3. **与本 PR 无关的观察：** 右下角语音小窗仍写着 "OpenSkydive"（设置页里叫 "Rainbow 语音助手"），是品牌残留，建议交给品牌替换任务。
4. 合并前提醒：CEO 在 PR 上提的两条"必须修改"已由 `415d95a8` 处理（我没有复核其内容）；M8 阶段接收地址写死为回环地址，正式上线前要单独评审。
