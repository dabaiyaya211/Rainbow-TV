# M0-B 测试后台：部署与配置说明

> 对应任务 RAI-2。本文不含任何密钥。所有密钥只放在测试环境目录的 `*.secret.env` 文件里（权限 600，不在仓库内）。

## 一句话说明

测试后台由两部分组成，都跑在本机：

| 组件 | 作用 | 地址 |
| --- | --- | --- |
| **New API**（官方 v1.0.0-rc.53，未改源码） | 客户账户、余额、兑换码、在线充值、管理后台 | http://localhost:3300 |
| **Rainbow 生成任务服务**（我们自己的代码，`cloud/task-service`） | 视频生成任务：预扣 → 提交（只提交一次）→ 轮询 → 下载 → 按实际秒数扣费 / 失败退回；模型目录；对账 | http://localhost:3310 |
| 模拟造片工厂（仅测试用） | 假装成上游供应商，不产生费用 | http://127.0.0.1:3320（成片"CDN"在 :3321） |

客户的钱只存在 New API 里。任务服务通过 New API 的管理接口（`POST /api/user/manage` 的 `add_quota`，New API 内部是一次加锁的数据库事务）来预扣和退回。每一笔预扣、扣费、退回都记在任务服务自己的账本里，账本和 New API 余额可以逐笔对上。

```
客户端 ──► Rainbow 生成任务服务 ──► 供应商适配器（造片工厂 / 以后第二家）──► 上游
               │  账本：预扣 / 扣费 / 退回 + 采购成本
               └──► New API（客户余额、账户、兑换码、充值）
```

### 为什么不直接用 New API 自带的视频转发

New API 自带视频任务转发，但是：(1) 它不按"实际生成秒数"结算；(2) 它不保证"提交超时后不重提"（默认失败会换渠道重试）；(3) 不记录我们的采购成本。按规定，这些定制功能放在 New API 外面的独立服务里，New API 只通过配置和它公开的管理接口使用，不改源码（AGPLv3 无需公开我们的代码）。另外已把 New API 的 `RetryTimes` 设为 0，防止它自动重发请求。

## 测试环境目录（不在仓库里）

位置：`<项目目录>/rainbow-tv-testenv/`（在仓库目录旁边）

| 文件 / 目录 | 内容 |
| --- | --- |
| `bin/new-api-v1.0.0-rc.53` | 官方发布的程序（启动脚本会核对 sha256） |
| `newapi-data/new-api.db` | New API 数据库（SQLite） |
| `newapi.env` | New API 的 SESSION_SECRET / CRYPTO_SECRET（自动生成，600） |
| `admin.secret.env` | New API 管理员账号 `rtvadmin` 的密码、演示客户密码（600） |
| `task-service.secret.env` | 任务服务用的 New API 访问令牌（只有"读/改用户"权限，90 天有效）、服务密钥、管理密钥（600） |
| `task-service-data/` | 任务服务数据库 `tasks.db` 和下载的成片 `videos/` |
| `logs/` | 任务服务和模拟上游日志 |

## 启动 / 停止

```bash
cd Rainbow-TV                     # 仓库目录
export RTV_TESTENV=../rainbow-tv-testenv   # 相对路径也可以，脚本会自动换成绝对路径

# 1) New API（首次会下载官方程序并核对校验和）
setsid nohup cloud/newapi/start-local.sh > $RTV_TESTENV/newapi-stdout.log 2>&1 &

# 2) 首次：初始化管理员、关闭自动重发、建演示客户、给任务服务发访问令牌（可重复执行）
node cloud/newapi/bootstrap.ts

# 3) 任务服务（没有造片工厂密钥时，自动启用模拟上游）
setsid nohup cloud/task-service/scripts/start-local.sh > $RTV_TESTENV/start-task-service.out 2>&1 &

# 停止：结束对应进程
kill $(cat $RTV_TESTENV/task-service.pid) $(cat $RTV_TESTENV/mock-tokenfree.pid) ; pkill -f new-api-v1.0.0-rc.53
# 只按 PID 文件停止自己的进程；不要用 pkill 按名字匹配，会误杀别人在同一台机器上起的副本
```

