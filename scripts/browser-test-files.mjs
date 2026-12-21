import { readFileSync } from 'node:fs';

export const isAgentTest = file => file.startsWith('tests/agent-models/') ||
  file.startsWith('tests/agents/') || file === 'tests/agent-stream-ui.test.ts' || file.startsWith('tests/pi-');

export const HEAVY_3D_FILES = new Set([
  'tests/director3d-recording.test.ts',
]);

const BROWSER_TEST_PATTERN = /launchBrowser|puppeteer|CHROME_PATH|web\/dist|WEB_DIST|'web',\s*'dist'/;
// These tests inspect browser imports or synthesize test files as strings.
const NODE_GUARDS = new Set(['tests/test-infrastructure.test.ts', 'tests/test-offline.test.ts']);
const browserTestCache = new Map();
export function isBrowserTest(file) {
  if (NODE_GUARDS.has(file)) return false;
  if (!browserTestCache.has(file)) {
    browserTestCache.set(file, BROWSER_TEST_PATTERN.test(readFileSync(file, 'utf8')));
  }
  return browserTestCache.get(file);
}
