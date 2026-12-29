// Two tabs on one key store. The record holds the only copy of the owner's key (and of the next one
// while a replacement is under way), so nothing one tab saves may take away what the other tab stored.
//
// `atEveryMoment` lets the other tab act ahead of the first, the second, the third ... transaction of
// the tab under test, one run for each, so the test does not depend on where the gap is. All keys here
// are made for the test; nothing reaches a network or a radio.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createKeyring } from '../lib/key/keyring.js';
import { indexedDbStorage, memoryStorage } from '../lib/key/storage.js';
import { openSealed, publicKeyOf } from '../lib/key/backup.js';
import { fakeIdb } from './fake-idb.js';

const PASS = 'correct horse battery';
const NEW = 'another long passphrase';
const THIRD = 'a third long passphrase';
const fast = { iterations: 1000 };
const rings = [];
const ringOn = (idb) => { const r = createKeyring({ storage: indexedDbStorage(idb), ...fast }); rings.push(r); return r; };
after(() => { for (const r of rings) r.lock(); });      // an auto-lock timer would keep the test running

// What is stored, each key opened: { records, inUse, next, replaced } with the public key that really
// comes out of each sealed copy, or 'lost' when none of `passes` opens it or another key comes out.
async function stored(idb, ...passes) {
  const records = await indexedDbStorage(idb).list();
  const really = async (id, wrap) => {
    for (const pass of passes) {
      try { return publicKeyOf(await openSealed(wrap, pass)) === id ? id : 'lost'; } catch { /* the next one */ }
    }
    return 'lost';
  };
  const [r] = records;
  return {
    records: records.length,
    inUse: r ? await really(r.id, r.wraps.passphrase) : null,
    next: r?.next ? await really(r.next.id, r.next.wrap) : null,
    replaced: await Promise.all((r?.replaced || []).map((x) => really(x.id, x.wrap))),
  };
}

// `run({ here, there, ... })` in the tab under test, `other(...)` in the other one, once for each moment.
// Both tabs are unlocked. `prepare` makes the state before it, in the other tab.
async function atEveryMoment({ prepare = async () => ({}), run, other, check }) {
  for (let moment = 1; ; moment += 1) {
    const idb = fakeIdb();
    let count = null;
    let struck = false;
    let act = null;
    const here = ringOn(idb.tab({ before: async () => {
      if (count === null) return;
      count += 1;
      if (count === moment) { struck = true; await act(); }
    } }));
    const there = ringOn(idb);
    const first = (await there.create(PASS)).publicKeyHex;
    const s = { idb, here, there, first, ...(await prepare(there)) };
    await here.unlock(PASS);
    act = async () => { s.other = await other(s); };
    count = 0;
    const [out] = await Promise.allSettled([run(s)]);
    count = null;
    if (struck) await check(s, out, `the other tab ahead of transaction ${moment}`, moment);
    if (!struck) {
      assert.ok(moment > 1, 'the tab under test did look at the store');
      return;
    }
  }
}

const started = async (ring) => { const next = await ring.rekeyStart(PASS); await ring.rekeyBackup(PASS); return { next }; };

test('new shared secrets are saved while the other tab starts a replacement: the next key stays', () => atEveryMoment({
  run: ({ here }) => here.saveSecrets({ a: 'b' }),
  other: ({ there }) => started(there),
  check: async ({ idb, first, other }, out, when) => {
    assert.deepEqual(await stored(idb, PASS), { records: 1, inUse: first, next: other.next, replaced: [] }, when);
  },
}));

test('new shared secrets are saved while the other tab finishes: the replaced key does not come back', () => atEveryMoment({
  prepare: started,
  run: ({ here }) => here.saveSecrets({ a: 'b' }),
  other: ({ there }) => there.rekeyFinish(),
  check: async ({ idb, first, next }, out, when) => {
    assert.deepEqual(await stored(idb, PASS), { records: 1, inUse: next, next: null, replaced: [first] }, when);
  },
}));

