// The screens' memory for one key: devices, groups, command sets, history and meta, each a
// small API over lib/store/db.js. A port of mccontrol/store.py's devices, groups (RM-4), sets
// and history, with records shaped for a later encrypted sync:
//
//   every record   { owner, id, created, updated, ... }   owner = the key's public key (64 hex)
//   device         id = node (8 hex); key (64 hex or null), name, region, notes, ver,
//                  lastSent, lastHeard, lastHeardMqtt, lastHeardMesh (which road it last answered
//                  on), meshOnly (true | false | absent: the version decides),
//                  road ('auto' | 'mqtt' | 'mesh' | absent: the node view's last choice, W-26c),
//                  lastResult { at, command, code, codeName, verified },
//                  reads { command: { reply, at, verified } }, fleet { batteryMv, seen, firmware,
//                  fetched } | null, observerId, polled { batteryMv, at } | null (read by radio, from Beacon),
//                  heard { at, atRead, by, byName, snr, hops, batteryMv, boot, sequence, uptime,
//                  version, name } | absent: a node without Wi-Fi, from its newest announce that
//                  one of the owner's Observer nodes caught (lou-21; jobs.js discoverAlive),
//                  relayChoice { relay (8 hex), route } | absent, relayHears { relay: { hears, snr, at } },
//                  relayPaths { relay: { pathLen, path, at, fails?, next? } }, relayPathsGone { relay: t }
//                  (a path dropped here, Unix seconds, so the book does not bring it back),
//                  bookAt { name, ver, meshOnly, relayChoice: Unix seconds } (W-42): when each
//                  field the book carries last changed here, or the stamp it came with from the book
//   group          id = name (one word, lower case); members [node]
//   set            id = name; steps [command]; an empty list is a removed set (the shipped one too)
//   history event  id = time-sortable and random, never reused; append-only: an event is written
//                  once and never changed (created === updated). { v: 1, at, batch, node | null,
//                  region, command, topic, code | null, codeName | null, reply | null,
//                  verified: true | false | null, note, road: 'mqtt' | 'mesh' | 'relay', advice: [word],
//                  tookMs | null (from sending to the answer or to giving up; null on older events) }. Silence is code
//                  null with no reply. An event from before the mesh road (W-16) went over MQTT.
//   reading        id = KEY ':' arrival (10 digits) ':' kind ':' boot '.' sequence (W-65g): one point of
//                  the command server's sealed history, opened here. { node (KEY), arrival (the server's
//                  clock, Unix seconds), kind 'A' alive | 'M' announce | 'O' offline, and for A and M
//                  boot, sequence, uptime, clock, batteryMv (null: no reading) }. The same point fetched
//                  twice lands on the same id. The newest arrival asked about is meta 'readings.<KEY>'.
//   meta           id = a name ('lastVisit', 'releases'); value. The owner's node book (W-42):
//                  'book.state' { doc (the last merge, with the owner's adds and removals since),
//                  lastCounter, lastSync, lastWrite (Unix seconds), dirty }, 'book.enabled' (absent: on),
//                  'book.notice' (the first-use notice was shown)
//
//   const stores = openStores(db, publicKeyHex, { defaultSets });
import { STORES } from './db.js';
import { ADVICE } from '../jobs/silence.js';
import { clean as cleanBook, empty as emptyBook, listed } from '../protocol/book.js';

// A device's fields the owner's book carries as [value, t], stamped in `bookAt` when they change.
export const BOOK_FIELDS = Object.freeze(['name', 'ver', 'meshOnly', 'relayChoice']);
// A name's time in the book: a real one, or one of these: a name the node gave itself, and one the
// owner gave before there was a book. The larger time wins.
// A name the owner cleared is an empty one with the time of the clearing. The node's own name may stand in
// for it on the screen: `bookAt` then holds that time as `cleared`, and the book keeps the empty name.
export const OWN_NAME_AT = 1;
export const UNDATED_NAME_AT = 1000000000;
// Whether a device shows the name the node gave itself, which gives way to any the owner gives.
// A name as a node gave it, on one row: a line break or another control character is a space. The joiner
// that holds the parts of one emoji together stays.
export const cleanName = (name) => String(name ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => (c === '\u200d' ? c : ' ')).trim();

