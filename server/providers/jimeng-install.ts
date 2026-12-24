// M10 (RAI-34): install / update / repair / remove the official Jimeng "全能画布" component (`dreamina-canvas`).
//
// Rainbow-only file. Rules:
//  - The installer script is fetched ONLY from the official addresses in shared/jimeng.ts (https, and the official
//    download host the Jimeng address redirects to). The customer confirms in the interface before anything runs.
//  - The script is the official one. We do not edit it. It installs under the customer's own user folder
//    (no administrator rights). On Windows we ask it not to touch the user PATH: Rainbow finds the program itself.
//  - Update uses the tool's own `update` command. Remove = sign out, then delete the program and its guide folder.
//  - Failures become a `JimengErrorKind`; script output is never shown or logged.
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { spawnManaged, stopChild } from '../child-processes.ts';
import {
  ARGS, canvasCliEnv, forgetJimengStatus, jimengEnv, logoutJimeng, parseEnvelope, resolveCanvasCli, runTool, setJimengUpdateCheck,
} from './jimeng-cli.ts';
import { JIMENG_INSTALL_SCRIPTS, JimengError, type JimengComponentAction, type JimengComponentProgress, type JimengErrorKind } from '../../shared/jimeng.ts';

const FETCH_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const UPDATE_TIMEOUT_MS = 10 * 60_000;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;

/** Where a one-click install stopped. Written to the RainbowTV log (never the script text, never account data). */
export type InstallStage = 'download' | 'write_script' | 'start' | 'run' | 'verify';
/** A few well-known reasons, recognised from the installer's own error text. The text itself is never kept. */
export type InstallReason = 'not_native_windows' | 'unsupported_architecture' | 'blocked_by_policy' | 'blocked_by_security_software' | 'download_failed' | 'unknown';

export function installFailureReason(text: string): InstallReason {
  if (/native Windows PowerShell/i.test(text)) return 'not_native_windows';
  if (/Unsupported Windows architecture/i.test(text)) return 'unsupported_architecture';
  if (/PSSecurityException|UnauthorizedAccess|ExecutionPolicy|AMSI|ScriptContainedMaliciousContent|malicious content|blocked by (?:your )?(?:group )?policy/i.test(text)) return 'blocked_by_policy';
  if (/virus|potentially unwanted|Operation did not complete successfully because the file/i.test(text)) return 'blocked_by_security_software';
  if (/Invoke-WebRequest|WebException|remote server|unable to connect|timed out/i.test(text)) return 'download_failed';
  return 'unknown';
}

/** One line to stderr; the desktop log keeps only the fixed words below (see desktop/src/logger.ts). */
export function logInstallFailure(stage: InstallStage, detail: { reason?: InstallReason; exit?: number | null; code?: string } = {}): void {
  const parts = [`stage=${stage}`];
  if (detail.reason) parts.push(`reason=${detail.reason}`);
  if (detail.exit !== undefined && detail.exit !== null) parts.push(`exit=${Math.trunc(detail.exit)}`);
  if (detail.code) parts.push(`code=${detail.code}`);
  console.error(`Jimeng install failed: ${parts.join(' ')}`);
}

/** Official hosts: the Jimeng address, and the download host it redirects to. */
export function isOfficialDownloadHost(url: URL): boolean {
  return url.protocol === 'https:' && !url.username && !url.password &&
    (url.hostname === 'jimeng.jianying.com' || url.hostname === 'vlabstatic.com' || url.hostname.endsWith('.vlabstatic.com'));
}

export interface InstallerScript { text: string; ext: string }
export interface InstallerHooks {
  fetchScript?: (platform: NodeJS.Platform) => Promise<InstallerScript>;
  /** How to run the saved script. Tests replace it; the default picks bash / PowerShell. */
  command?: (scriptPath: string, platform: NodeJS.Platform) => { file: string; args: string[] };
}
let hooks: InstallerHooks = {};
export function configureJimengInstaller(next: InstallerHooks | undefined): void {
  hooks = next ?? {};
}

