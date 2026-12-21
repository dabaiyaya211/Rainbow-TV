// M10 (RAI-30): talk to the OFFICIAL Jimeng (即梦) command-line tool, `dreamina`, on the customer's computer.
//
// Rainbow-only file. Rules this file keeps:
//  - Only the official `dreamina` program is called. It is never bundled, downloaded, patched or bypassed.
//  - The customer's login lives in the tool's own folder. We never read, copy or send it anywhere.
//  - Raw tool output never reaches the interface or the logs: it is turned into a `JimengErrorKind`.
//  - Jimeng generation spends the customer's Jimeng points. Nothing here touches Rainbow quota.
//  - One task at a time per request, official polling only (the Jimeng terms forbid batch/high-frequency calls).
//
// Command words below follow the public usage of the official tool (login, logout, user_credit,
// text2image, text2video, image2video, frames2video, query_result). Every command line is built in
// `buildGenerationArgs` / `ARGS`, so a real-account check can adjust one place.

import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnManaged, stopChild } from '../child-processes.ts';
import { findExecutable, pathCandidates } from '../executables.ts';
import { searchDirs } from '../toolchain.ts';
import {
  JIMENG_INSTALL_URL,
  JIMENG_PROVIDER_ID,
  JimengError,
  type JimengErrorKind,
  type JimengLoginProgress,
  type JimengStatus,
} from '../../shared/jimeng.ts';
import type { ModelDescriptor } from '../../shared/types.ts';

const PROBE_TIMEOUT_MS = 15_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const IMAGE_TIMEOUT_MS = 5 * 60_000;
const VIDEO_TIMEOUT_MS = 20 * 60_000;
const POLL_INTERVAL_MS = 5_000;
const MAX_OUTPUT_CHARS = 256 * 1024;

/** Command words of the official tool. */
export const ARGS = {
  version: ['version'],
  credit: ['user_credit'],
  login: ['login'],
  logout: ['logout'],
  query: (submitId: string, downloadDir: string) => ['query_result', `--submit_id=${submitId}`, `--download_dir=${downloadDir}`],
} as const;

// ---------------------------------------------------------------------------------------------
// Finding the tool

/** Environment handed to the official tool: what it needs to run and reach its own folder, nothing else. */
export function dreaminaEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = [
    'PATH', 'Path', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'ComSpec', 'PATHEXT',
    'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'DISPLAY', 'WAYLAND_DISPLAY',
  ];
  const out: NodeJS.ProcessEnv = {};
  for (const key of keep) if (env[key] !== undefined) out[key] = env[key];
  for (const [key, value] of Object.entries(env)) if (key.startsWith('DREAMINA_') && key !== 'DREAMINA_BIN') out[key] = value;
  return out;
}

/** `DREAMINA_BIN` (a full path) wins; otherwise PATH and the usual per-user install folders. */
export async function resolveDreamina(env: NodeJS.ProcessEnv = process.env, platform = process.platform): Promise<string | undefined> {
  const names = platform === 'win32' ? ['dreamina.exe', 'dreamina.cmd', 'dreamina'] : ['dreamina'];
  const dirs = searchDirs(env, platform);
  const sep = platform === 'win32' ? ';' : ':';
  return findExecutable([
    env.DREAMINA_BIN?.trim(),
    ...pathCandidates(names, dirs.join(sep), platform),
  ]);
}

// ---------------------------------------------------------------------------------------------
// Running it

interface RunResult { code: number | null; text: string; timedOut: boolean; aborted: boolean }

