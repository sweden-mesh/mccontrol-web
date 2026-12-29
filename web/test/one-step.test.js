// Two tabs share the same stored values (W-102). Whatever one tab reads, changes and saves, a change
// the other tab makes at any moment in between must still be there afterwards.
//
// `otherTab` (other-tab.js) makes that moment certain. Nothing here reaches a network or a radio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from '../lib/store/db.js';
import { copyStores, openStores } from '../lib/store/index.js';
import { bookTake } from '../lib/book/sync.js';
import { createDiscovery, META as FOUND } from '../lib/discovery/index.js';
import { createRefresh, META } from '../lib/refresh/index.js';
import { markAllSeen, markSeen } from '../ui/tiles/data.js';
import { otherTab } from './other-tab.js';
import { fakeBeacon, fakeClock, fakeJobs, OWNER, T0 } from './auto-fakes.js';

const key = (c) => c.repeat(64);
const A = 'A'.repeat(8);
const B = 'B'.repeat(8);

const meta = (db, id, act) => otherTab(db, 'meta', id, (r, n) => ({ ...(r || {}), value: act(r?.value, n) }));
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1));

test('groups: members added in two tabs at once both stay, and a node forgotten meanwhile leaves', async () => {
  const db = memoryDb();
  const plain = openStores(db, OWNER);
  await plain.groups.create('hill', [A]);
  const tab = otherTab(db, 'groups', 'hill', (g, n) => ({ ...g, members: [...g.members, `0000000${n}`] }));
  const s = openStores(tab.db, OWNER);
  await s.groups.change('hill', { add: [B] });
  const after = async () => (await db.get('groups', OWNER, 'hill')).members;
  assert.deepEqual((await after()).sort(), [...range(tab.times(), (i) => `0000000${i}`), A, B].sort());
  await s.devices.remove(A);
  assert.deepEqual((await after()).sort(), [...range(tab.times(), (i) => `0000000${i}`), B].sort());
});

test('groups: a group removed in the other tab does not come back, nor stop a node from being forgotten', async () => {
  const db = memoryDb();
  const plain = openStores(db, OWNER);
  await plain.devices.add({ node: A, region: 'JKG' });
  await plain.groups.create('hill', [A]);
  const s = openStores({ ...db, async list(store, owner) {
    const rows = await db.list(store, owner);
    if (store === 'groups') await db.remove('groups', owner, 'hill');
    return rows;
  } }, OWNER);
  await s.devices.remove(A);
  assert.equal(await db.get('groups', OWNER, 'hill'), undefined);
  assert.equal(await db.get('devices', OWNER, A), undefined);
  await assert.rejects(s.groups.change('hill', { add: [B] }), /No group named hill/);
  await assert.rejects(s.groups.change('two words', { add: [B] }), /No group named two words/);
});

test('groups: a fault in the store is not taken for a removed group', async () => {
  const db = memoryDb();
  const plain = openStores(db, OWNER);
  await plain.groups.create('hill', [A]);
  const s = openStores({ ...db, change: async () => { throw new Error('the disk is full'); } }, OWNER);
  await assert.rejects(s.devices.remove(A), /the disk is full/);
});

