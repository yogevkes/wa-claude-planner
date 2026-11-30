import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-shortcuts-'));
process.env.WA_CLAUDE_DATA = tmp;
process.env.WA_CLAUDE_CONFIG = path.join(tmp, 'config.json');

const { needsOwnShortcuts, shortcutScript, SHORTCUT_NAME } = await import('../src/shortcuts.js');

test('own shortcuts only for the main user of a Windows copy without the tray program', () => {
  const base = { platform: 'win32', tray: null, installed: false, isDefault: true };
  assert.equal(needsOwnShortcuts(base), true);
  assert.equal(needsOwnShortcuts({ ...base, tray: 'C:\\x\\WA-Claude-Planner.exe' }), false);
  assert.equal(needsOwnShortcuts({ ...base, installed: true }), false);
  assert.equal(needsOwnShortcuts({ ...base, isDefault: false }), false);
  assert.equal(needsOwnShortcuts({ ...base, platform: 'linux' }), false);
});

test('shortcut script: Desktop + Start menu, minimized start-bot.bat, paths only from the environment', () => {
  const s = shortcutScript();
  assert.match(s, /GetFolderPath\('Desktop'\)/);
  assert.match(s, /GetFolderPath\('Programs'\)/);
  assert.match(s, /\$l\.TargetPath = \$env:WA_BAT/);
  assert.match(s, /\$l\.WindowStyle = 7/);
  assert.ok(s.includes(`'${SHORTCUT_NAME}.lnk'`));
  assert.doesNotMatch(s, /[A-Z]:\\/); // no hard-coded folder in the command line
});
