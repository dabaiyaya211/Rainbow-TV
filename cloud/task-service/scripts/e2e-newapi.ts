// End-to-end run against the REAL test New API (customer balance lives there)
// and the SIMULATED 造片工厂 (no cost). Writes a Markdown test record.
//
//   NEWAPI_URL=http://127.0.0.1:3300 NEWAPI_ADMIN_PAT=... RTV_DEMO_ACCOUNT=2 \
//     node scripts/e2e-newapi.ts --out ../../docs/cloud/M0-B-test-record.md
import { copyFileSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadPricing, type Config } from '../src/config.ts';
import { startApp } from '../src/server.ts';
import { TokenFreeAdapter } from '../src/suppliers/tokenfree.ts';
import { NewApiWallet } from '../src/wallet.ts';
import { startMockUpstream } from '../mock/tokenfree-mock.ts';

const env = process.env;
const NEWAPI_URL = env.NEWAPI_URL ?? 'http://127.0.0.1:3300';
const PAT = env.NEWAPI_ADMIN_PAT;
const ACCOUNT = env.RTV_DEMO_ACCOUNT ?? '2';
if (!PAT) throw new Error('NEWAPI_ADMIN_PAT required (from task-service.secret.env)');
const outIdx = process.argv.indexOf('--out');
const outPath = outIdx > 0 ? resolve(process.argv[outIdx + 1]) : undefined;

const MOCK_KEY = 'mock-key-not-a-secret';
const dataDir = mkdtempSync(join(tmpdir(), 'rtv-e2e-'));
// bareModels: like the real 造片工厂 (checked 2026-12-19), /v1/models returns ids only.
const mock = await startMockUpstream({ apiKey: MOCK_KEY, hangMs: 3_000, pollIntervalSeconds: 8, bareModels: true });
// Same six names the real supplier returned on 2026-12-19 (the three below have no price in the supplier docs).
for (const id of ['muse-video', 'magi-2', 'wan3-t']) mock.models.push({ id, min_duration: 1, max_duration: 10, resolutions: ['720p'] });
// Editable copy of the pricing file: scenarios 9–10 change it while the service runs.
const pricingFile = join(dataDir, 'pricing.json');
copyFileSync(resolve(import.meta.dirname, '../config/pricing.json'), pricingFile);
let bump = 0;
const editPricing = (fn: (p: any) => void) => {
  const p = JSON.parse(readFileSync(pricingFile, 'utf8'));
  fn(p);
  writeFileSync(pricingFile, JSON.stringify(p, null, 2));
  const t = Date.now() / 1000 + ++bump;
  utimesSync(pricingFile, t, t);
};
const cfg: Config = {
  host: '127.0.0.1', port: 0, dataDir, serviceKey: 'e2e-service-key', adminKey: 'e2e-admin-key',
  wallet: { kind: 'newapi', url: NEWAPI_URL, pat: PAT }, suppliers: [],
  pricing: loadPricing(pricingFile), pricingFile,
  // Real supplier guidance is 8–10 s; shortened here so the record takes seconds, not minutes.
  pollMinMs: 300, pollMaxMs: 500, pollBackoffMaxMs: 3_000, taskDeadlineMs: 120_000,
  submitTimeoutMs: 1_000, requestTimeoutMs: 5_000, downloadTimeoutMs: 10_000, downloadMaxAttempts: 3,
  catalogTtlMs: 60_000, workerTickMs: 100, maxVideoBytes: 100 * 1024 * 1024,
  relay: { port: 0, host: '127.0.0.1', allowHttp: true, secret: 'e2e-relay-secret', urlTtlMs: 60 * 60_000, maxAssetBytes: 10 * 1024 * 1024, unusedTtlMs: 24 * 60 * 60_000 },
  videoRetentionMs: 72 * 60 * 60_000, sessionTtlMs: 60 * 60_000,
};
const suppliers = new Map([['tokenfree', new TokenFreeAdapter({ baseUrl: mock.url, apiKey: MOCK_KEY, submitTimeoutMs: cfg.submitTimeoutMs, requestTimeoutMs: cfg.requestTimeoutMs, downloadTimeoutMs: cfg.downloadTimeoutMs, maxVideoBytes: cfg.maxVideoBytes })]]);
const app = await startApp(cfg, { suppliers, wallet: new NewApiWallet(NEWAPI_URL, PAT) });

