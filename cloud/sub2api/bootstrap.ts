// One-time / idempotent configuration of the test sub2api instance, done only
// through its public HTTP API (no source changes).
//
//   RTV_TESTENV=/path/to/rainbow-tv-testenv node cloud/sub2api/bootstrap.ts
//
// What it does:
//   1. Signs the administrator in (e-mail + password from admin.secret.env,
//      generated on first run — change them in the sub2api UI for anything but a
//      throwaway test instance).
//   2. Creates a demo customer account with a test balance.
//   3. Creates a narrowly scoped admin API key (users.read,
//      users.balance.read, users.balance.write) for the Rainbow task service to
//      read/hold/refund customer balance, saved into
//      $RTV_TESTENV/task-service.secret.env (mode 600).
//
// Before this script can work, the administrator must once open the sub2api
// web UI, read the deployment & operations compliance notice and accept it —
// that acknowledgement is a statement for a person, not for a script.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const testenv = env.RTV_TESTENV;
if (!testenv) throw new Error('RTV_TESTENV is required');
const base = (env.SUB2API_URL ?? 'http://127.0.0.1:3400').replace(/\/+$/, '');
const DEMO_EMAIL = env.RTV_DEMO_USER ?? 'demo-customer@example.invalid';
const DEMO_TOPUP_USD = Number(env.RTV_DEMO_TOPUP_USD ?? '20');

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}
function writeEnvFile(path: string, values: Record<string, string>): void {
  const body = Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  writeFileSync(path, body, { mode: 0o600 });
}
const randomSecret = (n = 24): string => randomBytes(n).toString('base64url');

type Json = Record<string, any>;
async function call(method: string, path: string, opts: { jwt?: string; body?: unknown } = {}): Promise<Json> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.jwt) headers.authorization = `Bearer ${opts.jwt}`;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  let json: Json;
  try { json = JSON.parse(text); } catch { throw new Error(`${method} ${path}: HTTP ${res.status} non-JSON response`); }
  if (json.code === 'ADMIN_COMPLIANCE_ACK_REQUIRED') {
    throw new Error('the administrator has not accepted the deployment & operations compliance notice in the sub2api UI yet; open the web UI, read and accept it, then run this script again');
  }
  if (!res.ok || json.code !== 0) throw new Error(`${method} ${path}: HTTP ${res.status} ${json.message ?? json.code ?? ''}`);
  return json;
}

const adminFile = join(testenv, 'admin.secret.env');
const serviceFile = join(testenv, 'task-service.secret.env');
const admin = readEnvFile(adminFile);
if (!admin.SUB2API_ADMIN_EMAIL) {
  admin.SUB2API_ADMIN_EMAIL = 'rtvadmin@example.invalid';
  admin.SUB2API_ADMIN_PASSWORD = randomSecret();
  writeEnvFile(adminFile, admin);
  console.log(`administrator account written to ${adminFile} — create it in the sub2api UI (setup screen) with this e-mail and password`);
}

const login = await call('POST', '/api/v1/auth/login', { body: { email: admin.SUB2API_ADMIN_EMAIL, password: admin.SUB2API_ADMIN_PASSWORD } });
const jwt: string = login.data?.access_token;
if (typeof jwt !== 'string' || !jwt) throw new Error('admin login returned no access token (is this account an administrator?)');

// Demo customer (sub2api customers sign in by e-mail address).
const found = await call('GET', `/api/v1/admin/users?search=${encodeURIComponent(DEMO_EMAIL)}&page=1&page_size=20`, { jwt });
const items: Json[] = found.data?.items ?? [];
let demo = items.find((u) => u.email === DEMO_EMAIL);
if (!demo) {
  const demoPw = randomSecret();
  const created = await call('POST', '/api/v1/admin/users', { jwt, body: {
    email: DEMO_EMAIL, password: demoPw, username: 'Demo customer (test)', notes: 'created by cloud/sub2api/bootstrap.ts', role: 'user',
  } });
  demo = created.data;
  if (!demo?.id) throw new Error('demo user was not created');
  admin.DEMO_CUSTOMER_EMAIL = DEMO_EMAIL;
  admin.DEMO_CUSTOMER_PASSWORD = demoPw;
  writeEnvFile(adminFile, admin);
  await call('POST', `/api/v1/admin/users/${demo.id}/balance`, { jwt, body: { balance: DEMO_TOPUP_USD, operation: 'set', notes: 'initial test balance (bootstrap)' } });
  console.log(`demo customer created (id=${demo.id}) with $${DEMO_TOPUP_USD} test balance`);
} else {
  console.log(`demo customer exists (id=${demo.id})`);
}

// Scoped admin API key for the task service: read users, read/write balance only.
const svc = readEnvFile(serviceFile);
if (!svc.SUB2API_ADMIN_KEY) {
  const created = await call('POST', '/api/v1/admin/settings/admin-api-keys', { jwt, body: {
    name: 'rainbow-task-service',
    description: 'read users and move customer balance only (wallet of the Rainbow task service)',
    enabled: true,
    policy: { rules: [], global_permissions: ['users.read', 'users.balance.read', 'users.balance.write'] },
  } });
  const key = created.data?.key;
  if (typeof key !== 'string' || !key) throw new Error('admin API key was created but the secret was not returned');
  svc.SUB2API_ADMIN_KEY = key;
  svc.SUB2API_URL = base;
  writeEnvFile(serviceFile, svc);
  console.log('task-service admin API key created (users.read + users.balance.read/write) and saved to task-service.secret.env');
} else {
  console.log('task-service admin API key already present');
}
console.log(`DEMO_ACCOUNT_ID=${demo.id}`);