test('a setting is saved while the other tab starts, or finishes, a replacement', async () => {
  await atEveryMoment({
    run: ({ here }) => here.setAutoLock(60),
    other: ({ there }) => started(there),
    check: async ({ idb, first, other }, out, when) => {
      assert.deepEqual(await stored(idb, PASS), { records: 1, inUse: first, next: other.next, replaced: [] }, when);
      assert.equal(out.status, 'fulfilled', when);
    },
  });
  await atEveryMoment({
    prepare: started,
    run: ({ here }) => here.setAutoLock(60),
    other: ({ there }) => there.rekeyFinish(),
    check: async ({ idb, first, next }, out, when) => {
      assert.deepEqual(await stored(idb, PASS), { records: 1, inUse: next, next: null, replaced: [first] }, when);
    },
  });
});

test('finish while the other tab changes the passphrase: the new passphrase opens every key', () => atEveryMoment({
  prepare: started,
  run: ({ here }) => here.rekeyFinish(),
  other: async ({ there }) => Promise.allSettled([there.changePassphrase(PASS, NEW)]),
  check: async ({ idb, first, next, other }, out, when) => {
    assert.deepEqual([out.status, other[0].status], ['fulfilled', 'fulfilled'], when);
    assert.deepEqual(await stored(idb, NEW), { records: 1, inUse: next, next: null, replaced: [first] }, when);
  },
}));

test('finish while the other tab aborts: the key in use stays the key, and says why', () => atEveryMoment({
  prepare: started,
  run: ({ here }) => here.rekeyFinish(),
  other: ({ there }) => there.rekeyAbort(),
  check: async ({ idb, first, next, here }, out, when) => {
    assert.deepEqual(await stored(idb, PASS), { records: 1, inUse: first, next: null, replaced: [next] }, when);
    assert.match(out.reason?.message || '', /another tab|No key replacement/, when);
    assert.equal(here.handle()?.publicKeyHex, first, when);
  },
}));

test('finish in both tabs at once: one record, nothing lost', () => atEveryMoment({
  prepare: started,
  run: ({ here }) => here.rekeyFinish(),
  other: ({ there }) => there.rekeyFinish(),
  check: async ({ idb, first, next }, out, when) => {
    assert.deepEqual(await stored(idb, PASS), { records: 1, inUse: next, next: null, replaced: [first] }, when);
    assert.equal(out.status, 'rejected', when);
  },
}));

test('a changed passphrase never seals the wrong next key, and one passphrase opens everything afterwards', async () => {
  // the other tab gives up the next key and makes another
  await atEveryMoment({
    prepare: started,
    run: ({ here }) => here.changePassphrase(PASS, NEW),
    other: async ({ there }) => { await there.rekeyAbort(); return started(there); },
    check: async ({ idb, first, next, other }, out, when) => {
      assert.equal(out.status, 'fulfilled', when);
      assert.deepEqual(await stored(idb, NEW), { records: 1, inUse: first, next: other.next, replaced: [next] }, when);
    },
  });
  // the other tab makes the first one
  await atEveryMoment({
    run: ({ here }) => here.changePassphrase(PASS, NEW),
    other: ({ there }) => started(there),
    check: async ({ idb, first, other }, out, when) => {
      assert.equal(out.status, 'fulfilled', when);
      assert.deepEqual(await stored(idb, NEW), { records: 1, inUse: first, next: other.next, replaced: [] }, when);
    },
  });
  // the other tab makes one and gives it up: only the list of kept keys is another
  await atEveryMoment({
    run: ({ here }) => here.changePassphrase(PASS, NEW),
    other: async ({ there }) => { const s = await started(there); await there.rekeyAbort(); return s; },
    check: async ({ idb, first, other }, out, when) => {
      assert.equal(out.status, 'fulfilled', when);
      assert.deepEqual(await stored(idb, NEW), { records: 1, inUse: first, next: null, replaced: [other.next] }, when);
    },
  });
});

