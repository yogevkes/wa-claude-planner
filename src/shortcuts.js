// Desktop + Start-menu shortcuts for a copy that runs without the tray program (a "Code > Download ZIP"
// copy, or after an antivirus removed windows\bin\WA-Claude-Planner.exe). The tray program and the
// installer make their own shortcuts; without them there was no way back to the settings page except
// double-clicking start-bot.bat in the app folder.
// The shortcut starts start-bot.bat minimized: it starts the bot if it's off and opens the settings page.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ROOT, INSTALLED, IS_DEFAULT, DATA_DIR } from './config.js';

export const SHORTCUT_NAME = 'WA-Claude Planner';
/** Left in the data folder after the first automatic creation, so a shortcut the user deleted stays deleted */
export const SHORTCUTS_FLAG = path.join(DATA_DIR, 'shortcuts-created');

/** Only for the main user of a copy without the tray program, on Windows */
/** Same check as trayExe() in runtime.js; not imported from there so launch.js stays light */
const hasTray = () => fs.existsSync(path.join(ROOT, 'windows', 'bin', 'WA-Claude-Planner.exe'));

export function needsOwnShortcuts({ platform = process.platform, tray = hasTray(), installed = INSTALLED, isDefault = IS_DEFAULT } = {}) {
  return platform === 'win32' && !tray && !installed && isDefault;
}

/**
 * The PowerShell that writes both shortcuts. Paths come in environment variables (WA_BAT, WA_ROOT,
 * WA_ICON), so a folder name with spaces, quotes or Hebrew can't break the command line.
 * WindowStyle 7 = minimized: the console of start-bot.bat stays in the taskbar for a second instead of popping up.
 */
export function shortcutScript(name = SHORTCUT_NAME) {
  return [
    "$ErrorActionPreference = 'Stop'",
    '$ws = New-Object -ComObject WScript.Shell',
    "foreach ($dir in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {",
    '  if (-not $dir) { continue }',
    `  $l = $ws.CreateShortcut((Join-Path $dir '${name}.lnk'))`,
    '  $l.TargetPath = $env:WA_BAT',
    '  $l.WorkingDirectory = $env:WA_ROOT',
    '  if (Test-Path -LiteralPath $env:WA_ICON) { $l.IconLocation = $env:WA_ICON + \',0\' }',
    '  $l.WindowStyle = 7',
    "  $l.Description = 'Open the WA-Claude Planner settings page'",
    '  $l.Save()',
    '}',
  ].join('\n');
}

/** Create (or refresh) the Desktop and Start-menu shortcuts. Resolves when done, rejects with a readable error */
export function makeShortcuts({ root = ROOT, run = execFile } = {}) {
  if (process.platform !== 'win32') return Promise.reject(new Error('only available on Windows'));
  const env = {
    ...process.env,
    WA_BAT: path.join(root, 'start-bot.bat'),
    WA_ROOT: root,
    WA_ICON: path.join(root, 'assets', 'icon.ico'),
  };
  return new Promise((resolve, reject) => {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', shortcutScript()], { env, windowsHide: true, timeout: 30000 }, (err, _out, stderr) => {
      if (err) return reject(new Error(`יצירת קיצור הדרך נכשלה: ${String(stderr || err.message).trim().split('\n')[0]}`));
      try {
        fs.writeFileSync(SHORTCUTS_FLAG, `${new Date().toISOString()}\n`);
      } catch {
        /* only a reminder not to create them again */
      }
      resolve({ ok: true });
    });
  });
}

/** First start without the tray program (start-bot.bat): create the shortcuts once. Never throws */
export async function ensureShortcuts() {
  if (!needsOwnShortcuts() || fs.existsSync(SHORTCUTS_FLAG)) return false;
  try {
    await makeShortcuts();
    return true;
  } catch {
    return false;
  }
}
