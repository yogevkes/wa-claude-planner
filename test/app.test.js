import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-app-'));
process.env.WA_CLAUDE_DATA = path.join(tmp, 'data');
process.env.WA_CLAUDE_CONFIG = path.join(tmp, 'config.json');
process.env.WA_CLAUDE_HOME = tmp; // instances\ (other people) are created here

const { loadConfig, paths } = await import('../src/config.js');
const { Planner, classifyClaudeError } = await import('../src/runtime.js');
const { createServer, listen, tailLog, EXIT_RESTART } = await import('../src/server.js');
const { WhatsApp } = await import('../src/whatsapp.js');
const { GoogleSetupError } = await import('../src/calendar.js');

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

class FakeWA {
  constructor(o) {
    Object.assign(this, o);
    this.status = 'connecting';
    this.qr = null;
    this.subjects = { 'g1@g.us': 'קבוצה שלי עם עצמי', 'g2@g.us': 'המשפחה' };
    this.groupJid = o.cfg.groupJid || '';
    this.sent = [];
    this.watch = { entries: [] };
  }
  async connect() {
    this.qr = '2@fake-qr-payload';
    this.status = 'qr';
    this.onStatus?.('qr');
  }
  link() {
    this.qr = null;
    this.status = 'open';
    this.open = true;
    this.everOpened = true;
    this.me = { id: '972500000000@s.whatsapp.net', name: 'Yogi' };
  }
  waitOpen() {
    return new Promise(() => {});
  }
  async send(t) {
    this.sent.push(t);
  }
  async relink() {
    this.relinked = true;
  }
  async requestPairing(phone) {
    return `CODE-${phone}`;
  }
  async refreshGroups() {
    return this.subjects;
  }
  listChats({ q }) {
    return Object.entries(this.subjects)
      .filter(([, n]) => n.includes(q))
      .map(([jid, name]) => ({ jid, name, type: 'group' }));
  }
  async resolveGroup() {}
  close() {
    this.closed = true;
  }
}

function makePlanner({ googleOk = false, claude = async () => 'OK', googleError = null } = {}) {
  const cfg = { ...loadConfig(), debounceSec: 30 };
  let authorized = googleOk;
  let release;
  const planner = new Planner({
    cfg,
    log: quietLog,
    deps: {
      WhatsApp: FakeWA,
      runClaude: claude,
      makeCalendar: () => {
        if (googleError) throw googleError;
        if (!authorized) throw new GoogleSetupError('not_authorized', 'Google is not authorized yet');
        return {
          cfg,
          listWindow: async () => [],
          api: { calendarList: { list: async () => ({ data: { items: [{ id: 'primary', summary: 'Yogi', primary: true }] } }) } },
        };
      },
      startGoogleAuth: async () => ({
        url: 'https://accounts.google.com/o/oauth2/v2/auth?fake=1',
        done: new Promise((r) => (release = r)),
        cancel() {},
      }),
    },
  });
  return { planner, cfg, authorize: () => (authorized = true), approveGoogle: () => release({ calendars: [] }) };
}

