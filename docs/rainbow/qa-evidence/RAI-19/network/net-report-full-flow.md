# 网络检查结果（2026-12-20T22:27:14.940Z）

证据目录：`/mnt/c/work/qa/run5-full`

| 证据文件 | 记录条数 | 命中禁止目的地 |
|---|---|---|
| proxy.jsonl | 1 | 无 |
| netlog.json | 1 | 无 |
| netstat-samples.tsv | 2 | 无 |
| dns-new-entries.tsv | 0 | 无 |

## 结论：通过（所有证据文件里都没有禁止的目的地，也没有无法解释的对外连接）

### proxy.jsonl 里出现过的对外目的地（已去重，回环地址不算）

- redirector.gvt1.com:443 (blocked) x1

### netlog.json 里出现过的对外目的地（已去重，回环地址不算）

- redirector.gvt1.com

### netstat-samples.tsv 里出现过的对外目的地（已去重，回环地址不算）

- SogouExe.exe  25104  49.86.42.198:8081  SynSent
- SogouExe.exe  20200  49.86.42.198:8081  SynSent

### dns-new-entries.tsv 里出现过的对外目的地（已去重，回环地址不算）

- （无）

### 本机回环连接（不算对外；请人工确认固定端口只是：测试后台 3310、拦截代理 18888、调试口 9444；出现别的端口（例如系统代理 7897）要说明）

- netstat-samples.tsv: 固定端口 （无）；另有 76 个随机高位端口（客户端内部进程互联，正常）

检查的禁止名单：*.open-design.ai；opendesign.tv；tracert-analytics.com；api.github.com/repos/nexu-io/*；Sentry (sentry.io / ingest)
