# RAI-56：文字 AI 后端线

任务：任务服务文字 AI 接口 + token 计量 + 注册赠送 + 配置。  
对应 PR：`rainbow/rai56-text-backend` → main。

---

## 实现了什么

### 新增接口（`cloud/task-service`）

| 路径 | 方法 | 说明 |
|---|---|---|
| `GET /api/text/models` | 客户 | 文字模型列表（已配置且有价格的才显示） |
| `POST /api/text/chat` | 客户 | OpenAI 兼容聊天，支持流式和非流式 |
| `GET /api/text/requests` | 客户 | 本账号的文字请求记录（最近 50 条） |
| `GET /api/text/requests/:id` | 客户 | 单次请求详情 |
| `GET /admin/text/models` | 管理员 | 完整模型列表（含未配置的档位） |
| `GET /admin/text/requests[?account=…]` | 管理员 | 全部文字请求，含完整 request 和账本 |
| `GET /admin/text/requests/:id` | 管理员 | 单次请求完整视图 |
| `GET /admin/accounts/:id/gift` | 管理员 | 查询账号的赠送额度 |
| `POST /admin/accounts/:id/gift` | 管理员 | 追加账号赠送额度（`{"amount_quota": N}` 或 `{"quota": N}` 或 `{"usd": N}`） |
| `GET /api/account` | 客户 | 新增 `gift` 字段（已赠/剩余/折算人民币） |

### 计费逻辑

```
POST /api/text/chat
  → 估算输入 token 数 × 单价 + max_output_tokens × 单价 → hold
  → 若赠送额度够，hold 只取 hold - gift_remaining（可为 0）
  → 调用上游（sub2api /v1/chat/completions）
  → 按实际 token 计费：先扣赠送额度，再从 hold 里扣钱包
  → 多退少补（hold 未用部分退回）
  → 上游失败 → 释放全部 hold，赠送额度不动
```

### 注册赠送

- 首次使用文字接口时惰性发放，每账号一次，幂等（`gift_grants` 表，`INSERT OR IGNORE`）。
- 金额读 `pricing.json` 的 `text.gift_usd`，默认 `$2`，热更新无需重启。
- 管理员可用 `POST /admin/accounts/:id/gift` 追加（例如活动补偿）。

### 新增数据库表

- `gift_grants`：每账号一行，记录已发总额和剩余额度。
- `text_requests`：每次文字请求一行，含 tier、token 用量、扣费明细。
- `text_ledger`：文字账单审计行（hold / capture / release / gift）。

### 配置

所有配置通过环境变量或 `pricing.json` 控制，不写死：

| 环境变量 | 说明 | 默认值 |
|---|---|---|
| `RTV_TEXT_UPSTREAM_URL` | sub2api OpenAI 兼容端点，例如 `http://127.0.0.1:3350/v1` | `${SUB2API_URL}/v1`（若未设则文字功能关闭） |
| `RTV_TEXT_UPSTREAM_KEY` | sub2api API key（用于 `Authorization: Bearer …`） | 未设则关闭 |
| `RTV_TEXT_ENABLED` | `0` 整体关闭文字功能 | 默认开启 |
| `RTV_TEXT_TIMEOUT_MS` | 上游请求超时（毫秒） | `120000` |

`pricing.json` 中的 `text` 段（热更新，改后无需重启）：

```json
{
  "text": {
    "gift_usd": 2,
    "default_max_output_tokens": 4096,
    "default_markup": 1.5,
    "models": {
      "default_tier": "default",
      "pro_tier": "pro",
      "tiers": {
        "default": {
          "upstream_model": "deepseek-v4.1-flash",
          "price_usd_per_1m_input_tokens": 0.3,
          "price_usd_per_1m_output_tokens": 1.2,
          "max_output_tokens": 8192,
          "display_name": "DeepSeek V4.1 Flash"
        },
        "pro": {
          "upstream_model": "",
          "_note": "留空 = 未配置/隐藏；上线前在此填写 GPT-5 或其他高档模型"
        }
      }
    }
  }
}
```

---

## 验收方法（模拟上游）

### 前置条件

