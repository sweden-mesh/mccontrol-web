// The owner's node book (W-42) in the browser: read at unlock, merged with what this browser
// knows, taken into the stores, and written back retained when it changed. A port of the sync in
// mccontrol-cli (actions.book_sync); the format and rules are lib/protocol/book.js and the design
// note planning/mccontrol/w42-book-design-20261130.md. Nothing is sent on the air: the book goes
// to the command server only, sealed, on a topic only this key can name.
//
//   const sync = createBookSync({ stores, ring, config });
//   sync.start()       at unlock: one sync now, then a write 60 s after each change
//   sync.stop()        at lock: nothing more is read or written (a change waiting stays marked)
//   sync.flush()       at pagehide: one more try for a change still waiting
//   sync.run()         one sync now: { state, nodes, removed, took }; state 'off' | 'locked' |
//                      'written' | 'unchanged' | 'waiting' (the minute between writes) | 'too-big'
//                      (nothing written; the owner is told) | 'refused' (the server keeps no book)
//   sync.turnOff()     the server's copy cleared with an empty retained message, then off
//   sync.turnOn()      on again, and a sync now
//   sync.on(fn)        fn(result) after each run; returns unsubscribe
//
// `ring` is { handle(), hold() } as the jobs have it; `config()` the command server's settings.
import {
  MIN_WRITE_GAP_SECS, REWRITE_AFTER_DAYS, TooBig, empty, listed, merge, newer, prune, same, sealBook, stamped,
} from '../protocol/book.js';
import { withBook as realWithBook } from '../protocol/plane.js';
import { BOOK_FIELDS } from '../store/index.js';
import { META as DISCOVERY } from '../discovery/index.js';

export const WRITE_DELAY_MS = MIN_WRITE_GAP_SECS * 1000;
const KEY = /^[0-9A-F]{64}$/;
const epoch = (iso) => {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
};
const isoOf = (t) => new Date(t * 1000).toISOString();
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// 8 hex -> whole key, from the devices and the Observers that caught them.
function relayKeys(devices) {
  const out = {};
  for (const d of devices) for (const c of d.catchers || []) if (KEY.test(c.key || '')) out[c.key.slice(0, 8)] ||= c.key;
  for (const d of devices) if (d.key) out[d.node] = d.key.toUpperCase();
  return out;
}

// A device's book fields: { name: [value, t], ..., relayHears: { KEY: [v, t] }, relayPaths: { KEY: [v, t] } }.
function deviceFields(d, keys) {
  const at = d.bookAt || {};
  const f = {};
  for (const name of BOOK_FIELDS) {
    let value = d[name];
    if (name === 'name' ? !value : value === undefined || (value === null && name !== 'relayChoice')) continue;
    if (name === 'relayChoice' && value) {
      const relay = keys[value.relay];
      if (!relay) continue;
      value = { relay, route: value.route };
    }
    f[name] = [value, at[name] || 0];
  }
  const hears = {};
  for (const [r, v] of Object.entries(d.relayHears || {})) {
    if (keys[r] && v) hears[keys[r]] = [{ hears: v.hears, snr: v.snr ?? null }, epoch(v.at)];
  }
  if (Object.keys(hears).length) f.relayHears = hears;
  const paths = {};
  for (const [r, p] of Object.entries(d.relayPaths || {})) {
    if (keys[r] && p) paths[keys[r]] = [{ len: p.pathLen, path: String(p.path).toLowerCase() }, epoch(p.at)];
  }
  for (const [r, t] of Object.entries(d.relayPathsGone || {})) if (keys[r] && !paths[keys[r]]) paths[keys[r]] = [null, t];
  if (Object.keys(paths).length) f.relayPaths = paths;
  return f;
}

// The book as this browser has it: the last merge with the owner's adds and removals since, and
// each device's fields over it (the newer stamp wins, as in any merge). A device from before the
// book is added as of when it was added here.
export async function bookLocal(stores) {
  const devices = await stores.devices.list();
  const keys = relayKeys(devices);
  const { doc: kept } = await stores.book.state();
  const local = empty();
  for (const d of devices) {
    const key = String(d.key || '').toUpperCase();
    if (!KEY.test(key)) continue;
    local.nodes[key] = { added: key in kept.nodes ? null : epoch(d.created) || null, removed: null, f: deviceFields(d, keys) };
  }
  return merge(kept, local);
}

const wins = (remote, local) => newer(remote, local) === remote && JSON.stringify(remote) !== JSON.stringify(local);

