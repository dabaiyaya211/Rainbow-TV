// RAI-35: keep old brand names (OpenTV / OpenDesign / OpenSkydive / nexu ...) out of everything a Rainbow
// customer can read. Three layers:
//   1. every text in the i18n dictionaries (4 languages) and the voice-assistant name;
//   2. a source scan of the UI, desktop, data files and server messages, with a per-file allowlist that can
//      only shrink (tests/fixtures/brand-residue-allowlist.json says why each remaining line is allowed);
//   3. the display-time rewrite (rainbowizeAccountWording / formatUserError / LinkError) on real server texts.
// The open-source credit on the About page (Apache-2.0) is the one intentional mention.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getTranslations } from '../web/src/i18n/index.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { LinkError, TEXT_SERVICE_NOT_OPEN_MESSAGE } from '../server/providers/link.ts';
import { textGatewayError } from '../server/agents/pi-models.ts';
import { rainbowizeAccountWording } from '../shared/rainbow-config.ts';
import { VOICE_ASSISTANT_NAME } from '../shared/voice-assistant.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Whole words only: identifiers such as getOpenDesignBearer or OpenSkydiveSettingsSection never match.
const OLD_BRAND = /\b(OpenTV|OpenDesign|Open Design|OpenSkydive|OpenDive|Skydive|nexu)\b/i;
// Case-insensitive on purpose for the words people actually read; internal ids (opentv_*, opendesign-account) are not words.
const OLD_WORDS = /\b(OpenTV|OpenDesign|Open Design|OpenSkydive|OpenDive|Skydive|nexu)\b/;
const ABOUT_CREDIT = /OpenTV（Apache-2\.0）|open-source project OpenTV \(Apache-2\.0\)/;

function withRainbowMode<T>(fn: () => T): T {
  const before = process.env.RAINBOW_MODE; const marker = (globalThis as { __RAINBOW_DEV_MODE__?: string }).__RAINBOW_DEV_MODE__;
  process.env.RAINBOW_MODE = 'on'; (globalThis as { __RAINBOW_DEV_MODE__?: string }).__RAINBOW_DEV_MODE__ = 'on';
  try { return fn(); } finally {
    if (before === undefined) delete process.env.RAINBOW_MODE; else process.env.RAINBOW_MODE = before;
    (globalThis as { __RAINBOW_DEV_MODE__?: string }).__RAINBOW_DEV_MODE__ = marker;
  }
}

