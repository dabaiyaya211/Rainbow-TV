import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { brandEdits } from '../scripts/brand/sync-brand.ts';
import { getTranslations } from '../web/src/i18n/index.ts';
import { settingsNav } from '../web/src/i18n/settings-nav.ts';
import {
  BRAND, CURRENT_MAC_HELPER, LEGACY_MAC_HELPERS, LEGACY_STORAGE_PREFIXES, brandViteDefine, resolveGitHubRepository,
} from '../shared/brand.ts';

const root = fileURLToPath(new URL('../', import.meta.url));

test('settings show the brand account and the correct offline vision directory', () => {
  for (const locale of ['zh-CN', 'en-US'] as const) {
    const copy = getTranslations(locale);
    assert.equal(settingsNav[locale].nav.items.openskydive, copy.voiceSettingsTitle);
    assert.ok(copy.voiceSettingsTitle.includes(BRAND.accountName));
    assert.ok(copy.offlineVisionSetup.includes(`~/${BRAND.internal.homeDirName}/openskydive/mlx-vlm/.venv`));
    const labels = [copy.accountIntro, copy.accountSignedOut, copy.accountAuthorization, copy.defaultsIntro,
      copy.voiceSettingsTitle, copy.cloudVisionIntro, copy.visionOptions, copy.openskydive.modelsGuide,
      copy.openskydive.modelsGroupVoiceHint, copy.openskydive.modelsGroupVisionHint, copy.openskydive.modelsDescQwenVl];
    assert.doesNotMatch(labels.join(' '), /OpenSkydive|BYOK|API key/i);
  }
});

test('committed manifests, NSIS include and README match shared/brand.json', () => {
  const edits = brandEdits(root);
  assert.deepEqual([...edits.keys()], [], 'Run node --experimental-strip-types scripts/brand/sync-brand.ts and commit the changes');
  assert.equal(JSON.parse(readFileSync(join(root, 'desktop/package.json'), 'utf8')).productName, BRAND.internal.macBundleBaseName);
});

test('a rename updates only managed fields and can be round-tripped without reformatting', t => {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-brand-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  const read = (file: string) => readFileSync(join(root, file), 'utf8');
  const files = [
    'package.json', 'desktop/package.json', 'desktop/build/brand.nsh', 'web/public/site.webmanifest',
    'web/public/robots.txt', 'web/public/sitemap.xml',
    '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.cursor-plugin/plugin.json', '.codex-plugin/plugin.json',
    'packages/opentv/open-design.json', '.github/ISSUE_TEMPLATE/config.yml',
    'README.md', 'NOTICE',
  ];
  for (const file of files) if (!file.endsWith('.nsh')) write(file, read(file));
  const config = JSON.parse(read('shared/brand.json'));
  Object.assign(config.brand, {
    maintainer: 'Example Ltd', copyright: 'Copyright © Example Ltd',
    displayName: 'Example Studio', shortName: 'Studio', artifactPrefix: 'Example-Studio', websiteUrl: 'https://studio.example',
  });
  config.repository.defaultSlug = 'org/example';
  config.internal.macBundleBaseName = 'Separate Bundle';
  write('shared/brand.json', JSON.stringify(config));
  const edits = brandEdits(dir);
  assert.ok(edits.get('web/public/robots.txt')?.includes('Sitemap: https://studio.example/sitemap.xml'));
  const sitemap = edits.get('web/public/sitemap.xml')!;
  assert.deepEqual(Array.from(sitemap.matchAll(/(?:<loc>|href=")([^"<]+)/g), m => m[1]), [
    'https://studio.example/', 'https://studio.example/?lang=zh', 'https://studio.example/?lang=en', 'https://studio.example/',
  ]);
  assert.deepEqual([...edits.keys()].sort(), files.sort());
  assert.equal(JSON.parse(edits.get('desktop/package.json')!).author, 'Example Ltd');
  assert.equal(JSON.parse(edits.get('desktop/package.json')!).description, `Example Studio ${config.brand.desktopDescriptionSuffix}`);
  assert.equal(edits.get('NOTICE'), 'Example Studio — Copyright © Example Ltd' + read('NOTICE').slice(read('NOTICE').indexOf('\n')));
  assert.equal(JSON.parse(edits.get('desktop/package.json')!).productName, 'Separate Bundle');
  assert.match(edits.get('desktop/build/brand.nsh')!, /!define BRAND_DISPLAY_NAME "Example Studio"/);
  assert.ok(edits.get('README.md')!.startsWith('# Example Studio\n'));
  for (const [file, text] of edits) write(file, text);
  assert.equal(brandEdits(dir).size, 0);
  write('shared/brand.json', read('shared/brand.json'));
  const restored = brandEdits(dir);
  for (const file of files) assert.equal(restored.get(file), read(file), file);
});

