// M0-C acceptance run: behaves like the client would, over HTTP only.
//
//   login -> balance -> catalog -> upload local reference image -> one generation per
//   on-sale model (catalog defaults: 5 s, lowest quality, lowest resolution) -> poll ->
//   download video to a local folder, check sha256 -> tell the server to delete its copy
//   -> balance again -> ledger / supplier cost / reconciliation -> model hide-switch demo
//
// Each generation is submitted ONCE. If the submit answer is lost, the script looks the
// task up by client_request_id; it never resubmits under a new id and never re-runs a
// failed model (CEO decision 2026-12-19: a failed model is reported, not retried).
//
//   RTV_ADMIN_KEY=… RTV_LOGIN_USER=demo-customer RTV_LOGIN_PASSWORD=… \
//   node scripts/m0c-acceptance.ts --base http://127.0.0.1:3310 --out ../rainbow-tv-testenv/m0c-run \
//        --label mock --record /tmp/m0c-record.md [--hide-demo <pricing file used by the service>]
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { rainbowScene } from './png.ts';

const arg = (name: string, d?: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : d;
};
const BASE = arg('base', 'http://127.0.0.1:3310')!.replace(/\/+$/, '');
const OUT = resolve(arg('out') ?? (() => { throw new Error('--out <dir> required'); })());
const LABEL = arg('label', 'run')!;
const RECORD = arg('record');
const HIDE_DEMO = arg('hide-demo');
const HIDE_MODEL = arg('hide-model', 'tokenfree/muse-video-2.0')!;
const ONLY = arg('models');
const PROMPT = arg('prompt', 'A gentle rainbow over green hills, the camera slowly pushes in, soft clouds drift, cinematic, calm')!;
const TIMEOUT_MS = Number(arg('timeout-min', '40')) * 60_000;
const ADMIN_KEY = process.env.RTV_ADMIN_KEY;
const USER = process.env.RTV_LOGIN_USER;
const PASSWORD = process.env.RTV_LOGIN_PASSWORD;
if (!ADMIN_KEY || !USER || !PASSWORD) throw new Error('set RTV_ADMIN_KEY, RTV_LOGIN_USER, RTV_LOGIN_PASSWORD');
mkdirSync(OUT, { recursive: true });

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const log = (s: string): void => console.log(`[m0c ${new Date().toISOString().slice(11, 19)}] ${s}`);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let token = '';
async function call(method: string, path: string, o: { body?: unknown; raw?: Buffer; type?: string; admin?: boolean; noAuth?: boolean; timeoutMs?: number } = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (!o.noAuth) headers.authorization = `Bearer ${o.admin ? ADMIN_KEY : token}`;
  let body: BodyInit | undefined;
  if (o.raw) { body = new Uint8Array(o.raw); headers['content-type'] = o.type ?? 'application/octet-stream'; } else if (o.body !== undefined) { body = JSON.stringify(o.body); headers['content-type'] = 'application/json'; }
  const res = await fetch(BASE + path, { method, headers, body, signal: AbortSignal.timeout(o.timeoutMs ?? 120_000) });
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, headers: res.headers, body: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

const rec: Record<string, any> = { label: LABEL, base: BASE, started_at: new Date().toISOString(), runs: [] as any[] };

// 1. login like a customer
const login = await call('POST', '/api/session', { body: { username: USER, password: PASSWORD }, noAuth: true });
if (login.status !== 201) throw new Error(`login failed: ${login.status} ${JSON.stringify(login.body)}`);
token = login.body.token;
rec.account_id = login.body.account_id;
log(`logged in as account ${login.body.account_id}`);

const health = (await call('GET', '/healthz', { noAuth: true })).body;
const balanceBefore = (await call('GET', '/api/account')).body.balance;
const spendBefore = (await call('GET', '/admin/spend', { admin: true })).body;
const supplierUsage = async (): Promise<any> => (await call('GET', '/admin/suppliers/usage', { admin: true })).body;
const supplierBefore = await supplierUsage();
rec.supplier_before = supplierBefore;
rec.balance_before = balanceBefore;
rec.spend_before = { cap_usd: spendBefore.cap_usd, committed_usd: spendBefore.committed_usd };
rec.health = health;
log(`balance before: ${balanceBefore.quota} quota ($${balanceBefore.usd}); spend committed $${spendBefore.committed_usd} of cap ${spendBefore.cap_usd ?? 'none'}`);

// 2. catalog
const catalog = (await call('GET', '/api/models')).body;
rec.catalog = catalog.data.map((m: any) => ({ id: m.id, display_name: m.display_name, durations: m.durations, resolutions: m.resolutions, qualities: m.qualities, inputs: m.inputs, defaults: m.defaults, price_per_second: m.price_per_second }));
const models = catalog.data.filter((m: any) => !ONLY || ONLY.split(',').includes(m.id));
log(`catalog: ${catalog.data.map((m: any) => `${m.id} (default ${m.defaults.seconds}s ${m.defaults.resolution} ${m.defaults.quality})`).join(', ')}`);

// 3. local reference image -> asset
const imagePath = arg('image') ?? join(OUT, 'reference.png');
if (!arg('image')) writeFileSync(imagePath, rainbowScene());
const image = readFileSync(imagePath);
const up = await call('POST', '/api/assets', { raw: image, type: 'image/png', timeoutMs: 60_000 });
if (up.status !== 201) throw new Error(`upload failed: ${up.status} ${JSON.stringify(up.body)}`);
rec.reference = { path: imagePath, bytes: image.length, sha256: sha(image), asset_id: up.body.id };
log(`uploaded ${imagePath} (${image.length} bytes) -> ${up.body.id}`);

// 4. one generation per model, submitted once each
const stamp = Date.now().toString(36);
for (const m of models) {
  const refField = m.inputs.includes('reference_images') ? 'reference_images' : m.inputs.includes('input_reference') ? 'input_reference' : null;
  const body: Record<string, unknown> = { client_request_id: `m0c-${LABEL}-${m.id.replace(/[^\w.-]/g, '_')}-${stamp}`, model: m.id, prompt: PROMPT };
  if (refField === 'reference_images') body.reference_images = [up.body.id];
  else if (refField) body[refField] = up.body.id;
  const est = { seconds: m.defaults.seconds, price_quota: Math.ceil(m.price_per_second.quota * m.defaults.seconds) };
  const run: any = { model: m.id, client_request_id: body.client_request_id, reference_field: refField, estimate: est };
  rec.runs.push(run);
  let r: Awaited<ReturnType<typeof call>> | undefined;
  try {
    r = await call('POST', '/api/generations', { body, timeoutMs: 120_000 });
  } catch (err) {
    log(`${m.id}: submit answer lost (${(err as Error).name}); looking it up by client_request_id, NOT resubmitting`);
    await sleep(3_000);
    const found = (await call('GET', `/api/generations?client_request_id=${encodeURIComponent(String(body.client_request_id))}`)).body.data;
    if (found.length) r = { status: 200, body: found[0], headers: new Headers() };
  }
  run.submit_status = r?.status ?? null;
  if (!r || (r.status !== 202 && r.status !== 200)) {
    run.submit_error = r?.body?.error ?? 'no answer';
    log(`${m.id}: NOT submitted: ${JSON.stringify(run.submit_error)}`);
    continue;
  }
  run.id = r.body.id;
  log(`${m.id}: submitted ${r.body.id} (${r.body.requested_seconds}s ${r.body.resolution} ${r.body.quality}, held ${r.body.hold_quota} quota)`);
}

// 5. poll until each is final (or needs a human)
const t0 = Date.now();
for (;;) {
  const open = rec.runs.filter((x: any) => x.id && !x.final);
  if (!open.length) break;
  if (Date.now() - t0 > TIMEOUT_MS) { log('timeout waiting; tasks keep running on the server and can be resumed'); break; }
  for (const run of open) {
    const g = (await call('GET', `/api/generations/${run.id}`)).body;
    if (g.stage !== run.last_stage || g.progress !== run.last_progress) log(`${run.model}: ${g.stage}${g.progress !== null && g.progress !== undefined ? ` ${g.progress}%` : ''}`);
    run.last_stage = g.stage; run.last_progress = g.progress;
    if (g.stage === 'succeeded' || g.stage === 'failed' || g.stage === 'attention') { run.final = g; run.elapsed_s = Math.round((Date.now() - t0) / 1000); }
  }
  await sleep(5_000);
}

// 6. collect videos to this machine, then let the server delete its copy
for (const run of rec.runs.filter((x: any) => x.final?.stage === 'succeeded')) {
  const g = run.final;
  const v = await call('GET', g.content.url, { timeoutMs: 10 * 60_000 });
  const file = join(OUT, `${LABEL}-${run.model.replace(/[^\w.-]/g, '_')}.mp4`);
  writeFileSync(file, v.body);
  const got = sha(v.body);
  run.video = { file, bytes: v.body.length, sha256: got, sha256_matches: got === g.content.sha256, mp4_ftyp: v.body.subarray(4, 8).toString('latin1') === 'ftyp' };
  const del = await call('DELETE', g.content.url);
  run.server_copy_deleted = del.status === 200 && !!del.body.content_deleted_at;
  log(`${run.model}: saved ${file} (${v.body.length} bytes, sha256 ok=${run.video.sha256_matches}, mp4=${run.video.mp4_ftyp}); server copy deleted=${run.server_copy_deleted}`);
}

// 7. money: customer side (New API balance) and our purchase cost per task
const balanceAfter = (await call('GET', '/api/account')).body.balance;
rec.balance_after = balanceAfter;
for (const run of rec.runs.filter((x: any) => x.id)) {
  const a = (await call('GET', `/admin/generations/${run.id}`, { admin: true })).body;
  const upstreamFinal = a.events.find((e: any) => e.kind === 'upstream_succeeded' || e.kind === 'upstream_failed');
  run.admin = {
    status: a.status, upstream_id: a.upstream_id, requested_seconds: a.requested_seconds, actual_seconds: a.actual_seconds, billed_seconds: a.billed_seconds,
    hold_quota: a.hold_quota, charged_quota: a.charged_quota, released_quota: a.released_quota, cost_usd: a.cost_usd,
    error: a.error, review_reason: a.review_reason,
    ledger: a.ledger.map((l: any) => ({ type: l.type, amount_quota: l.amount_quota, seconds: l.seconds, cost_usd: l.cost_usd_micros / 1e6, wallet_status: l.wallet_status, note: l.note })),
    assets: a.assets, upstream_final: upstreamFinal?.detail?.upstream ?? null,
    submitted_at: a.events.find((e: any) => e.kind === 'submit_accepted')?.at ?? null,
  };
}
const asset = (await call('GET', `/api/assets/${up.body.id}`)).body;
rec.reference.after = { deleted: asset.deleted, deleted_at: asset.deleted_at };
const charged = rec.runs.reduce((s: number, x: any) => s + (x.admin?.charged_quota ?? 0), 0);
const held = rec.runs.reduce((s: number, x: any) => s + (x.admin && ['succeeded', 'failed'].includes(x.admin.status) ? 0 : x.admin?.hold_quota ?? 0), 0);
rec.money = {
  balance_drop_quota: balanceBefore.quota - balanceAfter.quota,
  charged_quota_sum: charged,
  still_held_quota: held,
  balance_matches_ledger: balanceBefore.quota - balanceAfter.quota === charged + held,
  purchase_cost_usd: Math.round(rec.runs.reduce((s: number, x: any) => s + (x.admin?.cost_usd ?? 0), 0) * 1e6) / 1e6,
};
rec.reconcile = (await call('GET', '/admin/reconcile', { admin: true })).body;
// Supplier side: its wallet balance drop should equal our recorded purchase cost.
const supplierAfter = await supplierUsage();
rec.supplier_after = supplierAfter;
const sb = supplierBefore?.tokenfree?.balanceUsd; const sa = supplierAfter?.tokenfree?.balanceUsd;
rec.money.supplier_balance_drop_usd = typeof sb === 'number' && typeof sa === 'number' ? Math.round((sb - sa) * 1e8) / 1e8 : null;
rec.money.supplier_matches_cost = rec.money.supplier_balance_drop_usd === null ? null : Math.abs(rec.money.supplier_balance_drop_usd - rec.money.purchase_cost_usd) < 0.005;
const spendAfter = (await call('GET', '/admin/spend', { admin: true })).body;
rec.spend_after = { cap_usd: spendAfter.cap_usd, committed_usd: spendAfter.committed_usd, remaining_usd: spendAfter.remaining_usd };
log(`balance after: ${balanceAfter.quota} (drop ${rec.money.balance_drop_quota}; charged ${charged}; matches=${rec.money.balance_matches_ledger}); purchase cost $${rec.money.purchase_cost_usd}`);

// 8. model hide switch (no generation is created: the hidden model is refused before any hold)
if (HIDE_DEMO) {
  const edit = (fn: (p: any) => void): void => {
    const p = JSON.parse(readFileSync(HIDE_DEMO, 'utf8'));
    fn(p);
    writeFileSync(HIDE_DEMO, `${JSON.stringify(p, null, 2)}\n`);
    const t = Date.now() / 1000 + 1;
    utimesSync(HIDE_DEMO, t, t);
  };
  const listed = async (): Promise<boolean> => (await call('GET', '/api/models')).body.data.some((m: any) => m.id === HIDE_MODEL);
  const demo: any = { model: HIDE_MODEL, before_listed: await listed() };
  const original = readFileSync(HIDE_DEMO, 'utf8');
  try {
    edit((p) => { p.models[HIDE_MODEL].hidden = true; });
    demo.after_hide_listed = await listed();
    const rej = await call('POST', '/api/generations', { body: { client_request_id: `m0c-${LABEL}-hide-${stamp}`, model: HIDE_MODEL, prompt: 'hide-switch demo' } });
    demo.submit_while_hidden = { status: rej.status, code: rej.body?.error?.code };
    demo.admin_sees = (await call('GET', '/admin/catalog', { admin: true })).body.models.find((m: any) => m.id === HIDE_MODEL)?.unavailableReason;
  } finally {
    writeFileSync(HIDE_DEMO, original);
    const t = Date.now() / 1000 + 2;
    utimesSync(HIDE_DEMO, t, t);
  }
  demo.after_unhide_listed = await listed();
  rec.hide_demo = demo;
  log(`hide switch: listed ${demo.before_listed} -> hidden ${!demo.after_hide_listed} -> submit ${demo.submit_while_hidden.status} ${demo.submit_while_hidden.code} -> back ${demo.after_unhide_listed}`);
}
rec.finished_at = new Date().toISOString();
writeFileSync(join(OUT, `${LABEL}-result.json`), JSON.stringify(rec, null, 2));

// 9. human-readable record
if (RECORD) {
  const q = (n: number): string => `${n} 额度（$${(n / 500_000).toFixed(4)}）`;
  const L: string[] = [];
  L.push(`# M0-C 验收记录（${LABEL === 'real' ? '真实造片工厂' : '模拟上游'}）`, '');
  L.push(`由 \`cloud/task-service/scripts/m0c-acceptance.ts\` 自动生成。开始 ${rec.started_at}，结束 ${rec.finished_at}。`, '');
  L.push(`- 后台：${BASE}（钱包：${health.wallet}，供应商：${health.suppliers.join(', ')}）`);
  L.push(`- 登录：客户账号 \`${USER}\` 用 \`POST /api/session\` 登录（New API 账号 id ${rec.account_id}），客户端只持有自己的 rtv_ 令牌`);
  const fetchCount = Math.max(0, ...rec.runs.flatMap((x: any) => (x.admin?.assets ?? []).map((a: any) => a.fetch_count)));
  L.push(`- 参考图：本机文件 \`${imagePath.split('/').slice(-2).join('/')}\`（${image.length} 字节，sha256 \`${rec.reference.sha256.slice(0, 16)}…\`），上传为 \`${up.body.id}\`，所有模型共用这一张；上游通过签名链接共下载 ${fetchCount} 次；全部生成结束后后台已删除：**${asset.deleted ? '是' : '否'}**`);
  L.push(`- 测试花费上限：${spendBefore.cap_usd === null ? '未设置' : `$${spendBefore.cap_usd}`}；本次之前已用 $${spendBefore.committed_usd}，之后 $${spendAfter.committed_usd}`, '');
  L.push('## 模型目录（客户看到的）', '', '| 模型 | 时长范围 | 分辨率 | 质量 | 默认值 | 售价/秒 |', '|---|---|---|---|---|---|');
  for (const m of rec.catalog) L.push(`| ${m.display_name} (\`${m.id}\`) | ${m.durations.min}–${m.durations.max} 秒 | ${m.resolutions.join(' / ')} | ${m.qualities.join(' / ')} | ${m.defaults.seconds} 秒 · ${m.defaults.resolution} · ${m.defaults.quality} | $${m.price_per_second.usd} |`);
  L.push('', '## 每个模型一次生成', '', '| 模型 | 结果 | 上游编号 | 请求/实际/计费秒数 | 用时 | 参考图字段 | 客户扣费 | 我们的采购成本 | 成片存到本机 |', '|---|---|---|---|---|---|---|---|---|');
  for (const r of rec.runs) {
    const a = r.admin;
    if (!a) { L.push(`| \`${r.model}\` | 未提交：${JSON.stringify(r.submit_error)} | – | – | – | – | – | – | – |`); continue; }
    const fetched = (a.assets ?? []).map((x: any) => x.field).join(', ') || '–';
    const vid = r.video ? `\`${r.video.file.split('/').slice(-2).join('/')}\`（${r.video.bytes} 字节，sha256 一致：${r.video.sha256_matches ? '是' : '否'}；MP4：${r.video.mp4_ftyp ? '是' : '否'}；后台副本已删：${r.server_copy_deleted ? '是' : '否'}）` : '–';
    L.push(`| \`${r.model}\` | ${a.status}${a.error ? `：${a.error.code} ${a.error.message}` : ''} | \`${a.upstream_id ?? '–'}\` | ${a.requested_seconds} / ${a.actual_seconds ?? '–'} / ${a.billed_seconds ?? '–'} | ${r.elapsed_s ?? '–'} 秒 | ${fetched} | ${q(a.charged_quota)} | $${a.cost_usd} | ${vid} |`);
  }
  L.push('', '## 对账', '');
  L.push(`- 客户余额（New API）：之前 ${q(balanceBefore.quota)}，之后 ${q(balanceAfter.quota)}，**减少 ${q(rec.money.balance_drop_quota)}**`);
  L.push(`- 账本扣费合计：${q(charged)}${held ? `；仍冻结 ${q(held)}` : ''} → 余额变化与账本${rec.money.balance_matches_ledger ? '**一致**' : '**不一致**'}`);
  L.push(`- 我们的采购成本合计（按实际秒数 × 采购单价）：**$${rec.money.purchase_cost_usd}**`);
  if (rec.money.supplier_balance_drop_usd !== null) {
    L.push(`- 供应商钱包（\`GET /v1/usage\`）：之前 $${supplierBefore.tokenfree.balanceUsd}，之后 $${supplierAfter.tokenfree.balanceUsd}，**减少 $${rec.money.supplier_balance_drop_usd}** → 与我们记录的采购成本${rec.money.supplier_matches_cost ? '**一致**' : '**不一致，需核对**'}`);
  }
  L.push(`- 后台对账 \`/admin/reconcile\`：${rec.reconcile.ok ? '**无问题**' : `有 ${rec.reconcile.problems.length} 项待处理`}`, '');
  L.push('### 账本明细', '');
  for (const r of rec.runs.filter((x: any) => x.admin)) {
    L.push(`- \`${r.model}\`：${r.admin.ledger.map((l: any) => `${l.type} ${l.amount_quota}${l.seconds !== null ? `（${l.seconds} 秒）` : ''}${l.cost_usd ? ` 成本 $${l.cost_usd}` : ''} [${l.wallet_status}]`).join(' → ')}`);
  }
  if (rec.runs.some((x: any) => x.admin?.upstream_final)) {
    L.push('', '### 上游最终返回（用于核对上游计费字段）', '');
    for (const r of rec.runs.filter((x: any) => x.admin?.upstream_final)) L.push(`- \`${r.model}\`：\`${JSON.stringify(r.admin.upstream_final)}\``);
  }
  if (rec.hide_demo) {
    const d = rec.hide_demo;
    L.push('', '## 模型下架开关演示（改配置即生效，不发新版客户端，不产生费用）', '');
    L.push(`1. 下架前：目录里有 \`${d.model}\`：${d.before_listed ? '是' : '否'}`);
    L.push(`2. 在价格表里给它加 \`"hidden": true\` 并保存（不重启服务）→ 目录里还有它：${d.after_hide_listed ? '是' : '**否**'}；管理员目录标记：\`${d.admin_sees}\``);
    L.push(`3. 下架期间提交它 → HTTP ${d.submit_while_hidden.status}，错误码 \`${d.submit_while_hidden.code}\`（没有预扣，没有发给上游）`);
    L.push(`4. 删掉 \`hidden\` → 目录里恢复：${d.after_unhide_listed ? '**是**' : '否'}`);
  }
  writeFileSync(RECORD, `${L.join('\n')}\n`);
  log(`record written to ${RECORD}`);
}