/** One https GET, no redirect following (we check every address ourselves). */
function getOnce(url: URL): Promise<{ status: number; location?: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: FETCH_TIMEOUT_MS }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_SCRIPT_BYTES) req.destroy(new Error('too large'));
        else chunks.push(chunk);
      });
      res.once('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, body: Buffer.concat(chunks) }));
      res.once('error', reject);
    });
    req.once('timeout', () => req.destroy(new Error('timeout')));
    req.once('error', reject);
  });
}

export async function fetchOfficialScript(platform: NodeJS.Platform = process.platform): Promise<InstallerScript> {
  const win = platform === 'win32';
  let url = new URL(win ? JIMENG_INSTALL_SCRIPTS.ps1 : JIMENG_INSTALL_SCRIPTS.sh);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isOfficialDownloadHost(url)) throw new JimengError('install_failed');
    const res = await getOnce(url).catch((error: Error) => {
      const code = (error as NodeJS.ErrnoException).code ?? (error.message === 'timeout' ? 'ETIMEDOUT' : undefined);
      throw Object.assign(new JimengError('install_failed'), { code }); // `code` only feeds the log line in install()
    });
    if (res.status >= 300 && res.status < 400) {
      if (!res.location) throw new JimengError('install_failed');
      url = new URL(res.location, url);
      continue;
    }
    if (res.status !== 200 || !res.body.length) throw new JimengError('install_failed');
    return { text: res.body.toString('utf8'), ext: win ? '.ps1' : '.sh' };
  }
  throw new JimengError('install_failed');
}

function defaultCommand(scriptPath: string, platform: NodeJS.Platform): { file: string; args: string[] } {
  if (platform === 'win32') return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath] };
  return { file: 'bash', args: [scriptPath] };
}

// ---------------------------------------------------------------------------------------------
// One component action at a time; progress is held in memory only.

let progress: JimengComponentProgress = { phase: 'idle' };

export function getJimengComponentProgress(): JimengComponentProgress {
  return { ...progress };
}

export function dismissJimengComponentProgress(): JimengComponentProgress {
  if (progress.phase !== 'running') progress = { phase: 'idle' };
  return getJimengComponentProgress();
}

/** Starts an action and returns at once. A second action while one runs is refused with `busy`. */
export function startJimengComponentAction(action: JimengComponentAction, env: NodeJS.ProcessEnv = jimengEnv()): JimengComponentProgress {
  if (progress.phase === 'running') return { ...progress, error: 'busy' };
  progress = { phase: 'running', action };
  void runAction(action, env).then(
    () => { progress = { phase: 'success', action }; },
    (error: unknown) => {
      const kind: JimengErrorKind = error instanceof JimengError ? error.kind : 'tool_error';
      if (!(error instanceof JimengError)) console.error('Jimeng component action failed:', (error as NodeJS.ErrnoException)?.code ?? 'unexpected error');
      progress = { phase: 'failed', action, error: kind };
    },
  ).finally(() => forgetJimengStatus());
  return getJimengComponentProgress();
}

async function runAction(action: JimengComponentAction, env: NodeJS.ProcessEnv): Promise<void> {
  if (action === 'install' || action === 'repair') return install(env);
  if (action === 'update') return update(env);
  if (action === 'check_update') return checkUpdate(env);
  return uninstall(env);
}

