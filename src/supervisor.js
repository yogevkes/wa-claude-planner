// Keeps one person's bot (src/index.js) running in the background and starts it again after a crash.
// Started hidden by src/launch.js (start-bot.bat):   node src/supervisor.js [--instance NAME]
// A normal exit of the bot (shutdown from the settings page or stop-bot.bat) ends it, and so does a full
// stop (stopped.flag). One per person: a second copy sees the lock taken and exits at once.
// The bot's console output goes to logs\console.log, so a crash on start is never invisible.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, INSTANCE, IS_DEFAULT, paths, loadConfig } from './config.js';
import { STOPPED_FLAG, lockPath, settingsPort, restartDelay, isUp, rotate, sleep } from './background.js';

const stopFlag = path.join(ROOT, STOPPED_FLAG);
const logFile = path.join(paths.logs, 'console.log');
const port = settingsPort(loadConfig(), IS_DEFAULT);

function note(text) {
  try {
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] [supervisor] ${text}\n`);
  } catch {
    /* logging is best-effort */
  }
}

function runBot() {
  rotate(logFile);
  const fd = fs.openSync(logFile, 'a');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js'), '--instance', INSTANCE], {
      cwd: ROOT,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    note(`started the bot (pid ${child.pid})`);
    child.on('error', (e) => {
      note(`could not start the bot: ${e.message}`);
      resolve(1);
    });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  }).finally(() => fs.closeSync(fd));
}

async function main() {
  for (;;) {
    if (fs.existsSync(stopFlag)) break;
    // another copy already runs this person's bot (e.g. the "start even without signing in" task)
    if (await isUp(port)) {
      await sleep(15000);
      continue;
    }
    const code = await runBot();
    note(`the bot exited with code ${code}`);
    const delay = restartDelay(code);
    if (delay === null) break;
    await sleep(delay);
  }
  process.exit(0);
}

function takeLock(onTaken) {
  const lock = net.createServer();
  const where = lockPath(INSTANCE);
  lock.once('error', (e) => {
    if (e.code !== 'EADDRINUSE' || process.platform === 'win32') process.exit(0); // another supervisor runs it
    // a socket file left by a supervisor that crashed (not Windows): reuse it if nobody answers
    const probe = net.connect(where);
    probe.once('connect', () => process.exit(0));
    probe.once('error', () => {
      fs.rmSync(where, { force: true });
      takeLock(onTaken);
    });
  });
  lock.listen(where, onTaken);
}

takeLock(() =>
  main().catch((e) => {
    note(`stopped: ${e.message}`);
    process.exit(1);
  }),
);
