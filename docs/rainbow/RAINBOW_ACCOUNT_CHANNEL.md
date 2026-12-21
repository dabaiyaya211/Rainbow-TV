# "Rainbow 账户"通道（原型，M0-C / RAI-4）

> 状态：**阶段 1（M1-B，RAI-13）起为发行版默认**。只做视频生成。对接后台《Rainbow 统一接口 v1》（`docs/cloud/rainbow-api-v1.md`，RAI-3）。
> 编写：客户端工程师，2026-12-19。

## 一句话说明

发行版客户端里原来的"官方云端账户"已改为**只跟 Rainbow 后台说话**（不用设置任何环境变量）：登录、余额、模型列表、上传参考图、提交生成、排队进度、下载成片、关掉重开后接着完成，全部走 Rainbow 后台。上游供应商（造片工厂）的密钥只在后台，客户端只保存客户自己的 Rainbow 登录令牌。

**后台地址**集中在一个配置项：`shared/rainbow-config.ts` 的 `RAINBOW_DEFAULT_API_URL`（现在是测试后台 `http://127.0.0.1:3310`，云服务器准备好后只改这一行）。开发时环境变量 `RAINBOW_API_URL` 仍可覆盖它。

开发检出里设置 `RAINBOW_MODE=off` 可恢复官方原有行为（官方自动化测试就这样跑，用来检查合并官方新版本有没有弄坏东西）。**打包版不认这个开关**（构建时写死为 Rainbow 模式）。

## 客户怎么登录

客户端打开后，没登录就只显示**登录页**（输入 Rainbow 账号和密码）。登录成功后才进入首页；任何一个后台接口返回 401（令牌失效）就回到登录页；设置里的"退出登录"调用 `DELETE /api/session`。没有登录时无法提交生成。

- 登录调用 `POST /api/session`；密码只发给后台一次，客户端不保存、不记录。
- 只保存后台返回的令牌：桌面版经 Electron `safeStorage` 加密，放在 `…\rainbow-account\config.json`（`server/providers/rainbow-session.ts`，复用官方的 `desktop-account.ts`）。开发服务器没有 `safeStorage`，令牌只放内存，关掉就没了。无法加密保存时登录失败，并让这个新令牌作废。
- 错误提示：账号或密码错误（`invalid_credentials`）、账号开了二次验证请联系客服（`login_verification_required`）、服务暂不可用（`login_unavailable`，包括连不上后台）。手机验证码登录是以后的 M3。

## 兑换码充值与人民币显示（M4-A，RAI-32）

内测阶段客户用**兑换码**充值，不接在线支付。入口在"用量与费用"页的余额卡片下方（"兑换码充值"）：输入码 → 成功显示"到账 ¥100.00，当前余额 ¥100.00"；失败显示中文原因（格式不对、不存在、已使用、已过期、已作废、输错太多暂时限制、余额服务暂不可用、结果待核对、登录失效、连不上后台）。

- 客户端本机服务新增 `POST /api/account/rainbow/redeem`（`server/index.ts`），转给后台 `POST /api/redeem`；兑换码只发给后台一次，不保存、不写日志。
- 后台的 `GET /api/account` 现在带人民币余额（`balance.cny_fen`、`balance.cny`）。客户端有它就**显示 ¥**（侧边栏、用量页、账户菜单），没有就仍显示 $。
- 余额不足的提示改为"请在「用量与费用」页用兑换码充值，或联系客服"。
- 后台接口、换算规则和验收见 [`docs/cloud/M4-A.md`](../cloud/M4-A.md)。

## 开发用：启动脚本（Windows，仍保留）

