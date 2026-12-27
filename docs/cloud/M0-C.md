# M0-C：统一接口、素材中转、成片取回、真实视频验证

> 对应任务 RAI-3（客户端部分 RAI-4）。本文不含任何密钥。
> 接口细节见 [rainbow-api-v1.md](rainbow-api-v1.md)；测试后台的部署见 [M0-B-test-backend.md](M0-B-test-backend.md)。

## 一句话说明

在 M0-B 的测试后台上增加了：客户登录、带参数范围和默认值的模型目录、模型下架开关的固定错误码、**素材中转**（本机参考图 → 后台临时保存 → 带签名的限时链接 → 供应商下载 → 生成结束后删除）、**成片取回**（后台下载 → 客户端存本机 → 后台删除自己的副本）、关掉客户端后的任务恢复、**测试花费上限**（程序强制）。然后用造片工厂每个在售模型各跑了一次真实生成。

阶段 0 只接入、只测试**造片工厂一家**（老板 2026-12-18 决定），第二家供应商暂不接入。

## 新增 / 变化一览

| 内容 | 位置 |
|---|---|
| 统一接口规格（客户端对接用） | `docs/cloud/rainbow-api-v1.md` |
| 客户登录：用 sub2api 账号密码（邮箱）换 Rainbow 令牌（只存哈希） | `cloud/task-service/src/auth.ts` |
| 素材中转服务（单独端口，只认签名链接） | `cloud/task-service/src/assets.ts` |
| 素材存储可替换：本机 + 中转端口（阶段 0）/ S3 兼容对象存储（上线用：R2、OSS、COS、S3） | `cloud/task-service/src/storage.ts` |
| 模型目录：时长范围、分辨率/质量（从低到高）、可用素材字段、默认值 | `cloud/task-service/src/catalog.ts`、`config/pricing.json` |
| 测试花费上限、成片删除与保留期、恢复列表 | `cloud/task-service/src/tasks.ts` |
| 供应商钱包余额（`GET /v1/usage`）用于对账 | `cloud/task-service/src/suppliers/tokenfree.ts` |
| 验收脚本（像客户端一样走一遍全流程并生成记录） | `cloud/task-service/scripts/m0c-acceptance.ts` |
| 一次性"真实供应商窗口"（真实客户端测试时才开隧道、限额、结束自动切回模拟上游） | `cloud/task-service/scripts/real-window.sh` |
| 自动化测试（43 项，含新增 13 项） | `cloud/task-service/test/` |

## 素材中转怎么做到"只暴露一个小口子"

```
造片工厂 ──HTTPS──► 公网地址（阶段 0：Cloudflare 临时隧道）──► 本机 127.0.0.1:3311（素材中转端口）
                                                                   只认 /r/<素材>/<到期时间>/<签名>.<扩展名>
客户端 ──► 127.0.0.1:3310（生成接口 / 管理接口）   ← 不经过隧道，外网访问不到
```

- 链接用 HMAC 签名，默认 2 小时过期（真实测试时设为 1 小时）。签名不对或过期 → `403 Forbidden`；不存在或已删除 → `404 Not Found`；只返回状态文字，不列目录、不给错误细节。
- 每次请求都记日志（时间、结果、素材编号、来源 IP、User-Agent），**不记签名**；`GET /admin/assets` 能看到最近的记录。
- 素材在使用它的生成任务全部结束后自动删除；上传后一直没用的，24 小时后删除。
- 上游密钥、sub2api 管理密钥、管理密钥都不经过这个端口。

**正式上线前**要换成公司自己的对象存储（CEO 2026-12-18 决定，开户由老板本人操作）。代码已经写好，改配置即可，不改业务代码：

```bash
RTV_ASSET_STORE=s3
RTV_S3_ENDPOINT=https://<账号>.r2.cloudflarestorage.com   # 或 https://oss-cn-hangzhou.aliyuncs.com 等
RTV_S3_REGION=auto            # R2 用 auto；OSS/COS/S3 填所在地域
RTV_S3_BUCKET=<存储桶>
RTV_S3_PATH_STYLE=1           # R2 用 1；OSS / COS 用 0
RTV_S3_ACCESS_KEY_ID / RTV_S3_SECRET_ACCESS_KEY   # 放密钥管理，不进仓库
```
签名算法已用 AWS 官方公开的两组测试数据验证（`test/m0c.test.ts`）。

