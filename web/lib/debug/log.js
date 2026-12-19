// The debug log (planning/mccontrol/debug-report-plan-20261219.md): what happened in the page that
// no store keeps: errors, toasts, status line changes, and the UI's decisions (each road option per
// node, enabled or not, and why). Bounded: at most `maxEvents` entries and about `maxBytes` of JSON,
// the oldest out first; decisions keep the latest per scope and option. Pure: the page's wiring
// (ui/debug.js) gives it a clock and saves what `sealed(handle)` returns.
//
//   const log = createDebugLog({ now, maxEvents, maxBytes })
//   log.add(kind, fields)              one entry { at, kind, ...fields }
//   log.decide(scope, option, value)   the latest decision: { disabled, why } for scope/option
//   log.snapshot()                     { version, events, decisions } (copies)
//   log.restore(snapshot)              merge a saved one under what this page added since
//   log.clear()
//   log.dirty / log.saved()            changed since the last save
//   sealLog(handle, snapshot) -> bytes      openLog(handle, bytes) -> snapshot (throws on a forgery)
import { fromUtf8, utf8 } from '../bytes.js';

export const LOG_VERSION = 1;
export const MAX_EVENTS = 1000;
export const MAX_BYTES = 2 * 1024 * 1024;

const sizeOf = (x) => JSON.stringify(x).length;

export function createDebugLog({ now = () => Date.now(), maxEvents = MAX_EVENTS, maxBytes = MAX_BYTES } = {}) {
  let events = [];
  let decisions = {};
  let bytes = 2;
  let dirty = false;
  const listeners = new Set();
  const changed = () => { dirty = true; for (const fn of listeners) { try { fn(); } catch { /* a listener's problem */ } } };

  function trim() {
    while (events.length > maxEvents) bytes -= sizeOf(events.shift()) + 1;
    while (events.length > 1 && bytes + sizeOf(decisions) > maxBytes) bytes -= sizeOf(events.shift()) + 1;
  }

  return {
    add(kind, fields = {}) {
      const e = { at: new Date(now()).toISOString(), kind: String(kind), ...fields };
      events.push(e);
      bytes += sizeOf(e) + 1;
      trim();
      changed();
      return e;
    },
    decide(scope, option, value) {
      const s = decisions[scope] || (decisions[scope] = {});
      const old = s[option];
      const next = { ...value, at: new Date(now()).toISOString() };
      if (old && old.disabled === next.disabled && old.why === next.why) return;   // the same verdict again: no write
      s[option] = next;
      changed();
    },
    snapshot: () => structuredClone({ version: LOG_VERSION, events, decisions }),
    restore(saved) {
      if (!saved || saved.version !== LOG_VERSION) return;
      const mine = events;
      events = [...(Array.isArray(saved.events) ? saved.events : []), ...mine];
      bytes = sizeOf(events);
      const merged = { ...(saved.decisions || {}) };
      for (const [scope, opts] of Object.entries(decisions)) merged[scope] = { ...(merged[scope] || {}), ...opts };
      decisions = merged;
      trim();
    },
    clear() { events = []; decisions = {}; bytes = 2; changed(); },
    get dirty() { return dirty; },
    saved() { dirty = false; },
    size: () => bytes + sizeOf(decisions),
    count: () => events.length,
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

// Sealed under the key's local seal (ChaCha20-Poly1305 under HKDF(seed, "mccontrol-web/local")):
// it opens only while that key is unlocked.
export const sealLog = (handle, snapshot) => handle.sealLocal(utf8(JSON.stringify(snapshot)));
export const openLog = (handle, sealed) => JSON.parse(fromUtf8(handle.openLocal(sealed)));
