# M4-A：兑换码充值（内测用）

> 对应任务 RAI-32。依据：《RainbowTV 总体架构与实施规划》修订版 6 第 8、9 节（内测阶段"5–10 位创作者用兑换码充值后完成成片"）。本文不含任何密钥。
> 接口细节见 [rainbow-api-v1.md](rainbow-api-v1.md)（§2 账户 / 余额、§7 管理接口、§8 错误码）。

## 一句话说明

内测不接在线支付，客户用**兑换码**给自己的账户充值。管理员在后台批量生成码（面额、数量、有效期、备注）→ 导出成表格发给内测用户 → 客户在客户端"用量与费用"页输入码 → 余额立刻增加，并写入充值流水。客户看到的全部是**人民币**。

## 做了什么

| 内容 | 位置 |
|---|---|
| 兑换码的生成、核销、限流、作废、对账 | `cloud/task-service/src/redeem.ts` |
| 元 ↔ 额度换算（全部用整数，不用小数计算钱） | `cloud/task-service/src/money.ts` |
| 新增的数据表（兑换码、批次、充值流水、输错记录） | `cloud/task-service/src/db.ts` |
| 新接口：`POST /api/redeem`、`GET /api/topups`；管理接口 `/admin/redeem/*`、`/admin/topups*` | `cloud/task-service/src/server.ts`，文档见 rainbow-api-v1.md |
| 余额和模型单价增加人民币显示值 | `GET /api/account`、`GET /api/models` |
| 批量生成并导出 CSV 的命令 | `cloud/task-service/scripts/redeem-batch.ts` |
| 对真实测试 New API 的验证脚本和记录 | `cloud/task-service/scripts/e2e-redeem-newapi.ts`、[M4-A-newapi-record.md](M4-A-newapi-record.md) |
| 客户端："兑换码充值"卡片；余额显示人民币；"余额不足"提示指向兑换码 | `web/src/components/home/RainbowRedeemCard.tsx`、`server/providers/rainbow-account.ts` 等，见 [CUSTOMIZATION_LIST.md](../rainbow/CUSTOMIZATION_LIST.md) |
| 自动化测试：后台 16 项（`test/redeem.test.ts`）、客户端 7 项（`tests/rainbow-redeem.test.ts`） | — |
| 客户端截图 | [M4-A-evidence/](M4-A-evidence/) |

## 兑换码长什么样

`RB-7K3M-Q9XD-2VWT-H8NC-4A`：固定前缀 `RB` + 16 位随机字符（80 位随机，别人几乎不可能猜中）+ 2 位校验字符（输错一个字符能立刻发现，不用去查库）。字母表去掉了容易混的 `I L O U`，客户输入时不区分大小写，`O`/`0`、`I`/`L`/`1` 混了也能认，短横线和空格可有可无。

**后台只保存码的哈希，不保存明文。** 明文只在"生成批次"那一次的回复里出现，所以导出文件就是唯一的清单；丢了就重新生成一批，并作废旧的未使用码。数据库被拷走也拿不到可用的码。

## 人民币怎么记账（给老板决定的部分）

账本内部不变：用 New API 的整数"额度"（1 美元 = 500000 额度），这是 M0 已验收的计费、预扣、退款所用的单位。对客户显示人民币，靠**一个可配置的售价换算**：

- 配置在 `cloud/task-service/config/pricing.json` 的 `cny` 段：`cny_per_usd`（客户付多少**元**买 1 美元额度）和 `version`（这套价的名字）。
- **现在的值只是占位：`7.2` 元/美元，`placeholder-2026-12-22`。具体售价老板还没定，代码里没有写死任何价格。**
- 兑换码的面额以**分**（整数）保存。核销时：到账额度 = 面额 ÷ 售价 × 500000，向上取到整个额度（最多多给 1 个额度，约 0.00001 元），这样客户充 ¥100.00 就显示 ¥100.00，不会出现 ¥99.99。
- 每一笔充值流水都记下：面额（分）、到账额度、**当时的售价和定价版本**。以后改价不会影响历史记录，对账时能还原每一笔。
- 余额显示 = 额度换回元，向下取整到分（显示不会比真实余额多）。模型单价也同时给出人民币（`price_per_second.cny`）。
- 改售价需要**重启后台**（运行中改文件会被忽略并在 `/admin/catalog` 里提示），并换一个新的 `version`。这是故意的：余额存的是额度，运行中改价会让所有客户的人民币余额一起变。
- **已知限制**：因为余额内部是额度，改售价后客户看到的人民币余额会随新售价变化（额度不变）。内测期售价固定即可；正式收费前若要"改价不影响已充余额"，需要再加一个人民币账本，建议放到 M4 的在线支付阶段一起设计。

## 核销时钱怎么保证对

1. **一个码只能用一次**：占用动作是数据库里的一条"当前状态为未使用才改成已使用"的更新，同时来 12 个请求也只有 1 个成功（有并发测试）。
2. **先记账再动钱**：占用码和写充值流水在同一个事务里完成，然后才调余额服务加钱。
3. **余额服务明确没执行**（比如连不上）：码自动恢复未使用，流水标记失败（保留记录），客户可以稍后重试。
4. **余额服务没确认结果**（超时、5xx）：**不自动重试**（那是重复入账的来源）。码保持"已使用"，流水标记"待核对"，客户看到"请不要重复输入，联系客服"，`GET /admin/reconcile` 会报出来；管理员查余额后用 `POST /admin/topups/{id}/resolve` 选"已到账"或"没到账"（没到账则码恢复可用）。
   - 后台在客户占用码之后、余额服务回复之前**被重启或崩溃**，这笔充值也会按"结果不明"处理：后台下次启动时自动把这类"进行中"的充值改成"待核对"（并在日志里提示），管理员用同样的办法核对处理。