function strings(value: unknown, trail: string, out: Array<[string, string]> = []): Array<[string, string]> {
  if (typeof value === 'string') out.push([trail, value]);
  else if (Array.isArray(value)) value.forEach((v, i) => strings(v, `${trail}[${i}]`, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) strings(v, `${trail}.${k}`, out);
  return out;
}

test('no dictionary text (zh / en / ja / ko) shows an old brand name', () => {
  const bad: string[] = [];
  for (const locale of ['zh-CN', 'en-US', 'ja-JP', 'ko-KR'] as const) {
    for (const [trail, text] of strings(getTranslations(locale), locale)) {
      if (OLD_WORDS.test(text) && !ABOUT_CREDIT.test(text)) bad.push(`${trail}: ${text.slice(0, 100)}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('the voice assistant has one neutral name, kept in one place', () => {
  // Owner's decision (RAI-35 follow-up): the voice copilot is called RainbowMuse in every language.
  assert.equal(VOICE_ASSISTANT_NAME.zh, 'RainbowMuse');
  assert.equal(VOICE_ASSISTANT_NAME.en, 'RainbowMuse');
  const zh = JSON.stringify(strings(getTranslations('zh-CN'), 'zh'));
  assert.match(zh, /RainbowMuse/);
  // The model's own prompt calls it by the same name.
  assert.match(getTranslations('zh-CN').openskydive.duplexSceneInstructions, /RainbowMuse/);
  assert.match(getTranslations('en-US').openskydive.duplexSceneInstructions, /RainbowMuse/);
});

interface Allow { max: number; reason: string }
const allowlist: { files: Record<string, Allow> } = JSON.parse(readFileSync(path.join(root, 'tests/fixtures/brand-residue-allowlist.json'), 'utf8'));
const SCOPE = /^(web\/src|web\/index\.html|desktop|server|shared|cli|mcp|skills\/catalog\.json|templates|\.mcp\.json)/;
const SKIP = /(^|\/)(tests?|node_modules|dist|build\/icons)\/|\.test\.|\.md$|brand\.json$|\.(png|webp|svg|ico|icns|jpg|zip)$/;

function residue(): Record<string, string[]> {
  const files = execFileSync('git', ['ls-files'], { cwd: root, maxBuffer: 1 << 28 }).toString().split('\n').filter(Boolean);
  const found: Record<string, string[]> = {};
  for (const file of files) {
    if (!SCOPE.test(file) || SKIP.test(file) || !/\.(tsx?|jsx?|mjs|cjs|json|html|css|py|yml|nsh)$/.test(file)) continue;
    let block = false;
    readFileSync(path.join(root, file), 'utf8').split('\n').forEach((raw, i) => {
      const line = raw.trim();
      if (block) { if (line.includes('*/')) block = false; return; }
      if (line.startsWith('/*')) { if (!line.includes('*/')) block = true; return; }
      if (/^(\/\/|\*|#|\{\/\*)/.test(line) || /^import /.test(line)) return;
      // Internal wire names that no customer reads: HTTP headers.
      const text = raw.replace(/X-OpenTV-[A-Za-z-]+/g, '');
      if (OLD_WORDS.test(text) && !ABOUT_CREDIT.test(text)) (found[file] ??= []).push(`${i + 1}: ${line.slice(0, 120)}`);
    });
  }
  return found;
}

test('source scan: old brand words appear only where the allowlist says (and that list may not grow)', () => {
  const found = residue();
  const problems: string[] = [];
  for (const [file, lines] of Object.entries(found)) {
    const allowed = allowlist.files[file];
    if (!allowed) problems.push(`${file} has ${lines.length} old-brand line(s), not allowed:\n  ${lines.slice(0, 4).join('\n  ')}`);
    else if (lines.length > allowed.max) problems.push(`${file} has ${lines.length} old-brand lines, allowed ${allowed.max} (${allowed.reason}):\n  ${lines.join('\n  ')}`);
  }
  assert.deepEqual(problems, [], 'Use the product name from shared/brand.json (BRAND) or a neutral word; see docs/rainbow/BRAND_AUDIT.md');
  for (const [file, allowed] of Object.entries(allowlist.files)) {
    const count = found[file]?.length ?? 0;
    assert.ok(count >= allowed.max, `${file}: now ${count} line(s), allowlist says ${allowed.max}. Lower "max" in tests/fixtures/brand-residue-allowlist.json so the list only shrinks.`);
  }
});

test('Rainbow mode rewrites old brand names in real server messages before the customer reads them', () => withRainbowMode(() => {
  const samples = [
    'OpenDesign account is not signed in. 请先登录 OpenDesign 后再使用账户模型。',
    'OpenDesign is disabled. 请先在「设置 → 模型供应商」启用 OpenDesign。',
    'Sign in to OpenDesign GO first.',
    'Failed to load OpenDesign media models (HTTP 502).',
    'OpenDesign account changed. Check the account before running again.',
    'Click Sign In to authenticate via Vela.',
    'Invalid OpenTV story.',
    '当前已登录 OpenDesign 账号目录暂无支持该模式的模型，请切换模式或在设置中配置 BYOK 密钥。',
    'Model "x" is not available in the current OpenDesign workspace catalog. Switch workspaces.',
  ];
  for (const text of samples) {
    assert.doesNotMatch(rainbowizeAccountWording(text), OLD_BRAND, text);
    assert.doesNotMatch(formatUserError(text, 'zh-CN'), OLD_BRAND, text);
    assert.doesNotMatch(formatUserError(text, 'en-US'), OLD_BRAND, text);
  }
}));

test('text AI gateway errors are plain Chinese and carry no old brand (RAI-35 short-drama case)', () => withRainbowMode(() => {
  const loggedOut = new LinkError(401);
  assert.doesNotMatch(loggedOut.message, OLD_BRAND);
  assert.match(formatUserError(loggedOut.message, 'zh-CN'), /登录/);
  const notOpen = new LinkError(401, undefined, true);
  assert.equal(notOpen.message, TEXT_SERVICE_NOT_OPEN_MESSAGE);
  assert.doesNotMatch(notOpen.message, OLD_BRAND);
  assert.equal(formatUserError(notOpen.message, 'zh-CN'), '该功能内测期间暂未开放，请稍后再试');
  assert.doesNotMatch(new LinkError(503).message, OLD_BRAND);
}));

test('a signed-in Rainbow customer sending to the Agent is told the text feature is not open, not asked to sign in again', () => {
  withRainbowMode(() => {
    const error = textGatewayError();
    assert.equal(error.code, 'text_not_open');
    assert.doesNotMatch(error.message, OLD_BRAND);
  });
  // Official behavior (Rainbow mode off) is unchanged: asks for sign-in.
  assert.equal(textGatewayError().code, 'not_signed_in');
});
