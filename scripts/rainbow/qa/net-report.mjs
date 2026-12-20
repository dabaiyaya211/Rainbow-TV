// Reads the evidence files of one QA run and says PASS / FAIL for the "no official services" check.
//
//   node scripts/rainbow/qa/net-report.mjs <runDir> [--out report.md]
//
// Evidence files looked for in <runDir> (all optional, but the more the better):
//   proxy.jsonl            - deny-proxy.mjs log (every attempt through the proxy, blocked or not)
//   netlog.json            - Chromium --log-net-log capture (URLs and DNS lookups of the main process / renderer)
//   netstat-samples.tsv    - net-sample.ps1: every remote TCP peer of the client process tree
//   dns-new-entries.tsv    - net-sample.ps1: every new Windows DNS-cache entry while the client ran
// Exit code 0 = PASS, 1 = a forbidden destination (or no evidence at all), 3 = no forbidden destination but unexplained external connections (needs a human).
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const outIdx = process.argv.indexOf('--out');
const outFile = outIdx > 0 ? process.argv[outIdx + 1] : path.join(dir, 'net-report.md');
if (!dir) { console.error('usage: net-report.mjs <runDir> [--out file]'); process.exit(2); }

// Destinations the Rainbow client must never contact (RAI-13 acceptance list).
const FORBIDDEN = [
  { name: '*.open-design.ai', re: /(^|[^a-z0-9-])([a-z0-9-]+\.)*open-design\.ai/i },
  { name: 'opendesign.tv', re: /(^|[^a-z0-9-])([a-z0-9-]+\.)*opendesign\.tv/i },
  { name: 'tracert-analytics.com', re: /tracert-analytics\.com/i },
  { name: 'api.github.com/repos/nexu-io/*', re: /api\.github\.com\/repos\/nexu-io|nexu-io/i },
  { name: 'Sentry (sentry.io / ingest)', re: /sentry\.io|ingest\.[a-z0-9.-]*sentry|sentry-cdn|sentry\.dev/i },
];
// Known harmless Chromium background traffic. It is listed, explained, and does not turn PASS into REVIEW.
const BENIGN = [{ name: 'gvt1.com（Chromium 组件更新，Google 域名，与 OpenTV/OpenDesign 无关）', re: /(^|[^a-z0-9-])([a-z0-9-]+\.)*gvt1\.com/i }];
// Chinese input methods (Sogou etc.) load into every window that takes text and may start a helper process that
// shows up as a child of the client. Their own server traffic is not the client's. Verify by name when it appears.
BENIGN.push({ name: '输入法后台进程（搜狗/微软拼音等，随输入法注入窗口，不是客户端的连接）', re: /^(SogouExe|SogouCloud|SGTool|QQPinyin|PinyinUp|TextInputHost|ctfmon)[^ ]*\.exe\b/i });
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|localhost|0\.0\.0\.0|\[::1\])$/i;

const read = (f) => { const p = path.join(dir, f); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; };
const sources = [];
const loopbackNotes = [];

// 1. proxy log
const proxy = read('proxy.jsonl');
const proxyHosts = new Map();
if (proxy !== null) {
  for (const line of proxy.split('\n').filter(Boolean)) {
    try { const r = JSON.parse(line); const k = `${r.host}:${r.port} (${r.action})`; proxyHosts.set(k, (proxyHosts.get(k) ?? 0) + 1); } catch { /* ignore */ }
  }
  sources.push({ file: 'proxy.jsonl', text: proxy, items: [...proxyHosts.entries()].map(([k, n]) => `${k} x${n}`) });
}

