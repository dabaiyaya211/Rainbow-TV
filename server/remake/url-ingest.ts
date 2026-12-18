import { runCommand } from '../child-processes.ts';
import { lookup } from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, connect, isIP, type Socket } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { findExecutable, pathCandidates } from '../executables.ts';
import { resolveMediaBinaries } from '../media/ffmpeg.ts';

const DOWNLOAD_IDLE_MS = 120_000;
export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
export const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.mkv']);

export class RemakeError extends Error {
  status: 400 | 404 | 409 | 413 | 415 | 422 | 429 | 502 | 504;
  code: string;
  constructor(status: RemakeError['status'], code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function checkSize(bytes: number) {
  if (bytes > MAX_UPLOAD_BYTES) throw new RemakeError(413, 'MEDIA_TOO_LARGE', 'The media limit is 500 MB.');
}

const blocked = new BlockList();
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
]) {
  const [ip, bits] = range.split('/');
  blocked.addSubnet(ip, Number(bits));
}
// Only globally routed IPv6 unicast, excluding transition and documentation ranges.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
blocked.addSubnet('2001::', 23, 'ipv6');
blocked.addSubnet('2001:db8::', 32, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');

function unsafeUrl() {
  return new RemakeError(400, 'UNSAFE_URL', 'Provide a public HTTP or HTTPS video URL.');
}

export async function resolvePublicUrl(raw: string, resolve = lookup) {
  let url: URL;
  try { url = new URL(raw); } catch { throw unsafeUrl(); }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !host || /(^|\.)(localhost|local|internal)$/.test(host)) throw unsafeUrl();
  // URL parses and bounds the port, and strips the protocol's default port.
  const port = Number(url.port);
  if (url.port && port !== 80 && port !== 443 && port < 1024) throw unsafeUrl();
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] :
    await resolve(host, { all: true, order: 'ipv4first' }).catch(() => { throw unsafeUrl(); });
  if (!addresses.length || addresses.some(({ address }) =>
    isIP(address) === 4 ? blocked.check(address) :
      isIP(address) !== 6 || !globalV6.check(address, 'ipv6') || blocked.check(address, 'ipv6')
  )) throw unsafeUrl();
  return { url, address: addresses[0].address };
}

export async function findYtDlp() {
  return findExecutable([...pathCandidates(['yt-dlp', 'yt-dlp.exe']),
    '/opt/homebrew/bin/yt-dlp', '/usr/local/bin/yt-dlp']);
}

// Pin each connection to a checked address. Keep the URL hostname for Host, TLS and SNI.
function requestMedia(url: URL, address: string, signal: AbortSignal) {
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    client.get(url, {
      agent: false, signal, family: isIP(address),
      lookup: (_host, _opts, callback) => callback(null, address, isIP(address)),
    }, resolve).on('error', reject);
  });
}

