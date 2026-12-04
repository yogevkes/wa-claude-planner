import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  downloadMediaMessage,
  normalizeMessageContent,
  getContentType,
  generateMessageID,
} from 'baileys';
import { paths } from './config.js';
import { makeWatchMatcher, normName, looksLikeNumber } from './names.js';

/** "972501234567:12@s.whatsapp.net" -> "972501234567@s.whatsapp.net" (drop the device part) */
const bareJid = (j) => String(j || '').replace(/:\d+@/, '@');
/** The app-state collections that hold the address book (contact actions) */
const CONTACT_COLLECTIONS = ['critical_unblock_low', 'regular_high'];

const toNum = (ts) => Number(ts?.toNumber ? ts.toNumber() : ts || 0);
const MAX_MEDIA_BYTES = 15 * 1024 * 1024;

/** Extract what we care about from a raw Baileys message (pure; exported for tests) */
export function extractContent(msg) {
  const content = normalizeMessageContent(msg.message);
  if (!content) return null;
  const type = getContentType(content);
  if (!type || ['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'messageContextInfo'].includes(type)) return null;
  const c = content[type] || {};
  const out = { type, text: '' };
  if (type === 'conversation') out.text = content.conversation || '';
  else if (type === 'extendedTextMessage') out.text = c.text || '';
  else if (type === 'imageMessage') { out.text = c.caption || ''; out.media = 'image'; out.ext = (c.mimetype || '').includes('png') ? 'png' : 'jpg'; }
  else if (type === 'documentMessage' || type === 'documentWithCaptionMessage') {
    const doc = type === 'documentWithCaptionMessage' ? content[type]?.message?.documentMessage || {} : c;
    out.text = doc.caption || '';
    const name = doc.fileName || '';
    const mime = doc.mimetype || '';
    if (mime.includes('pdf') || /\.pdf$/i.test(name)) { out.media = 'document'; out.ext = 'pdf'; }
    else if (mime.startsWith('image/')) { out.media = 'document'; out.ext = mime.includes('png') ? 'png' : 'jpg'; }
    else out.note = `קובץ "${name}" מסוג שלא נתמך – רק תמונות ו-PDF`;
    if (name) out.text = `${out.text} [קובץ: ${name}]`.trim();
  } else if (type === 'audioMessage') out.note = 'הודעה קולית – עדיין לא נתמכת, ענה למשתמש שיכתוב בטקסט';
  else if (type === 'videoMessage') { out.text = c.caption || ''; out.note = 'סרטון – התוכן עצמו לא נקרא'; }
  else if (type === 'contactMessage') out.text = `[איש קשר: ${c.displayName || ''}] ${c.vcard || ''}`.slice(0, 800);
  else if (type === 'locationMessage') out.text = `[מיקום: ${c.name || ''} ${c.address || ''} ${c.degreesLatitude},${c.degreesLongitude}]`;
  else if (type === 'pollCreationMessage' || type === 'pollCreationMessageV3') out.text = `[סקר: ${c.name || ''}]`;
  else return null;
  if (!out.text && !out.media && !out.note) return null;
  return out;
}

export class WhatsApp {
  /**
   * @param {object} o
   * @param {(status: string) => void} [o.onStatus]  'connecting' | 'qr' | 'open' | 'closed' | 'logged_out'
   * @param {() => Promise<boolean>} [o.onReplaced]  another connection replaced ours: resolve false to stay disconnected
   * @param {() => void} [o.onContacts]  contact names changed (address book / pushNames)
   * @param {() => void} [o.onLoggedOut]  if set, called instead of exiting the process (the app re-links from the UI)
   */
  constructor({ cfg, state, log, onMessage, inbox, onStatus, onLoggedOut, onReplaced, onContacts }) {
    Object.assign(this, { cfg, state, log, onMessage, inbox, onStatus, onLoggedOut, onReplaced, onContacts });
    this.status = 'connecting';
    this.qr = null; // latest QR string while waiting to be linked
    this.me = null; // { id, name } of the linked account
    this.gen = 0; // bumps on every (re)connect so events of an old socket are ignored
    this.watch = makeWatchMatcher(cfg.watchChats || []);
    this.subjects = {}; // group jid -> subject
    this.lidPn = {}; // lid -> pn and pn -> lid
    this.contacts = {}; // jid (pn or lid) -> saved address-book name
    this.pushNames = {}; // jid -> the name people chose for themselves in WhatsApp (fallback)
    this.pushNamesFile = path.join(path.dirname(paths.contacts), 'push-names.json');
    try {
      this.pushNames = JSON.parse(fs.readFileSync(this.pushNamesFile, 'utf8'));
    } catch {
      /* first run */
    }
    try {
      this.contacts = JSON.parse(fs.readFileSync(paths.contacts, 'utf8'));
    } catch {
      /* first run */
    }
    this.sock = null;
    this.groupJid = cfg.groupJid || state.d.groupJid || '';
    this.open = false;
    this.waiters = [];
    this.seen = new Set([...state.d.processedIds, ...state.d.sentIds]);
    this.retry = 0;
    this.pairingRequested = false;
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.onStatus?.(status);
  }

  async connect({ listGroups = false } = {}) {
    this.listMode = listGroups;
    const gen = ++this.gen;
    this.setStatus('connecting');
    const { state: auth, saveCreds } = await useMultiFileAuthState(paths.waAuth);
    this.auth = auth;
    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch {
      /* fall back to the bundled default */
    }
    const sock = makeWASocket({
      version,
      auth,
      logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false, // don't steal notifications from the phone
      syncFullHistory: false,
      getMessage: async () => undefined,
    });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (u) => {
      if (gen !== this.gen) return; // an old socket (after relink/reconnect)
      if (u.qr) {
        this.qr = u.qr;
        this.setStatus('qr');
        if (this.cfg.pairingPhone && !this.pairingRequested) {
          this.pairingRequested = true;
          const code = await sock.requestPairingCode(this.cfg.pairingPhone.replace(/\D/g, ''));
          console.log(`\nקוד צימוד: ${code}\nבטלפון: WhatsApp > מכשירים מקושרים > קישור מכשיר > קישור עם מספר טלפון\n`);
        } else if (!this.cfg.pairingPhone && process.stdout.isTTY) {
          console.log('\nסרוק עם WhatsApp: הגדרות > מכשירים מקושרים > קישור מכשיר\n');
          qrcode.generate(u.qr, { small: true });
        }
      }
      if (u.connection === 'open') {
        this.open = true;
        this.everOpened = true;
        this.retry = 0;
        this.qr = null;
        this.me = sock.user ? { id: sock.user.id, name: sock.user.name || sock.user.verifiedName || '' } : null;
        this.setStatus('open');
        this.log.info({ contacts: this.contactCount() }, 'WhatsApp connected');
        if (listGroups) return this.printGroups();
        await this.resolveGroup();
        // Once per link: fetch the whole address book again. WhatsApp sends it only in the first
        // sync after linking, and that sync can come in partial (names missing, numbers only).
        if (!this.state.d.contactsSyncedAt) {
          setTimeout(() => {
            if (gen === this.gen && this.open && !this.state.d.contactsSyncedAt) this.refreshContacts().catch(() => {});
          }, 30000).unref?.();
        }
        this.waiters.splice(0).forEach((w) => w());
      }
      if (u.connection === 'close') {
        this.open = false;
        const code = u.lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          this.setStatus('logged_out');
          if (this.onLoggedOut) {
            this.log.error('WhatsApp logged out - waiting for a new link from the settings page');
            return this.onLoggedOut();
          }
          this.log.error('WhatsApp logged out. Delete data/wa-auth and run start.bat to link again.');
          process.exit(2);
        }
        this.setStatus('closed');
        // Another connection took over this WhatsApp link (e.g. the folder was copied to another computer
        // or folder): reconnect only if this place should still run the bot (src/owner.js)
        if (code === DisconnectReason.connectionReplaced && this.onReplaced && !(await this.onReplaced())) return;
        if (gen !== this.gen) return;
        const delay = Math.min(60, 2 ** this.retry++) * 1000;
        this.log.warn({ code, delay }, 'WhatsApp disconnected, reconnecting');
        setTimeout(() => {
          if (gen === this.gen) this.connect({ listGroups }).catch((e) => this.log.error({ err: e }, 'reconnect failed'));
        }, delay);
      }
    });

    // address book (app-state contact actions): the real saved names
    sock.ev.on('contacts.upsert', (cs) => this.addContacts(cs));
    sock.ev.on('contacts.update', (cs) => this.addContacts(cs));
    sock.ev.on('lid-mapping.update', ({ lid, pn }) => {
      if (lid && pn) Object.assign(this.lidPn, { [lid]: pn, [pn]: lid });
    });
    sock.ev.on('groups.upsert', (gs) => gs.forEach((g) => g.subject && (this.subjects[g.id] = g.subject)));
    sock.ev.on('groups.update', (gs) => gs.forEach((g) => g.subject && (this.subjects[g.id] = g.subject)));
    sock.ev.on('messaging-history.set', ({ contacts, messages }) => {
      // chat list of the history sync: a saved name or just the number - fills gaps only
      this.addContacts(contacts || [], { weak: true });
      // recent history of watched chats is stored as context (older than first run = not "new")
      for (const m of messages || []) this.handleWatched(m).catch(() => {});
    });

    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const m of messages) this.handle(m).catch((e) => this.log.error({ err: e }, 'message handling failed'));
    });
  }

  /** Ask WhatsApp for a pairing code (link with phone number instead of scanning a QR) */
  async requestPairing(phone) {
    const digitsOnly = String(phone || '').replace(/\D/g, '');
    if (digitsOnly.length < 8) throw new Error('phone number looks wrong - use international format, e.g. 972501234567');
    if (!this.sock || this.status !== 'qr') throw new Error('WhatsApp is not waiting for a link right now');
    return this.sock.requestPairingCode(digitsOnly);
  }

  /** Forget the current link (old auth is kept as wa-auth.old-<time>) and start over with a new QR */
  async relink() {
    this.gen++; // ignore everything the old socket still emits
    try {
      this.sock?.end?.(undefined);
    } catch {
      /* already closed */
    }
    this.open = false;
    this.me = null;
    this.groupJid = this.cfg.groupJid || '';
    if (fs.existsSync(paths.waAuth)) fs.renameSync(paths.waAuth, `${paths.waAuth}.old-${Date.now()}`);
    await this.connect({ listGroups: this.listMode });
  }

  /** Unlink this PC from the WhatsApp account (it disappears from "Linked devices" on the phone) */
  async logout() {
    if (!this.open || !this.sock) return false;
    this.gen++; // the "logged out" close event that follows must not trigger a relink
    try {
      await Promise.race([this.sock.logout(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000))]);
      return true;
    } catch (e) {
      this.log.warn({ err: e }, 'WhatsApp logout failed');
      return false;
    } finally {
      this.open = false;
    }
  }

  /** Close the socket for good (shutdown / before an import replaces data\wa-auth) */
  close() {
    this.gen++;
    this.open = false;
    try {
      this.sock?.end?.(undefined);
    } catch {
      /* already closed */
    }
  }

  /** Group subjects, refreshed from WhatsApp (needs an open connection) */
  async refreshGroups() {
    if (!this.open || !this.sock) return this.subjects;
    const groups = await this.sock.groupFetchAllParticipating();
    for (const g of Object.values(groups)) if (g.subject) this.subjects[g.id] = g.subject;
    return this.subjects;
  }

  /**
   * Groups and saved contacts for the chat picker.
   * @returns {{jid: string, name: string, type: 'group'|'contact', phone?: string}[]}
   */
  listChats({ q = '', type = 'all', limit = 50 } = {}) {
    const needle = normName(q).toLowerCase();
    const qDigits = String(q).replace(/\D/g, '');
    const out = [];
    if (type !== 'contact') {
      for (const [jid, name] of Object.entries(this.subjects)) out.push({ jid, name, type: 'group' });
    }
    if (type !== 'group') {
      const byName = new Map(); // one entry per contact; prefer the phone-number jid over the lid
      for (const [jid, name] of Object.entries(this.contacts)) {
        if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@lid')) continue;
        const prev = byName.get(name);
        if (!prev || (jid.endsWith('@s.whatsapp.net') && !prev.jid.endsWith('@s.whatsapp.net'))) byName.set(name, { jid, name });
      }
      for (const c of byName.values()) {
        const pn = c.jid.endsWith('@s.whatsapp.net') ? c.jid : this.lidPn[c.jid];
        out.push({ ...c, type: 'contact', phone: pn ? pn.split('@')[0].split(':')[0] : undefined });
      }
      // not saved in the phone, but we know the name they chose in WhatsApp: "~name", like WhatsApp shows it
      const listed = new Set(out.flatMap((c) => [c.jid, this.lidPn[c.jid]]).filter(Boolean));
      const seen = new Set();
      for (const [jid, name] of Object.entries(this.pushNames)) {
        if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@lid')) continue;
        const pn = jid.endsWith('@s.whatsapp.net') ? jid : this.lidPn[jid];
        const person = pn || jid;
        if (listed.has(jid) || (pn && listed.has(pn)) || this.contacts[jid] || (pn && this.contacts[pn]) || seen.has(person)) continue;
        seen.add(person);
        out.push({ jid: person, name: `~${name}`, type: 'contact', phone: pn ? pn.split('@')[0] : undefined });
      }
    }
    const hits = out.filter(
      (c) => !needle || normName(c.name).toLowerCase().includes(needle) || (qDigits.length >= 3 && (c.phone || '').includes(qDigits)),
    );
    // names that start with the query first, then alphabetical (Hebrew-aware)
    const starts = (c) => (needle && normName(c.name).toLowerCase().startsWith(needle) ? 0 : 1);
    hits.sort((a, b) => starts(a) - starts(b) || a.name.localeCompare(b.name, 'he'));
    return hits.slice(0, limit);
  }

  async printGroups() {
    console.log('ממתין 30 שניות לסנכרון אנשי קשר...');
    await new Promise((r) => setTimeout(r, 30000));
    const groups = await this.sock.groupFetchAllParticipating();
    console.log('\n=== קבוצות ===');
    for (const g of Object.values(groups)) console.log(`  ${g.subject}  →  ${g.id}`);
    console.log('\n=== אנשי קשר עם שם שמור ===');
    const seen = new Set();
    for (const [jid, name] of Object.entries(this.contacts).sort((a, b) => a[1].localeCompare(b[1], 'he'))) {
      if (jid.endsWith('@s.whatsapp.net') || !seen.has(name)) console.log(`  ${name}  →  ${jid}`);
      seen.add(name);
    }
    console.log('\n=== השיחות במעקב (watchChats) ===');
    const groupNames = new Set(Object.values(groups).map((g) => normName(g.subject)));
    const contactNames = new Set(Object.values(this.contacts).map(normName));
    for (const e of this.watch.entries) {
      const ok = e.jid || e.phone || groupNames.has(normName(e.name)) || contactNames.has(normName(e.name));
      console.log(`  ${ok ? '✅' : '❌ לא נמצא – הוסף phone או jid בקונפיג'}  ${e.name}`);
    }
    process.exit(0);
  }

  /**
   * @param {object[]} cs Baileys contacts ({id, lid?, phoneNumber?, name?, notify?})
   * @param {{weak?: boolean}} o weak: from the history-sync chat list - only fills names we don't have
   */
  addContacts(cs, { weak = false } = {}) {
    let changed = false;
    let pushChanged = false;
    for (const c of cs || []) {
      if (!c) continue;
      const ids = [c.id, c.lid, c.phoneNumber].filter(Boolean).map(bareJid);
      const id = bareJid(c.id);
      const pn = c.phoneNumber ? bareJid(c.phoneNumber) : id.endsWith('@s.whatsapp.net') ? id : '';
      const lid = c.lid ? bareJid(c.lid) : id.endsWith('@lid') ? id : '';
      if (pn && lid) Object.assign(this.lidPn, { [lid]: pn, [pn]: lid });
      // the name people chose for themselves (WhatsApp shows it as "~name" for unsaved numbers)
      if (c.notify && !looksLikeNumber(c.notify)) {
        for (const j of ids) {
          if (this.pushNames[j] !== c.notify) {
            this.pushNames[j] = c.notify;
            pushChanged = true;
          }
        }
      }
      // a "name" that is only the number is no name: keep looking for the saved one
      if (!c.name || looksLikeNumber(c.name)) continue;
      for (const j of ids) {
        if (weak && this.contacts[j] && !looksLikeNumber(this.contacts[j])) continue;
        if (this.contacts[j] !== c.name) {
          this.contacts[j] = c.name;
          changed = true;
        }
      }
    }
    // numbers stored as names by older versions
    for (const [j, n] of Object.entries(this.contacts)) {
      if (looksLikeNumber(n)) {
        delete this.contacts[j];
        changed = true;
      }
    }
    if (changed) {
      clearTimeout(this.contactsTimer);
      this.contactsTimer = setTimeout(() => fs.writeFileSync(paths.contacts, JSON.stringify(this.contacts, null, 1)), 3000);
    }
    if (changed || pushChanged) this.onContacts?.();
    if (pushChanged) {
      clearTimeout(this.pushNamesTimer);
      this.pushNamesTimer = setTimeout(() => fs.writeFileSync(this.pushNamesFile, JSON.stringify(this.pushNames, null, 1)), 3000);
    }
  }

  /** People with a saved name (one per person, pn and lid counted once) */
  contactCount() {
    return new Set(Object.entries(this.contacts).filter(([j]) => j.endsWith('@s.whatsapp.net') || j.endsWith('@lid')).map(([j]) => this.lidPn[j] && j.endsWith('@lid') ? this.lidPn[j] : j)).size;
  }

  /**
   * Fetch the whole address book from the phone again (an app-state snapshot of the contact
   * collections), e.g. when the first sync after linking came in partial.
   * @returns {Promise<{before: number, after: number}>}
   */
  async refreshContacts() {
    if (!this.sock || !this.open || !this.auth) throw new Error('WhatsApp is not connected');
    const before = this.contactCount();
    // version 0 = ask for a full snapshot instead of the changes since the last sync
    await (this.sock.authState?.keys || this.auth.keys).set({ 'app-state-sync-version': Object.fromEntries(CONTACT_COLLECTIONS.map((n) => [n, null])) });
    try {
      await this.sock.resyncAppState(CONTACT_COLLECTIONS, true);
    } catch (e) {
      this.log.warn({ err: e }, 'refreshing contacts failed');
      throw new Error(`WhatsApp did not send the contacts (${e.message})`);
    }
    await new Promise((r) => setTimeout(r, 1500)); // buffered contact events land
    const after = this.contactCount();
    this.state.d.contactsSyncedAt = new Date().toISOString();
    this.state.save();
    this.log.info({ before, after }, 'contacts refreshed from the phone');
    return { before, after };
  }

  /**
   * Display name for a person's jid (pn or lid, with or without a :device suffix).
   * 1. the saved address-book name (synced from the phone - only right after linking, so a new
   *    install or a re-link can start with few or none);
   * 2. the name the user gave that person in the watch list (picked on the settings page);
   * 3. the name they chose for themselves in WhatsApp (pushName), when we've seen one.
   */
  nameOf(jid) {
    if (!jid) return '';
    const bare = bareJid(jid);
    const alt = this.lidPn[bare];
    for (const j of [bare, alt]) if (j && this.contacts[j]) return this.contacts[j];
    for (const j of [bare, alt]) {
      const n = j && this.watchNameOf(j);
      if (n) return n;
    }
    for (const j of [bare, alt]) if (j && this.pushNames[j]) return this.pushNames[j];
    return '';
  }

  /** A real name for a person from WhatsApp itself (address book, then pushName), '' if none */
  knownName(jid) {
    if (!jid) return '';
    const bare = bareJid(jid);
    const alt = this.lidPn[bare];
    for (const j of [bare, alt]) if (j && this.contacts[j]) return this.contacts[j];
    for (const j of [bare, alt]) if (j && this.pushNames[j]) return this.pushNames[j];
    return '';
  }

  /** The watch-list name of a person (entry with that jid or phone), '' if none */
  watchNameOf(jid) {
    for (const e of this.watch.entries) {
      if (looksLikeNumber(e.name)) continue;
      if (e.jid && bareJid(e.jid) === jid) return e.name;
      if (e.phone && `${String(e.phone).replace(/\D/g, '')}@s.whatsapp.net` === jid) return e.name;
    }
    return '';
  }

  /**
   * Phone-number jid for a lid. WhatsApp now addresses people by lid; the lid -> number mapping
   * comes from events (kept in memory) or from Baileys' own store, which survives restarts.
   */
  async pnOf(jid) {
    const lid = jid && bareJid(jid);
    if (!lid?.endsWith('@lid')) return '';
    if (this.lidPn[lid]) return this.lidPn[lid];
    try {
      const pn = await this.sock?.signalRepository?.lidMapping?.getPNForLID?.(lid);
      if (pn) {
        const p = bareJid(pn);
        Object.assign(this.lidPn, { [lid]: p, [p]: lid });
        return p;
      }
    } catch {
      /* not known */
    }
    return '';
  }

  /** Store a message from one of the watched chats in the inbox (scanned hourly) */
  async handleWatched(m) {
    if (!this.inbox || !m?.key?.id || this.listMode) return;
    const jid = m.key.remoteJid;
    if (!jid || jid === this.groupJid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) return;
    const isGroup = jid.endsWith('@g.us');
    if (isGroup && !this.subjects[jid] && this.sock) {
      try {
        this.subjects[jid] = (await this.sock.groupMetadata(jid)).subject;
      } catch {
        return;
      }
    }
    const jids = [jid, m.key.remoteJidAlt, isGroup ? '' : await this.pnOf(jid)].filter(Boolean);
    const from = isGroup ? m.key.participant : jid;
    const fromAlt = isGroup ? m.key.participantAlt || (await this.pnOf(from)) : m.key.remoteJidAlt || this.lidPn[bareJid(jid)];
    if (m.pushName && !m.key.fromMe) for (const j of [from, fromAlt]) if (j) this.pushNames[bareJid(j)] = m.pushName;
    const name = isGroup ? this.subjects[jid] : jids.map((j) => this.nameOf(j)).find(Boolean);
    const key = this.watch.match({ jids, name });
    if (!key) return;

    const ts = toNum(m.messageTimestamp);
    if (ts < Date.now() / 1000 - 7 * 86400) return;
    const c = extractContent(m);
    if (!c) return;
    let sender = 'אני';
    if (!m.key.fromMe) {
      if (!isGroup) sender = key;
      else {
        const p = fromAlt || from;
        sender = this.nameOf(from) || this.nameOf(fromAlt) || m.pushName || (p ? `+${bareJid(p).split('@')[0]}` : 'משתתף');
      }
    }
    if (this.inbox.has(key, m.key.id)) return;
    const notes = [c.media === 'image' ? 'תמונה' : c.media === 'document' ? 'מסמך' : '', c.note || ''];
    let mediaFile;
    // Download images/PDFs only for messages that will be reviewed (not old context)
    if (c.media && this.cfg.scanDownloadMedia !== false && ts > this.inbox.chat(key).lastScannedTs) {
      const r = await this.download(m, c);
      mediaFile = r.mediaFile;
      if (r.note) notes.push(r.note);
    }
    const note = notes.filter(Boolean).join(', ');
    const added = this.inbox.add(key, jid, { id: m.key.id, ts, fromMe: Boolean(m.key.fromMe), sender, text: c.text.slice(0, 1500), note: note || undefined, mediaFile });
    if (added) this.log.debug({ chat: key, sender }, 'watched message stored');
  }

  async resolveGroup() {
    const groups = await this.sock.groupFetchAllParticipating();
    for (const g of Object.values(groups)) this.subjects[g.id] = g.subject;
    if (this.groupJid) return;
    const want = (this.cfg.groupName || '').trim();
    if (!want) return this.log.info('No group chosen yet - pick one on the settings page');
    const match = Object.values(groups).filter((g) => (g.subject || '').trim() === want);
    if (match.length === 1) {
      this.groupJid = match[0].id;
      this.state.d.groupJid = this.groupJid;
      this.state.save();
      this.log.info({ jid: this.groupJid }, `Listening to group "${want}"`);
    } else {
      this.log.error(
        { found: match.length, groups: Object.values(groups).map((g) => g.subject) },
        `Group "${want}" not found exactly once. Run "npm run list-groups" and set groupJid in config.json`,
      );
    }
  }

  async handle(m) {
    const id = m.key?.id;
    if (!id) return;
    if (!this.groupJid || m.key.remoteJid !== this.groupJid) return this.handleWatched(m);
    if (this.seen.has(id)) return;
    this.seen.add(id);
    if (this.cfg.onlyFromMe && !m.key.fromMe) return;

    const ts = toNum(m.messageTimestamp);
    const minTs = Math.max(this.state.d.lastSeenTs || 0, Date.now() / 1000 - (this.cfg.catchUpMaxHours ?? 72) * 3600);
    if (ts < minTs) return; // same-second duplicates are caught by the seen-id set

    const c = extractContent(m);
    if (!c) return;
    if (c.text.trim().startsWith(this.cfg.botPrefix)) return; // our own reply

    const msg = { id, ts, text: c.text.trim(), note: c.note };
    if (c.media) Object.assign(msg, await this.download(m, c));
    this.log.info({ id, ts, text: msg.text.slice(0, 80), media: Boolean(msg.mediaFile) }, 'new message');
    this.onMessage(msg);
  }

  /** Save an image/PDF to the work folder so Claude can Read it. Returns {mediaFile} or {note} */
  async download(m, c) {
    try {
      const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: this.sock.updateMediaMessage });
      if (buf.length > MAX_MEDIA_BYTES) return { note: 'קובץ גדול מדי' };
      const name = `${m.key.id}.${c.ext}`;
      fs.writeFileSync(path.join(paths.media, name), buf);
      return { mediaFile: `media/${name}` };
    } catch (e) {
      this.log.warn({ err: e }, 'media download failed');
      return { note: 'לא הצלחתי להוריד את הקובץ המצורף' };
    }
  }

  waitOpen(ms = 120000) {
    if (this.open) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WhatsApp not connected')), ms);
      this.waiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  async send(text) {
    await this.waitOpen();
    if (!this.groupJid) throw new Error('group not resolved');
    const messageId = generateMessageID();
    this.seen.add(messageId);
    this.state.d.sentIds.push(messageId);
    this.state.save();
    const sent = await this.sock.sendMessage(this.groupJid, { text: `${this.cfg.botPrefix} ${text}` }, { messageId });
    if (this.cfg.markUnreadAfterSend !== false) await this.markUnread(sent);
  }

  /**
   * Mark the group as unread ("סמן כלא נקרא") so the bot's reply stands out in the chat list,
   * even though it was sent from this (linked) account. Best effort: a failure only logs.
   */
  async markUnread(sent) {
    try {
      const lastMessages = unreadRange(sent, this.groupJid);
      await this.sock.chatModify({ markRead: false, lastMessages }, this.groupJid);
    } catch (e) {
      this.log.warn({ err: e }, 'could not mark group as unread');
    }
  }
}

/** The lastMessages list chatModify needs to mark a chat unread after sending `sent` (pure; exported for tests) */
export function unreadRange(sent, jid) {
  const id = sent?.key?.id;
  const ts = toNum(sent?.messageTimestamp) || Math.floor(Date.now() / 1000);
  if (!id) throw new Error('sent message has no id');
  return [{ key: { remoteJid: sent.key.remoteJid || jid, id, fromMe: true }, messageTimestamp: ts }];
}
