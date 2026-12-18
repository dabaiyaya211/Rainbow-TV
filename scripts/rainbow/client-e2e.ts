// Rainbow account channel: end-to-end check of the real client code against a real Rainbow backend.
//
//   RAINBOW_API_URL=http://127.0.0.1:3310 RAINBOW_ACCOUNT_TOKEN=rtv_… \
//     node --experimental-strip-types scripts/rainbow/client-e2e.ts --yes --out record.md \
//       [--model tokenfree/muse-video-2.0] [--image path/to/ref.png] [--mock] [--pricing-file path/to/pricing.json]
//
// What it does (each step is written to the record):
//   1. account, balance and model list (defaults must be 5 s / lowest quality / lowest resolution)
//   2. one video with a local reference image, saved on this computer (sha256 checked)
//   3. --mock only: close the app while a task is still running, reopen, and let it finish by itself
//   4. --pricing-file only: hide a model on the backend; the client must stop offering and ordering it
//
// Every generation is a real order on that backend. On a backend wired to the real supplier this
// costs money: run it only inside the approved test budget. Without --yes nothing is submitted.
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const flag = (name: string) => process.argv.includes(`--${name}`);

const apiUrl = process.env.RAINBOW_API_URL;
const token = process.env.RAINBOW_ACCOUNT_TOKEN;
if (!apiUrl || !token) {
  console.error('Set RAINBOW_API_URL and RAINBOW_ACCOUNT_TOKEN.');
  process.exit(2);
}
const mock = flag('mock');
const out = arg('out') ?? 'rainbow-client-e2e.md';
const pricingFile = arg('pricing-file');

// Isolated app data: never touches the real OpenTV/Rainbow data on this computer.
const home = await mkdtemp(path.join(os.tmpdir(), 'rainbow-client-e2e-'));
Object.assign(process.env, {
  HOME: home, USERPROFILE: home,
  OPENTV_PROJECTS_DIR: path.join(home, 'projects'),
  OPENTV_CONFIG_PATH: path.join(home, 'config.json'),
  OPENTV_VELA_BIN: path.join(home, 'no-vela'),
  AMR_HOME: path.join(home, 'amr'),
  OPENTV_PRISM_ENV: 'off',
  OPENTV_TELEMETRY: '0',
});
const { createServer } = await import('../../server/index.ts');
const { clearOpenDesignCaches } = await import('../../server/providers/opendesign.ts');

const lines: string[] = [];
const log = (s = '') => { lines.push(s); console.log(s); };
const save = () => writeFile(out, lines.join('\n') + '\n');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function api(p: string, init: RequestInit = {}) {
  const res = await fetch(apiUrl + p, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

/** A small, real PNG (a colour gradient) so the supplier gets a meaningful picture. */
function gradientPng(w = 320, h = 180): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = Math.round(255 * x / w); raw[o + 1] = Math.round(255 * y / h); raw[o + 2] = 200;
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

async function open() {
  clearOpenDesignCaches();
  return createServer({ projectsDir: process.env.OPENTV_PROJECTS_DIR, configPath: process.env.OPENTV_CONFIG_PATH, enableWatcher: false });
}
type Studio = Awaited<ReturnType<typeof open>>;

async function project(studio: Studio, model: string, prompt: string, image: Buffer) {
  const { project, canvas } = await studio.store.createProject({ name: 'Rainbow 验收', aspectRatio: '16:9' });
  const saved = await studio.store.saveAssetBuffer(project.id, {
    buffer: image, filename: 'reference.png', kind: 'image', category: 'image', role: 'first_frame',
    mimeType: 'image/png', canvasId: canvas.id, source: 'uploaded',
  });
  const descriptor = (await studio.providers.listModelsWithWarnings({ refresh: true })).models.find(m => m.id === 'opendesign:' + model);
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [{
    id: 'clip', type: 'video', position: { x: 0, y: 0 },
    data: {
      label: '镜1', nodeType: 'video', status: 'idle', mode: 'image-to-video', model: 'opendesign:' + model,
      providerId: 'opendesign-account', prompt,
      // Same as picking the model in the app: the form starts from the backend defaults.
      ...(descriptor?.capabilities?.defaultResolution ? { resolution: descriptor.capabilities.defaultResolution } : {}),
      ...(descriptor?.capabilities?.defaultDuration ? { durationSec: descriptor.capabilities.defaultDuration } : {}),
      inputAssets: [{ id: saved.id, relativePath: saved.relativePath, kind: saved.kind, role: saved.role,
        mimeType: saved.mimeType, name: saved.name, createdAt: saved.createdAt }],
    },
  }] });
  return { project, canvas };
}

log(`# Rainbow 账户通道 · 客户端端到端记录`);
log();
log(`- 时间：${new Date().toISOString()}`);
log(`- 后台：${apiUrl}${mock ? '（模拟上游，不产生费用）' : ''}`);
log(`- 客户端代码：${process.env.GIT_COMMIT ?? '(本地工作区)'}；临时数据目录 ${home}（不碰本机真实数据）`);
log();

