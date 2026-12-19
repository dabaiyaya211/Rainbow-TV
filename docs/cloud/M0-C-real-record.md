# M0-C 验收记录（真实造片工厂，第 2 轮）

由 `cloud/task-service/scripts/m0c-acceptance.ts` 自动生成。开始 2026-12-18T22:19:19.385Z，结束 2026-12-18T22:22:18.186Z。

- 后台：http://127.0.0.1:3310（钱包：newapi，供应商：tokenfree）
- 登录：客户账号 `demo-customer` 用 `POST /api/session` 登录（New API 账号 id 2），客户端只持有自己的 rtv_ 令牌
- 参考图：本机文件 `m0c-real/reference.png`（12109 字节，sha256 `acf42ced2617628e…`），上传为 `asset_e6d79a5221a3493ab98558c9c1bf8670`，所有模型共用这一张；上游通过签名链接共下载 3 次；全部生成结束后后台已删除：**是**
- 测试花费上限：$6；本次之前已用 $0，之后 $3.9

## 模型目录（客户看到的）

| 模型 | 时长范围 | 分辨率 | 质量 | 默认值 | 售价/秒 |
|---|---|---|---|---|---|
| Seedance 2.5 (`tokenfree/seedance-2.5`) | 4–30 秒 | 480p / 720p | standard | 5 秒 · 480p · standard | $0.98 |
| Omni 1.2 Flash (`tokenfree/omni-1.2-flash`) | 3–15 秒 | 720p | standard | 5 秒 · 720p · standard | $0.15 |
| Muse Video 2.0 (`tokenfree/muse-video-2.0`) | 1–60 秒 | 720p | standard | 5 秒 · 720p · standard | $0.05 |

## 每个模型一次生成

| 模型 | 结果 | 上游编号 | 请求/实际/计费秒数 | 用时 | 参考图字段 | 客户扣费 | 我们的采购成本 | 成片存到本机 |
|---|---|---|---|---|---|---|---|---|
| `tokenfree/seedance-2.5` | succeeded | `mtask_e00244e91540d7cca812b95f70003456` | 5 / 5 / 5 | 170 秒 | reference_images | 2450000 额度（$4.9000） | $3.25 | `m0c-real/real-tokenfree_seedance-2.5.mp4`（2127921 字节，sha256 一致：是；MP4：是；后台副本已删：是） |
| `tokenfree/omni-1.2-flash` | succeeded | `mtask_3eef0a19222d6354e747565f489e67cd` | 5 / 5 / 5 | 80 秒 | reference_images | 375000 额度（$0.7500） | $0.5 | `m0c-real/real-tokenfree_omni-1.2-flash.mp4`（2396579 字节，sha256 一致：是；MP4：是；后台副本已删：是） |
| `tokenfree/muse-video-2.0` | succeeded | `mtask_c8d68bde6d86c3770945311030ca869e` | 5 / 5 / 5 | 85 秒 | reference_images | 125000 额度（$0.2500） | $0.15 | `m0c-real/real-tokenfree_muse-video-2.0.mp4`（756656 字节，sha256 一致：是；MP4：是；后台副本已删：是） |

## 对账

- 客户余额（New API）：之前 7962500 额度（$15.9250），之后 5012500 额度（$10.0250），**减少 2950000 额度（$5.9000）**
- 账本扣费合计：2950000 额度（$5.9000） → 余额变化与账本**一致**
- 我们的采购成本合计（按实际秒数 × 采购单价）：**$3.9**
- 供应商钱包（`GET /v1/usage`）：之前 $18.56394179，之后 $14.66394179，**减少 $3.9** → 与我们记录的采购成本**一致**
- 后台对账 `/admin/reconcile`：**无问题**

### 账本明细

- `tokenfree/seedance-2.5`：hold 2450000（5 秒） [applied] → capture 2450000（5 秒） 成本 $3.25 [none]
- `tokenfree/omni-1.2-flash`：hold 375000（5 秒） [applied] → capture 375000（5 秒） 成本 $0.5 [none]
- `tokenfree/muse-video-2.0`：hold 125000（5 秒） [applied] → capture 125000（5 秒） 成本 $0.15 [none]

