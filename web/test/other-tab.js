// Another tab with the same stored values. It makes the bad moment certain instead of likely: each time
// the tab under test has looked at the record `id`, the other tab changes it, before the first tab gets
// to go on. Code that reads and saves in two steps then always writes over that change.
//
// `act(record, n)` is what the other tab does to the record, the n-th time. Give `db` to the tab under
// test. `sleep()` until the test has made its records, then `wake()`.
export function otherTab(db, store, id, act) {
  let n = 0;
  let awake = true;
  const strike = async (owner) => {
    if (!awake) return;
    const next = act(await db.get(store, owner, id), n += 1);
    if (next) await db.put(store, { ...next, owner, id });
  };
  return {
    times: () => n,
    sleep() { awake = false; },
    wake() { awake = true; },
    db: {
      ...db,
      async get(s, owner, i) { const r = await db.get(s, owner, i); if (s === store && i === id) await strike(owner); return r; },
      async list(s, owner) { const r = await db.list(s, owner); if (s === store) await strike(owner); return r; },
      // One step: the other tab comes before it (or after it), never inside.
      async change(s, owner, i, f) { if (s === store && i === id) await strike(owner); return db.change(s, owner, i, f); },
    },
  };
}
