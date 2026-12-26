// M10 (RAI-30, reworked in RAI-34): talk to the OFFICIAL Jimeng "全能画布 CLI" (`dreamina-canvas`, auth name
// `canvas_cli`) on the customer's computer.
//
// Rainbow-only file. Rules this file keeps:
//  - Only the official program is called. It is never bundled, patched or bypassed. Installing/updating it
//    lives in jimeng-install.ts and only ever uses the official installer scripts.
//  - Sign-in is the tool's own web authorization (device code): `auth login` gives a link, the customer clicks
//    "允许" on jimeng.jianying.com, `auth wait` returns. The login state stays in the tool's own folder; we never
//    read, copy or send it anywhere. Only https://jimeng.jianying.com/ links are ever opened.
//  - Raw tool output never reaches the interface or the logs: it is turned into a `JimengErrorKind`.
//  - Jimeng generation spends the customer's Jimeng points. Nothing here touches Rainbow quota.
//  - One task at a time per request, official waiting only (the Jimeng terms forbid batch/high-frequency calls).
//
// Every command line is built in `ARGS` / `buildNodeArgs`, so a real-account check can adjust one place.
// Facts about the tool are written down in docs/rainbow/M10-canvas-cli-notes.md.

import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnManaged, stopChild } from '../child-processes.ts';
import { findExecutable, pathCandidates } from '../executables.ts';
import { downloadMediaOutput } from './atlascloud.ts';
import { searchDirs } from '../toolchain.ts';
import {
  JIMENG_COPY,
  JIMENG_DEFAULT_CREDIT_CEILING,
  JIMENG_INSTALL_URL,
  JIMENG_PROVIDER_ID,
  JimengError,
  type JimengAccountInfo,
  type JimengErrorKind,
  type JimengLoginProgress,
  type JimengStatus,
  isAllowedJimengAuthUrl,
} from '../../shared/jimeng.ts';
import type { ModelDescriptor } from '../../shared/types.ts';

const PROBE_TIMEOUT_MS = 20_000;
const LOGIN_BUDGET_MS = 5 * 60_000; // official guidance: wait at most 5 minutes for the click on "允许"
const IMAGE_TIMEOUT_MS = 5 * 60_000;
const VIDEO_TIMEOUT_MS = 20 * 60_000;
const POLL_WAIT_S = 60;
const MAX_OUTPUT_CHARS = 512 * 1024;
const MODELS_TTL_MS = 5 * 60_000;

/** Command words of the official tool (all verified against its installed help/schema, see the notes file). */
export const ARGS = {
  version: ['version'],
  status: ['auth', 'status'],
  account: ['auth', 'account'],
  login: ['auth', 'login', '--no-browser'],
  wait: (deviceCode: string, seconds: number) => ['auth', 'wait', '--device-code', deviceCode, '--timeout', `${seconds}s`],
  logout: ['auth', 'logout'],
  models: (type: 'image' | 'video') => ['model', 'ls', '--type', type],
  updateCheck: ['update', '--check'],
  update: ['update'],
  createCanvas: (name: string) => ['canvas', 'create', name],
  upload: (project: string, file: string) => ['resource', 'upload', '--project-id', project, '--file', file, '--type', 'image'],
  wait_op: (submitId: string, project: string, seconds: number) => ['operation', 'wait', submitId, '--project-id', project, '--timeout', `${seconds}s`, '--interval', '5s'],
  download: (resourceId: string, project: string, output: string) => ['resource', 'download', resourceId, '--project-id', project, '--output', output],
} as const;

/** Flags added to every call: machine-readable output, never ask questions on a terminal. */
const COMMON_FLAGS = ['--format', 'json', '--non-interactive'];

// ---------------------------------------------------------------------------------------------
// Finding the tool

// The server hands its environment over once at start-up (see `configureJimengEnv`); tests pass their own.
let configuredEnv: NodeJS.ProcessEnv = {};
export function configureJimengEnv(env: NodeJS.ProcessEnv): void {
  configuredEnv = env;
  forgetJimengStatus();
}
export function jimengEnv(): NodeJS.ProcessEnv {
  return configuredEnv;
}

/** Environment handed to the official tool: what it needs to run and reach its own folder, nothing else. */
export function canvasCliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = [
    'PATH', 'Path', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'ComSpec', 'PATHEXT',
    'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'DISPLAY', 'WAYLAND_DISPLAY',
    // Windows system facts (no secrets). RAI-47: the official PowerShell installer stops at once with "run this in native
    // Windows PowerShell" when `OS` is missing, and with "unsupported architecture" when PROCESSOR_ARCHITECTURE is missing.
    'OS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432', 'NUMBER_OF_PROCESSORS', 'windir', 'SystemDrive', 'USERNAME', 'USERDOMAIN',
    'COMPUTERNAME', 'ALLUSERSPROFILE', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles',
    'HOMEDRIVE', 'HOMEPATH', 'PUBLIC', 'PSModulePath',
  ];
  const out: NodeJS.ProcessEnv = {};
  for (const key of keep) if (env[key] !== undefined) out[key] = env[key];
  // The tool's own settings (state folder, region ...). The program path and download base are ours, not its.
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('DREAMINA_CANVAS_') && key !== 'DREAMINA_CANVAS_BIN' && key !== 'DREAMINA_CANVAS_DOWNLOAD_BASE') out[key] = value;
  }
  return out;
}

