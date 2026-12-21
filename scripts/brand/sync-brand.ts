import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isScalar, parseDocument } from 'yaml';
import type config from '../../shared/brand.json';
import { isGitHubRepositorySlug } from '../../shared/brand.ts';

type Field = [path: (string | number)[], value: string | ((current: string) => string)];

// Only replace selected scalar ranges. Keep formatting, translations and unrelated URLs intact.
export function brandEdits(root: string) {
  const read = (file: string) => readFileSync(join(root, file), 'utf8');
  const { brand, internal, repository }: typeof config = JSON.parse(read('shared/brand.json'));
  const { displayName, websiteUrl, artifactPrefix } = brand;
  if (!isGitHubRepositorySlug(repository.defaultSlug)) throw new Error('Invalid repository.defaultSlug');
  const github = 'https://github.com/' + repository.defaultSlug;
  const edits = new Map<string, string>();
  if (!/^[A-Za-z0-9-]+$/.test(artifactPrefix)) throw new Error('Invalid artifact prefix');

  function replaceName(pattern: RegExp) {
    return (current: string) => {
      if (!pattern.test(current)) throw new Error(`Missing display name matching ${pattern}`);
      return current.replace(pattern, () => displayName);
    };
  }

  function manifest(file: string, fields: Field[]) {
    const source = read(file);
    const yaml = file.endsWith('.yml');
    const doc = parseDocument(source, yaml ? {} : { schema: 'json' });
    if (doc.errors.length) throw new Error(`Invalid manifest: ${file}`);
    const changes = fields.map(([path, value]) => {
      const node = doc.getIn(path, true);
      if (!isScalar(node) || !node.range || typeof node.value !== 'string') {
        throw new Error(`Missing ${path.join('.')} in ${file}`);
      }
      const next = typeof value === 'string' ? value : value(node.value);
      return { start: node.range[0], end: node.range[1], current: node.value, next };
    });
    let result = source;
    for (const { start, end, current, next } of changes.sort((a, b) => b.start - a.start)) {
      if (next === current) continue;
      result = result.slice(0, start) + (yaml ? next : JSON.stringify(next)) + result.slice(end);
    }
    if (source !== result) edits.set(file, result);
  }

  manifest('package.json', [
    [['homepage'], github + '#readme'],
    [['repository', 'url'], github + '.git'],
    [['bugs', 'url'], github + '/issues'],
  ]);
  manifest('desktop/package.json', [
    [['productName'], internal.macBundleBaseName],
    [['author'], brand.maintainer],
    [['name'], '@' + brand.slug + '/desktop'],
    [['desktopName'], brand.slug + '.desktop'],
    [['description'], `${displayName} ${brand.desktopDescriptionSuffix}`],
    [['homepage'], github],
  ]);
  manifest('packages/opentv/open-design.json', [
    [['title'], displayName],
    [['od', 'app', 'nav', 0, 'label'], displayName],
  ]);
  manifest('web/public/site.webmanifest', [
    [['name'], replaceName(/^.+?(?= — )/)],
    [['short_name'], brand.shortName],
    [['description'], current => {
      if (!/（[^）]+）：/.test(current)) throw new Error('Missing site domain in web manifest');
      return current.replace(/（[^）]+）：/, '（' + new URL(websiteUrl).hostname + '）：');
    }],
  ]);

  // Keep crawler URLs in sync without touching XML namespaces, language queries or formatting.
  for (const [file, pattern] of [
    ['web/public/robots.txt', /(?<=^Sitemap: )https?:\/\/[^\s/]+(?=\/sitemap\.xml$)/gm],
    ['web/public/sitemap.xml', /(?<=<loc>|<xhtml:link [^>]*href=")https?:\/\/[^\s/"<]+(?=\/)/g],
  ] as const) {
    const source = read(file);
    if (!source.match(pattern)) throw new Error(`Missing crawler URLs in ${file}`);
    const updated = source.replace(pattern, () => websiteUrl);
    if (source !== updated) edits.set(file, updated);
  }

  const plugin: Field[] = [[['displayName'], displayName], [['homepage'], websiteUrl], [['repository'], github]];
  manifest('.claude-plugin/plugin.json', [...plugin, [['author', 'url'], github]]);
  manifest('.cursor-plugin/plugin.json', plugin);
  manifest('.codex-plugin/plugin.json', [[['interface', 'displayName'], displayName]]);
  const marketplace = '.claude-plugin/marketplace.json';
  const index = JSON.parse(read(marketplace)).plugins.findIndex((item: { name: string }) => item.name === 'opentv');
  if (index < 0) throw new Error('Missing opentv marketplace entry');
  manifest(marketplace, [
    [['owner', 'url'], github],
    [['description'], replaceName(/(?<=^Official ).+?(?= Agent Plugin marketplace)/)],
    [['plugins', index, 'description'], replaceName(/(?<=^Drive local-first ).+?(?= infinite-canvas )/)],
    [['plugins', index, 'author', 'url'], github],
    [['plugins', index, 'repository'], github],
    [['plugins', index, 'homepage'], websiteUrl],
  ]);
  const issues = '.github/ISSUE_TEMPLATE/config.yml';
  const guide = parseDocument(read(issues)).toJS().contact_links.findIndex(
    (link: { name: string }) => link.name === 'Documentation & Setup Guide');
  if (guide < 0) throw new Error('Missing documentation link in issue template');
  manifest(issues, [[['contact_links', guide, 'url'], github + '#readme']]);

  const include = 'desktop/build/brand.nsh';
  if (!displayName || /["$\r\n]/.test(displayName)) throw new Error('Unsafe NSIS display name');
  const candidateDir = internal.winCandidateInstallDirName;
  if (!/^[A-Za-z0-9_-]+$/.test(candidateDir)) throw new Error('Unsafe NSIS candidate directory');
  const identity = {
    APP_ID: internal.appId, CANDIDATE_ID: internal.candidateAppId,
    SCHEME: internal.deepLinkSchemes[0], CANDIDATE_SCHEME: internal.candidateDeepLinkSchemes[0],
    UPDATE: internal.updateProtocol, CANDIDATE_UPDATE: internal.candidateUpdateProtocol,
    PROG_ID: internal.winFileAssocProgIdPrefix, ARCHIVE: internal.primaryArchiveExt.slice(1),
  };
  const defines = Object.entries(identity).map(([key, value]) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(value)) throw new Error(`Unsafe NSIS identity: ${key}`);
    return `!define BRAND_${key} "${value}"\n`;
  }).join('');
  const contents = `# Generated by scripts/brand/sync-brand.ts\n!define BRAND_DISPLAY_NAME "${displayName}"\n!define BRAND_CANDIDATE_DIR "${candidateDir}"\n${defines}`;
  if (!existsSync(join(root, include)) || read(include) !== contents) edits.set(include, contents);

  const notice = read('NOTICE');
  if (!/^.+ — Copyright © .+$/m.test(notice.split('\n')[0])) throw new Error('Missing modification notice');
  const attributed = notice.replace(/^[^\r\n]+/, () => `${displayName} — ${brand.copyright}`);
  if (notice !== attributed) edits.set('NOTICE', attributed);

  const readme = 'README.md';
  const intro = read(readme);
  const updated = intro.replace(/^# .+$/m, () => '# ' + displayName);
  if (intro !== updated) edits.set(readme, updated);
  return edits;
}

if (import.meta.main) {
  for (const [file, source] of brandEdits(process.cwd())) {
    writeFileSync(file, source);
    console.log(`Updated ${file}`);
  }
}
