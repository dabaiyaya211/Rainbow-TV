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
