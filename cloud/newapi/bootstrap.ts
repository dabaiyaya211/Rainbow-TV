// One-time / idempotent configuration of the test New API instance, done only
// through its public HTTP API (no source changes).
//
//   RTV_TESTENV=/path/to/rainbow-tv-testenv node cloud/newapi/bootstrap.ts
//
// What it does:
//   1. Initializes the root admin if the instance is fresh (password generated
//      into $RTV_TESTENV/admin.secret.env, mode 600, never printed).
//   2. Sets RetryTimes=0 so New API never re-sends a request on another channel
//      (duplicate video generations would be billed twice upstream).
//   3. Creates a demo customer account with test balance.
//   4. Creates a narrowly scoped personal access token (user:read, user:write)
//      for the Rainbow task service to hold/charge/refund customer balance,
//      saved into $RTV_TESTENV/task-service.secret.env (mode 600).
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const testenv = env.RTV_TESTENV;
if (!testenv) throw new Error('RTV_TESTENV is required');
const base = (env.NEWAPI_URL ?? 'http://127.0.0.1:3300').replace(/\/$/, '');
const DEMO_USER = env.RTV_DEMO_USER ?? 'demo-customer';
const DEMO_TOPUP_USD = Number(env.RTV_DEMO_TOPUP_USD ?? '20');
const QUOTA_PER_USD = 500_000; // New API default QuotaPerUnit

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
async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Json> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  let json: Json;
  try { json = JSON.parse(text); } catch { throw new Error(`${method} ${path}: HTTP ${res.status} non-JSON response`); }
  if (!res.ok || json.success === false) throw new Error(`${method} ${path}: HTTP ${res.status} ${json.message ?? json.code ?? ''}`);
  return json;
}

const adminFile = join(testenv, 'admin.secret.env');
const serviceFile = join(testenv, 'task-service.secret.env');
const admin = readEnvFile(adminFile);
if (!admin.NEWAPI_ADMIN_USER) {
  admin.NEWAPI_ADMIN_USER = 'rtvadmin';
  admin.NEWAPI_ADMIN_PASSWORD = randomSecret();
  writeEnvFile(adminFile, admin);
}

const setup = await call('GET', '/api/setup');
if (!setup.data?.status) {
  await call('POST', '/api/setup', { body: {
    username: admin.NEWAPI_ADMIN_USER, password: admin.NEWAPI_ADMIN_PASSWORD,
    confirmPassword: admin.NEWAPI_ADMIN_PASSWORD, SelfUseModeEnabled: false, DemoSiteEnabled: false,
  } });
  console.log('root admin initialized');
}

const login = await call('POST', '/api/user/login', { body: { username: admin.NEWAPI_ADMIN_USER, password: admin.NEWAPI_ADMIN_PASSWORD } });
const jwt: string = login.data.access_token;

await call('PUT', '/api/option/', { token: jwt, body: { key: 'RetryTimes', value: '0' } });
console.log('RetryTimes=0 (no automatic re-send to another channel)');

// Demo customer
const found = await call('GET', `/api/user/search?keyword=${encodeURIComponent(DEMO_USER)}`, { token: jwt });
const items: Json[] = found.data?.items ?? found.data ?? [];
let demo = items.find((u) => u.username === DEMO_USER);
if (!demo) {
  const demoPw = randomSecret();
  await call('POST', '/api/user/', { token: jwt, body: { username: DEMO_USER, password: demoPw, display_name: 'Demo customer (test)' } });
  admin.DEMO_CUSTOMER_PASSWORD = demoPw;
  writeEnvFile(adminFile, admin);
  const again = await call('GET', `/api/user/search?keyword=${encodeURIComponent(DEMO_USER)}`, { token: jwt });
  demo = (again.data?.items ?? again.data ?? []).find((u: Json) => u.username === DEMO_USER);
  if (!demo) throw new Error('demo user was not created');
  await call('POST', '/api/user/manage', { token: jwt, body: { id: demo.id, action: 'add_quota', mode: 'add', value: Math.round(DEMO_TOPUP_USD * QUOTA_PER_USD) } });
  console.log(`demo customer created (id=${demo.id}) with $${DEMO_TOPUP_USD} test balance`);
} else {
  console.log(`demo customer exists (id=${demo.id})`);
}

// Scoped PAT for the task service
const svc = readEnvFile(serviceFile);
if (!svc.NEWAPI_ADMIN_PAT) {
  const scopes = ['user:read', 'user:write'];
  const expiresAt = Math.floor(Date.now() / 1000) + 90 * 24 * 3600;
  const proof = await call('POST', '/api/verify', { token: jwt, body: {
    method: 'password', scope: 'access_token.generate', context: { scopes, expires_at: expiresAt },
    password: admin.NEWAPI_ADMIN_PASSWORD,
  } });
  const created = await call('POST', '/api/user/access_tokens', {
    token: jwt, headers: { 'x-security-proof': proof.data.proof_token },
    body: { name: 'rainbow-task-service (test)', scopes, expires_at: expiresAt },
  });
  svc.NEWAPI_ADMIN_PAT = created.data.token;
  svc.NEWAPI_URL = base;
  writeEnvFile(serviceFile, svc);
  console.log('task-service access token created (scopes user:read,user:write; 90 days) and saved to task-service.secret.env');
} else {
  console.log('task-service access token already present');
}
console.log(`DEMO_ACCOUNT_ID=${demo.id}`);