export function programNames(platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'win32' ? ['dreamina-canvas.exe', 'dreamina-canvas.cmd', 'dreamina-canvas'] : ['dreamina-canvas'];
}

/** Folders the official installer uses by default (per-user, no administrator rights). */
export function installDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const p = platform === 'win32' ? path.win32 : path.posix;
  return [env.DREAMINA_CANVAS_INSTALL_DIR, p.join(home, '.local', 'bin'), p.join(home, 'bin')].filter((d): d is string => !!d);
}

/** `DREAMINA_CANVAS_BIN` (a full path) wins; otherwise PATH and the folders the official installer writes to. */
export async function resolveCanvasCli(env: NodeJS.ProcessEnv = configuredEnv, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const dirs = [...searchDirs(env, platform), ...installDirs(env, platform)];
  const sep = platform === 'win32' ? ';' : ':';
  return findExecutable([
    env.DREAMINA_CANVAS_BIN?.trim(),
    ...pathCandidates(programNames(platform), dirs.join(sep), platform),
  ]);
}

// ---------------------------------------------------------------------------------------------
// Running it

export interface RunResult { code: number | null; text: string; timedOut: boolean; aborted: boolean }

/** A script path (only reachable through DREAMINA_CANVAS_BIN, used by the test stand-in) runs on Node. */
export function toolCommand(bin: string, args: string[], env: NodeJS.ProcessEnv): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (/\.(?:mjs|cjs|js)$/i.test(bin)) return { file: process.execPath, args: [bin, ...args], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } };
  return { file: bin, args, env };
}

