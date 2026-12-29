// Where key records live: one record per key, keyed by its public key (`id`), so a second key
// (profiles, later) needs no migration. The interface is six async functions; the browser
// passes IndexedDB, the tests the in-memory one.
//
//   get(id) -> record | undefined     put(record)     remove(id)     list() -> [record]
//   change(id, act) -> the new record           replaceAll(act) -> the new record
//
// `change` gives the stored record to `act` and saves what that returns, in one step: no other tab comes
// in between, and either all of it is stored or nothing is. A record returned with another id takes the
// place of the first. `act` is not async (a transaction does not wait): encrypt before it, and look in it
// whether the record is still the one that was encrypted for. When `act` throws, or the record is gone,
// nothing is stored. `replaceAll` is the same for the whole store: `act` gets the list, empty or not, and the
// record it returns takes the place of every one in it.
//
// A record holds only ciphertext and bookkeeping, never a seed:
//   { id, created, source: 'created' | 'imported',
//     wraps: { passphrase: <sealed backup record>, prf?: { credentialId, salt, nonce, ciphertext } },
//     backup: null | { at, form: 'file' | 'confirmed' },   ('confirmed': before 2026-11-17)
//     settings: { autoLockMinutes: 5 | 15 | 60 | null },
//     persist: null | { at, granted },
//     next?: { id, created, wrap: <sealed backup record>, local: <hex, sealed under this key>, backup },
//                                     the next key while a replacement on the nodes is under way
//     replaced?: [{ id, at, wrap: <sealed backup record> }] }   keys this one replaced, kept sealed

export const DB_NAME = 'mccontrol-key';
const STORE = 'keys';

export const CHANGED = 'The key was changed in another tab. Nothing was saved; try again.';

const changed = (record, act) => {
  if (!record) throw new Error(CHANGED);
  return act(record);
};

const clone = (value) => (value === undefined ? undefined : structuredClone(value));

export function memoryStorage() {
  const rows = new Map();
  return Object.freeze({
    async get(id) { return clone(rows.get(id)); },
    async put(record) { rows.set(record.id, clone(record)); },
    async change(id, act) {
      const next = changed(clone(rows.get(id)), act);
      rows.set(next.id, clone(next));
      if (next.id !== id) rows.delete(id);
      return next;
    },
    async replaceAll(act) {
      const next = clone(act([...rows.values()].map(clone)));
      rows.clear();
      rows.set(next.id, next);
      return clone(next);
    },
    async remove(id) { rows.delete(id); },
    async list() { return [...rows.values()].map(clone); },
  });
}

const done = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

// `idb` is the browser's `indexedDB`. A database of its own, so the key's schema version never
// collides with the history's or the devices'.
export function indexedDbStorage(idb, name = DB_NAME) {
  let opened = null;
  const db = () => {
    if (!opened) {
      const request = idb.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
      opened = done(request);
    }
    return opened;
  };
  const run = async (mode, act) => {
    const tx = (await db()).transaction(STORE, mode);
    const result = done(act(tx.objectStore(STORE)));
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('The key store refused the change.'));
    });
    return result;
  };
  // Read (`read`), then change and write (`write`) in one transaction.
  const step = async (read, write) => {
    const tx = (await db()).transaction(STORE, 'readwrite');
    const s = tx.objectStore(STORE);
    let next;
    let refused = null;
    read(s).onsuccess = (e) => {
      try {
        next = write(e.target.result, s);
      } catch (error) {
        refused = error;
        tx.abort();
      }
    };
    // A write the browser refuses (a full disk) aborts the whole transaction, the other writes with it.
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(refused || tx.error || new Error('The key store refused the change.'));
    });
    return next;
  };
  return Object.freeze({
    get: (id) => run('readonly', (s) => s.get(id)),
    put: (record) => run('readwrite', (s) => s.put(record)).then(() => undefined),
    change: (id, act) => step((s) => s.get(id), (record, s) => {
      const next = changed(record, act);
      s.put(next);
      if (next.id !== id) s.delete(id);
      return next;
    }),
    replaceAll: (act) => step((s) => s.getAll(), (records, s) => {
      const next = act(records);
      s.put(next);
      for (const r of records) if (r.id !== next.id) s.delete(r.id);
      return next;
    }),
    remove: (id) => run('readwrite', (s) => s.delete(id)).then(() => undefined),
    list: () => run('readonly', (s) => s.getAll()),
  });
}