let studio = await open();
const status = await studio.providers.getAccountStatus(true);
log(`## 1. 登录、余额、模型目录`);
log();
log(`- 登录：${status.signedIn ? '✅ 已登录' : '❌ 未登录'}，账户 ${status.userId ?? '-'}，余额 ${status.billing?.balanceUsd ?? '-'} 美元`);
if (!status.signedIn) { log(`- 错误：${status.error}`); await save(); process.exit(1); }
const { models } = await studio.providers.listModelsWithWarnings({ refresh: true });
const cloud = models.filter(m => m.providerId === 'opendesign-account');
const backendModels = (await api('/api/models')).body?.data ?? [];
log(`- 客户端显示的模型（${cloud.length} 个，与后台 \`GET /api/models\` 返回的 ${backendModels.length} 个一致：${cloud.length === backendModels.length ? '✅' : '❌'}）：`);
log();
log(`| 模型 | 默认时长 | 默认分辨率 | 可选时长 | 单价（美元/秒） |`);
log(`|---|---|---|---|---|`);
for (const m of cloud) {
  const d = m.capabilities?.durations ?? [];
  log(`| ${m.displayName}（\`${m.id.replace('opendesign:', '')}\`） | ${m.capabilities?.defaultDuration ?? '-'} 秒 | ${m.capabilities?.defaultResolution ?? '-'} | ${d.length ? `${d[0]}–${d.at(-1)} 秒` : '-'} | ${m.priceUsd ?? '-'} |`);
}
log();
await save();

if (!flag('yes')) {
  log('没有加 `--yes`，到此为止，不提交生成。');
  await save();
  await studio.close();
  process.exit(0);
}

const model = arg('model') ?? cloud.slice().sort((a, b) => (a.priceUsd ?? 9) - (b.priceUsd ?? 9))[0]?.id.replace('opendesign:', '');
if (!model) throw new Error('no model');
const image = arg('image') ? await readFile(arg('image')!) : gradientPng();

log(`## 2. 带本机参考图生成一个视频，存回本机`);
log();
const balanceBefore = status.billing?.balanceUsd;
const p1 = await project(studio, model, '彩虹下的小城，镜头缓慢推进', image);
const started = Date.now();
const progress: string[] = [];
const { eventBus } = await import('../../server/events.ts');
const stopListening = eventBus.subscribe((e: any) => {
  const msg = e?.payload?.job?.message ?? e?.payload?.message;
  const short = typeof msg === 'string' ? msg.replace(/（已等待.*?）/, '') : '';
  if (short && /Rainbow|参考图|成片/.test(short) && !progress.includes(short)) progress.push(short);
});
let ok = false;
try {
  const { node } = await studio.executor.runNode(p1.project.id, p1.canvas.id, 'clip');
  const meta = await studio.store.getProject(p1.project.id);
  const asset = node.data.outputAssets?.[0];
  const file = asset ? path.join(meta.rootDir, asset.relativePath) : '';
  const bytes = file ? await readFile(file) : Buffer.alloc(0);
  const order = meta.videoOrders?.[0];
  const remote = order ? (await api(`/api/generations/${order.taskId}`)).body : null;
  ok = node.data.status === 'completed' && bytes.length > 0;
  log(`- 模型 \`${model}\`，参考图 ${image.length} 字节（本机文件，先上传到后台素材中转）`);
  log(`- 结果：${ok ? '✅ 成功' : '❌ 失败'}，用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
  log(`- 后台任务：\`${order?.taskId}\`，提交参数 ${remote?.requested_seconds ?? '-'} 秒 / ${remote?.resolution ?? '-'} / ${remote?.quality ?? '-'}`);
  log(`- 成片存到本机：\`${file}\`，${bytes.length} 字节，SHA-256 \`${sha(bytes)}\``);
  log(`- 与后台记录的 SHA-256 一致：${remote?.content?.sha256 ? (remote.content.sha256 === sha(bytes) ? '✅' : '❌') : '（后台副本已删除，下载时已核对）'}`);
  log(`- 扣费：${order?.actualCostUsd ?? remote?.charged_usd ?? '-'} 美元；余额 ${balanceBefore} → ${(await studio.providers.getAccountStatus(true)).billing?.balanceUsd} 美元`);
  log(`- 本机订单记录：状态 \`${order?.status}\`（saved = 已存到本机）`);
  if (order) {
    const t0 = Date.now();
    let deletedAt: number | null = null;
    while (Date.now() - t0 < 20_000 && !deletedAt) {
      deletedAt = (await api(`/api/generations/${order.taskId}`)).body?.content_deleted_at ?? null;
      if (!deletedAt) await new Promise(r => setTimeout(r, 500));
    }
    log(`- 存好后通知后台删除副本：${deletedAt ? `✅ 已删除（存盘后约 ${Math.max(1, Math.round((Date.now() - t0) / 1000))} 秒内）` : '❌ 20 秒内没有删除'}`);
  }
  if (progress.length) {
    log(`- 客户端显示过的进度（节选）：`);
    for (const m of progress.slice(0, 6)) log(`  - ${m}`);
  }
} catch (error) {
  log(`- ❌ 失败：${error instanceof Error ? error.message : String(error)}`);
}
stopListening();
log();
await save();

