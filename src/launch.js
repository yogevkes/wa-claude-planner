// Starts or stops the bot with Node.js alone (start-bot.bat, stop-bot.bat, the installer's shortcuts).
// There is no tray program: the bot runs under node.exe (src/supervisor.js), which antivirus programs
// know, and the settings page is the way to control it.
//   node src/launch.js [--instance NAME] [--open]   start the bot in the background (and open the settings page;
//                                                   a zip copy also gets Desktop / Start-menu / Startup shortcuts once)
//   node src/launch.js --stop-all                   full stop: every person, stays off after a restart
//   node src/launch.js --shutdown                   stop every person now, without turning automatic start off
//                                                   (the installer, before it replaces the files)
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { ROOT, INSTANCE, IS_DEFAULT, HOME, INSTANCES_DIR, NAME_RE, paths, loadConfig } from './config.js';
import { STOPPED_FLAG, settingsPort, isUp, sleep } from './background.js';
import { ensureShortcuts } from './shortcuts.js';

const args = process.argv.slice(2);
const stopFlag = path.join(ROOT, STOPPED_FLAG);

function openUrl(url) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/d', '/c', `start "" "${url}"`], { windowsHide: true, windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref();
  } else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
}

/** Settings ports of everyone on this PC: the main user + the people added on the settings page */
function allPorts() {
  const ports = new Set([3777]);
  if (Number(process.env.WA_CLAUDE_PORT)) ports.add(Number(process.env.WA_CLAUDE_PORT));
  const read = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      return {};
    }
  };
  const main = read(path.join(HOME, 'config.json'));
  if (Number(main.uiPort)) ports.add(Number(main.uiPort));
  let dirs = [];
  try {
    dirs = fs.readdirSync(INSTANCES_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && NAME_RE.test(d.name));
  } catch {
    /* nobody else */
  }
  for (const d of dirs) {
    const p = Number(read(path.join(INSTANCES_DIR, d.name, 'config.json')).uiPort);
    if (p) ports.add(p);
  }
  return [...ports];
}

const run = (file, a) => new Promise((resolve) => execFile(file, a, { windowsHide: true, timeout: 30000 }, (err, out) => resolve(err ? '' : String(out))));

async function stopAll({ remember = true } = {}) {
  // 1. remember the choice first, so nothing that restarts in the meantime (or after a reboot) comes back
  if (remember) fs.writeFileSync(stopFlag, `stopped ${new Date().toISOString()}\n`);
  // 2. the "start even without signing in" tasks
  if (process.platform === 'win32') {
    const list = await run('schtasks.exe', ['/query', '/fo', 'csv', '/nh']);
    for (const m of list.matchAll(/^"\\?(WA-Claude-Planner[A-Za-z0-9_-]*)"/gm)) await run('schtasks.exe', ['/end', '/tn', m[1]]);
  }
  // 3. ask every bot to shut down; it exits normally, so its supervisor ends too
  const ports = allPorts();
  await Promise.all(
    ports.map((p) =>
      fetch(`http://127.0.0.1:${p}/api/shutdown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wa-planner': '1' },
        body: '{}',
        signal: AbortSignal.timeout(10000),
      }).catch(() => {}),
    ),
  );
  for (let i = 0; i < 15; i++) {
    const up = await Promise.all(ports.map((p) => isUp(p, 1500)));
    if (!up.some(Boolean)) {
      await sleep(1500); // let the supervisors exit too, so the installer can replace node.exe
      if (remember) console.log('\nWA-Claude Planner stopped. It stays off after a restart too - start it again with start-bot.bat.\n');
      return 0;
    }
    await sleep(1000);
  }
  console.log('\nSome of WA-Claude Planner is still running. It will not start again after a restart, so restarting the computer stops it.\n');
  return 1;
}

async function start() {
  const open = args.includes('--open');
  // an explicit start turns automatic start back on after a full stop
  if (open) fs.rmSync(stopFlag, { force: true });
  else if (fs.existsSync(stopFlag)) return 0;
  const port = settingsPort(loadConfig(), IS_DEFAULT);
  if (!(await isUp(port))) {
    spawn(process.execPath, [path.join(ROOT, 'src', 'supervisor.js'), '--instance', INSTANCE], {
      cwd: ROOT,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    }).unref();
  }
  if (!open || !port) return 0;
  // no tray icon to get back to the settings page: a Desktop + Start-menu shortcut instead (once)
  const shortcuts = ensureShortcuts();
  for (let i = 0; i < 40; i++) {
    if (await isUp(port, 1500)) {
      openUrl(`http://127.0.0.1:${port}`);
      if (await shortcuts) console.log('\nA "WA-Claude Planner" shortcut was added to the Desktop and the Start menu - it opens the settings page.\n');
      return 0;
    }
    await sleep(500);
  }
  await shortcuts;
  console.log(`\nThe bot did not start. Details: ${path.join(paths.logs, 'console.log')}\n`);
  return 1;
}

process.exitCode = await (args.includes('--stop-all') ? stopAll() : args.includes('--shutdown') ? stopAll({ remember: false }) : start());
