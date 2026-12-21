// Make a batch of redeem codes and save them to a CSV file for the owner to hand out (M4-A).
//
//   RTV_API_URL=http://127.0.0.1:3310 RTV_ADMIN_KEY=... \
//     node --disable-warning=ExperimentalWarning scripts/redeem-batch.ts \
//       --value 100 --count 10 --days 30 --note "内测第一批" --out /path/to/codes.csv
//
// - The admin key comes from the environment (the local secret file), never from the command line.
// - The codes exist in plain text only in the answer of this one call. The server keeps hashes, so
//   if the file is lost make a new batch (and cancel the old one with POST /admin/redeem/codes/{id}/void).
// - The file is created with owner-only permission and an existing file is never overwritten.
import { existsSync, writeFileSync } from 'node:fs';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const base = (process.env.RTV_API_URL ?? 'http://127.0.0.1:3310').replace(/\/+$/, '');
const key = process.env.RTV_ADMIN_KEY;
const out = arg('out');
const value = Number(arg('value'));
const count = Number(arg('count'));
if (!key || !out || !(value > 0) || !(count >= 1)) {
  console.error('usage: RTV_ADMIN_KEY=... [RTV_API_URL=...] node scripts/redeem-batch.ts --value <yuan> --count <n> [--days <n>] [--note <text>] --out <file.csv>');
  process.exit(2);
}
if (existsSync(out)) { console.error(`${out} already exists; choose a new file name (nothing was created on the server)`); process.exit(2); }

const body: Record<string, unknown> = { face_value_cny: value, count, note: arg('note') };
if (arg('days')) body.valid_days = Number(arg('days'));
const res = await fetch(`${base}/admin/redeem/batches`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const data = await res.json() as { batch?: Record<string, any>; codes?: string[]; error?: { code: string; message: string } };
if (!res.ok || !data.batch || !data.codes) { console.error(`failed: HTTP ${res.status} ${data.error?.code ?? ''} ${data.error?.message ?? ''}`); process.exit(1); }

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const q = (s: unknown): string => `"${String(s ?? '').replaceAll('"', '""')}"`;
const rows = [['兑换码', '面额（元）', '有效期至', '批次编号', '批次备注'].map(q).join(',')];
for (const c of data.codes) rows.push([q(c), data.batch.face_value.cny, day(data.batch.expires_at), q(data.batch.id), q(data.batch.note)].join(','));
writeFileSync(out, '﻿' + rows.join('\r\n') + '\r\n', { mode: 0o600, flag: 'wx' }); // BOM so Excel reads the Chinese headings
console.log(`batch ${data.batch.id}: ${data.codes.length} codes of ¥${data.batch.face_value.cny}, valid until ${day(data.batch.expires_at)}`);
console.log(`saved to ${out} (owner-only file). The codes are not stored on the server in readable form.`);