async function serve(planner, exitCodes = []) {
  const port = 30000 + Math.floor(Math.random() * 20000);
  const server = createServer(planner, { port, exit: (c) => exitCodes.push(c) });
  await listen(server, port);
  const base = `http://127.0.0.1:${port}`;
  const api = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: method === 'GET' ? headers : { 'content-type': 'application/json', 'x-wa-planner': '1', ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { server, base, api, port };
}

test('setup flow: QR -> Google -> group -> complete, through the HTTP API', async () => {
  const { planner, authorize, approveGoogle } = makePlanner();
  await planner.start();
  const { server, api } = await serve(planner);
  try {
    let st = (await api('GET', '/api/status')).body;
    assert.equal(st.whatsapp.status, 'qr');
    assert.equal(st.google.state, 'not_authorized');
    assert.equal(st.setupComplete, false);

    const qr = (await api('GET', '/api/whatsapp/qr')).body;
    assert.match(qr.svg, /^<svg/);
    assert.equal((await api('POST', '/api/whatsapp/pair', { phone: '972501234567' })).body.code, 'CODE-972501234567');

    planner.wa.link();
    const { url } = (await api('POST', '/api/google/auth')).body;
    assert.match(url, /accounts\.google\.com/);
    authorize();
    approveGoogle();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(planner.google.state, 'ok');

    const chats = (await api('GET', '/api/chats?q=' + encodeURIComponent('עצמי'))).body.chats;
    assert.deepEqual(chats.map((c) => c.jid), ['g1@g.us']);

    st = (await api('PUT', '/api/config', { groupJid: 'g1@g.us', groupName: 'קבוצה שלי עם עצמי', watchChats: [{ name: 'המשפחה', jid: 'g2@g.us' }, '  ', 'אמא'] })).body;
    assert.equal(st.group.jid, 'g1@g.us');
    assert.equal(st.group.name, 'קבוצה שלי עם עצמי');
    assert.equal(st.claude.state, 'ok');
    assert.equal(st.setupComplete, true);
    // saved to config.json, applied to the running WhatsApp matcher, and empty entries dropped
    const saved = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
    assert.deepEqual(saved.watchChats, [{ name: 'המשפחה', jid: 'g2@g.us' }, 'אמא']);
    assert.equal(planner.wa.watch.match({ jids: ['g2@g.us'] }), 'המשפחה');
    assert.equal(planner.wa.groupJid, 'g1@g.us');

    await api('POST', '/api/test-message');
    assert.equal(planner.wa.sent.length, 1);
  } finally {
    server.close();
    await planner.stop();
  }
});

test('API refuses other hosts, cross-site posts and bad input', async () => {
  const { planner } = makePlanner();
  await planner.start();
  const { server, api, port } = await serve(planner);
  try {
    // DNS rebinding: a page on evil.example resolving to 127.0.0.1 sends Host: evil.example (fetch can't fake Host)
    const rebind = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/api/status', headers: { host: `evil.example:${port}` } }, (r) => resolve(r.statusCode)).on('error', reject);
    });
    assert.equal(rebind, 403);
    const noHeader = await fetch(`http://127.0.0.1:${port}/api/pause`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"paused":true}' });
    assert.equal(noHeader.status, 403); // a plain cross-site form/fetch can't add the custom header
    assert.equal((await api('POST', '/api/pause', { paused: true }, { origin: 'https://evil.example' })).status, 403);
    assert.equal(planner.paused, false);
    assert.equal((await api('PUT', '/api/config', { claudePath: 'C:\\evil.exe' })).status, 400); // not editable
    assert.equal((await api('PUT', '/api/config', { morningBrief: 'every morning' })).status, 400);
    assert.equal((await api('PUT', '/api/config', { scanQuietHours: [25, 7] })).status, 400);
    assert.equal((await api('PUT', '/api/config', { claudeModel: 'opus & calc.exe' })).status, 400);
    assert.equal((await api('PUT', '/api/config', { claudeModel: 'claude-sonnet-5-5', replyStyle: 'קצר ולעניין' })).status, 200);
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /WA-Claude Planner/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/..%2Fpackage.json`)).status, 404); // no path traversal
  } finally {
    server.close();
    await planner.stop();
  }
});

test('messages wait while Google is not connected or paused, then go through', async () => {
  const { planner, authorize } = makePlanner();
  await planner.start();
  planner.onWhatsAppMessage({ id: 'm1', ts: 1, text: 'פגישה מחר' });
  assert.equal(planner.queue.length, 1);
  authorize();
  await planner.initCalendar();
  assert.equal(planner.queue.length, 0);
  assert.equal(planner.processor.pending.length, 1);

  planner.setPaused(true);
  planner.onWhatsAppMessage({ id: 'm2', ts: 2, text: 'עוד אחת' });
  assert.equal(planner.queue.length, 1);
  planner.setPaused(false);
  assert.equal(planner.queue.length, 0);
  assert.equal(planner.processor.pending.length, 2);
  await planner.stop();
});

test('a watched person saved as a number is renamed once WhatsApp knows the name; renaming keeps the chat history', async () => {
  const { planner, cfg } = makePlanner();
  await planner.start();
  try {
    const jid = '972501111187@s.whatsapp.net';
    planner.updateConfig({ watchChats: [{ name: '+972 50-111-1187', jid, phone: '972501111187' }, { name: 'יולי', jid: '972502222222@s.whatsapp.net' }] });
    const chats = planner.inbox.data.chats;
    chats['+972 50-111-1187'].messages.push({ id: 'm1', text: 'תבדוק תוקף', ts: 1 });
    chats['+972 50-111-1187'].lastScannedTs = 5;
    // nothing known yet: stays as is
    planner.wa.knownName = () => '';
    assert.equal(planner.nameWatchedNumbers(), 0);
    // WhatsApp now knows her (address book or her own WhatsApp name)
    planner.wa.knownName = (j) => (j === jid ? 'רוני' : '');
    assert.equal(planner.nameWatchedNumbers(), 1);
    assert.deepEqual(cfg.watchChats.map((e) => e.name), ['רוני', 'יולי']);
    assert.equal(chats['+972 50-111-1187'], undefined);
    assert.equal(chats['רוני'].messages[0].id, 'm1');
    assert.equal(chats['רוני'].lastScannedTs, 5);
    // renamed by hand on the settings page (same jid): history moves along too
    planner.updateConfig({ watchChats: [{ name: 'אשתי', jid, phone: '972501111187' }, { name: 'יולי', jid: '972502222222@s.whatsapp.net' }] });
    assert.equal(chats['אשתי'].messages[0].id, 'm1');
    assert.equal(planner.nameWatchedNumbers(), 0); // a real name is never replaced
  } finally {
    await planner.stop();
  }
});

test('Claude check classifies the usual failures', async () => {
  assert.equal(classifyClaudeError('Claude CLI exited 1. stderr: The system cannot find the path specified.'), 'not_installed');
  assert.equal(classifyClaudeError("'claude' is not recognized as an internal or external command"), 'not_installed');
  assert.equal(classifyClaudeError('Claude error: Invalid API key · Please run /login'), 'not_logged_in');
  assert.equal(classifyClaudeError('Claude timed out after 120s'), 'error');
  const { planner } = makePlanner({ claude: async () => { throw new Error('Invalid API key · Please run /login'); } });
  assert.equal((await planner.checkClaude()).state, 'not_logged_in');
});

test('import copies config + data from an older installation and asks for a restart', async () => {
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-old-'));
  fs.mkdirSync(path.join(old, 'data', 'wa-auth'), { recursive: true });
  fs.writeFileSync(path.join(old, 'config.json'), JSON.stringify({ groupName: 'ישנה', claudePath: 'C:\\Users\\Yogi\\.local\\bin\\claude.exe' }));
  fs.writeFileSync(path.join(old, 'data', 'wa-auth', 'creds.json'), '{"me":1}');
  fs.writeFileSync(path.join(old, 'data', 'google-token.json'), '{"refresh_token":"x"}');
  const { planner } = makePlanner();
  await planner.start();
  const codes = [];
  const { server, api } = await serve(planner, codes);
  try {
    assert.equal((await api('POST', '/api/import', { path: path.join(os.tmpdir(), 'nope-' + Date.now()) })).status, 400);
    const r = await api('POST', '/api/import', { path: `"${old}"` });
    assert.equal(r.body.restarting, true);
    await new Promise((res) => setTimeout(res, 400));
    assert.deepEqual(codes, [EXIT_RESTART]);
    assert.equal(JSON.parse(fs.readFileSync(paths.config, 'utf8')).groupName, 'ישנה');
    assert.equal(fs.readFileSync(path.join(paths.waAuth, 'creds.json'), 'utf8'), '{"me":1}');
    assert.ok(fs.existsSync(paths.googleToken));
  } finally {
    server.close();
  }
});

test('chat picker search: groups + contacts, Hebrew, phone digits, one entry per person', () => {
  const wa = new WhatsApp({ cfg: { watchChats: [] }, state: { d: { processedIds: [], sentIds: [] } }, log: quietLog, onMessage() {} });
  wa.subjects = { 'a@g.us': 'המשפחה- קבוצה', 'b@g.us': 'ועד בית' };
  wa.contacts = { '972501111111@s.whatsapp.net': 'אמא', '123@lid': 'אמא', '972502222222@s.whatsapp.net': 'רוני', '999@lid': 'אורי', 'x@g.us': 'לא איש קשר' };
  wa.lidPn = { '999@lid': '972503333333@s.whatsapp.net' };
  const all = wa.listChats();
  assert.equal(all.filter((c) => c.name === 'אמא').length, 1);
  assert.equal(all.find((c) => c.name === 'אמא').jid, '972501111111@s.whatsapp.net');
  assert.equal(all.find((c) => c.name === 'אורי').phone, '972503333333');
  assert.ok(!all.some((c) => c.name === 'לא איש קשר'));
  assert.deepEqual(wa.listChats({ q: 'משפ' }).map((c) => c.jid), ['a@g.us']);
  assert.deepEqual(wa.listChats({ q: '2222' }).map((c) => c.name), ['רוני']);
  assert.ok(wa.listChats({ type: 'group' }).every((c) => c.type === 'group'));
  // names starting with the query come first
  wa.subjects['c@g.us'] = 'בית ספר';
  assert.equal(wa.listChats({ q: 'בית', type: 'group' })[0].name, 'בית ספר');
});

test('tailLog parses pino lines and tolerates junk', () => {
  const f = path.join(tmp, 'x.log');
  fs.writeFileSync(f, `${JSON.stringify({ level: 30, time: 1, msg: 'a' })}\nnot json\n${JSON.stringify({ level: 50, time: 2, msg: 'b', err: { message: 'boom' } })}\n`);
  const lines = tailLog(f, 2);
  assert.equal(lines.length, 2);
  assert.equal(lines[1].err, 'boom');
});

test('a network error from Google is retried; a missing authorization is not', async () => {
  const net = makePlanner({ googleError: new Error('getaddrinfo ENOTFOUND oauth2.googleapis.com') });
  await net.planner.start();
  assert.equal(net.planner.google.state, 'error');
  assert.ok(net.planner.googleTimer, 'retry scheduled');
  await net.planner.stop();
  const auth = makePlanner();
  await auth.planner.start();
  assert.equal(auth.planner.google.state, 'not_authorized');
  assert.equal(auth.planner.googleTimer, undefined);
  await auth.planner.stop();
});

test('setup stays complete during a short WhatsApp reconnect, and real Claude calls heal a failed check', async () => {
  let fail = true;
  const { planner } = makePlanner({ googleOk: true, claude: async () => { if (fail) throw new Error('Claude timed out after 120s'); return '{"reply":"ok"}'; } });
  await planner.start();
  await new Promise((r) => setTimeout(r, 10));
  planner.wa.link();
  planner.updateConfig({ groupJid: 'g1@g.us' });
  assert.equal(planner.claude.state, 'error');
  assert.equal(planner.status().setupComplete, false);
  fail = false;
  await planner.trackedClaude('x', planner.cfg);
  assert.equal(planner.claude.state, 'ok');
  assert.equal(planner.status().setupComplete, true);
  planner.wa.status = 'closed'; // reconnecting
  assert.equal(planner.status().setupComplete, true);
  planner.wa.status = 'qr'; // really unlinked
  assert.equal(planner.status().setupComplete, false);
  await planner.stop();
  assert.equal(planner.wa.closed, true);
});

test('add a person from the settings page: own folder, config and fixed settings-page port', async () => {
  const { planner } = makePlanner();
  const started = [];
  planner.startUser = (name, port, stopFirst = false) => (started.push({ name, port, stopFirst }), { name, url: `http://127.0.0.1:${port}`, opens: true });
  await planner.start();
  const { server, api } = await serve(planner);
  try {
    const r = await api('POST', '/api/users', { name: 'Roni' });
    assert.equal(r.status, 200);
    assert.equal(r.body.name, 'roni');
    const cfgFile = path.join(tmp, 'instances', 'roni', 'config.json');
    const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.ok(c.uiPort >= 3778 && c.uiPort < 3900);
    assert.deepEqual(c.watchChats, []);
    assert.match(c.claudeConfigDir, /\.claude-roni$/);
    assert.deepEqual(started, [{ name: 'roni', port: c.uiPort, stopFirst: false }]);

    assert.equal((await api('POST', '/api/users', { name: 'roni' })).status, 400); // already there
    assert.equal((await api('POST', '/api/users', { name: 'רוני' })).status, 400);
    assert.equal((await api('POST', '/api/users', { name: 'default' })).status, 400);
    assert.equal((await api('POST', '/api/users', { name: '../x' })).status, 400);

    // one added by an older version (no fixed port) gets a different port and is restarted on it
    fs.mkdirSync(path.join(tmp, 'instances', 'old'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'instances', 'old', 'config.json'), '{"groupName":"x"}');
    assert.equal((await api('POST', '/api/users/open', { name: 'old' })).status, 200);
    const old = JSON.parse(fs.readFileSync(path.join(tmp, 'instances', 'old', 'config.json'), 'utf8'));
    assert.equal(old.groupName, 'x');
    assert.ok(old.uiPort >= 3778 && old.uiPort !== c.uiPort);
    assert.deepEqual(started.at(-1), { name: 'old', port: old.uiPort, stopFirst: true });

    const users = (await api('GET', '/api/users')).body.users;
    assert.deepEqual(users.map((u) => [u.name, u.running]), [['old', false], ['roni', false]]);

    // disconnect and remove: folder gone, its own Claude login folder too, nobody else touched
    const homes = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = process.env.USERPROFILE = tmp; // os.homedir() -> tmp
    const claudeDir = path.join(tmp, '.claude-old');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'instances', 'old', 'config.json'), JSON.stringify({ uiPort: old.uiPort, claudeConfigDir: claudeDir }));
    const rm = await api('POST', '/api/users/remove', { name: 'old' });
    for (const [k, v] of Object.entries(homes)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    assert.equal(fs.existsSync(claudeDir), false);
    assert.equal(rm.status, 200);
    assert.deepEqual(rm.body, { name: 'old', whatsapp: false, google: false, bootTask: false });
    assert.equal(fs.existsSync(path.join(tmp, 'instances', 'old')), false);
    assert.ok(fs.existsSync(cfgFile));
    assert.equal((await api('POST', '/api/users/remove', { name: 'old' })).status, 400);
    assert.deepEqual((await api('GET', '/api/users')).body.users.map((u) => u.name), ['roni']);
  } finally {
    server.close();
    await planner.stop();
  }
});

