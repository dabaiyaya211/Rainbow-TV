import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import ts from 'typescript';
import postcss from 'postcss';
import parser from 'postcss-selector-parser';
import config from '../packages/opentv/postcss.config.mjs';

const scope = '[data-od-product="opentv"]';
function transform(css: string, from?: string) {
  return postcss(config.plugins).process(css, { from }).css;
}

test('product CSS handles document roots and rejects ambiguous root semantics', () => {
  const css = transform(`
    /* theme */ :ROOT { --otv-test: red }
    HTML, /* legacy */ BODY, #root { height: 100% }
    @media (min-width: 500px) { :is(.a, .b), *::-webkit-scrollbar { color: red } }
  `);
  assert.ok(css.includes(scope + ' { --otv-test'));
  assert.ok(css.includes(scope + ' { height'));
  assert.ok(css.includes(scope + ' :is(.a, .b)'));
  assert.doesNotMatch(css, /scrollbar/);
  assert.equal(transform('*, ::before, ::backdrop, button { margin: 0 }'), '');
  assert.throws(() => transform('.foo { --od-brand: red }'), /read-only/);
  assert.throws(() => transform(':root + .host {}'), /siblings/);
  assert.ok(transform(':root[data-theme="dark"] {}').includes(scope + ' > [data-theme="dark"]'));
  for (const selector of ['html body', ':is(html, body)', ':where(:root)', 'html[data-mode="dark"] .x']) {
    assert.throws(() => transform(selector + ' {}'), /document root/);
  }
  assert.throws(() => transform('.a { & .b {} }'), /Flatten/);
  assert.throws(() => transform('@page { margin: 0 }'), /Unsupported/);
});