export const standsIn = (d) => Boolean(d.name) && d.bookAt?.name > 0 && d.bookAt.name < UNDATED_NAME_AT;
const BOOK_STATE = 'book.state';
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export const SCHEMA = 1;
export const SET_STEPS = 6;
const NODE = /^[0-9A-F]{8}$/;
const KEY = /^[0-9A-F]{64}$/;

export function validRegion(region) {
  const r = String(region || '').trim().toUpperCase();
  return /^[A-Z0-9]{2,8}$/.test(r) ? r : null;
}

// A group's or set's name: one word of letters, digits, - _ . in lower case, or null.
export function validName(name) {
  const n = String(name || '').trim().toLowerCase();
  return /^[\p{L}\p{N}_.-]{1,40}$/u.test(n) ? n : null;
}

const randomHex = (bytes) => [...crypto.getRandomValues(new Uint8Array(bytes))]
  .map((b) => b.toString(16).padStart(2, '0')).join('');

// An id that sorts by time and never collides between two browsers: base-36 milliseconds and
// 64 random bits.
export function eventId(ms) {
  return `${Math.floor(ms).toString(36).padStart(9, '0')}-${randomHex(8)}`;
}

// A key replaced on the nodes (lib/jobs/rekey.js): everything kept for the key `from` is copied to
// the key `to`, so the nodes, their counters, the groups, the sets and the history follow the
// owner to the new key. The copy of a device drops its alive, which was sealed to the replaced
// key; `skipMeta` names bookkeeping that stays behind. The records of `from` are left as they are:
// the replaced key is kept too, and a node that did not follow still answers to it.
// Other tabs go on meanwhile: what one of them changed for `from` during the copying is copied again, and
// a newer record it has already saved for `to` stays.
const COPY_ROUNDS = 5;
export async function copyStores(db, from, to, { skipMeta = [] } = {}) {
  const a = String(from || '').toUpperCase();
  const b = String(to || '').toUpperCase();
  if (!KEY.test(a) || !KEY.test(b) || a === b) throw new Error('the stores are copied from one key to another: two 64-hex public keys');
  const copied = new Map();       // `store id` -> when the copied one was changed
  for (let round = 0, found = true; found && round < COPY_ROUNDS; round += 1) {
    found = false;
    for (const store of STORES) {
      for (const record of await db.list(store, a)) {
        const at = record.updated ?? '';
        if ((store === 'meta' && skipMeta.includes(record.id)) || copied.get(`${store} ${record.id}`) === at) continue;
        const copy = { ...record, owner: b };
        if (store === 'devices') delete copy.alive;
        await db.change(store, b, record.id, (kept) => (kept && (kept.updated ?? '') > at ? kept : copy));
        copied.set(`${store} ${record.id}`, at);
        found = true;
      }
    }
  }
}

