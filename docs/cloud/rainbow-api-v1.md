# Rainbow 统一接口 v1（客户端 / 以后的网站版共用）

> 对应任务 RAI-3（M0-C）。实现代码：`cloud/task-service`（New API 旁边的独立服务，不改 New API 源码）。
> 本文是客户端对接的唯一依据；字段以本文为准。M0-B 文档里的旧字段仍保留一段时间（标"兼容"），新代码不要用。

## 0. 总原则

- 客户端**只跟 Rainbow 后台说话**，只持有客户自己的 Rainbow 登录凭证（会话令牌）。上游供应商密钥只在后台。
- 客户端**不选供应商**。模型目录是一张合并的列表；阶段 0 只有造片工厂的模型。模型 `id` 当作不透明字符串原样传回（现在形如 `tokenfree/seedance-2.5`，以后可能变）。显示名用 `display_name`。
- 所有数值（时长范围、分辨率、质量档位、默认值、单价）都从模型目录取，**客户端不写死**。
- 金额单位：`quota`（额度，整数）。`1 美元 = quota_per_usd 额度`（测试环境 500 000）。接口同时给出 `usd` 方便显示。
- 时间：毫秒时间戳（UTC）。
- 错误格式统一：`{"error": {"code": "<固定错误码>", "message": "<给人看的说明>"}}`。客户端按 `code` 判断，不要解析 `message`。

测试环境地址：`http://127.0.0.1:3310`（只在跑后台的那台电脑上可访问；Windows 访问 WSL 里的服务用同一个地址）。

## 1. 登录（会话）

### `POST /api/session` 登录
请求：`{"username": "...", "password": "..."}`（就是客户在 New API 的账号密码，后台去 New API 核对，不保存密码）

成功 `201`：
```json
{"token": "rtv_…", "account_id": "2", "expires_at": 1800221892000}
```
之后每个请求带 `Authorization: Bearer rtv_…`。令牌默认 30 天有效。后台只存令牌的哈希。

| 错误码 | HTTP | 客户端怎么做 |
|---|---|---|
| `invalid_credentials` | 401 | 提示"账号或密码错误，或账号已停用" |
| `login_verification_required` | 403 | 账号开了二次验证，阶段 0 客户端不支持，提示联系客服 |
| `login_unavailable` | 503 | 稍后重试 |

### `DELETE /api/session` 退出
令牌立即作废，返回 `204`。

任何接口返回 `401 unauthorized` = 令牌失效，回到登录页。

> 测试工具另有一种内部鉴权（共享服务密钥 + `X-Rainbow-Account`），**客户端不要用**，以后会删掉。测试账号也可以由管理员用 `POST /admin/accounts/{id}/sessions` 直接发令牌。

## 2. 账户 / 余额

### `GET /api/account`
```json
{"account_id": "2", "balance": {"quota": 4987500, "usd": 9.975}, "quota_per_usd": 500000}
```
（兼容字段 `balance_quota` / `balance_usd` 会保留一段时间。）充值、兑换码在 New API 页面完成，阶段 0 客户端只显示余额。

## 3. 模型目录

### `GET /api/models`
只返回**现在能下单的模型**。被下架（隐藏）、没定价、供应商暂时不提供的模型都不返回。