if (mock) {
  log(`## 3. 生成中关掉客户端，重开后自动接着完成（不重复下单）`);
  log();
  process.env.RAINBOW_LOCAL_WAIT_MS = '2000';
  process.env.RAINBOW_RECOVERY_DELAY_MS = '600000';
  const p2 = await project(studio, model, '关掉重开恢复测试：雨后的街道', image);
  try {
    await studio.executor.runNode(p2.project.id, p2.canvas.id, 'clip');
    log('- ⚠️ 任务在本地等待结束前就完成了，没有测到恢复');
  } catch (error) {
    log(`- 关掉前：本地等待结束，节点显示：「${(error instanceof Error ? error.message : String(error)).slice(0, 120)}…」`);
  }
  const pending = (await studio.store.getProject(p2.project.id)).videoOrders?.[0];
  log(`- 本机订单：\`${pending?.taskId}\`，状态 \`${pending?.status}\``);
  await studio.close();
  log(`- 已关闭客户端。`);
  process.env.RAINBOW_LOCAL_WAIT_MS = '';
  process.env.RAINBOW_RECOVERY_DELAY_MS = '500';
  process.env.RAINBOW_RECOVERY_INTERVAL_MS = '2000';
  studio = await open();
  await studio.providers.getAccountStatus(true);
  log(`- 重新打开客户端，等待自动恢复…`);
  const deadline = Date.now() + 120_000;
  let order = pending;
  while (Date.now() < deadline) {
    order = (await studio.store.getProject(p2.project.id)).videoOrders?.[0];
    if (order?.status === 'saved' || order?.status === 'failed') break;
    await new Promise(r => setTimeout(r, 1000));
  }
  const crid = pending ? (await api(`/api/generations/${pending.taskId}`)).body?.client_request_id : undefined;
  const same = crid ? (await api(`/api/generations?client_request_id=${encodeURIComponent(crid)}`)).body?.data ?? [] : [];
  const node = (await studio.store.getCanvas(p2.project.id, p2.canvas.id)).nodes[0];
  log(`- 重开后：订单状态 \`${order?.status}\`，节点 \`${node.data.status}\`，成片 ${node.data.outputAssets?.length ? '✅ 已存到本机' : '❌ 没有'}`);
  log(`- 同一订单编号在后台只有 ${same.length} 个任务：${same.length === 1 ? '✅ 没有重复下单' : '❌'}`);
  log();
  await save();
}

if (pricingFile) {
  log(`## 4. 后台下架一个模型，客户端立即不再显示、也不能下单`);
  log();
  const before = await readFile(pricingFile, 'utf8');
  const pricing = JSON.parse(before);
  const key = Object.keys(pricing.models ?? {}).find(k => k === model) ?? model;
  const p3 = await project(studio, model, '下架测试', image);
  const tasksBefore = ((await api('/api/generations?limit=200')).body?.data ?? []).length;
  try {
    pricing.models[key] = { ...pricing.models[key], hidden: true };
    await writeFile(pricingFile, JSON.stringify(pricing, null, 2));
    await new Promise(r => setTimeout(r, 1500));
    const after = (await studio.providers.listModelsWithWarnings({ refresh: true })).models.map(m => m.id);
    log(`- 在后台价格表里把 \`${key}\` 设为 \`hidden: true\`（不重启后台、不改客户端）`);
    log(`- 客户端模型列表里还有它吗：${after.includes('opendesign:' + model) ? '❌ 还在' : '✅ 已消失'}`);
    try {
      await studio.executor.runNode(p3.project.id, p3.canvas.id, 'clip');
      log('- ❌ 旧画布上的节点仍然提交成功了');
    } catch (error) {
      log(`- 旧画布上用这个模型运行：✅ 被拒绝 —「${(error instanceof Error ? error.message : String(error)).slice(0, 100)}」`);
    }
    const tasksAfter = ((await api('/api/generations?limit=200')).body?.data ?? []).length;
    log(`- 后台任务数 ${tasksBefore} → ${tasksAfter}：${tasksAfter === tasksBefore ? '✅ 没有下单、没有扣费' : '❌'}`);
  } finally {
    await writeFile(pricingFile, before);
    log(`- 已恢复价格表（模型重新上架）。`);
  }
  log();
}

await save();
await studio.close();
console.log(`\nrecord: ${out}`);
process.exit(ok ? 0 : 1);