export async function runTool(bin: string, args: string[], env: NodeJS.ProcessEnv, opts: { signal?: AbortSignal; timeoutMs?: number; cwd?: string } = {}): Promise<RunResult> {
  if (opts.signal?.aborted) return { code: null, text: '', timedOut: false, aborted: true };
  const cmd = toolCommand(bin, [...args, ...COMMON_FLAGS], canvasCliEnv(env));
  const child = spawnManaged(cmd.file, cmd.args, { env: cmd.env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let text = '';
  let timedOut = false;
  let aborted = false;
  const take = (chunk: Buffer) => { if (text.length < MAX_OUTPUT_CHARS) text += chunk.toString('utf8'); };
  child.stdout?.on('data', take);
  child.stderr?.on('data', take);
  const onAbort = () => { aborted = true; void stopChild(child); };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; void stopChild(child); }, opts.timeoutMs) : undefined;
  try {
    const code = await new Promise<number | null>((resolve) => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    return { code, text, timedOut, aborted };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

// ---------------------------------------------------------------------------------------------
// Understanding what it says (never shown raw)

export interface Envelope {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code?: number; message?: string; reason?: string };
  /** Whole parsed body, for fields next to `error` (e.g. `creditConfirmation`). */
  body: Record<string, unknown>;
}

function firstJson(text: string): unknown {
  const start = text.search(/[{[]/);
  if (start < 0) return undefined;
  for (let end = text.lastIndexOf(text[start] === '{' ? '}' : ']'); end > start; end = text.lastIndexOf(text[start] === '{' ? '}' : ']', end - 1)) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch (error) { if (!(error instanceof SyntaxError)) throw error; /* try a shorter slice */ }
  }
  return undefined;
}

/** The tool's one-line JSON answer (`{"ok":true,"data":…}` or `{"ok":false,"error":{code,message,reason}}`). */
export function parseEnvelope(text: string): Envelope | undefined {
  const json = firstJson(text);
  if (!json || typeof json !== 'object' || Array.isArray(json)) return undefined;
  const body = json as Record<string, unknown>;
  if (typeof body.ok !== 'boolean') return undefined;
  const data = body.data && typeof body.data === 'object' ? body.data as Record<string, unknown> : undefined;
  const raw = body.error && typeof body.error === 'object' ? body.error as Record<string, unknown> : undefined;
  const error = raw ? {
    code: typeof raw.code === 'number' ? raw.code : undefined,
    message: typeof raw.message === 'string' ? raw.message : undefined,
    reason: typeof raw.reason === 'string' ? raw.reason : undefined,
  } : undefined;
  return { ok: body.ok, data, error, body };
}

function findKey(value: unknown, match: RegExp, depth = 0): unknown {
  if (!value || typeof value !== 'object' || depth > 6) return undefined;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (match.test(key) && child !== null && typeof child !== 'object') return child;
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    const found = findKey(child, match, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function classifyToolText(text: string): JimengErrorKind {
  const t = text.toLowerCase();
  if (/aigccomplianceconfirmationrequired|compliance/.test(t)) return 'compliance_required';
  if (/insufficient|not enough|积分不足|余额不足|credit.{0,20}(?:exhaust|不足|insufficient)|quota/.test(t)) return 'insufficient_credit';
  if (/not[ _-]?vip|vip required|membership|需要.{0,6}会员/.test(t)) return 'vip_required';
  if (/authentication is required|not[ _-]?logged|not[ _-]?login|please log ?in|login required|unauthori[sz]ed|未登录|请先登录|token.{0,12}(?:expired|invalid)|\b401\b/.test(t)) return 'not_logged_in';
  if (/network|dns|econnrefused|enotfound|etimedout|connection (?:refused|reset)|tls|certificate|网络/.test(t)) return 'network';
  if (/denied|reject|declin|user refus/.test(t)) return 'login_denied';
  if (/cancel/.test(t)) return 'login_cancelled';
  if (/expired/.test(t)) return 'login_expired';
  return 'tool_error';
}

/** Turns a failed answer of the tool into a safe kind. */
export function classifyFailure(result: RunResult, envelope = parseEnvelope(result.text)): JimengErrorKind {
  if (result.timedOut) return 'network';
  const err = envelope?.error;
  if (err) {
    if (err.code === 3) return 'not_logged_in';
    if (err.code === 40014) return 'login_expired';
    if (err.code === 40011) return 'login_timeout';
    if (err.reason && /dns|network|timeout/.test(err.reason)) return 'network';
    return classifyToolText(`${err.reason ?? ''} ${err.message ?? ''}`);
  }
  return classifyToolText(result.text);
}

function asNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function asString(value: unknown, max = 80): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
}

/** `auth account` answer -> what the settings card shows. */
export function parseAccount(data: Record<string, unknown> | undefined): { account: JimengAccountInfo; credits?: number } {
  const credits = data?.credits && typeof data.credits === 'object' ? (data.credits as Record<string, unknown>).available : undefined;
  return {
    account: {
      name: asString(data?.displayName),
      vip: typeof data?.isVip === 'boolean' ? data.isVip : undefined,
      vipLevel: asString(data?.vipLevel, 40),
    },
    credits: asNumber(credits ?? data?.availableCredits),
  };
}

// ---------------------------------------------------------------------------------------------
// Models (what `model ls` says this account can use)

export interface JimengModelInfo { id: string; name: string; type: 'image' | 'video'; modes: string[] }

let modelsCache: { at: number; value: JimengModelInfo[] } | undefined;
/** Membership as last read from `auth account`; only decides which model is pre-selected. */
let knownVip: boolean | undefined;

function modeNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const name = typeof item === 'string' ? item : item && typeof item === 'object'
      ? asString((item as Record<string, unknown>).mode ?? (item as Record<string, unknown>).name ?? (item as Record<string, unknown>).id, 40) : undefined;
    if (name) out.push(name);
  }
  return out;
}

export function parseModelList(data: Record<string, unknown> | undefined, type: 'image' | 'video'): JimengModelInfo[] {
  const items = Array.isArray(data?.items) ? data.items : [];
  const out: JimengModelInfo[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = asString(item.model, 80);
    if (!id || !/^[\w.-]+$/.test(id) || (item.type !== undefined && item.type !== type)) continue;
    out.push({ id, name: asString(item.displayName, 60) ?? id, type, modes: modeNames(item.modes) });
  }
  return out;
}

async function loadModels(bin: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<JimengModelInfo[]> {
  if (modelsCache && Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache.value;
  const out: JimengModelInfo[] = [];
  for (const type of ['image', 'video'] as const) {
    const res = await runTool(bin, [...ARGS.models(type)], env, { signal, timeoutMs: PROBE_TIMEOUT_MS });
    const env2 = res.code === 0 ? parseEnvelope(res.text) : undefined;
    if (env2?.ok) out.push(...parseModelList(env2.data, type));
  }
  modelsCache = { at: Date.now(), value: out };
  return out;
}

// ---------------------------------------------------------------------------------------------
// Status

export async function getJimengStatus(env: NodeJS.ProcessEnv = configuredEnv, signal?: AbortSignal): Promise<JimengStatus> {
  const bin = await resolveCanvasCli(env);
  // Read at return time: a component action may finish while the slower checks below are still running.
  const base = { installUrl: JIMENG_INSTALL_URL, get update() { return lastUpdateCheck; } };
  if (!bin) return { installUrl: JIMENG_INSTALL_URL, state: 'not_installed' };
  const ver = await runTool(bin, [...ARGS.version], env, { signal, timeoutMs: PROBE_TIMEOUT_MS });
  const verEnv = ver.code === 0 ? parseEnvelope(ver.text) : undefined;
  if (!verEnv?.ok) return { ...base, state: 'error', error: ver.timedOut ? 'network' : 'tool_error' };
  const version = asString(verEnv.data?.version, 40);
  const auth = await runTool(bin, [...ARGS.status], env, { signal, timeoutMs: PROBE_TIMEOUT_MS });
  const authEnv = auth.code === 0 ? parseEnvelope(auth.text) : undefined;
  if (auth.aborted) return { ...base, state: 'error', version, error: 'tool_error' };
  if (!authEnv?.ok) return { ...base, state: 'error', version, error: classifyFailure(auth) };
  if (authEnv.data?.loggedIn !== true) return { ...base, state: 'logged_out', version };
  const acct = await runTool(bin, [...ARGS.account], env, { signal, timeoutMs: PROBE_TIMEOUT_MS });
  const acctEnv = parseEnvelope(acct.text);
  if (!acctEnv?.ok) {
    if (acctEnv?.error?.code === 3) return { ...base, state: 'logged_out', version };
    return { ...base, state: 'logged_in', version }; // signed in, details not readable right now
  }
  const { account, credits } = parseAccount(acctEnv.data);
  knownVip = account.vip;
  const models = (await loadModels(bin, env, signal)).map((m) => m.name);
  return { ...base, state: 'logged_in', version, account, credits, models: models.length ? models : undefined };
}

let statusCache: { at: number; value: JimengStatus } | undefined;
const STATUS_TTL_MS = 30_000;

/** Same as `getJimengStatus`, but remembers the answer for a short time (the model list asks often). */
export async function getJimengStatusCached(env: NodeJS.ProcessEnv = configuredEnv, signal?: AbortSignal): Promise<JimengStatus> {
  if (statusCache && Date.now() - statusCache.at < STATUS_TTL_MS) return statusCache.value;
  const value = await getJimengStatus(env, signal);
  statusCache = { at: Date.now(), value };
  return value;
}

export function forgetJimengStatus(): void {
  statusCache = undefined;
  modelsCache = undefined;
}

/** Result of the last "检查更新" (kept in memory; cleared when the component changes). */
let lastUpdateCheck: { latest: string; available: boolean } | undefined;
export function setJimengUpdateCheck(value: { latest: string; available: boolean } | undefined): void {
  lastUpdateCheck = value;
  forgetJimengStatus();
}

// ---------------------------------------------------------------------------------------------
// Opening the authorization page in the customer's own browser

type BrowserOpener = (url: string) => Promise<boolean>;

/** Opens the system browser. No shell is involved, so the address cannot be read as a command. */
export const openInSystemBrowser: BrowserOpener = (url) => new Promise((resolve) => {
  const win = process.platform === 'win32';
  const cmd = win ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = win ? ['url.dll,FileProtocolHandler', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.once('error', () => resolve(false));
    child.once('spawn', () => { child.unref(); resolve(true); });
  } catch {
    resolve(false);
  }
});

let browserOpener: BrowserOpener = openInSystemBrowser;
/** Whether the browser could be opened. A failure only changes the wording in the window (the link stays visible). */
async function openBrowser(url: string): Promise<boolean> {
  try {
    const opened = await browserOpener(url);
    if (!opened) console.error('Jimeng: the browser could not be opened (reason: server_launch_failed)');
    return opened;
  } catch (error) {
    console.error('Jimeng: opening the browser failed:', (error as NodeJS.ErrnoException).code ?? 'unexpected error');
    return false;
  }
}

/**
 * RAI-49: in the desktop app the window itself opens the page (Electron's shell.openExternal) and tells us how
 * it went. Only a fixed set of reason words is accepted and logged; the address is never written to the log.
 */
export type JimengClientOpenReport = { opened: boolean; reason?: string };
const CLIENT_OPEN_REASONS = new Set(['blocked_or_failed', 'host_unavailable', 'invalid_address']);
function logClientOpen(report: JimengClientOpenReport): void {
  if (report.opened) return;
  const reason = report.reason && CLIENT_OPEN_REASONS.has(report.reason) ? report.reason : 'unknown';
  console.error(`Jimeng: the desktop app could not open the browser (reason: ${reason})`);
}
export function configureJimengBrowser(opener: BrowserOpener | undefined): void {
  browserOpener = opener ?? openInSystemBrowser;
}

// ---------------------------------------------------------------------------------------------
// Login / logout. One sign-in at a time; the progress is held in memory only.

let loginProgress: JimengLoginProgress = { phase: 'idle' };
let loginAbort: AbortController | undefined;

export function getJimengLoginProgress(): JimengLoginProgress {
  return { ...loginProgress };
}

/** Pulls the device-flow facts out of `auth login`: reused/logged_in, or a challenge (link + device code). */
export function parseLoginAnswer(envelope: Envelope | undefined): { status: 'logged_in' } | { status: 'challenge'; url: string; deviceCode: string; expiresAt?: string } | { status: 'unsafe' } | undefined {
  const data = envelope?.ok ? envelope.data : undefined;
  if (!data) return undefined;
  if (data.status === 'reused' || data.status === 'logged_in') return { status: 'logged_in' };
  const challenge = data.challenge && typeof data.challenge === 'object' ? data.challenge as Record<string, unknown> : undefined;
  const deviceCode = asString(challenge?.deviceCode, 512);
  if (data.status !== 'authorization_required' || !challenge || !deviceCode) return undefined;
  const url = [challenge.verificationUriComplete, challenge.verificationUri].find((u) => typeof u === 'string' && u);
  if (!isAllowedJimengAuthUrl(url as string | undefined)) return { status: 'unsafe' };
  return { status: 'challenge', url: url as string, deviceCode, expiresAt: asString(challenge.expiresAt, 60) };
}

/** Starts the official web authorization. Returns at once; poll `getJimengLoginProgress`. */
export async function startJimengLogin(env: NodeJS.ProcessEnv = configuredEnv, options: { clientOpens?: boolean } = {}): Promise<JimengLoginProgress> {
  if (loginProgress.phase === 'waiting') return getJimengLoginProgress();
  const bin = await resolveCanvasCli(env);
  if (!bin) {
    loginProgress = { phase: 'failed', error: 'not_installed' };
    return getJimengLoginProgress();
  }
  const abort = new AbortController();
  loginAbort = abort;
  loginProgress = { phase: 'waiting' };
  void runLogin(bin, env, abort, options.clientOpens === true);
  return getJimengLoginProgress();
}

async function runLogin(bin: string, env: NodeJS.ProcessEnv, abort: AbortController, clientOpens: boolean): Promise<void> {
  const current = () => loginAbort === abort && !abort.signal.aborted;
  const finish = (next: JimengLoginProgress) => {
    if (loginAbort !== abort) return; // cancelled, or a newer sign-in took over
    loginAbort = undefined;
    forgetJimengStatus();
    loginProgress = next;
  };
  try {
    const started = Date.now();
    const first = await runTool(bin, [...ARGS.login], env, { signal: abort.signal, timeoutMs: PROBE_TIMEOUT_MS * 2 });
    if (!current()) return;
    const answer = first.code === 0 ? parseLoginAnswer(parseEnvelope(first.text)) : undefined;
    if (!answer) return finish({ phase: 'failed', error: first.code === 0 ? 'tool_error' : classifyFailure(first) });
    if (answer.status === 'unsafe') return finish({ phase: 'failed', error: 'unsafe_auth_url' });
    if (answer.status === 'logged_in') return finish({ phase: 'success' });
    // `browserOpened` stays unset while the desktop window is the one opening the page (it reports back).
    loginProgress = { phase: 'waiting', authUrl: answer.url, expiresAt: answer.expiresAt, ...(clientOpens ? {} : { browserOpened: false }) };
    if (!clientOpens) {
      const opened = await openBrowser(answer.url);
      if (!current()) return;
      loginProgress = { ...loginProgress, browserOpened: opened };
    }
    // The tool waits for us; one `auth wait` may end early (code 40011), so ask again within the 5-minute budget.
    for (;;) {
      const remaining = LOGIN_BUDGET_MS - (Date.now() - started);
      if (remaining < 2000) return finish({ phase: 'failed', error: 'login_timeout' });
      const res = await runTool(bin, [...ARGS.wait(answer.deviceCode, Math.floor(remaining / 1000))], env, {
        signal: abort.signal, timeoutMs: remaining + 5000,
      });
      if (!current()) return;
      const envelope = parseEnvelope(res.text);
      if (envelope?.ok && (envelope.data?.status === 'logged_in' || envelope.data?.status === 'reused')) return finish({ phase: 'success' });
      if (envelope?.error?.code === 40011) continue;
      if (res.timedOut) return finish({ phase: 'failed', error: 'login_timeout' });
      return finish({ phase: 'failed', error: classifyFailure(res, envelope) });
    }
  } catch (error) {
    console.error('Jimeng sign-in failed:', (error as NodeJS.ErrnoException).code ?? 'unexpected error');
    finish({ phase: 'failed', error: 'tool_error' });
  }
}

/** Opens the authorization page again (the "打开授权网页" button). Only a page the tool itself gave us. */
export async function reopenJimengAuthPage(report?: JimengClientOpenReport): Promise<JimengLoginProgress> {
  const url = loginProgress.phase === 'waiting' ? loginProgress.authUrl : undefined;
  if (!isAllowedJimengAuthUrl(url)) return getJimengLoginProgress();
  if (report) { // the desktop window already tried to open it: just record the outcome
    logClientOpen(report);
    loginProgress = { ...loginProgress, browserOpened: report.opened === true };
    return getJimengLoginProgress();
  }
  const opened = await openBrowser(url);
  if (loginProgress.phase === 'waiting') loginProgress = { ...loginProgress, browserOpened: opened };
  return getJimengLoginProgress();
}

export async function cancelJimengLogin(): Promise<JimengLoginProgress> {
  const abort = loginAbort;
  if (abort && loginProgress.phase === 'waiting') {
    loginProgress = { phase: 'failed', error: 'login_cancelled' };
    loginAbort = undefined;
    abort.abort();
  }
  return getJimengLoginProgress();
}

/** The customer closed the "已连接 / 失败" window: forget a finished sign-in. */
export function dismissJimengLogin(): JimengLoginProgress {
  if (loginProgress.phase !== 'waiting') loginProgress = { phase: 'idle' };
  return getJimengLoginProgress();
}

export async function logoutJimeng(env: NodeJS.ProcessEnv = configuredEnv): Promise<{ ok: boolean; error?: JimengErrorKind }> {
  await cancelJimengLogin();
  loginProgress = { phase: 'idle' };
  forgetJimengStatus();
  const bin = await resolveCanvasCli(env);
  if (!bin) return { ok: false, error: 'not_installed' };
  const res = await runTool(bin, [...ARGS.logout], env, { timeoutMs: PROBE_TIMEOUT_MS });
  const envelope = parseEnvelope(res.text);
  if (res.code === 0 && envelope?.ok !== false) return { ok: true };
  return { ok: false, error: classifyFailure(res, envelope) };
}

// ---------------------------------------------------------------------------------------------
// Models (shown in the canvas once the customer is signed in)

const COPY = JIMENG_COPY['zh-CN'].models;
/** Used only when `model ls` cannot be read. Names are the ones the official guide documents. */
const FALLBACK_IMAGE_MODELS: JimengModelInfo[] = [
  { id: 'seedream_5.5', name: 'Seedream 5.5', type: 'image', modes: ['t2i'] },
  { id: 'seedream_5.0_lite', name: 'Seedream 5.0 Lite', type: 'image', modes: ['t2i'] },
];

function descriptor(m: JimengModelInfo, isDefault: boolean): ModelDescriptor {
  const image = m.type === 'image';
  const hasFrames = m.modes.length === 0 || m.modes.includes('first_last_frame');
  const hasText = m.modes.length === 0 || m.modes.includes(image ? 't2i' : 't2v');
  const videoModes: NonNullable<ModelDescriptor['supportedModes']> = [
    ...(hasText ? ['text-to-video' as const] : []),
    ...(hasFrames ? ['image-to-video' as const, 'first-last-frame' as const] : []),
  ];
  return {
    id: `jimeng/${m.id}`,
    name: `${COPY.namePrefix} ${m.name}`,
    displayName: `${COPY.namePrefix} · ${m.name}`,
    providerId: JIMENG_PROVIDER_ID,
    providerKind: 'jimeng-cli',
    modality: m.type,
    categories: [image ? 'TEXT-TO-IMAGE' : 'TEXT-TO-VIDEO', 'JIMENG'],
    description: COPY.description,
    costTier: 'standard',
    priceUsd: 0,
    priceLabel: COPY.priceLabel,
    ...(image
      ? { supportedModes: ['text-to-image' as const], priceUnit: 'image' as const }
      : { supportedModes: videoModes, priceUnit: 'second' as const, defaultParams: { duration: 5 }, supportsFirstLastFrame: hasFrames }),
    ...(isDefault ? { isDefault: true } : {}),
  };
}

/** The official guide's defaults: members get the newer model, everyone else the lighter one. */
const PREFERRED = {
  image: { member: 'seedream_5.5', other: 'seedream_5.0_lite' },
  video: { member: 'seedance_2.5', other: 'seedance_pro_fast' },
} as const;

/** Canvas model entries for a list of models (the documented image models are added when no image model is listed). */
export function toModelDescriptors(listed: JimengModelInfo[], vip?: boolean): ModelDescriptor[] {
  const models = listed.some((m) => m.type === 'image') ? listed : [...FALLBACK_IMAGE_MODELS, ...listed];
  const defaultOf = (type: 'image' | 'video') => {
    const ofType = models.filter((m) => m.type === type);
    const wanted = PREFERRED[type][vip ? 'member' : 'other'];
    return (ofType.find((m) => m.id === wanted) ?? ofType[0])?.id;
  };
  const defaults = { image: defaultOf('image'), video: defaultOf('video') };
  return models.map((m) => descriptor(m, m.id === defaults[m.type]));
}

/** Models for the canvas: what this account's `model ls` says. */
export async function listJimengModels(env: NodeJS.ProcessEnv = configuredEnv, signal?: AbortSignal): Promise<ModelDescriptor[]> {
  const bin = await resolveCanvasCli(env);
  return toModelDescriptors(bin ? await loadModels(bin, env, signal) : [], knownVip);
}

// ---------------------------------------------------------------------------------------------
// Generation: one canvas node per run (the tool is a canvas tool), saved, quoted, approved up to a ceiling and run.

export interface JimengOutput { buffer: Buffer; mimeType: string }
export interface JimengGenerationResult { predictionId?: string; outputs: JimengOutput[] }

interface GenerationBase {
  model: string;
  prompt: string;
  aspectRatio?: string;
  env?: NodeJS.ProcessEnv;
  /** Milliseconds to rest between two official result checks (tests shorten it). */
  pollMs?: number;
  signal?: AbortSignal;
  onProgress?: (status: string) => void | Promise<void>;
}
export interface JimengImageRequest extends GenerationBase { resolution?: string }
export interface JimengVideoRequest extends GenerationBase {
  image?: string | Buffer;
  lastImage?: string | Buffer;
  referenceImages?: unknown[];
  video?: unknown;
  audio?: unknown;
  duration?: number;
}

function modelId(model: string): string {
  return model.replace(/^jimeng\//, '');
}

function safeRatio(value: string | undefined): string | undefined {
  return value && /^\d{1,2}:\d{1,2}$/.test(value) ? value : undefined;
}

/** Largest number of Jimeng points one Rainbow generation may spend (the approved ceiling given to the tool). */
export function creditCeiling(env: NodeJS.ProcessEnv = configuredEnv): number {
  const n = Number(env.RAINBOW_JIMENG_CREDIT_CEILING);
  return Number.isInteger(n) && n > 0 ? n : JIMENG_DEFAULT_CREDIT_CEILING;
}

export function buildNodeArgs(kind: 'image' | 'video', req: {
  project: string; model: string; prompt: string; aspectRatio?: string; resolution?: string; duration?: number;
  refs?: string[]; ceiling: number;
}): string[] {
  const ratio = safeRatio(req.aspectRatio);
  const res = req.resolution?.toUpperCase();
  const refs = (req.refs ?? []).flatMap((id) => ['--ref', `res:${id}`]);
  const mode = kind === 'image' ? 't2i' : refs.length ? 'first_last_frame' : 't2v';
  const duration = kind === 'video' && typeof req.duration === 'number' && Number.isFinite(req.duration)
    ? ['--duration', String(Math.max(3, Math.min(15, Math.round(req.duration))))] : [];
  return [
    'node', 'create', kind, '--project-id', req.project, '--mode', mode, '--model', modelId(req.model),
    `--prompt=${req.prompt}`, '--title', 'Rainbow', '--count', '1',
    ...(ratio ? ['--ratio', ratio] : []),
    ...(res && /^(?:[1-4]K|\d{3,4}P)$/.test(res) ? ['--resolution', res] : []),
    ...duration, ...refs,
    '--run', '--credit-ceiling', String(req.ceiling),
  ];
}

async function inputToFile(input: string | Buffer, dir: string, name: string, signal?: AbortSignal): Promise<string> {
  if (typeof input === 'string' && !/^(?:data:|https?:)/i.test(input.trim())) return input.trim(); // already a local path
  const buffer = Buffer.isBuffer(input) ? input : (await downloadMediaOutput(input, { signal })).buffer;
  const file = path.join(dir, `${name}.png`);
  await writeFile(file, buffer);
  return file;
}

const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
};

const DONE = /succe|done|complete|finish/i;
const FAILED = /fail|error|reject|cancel|expire/i;

/** The canvas Rainbow puts its results on; created on first use and remembered for this run of the app. */
let rainbowProject: string | undefined;

async function ensureProject(bin: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  if (rainbowProject) return rainbowProject;
  const res = await runTool(bin, [...ARGS.createCanvas('Rainbow')], env, { signal, timeoutMs: PROBE_TIMEOUT_MS * 2 });
  const envelope = parseEnvelope(res.text);
  const project = envelope?.ok && envelope.data?.project && typeof envelope.data.project === 'object'
    ? asString((envelope.data.project as Record<string, unknown>).projectId, 80) : undefined;
  if (!project || !/^[\w-]{8,80}$/.test(project)) throw new JimengError(res.code === 0 ? 'tool_error' : classifyFailure(res, envelope));
  rainbowProject = project;
  return project;
}

function failureKind(res: RunResult, envelope: Envelope | undefined): JimengErrorKind {
  const sub = envelope?.data?.submissionError ?? (envelope?.data?.submission as Record<string, unknown> | undefined)?.error;
  if (sub && typeof sub === 'object') {
    const e = sub as Record<string, unknown>;
    return classifyToolText(`${asString(e.reason) ?? ''} ${asString(e.message, 300) ?? ''}`);
  }
  return classifyFailure(res, envelope);
}

/**
 * RAI-46: the path the official tool reports for a downloaded file is only trusted when its real location
 * (after `..` and links are resolved) is inside `folder`. Anything else is refused with `unsafe_result_path`.
 * A file that does not exist yet is left to the caller's "empty result" handling.
 */
export async function resolveInsideFolder(reported: string, folder: string): Promise<string> {
  const base = await realpath(folder);
  const candidate = path.resolve(folder, reported);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new JimengError('unsafe_result_path');
    // Missing file: still refuse a location outside the folder (its parent decides), otherwise report it as empty.
    let parent: string;
    try {
      parent = await realpath(path.dirname(candidate));
    } catch {
      throw new JimengError('unsafe_result_path'); // the folder it names does not exist either: refuse
    }
    if (!isInside(base, parent)) throw new JimengError('unsafe_result_path');
    return candidate;
  }
  if (!isInside(base, real)) throw new JimengError('unsafe_result_path');
  return real;
}

function isInside(folder: string, target: string): boolean {
  const rel = path.relative(folder, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function generate(kind: 'image' | 'video', req: JimengImageRequest & JimengVideoRequest): Promise<JimengGenerationResult> {
  const env = req.env ?? configuredEnv;
  if (kind === 'video' && (req.referenceImages?.length || req.video || req.audio)) throw new JimengError('unsupported_input');
  const bin = await resolveCanvasCli(env);
  if (!bin) throw new JimengError('not_installed');
  const work = await mkdtemp(path.join(os.tmpdir(), `rainbow-jimeng-${randomUUID().slice(0, 8)}-`));
  try {
    const deadline = Date.now() + (kind === 'image' ? IMAGE_TIMEOUT_MS : VIDEO_TIMEOUT_MS);
    const project = await ensureProject(bin, env, req.signal);
    const refs: string[] = [];
    for (const [name, input] of [['first', req.image], ['last', req.lastImage]] as const) {
      if (!input) continue;
      const file = await inputToFile(input, work, name, req.signal);
      const up = await runTool(bin, [...ARGS.upload(project, file)], env, { signal: req.signal, timeoutMs: PROBE_TIMEOUT_MS * 3 });
      const upEnvelope = parseEnvelope(up.text);
      const resourceId = upEnvelope?.ok ? findKey(upEnvelope.data, /^resource_?id$/i) : undefined;
      if (typeof resourceId !== 'string' || !/^[\w-]{4,80}$/.test(resourceId)) throw new JimengError(failureKind(up, upEnvelope));
      refs.push(resourceId);
    }
    const ceiling = creditCeiling(env);
    const args = buildNodeArgs(kind, { ...req, project, refs, ceiling });
    await req.onProgress?.('submitting');
    const first = await runTool(bin, args, env, { signal: req.signal, timeoutMs: Math.max(PROBE_TIMEOUT_MS, deadline - Date.now()), cwd: work });
    req.signal?.throwIfAborted();
    const created = parseEnvelope(first.text);
    if (first.code === 10) {
      // Stopped after the quote, before anything was charged: the price is above the ceiling Rainbow allows.
      throw new JimengError('credit_limit', { limit: ceiling });
    }
    if (first.code !== 0 || !created?.ok) {
      rainbowProject = undefined; // the canvas may be gone; make a fresh one next time
      throw new JimengError(failureKind(first, created));
    }
    const submitId = findKey(created.data?.submission, /^submit_?id$/i);
    if (typeof submitId !== 'string' || !/^[\w-]{4,80}$/.test(submitId)) throw new JimengError('empty_result');
    // Official waiting: ask about the same submission again, never submit it twice.
    let resources: string[] = [];
    for (;;) {
      req.signal?.throwIfAborted();
      await req.onProgress?.('waiting');
      const seconds = Math.max(1, Math.min(POLL_WAIT_S, Math.floor((deadline - Date.now()) / 1000)));
      const res = await runTool(bin, [...ARGS.wait_op(submitId, project, seconds)], env, { signal: req.signal, timeoutMs: (seconds + 30) * 1000, cwd: work });
      req.signal?.throwIfAborted();
      const envelope = parseEnvelope(res.text);
      const state = asString(envelope?.data?.state, 40) ?? '';
      if (envelope?.ok && DONE.test(state)) {
        const list = Array.isArray(envelope.data?.resources) ? envelope.data.resources as Record<string, unknown>[] : [];
        resources = list.filter((r) => !r.state || DONE.test(String(r.state))).map((r) => asString(r.resourceId, 80)).filter((id): id is string => !!id);
        break;
      }
      if ((envelope?.ok && FAILED.test(state)) || envelope?.data?.submissionError) throw new JimengError(failureKind(res, envelope));
      if (!envelope?.ok && res.code !== 20 && !res.timedOut) throw new JimengError(failureKind(res, envelope));
      if (Date.now() + 1000 > deadline) throw new JimengError('network');
      await delay(req.pollMs ?? 1000, undefined, { signal: req.signal });
    }
    if (!resources.length) throw new JimengError('empty_result');
    const outputs: JimengOutput[] = [];
    for (const [i, id] of resources.entries()) {
      const target = path.join(work, `out-${i}.${kind === 'image' ? 'png' : 'mp4'}`);
      const dl = await runTool(bin, [...ARGS.download(id, project, target)], env, { signal: req.signal, timeoutMs: PROBE_TIMEOUT_MS * 6, cwd: work });
      const dlEnvelope = parseEnvelope(dl.text);
      if (!dlEnvelope?.ok) throw new JimengError(failureKind(dl, dlEnvelope));
      // The tool reports where it saved the file. Only read it if the real location is inside our own temporary folder.
      const saved = await resolveInsideFolder(asString(dlEnvelope.data?.path, 1024) ?? target, work);
      const ext = path.extname(saved).toLowerCase();
      const size = await stat(saved).then((s) => s.size, (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return 0;
      });
      if (size <= 0) throw new JimengError('empty_result');
      outputs.push({ buffer: await readFile(saved), mimeType: MEDIA_TYPES[ext] ?? (kind === 'image' ? 'image/png' : 'video/mp4') });
    }
    return { predictionId: submitId, outputs };
  } finally {
    await rm(work, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
      console.error('Jimeng temp folder cleanup failed:', error.code);
    });
  }
}

export function generateJimengImage(req: JimengImageRequest): Promise<JimengGenerationResult> {
  return generate('image', req);
}

export function generateJimengVideo(req: JimengVideoRequest): Promise<JimengGenerationResult> {
  return generate('video', req);
}