## 测试花费上限（程序强制）

启动时设 `RTV_SPEND_CAP_USD`（使用真实供应商时**必须**设置，否则启动脚本拒绝启动）。每次提交前，后台把"已结算的采购成本 + 还在进行中的任务按请求秒数估算的成本 + 这一次的估算"加起来，超过上限就拒绝（`503 spend_cap_reached`），不预扣、不发给供应商。`GET /admin/spend` 查看已用和剩余。

## 怎么自己验收（不懂代码也能做）

1. **自动化测试**（约 15 秒，不花钱）：`cd cloud/task-service && npm test` → 应显示 `pass 43, fail 0`。
2. **模拟上游全流程**（约 1 分钟，不花钱，用测试 sub2api 的测试额度）：先按 M0-B 文档启动 sub2api 和任务服务（不带供应商密钥即自动用模拟上游），然后：
   ```bash
   T=../rainbow-tv-testenv
   set -a; source $T/task-service.secret.env; source $T/admin.secret.env; set +a
   cp cloud/task-service/config/pricing.json $T/pricing.json   # 启动任务服务时加 RTV_PRICING_FILE=$T/pricing.json
   RTV_LOGIN_EMAIL=demo-customer@example.invalid RTV_LOGIN_PASSWORD="$DEMO_CUSTOMER_PASSWORD" \
     node cloud/task-service/scripts/m0c-acceptance.ts --out $T/m0c-run --label mock \
          --record /tmp/m0c-record.md --hide-demo $T/pricing.json
   ```
   打开 `/tmp/m0c-record.md`：三个模型都 `succeeded`，成片在 `$T/m0c-run/`，"余额变化与账本一致"，"模型下架开关演示"四步都对。已有一份结果：[M0-C-mock-record.md](M0-C-mock-record.md)。
3. **真实生成**的结果和对账见 [M0-C-real-record.md](M0-C-real-record.md)：第 2 轮是 3 个模型各 1 次（验收脚本发起），第 3 次是 **Windows 客户端**发起的 1 次 muse-video-2.0。阶段 0 真实花费合计 **$4.05**（上限 $6），造片工厂钱包正好少 $4.05。

## 真实生成时发现的情况（2026-12-19）

1. **本机代理会切断提交请求**：这台电脑访问外网默认走本地代理（127.0.0.1:7897）。经代理向造片工厂 `POST /v1/videos` 时，5 秒后连接被切断，GET 请求正常。第一轮 3 个提交都因此变成"提交结果不明"，后台按设计**没有重发**，额度冻结等人工核对。核对办法：盯造片工厂钱包余额 16 分钟没有变化、中转端口没有被下载、没有上游编号，所以判定为"没建任务"，用 `not_submitted` 全额退回。之后改为直连供应商（启动时加 `RTV_SUPPLIER_DIRECT=1`）。
2. **造片工厂先收任务、后检查参数**：参数有错的提交也会先返回 200 和任务编号，查询时才返回 HTTP 400 和错误信息。适配器已改为把这种 400 当作该任务最终失败（按失败计费规则结算），不再当作暂时错误反复查询。
3. **供应商钱包余额可以查**：`GET /v1/usage` 返回 `{balance, remaining, unit: "USD"}`。用它对账：生成前后的余额差 = 我们记录的采购成本。
4. **trycloudflare 对本机直连限流**（429），隧道注册改为经代理申请，然后用申请到的凭证启动隧道（连接本身直连 Cloudflare）。

## 已知限制 / 后续事项

- 素材中转的公网地址目前是临时隧道，只在测试时打开；上线前换对象存储（见上）。
- 登录只支持邮箱+密码；开了二次验证的账号会被提示"不支持"。sub2api 自己有登录频率限制，登录请求会转发客户的来源地址，让限制按客户计算。
- 取消生成：造片工厂没有取消接口，阶段 0 不支持。
- 失败任务是否收费：造片工厂目前按"失败全额退回"配置。自然遇到失败时，用钱包余额对比确认上游有没有扣钱，再决定要不要改成"跟上游走"。