需要 Node.js ≥ 24.2，没有其他依赖（不用 `npm install`）。

## 怎么验收（不懂代码也能做）

1. **打开 New API 后台**：浏览器访问 http://localhost:3300 ，用 `rtvadmin` 登录（密码在 `admin.secret.env`）。在"用户管理"里能看到 `demo-customer`（id=2）和它的余额。
2. **看测试记录**：[M0-B-test-record.md](M0-B-test-record.md)。它是脚本自动生成的，12 个场景都连着真实的 New API 余额跑：模型目录（客户只看到 3 个有价格的模型）、正常、时长变短、失败退款、失败但上游扣了我们的钱、重复提交、提交超时、提交 500、轮询 429/503、余额不足、把失败规则改成"跟上游走"、下架模型。开头核对"New API 实际少掉的钱 = 我们账本记的扣费合计"。
3. **自己重跑一遍**（约 1 分钟，不花钱）：
   ```bash
   set -a; source $RTV_TESTENV/task-service.secret.env; set +a
   RTV_DEMO_ACCOUNT=2 node cloud/task-service/scripts/e2e-newapi.ts --out /tmp/record.md
   ```
   跑完后，在 New API 后台刷新 demo-customer，余额会减少 $2.625（就是记录里写的扣费合计）。
4. **自动化测试**（30 项，含超时/重复提交防护、失败计费规则、下架开关、模型目录隐藏规则）：
   ```bash
   cd cloud/task-service && npm test
   ```

## 生成任务服务接口（测试版）

测试阶段的客户端鉴权是临时的：`Authorization: Bearer <RTV_SERVICE_KEY>` + `X-Rainbow-Account: <New API 用户 id>`。正式的客户登录（用客户自己的 New API 令牌）放到后续里程碑。

| 接口 | 说明 |
| --- | --- |
| `GET /api/models` | 模型目录：实时读取供应商 `GET /v1/models`（缓存 10 分钟），再合并价格表 `cloud/task-service/config/pricing.json`。**客户只看到在售的模型**：供应商有、但我们没定价的模型，以及价格表里标了 `"hidden": true` 或 `"alias_of"` 的模型，都不显示、也不能下单。这样供应商以后新增模型时，在我们定价之前客户看不到。 |
| `GET /api/account` | 当前余额（New API 额度；1 美元 = 500 000 额度） |
| `POST /api/generations` | 提交生成。必填 `client_request_id`（同一请求重试时必须用同一个值）、`model`、`prompt`、`duration`、`resolution`；可选 `ratio`、`reference_images`/`reference_videos`/`reference_audios`（HTTPS 数组）、`input_reference`、`last_frame`。返回 202 + 任务。余额不足 402；参数错误 400；同一编号换了内容 409。 |
| `GET /api/generations/{id}` | 查询状态 |
| `GET /api/generations/{id}/content` | 下载成片（成功后） |
| `GET /api/generations/{id}/ledger` | 这个任务的账本明细 |
| `GET /admin/reconcile` | 对账（管理密钥） |
| `GET /admin/generations[?status=submit_unknown,needs_review]` | 任务列表 / 待处理列表 |
| `GET /admin/generations/{id}` | 任务详情：上游编号、采购成本、账本、全部事件 |
| `POST /admin/generations/{id}/resolve` | 人工处理（见下） |
| `GET /admin/catalog` | 管理员看到的完整模型目录（含已下架、别名和没定价的，分别标 `hidden` / `aliasOf` / `unavailableReason`），以及价格表是否有改坏（`pricing_file_error`） |
| `POST /admin/catalog/refresh` | 立即重新读取供应商模型目录 |

任务状态：`queued`（排队）→ `running`（生成中）→ `downloading`（取回成片）→ `settling`（退款处理中）→ `succeeded` / `failed`；另有 `submit_unknown`（提交结果不明，等人工）和 `needs_review`（需要人工判断）。

## 计费规则

