// The running planner: WhatsApp + Google Calendar + Claude + schedules.
// Unlike the old one-shot startup, it stays up while setup is incomplete (so the settings
// page can show a QR, connect Google, pick chats) and applies config changes in place.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import cron from 'node-cron';
import { paths, saveConfigPatch, INSTANCE, ROOT, HOME, IS_DEFAULT, NAME_RE, INSTANCES_DIR, createInstance } from './config.js';
import { State } from './state.js';
import { Calendar, getAuthorizedClient, googleClientFile, parseOAuthClient } from './calendar.js';
import { askClaude, runClaudeCli, resolveClaudePath } from './claude.js';
import { Processor } from './processor.js';
import { WhatsApp } from './whatsapp.js';
import { Inbox } from './inbox.js';
import { makeWatchMatcher, looksLikeNumber } from './names.js';
import { localHour } from './time.js';
import { startGoogleAuth } from './googleAuth.js';
import { placeIdentity, phoneOf, OwnerLease, Ownership, takeoverMessage } from './owner.js';
import { needsOwnShortcuts } from './shortcuts.js';

export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/** Config keys the settings page may change (everything else stays file-only) */
export const EDITABLE_KEYS = [
  'groupName', 'groupJid', 'watchChats', 'userContext', 'timezone', 'calendarId',
  'morningBrief', 'eveningBrief', 'scanCron', 'scanQuietHours', 'defaultReminderMinutes',
  'claudeModel', 'replyStyle', 'scanDownloadMedia', 'onlyFromMe',
];

/** Claude models offered on the settings page; any other valid model name can still be set in config.json */
export const MODEL_RE = /^[A-Za-z0-9._[\]-]{1,80}$/;

const MAX_QUEUED = 200;

/** Map a Claude CLI failure to something the UI can act on */
export function classifyClaudeError(message) {
  const m = String(message || '');
  if (/cannot find the path|not recognized|ENOENT|Could not start Claude CLI|No such file|command not found/i.test(m)) return 'not_installed';
  if (/log ?in|login|api key|authenticat|unauthori[sz]ed|oauth|credentials/i.test(m)) return 'not_logged_in';
  return 'error';
}