test('storage migrations retain every historical prefix and helper copies exclude the active helper', () => {
  for (const prefix of [
    'opentv.', 'opentv_', 'opendesign.', 'opendesign_', 'opendesign-tv.', 'opendesign-tv_',
    'od.opendesign.v1.', 'od.opendesign-tv.v1.',
  ]) assert.ok(LEGACY_STORAGE_PREFIXES.includes(prefix), prefix);
  assert.equal(CURRENT_MAC_HELPER, BRAND.internal.macBundleBaseName + ' Helper');
  assert.ok(!LEGACY_MAC_HELPERS.includes(CURRENT_MAC_HELPER));
  for (const name of ['OpenTV Helper', 'OpenDesign TV Helper']) {
    assert.ok([CURRENT_MAC_HELPER, ...LEGACY_MAC_HELPERS].includes(name), name);
  }
});

test('brand sync rejects invalid default slugs before opening any managed file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-brand-slug-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'shared'));
  const config = JSON.parse(readFileSync(join(root, 'shared/brand.json'), 'utf8'));
  for (const slug of [null, '', 'repo', './repo', '../repo', 'org/.', 'org/..', 'org/repo/path', 'org/repo?query', 'org/repo\nkey: value']) {
    config.repository.defaultSlug = slug;
    writeFileSync(join(dir, 'shared/brand.json'), JSON.stringify(config));
    assert.throws(() => brandEdits(dir), /Invalid repository\.defaultSlug/);
  }
});

test('repository resolution accepts a renamed repository and falls back on invalid paths', () => {
  assert.deepEqual(brandViteDefine({ GITHUB_REPOSITORY: 'org/renamed' }), { __OPENTV_REPO_SLUG__: '"org/renamed"' });
  for (const GITHUB_REPOSITORY of [undefined, '', 'repo', '../repo', 'org/.', 'org/repo/path', 'org/repo?query']) {
    assert.equal(resolveGitHubRepository({ GITHUB_REPOSITORY }), BRAND.repositorySlug);
  }
});

test('active code and documentation contain no retired repository slugs', () => {
  for (const slug of BRAND.legacy.repositorySlugs) {
    if (slug === BRAND.repositorySlug) continue;
    const upstreamDocs = slug === BRAND.legacy.repositorySlugs.at(-1) ? [
      'AGENTS.md', 'README.zh-CN.md', 'README.ja.md', 'README.ko.md', 'SECURITY.md', 'install.md',
      'docs/TEMPLATE_CREDITS.md', 'docs/TRACKING.md', 'docs/desktop-previews.md', 'docs/qa/desktop-parity.md',
      'docs/rainbow/CUSTOMIZATION_LIST.md', 'docs/rainbow/README.md', 'docs/rainbow/UPSTREAM_SYNC.md',
      'docs/releasing-desktop.md', 'skills/opentv-cli/SKILL.md',
    ] : [];
    const result = spawnSync('git', [
      'grep', '-nIFi', '-e', slug, '--', '.', ':!shared/brand.json', ':!docs/release-notes/**', ...upstreamDocs.map(file => ':!' + file),
    ], { cwd: root, encoding: 'utf8' });
    assert.ok(result.status === 0 || result.status === 1, result.stderr || result.error?.message);
    const violations = result.stdout.split('\n').filter(Boolean).filter(line => {
      // Preserve the original attestation identity.
      if (line.startsWith('docs/releasing-desktop.md:')) {
        line = line.replace(`仓库改名前签发的证明（0.1.3 之前的版本）记录的是旧名 \`${slug}\``, '');
      }
      return line.toLowerCase().includes(slug.toLowerCase());
    });
    assert.deepEqual(violations, [], `Replace retired repository slug ${slug} in active files`);
  }
});

test('brand code and configuration require the release maintainers as code owners', () => {
  const lines = readFileSync(join(root, '.github/CODEOWNERS'), 'utf8').split(/\r?\n/);
  const owners = (path: string) => lines.findLast(line => line.startsWith(path + ' '))?.split(/\s+/).slice(1);
  const release = owners('/scripts/release/');
  assert.ok(release?.length);
  for (const path of ['/shared/brand.ts', '/shared/brand.json']) assert.deepEqual(owners(path), release, path);
});