test('all mounted popovers, dropdowns, comboboxes and dialogs specify a portal container', () => {
  const overlays = new Set(['PopoverContent', 'DropdownContent', 'Combobox.Portal', 'Dialog.Portal']);
  for (const file of globSync('web/src/**/*.tsx')) {
    const source = readFileSync(file, 'utf8');
    if (![...overlays].some(name => source.includes(name))) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    function visit(node: ts.Node) {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          overlays.has(node.tagName.getText(tree))) {
        assert.ok(node.attributes.properties.some(prop => ts.isJsxAttribute(prop) &&
          prop.name.getText(tree) === 'container' && prop.initializer), file);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
});

test('product CSS drops preflight and animation declarations without changing icon color', () => {
  const css = transform(`
    @layer base { button { color: red } }
    @layer properties { @supports (display: flex) { *, ::before { --tw-x: 0 } } }
    @font-face { font-family: Sample; src: url(sample.woff2) }
    select option, input::placeholder, textarea::placeholder, abbr:where([title]),
    input:where([type="button"]), :-moz-focusring { color: red }
    @-webkit-keyframes spin { to { transform: rotate(360deg) } }
    .otv-spin { --animate-spin: spin; -webkit-animation: spin 1s; animation-name: spin }
  `);
  assert.doesNotMatch(css, /@|animat|woff2|color|button/);
});

test('property registrations preserve defaults and namespace declarations, transitions and nested references', () => {
  const css = transform(`
    @property --test { syntax: "<length>"; inherits: true; initial-value: 2px }
    @property --opentv-ready { syntax: "*" }
    .test { --test: 4px; margin: var(--outer, var(--test)); transition-property: --test }
  `);
  assert.match(css, /@property --opentv-test/);
  assert.match(css, /initial-value: 2px/);
  assert.match(css, /--opentv-test: 4px/);
  assert.match(css, /var\(--opentv-test\)/);
  assert.match(css, /transition-property: --opentv-test/);
  assert.equal(css.match(/inherits:\s*false/g)?.length, 2);
  assert.doesNotMatch(css, /--test|--opentv-opentv|inherits: true/);
});

test('all product, design system and React Flow styles stay inside the mount', () => {
  const files = [
    ...globSync('web/src/**/*.css').map(file => path.resolve(file)),
    '@xyflow/react/dist/style.css',
  ];
  for (const file of files) {
    const from = createRequire(import.meta.url).resolve(file);
    const css = transform(readFileSync(from, 'utf8'), from);
    if (path.basename(file) === 'tokens.css') {
      assert.ok(css.includes('data-odui-component'));
      assert.ok(css.includes(scope + ' .inline-flex'));
      assert.ok(css.includes('--otv-compact-gap'));
      assert.doesNotMatch(css, /@(?:import|view-transition)|@layer\s+(?:properties|od)/);
      assert.ok(css.includes('var(--od-card, var(--od-panel))'));
    }
    assert.doesNotMatch(css, /@(?:font-face|(?:-webkit-)?keyframes)/i);
    const root = postcss.parse(css);
    const registered = new Set<string>();
    root.walkAtRules('property', at => {
      assert.match(at.params, /^--opentv-[\w-]+$/);
      assert.match(at.toString(), /inherits:\s*false/);
      assert.doesNotMatch(at.toString(), /inherits:\s*true/);
      registered.add(at.params);
    });
    if (path.basename(file) === 'tokens.css') {
      assert.ok(registered.has('--opentv-tw-ring-shadow'));
      assert.ok(registered.has('--opentv-tw-border-style'));
      assert.doesNotMatch(css, /--tw-(?:ring-shadow|gradient-from|border-style)\b/);
    }
    root.walkDecls(decl => {
      assert.doesNotMatch(decl.prop, /^(?:--od-|--motion-|--animate-|(?:-webkit-)?animation(?:-|$))/i);
    });
    root.walkRules(rule => {
      for (const selector of rule.selectors) {
        assert.ok(selector.startsWith(scope), selector);
        const subject = selector.slice(scope.length).split(':where(:not([data-od-header-slot]')[0];
        if (subject) assert.match(subject, /[.#]|\[data-/, selector);
      }
      parser().astSync(rule.selector).walk(node => {
        if (node.type === 'tag') assert.doesNotMatch(node.value, /^(html|body)$/i);
        if (node.type === 'pseudo') assert.doesNotMatch(node.value, /^:(root|host)$/i);
      });
    });
    root.walkAtRules('layer', layer => { assert.equal(layer.params, ''); });
  }
});

test('first load counts shared imports and CSS once at gzip level 9, excluding lazy files', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'opentv-size-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = {
    app: { file: 'App.js', isEntry: true, imports: ['state', 'state'], dynamicImports: ['settings', 'menu'] },
    state: { file: 'state.js', css: ['ui.css'] },
    'style.css': { file: 'ui.css' },
    settings: { file: 'settings.js', name: 'SettingsCenter' },
    menu: { file: 'switcher.js', name: 'ProjectSwitcher' },
  };
  let gzip = 0;
  let total = 0;
  for (const { file } of Object.values(manifest)) {
    const contents = Array.from({ length: 1200 }, (_, i) => file + (i % 250)).join(' ');
    writeFileSync(path.join(dir, file), contents);
    const bytes = gzipSync(contents, { level: 9 }).length;
    total += bytes;
    if (['App.js', 'state.js', 'ui.css'].includes(file)) gzip += bytes;
  }
  const run = () => {
    const file = path.join(dir, 'manifest.map');
    writeFileSync(file, JSON.stringify(manifest));
    return execFileSync(process.execPath, ['scripts/product-size.mjs', dir, file], {
      encoding: 'utf8', stdio: 'pipe',
    });
  };
  const output = run();
  assert.ok(output.includes(`All non-map files: ${total} gzip bytes`));
  assert.ok(output.includes(`/ ${gzip} gzip bytes (3 files)`));
  manifest.app.imports.push('settings');
  assert.throws(run, /Expected lazy SettingsCenter/);
  manifest.app.imports.push('missing');
  assert.throws(run, /Unknown Vite manifest key: missing/);
});

test('mounted build keeps its manifest outside dist and enforces media and both gzip budgets', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'opentv-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = path.join(root, 'dist');
  mkdirSync(path.join(dist, '.vite'), { recursive: true });
  const manifest = path.join(dist, '.vite/manifest.json');
  const check = () => {
    writeFileSync(manifest, JSON.stringify({
      entry: { file: 'App.js', isEntry: true },
      settings: { file: 'settings.js', name: 'SettingsCenter' },
      switcher: { file: 'menu.js', name: 'ProjectSwitcher' },
      'style.css': { file: 'app.css' },
    }));
    return execFileSync(process.execPath, ['scripts/product-size.mjs', dist, '--check'], { stdio: 'pipe' });
  };
  const add = (name: string, data: string | Buffer) => writeFileSync(path.join(dist, name), data);
  add('App.js', 'export const mount = () => {}');
  add('settings.js', '');
  add('menu.js', '');
  add('app.css', '');
  add('icon.png', Buffer.alloc(512));
  add('ignored.map', randomBytes(2_000_001));
  check();
  assert.equal(existsSync(manifest), false);
  assert.equal(existsSync(path.join(root, 'node_modules/.vite/opentv-manifest.json')), true);
  for (const name of ['clip.mp4', 'clip.WEBM', 'clip.mov', 'clip.gif', 'large.png', 'large.JPG', 'large.jpeg']) {
    add(name, Buffer.alloc(name.startsWith('large') ? 102_401 : 1));
    assert.throws(check, /Unexpected media file/);
    rmSync(path.join(dist, name));
  }
  add('settings.js', 'const src = "data:video/mp4;base64,YQ=="');
  assert.throws(check, /Unexpected inline media/);
  add('settings.js', randomBytes(2_000_001));
  assert.throws(check, /Whole dist: .* exceeds 2000000/);
  add('settings.js', '');
  add('app.css', randomBytes(110_000));
  assert.throws(check, /First load: .* exceeds 102400/);
});
