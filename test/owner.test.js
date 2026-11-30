// Only one place (computer + folder) runs the bot for a WhatsApp account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-owner-'));
process.env.WA_CLAUDE_DATA = path.join(tmp, 'data');
process.env.WA_CLAUDE_CONFIG = path.join(tmp, 'config.json');
process.env.WA_CLAUDE_HOME = tmp;

const { machineId, placeIdentity, phoneOf, leaseEventId, OwnerLease, Ownership, takeoverMessage } = await import('../src/owner.js');
const { State } = await import('../src/state.js');
const { Processor } = await import('../src/processor.js');
const { loadConfig } = await import('../src/config.js');
const { Planner } = await import('../src/runtime.js');

const PHONE = '972501234567';
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

/** One shared fake Google Calendar = what every computer / folder sees */
function fakeApi() {
  const store = new Map();
  const notFound = () => Object.assign(new Error('Not Found'), { code: 404 });
  const api = {
    store,
    down: false,
    events: {
      get: async ({ eventId }) => {
        if (api.down) throw new Error('ENOTFOUND www.googleapis.com');
        if (!store.has(eventId)) throw notFound();
        return { data: structuredClone(store.get(eventId)) };
      },
      update: async ({ eventId, requestBody }) => {
        if (api.down) throw new Error('ENOTFOUND www.googleapis.com');
        if (!store.has(eventId)) throw notFound();
        store.set(eventId, { id: eventId, ...structuredClone(requestBody) });
        return { data: store.get(eventId) };
      },
      insert: async ({ requestBody }) => {
        if (api.down) throw new Error('ENOTFOUND www.googleapis.com');
        store.set(requestBody.id, structuredClone(requestBody));
        return { data: requestBody };
      },
    },
  };
  return api;
}

let n = 0;
/** A place = a computer (its own profile, so its own machine id) + a data folder */
function place(api, { computer = 'PC-A', folder = 'C:\\wa', stateFile } = {}) {
  const me = placeIdentity({ machine: machineId(path.join(tmp, `profile-${computer}`)), dataDir: path.join(folder, 'data'), folder, host: computer });
  const state = new State(stateFile || path.join(tmp, `state-${n++}.json`));
  const events = { retired: null, claimed: [] };
  const owner = new Ownership({
    me,
    state,
    minIntervalMs: 0,
    onRetire: (by) => (events.retired = by),
    onClaim: (prev, wasRetired) => events.claimed.push({ prev, wasRetired }),
  });
  const lease = () => new OwnerLease({ api, phone: PHONE, me });
  return { me, state, owner, events, start: () => owner.sync(lease()) };
}

test('ids: a place is computer + folder; the record id is a valid Google event id', () => {
  const m = machineId(path.join(tmp, 'profile-x'));
  assert.match(m, /^[0-9a-f]{32}$/);
  assert.equal(machineId(path.join(tmp, 'profile-x')), m, 'the machine id is kept');
  const a = placeIdentity({ machine: m, dataDir: 'C:\\wa\\data', folder: 'C:\\wa' });
  assert.equal(placeIdentity({ machine: m, dataDir: 'c:\\WA\\data', folder: 'C:\\wa' }).id, a.id, 'same folder, different letter case');
  assert.notEqual(placeIdentity({ machine: m, dataDir: 'D:\\wa2\\data', folder: 'D:\\wa2' }).id, a.id, 'another folder');
  assert.notEqual(placeIdentity({ machine: machineId(path.join(tmp, 'profile-y')), dataDir: 'C:\\wa\\data', folder: 'C:\\wa' }).id, a.id, 'another computer');
  assert.equal(phoneOf('972501234567:12@s.whatsapp.net'), PHONE);
  assert.equal(phoneOf('972501234567@s.whatsapp.net'), PHONE);
  assert.equal(phoneOf(null), '');
  assert.match(leaseEventId(PHONE), /^[a-v0-9]{5,1024}$/);
});