// The merged book into the stores: a listed node not here is added (named when the name is free),
// a newer field replaces this one's, a node removed in the book is forgotten here. A node kept out
// on this device alone (discovery's undo, keepOut) is not added back. Returns how many devices changed.
export async function bookTake(stores, merged) {
  let took = 0;
  const keptOut = new Set((await stores.meta.get(DISCOVERY.ignored)) || []);
  for (const [key, e] of Object.entries(merged.nodes)) {
    if (!KEY.test(key)) continue;
    const node = key.slice(0, 8);
    const all = await stores.devices.list();
    let d = all.find((x) => String(x.key || '').toUpperCase() === key) || null;
    if (!d && all.some((x) => x.node === node)) continue;   // the same 8 characters: another key, or one kept without its key
    const f = isObj(e.f) ? e.f : {};
    if (!listed(e)) {
      if (d) { await stores.devices.remove(d.node); took += 1; }
      continue;
    }
    const fresh = !d;
    if (!d) {
      if (keptOut.has(node)) continue;
      const want = stamped(f.name) && typeof f.name[0] === 'string' ? f.name[0].trim().slice(0, 40) : '';
      const name = want && !all.some((x) => x.name.toLowerCase() === want.toLowerCase()) ? want : '';
      d = await stores.devices.add({ node: key, key, region: '', name, bookAt: name ? { name: f.name[1] } : {} });
    }
    const mine = deviceFields(d, relayKeys(all));
    const changes = {};
    const stamps = {};
    const others = all.filter((x) => x.node !== d.node);
    for (const name of BOOK_FIELDS) {
      const got = f[name];
      if (!stamped(got) || !wins(got, mine[name] || [null, (d.bookAt || {})[name] || 0])) continue;
      let value = got[0];
      if (name === 'name' && (typeof value !== 'string' || others.some((x) => x.name.toLowerCase() === value.trim().toLowerCase()))) continue;
      if (name === 'ver' && typeof value !== 'string') continue;
      if (name === 'meshOnly' && ![true, false, null].includes(value)) continue;
      if (name === 'relayChoice') {
        if (value !== null && !(isObj(value) && KEY.test(value.relay || '') && typeof value.route === 'string')) continue;
        value = value && { relay: value.relay.slice(0, 8), route: value.route };
      }
      changes[name] = name === 'name' ? value.trim().slice(0, 40) : name === 'ver' ? value.slice(0, 60) : value;
      stamps[name] = got[1];
    }
    const hears = { ...(d.relayHears || {}) };
    for (const [relay, got] of Object.entries(isObj(f.relayHears) ? f.relayHears : {})) {
      if (!KEY.test(relay) || !stamped(got) || !isObj(got[0])) continue;
      const r8 = relay.slice(0, 8);
      const here = hears[r8];
      if (here && !wins(got, [{ hears: here.hears, snr: here.snr ?? null }, epoch(here.at)])) continue;
      hears[r8] = { hears: got[0].hears, snr: got[0].snr ?? null, at: isoOf(got[1]) };
    }
    if (JSON.stringify(hears) !== JSON.stringify(d.relayHears || {})) changes.relayHears = hears;
    const paths = { ...(d.relayPaths || {}) };
    const gone = { ...(d.relayPathsGone || {}) };
    for (const [relay, got] of Object.entries(isObj(f.relayPaths) ? f.relayPaths : {})) {
      if (!KEY.test(relay) || !stamped(got)) continue;
      const r8 = relay.slice(0, 8);
      const t = paths[r8] ? epoch(paths[r8].at) : (gone[r8] ?? -1);
      if (got[1] <= t) continue;
      const value = got[0];
      if (value === null) {
        delete paths[r8];
        gone[r8] = got[1];
      } else if (isObj(value) && Number.isInteger(value.len) && typeof value.path === 'string' && /^[0-9a-fA-F]*$/.test(value.path)) {
        paths[r8] = { pathLen: value.len, path: value.path.toUpperCase(), at: isoOf(got[1]) };
        delete gone[r8];
      }
    }
    if (JSON.stringify(paths) !== JSON.stringify(d.relayPaths || {})) changes.relayPaths = paths;
    if (JSON.stringify(gone) !== JSON.stringify(d.relayPathsGone || {})) changes.relayPathsGone = gone;
    if (Object.keys(changes).length) await stores.devices.update(d.node, changes, { fromBook: stamps });
    if (fresh || Object.keys(changes).length) took += 1;
  }
  return took;
}

export const realClock = Object.freeze({
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
});

