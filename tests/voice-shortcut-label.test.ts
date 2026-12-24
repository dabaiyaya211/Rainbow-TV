// RAI-46: the voice assistant's key hint follows the computer: ⌥Space on Mac, Alt+Space on Linux,
// and no hint on Windows (Alt+Space is the system window menu there and the shortcut is not active).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getAltKeyLabel, voiceShortcutLabel } from '../web/src/utils/canvasInput.ts';

test('voice shortcut hint: Mac shows ⌥, Linux shows Alt, Windows shows nothing', () => {
  assert.equal(voiceShortcutLabel('darwin'), '⌥Space');
  assert.equal(voiceShortcutLabel('linux'), 'Alt+Space');
  assert.equal(voiceShortcutLabel('win32'), null);
  assert.equal(getAltKeyLabel('win32'), 'Alt');
});

test('voice shortcut hints: every wording has a version with and without the key, in both languages', async () => {
  const { shortcutHint } = await import('../web/src/utils/canvasInput.ts');
  const { voiceCompanionEn, voiceCompanionZh } = await import('../web/src/i18n/openskydive.ts');
  assert.equal(shortcutHint('⌥Space', 'Press {key}', 'Click'), 'Press ⌥Space');
  assert.equal(shortcutHint(null, 'Press {key}', 'Click'), 'Click');
  for (const copy of [voiceCompanionEn, voiceCompanionZh] as Array<Record<string, string>>) {
    for (const name of ['stoppedHint', 'speakHint', 'startTip', 'collapseTip', 'launcherHiddenHint', 'launcherCollapsedHint']) {
      assert.match(copy[name], /\{key\}/, name);
      assert.ok(copy[name + 'NoKey'] && !/\{key\}|Space|Alt|⌥/.test(copy[name + 'NoKey']), name + 'NoKey must not mention a key');
    }
  }
});
