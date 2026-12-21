// RAI-18: the private vela login program and the prism-client SDK must not come back.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const script = path.join(root, 'scripts', 'rainbow', 'check-no-private-deps.sh');
const hasBash = spawnSync('bash', ['--version']).status === 0;

function check(...dirs: string[]) {
  const result = spawnSync('bash', [script, ...dirs], {
    cwd: root, encoding: 'utf8', env: { ...process.env, RAINBOW_CHECK_SKIP_NODE_MODULES: '1' },
  });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

test('package manifests and lock files do not list the private packages', () => {
  for (const file of ['package.json', 'package-lock.json', 'desktop/package.json']) {
    const text = readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(text, /@powerformer\/(vela-cli|prism-client)/, file);
  }
  assert.equal(existsSync(path.join(root, 'desktop/scripts/check-vela.mjs')), false);
});

test('the desktop build no longer stages or signs a vela program', () => {
  for (const file of ['desktop/scripts/build.mjs', 'desktop/electron-builder.yml', 'desktop/scripts/sign-windows.mjs',
    'scripts/windows-signing/Verify-Installer.ps1', '.github/workflows/desktop-candidate.yml']) {
    assert.doesNotMatch(readFileSync(path.join(root, file), 'utf8'), /connector[\\/]vela|check-vela/, file);
  }
  assert.doesNotMatch(readFileSync(path.join(root, 'desktop/package.json'), 'utf8'), /check-vela/);
});

test('in Rainbow mode no vela program is ever resolved, even when one is on PATH', { skip: !hasBash }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rainbow-vela-'));
  try {
    const fake = path.join(dir, process.platform === 'win32' ? 'vela.exe' : 'vela');
    writeFileSync(fake, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const previous = { mode: process.env.RAINBOW_MODE, bin: process.env.OPENTV_VELA_BIN, path: process.env.PATH };
    Object.assign(process.env, { RAINBOW_MODE: 'on', OPENTV_VELA_BIN: fake, PATH: dir });
    try {
      const { resolveVelaBinary } = await import('../server/providers/opendesign.ts');
      assert.equal(await resolveVelaBinary(), null);
    } finally {
      for (const [key, value] of [['RAINBOW_MODE', previous.mode], ['OPENTV_VELA_BIN', previous.bin], ['PATH', previous.path]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the check script passes on the source tree and flags planted vela / prism-client files', { skip: !hasBash }, () => {
  assert.equal(check().code, 0, check().out);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rainbow-pack-'));
  try {
    mkdirSync(path.join(dir, 'resources/app-server/connector'), { recursive: true });
    writeFileSync(path.join(dir, 'resources/app-server/connector/vela.exe'), 'MZ');
    writeFileSync(path.join(dir, 'resources/app.js'), 'require("@powerformer/prism-client")');
    const bad = check(dir);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /vela\.exe/);
    assert.match(bad.out, /prism-client/);
    const clean = mkdtempSync(path.join(os.tmpdir(), 'rainbow-clean-'));
    try {
      writeFileSync(path.join(clean, 'app.js'), 'console.log("hello")');
      assert.equal(check(clean).code, 0);
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
