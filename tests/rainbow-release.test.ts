import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import desktop from '../desktop/package.json' with { type: 'json' };
import config from '../shared/brand.json' with { type: 'json' };
import { generate, verify } from '../scripts/rainbow/release-manifest.mjs';
import { render } from '../site/download/render.mjs';

async function fixture(context: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'rainbow-release-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const prefix = `${config.brand.artifactPrefix}-${desktop.version}-win-x64-`;
  const name = `${prefix}setup.exe`;
  const setup = join(dir, name);
  const data = Buffer.alloc(1_234_567, 42);
  await writeFile(setup, data);
  const read = (filename: string) => readFile(join(dir, filename), 'utf8');
  return { dir, name, setup, data, read, portable: join(dir, `${prefix}portable.exe`) };
}

test('release matches bytes, Beijing date and page; same-size edits fail verification', async context => {
  const { dir, name, setup, data, read } = await fixture(context);
  await generate([setup, 'NotSigned'], new Date('2026-12-31T16:00:00Z'));
  const sha256 = createHash('sha256').update(data).digest('hex');
  assert.deepEqual(JSON.parse(await read('release-manifest.json')), {
    version: desktop.version, date: '2027-01-01',
    files: [{ name, signed: false, bytes: data.length, sizeMB: '1.23', sha256 }],
  });
  assert.equal(await read('SHA256SUMS.txt'), `${sha256}  ${name}\n`);
  const page = await read('index.html');
  for (const value of [desktop.version, '2027-01-01', '1.23 MB', `${data.length} 字节`, sha256,
    `href="./${name}"`, `Get-FileHash .\\${name} -Algorithm SHA256`, '未知发布者', '仍要运行', '不一致就不要安装']) {
    assert(page.includes(value), value);
  }
  data[0] = 0;
  await writeFile(setup, data);
  await assert.rejects(verify(dir), /SHA-256 mismatch/);
});

test('signature warnings are per file; contact links are optional', async context => {
  const { setup, portable, read } = await fixture(context);
  await writeFile(portable, 'portable');
  await generate([setup, 'Valid', portable, 'NotSigned']);
  const page = await read('index.html');
  assert.match(page, /直装版 · 已签名/);
  assert.match(page, /这个免安装版还没有数字签名/);
  assert.equal(page.match(/仍要运行/g)?.length, 1);
  assert.equal((await read('SHA256SUMS.txt')).trim().split('\n').length, 2);
  await generate([setup, 'Valid']);
  const manifest = JSON.parse(await read('release-manifest.json'));
  const blank = render(manifest, { ...config, download: {} });
  assert.doesNotMatch(blank, /未签名|仍要运行|正在办理|href="https:/);
  const linked = render(manifest, { ...config, download: { supportUrl: 'https://example.test/help' } });
  assert(linked.includes('href="https://example.test/help"'));
  await assert.rejects(generate([setup, 'HashMismatch']), /signature status/);
});
