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
POST /api/text/chat（持账号锁执行冻结）
  → 估算输入 token 数（UTF-8 字节数 ÷ 3，对中文保守）× 单价 + max_tokens × 单价 → 预估
  → 在账号锁内原子扣减赠送额度 min(预估, 剩余赠送)，记为 gift_hold_quota
  → 钱包冻结 max(0, 预估 - gift_hold_quota)
    → 钱包余额不足 → 把已扣的赠送额度原路退回，返回 402
  → 释放账号锁；发起上游请求
  → 按实际 token 计费：gift_hold 先用，不足部分再从钱包 hold 里扣
    → 未用完的 gift_hold 退回 gift_grants，未用完的 wallet hold 解冻
  → 上游失败 → gift_hold 全退、wallet hold 全解冻，赠送池不变
```

**并发安全**：赠送额度在冻结阶段就原子扣减，并发的两个请求各自看到扣减后的余额，
不会出现"都判断不用冻结钱包"的漏洞。账号锁仅持有到请求发出为止，不阻塞流式传输。

### token 估算说明

输入用 UTF-8 字节数 ÷ 3 保守估算（约 1 token/中文字，4 chars/token 英文）。  
相比旧版 chars/4，对中文长提问少欠费，同时不过度冻结英文用户的钱包。

### 注册赠送

- 首次使用文字接口时惰性发放，每账号一次，幂等（`gift_grants` 表，`INSERT OR IGNORE`）。
- 金额读 `pricing.json` 的 `text.gift_usd`，默认 `$2`，热更新无需重启。
- **注意：当前实现在"首次使用文字功能"时发放，与注册时间无关。**  
  因此平台上已有账号第一次使用文字功能时也会收到 $2 赠送额度。  
  如需只给上线后新注册的用户发放，需要在 `accounts` 表里增加注册时间字段做判断。  
  这是一个产品决策，待老板确认（见文末 §待决定事项）。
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
  ✔ stream ending without a usage chunk releases the hold and charges nothing
  ✔ unknown model -> 400
  ✔ partial gift consumption: charge larger than remaining gift uses partial gift then wallet
  ✔ two concurrent streaming requests cannot both rely on the same gift: second must hold wallet
✔ text AI
总计 69 个测试，全部通过，0 失败。
```

---

## 异常状态处理（运营手册）

文字请求可能停在以下非正常状态，需要运营人员处理：

### `needs_review`（`stream_interrupted` / 客户端中途断开）

客户端中途断开流式连接（或流读到一半上游断开）时，请求会进入 `needs_review`，
此时赠送预留（`gift_hold_quota`）和钱包冻结（`hold_quota`）都还挂着。

处理方法：

1. `GET /admin/text/requests?status=needs_review` 查出待处理请求。
2. 看上游是否已产生费用（对照上游用量记录或 `text_requests.error_message`）：
   - 上游确实产生了费用 → 用管理端结算接口按实际用量收尾；
   - 上游未产生费用 → 调用释放（release）管理端接口，全额退回冻结。
3. 每次处理后核对 `text_ledger` 中该请求的 hold/capture/release 三行是否配平。

### `wallet_status: unknown`

结算时钱包接口无响应的请求，账本记录 `unknown`。按现有钱包运维手册处理（参考 M4-A 兑换码的 unknown 流程）。

---

## 待决定事项（需老板确认）

赠送额度当前的发放时点是"账号**首次使用文字功能**"，不是"注册"。

- **方案 A（现状）**：所有账号（含上线前的老账号）第一次用文字功能时都收到 $2。实现简单，老用户体验好。
- **方案 B**：只给上线后新注册的账号发放。需要给账号表加注册时间字段并做判断，老账号永远拿不到赠送。

工程师建议：**方案 A**。理由是文字功能是全新的，所有用户第一次用都算"新用户"，
体验一致、实现幂等简单；$2 赠送带来的成本可控（按默认单价约够几百次短对话），
带来的试用转化价值大于成本。若老板希望严格控制赠送成本，再改方案 B。
