// A stand-in for the browser's IndexedDB: as much of it as lib/key/storage.js and lib/store/db.js use.
// What matters here is kept as in a browser: a transaction runs alone, all of it is stored or nothing
// is, and one that waits for anything but its own requests is over (TransactionInactiveError).
//
//   const idb = fakeIdb();
//   indexedDbStorage(idb)                     a tab
//   indexedDbStorage(idb.tab({ before }))     another tab on the same data, where `before(call)` is waited for
//                                             ahead of each transaction: do there what the other tab does, or
//                                             return a promise that never ends (the tab is closed)
//   idb.refuse = ({ store, op, value }) => Error | null     a write that the disk refuses
//
// `call` is { store, mode, n }, n counting the tab's transactions from 1.
const copy = (value) => (value === undefined ? undefined : structuredClone(value));
const named = (name, message) => Object.assign(new Error(message), { name });
const turn = () => new Promise((resolve) => { setImmediate(resolve); });

export function fakeIdb() {
  const databases = new Map();         // name -> { stores: Map(store -> { keyPath, rows: Map }), queue }
  const shared = { refuse: null };
  const text = (key) => JSON.stringify(key);

  function transaction(base, store, mode, before) {
    const tx = { error: null, oncomplete: null, onabort: null, onerror: null };
    const pending = [];
    let over = false;
    let aborted = false;
    let rows = null;
    const { keyPath } = base.stores.get(store);
    const keyOf = (value) => (Array.isArray(keyPath) ? keyPath.map((k) => value[k]) : value[keyPath]);
    const ask = (op, act, value) => {
      if (over) throw named('TransactionInactiveError', 'The transaction has finished.');
      if (mode === 'readonly' && op !== 'read') throw named('ReadOnlyError', 'The transaction is read-only.');
      const request = { result: undefined, error: null, onsuccess: null, onerror: null };
      pending.push({ request, op, act, value: copy(value) });
      return request;
    };
    const all = (f = () => true) => ask('read', () => [...rows.values()].filter(f).map(copy));
    tx.abort = () => {
      if (over) throw named('InvalidStateError', 'The transaction has finished.');
      aborted = true;
    };
    tx.objectStore = () => ({
      get: (key) => ask('read', () => copy(rows.get(text(key)))),
      getAll: () => all(),
      index: () => ({ getAll: (owner) => all((r) => r.owner === owner) }),
      put: (value) => ask('put', (v) => { rows.set(text(keyOf(v)), v); }, value),
      delete: (key) => ask('delete', () => { rows.delete(text(key)); }, key),
    });
    const run = async () => {
      rows = new Map(base.stores.get(store).rows);
      while (pending.length && !aborted) {
        const { request, op, act, value } = pending.shift();
        const error = op === 'read' ? null : shared.refuse?.({ store, op, value }) || null;
        if (error) {
          request.error = error;
          request.onerror?.({ target: request });
          tx.onerror?.({ target: request });
          tx.error = error;
          aborted = true;
        } else {
          request.result = act(value);
          request.onsuccess?.({ target: request });
        }
        await turn();
      }
      over = true;
      if (aborted) { tx.onabort?.({ target: tx }); return; }
      base.stores.get(store).rows = rows;
      tx.oncomplete?.({ target: tx });
    };
    Promise.resolve(before({ store, mode })).then(() => {
      base.queue = base.queue.then(run);
    });
    return tx;
  }

  const tab = ({ before = () => {} } = {}) => {
    let n = 0;
    return {
      open(name) {
        const request = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
        (async () => {
          await turn();
          const fresh = !databases.has(name);
          if (fresh) databases.set(name, { stores: new Map(), queue: Promise.resolve() });
          const base = databases.get(name);
          request.result = {
            objectStoreNames: { contains: (s) => base.stores.has(s) },
            createObjectStore: (s, { keyPath }) => { base.stores.set(s, { keyPath, rows: new Map() }); return { createIndex() {} }; },
            transaction: (s, mode = 'readonly') => transaction(base, s, mode, (call) => before({ ...call, n: n += 1 })),
          };
          if (fresh) request.onupgradeneeded?.({ target: request });
          request.onsuccess?.({ target: request });
        })();
        return request;
      },
    };
  };
  return Object.assign(shared, tab(), { tab });
}