- **预扣**：提交前按"请求秒数 × 每秒售价"从 New API 余额里扣出来。余额不够就直接拒绝，不调用上游。
- **成功**：按实际生成秒数扣费（优先用供应商返回的 `video.duration`），最多不超过请求秒数；多预扣的部分退回。没有返回时长时按请求秒数收费，并在事件里记一笔。
- **失败**：按供应商配置的"失败计费规则"处理（见下一节），默认全额退回。上游明确拒绝提交（4xx，没建任务）、管理员确认没提交上去，一律全额退回。
- **采购成本**：每次成功都按"实际秒数 × 采购单价"记录美元成本（以微美元整数存储，不丢精度）。失败任务如果上游报告扣了我们的钱，也记下这笔成本（即使客户全额退回），对账能看出亏损。
- 售价/成本在 `config/pricing.json`；测试价：muse-video-2.0 成本 $0.03 售 $0.05/秒，omni-1.2-flash 成本 $0.10 售 $0.15/秒，seedance-2.5 成本 $0.65 售 $0.98/秒（售价是占位，等 CEO 定价）。
- **对账**：每个结束的任务都必须满足"预扣 = 扣费 + 退回"；`/admin/reconcile` 会列出任何不平的任务、结果不明的钱包操作、等待人工处理的任务。

## 失败计费规则（按供应商配置，2026-12-18 老板决定）

原则：**失败计费跟上游走**——上游失败不扣钱，就全额退给客户；上游扣了，就按上游实际扣的数扣客户。

在 `config/pricing.json` 的 `suppliers` 里给每家供应商配：

| 配置 | 含义 |
| --- | --- |
| `"failure_billing": "refund_all"`（**默认**） | 上游报告失败 → 客户全额退回。如果上游仍扣了我们的钱，只记成本，不向客户收。 |
| `"failure_billing": "follow_upstream"` | 上游报告扣了 N 秒（或 X 美元）→ 客户按 N 秒 × 我们的每秒售价付（不超过预扣），其余退回；上游报告扣 0 → 全额退回。 |
| `"failure_charge_unreported": "refund_all"`（默认）或 `"review"` | 仅在 `follow_upstream` 下有用：上游失败时**没说**扣没扣钱怎么办。`review` = 保留预扣、转人工；管理员对照供应商账单用 `{"action":"fail_and_charge","supplier_charged_seconds":N}`（或 `supplier_charged_usd`）结算，或用 `fail_and_refund` 全额退回。 |

**造片工厂目前用默认值 `refund_all`**。它的失败任务是否收费、在哪个字段返回，接口资料里没写；适配器已预留读取 `billed_seconds` / `charged_seconds` / `usage.seconds` / `charged_usd` / `cost_usd` 这些字段，M0-C 实测后再确定字段名和是否切换到 `follow_upstream`。

规则在处理每个失败任务的当下读取，改配置文件后**不用重启**，下一个失败任务就按新规则算。

## 模型下架开关（为 M0-C 预留，已可用）

在 `config/pricing.json` 里给某个模型加 `"hidden": true`，保存即生效（不用重启）：

- 客户的模型目录里不再出现；
- 新的生成请求返回 400（未知模型），不预扣、不调用上游；
- 已经在跑的任务不受影响，照常完成和结算；
- 删掉 `"hidden"` 即恢复上架。

**别名**：供应商给同一个模型保留的旧名字，用 `"alias_of": "<供应商id>/<正式模型id>"` 标记，永远对客户隐藏（避免同一个模型出现两次）。

**阶段 0 的模型上架情况（CEO 2026-12-18 决定）**

| 上游模型名 | 客户能否看到 / 下单 | 原因 |
|---|---|---|
| `muse-video-2.0` | ✅ 在售 | 有资料：720p，1–60 秒，采购 $0.03/秒 |
| `omni-1.2-flash` | ✅ 在售 | 有资料：720p，3–15 秒，采购 $0.10/秒 |
| `seedance-2.5` | ✅ 在售 | 有资料：480p/720p，4–30 秒，采购 $0.65/秒（阶段 0 测试只用 480p） |
| `muse-video` | ❌ 隐藏（`alias_of`） | 供应商资料写明是 muse-video-2.0 的旧名字 |
| `magi-2` | ❌ 隐藏（`hidden`） | 资料里没有价格和能力说明；拿到后在 `pricing.json` 补上价格/范围并删掉 `hidden` 即可上架 |
| `wan3-t` | ❌ 隐藏（`hidden`） | 同上 |

