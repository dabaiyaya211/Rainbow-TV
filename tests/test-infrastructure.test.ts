import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { resolveConfig } from 'vite';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

test('the web config disables HMR and watchers in a node:test worker', async () => {
  const { server } = await resolveConfig({ configFile: 'web/vite.config.ts' }, 'serve');
  assert.equal(server.hmr, false);
  assert.equal(server.ws, false);
  assert.equal(server.watch, null);
});

function importsBrowserRuntime(source: string) {
  if (!source.includes('puppeteer-core')) return false;
  const file = ts.createSourceFile('test.ts', source, ts.ScriptTarget.Latest);
  function check(node: ts.Node): boolean {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === 'puppeteer-core') {
      const clause = node.importClause;
      if (clause?.isTypeOnly) return false;
      const bindings = clause?.namedBindings;
      return !!clause?.name || !bindings || !ts.isNamedImports(bindings) || bindings.elements.some(item => !item.isTypeOnly);
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const specifier = node.arguments[0];
      return !!specifier && ts.isStringLiteral(specifier) && specifier.text === 'puppeteer-core';
    }
    return ts.forEachChild(node, check) ?? false;
  }
  return check(file);
}

test('the browser guard permits types but rejects named and dynamic runtime imports', () => {
  assert.equal(importsBrowserRuntime("import { type Page } from 'puppeteer-core';"), false);
  assert.equal(importsBrowserRuntime("type Page = import('puppeteer-core').Page;"), false);
  assert.equal(importsBrowserRuntime("import { launch as start } from 'puppeteer-core';"), true);
  assert.equal(importsBrowserRuntime("const { launch } = await import('puppeteer-core');"), true);
});

test('only the shared helpers may start Vite and Chromium in tests', () => {
  const offenders: string[] = [];
  for (const path of globSync('tests/**/*.ts')) {
    const file = path.replaceAll('\\', '/');
    const source = readFileSync(file, 'utf8');
    if (file !== 'tests/helpers/vite-loader.ts' &&
      /import\s+(?!type\b)(?!\{\s*(?:build|preview|resolveConfig)\s*\})[^;'"]+from\s*['"]vite['"]|(?:import|require)\(\s*['"]vite['"]/.test(source)) offenders.push(file);
    if (file !== 'tests/helpers/browser.ts' && importsBrowserRuntime(source)) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

test('pricing uses the configured Chrome executable and the existing web build', () => {
  const source = readFileSync('tests/recharge-browser.test.ts', 'utf8');
  assert.match(source, /process\.env\.CHROME_PATH/);
  assert.match(source, /web\/dist/);
  assert.match(source, /--no-sandbox/);
  assert.doesNotMatch(source, /\bbuild\s*\(/);
});

test('parallel module loaders never start Vite WebSocket listeners, even without the web config', async t => {
  const loaders = await Promise.all([createTestViteModuleLoader(t), createTestViteModuleLoader(t, { configFile: false })]);
  for (const { config, httpServer } of loaders) {
    assert.equal(httpServer, null);
    assert.equal(config.server.ws, false);
    assert.equal(config.server.hmr, false);
    assert.equal(config.server.watch, null);
    assert.equal(config.optimizeDeps.noDiscovery, true);
  }
});