const newApiBalance = async (): Promise<number> => {
  const r = await fetch(`${NEWAPI_URL}/api/user/${ACCOUNT}`, { headers: { authorization: `Bearer ${PAT}` } });
  return ((await r.json()) as { data: { quota: number } }).data.quota;
};
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(app.url + path, { method, headers: { authorization: `Bearer ${cfg.serviceKey}`, 'x-rainbow-account': ACCOUNT, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() as any };
};
const admin = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(app.url + path, { method, headers: { authorization: `Bearer ${cfg.adminKey}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() as any };
};
const waitFor = async (id: string, statuses: string[]) => {
  for (let i = 0; i < 600; i++) {
    const t = (await admin('GET', `/admin/generations/${id}`)).body;
    if (statuses.includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout waiting for ${id}`);
};
const usd = (q: number) => `$${(q / 500_000).toFixed(4)}`;
const run = `${Date.now()}`;
let seq = 0;
const body = (over: Record<string, unknown>) => ({ client_request_id: `e2e-${run}-${seq++}`, model: 'muse-video-2.0', prompt: 'rainbow city', duration: 10, resolution: '720p', ...over });

interface Row { name: string; expect: string; ok: boolean; detail: string[] }
const rows: Row[] = [];
const check = (row: Row, cond: boolean, msg: string) => { row.detail.push(`${cond ? '✅' : '❌'} ${msg}`); if (!cond) row.ok = false; };

async function scenario(name: string, expect: string, fn: (row: Row) => Promise<void>) {
  const row: Row = { name, expect, ok: true, detail: [] };
  try { await fn(row); } catch (err) { row.ok = false; row.detail.push(`❌ error: ${(err as Error).message}`); }
  rows.push(row);
  console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${name}`);
}
const ledgerLine = (t: any) => t.ledger.map((l: any) => `${l.type} ${l.amount_quota} (${usd(l.amount_quota)}) [${l.wallet_status}]${l.cost_usd_micros ? ` cost $${l.cost_usd_micros / 1e6}` : ''}`).join(' → ');

const startBalance = await newApiBalance();

await scenario('0. 模型目录（上游给 6 个模型名）', '客户只看到 3 个有价格的模型；muse-video 是 muse-video-2.0 的旧名字、magi-2/wan3-t 无价格，都隐藏且不能下单', async (row) => {
  const ids = (await api('GET', '/api/models')).body.data.map((m: any) => m.id).sort();
  check(row, JSON.stringify(ids) === JSON.stringify(['tokenfree/muse-video-2.0', 'tokenfree/omni-1.2-flash', 'tokenfree/seedance-2.5']), `客户看到：${ids.join('、')}`);
  const adm = (await admin('GET', '/admin/catalog')).body.models;
  const hiddenOnes = adm.filter((m: any) => m.hidden).map((m: any) => `${m.model}（${m.aliasOf ? `别名→${m.aliasOf}` : '隐藏'}）`);
  check(row, hiddenOnes.length === 3, `管理员看到的隐藏模型：${hiddenOnes.join('、')}`);
  const b0 = await newApiBalance();
  const s0 = mock.stats.submits;
  const codes: string[] = [];
  for (const model of ['muse-video', 'magi-2', 'wan3-t']) codes.push(`${model}→${(await api('POST', '/api/generations', body({ model, duration: 4 }))).status}`);
  check(row, codes.every((c) => c.endsWith('400')) && mock.stats.submits === s0 && (await newApiBalance()) === b0, `下单被拒：${codes.join('、')}；上游未收到提交，余额未变`);
});

await scenario('1. 正常生成（10 秒）', '预扣 10 秒 → 成功 → 按实际 10 秒扣费', async (row) => {
  const b0 = await newApiBalance();
  const c = await api('POST', '/api/generations', body({}));
  check(row, c.status === 202, `提交 HTTP ${c.status}，任务 ${c.body.id}`);
  const bHold = await newApiBalance();
  check(row, b0 - bHold === 250_000, `提交后 New API 余额 ${usd(b0)} → ${usd(bHold)}（预扣 ${usd(b0 - bHold)}）`);
  const t = await waitFor(c.body.id, ['succeeded', 'failed', 'needs_review']);
  const b1 = await newApiBalance();
  check(row, t.status === 'succeeded', `最终状态 ${t.status}，上游编号 ${t.upstream_id}，轮询 ${t.poll_count} 次`);
  check(row, b0 - b1 === 250_000, `结束后 New API 余额 ${usd(b1)}（共扣 ${usd(b0 - b1)}）`);
  check(row, t.video?.bytes > 0 && mock.stats.cdnRequestsWithAuthorization === 0, `下载 ${t.video?.bytes} 字节，sha256 ${t.video?.sha256?.slice(0, 16)}…；跳转到另一个域名时未携带密钥`);
  check(row, t.cost_usd === 0.3, `采购成本记录 $${t.cost_usd}`);
  row.detail.push(`账本：${ledgerLine(t)}`);
});

await scenario('2. 实际时长短于请求（请求 10 秒，生成 8.5 秒）', '按 8.5 秒扣费，多预扣的退回', async (row) => {
  const b0 = await newApiBalance();
  const c = await api('POST', '/api/generations', body({ prompt: 'x [mock:short]' }));
  const t = await waitFor(c.body.id, ['succeeded', 'failed', 'needs_review']);
  const b1 = await newApiBalance();
  check(row, t.status === 'succeeded' && t.actual_seconds === 8.5, `状态 ${t.status}，实际 ${t.actual_seconds} 秒`);
  check(row, b0 - b1 === 212_500, `New API 余额 ${usd(b0)} → ${usd(b1)}（扣 ${usd(b0 - b1)}）`);
  row.detail.push(`账本：${ledgerLine(t)}`);
});

await scenario('3. 上游生成失败', '全额退回，成本 0', async (row) => {
  const b0 = await newApiBalance();
  const c = await api('POST', '/api/generations', body({ prompt: 'x [mock:fail]' }));
  const t = await waitFor(c.body.id, ['succeeded', 'failed', 'needs_review']);
  const b1 = await newApiBalance();
  check(row, t.status === 'failed', `状态 ${t.status}，错误 ${t.error?.code}`);
  check(row, b0 === b1, `New API 余额 ${usd(b0)} → ${usd(b1)}（未扣钱）`);
  row.detail.push(`账本：${ledgerLine(t)}`);
});

await scenario('3b. 上游失败但上游扣了我们 4 秒（默认规则：失败全额退回）', '客户全额退回；我们的采购成本 $0.12 记入账本', async (row) => {
  const b0 = await newApiBalance();
  const c = await api('POST', '/api/generations', body({ prompt: 'x [mock:fail-charged]' }));
  const t = await waitFor(c.body.id, ['succeeded', 'failed', 'needs_review']);
  const b1 = await newApiBalance();
  check(row, t.status === 'failed' && t.charged_quota === 0, `状态 ${t.status}，向客户收费 ${usd(t.charged_quota)}`);
  check(row, b0 === b1, `New API 余额 ${usd(b0)} → ${usd(b1)}（未扣钱）`);
  check(row, t.cost_usd === 0.12, `采购成本记录 $${t.cost_usd}（4 秒 × $0.03）`);
  row.detail.push(`账本：${ledgerLine(t)}`);
});

await scenario('4. 同一请求编号重复提交 3 次', '只生成一次、只预扣一次', async (row) => {
  const b0 = await newApiBalance();
  const s0 = mock.stats.submits;
  const req = body({ prompt: 'dup' });
  const [a, b] = await Promise.all([api('POST', '/api/generations', req), api('POST', '/api/generations', req)]);
  const c = await api('POST', '/api/generations', req);
  const id = c.body.id;
  const t = await waitFor(id, ['succeeded', 'failed', 'needs_review']);
  const b1 = await newApiBalance();
  check(row, mock.stats.submits - s0 === 1, `上游收到提交 ${mock.stats.submits - s0} 次（HTTP ${a.status}/${b.status}/${c.status}）`);
  check(row, b0 - b1 === 250_000, `New API 余额只扣一次 ${usd(b0 - b1)}`);
  row.detail.push(`账本：${ledgerLine(t)}`);
});

await scenario('5. 提交超时', '不自动重提；预扣保留；管理员按原编号接回后正常完成', async (row) => {
  const b0 = await newApiBalance();
  const s0 = mock.stats.submits;
  const c = await api('POST', '/api/generations', body({ prompt: 'x [mock:submit-timeout]' }));
  check(row, c.body.status === 'submit_unknown', `提交返回状态 ${c.body.status}`);
  await new Promise((r) => setTimeout(r, 3_500));
  check(row, mock.stats.submits - s0 === 1, `等待 3.5 秒后上游提交次数仍为 ${mock.stats.submits - s0}`);
  const bHeld = await newApiBalance();
  check(row, b0 - bHeld === 250_000, `期间预扣保留 ${usd(b0 - bHeld)}`);
  const up = [...mock.tasks.values()].find((m) => m.idempotencyKey === c.body.id)!;
  const r = await admin('POST', `/admin/generations/${c.body.id}/resolve`, { action: 'attach_upstream', upstream_id: up.id, note: 'e2e' });
  check(row, r.status === 200, `管理员接回上游编号 ${up.id}`);
  const t = await waitFor(c.body.id, ['succeeded', 'failed', 'needs_review']);
  const b1 = await newApiBalance();
  check(row, t.status === 'succeeded' && b0 - b1 === 250_000, `最终 ${t.status}，共扣 ${usd(b0 - b1)}`);
  row.detail.push(`账本：${ledgerLine(t)}`);
});

await scenario('6. 提交返回 500', '不自动重提；管理员确认上游未建任务后全额退回', async (row) => {
  const b0 = await newApiBalance();
  const c = await api('POST', '/api/generations', body({ prompt: 'x [mock:submit-500]' }));
  check(row, c.body.status === 'submit_unknown', `提交返回状态 ${c.body.status}`);
  await admin('POST', `/admin/generations/${c.body.id}/resolve`, { action: 'not_submitted' });
  const t = await waitFor(c.body.id, ['failed', 'succeeded', 'needs_review']);
  const b1 = await newApiBalance();
  check(row, t.status === 'failed' && b0 === b1, `最终 ${t.status}，余额 ${usd(b0)} → ${usd(b1)}`);
  row.detail.push(`账本：${ledgerLine(t)}`);
});

await scenario('7. 轮询遇到 429（Retry-After: 1）和 503', '等够 Retry-After 再查同一编号，最终成功', async (row) => {
  const c = await api('POST', '/api/generations', body({ prompt: 'x [mock:poll-flaky]' }));
  const t = await waitFor(c.body.id, ['succeeded', 'failed', 'needs_review']);
  const tr = t.events.filter((e: any) => e.kind === 'poll_transient');
  check(row, t.status === 'succeeded', `最终 ${t.status}`);
  check(row, tr.length === 2 && tr[0].detail.http_status === 429 && tr[1].at - tr[0].at >= 1000, `429 后间隔 ${tr[1] ? tr[1].at - tr[0].at : '?'} 毫秒再查；随后 503 继续查`);
});

await scenario('8. 余额不足（请求 seedance-2.5 30 秒 ≈ $29.40）', '直接拒绝，不调用上游，不扣钱', async (row) => {
  const b0 = await newApiBalance();
  const s0 = mock.stats.submits;
  const c = await api('POST', '/api/generations', body({ model: 'seedance-2.5', duration: 30 }));
  const b1 = await newApiBalance();
  check(row, c.status === 402, `HTTP ${c.status} ${c.body.error?.code}`);
  check(row, mock.stats.submits === s0 && b0 === b1, '上游未被调用，余额不变');
});

await scenario('9. 把造片工厂的失败规则改成"跟上游走"（改配置文件，不重启）', '上游扣 4 秒 → 客户按 4 秒付；上游没扣 → 全额退回', async (row) => {
  editPricing((p) => { p.suppliers.tokenfree = { failure_billing: 'follow_upstream' }; });
  const b0 = await newApiBalance();
  const c = await api('POST', '/api/generations', body({ prompt: 'x [mock:fail-charged]' }));
  const t = await waitFor(c.body.id, ['succeeded', 'failed', 'needs_review']);
  const b1 = await newApiBalance();
  check(row, t.status === 'failed' && t.billed_seconds === 4, `状态 ${t.status}，按 ${t.billed_seconds} 秒收费`);
  check(row, b0 - b1 === 100_000, `New API 余额 ${usd(b0)} → ${usd(b1)}（扣 ${usd(b0 - b1)} = 4 秒 × $0.05）`);
  row.detail.push(`账本：${ledgerLine(t)}`);
  const c2 = await api('POST', '/api/generations', body({ prompt: 'x [mock:fail-free]' }));
  const t2 = await waitFor(c2.body.id, ['succeeded', 'failed', 'needs_review']);
  const b2 = await newApiBalance();
  check(row, t2.status === 'failed' && b2 === b1, `上游报告未扣费：状态 ${t2.status}，余额 ${usd(b1)} → ${usd(b2)}（全额退回）`);
  editPricing((p) => { p.suppliers.tokenfree = { failure_billing: 'refund_all' }; });
});

await scenario('10. 下架模型 muse-video-2.0（改配置文件，不重启）', '模型目录不再显示；新任务被拒绝、不扣钱；恢复后可用', async (row) => {
  editPricing((p) => { p.models['tokenfree/muse-video-2.0'].hidden = true; });
  const listed = (await api('GET', '/api/models')).body.data.map((m: any) => m.id);
  check(row, !listed.includes('tokenfree/muse-video-2.0'), `下架后模型目录：${listed.join('、')}`);
  const b0 = await newApiBalance();
  const s0 = mock.stats.submits;
  const c = await api('POST', '/api/generations', body({}));
  const b1 = await newApiBalance();
  check(row, c.status === 400 && mock.stats.submits === s0 && b0 === b1, `下单 HTTP ${c.status} ${c.body.error?.code}；上游未被调用；余额不变`);
  editPricing((p) => { delete p.models['tokenfree/muse-video-2.0'].hidden; });
  const back = (await api('GET', '/api/models')).body.data.map((m: any) => m.id);
  check(row, back.includes('tokenfree/muse-video-2.0'), '恢复后重新出现在模型目录');
});

const rec = (await admin('GET', '/admin/reconcile')).body;
const endBalance = await newApiBalance();
const models = (await api('GET', '/api/models')).body.data.map((m: any) => `${m.id}（${m.min_seconds}–${m.max_seconds} 秒，${(m.resolutions ?? []).join('/')}，售价 $${m.price_per_second.usd}/秒）`);

await app.stop();
await mock.close();
// Strongest check: what really left the customer's New API wallet must equal what our ledger says we charged.
const walletMatchesLedger = startBalance - endBalance === rec.totals.captured_quota && rec.totals.held_outstanding_quota === 0;
const allOk = rows.every((r) => r.ok) && rec.ok && walletMatchesLedger;
if (allOk) rmSync(dataDir, { recursive: true, force: true });
else console.log(`kept task database for inspection: ${dataDir}`);
const md = [
  '# M0-B 测试记录：真实 New API 余额 + 模拟造片工厂',
  '',
  `- 运行时间：${new Date().toISOString()}`,
  `- New API：${NEWAPI_URL}（v1.0.0-rc.53，测试客户账号 id=${ACCOUNT}）`,
  '- 上游：模拟造片工厂（本地，不产生任何费用）',
  '- 轮询间隔：为缩短测试时间改为 0.3–0.5 秒（正式配置为 8–10 秒）',
  `- 结果：**${allOk ? '全部通过' : '有失败项'}**（${rows.filter((r) => r.ok).length}/${rows.length} 个场景，对账${rec.ok ? '无问题' : '有问题'}）`,
  `- 测试客户 New API 余额：开始 ${usd(startBalance)} → 结束 ${usd(endBalance)}，净扣 ${usd(startBalance - endBalance)}；账本记录的扣费合计 ${usd(rec.totals.captured_quota)} —— ${walletMatchesLedger ? '✅ 两者一致' : '❌ 不一致'}`,
  `- 本次记录的采购成本合计（模拟价）：$${rec.totals.cost_usd}`,
  '',
  '模型目录（模拟上游 GET /v1/models 只返回模型名，与真实造片工厂一致；时长/分辨率/价格来自价格表）：',
  ...models.map((m: string) => `- ${m}`),
  '',
  ...rows.flatMap((r) => [`## ${r.ok ? '✅' : '❌'} ${r.name}`, '', `预期：${r.expect}`, '', ...r.detail.map((d) => `- ${d}`), '']),
  '## 对账',
  '',
  '```json',
  JSON.stringify(rec, null, 2),
  '```',
  '',
].join('\n');
if (outPath) { writeFileSync(outPath, md); console.log(`record written to ${outPath}`); } else { console.log(md); }
process.exit(allOk ? 0 : 1);