价格表如果改坏了（不是合法 JSON、规则值写错），服务会**忽略这次修改、继续用上一个正确版本**，并在 `GET /admin/catalog` 的 `pricing_file_error` 里提示。`quota_per_usd`（1 美元 = 多少额度）运行中不能改，必须重启。

## "同一任务只提交一次"的做法

1. 客户端必须带 `client_request_id`。同一账户同一编号永远只对应一个任务（数据库唯一约束），重复请求直接返回原任务，同时并发提交也只会成功一个。
2. 对上游只发一次 `POST /v1/videos`，同时带 `Idempotency-Key: <我们的任务号>`（上游若支持就能去重；不支持也无害，人工核对时能按它找到上游任务）。
3. 上游明确拒绝（4xx）或根本没连上 → 判定为"没建任务"，全额退回。
4. **超时、5xx、连接中途断开 → 结果不明，标记 `submit_unknown`，绝不自动重发**，预扣保留。管理员到供应商后台核对后：
   - 找到了上游任务：`{"action":"attach_upstream","upstream_id":"…"}`，系统接着按原编号轮询、下载、扣费；
   - 确认上游没有任务：`{"action":"not_submitted"}`，全额退回。
5. 轮询期间遇到 429/5xx/超时/404：继续查同一个编号，遵循 `Retry-After`，并指数退避（最长 60 秒）。超过 60 分钟还没结束 → `needs_review`，可用 `resume` 继续或 `fail_and_refund` 退款。
6. 服务重启：正在轮询的任务接着查原编号；重启那一刻正在提交的任务变成 `submit_unknown`（不重发）；正在退款的那一笔变成"结果不明"等人工确认（不会重复退款）。
7. 退款这一步每一笔都先"抢占"（数据库条件更新），保证同一笔退款不会发两次。这是测试中发现并修好的问题：最初版本里，管理员操作和后台轮询同时处理同一个任务时，会重复退款一次（New API 日志里多出一次 add_quota）。现在有专门的回归测试。

## 下载成片

- `GET /v1/videos/{id}/content` 带密钥请求；遇到跳转时手动跟随。**跳到别的域名时不带 Authorization**（测试里专门让模拟上游跳到另一个端口，验证"CDN"没收到密钥）。拒绝从 HTTPS 降级到 HTTP 的跳转。
- 边下载边计算 sha256，核对 Content-Length，先写临时文件再改名。上限默认 2 GB。
- 下载临时失败（5xx/超时）自动重试最多 6 次；成片过期（404/410）进入 `needs_review` 并保留预扣——因为上游很可能已经收了我们的钱，退不退客户需要人来定。

## 造片工厂密钥与连通性检查（2026-12-19 已完成）

密钥由老板在 Paperclip 密钥管理中填写，名称 `video_key`，在运行环境里是环境变量 `VIDEO_KEY`。检查脚本读取 `TOKENFREE_API_KEY` 或 `VIDEO_KEY`：

```bash
node --disable-warning=ExperimentalWarning cloud/task-service/scripts/check-upstream-models.ts --raw
```

这个脚本只调用 `GET /v1/models`，不会提交任何生成任务，不会产生费用；不会打印密钥。

**2026-12-19 的检查结果**（只调用了一次 `GET /v1/models`，没有提交生成任务）：

- `GET creative.tokenfree.dev/v1/models` → **HTTP 200，约 1 秒**。
- 返回 6 个模型：`seedance-2.5`、`omni-1.2-flash`、`muse-video`、`magi-2`、`wan3-t`、`muse-video-2.0`。
- 每个模型只有 `id / object / created / owned_by / type / display_name` 字段，**不返回时长范围、分辨率和价格**。

因此：