1. 按 [BUILD_WINDOWS.md](BUILD_WINDOWS.md) 打出免安装版：`scripts\rainbow\build-windows.ps1 -DirOnly`。
2. 先关掉电脑上已经打开的 OpenTV（同一时间只能开一个）。
3. 启动 Rainbow 测试客户端：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\rainbow\start-rainbow-client.ps1 -ApiUrl http://127.0.0.1:3310 -Username <Rainbow 账号>
   ```
   脚本会问密码，用 `POST /api/session` 向 Rainbow 后台登录，只把拿到的令牌交给客户端。也可以由后台管理员发一个测试令牌，放在环境变量 `RAINBOW_ACCOUNT_TOKEN` 里再运行脚本（就不会问密码）。
4. 客户端左下角显示"Rainbow 账户 N · 云端余额 $x"，就说明连上了。

启动脚本会给客户端单独的设置目录和项目目录（默认 `%LOCALAPPDATA%\RainbowTV-test`），不会动电脑上已装 OpenTV 的项目和 OpenDesign 登录。窗口配置目录（`%APPDATA%\OpenTV`）在 M1 改品牌之前仍是共用的。

## 客户端做了什么

| 功能 | 做法 |
|---|---|
| 登录 | 用后台发的会话令牌（`Authorization: Bearer …`）。退出 = 调 `DELETE /api/session` 让令牌作废。 |
| 模型列表 | **完全来自** `GET /api/models`。客户端不内置任何模型。后台隐藏的模型不出现；提交前再拉一次最新列表，模型已被隐藏就直接拒绝（不上传、不下单、不扣费）。后台若返回 `409 model_unavailable`，也会刷新列表并提示。 |
| 默认参数 | 用目录里的 `defaults`：**5 秒、最低质量、最低分辨率**（老板 2026-12-18 决定）。客户端不写死数值。 |
| 本机参考图 | `POST /api/assets` 上传原始字节（PNG/JPEG/WebP，≤10 MB），拿到素材编号。首帧放 `input_reference`，尾帧放 `last_frame`，其它参考图放 `reference_images`。每次生成都重新上传（后台在任务结束后会删除素材）。 |
| 只下单一次 | 每次生成带一个订单编号 `client_request_id`。提交超时或断网时，先按编号查询（`GET /api/generations?client_request_id=…`），查到就接着用原订单；查不到才用**同一个编号**重发。后台保证同一编号只建一个任务。 |
| 排队进度 | 按 `stage` / `progress` / `poll_after_ms` 轮询，界面显示"Rainbow 排队中 / 生成中 50% / 正在取回成片 / 后台正在核对"。 |
| 成片存回本机 | `GET …/content` 下载，核对 SHA-256，存到项目的 `assets/videos/`。存好后约 3 秒调用 `DELETE …/content` 让后台删掉副本（关掉重开后恢复的成片，在同一次检查里就删）；如果客户端在这几秒内被关掉，下次启动时补删。 |
| 关掉重开 | 订单一提交成功就记到项目里（`project.json` 的 `videoOrders`）。客户端每次启动后约 3 秒、之后每分钟检查一次本账户未完成的订单：**只查询和下载，从不重新提交**。 |
| 网络代理 | 后台在本机（`127.0.0.1`）时直接连接，不经过系统代理（有些电脑开着 VPN 代理会拦住本机地址）。 |

## 代码位置（改动集中，方便合并官方新版本）

| 文件 | 说明 |
|---|---|
| `server/providers/rainbow-account.ts`（新增） | 通道的全部逻辑 |
| `server/rainbow-recovery.ts`（新增） | 启动后自动恢复未完成订单、清理后台副本 |
| `server/providers/opendesign.ts`（官方文件，+28 行，其中注释 13 行） | 在 13 个入口各加一行"配置了 Rainbow 就交给 Rainbow"，都带 `// Rainbow` 注释：登录状态、令牌、工作流账户、模型列表（2 处）、生成视频、恢复订单、登录、退出、清缓存；并让 Link 文字模型和会话身份在 Rainbow 模式下返回空（防止把令牌发给 OpenDesign） |
| `server/index.ts`（官方文件，+4 行） | 启动 / 停止自动恢复 |
| `scripts/rainbow/start-rainbow-client.ps1`（新增） | Windows 启动脚本（登录 + 隔离数据目录） |
| `scripts/rainbow/client-e2e.ts`（新增） | 对真实 Rainbow 后台的端到端检查，自动生成验收记录 |
| `server/providers/rainbow-session.ts`（新增） | 登录令牌的加密保存 / 读取 / 清除 |
| `shared/rainbow-config.ts`（新增） | 发行版开关：后台地址、Rainbow 模式、是否显示第三方密钥入口 / 在线支付 / 官方社区入口 |
| `web/src/components/chrome/RainbowLoginPage.tsx`（新增）、`web/src/i18n/rainbow-login.ts`（新增） | 登录页和中英文文案 |
| `tests/rainbow-account.test.ts`、`tests/rainbow-login.test.ts`、`tests/fixtures/rainbow-backend.ts`（新增） | 自动化测试 |

合并官方新版本时，只要 `opendesign.ts` 里这些函数名还在，把带 `// Rainbow` 的行重新加回去即可（`git grep -n "Rainbow" server/providers/opendesign.ts server/index.ts`）。

## 怎么验收

- **自动化测试**（不需要后台，约 1 分钟）：`node --experimental-strip-types --test tests/rainbow-account.test.ts`
- **连真实后台的端到端检查**（后台用模拟上游时不花钱）：
  ```bash
  RAINBOW_API_URL=http://127.0.0.1:3310 RAINBOW_ACCOUNT_TOKEN=<测试令牌> \
    node --experimental-strip-types scripts/rainbow/client-e2e.ts --yes --mock --out record.md
  ```
  不加 `--yes` 只检查登录和模型列表，不下单。后台接的是真实供应商时，每次运行都会真实扣费，只能在批准的测试花费内使用（真实生成由 RAI-3 统一安排）。

## 已知限制（原型）

- **手机验证码登录**：还没有（M3）。
- **会话过期的发现时间**：客户端每 30 秒（和窗口重新获得焦点时）检查一次登录状态；生成过程中遇到 401 会立刻忘掉令牌，下一次检查回到登录页。
- **只支持视频**。图片、配音、文字模型在 Rainbow 模式下不显示。参考视频输入暂不支持。
- **品牌文字**：一些提示仍写着 "OpenDesign"（例如模型下架后旧节点的英文报错），属于 M1 品牌化范围。
- **崩溃窗口**：如果客户端恰好在"后台已建任务、但本机还没记下订单"的一瞬间崩溃，那个任务不会自动出现在画布上（后台仍会生成、扣费，可在后台查到）。概率很低；要彻底解决需要先把订单编号写到本机再提交，涉及官方工作流代码，留到正式版。
- **取消**：阶段 0 后台不支持取消（造片工厂没有取消接口）。客户端的"停止"只停止本机等待：后台仍会生成并扣费，客户端下次检查时会把成片存回来。