### 上游最终返回（用于核对上游计费字段）

- `tokenfree/seedance-2.5`：`{"id":"mtask_e00244e91540d7cca812b95f70003456","model":"seedance-2.5","request_id":"mtask_e00244e91540d7cca812b95f70003456","status":"done","url":"https://d.tokenfree.dev/downloads/mtask_e00244e91540d7cca812b95f70003456/f0000.mp4","video":{"duration":5,"url":"https://d.tokenfree.dev/downloads/mtask_e00244e91540d7cca812b95f70003456/f0000.mp4"},"video_url":"https://d.tokenfree.dev/downloads/mtask_e00244e91540d7cca812b95f70003456/f0000.mp4"}`
- `tokenfree/omni-1.2-flash`：`{"id":"mtask_3eef0a19222d6354e747565f489e67cd","model":"omni-1.2-flash","request_id":"mtask_3eef0a19222d6354e747565f489e67cd","status":"done","url":"https://d.tokenfree.dev/downloads/mtask_3eef0a19222d6354e747565f489e67cd/f0000.mp4","video":{"duration":5,"url":"https://d.tokenfree.dev/downloads/mtask_3eef0a19222d6354e747565f489e67cd/f0000.mp4"},"video_url":"https://d.tokenfree.dev/downloads/mtask_3eef0a19222d6354e747565f489e67cd/f0000.mp4"}`
- `tokenfree/muse-video-2.0`：`{"id":"mtask_c8d68bde6d86c3770945311030ca869e","model":"muse-video-2.0","request_id":"mtask_c8d68bde6d86c3770945311030ca869e","status":"done","url":"https://d.tokenfree.dev/downloads/mtask_c8d68bde6d86c3770945311030ca869e/f0000.mp4","video":{"duration":5,"url":"https://d.tokenfree.dev/downloads/mtask_c8d68bde6d86c3770945311030ca869e/f0000.mp4"},"video_url":"https://d.tokenfree.dev/downloads/mtask_c8d68bde6d86c3770945311030ca869e/f0000.mp4"}`

## 模型下架开关演示（改配置即生效，不发新版客户端，不产生费用）

1. 下架前：目录里有 `tokenfree/muse-video-2.0`：是
2. 在价格表里给它加 `"hidden": true` 并保存（不重启服务）→ 目录里还有它：**否**；管理员目录标记：`hidden`
3. 下架期间提交它 → HTTP 409，错误码 `model_unavailable`（没有预扣，没有发给上游）
4. 删掉 `hidden` → 目录里恢复：**是**

## 素材中转公网地址（CEO 2026-12-18 方案 1：Cloudflare 临时隧道）

- 隧道地址：`https://pittsburgh-preventing-junior-dinner.trycloudflare.com`，**只连到本机素材中转端口 127.0.0.1:3311**
- 开启：2026-12-18T21:59:49Z；关闭：2026-12-18T22:22:33Z（关闭后该地址返回 530，已无法访问）
- 开启后从外网检查：`/`、`/api/models`、`/admin/reconcile`、`/healthz` 全部 404（生成接口、管理接口不对外）；伪造签名的链接 403
- 链接有效期：1 小时（`RTV_RELAY_URL_TTL_MS=3600000`）
- 素材中转日志（第 2 轮，造片工厂提交后 1 秒内拉取了参考图，3 次均成功）：
  ```
  2026-12-18T22:19:22.052Z GET 200 asset_e6d79a5221a3493ab98558c9c1bf8670 served 12109 bytes ip=142.249.167.5 ua="Mozilla/5.0 (Macintosh; …"
  2026-12-18T22:19:22.382Z GET 200 asset_e6d79a5221a3493ab98558c9c1bf8670 served 12109 bytes ip=15.204.241.119 ua="Mozilla/5.0"
  2026-12-18T22:19:22.506Z GET 200 asset_e6d79a5221a3493ab98558c9c1bf8670 served 12109 bytes ip=167.114.156.60 ua="OpenPix-Video-Adapter/1.0"
  ```