test('the passphrase changed in both tabs at once: the one stored first stays, the other is refused', () => atEveryMoment({
  prepare: started,
  run: ({ here }) => here.changePassphrase(PASS, NEW),
  other: ({ there }) => there.changePassphrase(PASS, THIRD),
  check: async ({ idb, first, next }, out, when) => {
    assert.deepEqual(await stored(idb, THIRD), { records: 1, inUse: first, next, replaced: [] }, when);
    assert.match(out.reason?.message || '', /passphrase is wrong/, when);
  },
}));

test('a passphrase change that is overtaken every time gives up, and nothing is changed', async () => {
  const idb = fakeIdb();
  const there = ringOn(idb);
  const first = (await there.create(PASS)).publicKeyHex;
  let awake = false;
  let times = 0;
  const here = ringOn(idb.tab({ before: async ({ mode }) => {
    if (!awake || mode !== 'readwrite') return;
    times += 1;
    if ((await there.status()).rekey) await there.rekeyAbort();
    await started(there);
  } }));
  awake = true;
  await assert.rejects(here.changePassphrase(PASS, NEW), /another tab/);
  awake = false;
  assert.ok(times > 1 && times < 10, `tried ${times} times`);
  const kept = await stored(idb, PASS);
  assert.deepEqual([kept.records, kept.inUse, kept.replaced.length, [kept.next, ...kept.replaced].includes('lost')], [1, first, times - 1, false]);
  there.lock();
});

test('a replacement started in both tabs at once: one next key, and the other tab is told', () => atEveryMoment({
  run: ({ here }) => here.rekeyStart(PASS),
  other: async ({ there }) => (await Promise.allSettled([started(there)]))[0],
  check: async ({ idb, first, other }, out, when) => {
    const next = out.value || other.value?.next;
    assert.deepEqual(await stored(idb, PASS), { records: 1, inUse: first, next, replaced: [] }, when);
    const [refused, ...more] = [out, other].filter((r) => r.status === 'rejected');
    assert.equal(more.length, 0, when);
    assert.match(refused?.reason.message || '', /already under way/, when);
  },
}));

test('a replacement is started while the other tab changes the passphrase: one passphrase opens both', () => atEveryMoment({
  run: ({ here }) => here.rekeyStart(PASS),
  other: ({ there }) => there.changePassphrase(PASS, NEW),
  check: async ({ idb, first }, out, when) => {
    assert.deepEqual(await stored(idb, NEW), { records: 1, inUse: first, next: out.value ?? null, replaced: [] }, when);
    if (out.status === 'rejected') assert.match(out.reason.message, /another tab|passphrase is wrong/, when);
  },
}));

test('the backup file or an abort of a next key the other tab has replaced leaves the newer one alone', async () => {
  const swap = async ({ there }) => { await there.rekeyAbort(); return { next: await there.rekeyStart(PASS) }; };
  for (const run of [({ here }) => here.rekeyBackup(PASS), ({ here }) => here.rekeyAbort()]) {
    await atEveryMoment({
      prepare: started, run, other: swap,
      check: async ({ idb, first, next, other }, out, when, moment) => {
        const kept = await stored(idb, PASS);
        assert.ok(![kept.next, ...kept.replaced].includes('lost'), when);
        assert.deepEqual([kept.records, kept.inUse, kept.replaced], [1, first, [next]], when);
        // Ahead of the first look, the newer one is simply the next key it finds. Ahead of the step that saves
        // it is another than the one it was asked for.
        if (moment === 2) {
          assert.equal(out.status, 'rejected', when);
          assert.equal(kept.next, other.next, when);
          assert.match(out.reason.message, /another tab/, when);
          assert.equal((await there(idb)).rekey.backup, null, 'no file was made of it');
        }
      },
    });
  }
  async function there(idb) { return ringOn(idb).status(); }
});