export function openStores(db, owner, { now = () => Date.now(), defaultSets = {} } = {}) {
  if (!KEY.test(String(owner || '').toUpperCase())) throw new Error('the stores belong to a key: its 64-hex public key');
  const me = owner.toUpperCase();
  const iso = () => new Date(now()).toISOString();
  const secs = () => Math.floor(now() / 1000);
  // The book (lib/book/sync.js) is told of each change it carries; a change taken from the book is not.
  const bookListeners = new Set();
  const bookChanged = () => { for (const fn of bookListeners) { try { fn(); } catch { /* a listener's problem */ } } };
  const stamp = (record, existing) => {
    const at = iso();
    return { ...record, owner: me, created: existing?.created || record.created || at, updated: at };
  };

  // The time for a new value of a book field: later than the one it replaces, here or in the kept
  // book, also when that was stamped by a clock that was ahead. The larger time wins a merge, so the
  // change would be undone.
  const bookStamp = async (key, field) => stampOver((await book.state()).doc, key, field);
  const stampOver = (doc, key, field, mine = 0) => {
    const kept = Number(doc.nodes[String(key || '').toUpperCase()]?.f?.[field]?.[1]) || 0;
    return Math.max(secs(), Math.max(Number(mine) || 0, kept) + 1);
  };

  // The device `existing` with the changes `given` (see devices.update), and whether the book is to be
  // told. Not async: it runs inside the step that saves it.
  function updated(existing, given, { fromBook, ownName, others, doc }) {
    const changes = { ...(typeof given === 'function' ? given(existing) : given) };
    if (typeof changes.alive === 'function') changes.alive = changes.alive(existing.alive || null);
    // The last counter the node took never goes back, also when this alive was read before the one kept.
    const took = Math.max(Number(existing.alive?.last_counter) || 0, Number(changes.alive?.last_counter) || 0);
    if (changes.alive && took) changes.alive = { ...changes.alive, last_counter: took };
    if (ownName && changes.name) changes.name = cleanName(changes.name);
    for (const kind of ['heard', 'alive']) {        // what the node calls itself, from a message not read before
      const old = existing[kind] || {};
      if (!changes[kind]?.name) continue;
      const said = cleanName(changes[kind].name);
      changes[kind] = { ...changes[kind], name: said };
      if (!said || (changes[kind].boot === old.boot && changes[kind].sequence === old.sequence)) continue;
      // An announce has room for 16 bytes: a name that long may be cut off, before a letter of up to four.
      changes.nodeName = said + (kind === 'heard' && new TextEncoder().encode(said).length > 12 ? '…' : '');
    }
    if (ownName && (existing.name || others.some((d) => d.name.toLowerCase() === String(changes.name || '').trim().toLowerCase()))) delete changes.name;
    const next = { ...existing, ...changes, id: existing.id, node: existing.node };
    if ('region' in changes) {
      next.region = String(changes.region || '').trim() === '' && next.key ? '' : validRegion(changes.region);
      if (next.region === null) throw new Error('A region is its IATA code: 2 to 8 letters or digits.');
    }
    if ('name' in changes) {
      next.name = String(changes.name || '').trim();
      if (next.name && others.some((d) => d.name.toLowerCase() === next.name.toLowerCase())) {
        throw new Error(`A node named ${next.name} already exists.`);
      }
    }
    let carried = false;
    const at = { ...(existing.bookAt || {}) };
    for (const f of BOOK_FIELDS) {
      const confirmed = f === 'name' && !fromBook && next.name && standsIn(existing);   // now the owner's
      if (!(f in changes) || (!confirmed && same(next[f], existing[f]) && fromBook?.[f] === undefined)) continue;
      if (f === 'name' && ownName && at.name >= UNDATED_NAME_AT) { at.cleared = at.name; delete at.name; }
      at[f] = fromBook?.[f] ?? (f === 'name' && ownName ? (Number(at[f]) || 0) + OWN_NAME_AT : stampOver(doc, existing.key, f, at[f]));
      carried = true;
    }
    if (carried) next.bookAt = at;
    if ('relayPaths' in changes && !fromBook) {   // a path dropped here stays dropped when the book has it
      const gone = { ...(existing.relayPathsGone || {}) };
      for (const r of Object.keys(existing.relayPaths || {})) if (!next.relayPaths?.[r]) gone[r] = secs();
      for (const r of Object.keys(next.relayPaths || {})) delete gone[r];
      next.relayPathsGone = gone;
    }
    const tell = !fromBook && Boolean(existing.key)
      && (carried || ['relayHears', 'relayPaths'].some((f) => f in changes && !same(next[f], existing[f])));
    return { record: stamp(next, existing), tell };
  }

  // Reads the device, changes it with `act` (not async) and saves it, as one step: another job or tab
  // comes before it or after it, never in between.
  const oneStep = (node, act) => db.change('devices', me, String(node || '').toUpperCase(), (existing) => {
    if (!existing) throw new Error('No such node.');
    return act(existing);
  });

  // -- devices -------------------------------------------------------------------------------

  const devices = Object.freeze({
    async list() {
      return (await db.list('devices', me)).sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : 0));
    },
    get: (node) => db.get('devices', me, String(node || '').toUpperCase()),

    // `bookAt`: the stamps of a node taken from the book; otherwise a name is stamped now, or as the
    // node's own (`ownName`), which never wins over one the owner gave it in another tool.
    async add({ node, key = null, name = '', region, notes = '', bookAt = null, ownName = false }) {
      const whole = String(key || (String(node).length === 64 ? node : '') || '').toUpperCase() || null;
      const id = String(node || '').toUpperCase().slice(0, 8);
      if (!NODE.test(id)) throw new Error('A node is named by the first 8 hex characters of its public key.');
      if (whole && !KEY.test(whole)) throw new Error('A public key is 64 hex characters.');
      // mcc3 (lou-20 and later) is keyed by the node alone: a whole key needs no region. A
      // region (IATA) is only for the old scheme of lou-19 and older (IATA-2).
      const r = String(region || '').trim() === '' && whole ? '' : validRegion(region);
      if (r === null) throw new Error('A node needs its whole public key (64 hex), or for lou-19 and older its IATA code, e.g. JKG.');
      const all = await devices.list();
      const clean = ownName ? cleanName(name) : String(name || '').trim();
      if (all.some((d) => d.id === id)) throw new Error('That node is already in the list.');
      if (clean && all.some((d) => d.name.toLowerCase() === clean.toLowerCase())) {
        throw new Error(`A node named ${clean} already exists.`);
      }
      const record = stamp({
        id, node: id, key: whole, name: clean, region: r, notes: String(notes || '').trim(), ver: null,
        lastSent: null, lastHeard: null, lastResult: null, reads: {}, fleet: null, observerId: null,
        bookAt: bookAt || (clean ? { name: ownName ? OWN_NAME_AT : await bookStamp(whole, 'name') } : {}),
      });
      await db.change('devices', me, id, (was) => {     // another tab may have added it since `all` was read
        if (was) throw new Error('That node is already in the list.');
        return record;
      });
      if (!bookAt && whole) bookChanged();
      return record;
    },

    // `fromBook`: the change comes from the book, with its stamps ({ field: t }); it is not written back.
    // `ownName`: a new name is the one the node gave itself. It only fills an empty one, when no
    // other node has it, looked at here
    // and not by the caller, whose device may be from before an answer or a merge.
    // `alive` can be a function of the alive kept at that moment: a send that knows one thing of it (its
    // state, its relaying) must not put back an older last_counter.
    // `given` itself can be a function (not async) of the whole device kept at that moment: for a change
    // that builds on what is there (one relay's entry among several, a count).
    // Read, changed and saved as one step: a node removed or changed meanwhile stays so. What it is
    // compared with, the other nodes' names and the book, is read before that step.
    async update(node, given, { fromBook = null, ownName = false } = {}) {
      const id = String(node || '').toUpperCase();
      const open = typeof given === 'function';         // what it changes is known only inside the step
      const others = open || 'name' in given ? (await devices.list()).filter((d) => d.id !== id) : [];
      const doc = open || BOOK_FIELDS.some((f) => f in given) ? (await book.state()).doc : null;
      let tell = false;
      const record = await oneStep(id, (existing) => {
        const out = updated(existing, given, { fromBook, ownName, others, doc });
        tell = out.tell;
        return out.record;
      });
      if (tell) bookChanged();
      return record;
    },

    // As update, or null when the node is gone: for a job that asked somebody else meanwhile.
    async updateListed(node, changes, options) {
      try {
        return await devices.update(node, changes, options);
      } catch (e) {
        if (await devices.get(node)) throw e;
        return null;
      }
    },

    // The mcc3 counter for the node's next command, stored before it is sent:
    // max(now in seconds, highest known + 1), the highest from what was sent and from its alive.
    async nextCounter(node, nowSecs = Math.floor(now() / 1000)) {
      return (await oneStep(node, (d) => {
        const known = Math.max(Number(d.counter) || 0, Number(d.alive?.last_counter) || 0);
        return stamp({ ...d, counter: Math.max(nowSecs, known + 1) }, d);
      })).counter;
    },

    // The counter for the next forward through this node as a relay, stored before it is sent
    // and kept apart from its command counter: max(now in seconds, last + 1).
    async nextForwardCounter(node, nowSecs = Math.floor(now() / 1000)) {
      return (await oneStep(node, (d) => stamp(
        { ...d, forwardCounter: Math.max(nowSecs, (Number(d.forwardCounter) || 0) + 1) }, d))).forwardCounter;
    },

    // A forgotten node leaves its groups too.
    async remove(node) {
      const id = String(node || '').toUpperCase();
      await db.remove('devices', me, id);
      for (const g of await db.list('groups', me)) {
        if (!g.members.includes(id)) continue;
        try { await groups.change(g.id, { remove: [id] }); } catch (e) { if (await db.get('groups', me, g.id)) throw e; }   // the group removed meanwhile
      }
    },

    // Keep what a node answered to a read. A refusal, a bad signature or silence is never
    // stored and clears nothing: the last good answer stays, with its age.
    async rememberRead(node, command, reply, verified = null) {
      const key = String(command).split(/\s+/).filter(Boolean).join(' ');
      return oneStep(node, (d) => stamp({ ...d, reads: { ...(d.reads || {}), [key]: { reply, at: iso(), verified } } }, d));
    },
  });

  // -- groups (RM-4): a send to a group is one signed per-node command each, never a broadcast

  const groups = Object.freeze({
    async list() {
      const known = new Set((await devices.list()).map((d) => d.id));
      return (await db.list('groups', me))
        .map((g) => ({ ...g, members: g.members.filter((m) => known.has(m)) }))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
    },
    async get(name) {
      return (await groups.list()).find((g) => g.id === validName(name)) || null;
    },
    async create(name, members = []) {
      const id = validName(name);
      if (!id) throw new Error("A group's name is one word: letters, digits, - _ .");
      return db.change('groups', me, id, (existing) => {
        if (existing) throw new Error(`A group named ${id} already exists.`);
        return stamp({ id, members: [...new Set(members.map((m) => String(m).toUpperCase()))] });
      });
    },
    async change(name, { add = [], remove = [] } = {}) {
      const out = new Set(remove.map((m) => String(m).toUpperCase()));
      return db.change('groups', me, validName(name) || '', (existing) => {
        if (!existing) throw new Error(`No group named ${name}.`);
        const members = [...new Set([...existing.members, ...add.map((m) => String(m).toUpperCase())])].filter((m) => !out.has(m));
        return stamp({ ...existing, members }, existing);
      });
    },
    async remove(name) {
      const id = validName(name);
      if (!id || !(await db.get('groups', me, id))) throw new Error(`No group named ${name}.`);
      await db.remove('groups', me, id);
    },
  });

  // -- command sets ----------------------------------------------------------------------------

  const cleanSteps = (steps) => steps.map((s) => String(s).trim()).filter(Boolean);
  const sets = Object.freeze({
    // { name: [steps] }: the shipped sets until removed or replaced, then the owner's.
    async list() {
      const stored = await db.list('sets', me);
      const out = {};
      for (const [name, steps] of Object.entries(defaultSets)) out[name] = cleanSteps(steps);
      for (const s of stored) out[s.id] = cleanSteps(s.steps);
      return Object.fromEntries(Object.entries(out).filter(([, steps]) => steps.length)
        .sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async save(name, steps) {
      const id = validName(name);
      if (!id) throw new Error("A set's name is one word: letters, digits, - _ .");
      const clean = cleanSteps(steps);
      if (!clean.length) throw new Error('A set needs at least one command.');
      if (clean.length > SET_STEPS) throw new Error(`A set has at most ${SET_STEPS} commands.`);
      const existing = await db.get('sets', me, id);
      const record = stamp({ id, steps: clean }, existing);
      await db.put('sets', record);
      return record;
    },
    async remove(name) {
      const id = validName(name);
      if (!id || !(id in await sets.list())) throw new Error(`No set named ${name}.`);
      const existing = await db.get('sets', me, id);
      await db.put('sets', stamp({ id, steps: [] }, existing));
    },
  });

  // -- history ---------------------------------------------------------------------------------

  const ROADS = ['mqtt', 'mesh', 'relay'];
  // What an event keeps of a send through a relay: which relay (8 hex), the route asked for, the
  // relay's status in words (null: the relay said nothing), how it sent (0 nothing, 1 direct,
  // 2 flood) and how well it heard the answer (dB). null for anything else.
  const relayShape = (r) => {
    if (!r || typeof r !== 'object' || !NODE.test(String(r.node || '').toUpperCase())) return null;
    const word = (v) => (typeof v === 'string' && /^[\w-]{1,24}$/.test(v) ? v : null);
    const num = (v) => (Number.isFinite(v) ? v : null);
    return { node: String(r.node).toUpperCase(), route: word(r.route), status: word(r.status), sent: num(r.sent), snr: num(r.snr) };
  };
  // What an event keeps of a command that restarts the node (W-73, W-74): how its watch ended,
  // after how long, and after an update the version it runs, the build it named, whether they
  // match and what `get ota` said. null for anything else.
  const RESTART_STATES = ['back', 'notBack', 'noRestart', 'stopped'];
  const restartShape = (r) => {
    if (!r || typeof r !== 'object' || !RESTART_STATES.includes(r.state)) return null;
    const num = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
    const text = (v) => (typeof v === 'string' && v.length <= 160 ? v : null);
    return { state: r.state, afterSecs: num(r.afterSecs), waitedSecs: num(r.waitedSecs), gone: r.gone === true,
      version: text(r.version), target: text(r.target), updated: typeof r.updated === 'boolean' ? r.updated : null, ota: text(r.ota) };
  };
  const FIELDS = ['at', 'batch', 'node', 'region', 'command', 'topic', 'code', 'codeName', 'reply', 'verified', 'note', 'road', 'relay', 'advice', 'tookMs', 'restart'];
  const shape = (event) => {
    const out = { v: SCHEMA };
    for (const f of FIELDS) out[f] = event[f] ?? null;
    out.note = out.note || '';
    out.road = ROADS.includes(out.road) ? out.road : 'mqtt';
    out.relay = out.road === 'relay' ? relayShape(out.relay) : null;
    out.restart = restartShape(out.restart);
    out.tookMs = Number.isFinite(out.tookMs) && out.tookMs >= 0 ? Math.round(out.tookMs) : null;   // send to answer, or to giving up
    out.advice = Array.isArray(out.advice) ? ADVICE.filter((word) => out.advice.includes(word)) : [];   // what silence.js said
    if (out.node) out.node = String(out.node).toUpperCase();
    return out;
  };
  // An imported event, or null when a field is not what this app writes (W-12): a crafted file
  // cannot put a non-boolean `verified`, a node id that is not 8 hex, or kilobytes of text into
  // the history the node screen derives its facts from.
  const str = (v, max) => v === null || v === undefined || (typeof v === 'string' && v.length <= max);
  const importable = (r) => {
    if (!r || typeof r !== 'object') return null;
    if (typeof r.id !== 'string' || !/^[\w.-]{1,64}$/.test(r.id)) return null;
    if (typeof r.at !== 'string' || !/^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/.test(r.at)) return null;
    if (typeof r.command !== 'string' || r.command.length > 400) return null;
    if (r.node != null && !NODE.test(String(r.node).toUpperCase())) return null;
    if (r.code != null && !(Number.isInteger(r.code) && r.code >= 0)) return null;
    if (![true, false, null, undefined].includes(r.verified)) return null;
    if (![null, undefined, ...ROADS].includes(r.road)) return null;
    if (r.relay != null && relayShape(r.relay) === null) return null;
    if (r.restart != null && restartShape(r.restart) === null) return null;
    if (!(str(r.reply, 4000) && str(r.note, 400) && str(r.region, 8) && str(r.topic, 200)
      && str(r.codeName, 60) && str(r.batch, 64))) return null;
    return r;
  };
  const newestFirst = (a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : (a.at < b.at ? 1 : -1));

  const history = Object.freeze({
    // One event, written once. Returns it with its id.
    async append(event) {
      const ms = now();
      const at = event.at || new Date(ms).toISOString();
      const record = { ...shape({ ...event, at }), owner: me, id: eventId(ms), created: at, updated: at };
      if (typeof record.command !== 'string') throw new Error('A history event names its command.');
      await db.put('history', record);
      return record;
    },
    // Newest first. `node` (8 hex, or 'all' for the region-wide summaries), `result`
    // ('ok' | 'refused' | 'silent' | 'forged'), `since` (ISO), `limit`.
    async list({ node = null, result = null, since = null, limit = null } = {}) {
      let rows = (await db.list('history', me)).sort(newestFirst);
      if (node === 'all') rows = rows.filter((r) => r.node === null);
      else if (node) rows = rows.filter((r) => r.node === String(node).toUpperCase());
      if (result) rows = rows.filter((r) => resultKind(r) === result);
      if (since) rows = rows.filter((r) => r.at > since);
      return limit ? rows.slice(0, limit) : rows;
    },
    // Merge another export: events already here (same id) are skipped, never overwritten.
    // Returns { added, skipped, foreign } (foreign: events of another key, left out).
    async import(records) {
      if (!Array.isArray(records)) throw new Error('A history file holds a list of events.');
      let added = 0; let skipped = 0; let foreign = 0;
      for (const r of records) {
        if (!importable(r)) {
          skipped += 1;
          continue;
        }
        if (r.owner && String(r.owner).toUpperCase() !== me) { foreign += 1; continue; }
        if (await db.get('history', me, r.id)) { skipped += 1; continue; }
        await db.put('history', { ...shape(r), owner: me, id: r.id, created: r.at, updated: r.at });
        added += 1;
      }
      return { added, skipped, foreign };
    },
  });

  // -- meta ------------------------------------------------------------------------------------

  const meta = Object.freeze({
    async get(id) { return (await db.get('meta', me, id))?.value; },
    async set(id, value) {
      const existing = await db.get('meta', me, id);
      await db.put('meta', stamp({ id, value }, existing));
    },
    // Read, change (`act` is not async) and save as one step, as devices.update. Returns the new value.
    async change(id, act) {
      return (await db.change('meta', me, id, (existing) => stamp({ id, value: act(existing?.value) }, existing))).value;
    },
  });

  // -- readings: the command server's sealed history, opened (W-65g) ---------------------------

  const pad10 = (t) => String(Math.max(0, Math.floor(t))).padStart(10, '0');
  const nodeKeyOf = (key) => {
    const k = String(key || '').toUpperCase();
    if (!KEY.test(k)) throw new Error('A public key is 64 hex characters.');
    return k;
  };
  const readings = Object.freeze({
    idOf: (p) => `${p.node}:${pad10(p.arrival)}:${p.kind}:${p.kind === 'O' ? '' : `${p.boot}.${p.sequence}`}`,
    // The newest arrival asked about for this node (any record, opened or not), or null.
    async cursor(key) { return (await meta.get(`readings.${nodeKeyOf(key)}`)) ?? null; },
    // Keep `points` (one transaction) and move the cursor forward to `seenTo`.
    async add(key, points, seenTo = null) {
      const k = nodeKeyOf(key);
      const rows = points.map((p) => ({ ...p, node: k, owner: me, id: readings.idOf({ ...p, node: k }) }));
      if (rows.length) await db.putAll('readings', rows);
      if (seenTo !== null) await meta.change(`readings.${k}`, (was) => Math.max(was ?? seenTo, seenTo));
    },
    // Oldest first, arrival from..to inclusive (Unix seconds).
    list: (key, from = 0, to = 0xffffffff) => {
      const k = nodeKeyOf(key);
      return db.range('readings', me, `${k}:${pad10(from)}`, `${k}:${pad10(to)}:\uffff`);
    },
    // Forget what arrived before `before` (Unix seconds); returns how many.
    async prune(key, before) {
      const old = await readings.list(key, 0, before - 1);
      for (const r of old) await db.remove('readings', me, r.id);
      return old.length;
    },
  });

  // -- the owner's node book (W-42) --------------------------------------------------------------
  // What this browser keeps of it: the last merge with the owner's adds and removals since, and
  // whether it is on. The sync itself is lib/book/sync.js.

  const entryOf = (state, key) => {
    const k = String(key || '').toUpperCase();
    if (!KEY.test(k)) throw new Error('A public key is 64 hex characters.');
    state.doc.nodes[k] ||= { added: null, removed: null, f: {} };
    return state.doc.nodes[k];
  };
  const bookState = (kept) => ({ lastCounter: 0, lastSync: 0, lastWrite: 0, dirty: false, ...kept, doc: kept?.doc ? cleanBook(kept.doc) : emptyBook() });
  const book = Object.freeze({
    async state() {
      return bookState(await meta.get(BOOK_STATE));
    },
    save: (state) => meta.set(BOOK_STATE, state),
    // Read, change (`change` is not async) and save as one step, so that nothing done at the same
    // time, here or in another tab, is lost.
    async update(change) {
      const record = await db.change('meta', me, BOOK_STATE, (existing) => stamp(
        { id: BOOK_STATE, value: change(bookState(existing?.value)) }, existing));
      return record.value;
    },
    async enabled() { return (await meta.get('book.enabled')) !== false; },
    setEnabled: (on) => meta.set('book.enabled', Boolean(on)),
    // The owner added the node with this whole key (by key, or adopting a found node): listed again
    // even after a removal, and no longer kept out on this device (lib/discovery's META.ignored).
    // In the same second as a removal, the later act wins (added = removed + 1).
    async added(key, t = secs()) {
      await meta.change('disc.ignored', (ignored) => (ignored || []).filter((n) => n !== String(key).toUpperCase().slice(0, 8)));
      await book.update((state) => {
        const e = entryOf(state, key);
        e.added = Math.max(e.added || 0, t, (e.removed || 0) + 1);
        return state;
      });
      bookChanged();
    },
    // The owner removed it: it stays out, heard again or not, until the owner adds it back.
    async removed(key, t = secs()) {
      await book.update((state) => {
        const e = entryOf(state, key);
        e.removed = Math.max(e.removed || 0, t, (e.added || 0) + 1);
        return state;
      });
      bookChanged();
    },
    // The ids (8 hex) of the nodes the owner removed: discovery and adopt leave them out.
    async removedNodes() {
      const { doc } = await book.state();
      return new Set(Object.entries(doc.nodes).filter(([, e]) => !listed(e)).map(([k]) => k.slice(0, 8)));
    },
    on(fn) { bookListeners.add(fn); return () => bookListeners.delete(fn); },
  });

  return Object.freeze({ owner: me, devices, groups, sets, history, meta, book, readings, stores: STORES });
}

// What an event says: 'ok', 'refused', 'silent' (no answer), 'forged' (a bad signature), or
// 'summary' for a region-wide send's count line.
export function resultKind(event) {
  if (event.node === null && event.code === null && event.note) return 'summary';
  if (event.verified === false) return 'forged';
  // A command that restarts the node (W-73, W-74): its boot alive, not its answer, says how it went.
  const r = event.restart;
  if (r && (event.code === null || event.code === undefined || event.code === 0)) {
    if (r.state === 'back') return r.updated === false ? 'notUpdated' : 'ok';
    if (r.state === 'notBack') return 'notBack';
  }
  if (event.code === null || event.code === undefined) return 'silent';
  return event.code === 0 ? 'ok' : 'refused';
}

// (facts, raw) from a device's reads and its history, as facts.derive does: the newest answer
// per key wins; nothing is taken from an answer whose signature failed; an unsigned one counts
// and says so. `parseFacts` is rules.parseFacts.
export function deriveFacts(device, events, parseFacts) {
  const answers = Object.entries(device?.reads || {}).map(([command, r]) => [r.at, command, r.reply, r.verified, true]);
  for (const e of events) {
    if (e.code === 0 && e.command) answers.push([e.at, e.command, e.reply || 'OK', e.verified, false]);
  }
  answers.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const facts = {};
  const raw = {};
  for (const [at, cmd, reply, verified, kept] of answers) {
    if (verified === false) continue;
    const command = cmd.split(/\s+/).filter(Boolean).join(' ');
    const parsed = parseFacts(command, reply);
    if (parsed === null) {
      if (kept) raw[command] = { reply, at, verified };
      continue;
    }
    for (const [key, value] of Object.entries(parsed)) facts[key] = { value, at, source: command, verified };
  }
  return { facts, raw };
}
