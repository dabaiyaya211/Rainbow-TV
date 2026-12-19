# M0-C 验收记录（模拟上游）

由 `cloud/task-service/scripts/m0c-acceptance.ts` 自动生成。开始 2026-12-18T21:48:28.255Z，结束 2026-12-18T21:49:29.248Z。

- 后台：http://127.0.0.1:3310（钱包：newapi，供应商：tokenfree）
- 登录：客户账号 `demo-customer` 用 `POST /api/session` 登录（New API 账号 id 2），客户端只持有自己的 rtv_ 令牌
- 参考图：本机文件 `rainbow-tv-testenv/m0c-run/reference.png`（12109 字节，sha256 `acf42ced2617628e…`），上传为 `asset_37b218b4573e4dcf892e6d30319dac9e`，所有模型共用这一张；上游（模拟）通过签名链接共下载 3 次；全部生成结束后后台已删除：**是**
- 测试花费上限：未设置；本次之前已用 $0.15，之后 $4.05

## 模型目录（客户看到的）

| 模型 | 时长范围 | 分辨率 | 质量 | 默认值 | 售价/秒 |
|---|---|---|---|---|---|
| Muse Video 2.0 (`tokenfree/muse-video-2.0`) | 1–60 秒 | 720p | standard | 5 秒 · 720p · standard | $0.05 |
| Omni 1.2 Flash (`tokenfree/omni-1.2-flash`) | 3–15 秒 | 720p | standard | 5 秒 · 720p · standard | $0.15 |
| Seedance 2.5 (`tokenfree/seedance-2.5`) | 4–30 秒 | 480p / 720p | standard | 5 秒 · 480p · standard | $0.98 |

## 每个模型一次生成

| 模型 | 结果 | 上游编号 | 请求/实际/计费秒数 | 用时 | 参考图字段 | 客户扣费 | 我们的采购成本 | 成片存到本机 |
|---|---|---|---|---|---|---|---|---|
| `tokenfree/muse-video-2.0` | succeeded | `vid_a8295a78-841` | 5 / 5 / 5 | 50 秒 | reference_images | 125000 额度（$0.2500） | $0.15 | `m0c-run/mock-tokenfree_muse-video-2.0.mp4`（68000 字节，sha256 一致：是；MP4：否（模拟数据不是真视频）；后台副本已删：是） |
| `tokenfree/omni-1.2-flash` | succeeded | `vid_e2f567ac-634` | 5 / 5 / 5 | 55 秒 | reference_images | 375000 额度（$0.7500） | $0.5 | `m0c-run/mock-tokenfree_omni-1.2-flash.mp4`（68000 字节，sha256 一致：是；MP4：否（模拟数据不是真视频）；后台副本已删：是） |
| `tokenfree/seedance-2.5` | succeeded | `vid_aff56bd0-1a3` | 5 / 5 / 5 | 50 秒 | reference_images | 2450000 额度（$4.9000） | $3.25 | `m0c-run/mock-tokenfree_seedance-2.5.mp4`（68000 字节，sha256 一致：是；MP4：否（模拟数据不是真视频）；后台副本已删：是） |

## 对账

- 客户余额（New API）：之前 6037500 额度（$12.0750），之后 3087500 额度（$6.1750），**减少 2950000 额度（$5.9000）**
- 账本扣费合计：2950000 额度（$5.9000） → 余额变化与账本**一致**
- 我们的采购成本合计（按实际秒数 × 采购单价）：**$3.9**
- 后台对账 `/admin/reconcile`：**无问题**

### 账本明细

- `tokenfree/muse-video-2.0`：hold 125000（5 秒） [applied] → capture 125000（5 秒） 成本 $0.15 [none]
- `tokenfree/omni-1.2-flash`：hold 375000（5 秒） [applied] → capture 375000（5 秒） 成本 $0.5 [none]
- `tokenfree/seedance-2.5`：hold 2450000（5 秒） [applied] → capture 2450000（5 秒） 成本 $3.25 [none]

### 上游最终返回（用于核对上游计费字段）

- `tokenfree/muse-video-2.0`：`{"id":"vid_a8295a78-841","object":"video","model":"muse-video-2.0","status":"completed","progress":100,"video":{"duration":5,"resolution":"720p"}}`
- `tokenfree/omni-1.2-flash`：`{"id":"vid_e2f567ac-634","object":"video","model":"omni-1.2-flash","status":"completed","progress":100,"video":{"duration":5,"resolution":"720p"}}`
- `tokenfree/seedance-2.5`：`{"id":"vid_aff56bd0-1a3","object":"video","model":"seedance-2.5","status":"completed","progress":100,"video":{"duration":5,"resolution":"480p"}}`

## 模型下架开关演示（改配置即生效，不发新版客户端，不产生费用）

1. 下架前：目录里有 `tokenfree/muse-video-2.0`：是
2. 在价格表里给它加 `"hidden": true` 并保存（不重启服务）→ 目录里还有它：**否**；管理员目录标记：`hidden`
3. 下架期间提交它 → HTTP 409，错误码 `model_unavailable`（没有预扣，没有发给上游）
4. 删掉 `hidden` → 目录里恢复：**是**
