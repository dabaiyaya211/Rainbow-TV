import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import config from '../../shared/brand.json' with { type: 'json' };
import desktop from '../../desktop/package.json' with { type: 'json' };
import { verify } from './release-manifest.mjs';

export async function generateFeed(directory) {
  const manifest = JSON.parse(await readFile(join(directory, 'release-manifest.json'), 'utf8'));
  const { version, files } = manifest;
  assert.equal(version, desktop.version);
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const name = `${config.brand.artifactPrefix}-${version}-win-x64-setup.exe`;
  const installer = files.find(file => file.name === name);
  assert(installer, 'Missing Windows installer');
  await verify(directory, manifest);
  const root = join(directory, 'updates');
  await mkdir(join(root, version), { recursive: true });
  const target = join(root, version, name);
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  const source = createReadStream(join(directory, name));
  source.on('data', chunk => { sha256.update(chunk); sha512.update(chunk); });
  try {
    await pipeline(source, createWriteStream(target + '.tmp'));
    assert.equal(sha256.digest('hex'), installer.sha256);
    const file = { url: `${version}/${name}`, size: installer.bytes, sha512: sha512.digest('base64') };
    const feed = { version, files: [file], path: file.url, sha512: file.sha512 };
    await writeFile(join(root, 'latest.tmp'), JSON.stringify(feed, null, 2) + '\n');
    await rename(target + '.tmp', target);
    await rename(join(root, 'latest.tmp'), join(root, 'latest.yml'));
    return file.sha512;
  } finally {
    await rm(target + '.tmp', { force: true });
  }
}

if (import.meta.main) console.log('Installer SHA-512:', await generateFeed(process.argv[2]));
