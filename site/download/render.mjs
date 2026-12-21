import { readFileSync } from 'node:fs';
import labels from './zh-CN.json' with { type: 'json' };

const page = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const card = readFileSync(new URL('./file.html', import.meta.url), 'utf8').trimEnd();

function escapeHtml(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function link(url, label) {
  if (!url) return '';
  if (new URL(url).protocol !== 'https:') throw new Error('Download contacts require HTTPS');
  return `<a href="${escapeHtml(url)}">${label}</a>`;
}

function renderFile(file) {
  const values = {
    ...file,
    href: encodeURIComponent(file.name),
    edition: file.name.endsWith('-setup.exe') ? labels.setup : labels.portable,
    status: file.signed ? labels.signed : labels.unsigned,
  };
  return card.replace(/\{\{unsigned\}\}([\s\S]*?)\{\{\/unsigned\}\}/, file.signed ? '' : '$1')
    .replace(/\{\{(\w+)\}\}/g, (_, key) => escapeHtml(values[key]));
}

export function render(manifest, { brand, download }) {
  const values = {
    title: `${escapeHtml(brand.displayName)} ${labels.title}`,
    version: escapeHtml(manifest.version),
    date: escapeHtml(manifest.date),
    cards: manifest.files.map(renderFile).join('\n'),
    website: link(download.websiteUrl, labels.website),
    support: link(download.supportUrl, labels.support),
  };
  return page.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key]);
}