- 生成结束后：参考图已从后台删除；后台数据目录里 `assets/`、`videos/` 均为空（成片已交给"客户端"并删除后台副本）。

## 第 1 轮（未发出，未花钱）

- 22:00:38–22:00:53 UTC，3 个提交经本机代理（127.0.0.1:7897）发出，5 秒后连接被代理切断（ECONNRESET）。后台按设计标为"提交结果不明"，**没有自动重发**，预扣冻结。
- 人工核对：22:03–22:18 UTC 每分钟查一次造片工厂钱包，16 次都是 $18.56394179（Seedance 生成约 3 分钟，若上游建了任务必然扣费）；素材中转没有被拉取；没有上游编号。判定"没建任务"，用 `not_submitted` 全额退回（3 笔退款已到账，对账无问题）。
- 之后后台改为直连造片工厂（`RTV_SUPPLIER_DIRECT=1`），第 2 轮即本记录。
- 另：排查时我直接向造片工厂发了一个缺少提示词的提交（原以为会被直接拒绝），上游返回任务编号 `mtask_c5dca202062d9ea6b4f1dbbfad73b4b8` 后在查询时报 "prompt is required" 失败。钱包余额在此之后到第 2 轮开始前一直没变，第 2 轮前后差额正好等于 3 个成功任务的成本，**这次失误没有产生费用**。

## 花费汇总

| 项目 | 采购花费（美元） |
|---|---|
| 第 1 轮（未发出） | 0 |
| 排查时误建的失败任务 | 0 |
| 第 2 轮：seedance-2.5（480p，5 秒） | 3.25 |
| 第 2 轮：omni-1.2-flash（720p，5 秒） | 0.50 |
| 第 2 轮：muse-video-2.0（720p，5 秒） | 0.15 |
| **合计** | **3.90**（上限 6.00；造片工厂钱包 18.56394179 → 14.66394179） |

失败计费：本轮没有自然遇到失败的生成任务，所以"上游失败是否扣费"仍未实测；造片工厂继续按"失败全额退回"配置。

---

# 第 3 次真实生成：Windows 客户端（2026-12-19，CEO 在 RAI-8 选方案 1）

前面那一轮是用"模仿客户端"的验收脚本发起的。阶段 0 验收要求"**客户端**经测试后台……生成并存回本机"，所以 CEO 批准用 Windows 打包版客户端再跑 **1 次**最便宜的模型。客户端部分由客户端工程师在 RAI-9 完成（截图、成片附在 RAI-9）。

## 怎么控制范围和花费

- 用一次性脚本 `cloud/task-service/scripts/real-window.sh` 控制"真实供应商窗口"：等客户端工程师发出信号后，才**换新中继密钥 → 开新的临时隧道（只连素材中转端口 3311）→ 外网检查 → 3310 切到真实供应商**，生成结束立刻关隧道，客户端存好成片后自动切回模拟上游。
- 这次窗口的花费上限设为 **$4.05**（已花 $3.90 + 这一次 $0.15），程序强制，所以第二次提交或其他模型都会被拒绝（`503 spend_cap_reached`）。CEO 定的 $6 总上限不变。
- 只停 PID 文件里记录的进程，不按进程名匹配。

## 结果