```json
{
  "object": "list",
  "fetched_at": 1797630000000,
  "data": [
    {
      "id": "tokenfree/seedance-2.5",
      "object": "model",
      "display_name": "Seedance 2.5",
      "durations": {"min": 4, "max": 30},
      "resolutions": ["480p", "720p"],
      "qualities": ["standard"],
      "ratios": null,
      "inputs": ["reference_images", "input_reference", "last_frame"],
      "defaults": {"seconds": 5, "resolution": "480p", "quality": "standard"},
      "price_per_second": {"quota": 490000, "usd": 0.98}
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `durations` | 秒数范围 `{min, max}`（`null` = 不限）。如果模型只接受固定几个时长，会多一个 `allowed: [5, 10]`，此时只能选其中之一。 |
| `resolutions` | 支持的分辨率，**从低到高**。 |
| `qualities` | 质量档位，**从低到高**。供应商没有质量档位时是 `["standard"]`，不会是空数组。 |
| `ratios` | 支持的画面比例，`null` = 未限定（不传即可）。 |
| `inputs` | 这个模型接受哪些参考素材：`reference_images`（参考图，可多张）、`input_reference`（首帧）、`last_frame`（尾帧）。不在列表里的不要传。 |
| `defaults` | 后台算好的默认值：**5 秒**（模型不支持 5 秒时取范围内最接近的）、**最低质量**、**最低分辨率**。客户端直接用它作为表单默认值。 |
| `price_per_second` | 每生成 1 秒向客户收的价格。预估费用 = 单价 × 秒数。 |

目录在后台缓存 10 分钟；客户端可以每次打开生成面板时拉一次。

**模型下架**：后台改配置即生效，不用发新版客户端。下架后目录里立即不再出现；如果客户端用旧目录提交，会收到 `409 model_unavailable`（见第 5 节），此时**刷新目录并提示用户**。已在生成中的任务不受影响。

## 4. 素材中转（本机参考图）

供应商只能从公网 HTTPS 链接下载参考图。客户端先把本机图片传给后台，拿到 `asset_id`，提交生成时用 `asset_id` 代替链接。后台会生成**带签名、限时**（默认 2 小时）的下载链接交给供应商；**生成结束后后台删除这张图**。

### `POST /api/assets` 上传
- 请求体：图片原始字节（不是 multipart，不是 base64）。
- `Content-Type`：`image/png`、`image/jpeg` 或 `image/webp`（后台会检查文件头，改扩展名没用）。
- 可选 `X-Filename`：原文件名（URL 编码），只用于显示。
- 大小上限：默认 10 MB。

成功 `201`：
```json
{"id": "asset_3f2a…(32位)", "object": "asset", "kind": "image", "content_type": "image/png",
 "bytes": 104857, "sha256": "…", "filename": "ref.png", "created_at": 1797630000000,
 "expires_at": 1797716400000, "used": false, "deleted": false, "deleted_at": null}
