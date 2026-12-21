import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import config from '../../shared/brand.json' with { type: 'json' };
import desktop from '../../desktop/package.json' with { type: 'json' };
import { render } from '../../site/download/render.mjs';

async function measure(path) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  assert(bytes > 0, `Empty release file: ${path}`);
  return { bytes, sizeMB: (bytes / 1_000_000).toFixed(2), sha256: hash.digest('hex') };
}

function checksums(files) {
  return files.map(file => `${file.sha256}  ${file.name}\n`).join('');
}

async function readManifest(dir) {
  return JSON.parse(await readFile(join(dir, 'release-manifest.json'), 'utf8'));
}

export async function verify(dir, expected) {
  const manifest = await readManifest(dir);
  if (expected) assert.deepEqual(manifest, expected);
  assert(manifest.files.length > 0);
  for (const file of manifest.files) {
    assert.equal(basename(file.name), file.name);
    const actual = await measure(join(dir, file.name));
    assert.equal(file.sha256, actual.sha256, `SHA-256 mismatch: ${file.name}`);
    assert.equal(file.bytes, actual.bytes);
    assert.equal(file.sizeMB, actual.sizeMB);
  }
  assert.equal(await readFile(join(dir, 'SHA256SUMS.txt'), 'utf8'), checksums(manifest.files));
  assert.equal(await readFile(join(dir, 'index.html'), 'utf8'), render(manifest, config));
}

export async function generate(args, now = new Date()) {
  assert(args.length && args.length % 2 === 0, 'Expected pairs: <file> <NotSigned|Valid>');
  const dir = dirname(resolve(args[0]));
  const files = [];
  const version = desktop.version;
  const prefix = `${config.brand.artifactPrefix}-${version}-win-x64-`;
  for (let index = 0; index < args.length; index += 2) {
    const path = resolve(args[index]);
    const status = args[index + 1];
    const name = basename(path);
    assert.equal(dirname(path), dir);
    assert([`${prefix}setup.exe`, `${prefix}portable.exe`].includes(name), `Unexpected artifact: ${name}`);
    assert(!files.some(file => file.name === name), `Duplicate artifact: ${name}`);
    assert(['Valid', 'NotSigned'].includes(status), `Unexpected signature status: ${status}`);
    files.push({ name, signed: status === 'Valid', ...await measure(path) });
  }
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now);
  const manifest = { version, date, files };
  await writeFile(join(dir, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const saved = await readManifest(dir);
  await writeFile(join(dir, 'SHA256SUMS.txt'), checksums(saved.files));
  await writeFile(join(dir, 'index.html'), render(saved, config));
  await verify(dir, manifest);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === '--verify') await verify(args[1]);
  else await generate(args);
}