test('a new computer (fresh link) takes over; the old one stops at its next check', async () => {
  const api = fakeApi();
  const a = place(api, { computer: 'PC-A' });
  await a.start();
  assert.equal(a.owner.retired, null);
  assert.equal(await a.owner.check(), true);

  const b = place(api, { computer: 'PC-B' });
  await b.start();
  assert.equal(b.events.claimed[0].prev.host, 'PC-A');
  assert.equal(await a.owner.check(), false);
  assert.equal(a.events.retired.host, 'PC-B');
  assert.equal(await b.owner.check(), true);
});

test('a copied folder on a new computer takes over; the old computer stays off after a restart', async () => {
  const api = fakeApi();
  const fileA = path.join(tmp, 'copied-a.json');
  const a = place(api, { computer: 'PC-A', stateFile: fileA });
  await a.start();
  // the folder (state included) is copied to PC-B
  const fileB = path.join(tmp, 'copied-b.json');
  fs.copyFileSync(fileA, fileB);
  const b = place(api, { computer: 'PC-B', stateFile: fileB });
  await b.start();
  assert.equal(b.owner.retired, null, 'the copy claims instead of retiring');
  assert.equal(await a.owner.check(), false);
  // PC-A restarts: it doesn't claim back
  const a2 = place(api, { computer: 'PC-A', stateFile: fileA });
  await a2.start();
  assert.equal(a2.owner.retired.host, 'PC-B');
  assert.equal(a2.events.claimed.length, 0);
  assert.equal(await b.owner.check(), true);
});

test('another folder on the same computer takes over too', async () => {
  const api = fakeApi();
  const fileA = path.join(tmp, 'folder-a.json');
  const a = place(api, { computer: 'PC-A', folder: 'C:\\wa', stateFile: fileA });
  await a.start();
  const fileB = path.join(tmp, 'folder-b.json');
  fs.copyFileSync(fileA, fileB);
  const b = place(api, { computer: 'PC-A', folder: 'D:\\wa-new', stateFile: fileB });
  await b.start();
  assert.equal(b.owner.retired, null);
  assert.equal(await a.owner.check(), false);
  assert.equal(a.events.retired.folder, 'D:\\wa-new');
  assert.match(takeoverMessage(b.events.claimed[0].prev, b.me), /מהתיקייה D:\\wa-new\. התיקייה הקודמת \(C:\\wa\)/);
});

test('take over back: the old place runs again and the new one stops', async () => {
  const api = fakeApi();
  const a = place(api, { computer: 'PC-A' });
  await a.start();
  const b = place(api, { computer: 'PC-B' });
  await b.start();
  await a.owner.check();
  assert.ok(a.owner.retired);
  await a.owner.takeOver();
  assert.equal(a.owner.retired, null);
  assert.equal(a.events.claimed.at(-1).wasRetired, true);
  assert.equal(await b.owner.check(), false);
  assert.equal(b.events.retired.host, 'PC-A');
});

test('Google unreachable never stops the bot; the claim is retried; a deleted record is claimed back', async () => {
  const api = fakeApi();
  const a = place(api, { computer: 'PC-A' });
  api.down = true;
  await a.start();
  assert.equal(a.owner.pendingClaim, true);
  assert.equal(await a.owner.check(), true);
  api.down = false;
  assert.equal(await a.owner.check(), true);
  assert.equal(a.owner.pendingClaim, false);
  assert.equal(api.store.size, 1);
  api.store.clear();
  assert.equal(await a.owner.check(), true);
  assert.equal(api.store.size, 1, 'claimed back');
  api.down = true;
  assert.equal(await a.owner.check(), true);
});

test('the processor does nothing while another place runs the bot', async () => {
  let allowed = true;
  const p = new Processor({ cfg: loadConfig(), state: new State(path.join(tmp, 'proc.json')), log: quietLog, guard: async () => allowed, send: async () => {}, ask: async () => ({}) });
  let ran = 0;
  await p.run(async () => ran++);
  allowed = false;
  await p.run(async () => ran++);
  assert.equal(ran, 1);
});