```bash
cd cloud/task-service
RTV_DATA_DIR=/tmp/rtv-demo RTV_SERVICE_KEY=sk1 RTV_ADMIN_KEY=ak1 \
  RTV_RELAY_SECRET=rs1 RTV_WALLET=local \
  RTV_TEXT_UPSTREAM_URL=http://127.0.0.1:MOCK_PORT/v1 \
  RTV_TEXT_UPSTREAM_KEY=mock-key \
  node --experimental-transform-types src/main.ts &
```

（也可以直接跑单元测试：`node --test --experimental-transform-types test/*.test.ts`，所有 7 个文字用例都通过。）

### 完整演示流程

```
# 1. 准备账号（本地钱包，$10 初始）
POST /admin/accounts/user1/sessions       → { token: "rtv_…" }

# 2. 注册前：gift 为 0
GET  /api/account  (Authorization: Bearer rtv_…)
  → gift.granted_quota: 0

# 3. 首次文字调用 → 自动发放 $2 赠送额度
POST /api/text/chat
  { "client_request_id": "demo-1",
    "messages": [{"role":"user","content":"你好"}] }
  → 200: { rainbow: { tier: "default", charge_quota: N, gift_quota: N, wallet_quota: 0 } }

# 4. 赠送余额减少，钱包余额不变（费用从 gift 里扣）
GET  /api/account
  → gift.granted_quota: 1_000_000 (=$2)
  → gift.remaining_quota: 1_000_000 - N
  → balance_quota: 5_000_000 (=$10, 未动)

# 5. 赠送用完后，同一账号再次发起 → 从钱包扣
# （测试用：UPDATE gift_grants SET remaining_quota=0 WHERE account_id='user1'）
POST /api/text/chat { "client_request_id": "demo-2", "messages": [...] }
  → 200: { rainbow: { gift_quota: 0, wallet_quota: M } }

GET  /api/account
  → balance_quota: 5_000_000 - M

# 6. 钱包余额不足 → 402 insufficient_balance
# 置余额为 0 后：
POST /api/text/chat { "messages": [...] }
  → 402: { error: { code: "insufficient_balance" } }

# 7. 幂等：重复发相同 client_request_id → 返回首次结果，上游只调一次
POST /api/text/chat { "client_request_id": "demo-1", "messages": [...] }
  → 200: { idempotent_replay: true }

# 8. 上游失败退款
# （测试时在 mock 注入 500 错误）
POST /api/text/chat { "messages": [...] }
  → 502; GET /api/account → balance 恢复到扣前
```

---

## 上线前老板需要在 sub2api 后台配置的清单

1. **创建「Rainbow文字」渠道**  
   在 sub2api 后台 → 渠道管理 → 新增渠道，类型选 `OpenAI`，填入上游模型供应商（DeepSeek / OpenAI 等）的 Base URL 和 API Key，记录渠道 ID。

2. **创建「Rainbow后台」API Key**  
   在 sub2api → 令牌管理 → 新建令牌，不绑定用户，赋予渠道调用权限。把这个 key 填入部署环境变量 `RTV_TEXT_UPSTREAM_KEY`。

3. **配置 `RTV_TEXT_UPSTREAM_URL`**  
   设为 sub2api 的 OpenAI 兼容端点，例如 `https://api.your-sub2api.com/v1`。

4. **确认 `pricing.json` 里的 `text.tiers.default.upstream_model`**  
   填写 sub2api 渠道能识别的模型名（例如 `deepseek-chat` 或 `gpt-4o-mini`）。  
   高档模型：在 `tiers.pro.upstream_model` 填入对应模型名（填空则 pro 档隐藏）。

5. **确认赠送金额**  
   `pricing.json` 的 `text.gift_usd`，默认 `2`（2 美元等值），改完热生效无需重启。

6. **（可选）调整单价**  
   `tiers.default.price_usd_per_1m_input_tokens` / `price_usd_per_1m_output_tokens`，  
   改完热生效，不影响历史已扣费记录。

---

## 单元测试覆盖情况

```
▶ text AI
  ✔ models endpoint lists default tier; pro hidden when unconfigured
  ✔ gift granted once on first use; charge splits gift then wallet
  ✔ idempotent replay: same client_request_id returns same request, no double charge
  ✔ insufficient balance -> 402, nothing charged upstream
  ✔ upstream failure releases the whole hold (wallet refunded)
  ✔ streaming request settles with usage from the stream
  ✔ unknown model -> 400
✔ text AI
总计 66 个测试，全部通过，0 失败。
```
