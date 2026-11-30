// "Only one place runs the bot for a WhatsApp account": starting it on another computer, or from
// another folder on the same computer, retires the previous one.
//
// Place = this computer + this data folder. The computer's id lives in the Windows profile
// (%USERPROFILE%\.wa-claude-planner\machine-id), not in the app folder, so a folder copied to a new
// computer gets a new id; the data folder's path is part of it, so a second folder on the same
// computer is a different place too. The place that currently runs the bot is recorded in the
// person's Google Calendar (a hidden all-day event in the year 2000, one per WhatsApp number):
// the one spot every copy can read and write, whether the WhatsApp link was copied or re-linked.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function machineId(dir = path.join(os.homedir(), '.wa-claude-planner')) {
  const file = path.join(dir, 'machine-id');
  let id = '';
  try {
    id = fs.readFileSync(file, 'utf8').trim();
  } catch {
    /* first run on this computer */
  }
  if (!/^[0-9a-f]{32}$/.test(id)) {
    id = crypto.randomBytes(16).toString('hex');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, id);
  }
  return id;
}

/** This place: computer + data folder (folder paths compared case-insensitively, as on Windows) */
export function placeIdentity({ machine = machineId(), dataDir, folder, host = os.hostname() }) {
  const id = crypto.createHash('sha256').update(`${machine}|${path.resolve(dataDir).toLowerCase()}`).digest('hex').slice(0, 32);
  return { id, host, folder };
}

/** Digits of the linked WhatsApp number ("972501234567:12@s.whatsapp.net" -> "972501234567") */
export function phoneOf(jid) {
  const m = /^(\d{6,})[:@]/.exec(String(jid || ''));
  return m ? m[1] : '';
}

/** Google event ids allow only a-v and 0-9: one record per WhatsApp number */
export function leaseEventId(phone) {
  return `plannerlease${phone}`;
}

const is404 = (e) => e?.code === 404 || e?.status === 404 || e?.response?.status === 404 || /\b404\b|not found/i.test(e?.message || '');
const is410 = (e) => e?.code === 410 || e?.status === 410 || e?.response?.status === 410;

/** The record in Google Calendar of which place runs the bot */
export class OwnerLease {
  constructor({ api, phone, me, calendarId = 'primary' }) {
    Object.assign(this, { api, me, calendarId, phone });
    this.eventId = leaseEventId(phone);
  }

  /** @returns {Promise<{owner:string, host:string, folder:string, since:string}|null>} null = nobody yet */
  async read() {
    let ev;
    try {
      ev = (await this.api.events.get({ calendarId: this.calendarId, eventId: this.eventId })).data;
    } catch (e) {
      if (is404(e) || is410(e)) return null;
      throw e;
    }
    const p = ev?.extendedProperties?.private || {};
    if (ev?.status === 'cancelled' || !p.waClaudeOwner) return null;
    return { owner: p.waClaudeOwner, host: p.waClaudeHost || '', folder: p.waClaudeFolder || '', since: p.waClaudeSince || '' };
  }

  /** Make this place the one that runs the bot. Returns the previous record (or null) */
  async claim() {
    const previous = await this.read().catch(() => null);
    const body = {
      summary: 'WA-Claude Planner – המחשב הפעיל (לא למחוק)',
      description: 'רשומה טכנית של הבוט: באיזה מחשב ובאיזו תיקייה הוא פועל. כשמפעילים אותו במקום אחר, הקודם מפסיק לפעול.',
      start: { date: '2000-01-01' },
      end: { date: '2000-01-02' },
      transparency: 'transparent',
      visibility: 'private',
      status: 'confirmed',
      reminders: { useDefault: false, overrides: [] },
      extendedProperties: {
        private: {
          waClaudeOwner: this.me.id,
          waClaudeHost: this.me.host,
          waClaudeFolder: String(this.me.folder || '').slice(0, 900),
          waClaudeSince: new Date().toISOString(),
        },
      },
    };
    try {
      await this.api.events.update({ calendarId: this.calendarId, eventId: this.eventId, requestBody: body });
    } catch (e) {
      if (!is404(e) && !is410(e)) throw e;
      try {
        await this.api.events.insert({ calendarId: this.calendarId, requestBody: { id: this.eventId, ...body } });
      } catch (e2) {
        // 409: the id exists as a deleted event - bring it back with update
        if (e2?.code !== 409 && e2?.status !== 409 && e2?.response?.status !== 409) throw e2;
        await this.api.events.update({ calendarId: this.calendarId, eventId: this.eventId, requestBody: body });
      }
    }
    return previous;
  }
}

