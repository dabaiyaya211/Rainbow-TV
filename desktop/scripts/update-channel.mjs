import { readFileSync, writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { feedUrl } from '../src/updateFeed.ts';

export function updateChannel(env) {
  const channel = env.OPENTV_UPDATE_CHANNEL || 'none';
  if (!['none', 'test', 'stable'].includes(channel)) throw new Error('Invalid OPENTV_UPDATE_CHANNEL');
  if (env.OPENTV_API_ENV === 'test' && channel === 'stable') throw new Error('Test API cannot use stable updates');
  return channel;
}

export function signedConfigChannel(env) {
  return updateChannel(env) === 'test' || env.OPENTV_API_ENV === 'test' ? 'test' : 'stable';
}

// Run on the disposable candidate checkout before packaging. Electron-builder
// derives the shared pending-update cache directory from the package name.
export function configureTestChannel(directory) {
  const file = new URL('electron-builder.yml', directory);
  const config = parse(readFileSync(file, 'utf8'));
  config.publish.url = feedUrl('test');
  writeFileSync(file, stringify(config));
  const pkg = new URL('package.json', directory);
  const metadata = JSON.parse(readFileSync(pkg, 'utf8'));
  writeFileSync(pkg, JSON.stringify({ ...metadata, name: metadata.name + '-test' }));
}

if (import.meta.main && updateChannel(process.env) === 'test') {
  configureTestChannel(new URL('../', import.meta.url));
}