// 2. Chromium net-log: scan the whole text for forbidden names + list requested URLs / DNS hosts
const netlog = read('netlog.json');
if (netlog !== null) {
  const hosts = new Set();
  for (const m of netlog.matchAll(/"(?:url|host|hostname|HostPortPair|address)"\s*:\s*"([^"]{1,300})"/g)) {
    const v = m[1];
    const hm = v.match(/^[a-z]+:\/\/([^/:]+)(?::(\d+))?/i) ?? v.match(/^([a-z0-9.-]+)(?::(\d+))?$/i);
    if (hm && !LOOPBACK.test(hm[1]) && !/^(chrome|devtools|file|data|blob|about)/i.test(v)) hosts.add(hm[1] + (hm[2] ? ':' + hm[2] : ''));
  }
  sources.push({ file: 'netlog.json', text: netlog, items: [...hosts].sort() });
}

// 3. netstat samples + dns cache (tab-separated, first line = header)
for (const f of ['netstat-samples.tsv', 'dns-new-entries.tsv']) {
  const t = read(f);
  if (t === null) continue;
  const rows = t.split('\n').slice(1).map((l) => l.replace(/\r/g, '').trim()).filter(Boolean);
  const all = [...new Set(rows.map((r) => r.split('\t').slice(1).join('  ')))];
  // Loopback peers (127.0.0.1 / ::1) are the client talking to itself or to the local test backend, not external.
  const external = all.filter((r) => !/(^|\s)(127\.0\.0\.1|::1):\d+/.test(r) || f.startsWith('dns'));
  const loopback = all.filter((r) => !external.includes(r));
  if (loopback.length) {
    const ports = [...new Set(loopback.map((r) => Number(r.match(/(?:127\.0\.0\.1|::1):(\d+)/)[1])))].sort((a, b) => a - b);
    const low = ports.filter((p) => p < 49152), high = ports.filter((p) => p >= 49152);
    loopbackNotes.push(`${f}: 固定端口 ${low.join(', ') || '（无）'}；另有 ${high.length} 个随机高位端口（客户端内部进程互联，正常）`);
  }
  sources.push({ file: f, text: external.join('\n'), items: external });
}

const lines = [`# 网络检查结果（${new Date().toISOString()}）`, '', `证据目录：\`${dir}\``, ''];
let failed = false;
lines.push('| 证据文件 | 记录条数 | 命中禁止目的地 |', '|---|---|---|');
for (const s of sources) {
  const hits = FORBIDDEN.filter((f) => f.re.test(s.text)).map((f) => f.name);
  if (hits.length) failed = true;
  lines.push(`| ${s.file} | ${s.items.length} | ${hits.length ? '**是：' + hits.join('、') + '**' : '无'} |`);
}
if (!sources.length) { lines.push('| （没有找到任何证据文件） | 0 | — |'); failed = true; }
const unexplained = [];
for (const s of sources) for (const i of s.items) if (!BENIGN.some((b) => b.re.test(i))) unexplained.push(`${s.file}: ${i}`);
const verdict = failed ? '不通过' : unexplained.length ? '需人工确认' : '通过';
lines.push('', `## 结论：${failed ? '**不通过**（命中禁止目的地或没有证据）' : unexplained.length ? '**需人工确认**（没有禁止目的地，但出现了下面这些无法自动判断的对外连接，需逐条说明来源）' : '通过（所有证据文件里都没有禁止的目的地，也没有无法解释的对外连接）'}`, '');
if (!failed && unexplained.length) lines.push(...unexplained.slice(0, 40).map((u) => `- ${u}`), '');
for (const s of sources) {
  lines.push(`### ${s.file} 里出现过的对外目的地（已去重，回环地址不算）`, '');
  lines.push(...(s.items.length ? s.items.slice(0, 80).map((i) => `- ${i}`) : ['- （无）']), '');
}
if (loopbackNotes.length) lines.push('### 本机回环连接（不算对外；请人工确认固定端口只是：测试后台 3310、拦截代理 18888、调试口 9444；出现别的端口（例如系统代理 7897）要说明）', '', ...loopbackNotes.map((n) => `- ${n}`), '');
lines.push('检查的禁止名单：' + FORBIDDEN.map((f) => f.name).join('；'));
fs.writeFileSync(outFile, lines.join('\n') + '\n');
console.log(lines.join('\n'));
process.exit(failed ? 1 : unexplained.length ? 3 : 0);
