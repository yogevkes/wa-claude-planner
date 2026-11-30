// Helpers for running the bot in the background with Node.js alone (src/supervisor.js, src/launch.js).
// node.exe is a well-known, signed program, so the bot keeps working even if an antivirus blocks the
// tray icon (windows\bin\WA-Claude-Planner.exe), which is only a remote control for it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** A full stop (tray menu / stop-bot.bat) leaves this file in the app folder; nothing restarts while it's there */
export const STOPPED_FLAG = 'stopped.flag';
/** The settings page asked for a restart (server.js EXIT_RESTART) */
export const EXIT_RESTART = 75;
/** WhatsApp logged out (source installs without the settings page): wait for a re-link */
export const EXIT_LOGGED_OUT = 2;

/** One supervisor per person: whoever holds this pipe (Windows) or socket runs that person's bot */
export function lockPath(instance, { platform = process.platform, tmp = os.tmpdir() } = {}) {
  const name = `wa-claude-planner-${instance.toLowerCase()}`;
  return platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(tmp, `${name}.sock`);
}

/** The settings page's port - the same rule as src/index.js */
export function settingsPort(cfg, isDefault, env = process.env) {
  return Number(env.WA_CLAUDE_PORT || cfg.uiPort || (isDefault ? 3777 : 0));
}

/**
 * How long to wait before starting the bot again after it exited with `code`;
 * null = don't (a normal exit: shutdown from the settings page or the tray, or WhatsApp logged out)
 */
export function restartDelay(code) {
  if (code === 0 || code === EXIT_LOGGED_OUT) return null;
  if (code === EXIT_RESTART) return 0;
  return 10000;
}

/** Is a settings server answering on this port? */
export async function isUp(port, timeoutMs = 3000) {
  if (!port) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch {
    return false;
  }
}

/** Keep a log file from growing forever: past `max` bytes it becomes <name>.old.log */
export function rotate(file, max = 5 * 1024 * 1024) {
  try {
    if (fs.statSync(file).size > max) fs.renameSync(file, file.replace(/\.log$/, '.old.log'));
  } catch {
    /* no file yet */
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