// Every key made and saved, in either tab, can still be opened, whichever of the two came first.
const allKept = async ({ idb, first, next, other }, out, when) => {
  const kept = await stored(idb, PASS, NEW);
  assert.equal(kept.records, 1, when);
  const made = [first, next, other.value?.next, other.value?.publicKeyHex, out.value?.publicKeyHex].filter(Boolean);
  const have = [kept.inUse, kept.next, ...kept.replaced].filter(Boolean);
  assert.ok(!have.includes('lost'), when);
  assert.deepEqual([...new Set(made)].filter((id) => !have.includes(id)), [], when);
  // A key that was stored and then replaced in the other tab is not left open here: no handle names it.
  const unnamed = out.status === 'fulfilled' && out.value === null ? 1 : 0;
  assert.equal(have.length, new Set(made).size + unnamed, when);
  return kept;
};
const settled = async (doing) => (await Promise.allSettled([doing]))[0];

test('a key is made in place of another while the other tab starts, or has given up, a replacement: no key is lost', async () => {
  for (const giveUp of [false, true]) {
    await atEveryMoment({
      run: ({ here }) => here.create(NEW, { replace: true }),
      other: ({ there }) => settled(started(there).then(async (s) => { if (giveUp) await there.rekeyAbort(); return s; })),
      check: async (s, out, when, moment) => {
        await allKept(s, out, when);
        if (moment <= 2) assert.equal(out.status, giveUp ? 'fulfilled' : 'rejected', when);
        if (out.status === 'rejected') assert.match(out.reason.message, /Finish or abort/, when);
      },
    });
  }
});

test('a key is made in place of another in both tabs at once: the one stored first stays, the other tab is told', () => atEveryMoment({
  run: ({ here }) => here.create(NEW, { replace: true }),
  other: ({ there }) => settled(there.create(PASS, { replace: true })),
  check: async (s, out, when, moment) => {
    const kept = await allKept(s, out, when);
    if (moment !== 2) return;
    assert.match(out.reason?.message || '', /another tab/, when);
    assert.equal(kept.inUse, s.other.value.publicKeyHex, when);
  },
}));

test('a key is made in place of another while the other tab changes the passphrase: the newer copy is the one kept', () => atEveryMoment({
  run: ({ here }) => here.create(PASS, { replace: true }),
  other: ({ there }) => settled(there.changePassphrase(PASS, NEW)),
  check: async (s, out, when, moment) => {
    await allKept(s, out, when);
    if (moment <= 2) assert.deepEqual((await stored(s.idb, NEW)).replaced, [s.first], when);
  },
}));

test('the first key is made in both tabs at once: one key, and the other tab is told', async () => {
  for (const moment of [1, 2]) {
    const idb = fakeIdb();
    let made = null;
    const here = ringOn(idb.tab({ before: async ({ n }) => { if (n === moment) made = await ringOn(idb).create(PASS); } }));
    await assert.rejects(here.create(PASS), /already holds a key/);
    assert.deepEqual(await stored(idb, PASS), { records: 1, inUse: made.publicKeyHex, next: null, replaced: [] }, `transaction ${moment}`);
    assert.equal(here.handle(), null);
  }
});

test('the key in use is imported again while the other tab keeps another: it stays, under the new passphrase, once', () => atEveryMoment({
  prepare: async (there) => ({ file: (await there.exportBackup(PASS)).text }),
  run: async ({ here, file }) => {
    const seed = await openSealed(JSON.parse(file), PASS);
    return here.importKey(Buffer.from(seed).toString('hex'), NEW, { replace: true });
  },
  other: ({ there }) => settled(started(there).then(async (s) => { await there.rekeyAbort(); return s; })),
  check: async (s, out, when) => {
    assert.equal(out.value?.publicKeyHex, s.first, when);
    const kept = await allKept(s, out, when);
    assert.equal(kept.inUse, s.first, when);
    assert.equal((await stored(s.idb, NEW)).inUse, s.first, when);
  },
}));

