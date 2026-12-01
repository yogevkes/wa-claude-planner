import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-shortcuts-'));
process.env.WA_CLAUDE_DATA = tmp;
process.env.WA_CLAUDE_CONFIG = path.join(tmp, 'config.json');

const { needsOwnShortcuts, shortcutScript, SHORTCUT_NAME } = await import('../src/shortcuts.js');

test('own shortcuts only for the main user of a Windows zip copy', () => {
  const base = { platform: 'win32', installed: false, isDefault: true };
  assert.equal(needsOwnShortcuts(base), true);
  assert.equal(needsOwnShortcuts({ ...base, installed: true }), false);
  assert.equal(needsOwnShortcuts({ ...base, isDefault: false }), false);
  assert.equal(needsOwnShortcuts({ ...base, platform: 'linux' }), false);
});

test('shortcut script: Desktop + Start menu, minimized start-bot.bat, paths only from the environment', () => {
  const s = shortcutScript();
  assert.match(s, /GetFolderPath\('Desktop'\)/);
  assert.match(s, /GetFolderPath\('Programs'\)/);
  assert.match(s, /\$env:WA_BAT/);
  assert.match(s, /\$env:WA_STOP/);
  assert.match(s, /\$l\.TargetPath = \$i\[2\]/);
  assert.match(s, /\$l\.WindowStyle = .*else \{ 7 \}/);
  assert.ok(s.includes(`'${SHORTCUT_NAME}'`));
  assert.doesNotMatch(s, /[A-Z]:\\/); // no hard-coded folder in the command line
});

test('the first run also adds a Startup-folder shortcut that starts the bot in the background', () => {
  assert.doesNotMatch(shortcutScript(), /Startup/);
  const s = shortcutScript(SHORTCUT_NAME, { startup: true });
  assert.match(s, /GetFolderPath\('Startup'\), 'WA-Claude Planner', \$env:WA_BAT, '--background'/);
  assert.match(s, /\$l\.Arguments = \$i\[3\]/);
});