5. **对账**：`GET /admin/reconcile` 现在也检查充值：待核对的流水、"码已用但没有成功流水"、"一个码入账多次"都会列为问题。

## 防乱猜

输错（格式或校验位不对、不存在、已使用、已过期、已作废）都会被记下。**同一账号 10 分钟内输错 5 次**或**同一来源地址 10 分钟内输错 20 次**，之后的兑换请求直接返回 `429 redeem_rate_limited`（带需要等待的时间），期间连正确的码也不处理。记录存在数据库里，重启后台不会清零。次数和时长可调：环境变量 `RTV_REDEEM_MAX_FAILS`、`RTV_REDEEM_MAX_FAILS_PER_SOURCE`、`RTV_REDEEM_WINDOW_MS`；后台放在反向代理后面时设 `RTV_TRUST_PROXY=1` 才会从 `X-Forwarded-For` 取客户地址（直连时不信这个头，防止伪造）。

## 怎么自己验收（不懂代码也能做）

### 1. 自动化测试（不花钱，约 1 分钟）

```bash
cd cloud/task-service && npm test          # 应显示 pass 59, fail 0（含新增 16 项兑换码测试）
cd ../.. && node --experimental-strip-types --test tests/rainbow-redeem.test.ts   # 客户端 7 项，应全部通过
```
覆盖：正常兑换、重复使用、过期、输错、不存在、作废、限流（账号、来源地址、重启后仍有效、限制期满后恢复）、12 个请求同时核销同一个码（只成功一次）、余额服务失败/结果不明的处理、批次参数检查、数据库里没有明文码。

### 2. 对真实测试 New API 的验证（不生成视频，不花钱）

先按 [M0-B-test-backend.md](M0-B-test-backend.md) 启动测试 New API（3300 端口），然后：
```bash
T=<测试环境目录>/rainbow-tv-testenv
cd cloud/task-service; set -a; source $T/task-service.secret.env; set +a
node --disable-warning=ExperimentalWarning scripts/e2e-redeem-newapi.ts --out /tmp/m4a-record.md
```
应全部"通过"：New API 里的余额恰好增加了到账额度、同一个码再用被拒绝、管理员能查到谁用了、对账无问题，最后会把测试额度从演示账号扣回。已有一份结果：[M4-A-newapi-record.md](M4-A-newapi-record.md)。

### 3. 管理员批量生成并导出

```bash
cd cloud/task-service
set -a; source <测试环境目录>/task-service.secret.env; set +a     # 管理密钥只在本机密钥文件里
RTV_API_URL=http://127.0.0.1:3310 \
  node --disable-warning=ExperimentalWarning scripts/redeem-batch.ts \
    --value 100 --count 10 --days 30 --note "内测第一批" --out ~/codes-batch1.csv
```
会生成一份 CSV（用 Excel 打开：兑换码、面额（元）、有效期至、批次编号、批次备注），文件只有本人可读，已存在的文件不会被覆盖。**这份文件里的码是明文，只发给对应的内测用户，不要提交到仓库。**

查看状态（都需要管理密钥）：
- `GET /admin/redeem/batches`：每批的数量、已用、未用、作废。
- `GET /admin/redeem/codes?status=redeemed`：哪些码被用了；`POST /admin/redeem/lookup`（body `{"code": "…"}`）：查某个码的状态、谁用的、什么时候、到账多少额度、当时的售价。
- `GET /admin/topups`：全部充值流水。
- 发错了：`POST /admin/redeem/codes/{码编号}/void` 作废一个未使用的码。

### 4. 客户端看一遍

1. 启动测试后台和客户端（见 [RAINBOW_ACCOUNT_CHANNEL.md](../rainbow/RAINBOW_ACCOUNT_CHANNEL.md)），登录一个测试账号。左下角和首页侧边栏的余额显示 `¥`。
2. 打开"用量与费用"页，余额卡片下方有"兑换码充值"。
3. 输入一个错的码 → 红字中文原因；输入一个正确的码 → 绿字"充值成功：到账 ¥100.00，当前余额 ¥100.00"，页面上和侧边栏的余额同时更新；再输入同一个码 → "这个兑换码已经被使用过了"。

截图（测试环境：本机测试后台 + 模拟上游，额度为测试额度）在 [M4-A-evidence/](M4-A-evidence/)：`02` 入口、`03` 格式错误、`04` 不存在、`05` 兑换成功、`06` 已使用；`results.json` 是这次步骤的通过记录。

## 已知限制 / 需要老板决定的事

1. **售价**：占位 7.2 元/美元。需要老板定下真实售价和 `version` 名；定下后只改 `pricing.json` 的 `cny` 段并重启。
2. **用量页里的"本地预估成本"等仍是美元**（官方原有的本地估算部分）；本次只把**账户余额**改成了人民币。要全部改成人民币，建议单独做一个任务。
3. **模型单价的人民币值**已由后台给出（`price_per_second.cny`），但客户端目前的模型选择界面还没有展示单价，等产品确认展示方式再做。
4. **一个码一个账号一次**：没有"绑定到指定客户""多次使用"这类功能。内测够用，正式运营前再看。
5. **有效期**默认 30 天，限流默认"5 次/10 分钟"，这些都是建议值，可以调。
6. 后台的对象是**本机测试环境**；上云后需要另外确认反向代理后的来源地址设置（`RTV_TRUST_PROXY`）。
7. 没有接任何真实支付；码和余额都是测试额度，没有发起任何真实视频生成。