test('two records left by a tab that was closed: a key made in their place keeps both keys', async () => {
  const idb = fakeIdb();
  const [one, two] = [fakeIdb(), fakeIdb()];
  const ids = [];
  for (const from of [one, two]) {
    ids.push((await ringOn(from).create(PASS)).publicKeyHex);
    await indexedDbStorage(idb).put((await indexedDbStorage(from).list())[0]);
  }
  const made = (await ringOn(idb).create(PASS, { replace: true })).publicKeyHex;
  const kept = await stored(idb, PASS);
  assert.deepEqual({ ...kept, replaced: kept.replaced.sort() }, { records: 1, inUse: made, next: null, replaced: ids.sort() });
});

test('a finish left half done, both records stored: a key can be made or imported in their place, and both keys stay', async () => {
  // Kept by id, so which of the two the browser lists first is chance: both ways round.
  const seen = new Set();
  for (let i = 0; seen.size < 2; i += 1) {
    assert.ok(i < 60, 'both orders came up');
    const idb = fakeIdb();
    const ring = ringOn(idb);
    const first = (await ring.create(PASS)).publicKeyHex;
    const { next } = await started(ring);
    const store = indexedDbStorage(idb);
    const [old] = await store.list();
    await ring.rekeyFinish();
    const [fresh] = await store.list();
    const order = old.id < fresh.id ? 'old first' : 'new first';
    if (seen.has(order)) continue;
    seen.add(order);
    await store.remove(fresh.id);
    for (const r of order === 'old first' ? [old, fresh] : [fresh, old]) await store.put(r);
    assert.equal((await store.list())[0].id, order === 'old first' ? first : next);
    const here = ringOn(idb);
    const made = (await here.create(NEW, { replace: true })).publicKeyHex;
    const kept = await stored(idb, PASS, NEW);
    assert.deepEqual([kept.records, kept.inUse, [...new Set(kept.replaced)].sort()], [1, made, [first, next].sort()], order);
  }
});

test('a finish left half done, then a new passphrase, then another key made: the newest copy of each key is the one used', async () => {
  const seen = new Set();
  for (let i = 0; seen.size < 2; i += 1) {
    assert.ok(i < 60, 'both orders came up');
    const idb = fakeIdb();
    const ring = ringOn(idb);
    const first = (await ring.create(PASS)).publicKeyHex;
    const { next } = await started(ring);
    const store = indexedDbStorage(idb);
    const [old] = await store.list();
    await ring.rekeyFinish();
    const [fresh] = await store.list();
    const order = old.id < fresh.id ? 'old first' : 'new first';
    if (seen.has(order)) continue;
    seen.add(order);
    await store.remove(fresh.id);
    for (const r of order === 'old first' ? [old, fresh] : [fresh, old]) await store.put(r);
    const here = ringOn(idb);
    await here.unlock(PASS);
    await here.changePassphrase(PASS, NEW);
    await here.create(THIRD, { replace: true });
    const files = async (pass) => { for (const id of [first, next]) assert.ok((await here.replacedBackup(id, pass)).text, `${order}, ${pass}`); };
    await files(NEW);
    // through a finish, and one more change of the passphrase
    await here.rekeyStart(THIRD);
    await here.rekeyBackup(THIRD);
    await here.rekeyFinish();
    await files(NEW);
    await here.changePassphrase(THIRD, NEW);
    await here.changePassphrase(NEW, PASS);
    await files(PASS);
    await here.forgetReplaced(next);
    assert.ok(!(await here.status()).replaced.some((r) => r.publicKeyHex === next), order);
  }
});

test('a next key without a record of its own is never replaced outright, also with another record beside it', async () => {
  const idb = fakeIdb();
  const other = fakeIdb();
  const ring = ringOn(idb);
  await ring.create(PASS);
  await started(ring);
  await ringOn(other).create(PASS);
  const store = indexedDbStorage(idb);
  await store.put((await indexedDbStorage(other).list())[0]);
  const before = JSON.stringify(await store.list());
  await assert.rejects(ringOn(idb).create(NEW, { replace: true }), /Finish or abort/);
  assert.equal(JSON.stringify(await store.list()), before);
});