export function createBookSync({
  stores, ring, config, connect, withBook = realWithBook, clock = realClock, by = 'web', writeDelayMs = WRITE_DELAY_MS,
  waitSecs = undefined,
}) {
  let running = false;
  let timer = null;
  let off = null;           // unsubscribe from the stores' changes while started
  let queue = Promise.resolve();
  const listeners = new Set();
  const secs = () => Math.floor(clock.now() / 1000);

  const schedule = (ms) => {
    if (timer !== null || !running) return;
    timer = clock.setTimeout(() => { timer = null; run().catch(() => {}); }, Math.max(0, ms));
  };
  const cancel = () => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
  };
  const tell = (result) => { for (const fn of listeners) { try { fn(result); } catch { /* a listener's problem */ } } return result; };

  async function once() {
    if (!(await stores.book.enabled())) return { state: 'off', nodes: null, removed: null, took: 0 };
    const handle = ring.handle();
    if (!handle) return { state: 'locked', nodes: null, removed: null, took: 0 };
    const release = ring.hold();
    try {
      return await withBook({ config: config(), handle, connect, waitSecs }, async (b) => {
        const state = await stores.book.state();
        const got = await b.read();
        const remote = got ? got.doc : null;
        const local = await bookLocal(stores);
        const merged = remote ? merge(local, remote) : local;
        const took = await bookTake(stores, merged);
        const now = secs();
        const fresh = await stores.book.state();           // an add or removal made meanwhile is kept
        const next = { ...fresh, doc: merge(fresh.doc, merged), lastSync: now,
          lastCounter: Math.max(fresh.lastCounter || 0, got ? got.counter : 0) };
        const need = (remote ? !same(merged, remote) : Object.keys(merged.nodes).length > 0)
          || (remote !== null && now - (Number(remote.at) || 0) > REWRITE_AFTER_DAYS * 86400);
        let result = 'unchanged';
        const since = now - (next.lastWrite || 0);          // below 0: the clock was ahead at the last write
        if (need && since >= 0 && since < MIN_WRITE_GAP_SECS) {
          result = 'waiting';
          next.dirty = true;
        } else if (need) {
          let out = null;
          try { out = await prune({ ...merged, at: now, by }); } catch (e) {
            if (!(e instanceof TooBig)) throw e;
            result = 'too-big';
          }
          if (out) {
            const counter = Math.max(now, (next.lastCounter || 0) + 1);
            await b.write(await sealBook(handle, out, counter));
            Object.assign(next, { lastCounter: counter, lastWrite: now, dirty: false });
            result = 'written';
          }
        } else next.dirty = false;
        await stores.book.save(next);
        if (result === 'waiting') schedule((next.lastWrite + MIN_WRITE_GAP_SECS - now) * 1000);
        const entries = Object.values(merged.nodes);
        return { state: result, nodes: entries.filter(listed).length, removed: entries.filter((e) => !listed(e)).length, took };
      });
    } catch (e) {
      if (e?.code === 'book-refused') return { state: 'refused', nodes: null, removed: null, took: 0 };
      throw e;
    } finally {
      release();
    }
  }

  // One at a time: a sync asked for while one runs follows it.
  function run() {
    const next = queue.then(() => once()).then(tell);
    queue = next.catch(() => {});
    return next;
  }

  async function changed() {
    const state = await stores.book.state();
    if (!state.dirty) await stores.book.save({ ...state, dirty: true });
    schedule(writeDelayMs);
  }

  return Object.freeze({
    run,
    async start() {
      if (running) return null;
      running = true;
      off = stores.book.on(() => { changed().catch(() => {}); });
      return run();
    },
    stop() {
      running = false;
      cancel();
      off?.();
      off = null;
    },
    // pagehide: a change still waiting gets one more try now (the minute between writes still holds).
    flush() {
      if (!running || timer === null) return null;
      cancel();
      return run().catch(() => null);
    },
    async turnOff() {
      const handle = ring.handle();
      if (!handle) throw new Error('The key is locked.');
      cancel();
      const release = ring.hold();
      try {
        await withBook({ config: config(), handle, connect, waitSecs }, (b) => b.write(''));
      } finally { release(); }
      await stores.book.setEnabled(false);
      const state = await stores.book.state();
      await stores.book.save({ ...state, dirty: false, lastSync: 0, lastWrite: 0 });
      return tell({ state: 'off', nodes: null, removed: null, took: 0 });
    },
    async turnOn() {
      await stores.book.setEnabled(true);
      return run();
    },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  });
}