```
`expires_at`：如果一直没被使用，到这个时间自动删除（默认 24 小时）。被生成任务用过之后，`expires_at` 变 `null`，改为"任务结束后删除"。

| 错误码 | HTTP | 说明 |
|---|---|---|
| `unsupported_media_type` | 415 | 不是 PNG/JPEG/WebP |
| `payload_too_large` | 413 | 超过大小上限 |

### `GET /api/assets/{id}` 查看状态 · `DELETE /api/assets/{id}` 提前删除
删除正在被生成任务使用的素材会返回 `409 asset_in_use`（任务结束后会自动删）。

### 在生成请求中使用
`reference_images` 数组里的每一项、`input_reference`、`last_frame`，都可以写 `asset_id` 或公网 HTTPS 链接（参考视频/音频只接受 HTTPS 链接）。同一张图可以同时用在多个字段。

| 错误码 | HTTP | 说明 |
|---|---|---|
| `asset_unavailable` | 400 | 素材不存在、不属于这个账户、或已被删除（重新上传） |
| `asset_relay_unavailable` | 503 | 后台暂时没有可供外网访问的链接地址，带参考图的生成暂不可用；**没有扣费**。可以稍后再试，或不带参考图 |

## 5. 生成任务

### `POST /api/generations` 提交
```json
{
  "client_request_id": "c1b9…",
  "model": "tokenfree/seedance-2.5",
  "prompt": "彩虹下的小城，镜头缓慢推进",
  "duration": 5,
  "resolution": "480p",
  "quality": "standard",
  "ratio": "16:9",
  "reference_images": ["asset_…"],
  "input_reference": "asset_…",
  "last_frame": "asset_…"
}
```
- **必填**：`client_request_id`、`model`、`prompt`。`duration` / `resolution` / `quality` 不传就用目录里的 `defaults`。
- `client_request_id`：客户端为"这一次生成"生成的唯一编号（1–128 位，字母数字和 `._:-`），**提交前先存到本机**。网络超时、客户端崩溃后重试时**必须用同一个值**——后台保证同一编号只创建一个任务、只向供应商提交一次。
- 提交成功时后台已经按"单价 × 秒数"从余额里**预扣**。

| 结果 | HTTP | 说明 / 客户端怎么做 |
|---|---|---|
| 新任务 | 202 | 返回生成任务对象（见下），开始轮询 |
| 重复提交（同编号同内容） | 200 | 返回原任务，带 `"idempotent_replay": true` |
| `invalid_request` | 400 | 缺字段、格式错 |
| `invalid_parameters` | 400 | 时长/分辨率/质量/比例超出该模型范围，或传了模型不支持的素材字段。**不用刷新目录**，提示用户改参数 |
| `insufficient_balance` | 402 | 余额不足（带 `required_quota`、`balance_quota`），提示充值 |
| `model_unavailable` | 409 | 模型已下架/不存在/暂不可用。**刷新目录并提示用户** |
| `idempotency_conflict` | 409 | 这个 `client_request_id` 已用于另一个不同的请求（客户端 bug） |
| `wallet_unavailable` | 503 | 余额服务暂时不可用，没有扣费，可稍后重试（用新的 `client_request_id` 也可以） |
| `spend_cap_reached` | 503 | 仅测试环境：采购花费到达测试上限，没有扣费 |

所有 4xx/503 情况都**没有扣费、没有提交到供应商**（`hold_outcome_unknown` 除外，见下）。

### 生成任务对象
```json
{
  "id": "gen_…", "object": "generation", "client_request_id": "c1b9…",
  "status": "running", "stage": "running", "progress": 50,
  "model": "tokenfree/seedance-2.5", "resolution": "480p", "quality": "standard",
  "requested_seconds": 5, "actual_seconds": null, "billed_seconds": null,
  "price_per_second": {"quota": 490000, "usd": 0.98},
  "hold_quota": 2450000, "charged_quota": 0, "released_quota": 0, "charged_usd": 0,
  "error": null,
  "poll_after_ms": 5000,
  "content": null,
  "content_deleted_at": null,
  "created_at": 1797630000000, "completed_at": null
}
```

`stage` 是给界面用的简化状态（`status` 是后台详细状态，排查问题用）：

| `stage` | 对应 `status` | 界面显示建议 |
|---|---|---|
| `queued` | created / submitting / queued | 排队中 |
| `running` | running | 生成中（有 `progress` 时显示百分比） |
| `finishing` | downloading / settling | 正在取回成片 |
| `succeeded` | succeeded | 完成，可下载 |
| `failed` | failed | 失败，显示 `error.message`；费用已按规则退回（看 `released_quota`） |
| `attention` | submit_unknown / needs_review | "处理中，后台正在核对"——**不要重新提交**，继续轮询；钱暂时冻结，核对后会结算或退回 |

- `poll_after_ms`：建议的轮询间隔（结束后为 `null`）。生成通常要几分钟。
- 结算：成功后按实际秒数扣费（最多扣到请求的秒数），多预扣的退回。失败按供应商的失败计费规则处理（造片工厂目前：全额退回）。

### `GET /api/generations/{id}` 查询单个任务

### `GET /api/generations` 列表 / 恢复
| 参数 | 说明 |
|---|---|
| `active=true` | 只列需要客户端继续处理的：没结束的任务 + 已成功但成片还没取走的任务。**客户端启动时调用一次，恢复所有未完成的任务。** |
| `client_request_id=…` | 按客户端编号查找。提交超时、不知道有没有创建成功时，**先用它查**，查不到再用同一个编号重新提交 |
| `limit` | 默认 50，最大 200 |

### 成片取回
1. `GET /api/generations/{id}/content`：下载 mp4。响应头 `X-Content-SHA256` 和任务对象里的 `content.sha256` 一致，客户端存到本机后核对。
2. 核对无误后调用 `DELETE /api/generations/{id}/content`：后台删除自己的副本（后台不长期保存客户成片）。之后再下载返回 `410 content_deleted`。
3. 客户端一直不来取的话，后台在 `content.expires_at`（默认完成后 72 小时）自动删除。

`content` 对象：`{"url": "/api/generations/{id}/content", "bytes": 1234567, "sha256": "…", "content_type": "video/mp4", "expires_at": …}`；没有成片或已删除时为 `null`。

### `GET /api/generations/{id}/ledger` 这个任务的扣费明细
预扣（hold）/ 扣费（capture）/ 退回（release）逐笔列出，供"费用明细"页面使用。

### 取消
阶段 0 **不支持取消**：造片工厂没有取消接口，提交后会照常生成并计费。界面上不要放"取消"按钮（可以放"隐藏"）。

## 6. 客户端标准流程

```
启动 ──► 有令牌? ──否──► POST /api/session
   │
   ├─► GET /api/generations?active=true  ──► 恢复每个任务：没结束的继续轮询，已成功的去取成片
   ├─► GET /api/models                   ──► 表单默认值 = defaults
   │