test('a backup file is refused when the other tab changes the passphrase before it is noted as saved', async () => {
  for (const [name, run, note] of [['the key', (r) => r.exportBackup(PASS), (s) => s.backup], ['the next key', (r) => r.rekeyBackup(PASS), (s) => s.rekey.backup]]) {
    await atEveryMoment({
      prepare: async (there) => ({ next: await there.rekeyStart(PASS) }),
      run: ({ here }) => run(here),
      other: ({ there }) => there.changePassphrase(PASS, NEW),
      check: async ({ there }, out, when, moment) => {
        assert.match(out.reason?.message || '', moment === 1 ? /passphrase is wrong/ : /another tab/, `${name}, ${when}`);
        assert.equal(note(await there.status()), null, `${name}, ${when}`);
      },
    });
  }
});

test('a backup file is not noted on a key the other tab has made in place of it', () => atEveryMoment({
  run: ({ here }) => here.exportBackup(PASS),
  other: ({ there }) => there.create(PASS, { replace: true }),
  check: async ({ there }, out, when, moment) => {
    const { backup } = await there.status();
    if (moment === 1) return;             // the new key is then the one that was asked for
    assert.match(out.reason?.message || '', /another tab/, when);
    assert.equal(backup, null, when);
  },
}));

test('an abort takes the next key out of memory too', async () => {
  const idb = fakeIdb();
  const ring = ringOn(idb);
  await ring.create(PASS);
  await started(ring);
  const next = ring.rekeyHandle();
  await ring.rekeyAbort();
  assert.equal(ring.rekeyHandle(), null);
  assert.throws(() => next.sign(new Uint8Array(1)), /locked/);
});

test('unlocking while the other tab finishes: the replaced key is not left open', () => atEveryMoment({
  prepare: started,
  run: async ({ here }) => { here.lock(); return here.unlock(PASS); },
  other: ({ there }) => there.rekeyFinish(),
  check: async ({ here, first, next }, out, when) => {
    assert.equal(out.status, 'fulfilled', when);
    const open = here.handle()?.publicKeyHex ?? null;
    assert.notEqual(open, first, when);
    assert.equal(out.value, here.handle(), when);
    assert.equal((await here.status()).locked, open === null, when);
    assert.equal((await here.unlock(PASS)).publicKeyHex, next, when);
  },
}));

test('a key made in place of another when the tab is closed or the disk is full: the first is still there', async () => {
  for (const op of ['put', 'delete']) {
    const idb = fakeIdb();
    const ring = ringOn(idb);
    const first = (await ring.create(PASS)).publicKeyHex;
    idb.refuse = (w) => (w.op === op ? new Error('the disk is full') : null);
    await assert.rejects(ring.create(NEW, { replace: true }), /the disk is full/);
    assert.deepEqual(await stored(idb, PASS), { records: 1, inUse: first, next: null, replaced: [] }, op);
    assert.equal(ring.handle().publicKeyHex, first);
  }
  for (const moment of [1, 2, 3]) {
    const idb = fakeIdb();
    const first = (await ringOn(idb).create(PASS)).publicKeyHex;
    let closed;
    const isClosed = new Promise((resolve) => { closed = resolve; });
    const here = ringOn(idb.tab({ before: ({ n }) => { if (n < moment) return undefined; closed(); return new Promise(() => {}); } }));
    await Promise.race([isClosed, here.create(NEW, { replace: true })]);
    const kept = await stored(idb, PASS, NEW);
    assert.equal(kept.records, 1, `closed ahead of transaction ${moment}`);
    assert.ok([kept.inUse, ...kept.replaced].includes(first) && ![kept.inUse, ...kept.replaced].includes('lost'));
  }
});