async function install(env: NodeJS.ProcessEnv): Promise<void> {
  const failure: JimengErrorKind = 'install_failed';
  const platform = process.platform;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rainbow-jimeng-install-'));
  try {
    const script = await (hooks.fetchScript ?? fetchOfficialScript)(platform).catch((error: NodeJS.ErrnoException) => {
      logInstallFailure('download', { code: error?.code });
      throw error;
    });
    const file = path.join(dir, `install${script.ext}`);
    await writeFile(file, script.text, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      logInstallFailure('write_script', { code: error?.code });
      throw new JimengError(failure);
    });
    await chmod(file, 0o700).catch((error: NodeJS.ErrnoException) => {
      console.error('Jimeng installer chmod failed:', error.code); // not fatal on Windows; the run itself reports a real problem
    });
    const cmd = (hooks.command ?? defaultCommand)(file, platform);
    // Run in the folder of the script's own temp dir; "no PATH edits" so nothing outside the user folder changes.
    // Only the last few KB of the installer's error text is kept in memory, to name a known reason. It is never shown or saved.
    const child = spawnManaged(cmd.file, cmd.args, {
      env: { ...canvasCliEnv(env), DREAMINA_CANVAS_SKIP_PATH: '1', ...(hooks.command ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
      cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
    let errText = '';
    child.stderr?.on('data', (chunk: Buffer) => { errText = (errText + chunk.toString('utf8')).slice(-8192); });
    const timer = setTimeout(() => { void stopChild(child); }, INSTALL_TIMEOUT_MS);
    let startCode: string | undefined;
    const code = await new Promise<number | null>((resolve) => {
      child.once('error', (error: NodeJS.ErrnoException) => { startCode = error.code ?? 'unknown'; resolve(null); });
      child.once('close', resolve);
    }).finally(() => clearTimeout(timer));
    if (code !== 0) {
      if (startCode) logInstallFailure('start', { code: startCode });
      else logInstallFailure('run', { exit: code, reason: installFailureReason(errText) });
      throw new JimengError(failure);
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
      console.error('Jimeng installer temp folder cleanup failed:', error.code);
    });
  }
  // Trust the result only if the program now runs.
  const bin = await resolveCanvasCli(env);
  const ver = bin ? await runTool(bin, [...ARGS.version], env, { timeoutMs: 20_000 }) : undefined;
  if (!ver || ver.code !== 0 || !parseEnvelope(ver.text)?.ok) {
    logInstallFailure('verify', { reason: bin ? undefined : 'unknown', exit: ver?.code });
    throw new JimengError(failure);
  }
  setJimengUpdateCheck(undefined);
}

async function checkUpdate(env: NodeJS.ProcessEnv): Promise<void> {
  const bin = await resolveCanvasCli(env);
  if (!bin) throw new JimengError('not_installed');
  const res = await runTool(bin, [...ARGS.updateCheck], env, { timeoutMs: 60_000 });
  const data = parseEnvelope(res.text);
  const latest = typeof data?.data?.latestVersion === 'string' ? data.data.latestVersion.slice(0, 40) : undefined;
  if (res.code !== 0 || !data?.ok || !latest) throw new JimengError(res.timedOut ? 'network' : 'update_failed');
  setJimengUpdateCheck({ latest, available: data.data?.updateAvailable === true });
}

async function update(env: NodeJS.ProcessEnv): Promise<void> {
  const bin = await resolveCanvasCli(env);
  if (!bin) throw new JimengError('not_installed');
  const res = await runTool(bin, [...ARGS.update], env, { timeoutMs: UPDATE_TIMEOUT_MS });
  if (res.code !== 0 || !parseEnvelope(res.text)?.ok) throw new JimengError(res.timedOut ? 'network' : 'update_failed');
  setJimengUpdateCheck(undefined);
}

/** Folder of the guide ("Skill") the official installer puts next to the program. */
export function skillDirFor(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(env.DREAMINA_CANVAS_SKILL_DIR || path.join(home, '.agents', 'skills'), 'dreamina-canvas-cli');
}

const PROGRAM_FILE = /^dreamina-canvas(?:\.(?:exe|cmd|mjs))?$/i;

async function uninstall(env: NodeJS.ProcessEnv): Promise<void> {
  const bin = await resolveCanvasCli(env);
  if (!bin) throw new JimengError('not_installed');
  await logoutJimeng(env); // best effort: a failed sign-out must not block removal
  const skill = skillDirFor(env);
  try {
    if (!PROGRAM_FILE.test(path.basename(bin))) throw new JimengError('uninstall_failed'); // never delete a file we cannot recognise
    await rm(bin, { force: true });
    if (path.basename(skill) === 'dreamina-canvas-cli') await rm(skill, { recursive: true, force: true });
  } catch (error) {
    if (error instanceof JimengError) throw error;
    console.error('Jimeng component removal failed:', (error as NodeJS.ErrnoException).code);
    throw new JimengError('uninstall_failed');
  }
  if (await resolveCanvasCli(env)) throw new JimengError('uninstall_failed'); // another copy is still found on PATH
  setJimengUpdateCheck(undefined);
}