// ---------------- the whole app: two folders, one WhatsApp account ----------------

class FakeWA {
  constructor(o) {
    Object.assign(this, o);
    this.status = 'connecting';
    this.groupJid = 'g1@g.us';
    this.sent = [];
    this.connects = 0;
    this.watch = { entries: [] };
  }
  async connect() {
    this.connects++;
    this.closed = false;
    this.open = true;
    this.everOpened = true;
    this.me = { id: `${PHONE}:3@s.whatsapp.net`, name: 'Yogi' };
    this.status = 'open';
    this.onStatus?.('open');
  }
  waitOpen() {
    return this.open ? Promise.resolve() : new Promise(() => {});
  }
  async send(t) {
    this.sent.push(t);
  }
  async resolveGroup() {}
  close() {
    this.closed = true;
    this.open = false;
  }
}

function app(api, { computer, folder }) {
  const cfg = { ...loadConfig(), morningBrief: '', eveningBrief: '', scanCron: '' };
  const me = placeIdentity({ machine: machineId(path.join(tmp, `profile-${computer}`)), dataDir: path.join(folder, 'data'), folder, host: computer });
  return new Planner({
    cfg,
    log: quietLog,
    deps: {
      WhatsApp: FakeWA,
      place: me,
      state: new State(path.join(tmp, `app-${n++}.json`)),
      runClaude: async () => 'OK',
      makeCalendar: () => ({ cfg, listWindow: async () => [], api }),
    },
  });
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test('app: starting in another folder retires the first one, which can take over again from the settings page', async () => {
  const api = fakeApi();
  const a = app(api, { computer: 'PC-A', folder: 'C:\\wa' });
  await a.start();
  await settle();
  assert.equal(a.status().owner.retired, null);
  assert.equal(a.status().whatsapp.status, 'open');

  const b = app(api, { computer: 'PC-A', folder: 'D:\\wa-new' });
  await b.start();
  await settle();
  assert.match(b.wa.sent.join('\n'), /הבוט פועל עכשיו מהתיקייה D:\\wa-new/);

  // the first folder notices (periodic check / WhatsApp "connection replaced")
  assert.equal(await a.owner.check({ force: true }), false);
  const st = a.status();
  assert.equal(st.owner.retired.folder, 'D:\\wa-new');
  assert.equal(st.whatsapp.status, 'retired');
  assert.equal(a.wa.closed, true, 'stopped listening to WhatsApp');
  a.onWhatsAppMessage({ id: 'x', ts: 1, text: 'hi' });
  assert.equal(a.queue.length, 0, 'messages are not handled here');
  assert.equal(a.run(() => assert.fail('no jobs here')), undefined);

  // the settings page of the first folder: "run the bot here"
  const connects = a.wa.connects;
  await a.takeOver();
  await settle();
  assert.equal(a.status().owner.retired, null);
  assert.equal(a.wa.connects, connects + 1, 'reconnected to WhatsApp');
  assert.equal(await b.owner.check({ force: true }), false);
  assert.equal(b.status().owner.retired.folder, 'C:\\wa');
  await a.stop();
  await b.stop();
});

test('app: a retired copy that restarts does not connect to WhatsApp', async () => {
  const api = fakeApi();
  const a = app(api, { computer: 'PC-A', folder: 'C:\\wa' });
  await a.start();
  await settle();
  const b = app(api, { computer: 'PC-B', folder: 'C:\\wa' });
  await b.start();
  await settle();
  await a.owner.check({ force: true });
  await a.stop();

  // PC-A restarts with the same data
  const again = new Planner({
    cfg: a.cfg,
    log: quietLog,
    deps: { WhatsApp: FakeWA, place: a.me, state: new State(a.state.file), runClaude: async () => 'OK', makeCalendar: () => ({ cfg: a.cfg, listWindow: async () => [], api }) },
  });
  await again.start();
  await settle();
  assert.equal(again.wa.connects, 0);
  assert.equal(again.status().owner.retired.host, 'PC-B');
  await again.stop();
  await b.stop();
});