export class Planner extends EventEmitter {
  /**
   * @param {object} o
   * @param {object} o.cfg  merged config (mutated in place on updates, so every component sees changes)
   * @param {object} o.log  pino logger
   * @param {object} [o.deps]  test seams: { WhatsApp, makeCalendar, runClaude, startGoogleAuth }
   */
  constructor({ cfg, log, deps = {} }) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.bootTask = { installed: null, checkedAt: 0, requestedAt: 0, busy: false };
    this.deps = {
      WhatsApp,
      makeCalendar: (c) => new Calendar(getAuthorizedClient(), c),
      runClaude: runClaudeCli,
      startGoogleAuth,
      ...deps,
    };
    this.state = deps.state || new State(paths.state);
    if (!this.state.d.lastSeenTs) {
      // First run: don't process old history, only what's written from now on
      this.state.d.lastSeenTs = Math.floor(Date.now() / 1000);
      this.state.save();
    }
    this.inbox = new Inbox(paths.inbox);
    this.processor = null;
    this.calendar = null;
    this.queue = []; // messages that arrived while paused / before Google was connected
    this.crons = [];
    this.google = { state: 'unknown', error: null };
    this.claude = { state: 'unknown', error: null, checkedAt: null, busy: false };
    this.googleFlow = null;
    this.startedAt = new Date();
    // Only one place (computer + folder) runs the bot for a WhatsApp account: see src/owner.js
    this.me = deps.place || placeIdentity({ dataDir: path.dirname(paths.state), folder: HOME });
    this.owner = new Ownership({
      me: this.me,
      state: this.state,
      log,
      onRetire: (by) => this.onRetired(by),
      onClaim: (previous, wasRetired) => this.onClaimed(previous, wasRetired),
    });
  }

  get paused() {
    return Boolean(this.state.d.paused);
  }

  async start() {
    this.cleanMedia();
    this.wa = new this.deps.WhatsApp({
      cfg: this.cfg,
      state: this.state,
      log: this.log,
      inbox: this.inbox,
      onMessage: (m) => this.onWhatsAppMessage(m),
      onStatus: (s) => {
        if (s === 'open') {
          this.syncOwner();
          setTimeout(() => this.nameWatchedNumbers(), 3000).unref?.();
        }
        this.emit('change', { whatsapp: s });
      },
      onLoggedOut: () => this.wa.relink().catch((e) => this.log.error({ err: e }, 'relink failed')),
      onReplaced: () => this.owner.check({ force: true }),
      onContacts: () => {
        clearTimeout(this.watchNamesTimer);
        this.watchNamesTimer = setTimeout(() => this.nameWatchedNumbers(), 5000);
        this.watchNamesTimer.unref?.();
      },
    });
    const by = this.owner.retired;
    // retired here earlier: don't connect to WhatsApp (that would kick the place that runs the bot now)
    if (by) this.log.warn(by, 'the bot runs on another computer or folder - staying off here until it is moved back');
    else await this.wa.connect();
    await this.initCalendar();
    this.schedule();
    // notice soon when another place takes over, even with no messages coming in
    this.ownerTimer = setInterval(() => this.owner.check(), Math.max(1, Number(this.cfg.ownerCheckMin) || 2) * 60000);
    this.ownerTimer.unref?.();
    this.checkClaude().catch(() => {});

    // After startup, give WhatsApp a few minutes to deliver what arrived while the PC was off, then scan
    this.wa
      .waitOpen(10 * 60000)
      .then(() => setTimeout(() => this.hasWatchChats() && this.run((p) => p.scan()), 3 * 60000).unref?.())
      .catch(() => {});
    // Computer was off/asleep at brief time? send the morning brief late (until lateMorningBriefUntilHour)
    this.wa
      .waitOpen(10 * 60000)
      .then(() => {
        const morningHour = Number(String(this.cfg.morningBrief || '').split(/\s+/)[1]);
        const h = localHour(new Date(), this.cfg.timezone);
        if (Number.isFinite(morningHour) && h >= morningHour && h < (this.cfg.lateMorningBriefUntilHour ?? 12)) {
          setTimeout(() => this.run((p) => p.brief('morning')), 30000).unref?.();
        }
      })
      .catch(() => {});
    this.log.info(`wa-claude planner started (instance: ${INSTANCE}, v${VERSION})`);
  }

  cleanMedia() {
    for (const f of fs.readdirSync(paths.media)) {
      const p = path.join(paths.media, f);
      if (Date.now() - fs.statSync(p).mtimeMs > 7 * 86400000) fs.rmSync(p, { force: true });
    }
  }

  // ---------------- Google Calendar ----------------
  async initCalendar() {
    try {
      const calendar = this.deps.makeCalendar(this.cfg);
      await calendar.listWindow(0, 1); // fail fast if auth is broken
      this.calendar = calendar;
      this.google = { state: 'ok', error: null };
      this.googleRetry = 0;
      await this.syncOwner(); // before anything is answered: is this the place that runs the bot?
      this.makeProcessor();
    } catch (e) {
      this.calendar = null;
      this.google = { state: e.code || (/invalid_grant|unauthori[sz]ed|401/i.test(e.message) ? 'not_authorized' : 'error'), error: e.message };
      this.log.error(`Google Calendar: ${e.message}`);
      // A network problem (e.g. no internet right after boot) fixes itself: try again with backoff.
      // Missing client / authorization needs the user, so no retry for those.
      if (this.google.state === 'error' && !this.stopped) {
        this.googleRetry = Math.min((this.googleRetry || 30) * 2, 600);
        clearTimeout(this.googleTimer);
        this.googleTimer = setTimeout(() => this.initCalendar(), this.googleRetry * 1000);
      }
    }
    this.emit('change', { google: this.google.state });
    return this.google;
  }

  // ---------------- one place runs the bot ----------------
  /** Once Google is connected and the WhatsApp number is known: find out whether this place runs the bot */
  syncOwner() {
    // WhatsApp connecting and Google connecting can both trigger this at once: one check at a time
    this.ownerSync ||= this.doSyncOwner().finally(() => (this.ownerSync = null));
    return this.ownerSync;
  }

  async doSyncOwner() {
    if (!this.calendar?.api?.events) return;
    const phone = phoneOf(this.wa?.me?.id) || this.state.d.ownerPhone || '';
    if (!phone || this.owner.lease?.phone === phone) return;
    if (this.state.d.ownerPhone !== phone) {
      this.state.d.ownerPhone = phone;
      this.state.save();
    }
    try {
      await this.owner.sync(new OwnerLease({ api: this.calendar.api, phone, me: this.me }));
    } catch (e) {
      this.log.warn({ err: e }, 'could not check which computer runs the bot');
    }
    this.emit('change', { owner: this.owner.retired ? 'retired' : 'active' });
  }

  /** Another place runs the bot now: stop answering here (the WhatsApp link itself stays valid) */
  onRetired(by) {
    this.queue.length = 0;
    this.wa?.close?.();
    this.emit('change', { owner: 'retired', by });
  }

  /** This place runs the bot (again): reconnect if it was retired, and say so in the group */
  async onClaimed(previous, wasRetired) {
    if (wasRetired && this.wa && !this.wa.open && !this.stopped) {
      this.wa.connect().catch((e) => this.log.error({ err: e }, 'WhatsApp connect failed'));
    }
    const text = takeoverMessage(previous, this.me);
    if (text && this.wa) {
      this.wa
        .waitOpen(10 * 60000)
        .then(() => this.wa.send(text))
        .catch((e) => this.log.warn({ err: e }, 'could not announce the move'));
    }
    this.emit('change', { owner: 'active' });
  }

  /** Settings page > "run the bot here": this place takes over from the other one */
  async takeOver() {
    await this.owner.takeOver();
    return this.status();
  }

  /** Begin the browser consent flow; returns the URL to open */
  async beginGoogleAuth() {
    this.googleFlow?.cancel?.();
    const flow = await this.deps.startGoogleAuth();
    this.googleFlow = flow;
    flow.done
      .then(async ({ calendars }) => {
        this.calendars = calendars;
        this.log.info('Google Calendar connected');
        await this.initCalendar();
      })
      .catch((e) => {
        if (e.message !== 'cancelled') {
          this.google = { state: 'error', error: e.message };
          this.emit('change', { google: 'error' });
        }
      });
    return flow.url;
  }

  /** Save an uploaded OAuth client JSON as this instance's own Google client */
  saveGoogleClient(json) {
    parseOAuthClient(json); // throws a readable error if it's the wrong kind of JSON
    fs.writeFileSync(paths.googleCreds, typeof json === 'string' ? json : JSON.stringify(json, null, 2));
    this.google = { state: 'not_authorized', error: null };
    this.emit('change', { google: this.google.state });
  }

  async listCalendars() {
    if (!this.calendar) return [];
    const res = await this.calendar.api.calendarList.list();
    return (res.data.items || []).map((c) => ({ id: c.id, summary: c.summary, primary: Boolean(c.primary) }));
  }

  // ---------------- message flow ----------------
  makeProcessor() {
    if (this.processor) return;
    this.processor = new Processor({
      cfg: this.cfg,
      state: this.state,
      calendar: this.calendar,
      log: this.log,
      inbox: this.inbox,
      guard: () => this.owner.check(),
      place: this.me,
      send: (text) => this.wa.send(text),
      ask: (prompt) => askClaude(prompt, this.cfg, (p, c, o) => this.trackedClaude(p, c, o), this.log),
    });
    this.drainQueue();
  }

  /** Real Claude calls also keep the Claude status current (so a failed startup check heals itself) */
  async trackedClaude(prompt, cfg, opts) {
    try {
      const out = await this.deps.runClaude(prompt, cfg, opts);
      if (this.claude.state !== 'ok') {
        this.claude = { ...this.claude, state: 'ok', error: null, checkedAt: Date.now() };
        this.emit('change', { claude: 'ok' });
      }
      return out;
    } catch (e) {
      const kind = classifyClaudeError(e.message);
      if (kind !== 'error' && this.claude.state !== kind) {
        this.claude = { ...this.claude, state: kind, error: e.message.slice(0, 400), checkedAt: Date.now() };
        this.emit('change', { claude: kind });
      }
      throw e;
    }
  }

  onWhatsAppMessage(m) {
    if (this.owner.retired) return; // another place answers
    if (!this.processor || this.paused) {
      this.queue.push(m);
      if (this.queue.length > MAX_QUEUED) this.queue.shift();
      this.log.info({ queued: this.queue.length }, this.paused ? 'paused - message queued' : 'not ready yet - message queued');
      return;
    }
    this.processor.enqueue(m);
  }

  drainQueue() {
    if (!this.processor || this.paused || this.owner.retired) return;
    for (const m of this.queue.splice(0)) this.processor.enqueue(m);
  }

  /** Run a processor job unless paused / not ready */
  run(job) {
    if (!this.processor || this.paused || this.owner.retired) return undefined;
    return this.processor.run(() => job(this.processor));
  }

  setPaused(paused) {
    this.state.d.paused = Boolean(paused);
    this.state.save();
    this.log.info(paused ? 'paused from the settings page' : 'resumed');
    if (!paused) this.drainQueue();
    this.emit('change', { paused: this.paused });
  }

  hasWatchChats() {
    return (this.cfg.watchChats || []).length > 0;
  }

  // ---------------- schedules ----------------
  schedule() {
    for (const t of this.crons.splice(0)) t.stop();
    const tz = this.cfg.timezone;
    const add = (expr, job) => {
      if (!expr) return;
      if (!cron.validate(expr)) return this.log.warn({ expr }, 'invalid cron expression - skipped');
      this.crons.push(cron.schedule(expr, job, { timezone: tz, noOverlap: true }));
    };
    add(this.cfg.morningBrief, () => this.run((p) => p.brief('morning')));
    add(this.cfg.eveningBrief, () => this.run((p) => p.brief('evening')));
    add(this.cfg.scanCron, () => this.hasWatchChats() && this.run((p) => p.scan()));
  }

  // ---------------- config ----------------
  /** Validate + save a config patch from the UI and apply it without restarting */
  /**
   * A watched person saved under their number (picked before WhatsApp sent their name): rename
   * them once WhatsApp knows a real name (address book or the name they chose in WhatsApp).
   * @returns {number} how many were renamed
   */
  nameWatchedNumbers() {
    if (!this.wa) return 0;
    let renamed = 0;
    const next = (this.cfg.watchChats || []).map((e) => {
      if (typeof e !== 'object' || !looksLikeNumber(e.name)) return e;
      const digits = String(e.phone || '').replace(/\D/g, '') || (e.jid?.endsWith('@s.whatsapp.net') ? e.jid.split('@')[0].split(':')[0] : '');
      const name = (e.jid && this.wa.knownName(e.jid)) || (digits && this.wa.knownName(`${digits}@s.whatsapp.net`));
      if (!name) return e;
      renamed++;
      return { ...e, name };
    });
    if (renamed) {
      this.updateConfig({ watchChats: next });
      this.log.info({ renamed }, 'watched chats renamed from their number to their name');
      this.emit('change', { config: true });
    }
    return renamed;
  }

  updateConfig(patch) {
    const clean = {};
    for (const [k, v] of Object.entries(patch || {})) {
      if (!EDITABLE_KEYS.includes(k)) throw new Error(`setting "${k}" can't be changed here`);
      clean[k] = v;
    }
    if ('watchChats' in clean) {
      if (!Array.isArray(clean.watchChats)) throw new Error('watchChats must be a list');
      clean.watchChats = clean.watchChats
        .map((e) => (typeof e === 'string' ? e.trim() : { name: String(e?.name || '').trim(), ...(e.jid ? { jid: e.jid } : {}), ...(e.phone ? { phone: String(e.phone) } : {}) }))
        .filter((e) => (typeof e === 'string' ? e : e.name));
    }
    // the model name ends up on the Claude command line: plain model names only
    if ('claudeModel' in clean && !(typeof clean.claudeModel === 'string' && MODEL_RE.test(clean.claudeModel))) {
      throw new Error('invalid model name');
    }
    for (const k of ['userContext', 'replyStyle']) {
      if (k in clean && (typeof clean[k] !== 'string' || clean[k].length > 3000)) throw new Error(`${k} must be text of up to 3000 characters`);
    }
    for (const k of ['morningBrief', 'eveningBrief', 'scanCron']) {
      if (clean[k] && !cron.validate(clean[k])) throw new Error(`"${clean[k]}" is not a valid schedule`);
    }
    if ('scanQuietHours' in clean) {
      const q = clean.scanQuietHours;
      if (!(Array.isArray(q) && (q.length === 0 || (q.length === 2 && q.every((h) => Number.isInteger(h) && h >= 0 && h <= 23))))) {
        throw new Error('scanQuietHours must be [fromHour, toHour]');
      }
    }
    const before = makeWatchMatcher(this.cfg.watchChats || []);
    saveConfigPatch(clean);
    Object.assign(this.cfg, clean);

    if ('watchChats' in clean && this.wa) {
      this.wa.watch = makeWatchMatcher(this.cfg.watchChats);
      // Newly watched chats start "now": older messages are context, not news
      const now = Math.floor(Date.now() / 1000);
      const chats = this.inbox.data.chats;
      for (const e of this.wa.watch.entries) {
        if (before.entries.some((b) => b.name === e.name)) continue;
        // the same chat under a new name (renamed): keep its messages and scan position
        const old = e.jid && before.entries.find((b) => b.jid === e.jid && b.name !== e.name);
        if (old && chats[old.name] && !this.wa.watch.entries.some((x) => x.name === old.name)) {
          chats[e.name] = { ...chats[old.name], name: e.name };
          delete chats[old.name];
          continue;
        }
        this.inbox.chat(e.name).lastScannedTs = now;
      }
      this.inbox.save();
    }
    if (('groupJid' in clean || 'groupName' in clean) && this.wa) {
      this.wa.groupJid = this.cfg.groupJid || '';
      this.state.d.groupJid = this.wa.groupJid;
      this.state.save();
      if (!this.wa.groupJid && this.wa.open) this.wa.resolveGroup().catch(() => {});
    }
    if (this.calendar && ('calendarId' in clean || 'timezone' in clean)) {
      this.calendar.id = this.cfg.calendarId || 'primary';
      this.calendar.tz = this.cfg.timezone;
    }
    if (['morningBrief', 'eveningBrief', 'scanCron', 'timezone'].some((k) => k in clean)) this.schedule();
    this.log.info({ keys: Object.keys(clean) }, 'settings updated');
    this.emit('change', { config: Object.keys(clean) });
    return this.cfg;
  }

  // ---------------- Claude Code ----------------
  claudeExe() {
    return resolveClaudePath(this.cfg.claudePath);
  }

  async checkClaude() {
    if (this.claude.busy) return this.claude;
    this.claude = { ...this.claude, busy: true };
    try {
      const out = await this.deps.runClaude('Reply with the single word OK.', { ...this.cfg, claudeModel: 'haiku', claudeTimeoutSec: 120 });
      this.claude = { state: 'ok', error: null, checkedAt: Date.now(), busy: false, reply: String(out).slice(0, 40) };
    } catch (e) {
      this.claude = { state: classifyClaudeError(e.message), error: e.message.slice(0, 400), checkedAt: Date.now(), busy: false };
      // e.g. a timeout while offline: check again later (not-installed / not-logged-in wait for the user)
      if (this.claude.state === 'error' && !this.stopped) {
        clearTimeout(this.claudeTimer);
        this.claudeTimer = setTimeout(() => this.checkClaude().catch(() => {}), 5 * 60000);
      }
    }
    this.emit('change', { claude: this.claude.state });
    return this.claude;
  }

  /**
   * Install Claude Code with the official installer (Windows, per user, no admin).
   * windows\install-claude.ps1 saves the installer to a file and runs it, instead of
   * piping the download into Invoke-Expression, which antivirus heuristics flag.
   */
  installClaude() {
    if (process.platform !== 'win32') throw new Error('automatic install is only available on Windows');
    if (this.claude.installing) return;
    this.claude = { ...this.claude, installing: true, installLog: '' };
    const script = path.join(ROOT, 'windows', 'install-claude.ps1');
    const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true });
    const add = (d) => {
      this.claude.installLog = (this.claude.installLog + d.toString()).slice(-4000);
    };
    p.stdout.on('data', add);
    p.stderr.on('data', add);
    p.on('close', (code) => {
      this.claude.installing = false;
      this.log.info({ code }, 'Claude Code installer finished');
      this.checkClaude().catch(() => {});
    });
    p.on('error', (e) => {
      this.claude.installing = false;
      add(String(e.message));
    });
  }

  /** Open a console window where the user logs in to Claude Code (needs a signed-in desktop session) */
  openClaudeLogin() {
    if (process.platform !== 'win32') throw new Error('only available on Windows');
    const env = this.cfg.claudeConfigDir ? { ...process.env, CLAUDE_CONFIG_DIR: this.cfg.claudeConfigDir } : process.env;
    spawn('cmd.exe', ['/c', 'start', 'Claude Code login', 'cmd', '/k', this.claudeExe()], { env, detached: true, stdio: 'ignore' }).unref();
  }

  /**
   * Register / remove the Task Scheduler task that starts the app at boot, even when nobody signs in
   * (survives Windows Update restarts). The scripts ask for admin approval themselves (UAC) and
   * report in message boxes; their output goes to logs\autostart.log.
   */
  runAutostartScript(name, extraArgs = []) {
    if (process.platform !== 'win32') throw new Error('only available on Windows');
    // Started by the boot task itself (no signed-in desktop): a permission prompt can't be shown from here
    if (!process.env.SESSIONNAME) {
      throw new Error('הבוט רץ עכשיו ברקע בלי חלונות (ההפעלה בעליית המחשב), אז אי אפשר להציג ממנו חלון אישור. מפעילים את WA-Claude Planner מתפריט התחל ומנסים שוב.');
    }
    const logFile = path.join(paths.logs, 'autostart.log');
    fs.appendFileSync(logFile, `\n[${new Date().toISOString()}] ${name} requested from the settings page\n`);
    const sizeAtRequest = fs.statSync(logFile).size;
    // Opened the way a double-click opens a script: in its own visible console window (`start`).
    // A hidden, detached PowerShell started from Node was stopped silently (antivirus heuristics flag
    // hidden PowerShell; a DETACHED_PROCESS PowerShell has no console at all), so nothing ran and no
    // permission prompt ever appeared. The script writes to autostart.log itself.
    const script = path.join(ROOT, 'windows', name);
    const extra = [INSTANCE, ...extraArgs].map((a, i) => (i === 0 ? `-Instance ${a}` : a)).join(' ');
    const child = spawn('cmd.exe', ['/d', '/c', `start "WA-Claude Planner" powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${script}" ${extra}`], {
      cwd: ROOT,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: 'ignore',
    });
    child.on('error', (e) => this.log.error({ err: e }, `${name} could not start`));
    this.bootTask.requestedAt = Date.now();
    this.bootTask.failed = false;
    this.log.info(`${name}: waiting for the administrator approval`);
    // install-autostart.ps1 logs its first line right away; nothing after 20s = it never ran
    if (name === 'install-autostart.ps1') {
      setTimeout(() => {
        let size = 0;
        try {
          size = fs.statSync(logFile).size;
        } catch {
          /* no log = it didn't run */
        }
        if (size > sizeAtRequest) return;
        this.bootTask.requestedAt = 0;
        this.bootTask.failed = true;
        this.log.warn(`${name} did not start (blocked by an antivirus?) - windows\\install-autostart.bat can be run by hand`);
        this.emit('change', { bootTask: this.bootTask.installed });
      }, 20000).unref();
    }
  }

  /** Explorer window with windows\install-autostart.bat selected - the manual way when the button is blocked */
  showAutostartBat() {
    if (process.platform !== 'win32') throw new Error('only available on Windows');
    spawn('explorer.exe', [`/select,"${path.join(ROOT, 'windows', 'install-autostart.bat')}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref();
    return { ok: true };
  }

  installBootTask() {
    this.runAutostartScript('install-autostart.ps1', ['-Mode', 'Startup']);
  }

  removeBootTask() {
    this.runAutostartScript('uninstall-autostart.ps1', ['-KeepRunning']);
  }

  bootTaskName() {
    return INSTANCE.toLowerCase() === 'default' ? 'WA-Claude-Planner' : `WA-Claude-Planner-${INSTANCE}`;
  }

  /** Is the autostart task registered? Checked in the background (reading it needs no admin rights) */
  refreshBootTask() {
    const b = this.bootTask;
    if (process.platform !== 'win32' || b.busy) return;
    const pending = Date.now() - b.requestedAt < 3 * 60000;
    if (Date.now() - b.checkedAt < (pending ? 3000 : 60000)) return;
    b.busy = true;
    execFile('schtasks.exe', ['/query', '/tn', this.bootTaskName()], { windowsHide: true, timeout: 15000 }, (err) => {
      b.busy = false;
      b.checkedAt = Date.now();
      const installed = !err;
      if (installed !== b.installed) {
        if (b.installed !== null) b.requestedAt = 0; // the approval went through (installed or removed)
        b.installed = installed;
        this.emit('change', { bootTask: installed });
      }
    });
  }

  // ---------------- other people on this PC (instances) ----------------
  /** @returns {{name: string, port: number, file: string}[]} */
  instanceConfigs() {
    if (!fs.existsSync(INSTANCES_DIR)) return [];
    const out = [];
    for (const d of fs.readdirSync(INSTANCES_DIR, { withFileTypes: true })) {
      if (!d.isDirectory() || !NAME_RE.test(d.name)) continue;
      const file = path.join(INSTANCES_DIR, d.name, 'config.json');
      try {
        const c = JSON.parse(fs.readFileSync(file, 'utf8'));
        out.push({ name: d.name, port: Number(c.uiPort) || 0, file });
      } catch {
        /* not an instance folder */
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The people added on this PC, and whether their bot is running (asks each one's settings server) */
  async listUsers() {
    if (!IS_DEFAULT) return [];
    return Promise.all(
      this.instanceConfigs().map(async ({ name, port }) => {
        const u = { name, port, running: false, setupComplete: false, account: '' };
        if (!port) return u;
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(1500) });
          const s = await r.json();
          if (String(s.instance).toLowerCase() === name.toLowerCase()) {
            Object.assign(u, { running: true, setupComplete: Boolean(s.setupComplete), account: s.whatsapp?.me?.name || '' });
          }
        } catch {
          /* not running */
        }
        return u;
      }),
    );
  }

  async freePort(taken) {
    const isFree = (p) =>
      new Promise((resolve) => {
        const s = net.createServer();
        s.once('error', () => resolve(false));
        s.once('listening', () => s.close(() => resolve(true)));
        s.listen(p, '127.0.0.1');
      });
    for (let p = 3778; p < 3900; p++) if (!taken.has(p) && (await isFree(p))) return p;
    throw new Error('no free port for the settings page');
  }

  takenPorts() {
    return new Set([3777, Number(this.cfg.uiPort) || 0, ...this.instanceConfigs().map((u) => u.port)]);
  }

  /** Settings page > add a person: create their folder + config and start their bot (its own wizard opens) */
  async addUser(rawName) {
    if (!IS_DEFAULT) throw new Error('מוסיפים אנשים מדף ההגדרות של המשתמש הראשי');
    const name = String(rawName || '').trim().toLowerCase();
    if (!NAME_RE.test(name) || name === 'default') throw new Error('שם לא תקין: רק אותיות באנגלית, ספרות, - או _ (עד 32 תווים)');
    if (this.instanceConfigs().some((u) => u.name.toLowerCase() === name)) throw new Error(`כבר יש משתמש בשם ${name}`);
    const port = await this.freePort(this.takenPorts());
    createInstance(name, port);
    this.log.info({ name, port }, 'added a person');
    return this.startUser(name, port);
  }

  /** Start (if needed) another person's bot and open their settings page */
  async openUser(rawName) {
    if (!IS_DEFAULT) throw new Error('only from the main user');
    const u = this.instanceConfigs().find((x) => x.name.toLowerCase() === String(rawName || '').toLowerCase());
    if (!u) throw new Error('המשתמש לא נמצא');
    if (u.port) return this.startUser(u.name, u.port);
    // added by an older version (random port): give it a fixed one, then restart it on that port
    const port = await this.freePort(this.takenPorts());
    const c = JSON.parse(fs.readFileSync(u.file, 'utf8'));
    fs.writeFileSync(u.file, JSON.stringify({ ...c, uiPort: port }, null, 2), 'utf8');
    return this.startUser(u.name, port, true);
  }

  /**
   * This bot is being removed (main user's settings page > disconnect and remove): unlink WhatsApp,
   * revoke the Google Calendar permission, and stop. The main user's server then deletes the folder.
   */
  async leave() {
    const whatsapp = (await this.wa?.logout?.()) || false;
    let google = false;
    try {
      if (fs.existsSync(paths.googleToken)) {
        await getAuthorizedClient().revokeCredentials();
        google = true;
      }
    } catch (e) {
      this.log.warn({ err: e }, 'could not revoke the Google permission');
    }
    this.log.info({ whatsapp, google }, 'leaving: disconnected');
    await this.stop();
    return { whatsapp, google };
  }

  /** Disconnect another person's bot (WhatsApp, Google, Claude login on this PC) and delete their folder */
  async removeUser(rawName) {
    if (!IS_DEFAULT) throw new Error('only from the main user');
    const u = this.instanceConfigs().find((x) => x.name.toLowerCase() === String(rawName || '').toLowerCase());
    if (!u) throw new Error('המשתמש לא נמצא');
    let cfg = {};
    try {
      cfg = JSON.parse(fs.readFileSync(u.file, 'utf8'));
    } catch {
      /* removing anyway */
    }
    // 1. while it still runs: unlink its WhatsApp + revoke Google (needs its connection)
    let left = null;
    if (u.port) {
      try {
        const r = await fetch(`http://127.0.0.1:${u.port}/api/leave`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wa-planner': '1' },
          body: '{}',
          signal: AbortSignal.timeout(20000),
        });
        if (r.ok) left = await r.json();
      } catch {
        /* not running */
      }
    }
    // 2. it shut down by itself above (its supervisor ends with it); only one that didn't answer is stopped
    //    here. Then remove a boot task if there is one (that asks for admin approval)
    let bootTask = false;
    if (process.platform === 'win32') {
      if (!left) await this.stopInstance(u.name);
      const taskName = `WA-Claude-Planner-${u.name}`;
      bootTask = await new Promise((resolve) => execFile('schtasks.exe', ['/query', '/tn', taskName], { windowsHide: true, timeout: 15000 }, (err) => resolve(!err)));
      if (bootTask) {
        spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'windows', 'uninstall-autostart.ps1'), '-Instance', u.name, '-KeepRunning'], {
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        }).unref();
      }
    }
    // 3. delete their data (WhatsApp link, Google token, settings) and their Claude login on this PC
    fs.rmSync(path.dirname(u.file), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    const claudeDir = path.join(os.homedir(), `.claude-${u.name}`);
    if (cfg.claudeConfigDir && path.resolve(cfg.claudeConfigDir).toLowerCase() === claudeDir.toLowerCase()) {
      fs.rmSync(claudeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    }
    this.log.info({ name: u.name, ...left, bootTask }, 'removed a person');
    return { name: u.name, whatsapp: Boolean(left?.whatsapp), google: Boolean(left?.google), bootTask };
  }

  /** Stop one person's bot that doesn't answer the settings API (windows\stop.ps1 finds it by its command line) */
  stopInstance(name) {
    if (process.platform !== 'win32') return Promise.resolve(false);
    const script = path.join(ROOT, 'windows', 'stop.ps1');
    return new Promise((resolve) =>
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Instance', name], { windowsHide: true, timeout: 60000 }, (err) => resolve(!err)),
    );
  }

  async startUser(name, port, stopFirst = false) {
    const url = `http://127.0.0.1:${port}`;
    // a bot of this person started by an older version, without a fixed port: stop it first
    if (stopFirst) await this.stopInstance(name);
    // their bot runs under its own supervisor (restarts it after a crash); the settings page opens their page
    spawn(process.execPath, [path.join(ROOT, 'src', 'supervisor.js'), '--instance', name], {
      cwd: ROOT,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, WA_CLAUDE_PORT: String(port) },
    }).unref();
    return { name, url, opens: false };
  }

  // ---------------- import an older installation ----------------
  /**
   * Copy config.json + data\ (WhatsApp link, Google token, tasks, history) from a folder of a
   * previous installation (e.g. D:\claude\wa-claude). The caller restarts the process afterwards.
   */
  /** Validate an import folder before anything is stopped; returns the resolved path */
  checkImportSource(dir) {
    const src = path.resolve(String(dir || '').trim().replace(/^"|"$/g, ''));
    if (!fs.existsSync(path.join(src, 'config.json')) || !fs.existsSync(path.join(src, 'data'))) {
      throw new Error('לא נמצאו config.json ותיקיית data בתיקייה הזו');
    }
    if (path.resolve(src, 'data') === path.resolve(path.dirname(paths.state))) throw new Error('זו התיקייה של ההתקנה הנוכחית');
    return src;
  }

  importFrom(dir) {
    const src = this.checkImportSource(dir);
    const srcData = path.join(src, 'data');
    const dstData = path.dirname(paths.state);
    fs.copyFileSync(path.join(src, 'config.json'), paths.config);
    for (const name of ['wa-auth', 'google-token.json', 'google-credentials.json', 'state.json', 'inbox.json', 'contacts.json']) {
      const from = path.join(srcData, name);
      if (!fs.existsSync(from)) continue;
      const to = path.join(dstData, name);
      fs.rmSync(to, { recursive: true, force: true });
      fs.cpSync(from, to, { recursive: true });
    }
    this.log.info({ from: src }, 'imported an existing installation - restarting');
  }

  // ---------------- status for the UI ----------------
  bootTaskStatus() {
    this.refreshBootTask();
    const b = this.bootTask;
    return { installed: b.installed, pending: Date.now() - b.requestedAt < 3 * 60000, failed: Boolean(b.failed) && !b.installed };
  }

  status() {
    const wa = this.wa || {};
    const groupJid = wa.groupJid || '';
    const google = { ...this.google, hasClient: Boolean(googleClientFile()), ownClient: fs.existsSync(paths.googleCreds) };
    const claude = { state: this.claude.state, error: this.claude.error, checkedAt: this.claude.checkedAt, busy: this.claude.busy, installing: Boolean(this.claude.installing), installLog: this.claude.installLog };
    // "linked" survives the short reconnects WhatsApp does every now and then
    const retiredBy = this.owner.retired;
    const whatsapp = retiredBy
      ? { status: 'retired', me: wa.me || null, linked: true }
      : { status: wa.status || 'connecting', me: wa.me || null, linked: Boolean(wa.everOpened) && !['qr', 'logged_out'].includes(wa.status) };
    const group = { jid: groupJid, name: (groupJid && wa.subjects?.[groupJid]) || this.cfg.groupName || '' };
    const c = this.cfg;
    return {
      version: VERSION,
      instance: INSTANCE,
      platform: process.platform,
      dataDir: path.dirname(paths.state),
      configFile: paths.config,
      bootTask: this.bootTaskStatus(),
      ownShortcuts: needsOwnShortcuts(),
      home: HOME,
      startedAt: this.startedAt.toISOString(),
      paused: this.paused,
      queued: this.queue.length,
      // which computer + folder this is, and who runs the bot instead if it's not this one
      owner: { host: this.me.host, folder: this.me.folder, tracked: Boolean(this.owner.lease), retired: retiredBy },
      whatsapp,
      group,
      google,
      claude,
      setupComplete: whatsapp.linked && Boolean(groupJid) && google.state === 'ok' && claude.state === 'ok',
      config: Object.fromEntries(EDITABLE_KEYS.map((k) => [k, c[k]])),
    };
  }

  async sendTest() {
    if (!this.wa?.groupJid) throw new Error('עוד לא נבחרה קבוצה');
    await this.wa.send('בדיקה: WA-Claude Planner מחובר ומאזין לקבוצה הזו. כתוב כאן מה שתרצה לתכנן.');
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.ownerTimer);
    for (const t of this.crons.splice(0)) t.stop();
    clearTimeout(this.googleTimer);
    clearTimeout(this.claudeTimer);
    await this.processor?.flush();
    this.inbox?.save();
    this.googleFlow?.cancel?.();
    this.wa?.close?.(); // nothing may write data\wa-auth after this (import replaces it)
  }
}