test('import from a wrong folder leaves the running bot untouched', async () => {
  const { planner } = makePlanner({ googleOk: true });
  await planner.start();
  const crons = planner.crons.length;
  const { server, api } = await serve(planner);
  try {
    assert.ok(crons > 0);
    assert.equal((await api('POST', '/api/import', { path: os.tmpdir() })).status, 400);
    assert.equal(planner.crons.length, crons);
    assert.equal(planner.stopped, undefined);
  } finally {
    server.close();
    await planner.stop();
  }
});

test('no Windows launcher starts hidden PowerShell (antivirus heuristics flag it)', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const files = ['start-bot.bat', 'stop-bot.bat', 'windows/new-user.bat', 'installer/wa-claude-planner.iss', 'src/runtime.js'];
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    assert.doesNotMatch(text, /-WindowStyle['",\s]+Hidden/i, f);
    assert.doesNotMatch(text, /tray\.ps1|launcher\.ps1|stop-all\.ps1/i, f);
    if (!f.endsWith('.iss')) assert.doesNotMatch(text, /WA-Claude-Planner\.exe/i, f); // no tray program any more (the installer only stops an old one)
  }
});

test('"start even without signing in": the script opens in a visible window, and stop.ps1 stops the supervisor too', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const runtime = fs.readFileSync(path.join(root, 'src/runtime.js'), 'utf8');
  const fn = runtime.slice(runtime.indexOf('runAutostartScript(name'), runtime.indexOf('installBootTask() {'));
  // a hidden, detached PowerShell from Node never ran (no window, no permission prompt, nothing logged)
  assert.match(fn, /start "WA-Claude Planner" powershell\.exe/);
  assert.doesNotMatch(fn, /spawn\('powershell\.exe'/);
  assert.match(fn, /failed = true/); // the settings page says so when nothing ran
  const stop = fs.readFileSync(path.join(root, 'windows/stop.ps1'), 'utf8');
  assert.match(stop, /src\\\\\(index\|supervisor\)/); // otherwise the supervisor restarts the bot right after install-autostart stops it
});

test('background helpers: one lock per person, restart rules, settings port', async () => {
  const { lockPath, restartDelay, settingsPort, EXIT_RESTART } = await import('../src/background.js');
  assert.equal(lockPath('Roni', { platform: 'win32' }), '\\\\.\\pipe\\wa-claude-planner-roni');
  assert.equal(lockPath('default', { platform: 'linux', tmp: '/tmp' }), path.join('/tmp', 'wa-claude-planner-default.sock'));
  assert.equal(restartDelay(0), null); // shutdown from the settings page / stop-bot.bat: stay down
  assert.equal(restartDelay(2), null); // WhatsApp logged out
  assert.equal(restartDelay(EXIT_RESTART), 0);
  assert.equal(restartDelay(1), 10000); // crash
  assert.equal(settingsPort({}, true, {}), 3777);
  assert.equal(settingsPort({ uiPort: 3801 }, false, {}), 3801);
  assert.equal(settingsPort({ uiPort: 3801 }, false, { WA_CLAUDE_PORT: '4000' }), 4000);
});
