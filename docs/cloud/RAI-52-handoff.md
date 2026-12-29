# RAI-52 交接：文字 AI 接入 Rainbow 后端

## 分支和最新提交
- 分支：`rainbow/rai52-text-ai`
- 提交：`d884c1f4` — "RAI-52: text AI through Rainbow backend — sub2api gateway, gift quota + wallet billing, streaming"

## 已完成
- 后端 `cloud/task-service/src/text.ts`（新文件，555 行）：完整的文字 AI 计费和代理层
  - `POST /api/text/chat` 代理到 sub2api `/v1/chat/completions`
  - 先 hold 钱包额度，按实际 token 用量结算（gift 优先，再扣 wallet）
  - `gift_grants` 表：每账号一次性 $2 赠送，首次文字调用惰性发放
  - `text_requests` + `text_ledger` 表：完整审计
  - 幂等 `client_request_id`
  - 模型档 `pricing.json` 的 `text.models.tiers`：default=deepseek-v4.1-flash, pro 暂隐藏
  - 管理端 `/admin/text/models`、`/admin/text/requests`、`/admin/accounts/:id/gift`
  - `/api/account` 返回 `gift` 字段
- 客户端 `server/providers/rainbow-account.ts`：`listRainbowTextModels`、`generateRainbowText`（流式+非流式）、`toRainbowTextDescriptor`
- 接线 `server/providers/store.ts`：`dispatchText`、`generateAdaptationText`、`reviewOpenDesignFrames` 在 Rainbow 模式下走新通道
- `server/remake/adapt.ts`：模型候选过滤到后端实际提供的 tier；`modelUsed` 不再泄漏 `opendesign:` 前缀
- `shared/rainbow-config.ts`：`RAINBOW_TEXT_AI_AVAILABLE = true`
- 测试：7 个新后端测试全过；rainbow-legacy-block 更新后全过；27 个 adaptation 测试全过

## 下一步（RAI-55 契约冻结）
- 把 `text.ts` 和 `rainbow-account.ts` 里的接口形状写成正式契约文档：
  - `POST /api/text/chat` 请求/响应字段（含 `rainbow` 扩展字段）
  - `GET /api/text/models` 响应结构
  - SSE 流式格式（`data:` 行、`usage` 块、`[DONE]`）
  - 错误码表（`text_unavailable`/`invalid_request`/`idempotency_conflict`/`insufficient_balance`/`wallet_unavailable`/`hold_outcome_unknown`/`upstream_unreachable`/`upstream_auth`/`upstream_busy`/`upstream_error`/`upstream_bad_response`/`upstream_rejected`/`stream_interrupted`/`usage_missing`/`refund_outcome_unknown`）
  - 模型清单（当前只有 default=deepseek-v4.1-flash，pro 待配）
  - 余额字段（`gift` 对象在 `/api/account` 里的结构）
- 目标读者：客户端工程师（你）和后端/运维，作为 RAI-52 拆分第一步的冻结依据

## 已知问题和坑
- `readRainbowTextStream` 的 `modelId` 硬编码 `'default'`，不影响功能但不准确——如果后续要按 modelId 做埋点需要修
- `pro` tier 在 `pricing.json` 里 `upstream_model` 为空所以隐藏；要上线 GPT 系模型时改这里即可
- 流式中断（`stream_interrupted`）会进 `needs_review`，需要人工在 `/admin/text/requests` 里处理
- `holdEstimate` 用 `JSON.stringify(messages).length / 4` 估算输入 token，极端长 prompt 可能低估——好在 settle 时按实际 usage 多退少补

## 怎么验证
- 后端测试：`cd cloud/task-service && node --experimental-strip-types --test test/text.test.ts`
- 全量后端测试：`cd cloud/task-service && npm test`
- 客户端测试：`node --experimental-strip-types --test tests/rainbow-legacy-block.test.ts tests/adaptation-*.test.ts`
- 手动：配 `RTV_TEXT_UPSTREAM_URL`/`RTV_TEXT_UPSTREAM_KEY` 指向 sub2api，用 `curl -X POST /api/text/chat` 发一条消息，看 `gift` 扣减和 `text_requests` 记录