test('the same node, or the same group, added in two tabs at once is there once, and one of them is told', async () => {
  const db = memoryDb();
  const [one, two] = [openStores(db, OWNER), openStores(db, OWNER)];
  const nodes = await Promise.allSettled([one.devices.add({ node: A, region: 'JKG', name: 'one' }), two.devices.add({ node: A, region: 'JKG', name: 'two' })]);
  assert.deepEqual(nodes.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.match(nodes[1].reason.message, /already in the list/);
  assert.equal((await one.devices.get(A)).name, 'one');
  const groups = await Promise.allSettled([one.groups.create('hill', [A]), two.groups.create('hill', [B])]);
  assert.deepEqual(groups.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.match(groups[1].reason.message, /already exists/);
  assert.deepEqual((await db.get('groups', OWNER, 'hill')).members, [A]);
});

test('readings: the newest arrival asked about never goes back', async () => {
  const db = memoryDb();
  const id = `readings.${key('A')}`;
  // the other tab got further, while this one saved its own
  const tab = meta(db, id, () => 500);
  await openStores(tab.db, OWNER).readings.add(key('A'), [], 300);
  assert.ok(tab.times() > 0);
  const s = openStores(db, OWNER);
  assert.equal(await s.readings.cursor(key('A')), 500);
  await s.readings.add(key('A'), [], 700);
  await s.readings.add(key('A'), []);            // nothing asked about: the place is kept
  assert.equal(await s.readings.cursor(key('A')), 700);
  await s.readings.add(key('B'), []);
  assert.equal(await s.readings.cursor(key('B')), null, 'never asked about is not the same as asked from 0');
  await s.readings.add(key('B'), [], 0);         // the very first, also at 0
  assert.equal(await s.readings.cursor(key('B')), 0);
});

test('refresh: what another tab found due, or tried, stays when this one saves its own', async () => {
  const run = async (id, act) => {
    const db = memoryDb();
    const clock = fakeClock();
    const plain = openStores(db, OWNER, { now: () => clock.now() });
    await plain.devices.add({ node: A, region: 'JKG' });
    await plain.devices.update(A, { fleet: { firmware: 'old', seen: new Date(T0).toISOString() } });
    const tab = meta(db, id, act);
    const stores = openStores(tab.db, OWNER, { now: () => clock.now() });
    const item = { id: 'b1', publicKey: A.toLowerCase(), observerId: 'o1' };
    const beacon = fakeBeacon({ [A]: { item, observer: { firmwareVersion: 'new', lastStatusAt: T0, statusMetadata: { stats: {} } } } });
    const jobs = fakeJobs(stores);
    const r = createRefresh({ stores, beacon, jobs, clock });
    await r.start();
    await clock.advance(0);
    r.stop();
    assert.deepEqual(jobs.calls.filter((c) => c[0] === 'send'), [['send', 'ver', A]], 'the new firmware on Beacon made ver due');
    return { tab, kept: await plain.meta.get(id) };
  };
  const due = await run(META.verDue, (v, n) => [...(v || []), `other${n}`]);
  assert.deepEqual([...due.kept].sort(), range(due.tab.times(), (n) => `other${n}`).sort(), "the other tab's all there, this one's asked and gone");
  const tried = await run(META.verTried, (v, n) => ({ ...v, [`other${n}`]: n }));
  assert.equal(Object.keys(tried.kept).length, tried.tab.times() + 1);
  assert.equal(tried.kept[A], T0);
});

test('discovery: runs counted in another tab stay counted', async () => {
  const db = memoryDb();
  const clock = fakeClock();
  await openStores(db, OWNER).devices.add({ node: A, region: 'JKG' });
  const tab = meta(db, FOUND.runs, (v, n) => ({ ...v, OTHER: [...(v?.OTHER || []), clock.now() - n] }));
  const stores = openStores(tab.db, OWNER, { now: () => clock.now() });
  await createDiscovery({ stores, jobs: fakeJobs(stores), clock }).run();
  const runs = await openStores(db, OWNER).meta.get(FOUND.runs);
  assert.equal(runs.OTHER.length, tab.times());
  assert.deepEqual([runs.JKG, runs['*alive']], [[T0], [T0]]);
});

test('discovery: two tabs can not both take the last search of the hour', async () => {
  const db = memoryDb();
  const clock = fakeClock();
  const tabs = [1, 2].map(() => {
    const stores = openStores(db, OWNER, { now: () => clock.now() });
    const jobs = fakeJobs(stores);
    return { jobs, d: createDiscovery({ stores, jobs, clock, regionsPerHour: 1, runsPerHour: 1 }) };
  });
  await openStores(db, OWNER).devices.add({ node: A, region: 'JKG' });
  const searched = () => tabs.flatMap((t) => t.jobs.calls).filter((c) => c[0] === 'discover').map((c) => c[1]);
  const both = await Promise.all(tabs.map((t) => t.d.run({ force: true })));
  assert.deepEqual(searched(), ['JKG'], 'one search, though both tabs were asked');
  assert.deepEqual(both.flatMap((o) => o.skipped), [{ region: 'JKG', reason: 'recent' }]);
  // another region, still within the hour: over the limit for regions
  await openStores(db, OWNER).devices.update(A, { region: 'GOT' });
  assert.deepEqual((await tabs[1].d.run({ force: true })).skipped, [{ region: 'GOT', reason: 'cap' }]);
  assert.deepEqual(searched(), ['JKG']);
});

test('discovery: undo clears only what it undid, not what another tab added meanwhile', async () => {
  const db = memoryDb();
  const clock = fakeClock();
  const stores = openStores(db, OWNER, { now: () => clock.now() });
  await stores.devices.add({ node: A, region: 'JKG' });
  await stores.meta.set(FOUND.added, [{ node: A, name: 'one' }]);
  const late = { ...stores, devices: { ...stores.devices, remove: async (n) => { await stores.meta.set(FOUND.added, [{ node: A, name: 'one' }, { node: B, name: 'two' }]); return stores.devices.remove(n); } } };
  assert.deepEqual(await createDiscovery({ stores: late, jobs: fakeJobs(stores), clock }).undo(), [{ node: A, name: 'one' }]);
  assert.deepEqual(await stores.meta.get(FOUND.added), [{ node: B, name: 'two' }]);
});

test('discovery: undo takes away what the tab it is pressed in found, and pressed again nothing more', async () => {
  const db = memoryDb();
  const clock = fakeClock();
  const node = (c, name) => ({ key: key(c), name, region: 'JKG' });
  const open = (found) => {
    const stores = openStores(db, OWNER, { now: () => clock.now() });
    return { stores, d: createDiscovery({ stores, jobs: fakeJobs(stores, { '*alive': found }), clock }) };
  };
  const [one, two] = [open([node('A', 'one')]), open([node('B', 'two')])];
  const listed = async () => (await one.stores.devices.list()).map((d) => d.node).sort();
  await one.d.run({ force: true });
  await two.d.run({ force: true });
  assert.deepEqual(await listed(), [A, B]);
  assert.deepEqual(await one.d.undo(), [{ node: A, name: 'one' }]);
  assert.deepEqual(await listed(), [B]);
  assert.equal(one.d.state().canUndo, false);
  assert.deepEqual(await one.d.undo(), []);
  assert.deepEqual(await listed(), [B]);
  // The other tab, reloaded: what it added can still be undone, and not what comes after it was shown.
  const again = open([]);
  await again.d.refresh();
  assert.equal(again.d.state().canUndo, true);
  const three = open([node('C', 'three')]);
  await three.d.run({ force: true });
  assert.deepEqual(await again.d.undo(), [{ node: B, name: 'two' }]);
  assert.equal(again.d.state().canUndo, false);
  assert.deepEqual(await again.d.undo(), []);
  assert.deepEqual(await listed(), ['C'.repeat(8)]);
  assert.deepEqual((await three.stores.meta.get(FOUND.added)).map((a) => a.name), ['three']);
});

test('discovery: undo of one search leaves what a later one in the same tab added', async () => {
  const db = memoryDb();
  const clock = fakeClock();
  const stores = openStores(db, OWNER, { now: () => clock.now() });
  const found = { '*alive': [{ key: key('A'), name: 'one', region: 'JKG' }] };
  const d = createDiscovery({ stores, jobs: fakeJobs(stores, found), clock });
  const first = await d.run({ force: true });
  found['*alive'] = [{ key: key('B'), name: 'two', region: 'JKG' }];
  await d.run({ force: true });
  assert.deepEqual(await d.undo(first.added), [{ node: A, name: 'one' }]);
  assert.deepEqual((await stores.devices.list()).map((x) => x.node), [B]);
  assert.equal(d.state().canUndo, true);
  assert.deepEqual(await d.undo(), [{ node: B, name: 'two' }]);
});

test('the copy to a new key: what another tab changes meanwhile follows, and what it saved for the new key stays', async () => {
  const NEXT = key('D');
  const db = memoryDb();
  let now = T0;
  const [old, next] = [OWNER, NEXT].map((owner) => openStores(db, owner, { now: () => now }));
  await old.devices.add({ node: key('A'), key: key('A'), region: '', name: 'one' });
  await old.groups.create('hill', [A]);
  await old.sets.save('night', ['ver']);
  // the other tab, right after the groups are read: a member, and a name for a node that is copied already
  let struck = false;
  const tab = { ...db, async list(store, owner) {
    const rows = await db.list(store, owner);
    if (store === 'groups' && !struck) {
      struck = true;
      now += 1000;
      await old.groups.change('hill', { add: [B] });
      await old.devices.update(A, { name: 'renamed' });
    }
    return rows;
  } };
  await copyStores(tab, OWNER, NEXT);
  assert.deepEqual((await db.get('groups', NEXT, 'hill')).members.sort(), [A, B]);
  assert.equal((await next.devices.get(A)).name, 'renamed');
  // the other tab has finished, and goes on with the new key: a late copy leaves its changes alone
  now += 1000;
  await next.devices.update(A, { name: 'newest' });
  await next.groups.change('hill', { remove: [A] });
  await copyStores(db, OWNER, NEXT);
  assert.equal((await next.devices.get(A)).name, 'newest');
  assert.deepEqual((await db.get('groups', NEXT, 'hill')).members, [B]);
  // a finish that failed, tried again after a change for the key in use
  now += 1000;
  await old.devices.update(A, { name: 'later' });
  let saved = 0;
  await copyStores({ ...db, change: (...a) => { saved += 1; return db.change(...a); } }, OWNER, NEXT);
  assert.equal((await next.devices.get(A)).name, 'later');
  assert.equal(saved, 3, 'each record once when nothing changes meanwhile');
});

test("a node's relays: a finding of another tab stays when this one keeps its own", async () => {
  const db = memoryDb();
  const plain = openStores(db, OWNER);
  await plain.devices.add({ node: key('A'), key: key('A'), region: '' });
  const tab = otherTab(db, 'devices', A, (d, n) => ({ ...d, relayHears: { ...(d.relayHears || {}), [`0000000${n}`]: { hears: false } } }));
  const s = openStores(tab.db, OWNER);
  let looked = null;
  await s.devices.update(A, (d) => { looked = d.id; return { relayHears: { ...d.relayHears, [B]: { hears: true } } }; });
  assert.equal(looked, A, 'the function is given the whole device');
  assert.deepEqual(Object.keys((await db.get('devices', OWNER, A)).relayHears).sort(), [...range(tab.times(), (n) => `0000000${n}`), B].sort());
  // a function's name is held against the other nodes' names, as a given one is
  await plain.devices.add({ node: B, region: 'JKG', name: 'Hill' });
  await assert.rejects(plain.devices.update(A, () => ({ name: 'hill' })), /already exists/);
  assert.equal(await plain.devices.updateListed('DDDDDDDD', () => ({ ver: 'x' })), null, 'a node that is gone');
});

test('the shared book: a newer change made here while the book is taken in is not written over', async () => {
  const db = memoryDb();
  const clock = fakeClock();
  const plain = openStores(db, OWNER, { now: () => clock.now() });
  const now = Math.floor(T0 / 1000);
  await plain.devices.add({ node: key('A'), key: key('A'), region: '' });
  await plain.devices.add({ node: key('B'), key: key('B'), region: '' });
  let struck = false;
  // the other tab, just before the step that saves: a newer version and what a relay hears
  const stores = openStores({ ...db, async change(s, owner, id, act) {
    if (s === 'devices' && id === A && !struck) {
      struck = true;
      const d = await db.get(s, owner, id);
      await db.put(s, { ...d, ver: 'v2', bookAt: { ...d.bookAt, ver: now + 50 }, relayHears: { CCCCCCCC: { hears: true, snr: 1, at: new Date(T0).toISOString() } } });
    }
    return db.change(s, owner, id, act);
  } }, OWNER, { now: () => clock.now() });
  const f = { ver: ['v1', now + 10], relayHears: { [key('B')]: [{ hears: true, snr: 4 }, now + 10] } };
  assert.equal(await bookTake(stores, { nodes: { [key('A')]: { added: now, removed: null, f } } }), 1);
  const d = await plain.devices.get(A);
  assert.ok(struck);
  assert.deepEqual([d.ver, d.bookAt.ver], ['v2', now + 50], 'the newer one stays, with its own time');
  assert.deepEqual(Object.keys(d.relayHears).sort(), [B, 'CCCCCCCC']);
  // nothing new in the book: nothing is counted as changed
  assert.equal(await bookTake(stores, { nodes: { [key('A')]: { added: now, removed: null, f } } }), 0);

  // everything the book has is overtaken in the other tab just before the saving step: nothing was changed here
  struck = false;
  const only = { ver: ['v3', now + 60] };
  const late = openStores({ ...db, async change(st, owner, id, act) {
    if (st === 'devices' && id === A) {
      struck = true;
      const kept = await db.get(st, owner, id);
      await db.put(st, { ...kept, ver: 'v4', bookAt: { ...kept.bookAt, ver: now + 90 } });
    }
    return db.change(st, owner, id, act);
  } }, OWNER, { now: () => clock.now() });
  assert.equal(await bookTake(late, { nodes: { [key('A')]: { added: now, removed: null, f: only } } }), 0);
  assert.deepEqual([struck, (await plain.devices.get(A)).ver], [true, 'v4']);
});

test('the shared book: an older path from the book does not win over the one kept here', async () => {
  const s = openStores(memoryDb(), OWNER, { now: () => T0 });
  const now = Math.floor(T0 / 1000);
  await s.devices.add({ node: key('A'), key: key('A'), region: '' });
  await s.devices.update(A, { relayPaths: { [B]: { pathLen: 1, path: 'AB', at: new Date(T0).toISOString() } } });
  const book = (t) => ({ nodes: { [key('A')]: { added: now, removed: null, f: { relayPaths: { [key('B')]: [{ len: 1, path: 'cd' }, t] } } } } });
  assert.equal(await bookTake(s, book(now - 5)), 0);
  assert.equal((await s.devices.get(A)).relayPaths[B].path, 'AB');
  assert.equal(await bookTake(s, book(now + 5)), 1);
  assert.equal((await s.devices.get(A)).relayPaths[B].path, 'CD');
});

test('results seen in two tabs: "mark all" never makes a seen one new again', () => {
  const at = (n) => `2026-12-29T0${n}:00:00.000Z`;
  const here = [{ id: 'e1', at: at(1) }, { id: 'e2', at: at(2) }];
  // the other tab opened a newer one, which this tab has not drawn yet
  assert.deepEqual(markAllSeen(here, markSeen(null, ['e3'])), { upTo: at(2), ids: ['e3'] });
  assert.deepEqual(markAllSeen(here, { upTo: at(5), ids: [] }), { upTo: at(5), ids: [] }, 'nor goes back in time');
  assert.deepEqual([markAllSeen(here), markAllSeen([])], [{ upTo: at(2), ids: [] }, { upTo: null, ids: [] }]);
});
