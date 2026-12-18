import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkIconImports } from '../scripts/check-icon-imports.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SAMPLE_MANIFEST = new Set(['close-line', 'play-line', 'play-fill', 'github-fill']);

function withTempFixture(files: Record<string, string>, run: (rootDir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'opentv-icon-lint-'));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(dir, relPath);
      mkdirSync(path.dirname(absPath), { recursive: true });
      writeFileSync(absPath, content, 'utf8');
    }
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('repository passes checkIconImports with zero violations', () => {
  const violations = checkIconImports({ rootDir: REPO_ROOT });
  assert.deepEqual(violations, []);
});

test('allows direct subpath open-design-ui icons and type-only barrel imports', () => {
  withTempFixture(
    {
      'web/src/Demo.tsx': [
        "import type { IconComponent } from 'open-design-ui/icons';",
        "import RiCloseLine from 'open-design-ui/icons/close-line';",
        "import RiPlayFill from 'open-design-ui/icons/play-fill';",
        'export const IconRef: IconComponent = RiCloseLine;',
        'export const Demo = () => <><RiCloseLine size={16} /><RiPlayFill size={18} /></>;',
      ].join('\n'),
    },
    (rootDir) => {
      const violations = checkIconImports({
        rootDir,
        manifestNames: SAMPLE_MANIFEST,
      });
      assert.deepEqual(violations, []);
    },
  );
});

test('rejects all lucide-react and third-party icon package imports', () => {
  withTempFixture(
    {
      'web/src/Banned.tsx': [
        "import { Plus } from 'lucide-react';",
        "import { FaBeer } from 'react-icons/fa';",
        "export { X } from 'lucide-react';",
        'export const Bad = () => <><Plus size={14} /><FaBeer /></>;',
      ].join('\n'),
    },
    (rootDir) => {
      const violations = checkIconImports({
        rootDir,
        manifestNames: SAMPLE_MANIFEST,
      });
      assert.equal(violations.length, 3);
      assert.ok(violations.every((v) => v.rule === 'no-banned-icon-package'));
    },
  );
});

test('rejects barrel value imports, unknown subpaths, and static or interpolated dynamic icon imports', () => {
  withTempFixture(
    {
      'web/src/BadImports.tsx': [
        "import { RiCloseLine } from 'open-design-ui/icons';",
        "import FakeIcon from 'open-design-ui/icons/does-not-exist';",
        "export { default as BadReExport } from 'open-design-ui/icons/typo-reexport';",
        "export const lazyLucide = () => import('lucide-react');",
        'export const lazyTemplate = () => import(`lucide-react`);',
        "export const lazyTypo = () => import('open-design-ui/icons/typo-dynamic');",
        'export const lazyInterpolated = (name: string) => import(`open-design-ui/icons/${name}`);',
        "export const lazyConcatOdui = (name: string) => import('open-design-ui/icons/' + name);",
        "export const lazyConcatLucide = (suffix: string) => import('lucide-react/' + suffix);",
        'export const XComp = () => <><RiCloseLine /><FakeIcon /></>;',
      ].join('\n'),
    },
    (rootDir) => {
      const violations = checkIconImports({
        rootDir,
        manifestNames: SAMPLE_MANIFEST,
      });
      const rules = violations.map((v) => v.rule).sort();
      assert.deepEqual(rules, [
        'no-banned-icon-package',
        'no-banned-icon-package',
        'no-banned-icon-package',
        'no-dynamic-icon-import',
        'no-dynamic-icon-import',
        'no-odui-icons-barrel',
        'valid-odui-icon-subpath',
        'valid-odui-icon-subpath',
        'valid-odui-icon-subpath',
      ]);
    },
  );
});

test('rejects strokeWidth and fill="none" / fill="currentColor" on open-design-ui icons', () => {
  withTempFixture(
    {
      'web/src/BadProps.tsx': [
        "import RiPlayLine from 'open-design-ui/icons/play-line';",
        'export const Bad = () => (',
        '  <>',
        '    <RiPlayLine size={16} strokeWidth={1.5} />',
        '    <RiPlayLine size={16} fill="currentColor" />',
        '    <RiPlayLine size={16} fill="none" />',
        '  </>',
        ');',
      ].join('\n'),
    },
    (rootDir) => {
      const violations = checkIconImports({
        rootDir,
        manifestNames: SAMPLE_MANIFEST,
      });
      assert.equal(violations.length, 3);
      assert.ok(violations.every((v) => v.rule === 'no-odui-icon-stroke-or-fill-prop'));
    },
  );
});
