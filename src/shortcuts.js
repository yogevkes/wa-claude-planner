// Desktop + Start-menu shortcuts for a copy from a zip (the installer makes its own): the way back to
// the settings page, since there is no tray icon. The shortcut starts start-bot.bat minimized: it starts
// the bot if it's off and opens the settings page. The first run also adds one to the Windows Startup
// folder (start-bot.bat --background), so the bot starts when you sign in.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ROOT, INSTALLED, IS_DEFAULT, DATA_DIR } from './config.js';

export const SHORTCUT_NAME = 'WA-Claude Planner';
export const STOP_NAME = 'עצירה מלאה של WA-Claude Planner';
/** Left in the data folder after the first automatic creation, so a shortcut the user deleted stays deleted */
export const SHORTCUTS_FLAG = path.join(DATA_DIR, 'shortcuts-created-v2');

/** Only for the main user of a zip copy, on Windows */
export function needsOwnShortcuts({ platform = process.platform, installed = INSTALLED, isDefault = IS_DEFAULT } = {}) {
  return platform === 'win32' && !installed && isDefault;
}

/**
 * The PowerShell that writes both shortcuts. Paths come in environment variables (WA_BAT, WA_ROOT,
 * WA_ICON), so a folder name with spaces, quotes or Hebrew can't break the command line.
 * WindowStyle 7 = minimized: the console of start-bot.bat stays in the taskbar for a second instead of popping up.
 */
export function shortcutScript(name = SHORTCUT_NAME, { startup = false } = {}) {
  const desktop = "[Environment]::GetFolderPath('Desktop')";
  const programs = "[Environment]::GetFolderPath('Programs')";
  const entries = [
    `@(${desktop}, '${name}', $env:WA_BAT, '')`,
    `@(${programs}, '${name}', $env:WA_BAT, '')`,
    // full stop; replaces the one older versions pointed at the tray program
    `@(${programs}, '${STOP_NAME}', $env:WA_STOP, '')`,
  ];
  if (startup) entries.push(`@([Environment]::GetFolderPath('Startup'), '${name}', $env:WA_BAT, '--background')`);
  return [
    "$ErrorActionPreference = 'Stop'",
    '$ws = New-Object -ComObject WScript.Shell',
    `$items = @(${entries.join(', ')})`,
    'foreach ($i in $items) {',
    '  if (-not $i[0]) { continue }',
    "  $l = $ws.CreateShortcut((Join-Path $i[0] ($i[1] + '.lnk')))",
    '  $l.TargetPath = $i[2]',
    '  $l.Arguments = $i[3]',
    '  $l.WorkingDirectory = $env:WA_ROOT',
    "  if (Test-Path -LiteralPath $env:WA_ICON) { $l.IconLocation = $env:WA_ICON + ',0' }",
    // 7 = minimized (start-bot.bat only flashes in the taskbar); the full stop shows its result
    '  $l.WindowStyle = $(if ($i[2] -eq $env:WA_STOP) { 1 } else { 7 })',
    "  $l.Description = 'WA-Claude Planner'",
    '  $l.Save()',
    '}',
  ].join('\n');
}

/** Create (or refresh) the Desktop and Start-menu shortcuts. Resolves when done, rejects with a readable error */
export function makeShortcuts({ root = ROOT, run = execFile, startup = false } = {}) {
  if (process.platform !== 'win32') return Promise.reject(new Error('only available on Windows'));
  const env = {
    ...process.env,
    WA_BAT: path.join(root, 'start-bot.bat'),
    WA_STOP: path.join(root, 'stop-bot.bat'),
    WA_ROOT: root,
    WA_ICON: path.join(root, 'assets', 'icon.ico'),
  };
  return new Promise((resolve, reject) => {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', shortcutScript(SHORTCUT_NAME, { startup })], { env, windowsHide: true, timeout: 30000 }, (err, _out, stderr) => {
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

/** First start of a zip copy (start-bot.bat): create the shortcuts once. Never throws */
export async function ensureShortcuts() {
  if (!needsOwnShortcuts() || fs.existsSync(SHORTCUTS_FLAG)) return false;
  try {
    await makeShortcuts({ startup: true });
    return true;
  } catch {
    return false;
  }
}