- 时长/分辨率范围和采购价写在 `config/pricing.json` 里（来自老板提供的接口资料），提交前就在我们这边拦下超范围请求，不再只靠上游返回 400。
- `muse-video` 是 `muse-video-2.0` 的旧名字，按别名隐藏；`magi-2`、`wan3-t` 资料里没有价格和范围，阶段 0 隐藏、不测试（CEO 2026-12-18 决定，见上方"阶段 0 的模型上架情况"）。以后要上架，在 `pricing.json` 补上采购价、售价和时长/分辨率范围并删掉 `hidden` 即可（不用改代码）。

**不要**在没有 CEO 批准测试花费上限之前，带着真实密钥启动任务服务（那会允许真实付费生成，属于 M0-C）。

## 已知限制 / 后续事项

- **部署位置**：现在在本机（WSL）上跑，只有本机能访问。上云需要公司云服务器和域名（由 CEO / 负责人开通），届时改为 HTTPS + 反向代理，并把 New API 的 `SESSION_COOKIE_SECURE`、`TRUSTED_PROXIES` 配好。没有 Docker，所以用的是官方单文件程序 + SQLite；上云后建议换 MySQL/PostgreSQL 并加定时备份。
- **客户鉴权**：测试版用共享服务密钥 + 账户 id，只适合内部测试。
- **New API 余额扣减**：New API 的减额接口不会拒绝扣成负数，所以我们先查余额再扣；同一账户的预扣在服务内是排队执行的，但如果将来部署多个任务服务实例，需要再加一层跨实例的锁。
- **造片工厂 `/v1/models` 只返回模型名**（已用真实密钥确认）：时长/分辨率/价格靠 `pricing.json` 维护，供应商调价或改范围时需要人工同步。
- **失败任务供应商是否收费、在哪个字段返回**：未知，M0-C 实测确认；在此之前造片工厂用"失败全额退回"。
- **只接入一家**：第二家供应商按 2026-12-18 决定暂不接入、不测试，只保留接入步骤说明（[adding-a-supplier.md](adding-a-supplier.md)）。
- **New API 版本**：v1.0.0-rc.53 属于候选版本（该项目近期只发 rc 版）。启动脚本固定了版本和校验和，升级时改脚本里的两行。
- **素材中转**（把客户本地素材变成上游可访问的 HTTPS 链接）不在本次范围，当前只接受客户已给出的公开 HTTPS 链接。

## 代码位置

| 路径 | 说明 |
| --- | --- |
| `cloud/newapi/start-local.sh` | 下载并校验官方 New API 程序、生成运行密钥、启动 |
| `cloud/newapi/bootstrap.ts` | 只通过 New API 公开接口完成初始化配置 |
| `cloud/task-service/src/tasks.ts` | 任务生命周期 + 账本（预扣/扣费/退回）+ 人工处理 + 对账 |
| `cloud/task-service/src/wallet.ts` | 余额接口：New API 实现 + 测试用本地实现 |
| `cloud/task-service/src/suppliers/` | 供应商适配器（`types.ts` 是统一约定，`tokenfree.ts` 是造片工厂） |
| `cloud/task-service/src/catalog.ts` | 模型目录（供应商 `/v1/models` + 价格表，含下架开关） |
| `cloud/task-service/config/pricing.json` | 价格、模型范围、下架开关、各供应商失败计费规则（改了即生效） |
| `cloud/task-service/mock/tokenfree-mock.ts` | 模拟造片工厂 |
| `cloud/task-service/test/flow.test.ts` | 自动化测试：主流程、超时/重复提交、并发退款（20 项） |
| `cloud/task-service/test/catalog-billing.test.ts` | 自动化测试：失败计费规则、下架开关、价格表热更新（9 项） |
| `cloud/task-service/scripts/e2e-newapi.ts` | 连真实 New API 的全流程测试，生成测试记录 |
| `cloud/task-service/scripts/check-upstream-models.ts` | 拿到密钥后的免费连通性检查 |
| [adding-a-supplier.md](adding-a-supplier.md) | 接入第二家供应商的步骤 |