async function run(bin: string, args: string[], env: NodeJS.ProcessEnv, opts: { signal?: AbortSignal; timeoutMs?: number; cwd?: string } = {}): Promise<RunResult> {
  if (opts.signal?.aborted) return { code: null, text: '', timedOut: false, aborted: true };
  const child = spawnManaged(bin, args, { env: dreaminaEnv(env), cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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

export function classifyDreaminaText(text: string): JimengErrorKind {
  const t = text.toLowerCase();
  if (/aigccomplianceconfirmationrequired|compliance/.test(t)) return 'compliance_required';
  if (/insufficient|not enough|积分不足|余额不足|credit.{0,20}(?:exhaust|不足|insufficient)|quota/.test(t)) return 'insufficient_credit';
  if (/not[ _-]?vip|vip required|需要.{0,6}会员|会员/.test(t)) return 'vip_required';
  if (/not[ _-]?logged|not[ _-]?login|please log ?in|login required|unauthori[sz]ed|未登录|请先登录|登录.{0,6}(?:失效|过期)|token.{0,12}(?:expired|invalid)|\b401\b/.test(t)) return 'not_logged_in';
  if (/oauth_denied|cancel/.test(t)) return 'login_cancelled';
  if (/oauth_timeout|timed out waiting|authorization (?:expired|timed out)/.test(t)) return 'login_timeout';
  if (/network|dns|econnrefused|enotfound|etimedout|connection (?:refused|reset)|tls|certificate|网络/.test(t)) return 'network';
  return 'tool_error';
}

function firstJson(text: string): unknown {
  const start = text.search(/[{[]/);
  if (start < 0) return undefined;
  for (let end = text.lastIndexOf(text[start] === '{' ? '}' : ']'); end > start; end = text.lastIndexOf(text[start] === '{' ? '}' : ']', end - 1)) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch { /* try a shorter slice */ }
  }
  return undefined;
}

function findKey(value: unknown, match: RegExp, depth = 0): unknown {
  if (!value || typeof value !== 'object' || depth > 5) return undefined;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (match.test(key) && child !== null && typeof child !== 'object') return child;
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    const found = findKey(child, match, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Points left. Accepts JSON (any depth) or the first plain number in the text. */
export function parseCredits(text: string): number | undefined {
  const json = firstJson(text);
  if (json !== undefined) {
    const found = findKey(json, /^(?:total_?credit|credit|credits|balance|remain\w*|left|total)$/i);
    const n = typeof found === 'number' ? found : typeof found === 'string' ? Number(found) : NaN;
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const match = /(?:^|[^\d.])(\d{1,9}(?:\.\d+)?)(?!\d)/.exec(text.replace(/\u001b\[[0-9;]*m/g, ''));
  const n = match ? Number(match[1]) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function parseVersion(text: string): string | undefined {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  const clean = line?.replace(/[^\w .\-+()]/g, '').slice(0, 60).trim();
  return clean || undefined;
}

function parseSubmitId(text: string): string | undefined {
  const json = firstJson(text);
  const fromJson = json === undefined ? undefined : findKey(json, /^submit_?id$/i);
  if (typeof fromJson === 'string' && /^[\w-]{4,80}$/.test(fromJson)) return fromJson;
  const match = /submit[_ ]?id["'\s:=]+([\w-]{4,80})/i.exec(text);
  return match?.[1];
}

const OFFICIAL_LOGIN_HOSTS = ['jianying.com', 'jimeng.com', 'capcut.com', 'douyin.com', 'bytedance.com', 'byteoversea.com', 'volcengine.com'];

/** A sign-in page printed by the tool, only if it is https and on a ByteDance/Jimeng domain. */
export function extractLoginUrl(text: string): string | undefined {
  for (const raw of text.match(/https:\/\/[^\s"'<>]+/g) ?? []) {
    try {
      const url = new URL(raw.replace(/[.,;)]+$/, ''));
      if (url.protocol === 'https:' && OFFICIAL_LOGIN_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`))) return url.href;
    } catch { /* not a URL */ }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Status

export async function getJimengStatus(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<JimengStatus> {
  const bin = await resolveDreamina(env);
  const base = { installUrl: JIMENG_INSTALL_URL };
  if (!bin) return { ...base, state: 'not_installed' };
  const ver = await run(bin, [...ARGS.version], env, { signal, timeoutMs: PROBE_TIMEOUT_MS });
  if (ver.code === null) return { ...base, state: 'error', error: 'tool_error' };
  const version = ver.code === 0 ? parseVersion(ver.text) : undefined;
  const credit = await run(bin, [...ARGS.credit], env, { signal, timeoutMs: PROBE_TIMEOUT_MS });
  if (credit.code === 0) return { ...base, state: 'logged_in', version, credits: parseCredits(credit.text) };
  if (credit.aborted) return { ...base, state: 'error', version, error: 'tool_error' };
  if (credit.timedOut) return { ...base, state: 'error', version, error: 'network' };
  const kind = classifyDreaminaText(credit.text);
  if (kind === 'not_logged_in') return { ...base, state: 'logged_out', version };
  return { ...base, state: 'error', version, error: kind };
}

let statusCache: { at: number; value: JimengStatus } | undefined;
const STATUS_TTL_MS = 30_000;

/** Same as `getJimengStatus`, but remembers the answer for a short time (the model list asks often). */
export async function getJimengStatusCached(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<JimengStatus> {
  if (statusCache && Date.now() - statusCache.at < STATUS_TTL_MS) return statusCache.value;
  const value = await getJimengStatus(env, signal);
  statusCache = { at: Date.now(), value };
  return value;
}

export function forgetJimengStatus(): void {
  statusCache = undefined;
}

// ---------------------------------------------------------------------------------------------
// Login / logout. One sign-in at a time; the progress is held in memory only.

let loginProgress: JimengLoginProgress = { phase: 'idle' };
let loginChild: ReturnType<typeof spawnManaged> | undefined;

export function getJimengLoginProgress(): JimengLoginProgress {
  return { ...loginProgress };
}

/** Starts the official browser sign-in. Returns at once; poll `getJimengLoginProgress`. */
export async function startJimengLogin(env: NodeJS.ProcessEnv = process.env): Promise<JimengLoginProgress> {
  if (loginProgress.phase === 'waiting') return getJimengLoginProgress();
  const bin = await resolveDreamina(env);
  if (!bin) {
    loginProgress = { phase: 'failed', error: 'not_installed' };
    return getJimengLoginProgress();
  }
  const child = spawnManaged(bin, [...ARGS.login], { env: dreaminaEnv(env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  loginChild = child;
  loginProgress = { phase: 'waiting' };
  let text = '';
  let ended = false;
  const finish = (next: JimengLoginProgress) => {
    if (ended || loginChild !== child) return; // already finished, or cancelled by the customer
    ended = true;
    clearTimeout(timer);
    forgetJimengStatus();
    if (loginChild === child) loginChild = undefined;
    loginProgress = next;
  };
  const take = (chunk: Buffer) => {
    if (text.length < MAX_OUTPUT_CHARS) text += chunk.toString('utf8');
    const url = extractLoginUrl(text);
    if (url && loginProgress.phase === 'waiting') loginProgress = { phase: 'waiting', verificationUrl: url };
  };
  child.stdout?.on('data', take);
  child.stderr?.on('data', take);
  const timer = setTimeout(() => {
    finish({ phase: 'failed', error: 'login_timeout' });
    void stopChild(child);
  }, LOGIN_TIMEOUT_MS);
  child.once('error', () => finish({ phase: 'failed', error: 'tool_error' }));
  child.once('close', (code) => {
    clearTimeout(timer);
    if (code === 0) finish({ phase: 'success' });
    else {
      const kind = classifyDreaminaText(text);
      finish({ phase: 'failed', error: kind === 'tool_error' || kind === 'not_logged_in' ? 'tool_error' : kind });
    }
  });
  return getJimengLoginProgress();
}

export async function cancelJimengLogin(): Promise<JimengLoginProgress> {
  const child = loginChild;
  if (child && loginProgress.phase === 'waiting') {
    loginProgress = { phase: 'failed', error: 'login_cancelled' };
    loginChild = undefined;
    await stopChild(child);
  }
  return getJimengLoginProgress();
}

export async function logoutJimeng(env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; error?: JimengErrorKind }> {
  await cancelJimengLogin();
  loginProgress = { phase: 'idle' };
  forgetJimengStatus();
  const bin = await resolveDreamina(env);
  if (!bin) return { ok: false, error: 'not_installed' };
  const res = await run(bin, [...ARGS.logout], env, { timeoutMs: PROBE_TIMEOUT_MS });
  if (res.code === 0) return { ok: true };
  return { ok: false, error: classifyDreaminaText(res.text) };
}

// ---------------------------------------------------------------------------------------------
// Models (shown in the canvas once the customer is signed in)

const IMAGE_VERSIONS = [
  { version: '4.0', label: '图片 4.0', isDefault: true },
  { version: '4.5', label: '图片 4.5' },
  { version: '5.0', label: '图片 5.0' },
] as const;
const VIDEO_VERSIONS = [
  { version: 'seedance2.0fast', label: 'Seedance 2.0 快速', isDefault: true },
  { version: 'seedance2.0', label: 'Seedance 2.0' },
  { version: '3.5pro', label: '视频 3.5 Pro', frames: true },
] as const;

const JIMENG_PRICE_LABEL = '消耗即梦积分';

function descriptor(version: string, label: string, modality: 'image' | 'video', extra: Partial<ModelDescriptor>): ModelDescriptor {
  return {
    id: `jimeng/${version}`,
    name: `即梦 ${label}`,
    displayName: `即梦 · ${label}`,
    providerId: JIMENG_PROVIDER_ID,
    providerKind: 'jimeng-cli',
    modality,
    categories: [modality === 'image' ? 'TEXT-TO-IMAGE' : 'TEXT-TO-VIDEO', 'JIMENG'],
    description: '使用你自己的即梦账号和即梦积分，不扣 Rainbow 额度。',
    costTier: 'standard',
    priceUsd: 0,
    priceLabel: JIMENG_PRICE_LABEL,
    ...extra,
  };
}

export function listJimengModels(): ModelDescriptor[] {
  const images = IMAGE_VERSIONS.map((m) => descriptor(m.version, m.label, 'image', {
    supportedModes: ['text-to-image'],
    priceUnit: 'image',
    ...('isDefault' in m ? { isDefault: true } : {}),
  }));
  const videos = VIDEO_VERSIONS.map((m) => descriptor(m.version, m.label, 'video', {
    supportedModes: 'frames' in m ? ['image-to-video', 'first-last-frame'] : ['text-to-video', 'image-to-video', 'first-last-frame'],
    priceUnit: 'second',
    defaultParams: { duration: 5 },
    supportsFirstLastFrame: true,
    ...('isDefault' in m ? { isDefault: true } : {}),
  }));
  return [...images, ...videos];
}

// ---------------------------------------------------------------------------------------------
// Generation

export interface JimengOutput { buffer: Buffer; mimeType: string }
export interface JimengGenerationResult { predictionId?: string; outputs: JimengOutput[] }

interface GenerationBase {
  model: string;
  prompt: string;
  aspectRatio?: string;
  env?: NodeJS.ProcessEnv;
  /** Milliseconds between official result checks (tests shorten it). */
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

function modelVersion(model: string): string {
  return model.replace(/^jimeng\//, '');
}

function safeRatio(value: string | undefined): string | undefined {
  return value && /^\d{1,2}:\d{1,2}$/.test(value) ? value : undefined;
}

export function buildGenerationArgs(kind: 'image' | 'video', req: {
  model: string; prompt: string; aspectRatio?: string; resolution?: string; duration?: number;
  imagePath?: string; lastImagePath?: string;
}): string[] {
  const ratio = safeRatio(req.aspectRatio);
  const common = [`--prompt=${req.prompt}`, ...(ratio ? [`--ratio=${ratio}`] : []), `--model_version=${modelVersion(req.model)}`];
  if (kind === 'image') {
    const res = req.resolution?.toLowerCase();
    return ['text2image', ...common, ...(res && /^[1-4]k$/.test(res) ? [`--resolution_type=${res}`] : [])];
  }
  const duration = typeof req.duration === 'number' && Number.isFinite(req.duration)
    ? [`--duration=${Math.max(4, Math.min(15, Math.round(req.duration)))}`] : [];
  if (req.imagePath && req.lastImagePath) return ['frames2video', `--first=${req.imagePath}`, `--last=${req.lastImagePath}`, ...common, ...duration];
  if (req.imagePath) return ['image2video', `--image=${req.imagePath}`, ...common, ...duration];
  return ['text2video', ...common, ...duration];
}

async function inputToFile(input: string | Buffer, dir: string, name: string, signal?: AbortSignal): Promise<string> {
  if (typeof input === 'string' && !/^(?:data:|https?:)/i.test(input.trim())) return input.trim(); // already a local path
  let buffer: Buffer;
  if (Buffer.isBuffer(input)) buffer = input;
  else if (input.trim().startsWith('data:')) {
    const match = /^data:[^;,]+;base64,(.+)$/i.exec(input.trim());
    if (!match) throw new JimengError('unsupported_input');
    buffer = Buffer.from(match[1], 'base64');
  } else {
    const res = await fetch(input.trim(), { signal });
    if (!res.ok) throw new JimengError('network');
    buffer = Buffer.from(await res.arrayBuffer());
  }
  const file = path.join(dir, `${name}.png`);
  await writeFile(file, buffer);
  return file;
}

const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
};

async function collectMedia(dir: string): Promise<JimengOutput[]> {
  const found: string[] = [];
  const walk = async (d: string, depth: number) => {
    for (const entry of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory() && depth < 3) await walk(full, depth + 1);
      else if (entry.isFile() && MEDIA_TYPES[path.extname(entry.name).toLowerCase()] && (await stat(full)).size > 0) found.push(full);
    }
  };
  await walk(dir, 0);
  found.sort();
  return Promise.all(found.map(async (file) => ({
    buffer: await readFile(file),
    mimeType: MEDIA_TYPES[path.extname(file).toLowerCase()],
  })));
}

function failureFrom(text: string): JimengErrorKind | undefined {
  const json = firstJson(text);
  const status = json === undefined ? undefined : findKey(json, /^gen_?status$/i);
  if (typeof status === 'string' && /fail|error|reject/i.test(status)) {
    const reason = findKey(json, /^(?:fail_?reason|error|message|msg)$/i);
    return classifyDreaminaText(typeof reason === 'string' ? reason : text);
  }
  return undefined;
}

async function generate(kind: 'image' | 'video', req: JimengImageRequest & JimengVideoRequest): Promise<JimengGenerationResult> {
  const env = req.env ?? process.env;
  if (kind === 'video' && (req.referenceImages?.length || req.video || req.audio)) throw new JimengError('unsupported_input');
  const bin = await resolveDreamina(env);
  if (!bin) throw new JimengError('not_installed');
  const work = await mkdtemp(path.join(os.tmpdir(), `rainbow-jimeng-${randomUUID().slice(0, 8)}-`));
  try {
    const imagePath = req.image ? await inputToFile(req.image, work, 'first', req.signal) : undefined;
    const lastImagePath = req.lastImage ? await inputToFile(req.lastImage, work, 'last', req.signal) : undefined;
    const outDir = path.join(work, 'out');
    const args = buildGenerationArgs(kind, { ...req, imagePath, lastImagePath });
    const deadline = Date.now() + (kind === 'image' ? IMAGE_TIMEOUT_MS : VIDEO_TIMEOUT_MS);
    await req.onProgress?.('submitting');
    const first = await run(bin, args, env, { signal: req.signal, timeoutMs: deadline - Date.now(), cwd: work });
    req.signal?.throwIfAborted();
    if (first.code !== 0) throw new JimengError(first.timedOut ? 'network' : classifyDreaminaText(first.text));
    const failed = failureFrom(first.text);
    if (failed) throw new JimengError(failed);
    const submitId = parseSubmitId(first.text);
    if (!submitId) throw new JimengError('empty_result');
    // Official polling: ask for the same task again, never submit it twice.
    for (;;) {
      req.signal?.throwIfAborted();
      await req.onProgress?.('waiting');
      const res = await run(bin, [...ARGS.query(submitId, outDir)], env, { signal: req.signal, timeoutMs: PROBE_TIMEOUT_MS * 4, cwd: work });
      req.signal?.throwIfAborted();
      if (res.code === 0) {
        const lateFailure = failureFrom(res.text);
        if (lateFailure) throw new JimengError(lateFailure);
        const outputs = await collectMedia(outDir);
        if (outputs.length) return { predictionId: submitId, outputs };
        // The tool says the task is done but left no file: stop here instead of waiting for nothing.
        const done = findKey(firstJson(res.text), /^gen_?status$/i);
        if (typeof done === 'string' && /success|done|finish|complete/i.test(done)) throw new JimengError('empty_result');
      } else if (!/querying|running|pending|process|generating|排队|生成中/i.test(res.text)) {
        throw new JimengError(classifyDreaminaText(res.text));
      }
      const pollMs = req.pollMs ?? POLL_INTERVAL_MS;
      if (Date.now() + pollMs > deadline) throw new JimengError('network');
      await delay(pollMs, undefined, { signal: req.signal });
    }
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

export function generateJimengImage(req: JimengImageRequest): Promise<JimengGenerationResult> {
  return generate('image', req);
}

export function generateJimengVideo(req: JimengVideoRequest): Promise<JimengGenerationResult> {
  return generate('video', req);
}
