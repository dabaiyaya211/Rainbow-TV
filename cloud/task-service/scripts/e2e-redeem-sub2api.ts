// Redeem-code check against the REAL test sub2api (customer balance lives there). No supplier, no
// generation, no cost: it makes one small batch, redeems one code for the demo account, compares the
// sub2api balance before and after, tries the same code again, then takes the money back out so the
// demo account ends where it started. Writes a Markdown test record.
//
//   SUB2API_URL=http://127.0.0.1:3400 SUB2API_ADMIN_KEY=... RTV_DEMO_ACCOUNT=2 \
//     node --disable-warning=ExperimentalWarning scripts/e2e-redeem-sub2api.ts --out ../../docs/cloud/M4-A-sub2api-record.md
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Config, loadPricing } from '../src/config.ts';
import { startApp } from '../src/server.ts';
import { Sub2ApiWallet } from '../src/wallet.ts';

const env = process.env;
const SUB2API_URL = env.SUB2API_URL ?? 'http://127.0.0.1:3400';
const ADMIN_KEY = env.SUB2API_ADMIN_KEY;
const ACCOUNT = env.RTV_DEMO_ACCOUNT ?? '2';
if (!ADMIN_KEY) throw new Error('SUB2API_ADMIN_KEY required (from task-service.secret.env)');
const outIdx = process.argv.indexOf('--out');
const outPath = outIdx > 0 ? resolve(process.argv[outIdx + 1]) : undefined;

const dataDir = mkdtempSync(join(tmpdir(), 'rtv-redeem-e2e-'));
const cfg: Config = {
  host: '127.0.0.1', port: 0, dataDir, serviceKey: 'e2e-service-key', adminKey: 'e2e-admin-key',
  wallet: { kind: 'sub2api', url: SUB2API_URL, adminKey: ADMIN_KEY }, suppliers: [],
  pricing: loadPricing(resolve(import.meta.dirname, '../config/pricing.json')),
  pollMinMs: 300, pollMaxMs: 500, pollBackoffMaxMs: 3_000, taskDeadlineMs: 120_000,
  submitTimeoutMs: 1_000, requestTimeoutMs: 5_000, downloadTimeoutMs: 10_000, downloadMaxAttempts: 3,
  catalogTtlMs: 60_000, workerTickMs: 100, maxVideoBytes: 100 * 1024 * 1024,
  relay: { port: 0, host: '127.0.0.1', allowHttp: true, secret: 'e2e-relay-secret', urlTtlMs: 60 * 60_000, maxAssetBytes: 10 * 1024 * 1024, unusedTtlMs: 24 * 60 * 60_000 },
  videoRetentionMs: 72 * 60 * 60_000, sessionTtlMs: 60 * 60_000,
};
const wallet = new Sub2ApiWallet(SUB2API_URL, ADMIN_KEY, cfg.pricing.quota_per_usd);
const app = await startApp(cfg, { suppliers: new Map(), wallet, worker: false });
const call = async (base: 'user' | 'admin', method: string, path: string, body?: unknown) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${base === 'admin' ? cfg.adminKey : cfg.serviceKey}` };
  if (base === 'user') headers['x-rainbow-account'] = ACCOUNT;
  const r = await fetch(app.url + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() as any };
};

const lines: string[] = [];
let failed = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) failed++; lines.push(`| ${name} | ${ok ? '通过' : '**失败**'} | ${detail} |`); console.log(ok ? 'PASS' : 'FAIL', name, detail); };

try {
  const before = await wallet.balance(ACCOUNT);
  const batch = await call('admin', 'POST', '/admin/redeem/batches', { face_value_cny: 1, count: 2, valid_days: 1, note: 'e2e check (sub2api)' });
  check('生成 2 个 ¥1.00 的码', batch.status === 201 && batch.body.codes.length === 2, `批次 ${batch.body.batch?.id}`);
  const [c1] = batch.body.codes as string[];
  const r1 = await call('user', 'POST', '/api/redeem', { code: c1 });
  const credited = r1.body.redeemed?.credited_quota as number;
  check('核销成功', r1.status === 200, `到账 ${credited} 额度，返回余额 ¥${r1.body.balance?.cny}`);
  const mid = await wallet.balance(ACCOUNT);
  check('sub2api 里的余额恰好增加了到账额度', mid - before === credited, `${before} → ${mid}（+${mid - before}）`);
  const r2 = await call('user', 'POST', '/api/redeem', { code: c1 });
  check('同一个码再用被拒绝（redeem_code_used）', r2.status === 409 && r2.body.error.code === 'redeem_code_used');
  check('再用一次没有多加钱', (await wallet.balance(ACCOUNT)) === mid);
  const detail = await call('admin', 'POST', '/admin/redeem/lookup', { code: c1 });
  check('管理员能查到谁用了', detail.body.status === 'redeemed' && detail.body.account_id === ACCOUNT && detail.body.topup?.status === 'applied', `账号 ${detail.body.account_id}`);
  const rec = await call('admin', 'GET', '/admin/reconcile');
  check('对账无问题', rec.body.ok === true, JSON.stringify(rec.body.problems));
  // put the demo account back where it was, and cancel the unused code
  const back = await wallet.debit(ACCOUNT, credited);
  check('测试额度已从演示账号扣回', back.kind === 'applied' && (await wallet.balance(ACCOUNT)) === before);
  const id2 = (await call('admin', 'POST', '/admin/redeem/lookup', { code: batch.body.codes[1] })).body.id;
  await call('admin', 'POST', `/admin/redeem/codes/${id2}/void`, { reason: 'e2e cleanup' });
} finally {
  await app.stop();
  rmSync(dataDir, { recursive: true, force: true });
}

const md = ['# M4-A 兑换码对真实测试 sub2api 的验证记录', '', `- 时间：${new Date().toISOString()}`, `- 演示账号：${ACCOUNT}（用后已扣回，余额恢复原值）`, '- 供应商：无（本检查不生成视频，不花钱）', '', '| 检查 | 结果 | 说明 |', '|---|---|---|', ...lines, '', failed ? `**有 ${failed} 项失败**` : '全部通过。', ''].join('\n');
if (outPath) writeFileSync(outPath, md);
console.log(md);
process.exit(failed ? 1 : 0);
