import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export async function serveUpdate(root: string, url: string, response: ServerResponse) {
  const route = url.split('?')[0];
  const prefix = '/rainbowtv/desktop/test/';
  const file = route.slice(prefix.length);
  const metadata = file === 'latest.yml';
  const installer = /^(\d+\.\d+\.\d+)\/RainbowTV-\1-win-x64-setup\.exe$/.exec(file);
  if (!route.startsWith(prefix) || (!metadata && !installer)) return response.writeHead(404).end();
  try {
    if (installer && !(await lstat(join(root, installer[1]))).isDirectory()) return response.writeHead(404).end();
    const path = join(root, file);
    const stat = await lstat(path);
    if (!stat.isFile()) return response.writeHead(404).end();
    response.writeHead(200, {
      'Content-Type': metadata ? 'application/yaml' : 'application/octet-stream',
      'Content-Length': stat.size,
    });
    await pipeline(createReadStream(path), response);
  } catch (error) {
    if (response.headersSent) return response.destroy();
    response.writeHead((error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 503).end();
  }
}