test('the tab is closed at any moment of a finish or a passphrase change: every key is still there', async () => {
  for (const [name, run] of [['finish', (r) => r.rekeyFinish()], ['passphrase', (r) => r.changePassphrase(PASS, NEW)]]) {
    let ended = false;
    for (let moment = 1; !ended; moment += 1) {
      const idb = fakeIdb();
      const there = ringOn(idb);
      const first = (await there.create(PASS)).publicKeyHex;
      const { next } = await started(there);
      let count = null;
      let closed;
      const isClosed = new Promise((resolve) => { closed = resolve; });
      const here = ringOn(idb.tab({ before: () => {
        if (count === null || (count += 1) < moment) return undefined;
        closed('closed');
        return new Promise(() => {});
      } }));
      await here.unlock(PASS);
      count = 0;
      ended = (await Promise.race([isClosed, run(here).then(() => 'ended')])) === 'ended';
      const kept = await stored(idb, PASS, NEW);
      assert.equal(kept.records, 1, `${name}, closed ahead of transaction ${moment}`);
      assert.deepEqual([kept.inUse, kept.next, ...kept.replaced].filter(Boolean).sort(), [first, next].sort(), `${name}, ${moment}`);
      }
  }
});

test('the disk refuses a write: nothing is changed, and the open tab goes on with the key it had', async () => {
  for (const op of ['put', 'delete']) {
    const idb = fakeIdb();
    const ring = ringOn(idb);
    const first = (await ring.create(PASS)).publicKeyHex;
    const { next } = await started(ring);
    const before = JSON.stringify(await indexedDbStorage(idb).list());
    idb.refuse = (w) => (w.op === op ? Object.assign(new Error('the disk is full'), { name: 'QuotaExceededError' }) : null);
    await assert.rejects(ring.rekeyFinish(), /the disk is full/, op);
    if (op === 'put') {
      await assert.rejects(ring.changePassphrase(PASS, NEW), /the disk is full/);
      await assert.rejects(ring.saveSecrets({ a: 'b' }), /the disk is full/);
      await assert.rejects(ring.rekeyAbort(), /the disk is full/);
    }
    assert.equal(JSON.stringify(await indexedDbStorage(idb).list()), before, op);
    assert.deepEqual([ring.handle()?.publicKeyHex, ring.rekeyHandle()?.publicKeyHex], [first, next], op);
    idb.refuse = null;
    assert.equal((await ring.rekeyFinish()).publicKeyHex, next, 'and it works once there is room');
    ring.lock();
  }
});

test('the wrong passphrase changes nothing', async () => {
  const idb = fakeIdb();
  const ring = ringOn(idb);
  await ring.create(PASS);
  await started(ring);
  const before = JSON.stringify(await indexedDbStorage(idb).list());
  await assert.rejects(ring.changePassphrase('not the passphrase', NEW), /passphrase is wrong/);
  assert.equal(JSON.stringify(await indexedDbStorage(idb).list()), before);
  ring.lock();
});

test('the key locks while a finish is being stored: it is finished, and nothing is left open', async () => {
  const idb = fakeIdb();
  let ring = null;
  let awake = false;
  ring = ringOn(idb.tab({ before: async ({ mode }) => { if (awake && mode === 'readwrite') ring.lock(); } }));
  await ring.create(PASS);
  const { next } = await started(ring);
  awake = true;
  await ring.rekeyFinish();
  assert.deepEqual([ring.handle(), ring.rekeyHandle()], [null, null]);
  assert.equal((await ring.unlock(PASS)).publicKeyHex, next);
  ring.lock();
});

test('storage: a change is one step, refused when the record is gone, in memory as in the browser', async () => {
  for (const s of [memoryStorage(), indexedDbStorage(fakeIdb())]) {
    await s.put({ id: 'A', n: 0 });
    await Promise.all(Array.from({ length: 5 }, () => s.change('A', (r) => ({ ...r, n: r.n + 1 }))));
    assert.deepEqual(await s.list(), [{ id: 'A', n: 5 }]);
    assert.deepEqual(await s.change('A', (r) => ({ ...r, id: 'B' })), { id: 'B', n: 5 });
    assert.deepEqual(await s.list(), [{ id: 'B', n: 5 }], 'another id takes the place of the first');
    await assert.rejects(s.change('A', (r) => r), /another tab/);
    await assert.rejects(s.change('B', () => { throw new Error('no'); }), /^Error: no$/);
    assert.deepEqual(await s.list(), [{ id: 'B', n: 5 }]);
  }
});