/**
 * Keeps exactly one place running the bot.
 * sync(): when the lease becomes known (Google connected + WhatsApp number known). A first run in
 *   this place (new install, copied folder, another folder) claims; so does a missing record.
 *   Otherwise, if another place claimed after us, this one retires.
 * check(): periodically, before every job, and when WhatsApp says another connection replaced
 *   ours. Retires if another place has claimed since.
 * takeOver(): the user asked to run the bot here again.
 * Google unreachable never retires anything; a failed claim is retried by check().
 * State: state.d.ownerId = the place that last claimed with this data; state.d.retiredBy = who took over.
 */
export class Ownership {
  constructor({ me, state, log, onRetire, onClaim, minIntervalMs = 20000 }) {
    Object.assign(this, { me, state, log, onRetire, onClaim, minIntervalMs });
    this.lease = null;
    this.pendingClaim = false;
    this.lastCheck = 0;
    this.inFlight = null;
  }

  get retired() {
    return this.state.d.retiredBy || null;
  }

  async sync(lease) {
    this.lease = lease;
    const firstRunHere = this.state.d.ownerId !== this.me.id;
    let current;
    try {
      current = await lease.read();
    } catch (e) {
      this.log?.warn({ err: e }, 'could not read which computer runs the bot');
      if (!firstRunHere) return;
    }
    if (current && current.owner === this.me.id) {
      if (this.retired) await this.unretire();
      return;
    }
    // retired here earlier and still is: stay retired until the user moves it back
    if (this.retired && current) return this.retire(current);
    if (firstRunHere || current === null || current === undefined) {
      this.pendingClaim = true;
      await this.tryClaim();
      return;
    }
    await this.retire(current);
  }

  async tryClaim() {
    try {
      const previous = await this.lease.claim();
      this.pendingClaim = false;
      this.state.d.ownerId = this.me.id;
      const wasRetired = Boolean(this.retired);
      this.state.d.retiredBy = null;
      this.state.save();
      this.log?.info({ host: this.me.host, folder: this.me.folder, previous: previous?.host }, 'this computer now runs the bot');
      await this.onClaim?.(previous, wasRetired);
      return true;
    } catch (e) {
      this.log?.warn({ err: e }, 'could not record this computer as the active one, will retry');
      return false;
    }
  }

  async unretire() {
    this.state.d.ownerId = this.me.id;
    this.state.d.retiredBy = null;
    this.state.save();
    await this.onClaim?.(null, true);
  }

  /** @returns {Promise<boolean>} true = keep working here */
  check({ force = false } = {}) {
    if (this.retired) return Promise.resolve(false);
    if (!this.lease) return Promise.resolve(true); // not known yet (Google / WhatsApp not connected)
    if (this.inFlight) return this.inFlight;
    if (!force && Date.now() - this.lastCheck < this.minIntervalMs) return Promise.resolve(true);
    this.inFlight = (async () => {
      try {
        if (this.pendingClaim) {
          await this.tryClaim();
          return true;
        }
        const current = await this.lease.read();
        if (current && current.owner !== this.me.id) {
          await this.retire(current);
          return false;
        }
        if (current === null) {
          this.pendingClaim = true; // the record was deleted - claim it back
          await this.tryClaim();
        }
        return true;
      } catch (e) {
        this.log?.warn({ err: e }, 'ownership check failed, continuing');
        return true;
      } finally {
        this.lastCheck = Date.now();
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  async retire(current) {
    const by = { host: current.host || '', folder: current.folder || '', since: current.since || '' };
    const already = this.retired && this.retired.since === by.since;
    this.state.d.retiredBy = by;
    this.state.save();
    if (already) return;
    this.log?.warn(by, `The bot now runs on another computer or folder (${by.host || '?'} ${by.folder}). Stopped here.`);
    await this.onRetire?.(by);
  }

  async takeOver() {
    if (!this.lease) throw new Error('צריך חיבור ל-Google Calendar ו-WhatsApp מקושר כדי להעביר את הבוט לכאן');
    this.pendingClaim = true;
    if (!(await this.tryClaim())) throw new Error('לא הצלחתי לעדכן את Google Calendar. בודקים את החיבור לאינטרנט ומנסים שוב.');
  }
}

/** Hebrew line announcing the move (or '' when there is nothing to announce) */
export function takeoverMessage(previous, me) {
  if (!previous || previous.owner === me.id) return '';
  const sameHost = previous.host && previous.host === me.host;
  const here = sameHost ? `מהתיקייה ${me.folder}` : `מהמחשב ${me.host}`;
  const old = sameHost ? (previous.folder ? ` (${previous.folder})` : '') : previous.host ? ` (${previous.host})` : '';
  return `💻 הבוט פועל עכשיו ${here}. ${sameHost ? 'התיקייה הקודמת' : 'המחשב הקודם'}${old} הפסיק לפעול.`;
}