// yt-dlp follows redirects and obtains additional URLs from the page. Check every
// tunnel and HTTP request at the point of connection, including CDN hosts.
async function downloadPage(url: URL, dir: string, signal: AbortSignal, progress: () => void) {
  const binary = await findYtDlp();
  if (!binary) throw new RemakeError(422, 'YT_DLP_REQUIRED',
    'Direct MP4 links work directly. For platform pages install yt-dlp or drag and drop a local file.');
  const sockets = new Set<Socket>();
  const proxy = http.createServer(async (req, res) => {
    try {
      const target = await resolvePublicUrl(req.url || '');
      if (target.url.protocol !== 'http:') throw unsafeUrl();
      const headers = { ...req.headers, host: target.url.host };
      delete headers['proxy-authorization'];
      const upstream = http.request({
        host: target.address, port: Number(target.url.port || 80), method: req.method, headers,
        path: target.url.pathname + target.url.search, agent: false,
      }, response => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.on('data', progress);
        response.pipe(res);
      });
      upstream.on('error', () => res.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    } catch { res.writeHead(403).end(); }
  });
  proxy.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });
  proxy.on('connect', async (req, socket, head) => {
    try {
      const { url: target, address } = await resolvePublicUrl('https://' + req.url);
      if (socket.destroyed) throw unsafeUrl();
      const upstream = connect(Number(target.port || 443), address, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.on('data', progress);
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
    } catch { socket.destroy(); }
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  try {
    const addr = proxy.address();
    if (!addr || typeof addr === 'string') throw unsafeUrl();
    const { ffmpeg } = await resolveMediaBinaries();
    await runCommand(binary, [
      ...(ffmpeg ? ['--ffmpeg-location', ffmpeg] : []),
      '--ignore-config', '--no-plugin-dirs', '--no-playlist', '--no-progress',
      '--proxy', 'http://127.0.0.1:' + addr.port, '--downloader', 'native',
      '--socket-timeout', String(DOWNLOAD_IDLE_MS / 1000), '--max-filesize', '500M', '-f',
      'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
      '--merge-output-format', 'mp4', '-o', 'source.%(ext)s', '--', url.href,
    ], { cwd: dir, signal, killSignal: 'SIGKILL',
      env: { ...process.env, NO_PROXY: '', no_proxy: '' } });
    const file = (await readdir(dir)).find(name =>
      path.parse(name).name === 'source' && VIDEO_EXTENSIONS.has(path.extname(name)));
    if (!file) throw new Error('Missing download');
    const result = path.join(dir, file);
    checkSize((await stat(result)).size);
    return result;
  } finally {
    proxy.close();
    for (const socket of sockets) socket.destroy();
  }
}

export async function downloadVideo(raw: string, dir: string): Promise<string> {
  const controller = new AbortController();
  const { signal } = controller;
  const idle = setTimeout(() => controller.abort(), DOWNLOAD_IDLE_MS);
  const progress = () => { idle.refresh(); };
  try {
    for (let redirects = 0; redirects <= 5; redirects++) {
      const { url, address } = await resolvePublicUrl(raw);
      const ext = path.extname(url.pathname).toLowerCase();
      if (!VIDEO_EXTENSIONS.has(ext) &&
          /(^|\.)(youtube\.com|youtu\.be|bilibili\.com|b23\.tv|douyin\.com|tiktok\.com|xiaohongshu\.com|xhslink\.com)$/i.test(url.hostname)) {
        return await downloadPage(url, dir, signal, progress);
      }
      const response = await requestMedia(url, address, signal);
      try {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          raw = new URL(response.headers.location, url).href;
          continue;
        }
        if (status < 200 || status >= 300) throw new Error('HTTP download failed');
        const mime = response.headers['content-type']?.split(';')[0].toLowerCase() || '';
        if (!VIDEO_EXTENSIONS.has(ext) && !mime.startsWith('video/')) {
          response.destroy();
          return await downloadPage(url, dir, signal, progress);
        }
        checkSize(Number(response.headers['content-length']));
        const suffix = VIDEO_EXTENSIONS.has(ext) ? ext :
          mime === 'video/webm' ? '.webm' : mime === 'video/quicktime' ? '.mov' : '.mp4';
        const file = path.join(dir, 'source' + suffix);
        let bytes = 0;
        await pipeline(response, async function* (chunks) {
          for await (const chunk of chunks) {
            progress();
            checkSize(bytes += chunk.length);
            yield chunk;
          }
        }, createWriteStream(file, { flags: 'wx' }), { signal });
        return file;
      } finally { response.destroy(); }
    }
    throw unsafeUrl();
  } catch (error) {
    if (error instanceof RemakeError) throw error;
    if (signal.aborted) throw new RemakeError(504, 'DOWNLOAD_TIMEOUT', 'The video download timed out.');
    throw new RemakeError(422, 'DOWNLOAD_FAILED', 'Could not download the video. Try a direct MP4 URL or local upload.');
  } finally {
    clearTimeout(idle);
  }
}
