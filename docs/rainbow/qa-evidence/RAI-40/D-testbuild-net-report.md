# 网络检查结果（2026-12-22T17:46:08.728Z）

证据目录：`C:\work\rai40\runD`

| 证据文件 | 记录条数 | 命中禁止目的地 |
|---|---|---|
| proxy.jsonl | 2 | 无 |
| netlog.json | 1 | 无 |
| netstat-samples.tsv | 0 | 无 |
| dns-new-entries.tsv | 0 | 无 |

## 结论：**需人工确认**（没有禁止目的地，但出现了下面这些无法自动判断的对外连接，需逐条说明来源）

- proxy.jsonl: prism.example.invalid:443 (blocked) x2

### proxy.jsonl 里出现过的对外目的地（已去重，回环地址不算）

- redirector.gvt1.com:443 (blocked) x2
- prism.example.invalid:443 (blocked) x2

### netlog.json 里出现过的对外目的地（已去重，回环地址不算）

- redirector.gvt1.com

### netstat-samples.tsv 里出现过的对外目的地（已去重，回环地址不算）

- （无）

### dns-new-entries.tsv 里出现过的对外目的地（已去重，回环地址不算）

- （无）

### 本机回环连接（不算对外；请人工确认固定端口只是：测试后台 3310、拦截代理 18888、调试口 9444；出现别的端口（例如系统代理 7897）要说明）

- netstat-samples.tsv: 固定端口 （无）；另有 46 个随机高位端口（客户端内部进程互联，正常）

检查的禁止名单：*.open-design.ai；opendesign.tv；tracert-analytics.com；api.github.com/repos/nexu-io/*；Sentry (sentry.io / ingest)