提交 ──► (有本机参考图) POST /api/assets ──► 得到 asset_id
     ──► 生成 client_request_id 并存本机
     ──► POST /api/generations
          ├─ 202/200 ──► 按 poll_after_ms 轮询 GET /api/generations/{id}
          ├─ 409 model_unavailable ──► 刷新目录 + 提示
          ├─ 超时/断网 ──► GET /api/generations?client_request_id=… ──► 有就接着轮询；没有就用同一个编号重新 POST
          └─ 其它错误 ──► 按错误码提示
完成 ──► GET …/content ──► 存本机、核对 sha256 ──► DELETE …/content
```

## 7. 管理接口（运维 / 验收用，客户端不用）

需要 `Authorization: Bearer <管理密钥>`。

| 接口 | 说明 |
|---|---|
| `GET /admin/catalog` / `POST /admin/catalog/refresh` | 完整目录（含已下架）/ 立即重读供应商目录 |
| `GET /admin/generations[?status=…]` / `GET /admin/generations/{id}` | 任务列表 / 详情（含上游编号、采购成本、账本、事件、素材下载次数） |
| `POST /admin/generations/{id}/resolve` | 人工处理（见 M0-B 文档） |
| `GET /admin/reconcile` | 对账 |
| `GET /admin/spend` | 采购花费汇总和测试上限剩余额度 |
| `GET /admin/assets` | 素材列表、中转链接地址、被供应商下载的次数 |
| `POST /admin/accounts/{id}/sessions` | 给测试账户直接发会话令牌 |

## 8. 错误码总表

| code | HTTP | 场景 |
|---|---|---|
| `unauthorized` | 401 | 没登录 / 令牌失效 |
| `invalid_credentials` | 401 | 登录账号密码错 |
| `login_verification_required` | 403 | 账号需要二次验证（阶段 0 不支持） |
| `login_unavailable` | 503/501 | 登录服务不可用 |
| `invalid_request` | 400 | 请求格式错 |
| `invalid_parameters` | 400 | 参数超出模型范围 |
| `asset_unavailable` | 400 | 素材不可用 |
| `insufficient_balance` | 402 | 余额不足 |
| `not_found` | 404 | 不存在（或不属于你） |
| `not_ready` | 404/409 | 成片还没好 |
| `model_unavailable` | 409 | 模型下架/不存在 → 刷新目录 |
| `idempotency_conflict` | 409 | 编号被用于不同请求 |
| `asset_in_use` | 409 | 素材正被使用，不能删 |
| `content_deleted` | 410 | 成片已从后台删除 |
| `payload_too_large` | 413 | 上传太大 |
| `unsupported_media_type` | 415 | 上传格式不对 |
| `wallet_unavailable` | 503 | 余额服务不可用，未扣费 |
| `hold_outcome_unknown` | 503 | 余额服务没确认预扣结果，后台人工核对；任务处于 `attention` |
| `asset_relay_unavailable` | 503 | 带参考图的生成暂不可用，未扣费 |
| `spend_cap_reached` | 503 | 测试花费上限已到，未扣费 |
| `internal_error` | 500 | 后台错误 |