| 项目 | 内容 |
|---|---|
| 订单 | `gen_cc10d2653baf40babbff8b1710cc2888`，`client_request_id` = `e9df1f45-b70d-4160-a810-5a04a82744ef:node-rai9-1` |
| 发起方式 | Windows 打包版客户端（含 RAI-4 提交 6aa215ec 的修复），demo-customer 账号密码登录 |
| 参数 | `tokenfree/muse-video-2.0`，5 秒，720p，standard（客户端直接用目录 `defaults`） |
| 参考图 | 本机彩虹图（无人物，12109 字节，sha256 `acf42ced2617628e…`），作为首帧 `input_reference` 上传为 `asset_03a33986b04c4537b6a45a8f4bdb1f5b` |
| 上游编号 | `mtask_08307da09cf3123c7866a3fadcef1c65`，最终 `done`，时长 5 秒 |
| 时间线（UTC） | 08:55:15 提交 → 08:55:17 上游接受（2 秒）→ 08:55:17.7 造片工厂经签名链接下载参考图（200，1 次）→ 08:57:44 上游完成 → 08:57:51 后台取回成片 → 08:57:52 客户端存到本机 → 08:57:55 客户端删除后台副本 |
| 本机成片 | `C:\Users\dell\rtv-rai9\data\projects\proj-80397fba\assets\videos\node-rai9-1-1-7ffcbf.mp4`，910499 字节，sha256 `ece194dfa6e43450310970efa4ba753be5ed7de28c8715c67677da76441ba40d`，与后台记录**一致**；1280×720，5 秒 |
| 参考图删除 | 生成结束后后台已删除（`delete_reason: generation finished`） |
| 成片副本删除 | 客户端存好后约 4 秒删除（`client confirmed it saved the video`） |

## 对账

| 项目 | 之前 | 之后 | 变化 |
|---|---|---|---|
| 造片工厂钱包（`GET /v1/usage`） | $14.66394179 | $14.51394179 | **−$0.15**；供应商累计成本 3.90 → 4.05，请求数 3 → 4 |
| 我们记录的采购成本（`/admin/spend`） | $3.90 | $4.05 | **+$0.15** → 与钱包**一致** |
| 客户余额（New API，客户端界面） | $9.525 | $9.275 | **−$0.25** |
| 账本 | hold 125000 额度 [applied] → capture 125000 额度（5 秒，成本 $0.15） | | 125000 额度 = $0.25 → 与客户余额变化**一致** |
| 后台对账 `/admin/reconcile` | 无问题 | 无问题 | |

## 临时隧道

- 中继密钥在开隧道前更换：08:53:55Z（新值只在测试环境的 secret 文件里，未打印）。
- 隧道 `https://abilities-executives-printed-tourist.trycloudflare.com`：**08:53:59Z 打开，08:57:55Z 关闭（约 4 分钟）**，只连 127.0.0.1:3311。
- 打开后从外网检查：`/`、`/healthz`、`/api/models`、`/api/generations`、`/admin/reconcile`、`/admin/spend` 全部 404（生成接口和管理接口不对外）。
- 关闭后 20 秒检查：同一地址返回 **530**（已无法访问）。
- 中转日志里，除了我们自己的外网检查，只有造片工厂的 1 次下载（200）。

## 过程中的两个情况

1. **看守脚本随启动它的那次运行一起被停掉了**。后台工程师 08:45 启动脚本后结束了当次运行，脚本也随之退出。客户端工程师发现 `GO` 没有反应，就用**同一个、未改动的**脚本重新启动（`window.log` 里有记录），上限仍是 $4.05。上游密钥只在脚本进程的环境变量里，没有写进文件，也没有进客户端。脚本头部已加说明：要从会一直运行到 `GO` 的会话里启动。
2. **测试后台切回模拟上游后也随客户端工程师的运行结束而停止**。后台工程师约 09:03Z 发现 3310 无响应，已重新启动（模拟上游，不花钱）。这只影响测试环境，正式部署会用常驻服务管理（systemd / 容器）。

## 阶段 0 花费汇总（真实造片工厂）

| 项目 | 采购花费（美元） |
|---|---|
| 第 1 轮（被本机代理切断，未发出） | 0 |
| 排查时误建的失败任务 | 0 |
| 第 2 轮：seedance-2.5（480p，5 秒） | 3.25 |
| 第 2 轮：omni-1.2-flash（720p，5 秒） | 0.50 |
| 第 2 轮：muse-video-2.0（720p，5 秒） | 0.15 |
| 第 3 次：muse-video-2.0（Windows 客户端，720p，5 秒） | 0.15 |
| **合计** | **4.05**（上限 6.00；造片工厂钱包 18.56394179 → 14.51394179，正好少 4.05） |
