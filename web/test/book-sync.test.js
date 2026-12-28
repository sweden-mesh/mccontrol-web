// lib/book/sync.js, lib/store's book stamps and plane.js withBook, against the in-memory broker:
// two browsers with the same key (two memory databases) converge through it, a removed node stays
// out when it is heard again, switching off clears the server's copy, a key replacement writes the
// book under the new key's ID, and every read and write is on the exact mcc/book/<ID>.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { createDeflateRaw } from 'node:zlib';
import { memoryDb } from '../lib/store/db.js';
import { cleanName, copyStores, openStores, OWN_NAME_AT, UNDATED_NAME_AT } from '../lib/store/index.js';
import { bookTake, createBookSync, bookLocal } from '../lib/book/sync.js';
import { editedFields, editForm } from '../ui/screens/node.js';
import * as B from '../lib/protocol/book.js';
import { createFakeBroker } from '../lib/demo/broker.js';
import { createDiscovery, forget, META } from '../lib/discovery/index.js';
import { configFor } from '../lib/protocol/transport.js';
import { keyFromSeed } from '../lib/key/handle.js';
import { fromHex, fromUtf8, utf8 as fromUtf8Bytes } from '../lib/bytes.js';
import { data } from './protocol-helpers.js';
import { rulesFrom } from '../lib/protocol/rules.js';
import { connectVia, M } from './mcc3-fakes.js';
import { withBook } from '../lib/protocol/plane.js';

const owner = keyFromSeed(fromHex(M.book.keys.command_seed));
const OWNER = owner.publicKeyHex;
const TOPIC = M.book.keys.topic;
const config = configFor(data('brokers'), '');
const key = (c) => c.repeat(64);
const A = key('A');
const R = key('B');
const T0 = 1796000000;

function clockAt(t) {
  let ms = t * 1000;
  return { now: () => ms, advance: (s) => { ms += s * 1000; }, setTimeout: () => 0, clearTimeout: () => {} };
}

// One browser: its own memory database, the same key, the shared broker.
function browser(broker, { handle = owner, clock = clockAt(T0), db = memoryDb() } = {}) {
  const stores = openStores(db, handle.publicKeyHex, { now: clock.now });
  const sync = createBookSync({ stores, ring: { handle: () => handle, hold: () => () => {} }, config: () => config,
    connect: connectVia(broker), clock, waitSecs: 0.3 });
  return { stores, sync, clock, db };
}

const publishes = (broker) => broker.received.filter((p) => p.type === 'publish');
const subscriptions = (broker) => broker.received.filter((p) => p.type === 'subscribe').flatMap((p) => p.topics.map((t) => t.topic));
const retainedBook = async (broker, handle = owner) => {
  const body = broker.retained.get(B.topic(handle.bookKeys().idHex));
  return body ? B.openBook(handle, handle.bookKeys().idHex, fromUtf8(body)) : null;
};

test('the stores stamp each book field when it changes, and a change from the book keeps its stamp', async () => {
  const clock = clockAt(T0);
  const stores = openStores(memoryDb(), OWNER, { now: clock.now });
  let told = 0;
  stores.book.on(() => { told += 1; });
  await stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  assert.deepEqual((await stores.devices.get(A.slice(0, 8))).bookAt, { name: T0 });
  assert.equal(told, 1);
  clock.advance(10);
  await stores.devices.update(A.slice(0, 8), { ver: 'v1.18.0', notes: 'x' });
  await stores.devices.update(A.slice(0, 8), { ver: 'v1.18.0' });               // the same value: no new stamp
  assert.deepEqual((await stores.devices.get(A.slice(0, 8))).bookAt, { name: T0, ver: T0 + 10 });
  assert.equal(told, 2);
  await stores.devices.update(A.slice(0, 8), { name: 'Hill' }, { fromBook: { name: T0 - 5 } });
  assert.deepEqual((await stores.devices.get(A.slice(0, 8))).bookAt, { name: T0 - 5, ver: T0 + 10 });
  assert.equal(told, 2, 'a change from the book is not written back');
  // a path dropped here is remembered as dropped
  await stores.devices.update(A.slice(0, 8), { relayPaths: { BBBBBBBB: { pathLen: 1, path: 'AB', at: new Date(T0 * 1000).toISOString() } } });
  clock.advance(5);
  await stores.devices.update(A.slice(0, 8), { relayPaths: {} });
  assert.deepEqual((await stores.devices.get(A.slice(0, 8))).relayPathsGone, { BBBBBBBB: T0 + 15 });
  // an add after a removal in the same second wins: added = removed + 1
  await stores.book.removed(A, T0 + 20);
  await stores.book.added(A, T0 + 20);
  const e = (await stores.book.state()).doc.nodes[A];
  assert.deepEqual([e.added, e.removed, B.listed(e)], [T0 + 21, T0 + 20, true]);
});

test('two browsers with the same key converge through the command server', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  const two = browser(broker);
  await one.stores.devices.add({ node: R, key: R, region: '', name: 'Relay' });
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  await one.stores.devices.update(A.slice(0, 8), { ver: 'v1.18.0-lou-21', meshOnly: true, relayChoice: { relay: R.slice(0, 8), route: 'path' },
    relayHears: { [R.slice(0, 8)]: { hears: true, snr: -6.5, at: new Date(T0 * 1000).toISOString() } },
    relayPaths: { [R.slice(0, 8)]: { pathLen: 2, path: 'A1B2', at: new Date(T0 * 1000).toISOString() } } });
  assert.equal((await one.sync.run()).state, 'written');
  const kept = await retainedBook(broker);
  assert.ok(kept.counter >= T0);
  assert.equal(kept.doc.by, 'web');
  assert.deepEqual(kept.doc.nodes[A].f.relayPaths, { [R]: [{ len: 2, path: 'a1b2' }, T0] });
  assert.deepEqual(kept.doc.nodes[A].f.relayChoice[0], { relay: R, route: 'path' });

  // the second browser knows nothing yet, and learns it all
  two.clock.advance(30);
  const got = await two.sync.run();
  assert.equal(got.state, 'unchanged');
  assert.equal(got.took, 2);
  const a = await two.stores.devices.get(A.slice(0, 8));
  assert.equal(a.name, 'Meadow');
  assert.equal(a.key, A);
  assert.equal(a.ver, 'v1.18.0-lou-21');
  assert.equal(a.meshOnly, true);
  assert.deepEqual(a.relayChoice, { relay: R.slice(0, 8), route: 'path' });
  assert.deepEqual(a.relayHears[R.slice(0, 8)].hears, true);
  assert.deepEqual(a.relayPaths[R.slice(0, 8)], { pathLen: 2, path: 'A1B2', at: new Date(T0 * 1000).toISOString() });
  assert.equal((await two.stores.devices.get(R.slice(0, 8))).name, 'Relay');

  // a newer version learned in the second browser reaches the first
  two.clock.advance(100);
  await two.stores.devices.update(A.slice(0, 8), { ver: 'v1.19.0-lou-22' });
  assert.equal((await two.sync.run()).state, 'written');
  one.clock.advance(200);
  await one.sync.run();
  assert.equal((await one.stores.devices.get(A.slice(0, 8))).ver, 'v1.19.0-lou-22');
  assert.ok(B.same(await bookLocal(one.stores), await bookLocal(two.stores)), 'the same book on both');

  // every read and write named the exact topic
  assert.ok(subscriptions(broker).every((t) => t === TOPIC), subscriptions(broker).join());
  assert.ok(publishes(broker).every((p) => p.topic === TOPIC && p.retain));
  assert.equal(publishes(broker).length, 2);
  // nothing changed: nothing written
  one.clock.advance(100);
  assert.equal((await one.sync.run()).state, 'unchanged');
  assert.equal(publishes(broker).length, 2);
});

test('a removed node stays out, heard again or not, until the owner adds it back', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  const two = browser(broker);
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  await one.sync.run();
  await two.sync.run();
  assert.ok(await two.stores.devices.get(A.slice(0, 8)));

  // removed in the first browser, as the node screen does it
  one.clock.advance(120);
  await one.stores.devices.remove(A.slice(0, 8));
  await one.stores.book.removed(A);
  assert.equal((await one.sync.run()).state, 'written');
  two.clock.advance(300);
  const r = await two.sync.run();
  assert.equal(r.removed, 1);
  assert.equal(await two.stores.devices.get(A.slice(0, 8)), undefined, 'gone in the other browser too');

  // heard again: discovery finds its alive, and leaves it out
  const jobs = {
    discoverAlive: async () => [{ node: A.slice(0, 8), key: A, name: 'Meadow', state: 'online', alive: { state: 'online' } }],
    discover: async () => [],
    adopt: async () => { throw new Error('adopted a removed node'); },
  };
  const d = createDiscovery({ stores: two.stores, jobs });
  const out = await d.run({ force: true });
  assert.equal(out.added.length, 0);
  assert.equal(out.ignored, 1);
  // evidence for it (its version) changes fields only, never `added`
  two.clock.advance(10);
  await two.sync.run();
  assert.equal(B.listed((await two.stores.book.state()).doc.nodes[A]), false);

  // the owner adds it back by its key in the second browser: listed everywhere again
  two.clock.advance(100);
  await two.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  await two.stores.book.added(A);
  assert.equal((await two.sync.run()).state, 'written');
  one.clock.advance(1000);
  await one.sync.run();
  assert.ok(await one.stores.devices.get(A.slice(0, 8)), 'back in the first browser');
});

test('a node removed here while the list from the server is taken in stays removed, and the next one is still taken', async () => {
  const stores = openStores(memoryDb(), OWNER, { now: () => T0 * 1000 });
  for (const [node, name] of [[A, 'Meadow'], [R, 'Ridge']]) await stores.devices.add({ node, key: node, region: '', name });
  const gone = A.slice(0, 8);
  const later = (ver) => ({ added: T0, removed: null, f: { ver: [ver, T0 + 60] } });
  // The owner removes the node after the list was read: every look at the list still shows it.
  const kept = await stores.devices.list();
  await stores.devices.remove(gone);
  const seen = { ...stores, devices: { ...stores.devices, list: async () => kept } };
  assert.equal(await bookTake(seen, { nodes: { [A]: later('v2'), [R]: later('v3') } }), 1, 'one changed, not two');
  assert.equal(await stores.devices.get(gone), undefined);
  assert.equal((await stores.devices.get(R.slice(0, 8))).ver, 'v3');
});

test('a node the owner forgets after the lists were merged is not added back; one added again elsewhere is', async () => {
  const clock = clockAt(T0);
  const stores = openStores(memoryDb(), OWNER, { now: clock.now });
  await stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  const merged = await bookLocal(stores);
  clock.advance(5);
  await forget(stores, await stores.devices.get(A.slice(0, 8)));
  assert.equal(await bookTake(stores, merged), 0);
  assert.equal(await stores.devices.get(A.slice(0, 8)), undefined);
  const again = { ...merged, nodes: { [A]: { ...merged.nodes[A], added: T0 + 60 } } };   // by another client, later than the removal
  assert.equal(await bookTake(stores, again), 1);
  assert.equal((await stores.devices.get(A.slice(0, 8))).name, 'Meadow');
});

test('a node without its key, forgotten while an earlier one in the list is taken in, stays out until the owner adds it', async () => {
  const stores = openStores(memoryDb(), OWNER, { now: () => T0 * 1000 });
  const id = R.slice(0, 8);
  await stores.devices.add({ node: id, region: 'JKG' });
  const nodes = Object.fromEntries([A, R].map((k) => [k, { added: T0, removed: null, f: {} }]));
  const slow = { ...stores, devices: { ...stores.devices, add: async (d) => {
    const out = await stores.devices.add(d);
    const bare = await stores.devices.get(id);
    if (bare) await forget(stores, bare);          // while A is being added
    return out;
  } } };
  await bookTake(slow, { nodes });
  assert.deepEqual((await stores.devices.list()).map((d) => d.node), [A.slice(0, 8)]);
  // added by the owner with its whole key: no longer kept out here, so a later list may bring it back
  await stores.devices.add({ node: R, key: R, region: '' });
  await stores.book.added(R, T0 + 10);
  assert.deepEqual(await stores.meta.get(META.ignored), []);
  await forget(stores, await stores.devices.get(id));
  await bookTake(stores, { nodes: { [R]: { added: T0 + 60, removed: null, f: {} } } });
  assert.equal((await stores.devices.get(id))?.key, R);
});

test('a node that gave its own name to another one, and is removed at that moment, does not stop the list from the server', async () => {
  const stores = openStores(memoryDb(), OWNER, { now: () => T0 * 1000 });
  await stores.devices.add({ node: A, key: A, region: '', name: 'Ridge', bookAt: { name: OWN_NAME_AT } });
  await stores.devices.add({ node: R, key: R, region: '' });
  const kept = await stores.devices.list();
  await stores.devices.remove(A.slice(0, 8));
  const seen = { ...stores, devices: { ...stores.devices, list: async () => kept } };
  await bookTake(seen, { nodes: { [R]: { added: T0, removed: null, f: { name: ['Ridge', T0 + 60], ver: ['v3', T0 + 60] } } } });
  assert.equal(await stores.devices.get(A.slice(0, 8)), undefined);
  assert.equal((await stores.devices.get(R.slice(0, 8))).ver, 'v3');
});

test('switching off clears the server copy with an empty retained message, then reads and writes nothing', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  await one.sync.run();
  assert.ok(broker.retained.has(TOPIC));
  assert.equal((await one.sync.turnOff()).state, 'off');
  assert.equal(broker.retained.has(TOPIC), false, 'the server copy is gone');
  const last = publishes(broker).at(-1);
  assert.deepEqual([last.topic, last.retain, last.payload.length], [TOPIC, true, 0]);
  assert.equal(await one.stores.book.enabled(), false);
  const before = broker.received.length;
  one.clock.advance(1000);
  await one.stores.devices.update(A.slice(0, 8), { ver: 'v2' });
  assert.equal((await one.sync.run()).state, 'off');
  assert.equal(broker.received.length, before, 'nothing read or written while off');
  // on again: written at once
  assert.equal((await one.sync.turnOn()).state, 'written');
  assert.ok(broker.retained.has(TOPIC));
});

test('at most one write a minute: a change in between waits, marked dirty', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  assert.equal((await one.sync.run()).state, 'written');
  one.clock.advance(20);
  await one.stores.devices.update(A.slice(0, 8), { ver: 'v2' });
  assert.equal((await one.sync.run()).state, 'waiting');
  assert.equal((await one.stores.book.state()).dirty, true);
  one.clock.advance(41);
  assert.equal((await one.sync.run()).state, 'written');
  assert.equal((await one.stores.book.state()).dirty, false);
  // and again after 30 days with nothing changed, so the server's expiry never drops it
  one.clock.advance(31 * 86400);
  assert.equal((await one.sync.run()).state, 'written');
});

test('a book another key wrote, an altered one or an older one is ignored and changes nothing', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  await one.sync.run();
  const counter = (await one.stores.book.state()).lastCounter;
  // a book of ours with a lower counter, from a writer whose clock is behind: merged, not overwritten
  const old = B.empty('cli', 1);
  old.nodes[R] = { added: 5, removed: null, f: { name: ['Hill', 5] } };
  broker.retain(TOPIC, await B.sealBook(owner, old, counter - 18000));
  one.clock.advance(100);
  assert.equal((await one.sync.run()).state, 'written');
  assert.equal((await one.stores.devices.get(R.slice(0, 8))).name, 'Hill');
  const both = await retainedBook(broker);
  assert.deepEqual(Object.keys(both.doc.nodes).sort(), [A, R]);
  assert.equal(both.counter, T0 + 100, 'and the next counter is still above every one seen');
  // the same old book put back after the owner removed that node: the removal holds
  await one.stores.devices.remove(R.slice(0, 8));
  await one.stores.book.removed(R);
  broker.retain(TOPIC, await B.sealBook(owner, old, counter - 18000));
  one.clock.advance(100);
  await one.sync.run();
  assert.equal(await one.stores.devices.get(R.slice(0, 8)), undefined);
  // another owner's book on our topic: does not open
  const other = keyFromSeed(new Uint8Array(32).fill(3));
  broker.retain(TOPIC, await B.sealBook(other, old, counter + 100000));
  one.clock.advance(100);
  await one.sync.run();
  assert.equal(await one.stores.devices.get(R.slice(0, 8)), undefined);
});

test('a clock that was ahead at the last write does not hold the next one', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  one.clock.advance(7200);
  assert.equal((await one.sync.run()).state, 'written');
  one.clock.advance(-7200);
  await one.stores.devices.add({ node: R, key: R, region: '', name: 'Hill' });
  assert.equal((await one.sync.run()).state, 'written');
  assert.equal((await retainedBook(broker)).counter, T0 + 7201);
});

// The book as a peer whose clock is ahead wrote it: the node added and named at `t`.
const aheadBook = async (broker, t) => broker.retained.set(TOPIC, fromUtf8Bytes(await B.sealBook(owner,
  { v: 1, at: t, by: 'cli', nodes: { [A]: { added: t, removed: null, f: { name: ['Wrong', t] } } } }, t)));

test('a new name wins over one from a clock that was ahead, on a node here and on one added again', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  const id = A.slice(0, 8);
  await aheadBook(broker, T0 + 18000);
  await one.sync.run();
  assert.equal((await one.stores.devices.get(id)).name, 'Wrong');
  await one.stores.devices.update(id, { name: 'Meadow' });
  assert.equal((await one.sync.run()).state, 'written');
  assert.equal((await one.stores.devices.get(id)).name, 'Meadow');
  assert.deepEqual((await retainedBook(broker)).doc.nodes[A].f.name, ['Meadow', T0 + 18001]);
  // removed and added again: the name it replaces is only in the kept book
  await one.stores.book.removed(A);
  one.clock.advance(100);
  await one.sync.run();
  assert.equal(await one.stores.devices.get(id) ?? null, null);
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Hill' });
  await one.stores.book.added(A);
  one.clock.advance(100);
  await one.sync.run();
  assert.equal((await one.stores.devices.get(id)).name, 'Hill');
  assert.deepEqual((await retainedBook(broker)).doc.nodes[A].f.name, ['Hill', T0 + 18002]);
});

test('a change made while the book is published is kept and waits for the next write', async () => {
  for (const act of ['remove', 'rename']) {
    const broker = createFakeBroker();
    const clock = clockAt(T0);
    const stores = openStores(memoryDb(), OWNER, { now: clock.now });
    let during = null;                 // what the owner does while the server takes the book
    const slow = (opts, use) => withBook(opts, (b) => use({ ...b, write: async (body) => { const r = await b.write(body); await during?.(); return r; } }));
    const sync = createBookSync({ stores, ring: { handle: () => owner, hold: () => () => {} }, config: () => config,
      connect: connectVia(broker), clock, waitSecs: 0.3, withBook: slow });
    await stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
    await sync.start();                // written, and from here on it is told of changes
    await stores.devices.update(A.slice(0, 8), { ver: 'v1' });
    clock.advance(100);
    during = act === 'remove' ? () => stores.book.removed(A) : () => stores.devices.update(A.slice(0, 8), { name: 'Hill' });
    assert.equal((await sync.run()).state, 'written');
    during = null;
    assert.equal((await stores.book.state()).dirty, true, act);
    clock.advance(100);
    assert.equal((await sync.run()).state, 'written');
    assert.equal((await stores.book.state()).dirty, false, act);
    const entry = (await retainedBook(broker)).doc.nodes[A];
    if (act === 'remove') assert.equal(B.listed(entry), false);
    else assert.equal(entry.f.name[0], 'Hill');
    sync.stop();
  }
});

test('two changes of the kept book at the same moment both stay, in two tabs too', async () => {
  const { stores, db } = browser(createFakeBroker());
  const tab = openStores(db, OWNER, { now: () => T0 * 1000 });
  await Promise.all([stores.book.added(A, T0), tab.book.removed(R, T0)]);
  const { nodes } = (await stores.book.state()).doc;
  assert.deepEqual([nodes[A].added, nodes[R].removed], [T0, T0]);
  await assert.rejects(stores.book.added('short'), /64 hex/);
  await stores.book.added(R, T0 + 5);              // a refused change does not stop the next
  assert.equal((await stores.book.state()).doc.nodes[R].added, T0 + 5);
});

test('a book cut to size is written once, and one that cannot be cut is not written', async () => {
  const random = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const fill = (n, removedFrom) => Object.fromEntries(Array.from({ length: n }, (_, i) => [random(),
    { added: 1, removed: i < removedFrom ? null : 1000 + i, f: {} }]));
  const broker = createFakeBroker();
  const one = browser(broker);
  // removed ones only beside the listed: the oldest are left out, so the server's copy differs from ours for good
  await one.stores.book.update((s) => ({ ...s, doc: { ...s.doc, nodes: fill(240, 120) } }));
  assert.equal((await one.sync.run()).state, 'written');
  assert.ok(Object.keys((await retainedBook(broker)).doc.nodes).length < 240);
  for (const s of [100, 1000, 100000]) {
    one.clock.advance(s);
    assert.equal((await one.sync.run()).state, 'unchanged');
  }
  const two = browser(createFakeBroker());
  await two.stores.book.update((s) => ({ ...s, dirty: true, doc: { ...s.doc, nodes: fill(300, 300) } }));
  assert.equal((await two.sync.run()).state, 'too-big');
  assert.equal((await two.stores.book.state()).dirty, true, 'the change still waits');
});

test('two browsers agree on a removal that would be cut away', async () => {
  // one removed the node long ago; the other was away since, and still lists it
  const random = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const nodes = Object.fromEntries(Array.from({ length: 280 }, (_, i) => [random(), { added: 1, removed: i < 120 ? null : 1000 + i, f: {} }]));
  const oldest = Object.keys(nodes)[120];
  const behind = Object.fromEntries(Object.entries(nodes).filter(([k, e]) => !e.removed || k === oldest).map(([k, e]) => [k, { ...e, removed: null }]));
  const broker = createFakeBroker();
  const both = [browser(broker), browser(broker)];
  for (const [i, n] of [nodes, behind].entries()) await both[i].stores.book.update((s) => ({ ...s, doc: { ...s.doc, nodes: n } }));
  const said = [];
  for (let round = 0; round < 5; round += 1) {
    for (const b of both) {
      for (const c of both) c.clock.advance(100);
      said.push((await b.sync.run()).state);
    }
  }
  assert.deepEqual(said.slice(4), Array(6).fill('unchanged'), said.join());
  assert.ok((await both[1].stores.book.state()).doc.nodes[oldest].removed);
});

test('a name cut inside an emoji is not written again at every sync', async () => {
  const one = browser(createFakeBroker());
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow \ud83d' });
  assert.equal((await one.sync.run()).state, 'written');
  one.clock.advance(100);
  assert.equal((await one.sync.run()).state, 'unchanged');
});

test('a list too big to write here is not mentioned while the server holds the same', async (t) => {
  const one = browser(createFakeBroker());
  const nodes = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [i.toString(16).toUpperCase().padStart(64, '0'), { added: 1, removed: null, f: {} }]));
  await one.stores.book.update((s) => ({ ...s, doc: { ...s.doc, nodes } }));
  assert.equal((await one.sync.run()).state, 'written');
  // each program's DEFLATE gives its own size: from here on this one does not make anything smaller
  const real = globalThis.CompressionStream;
  t.after(() => { globalThis.CompressionStream = real; });
  globalThis.CompressionStream = class { constructor() { Object.assign(this, Duplex.toWeb(createDeflateRaw({ level: 0 }))); } };
  one.clock.advance(100);
  assert.equal((await one.sync.run()).state, 'unchanged');
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  one.clock.advance(100);
  assert.equal((await one.sync.run()).state, 'too-big');
});

test('the minute between writes at its limits', async () => {
  // -1: the clock was ahead at the last write, so it holds nothing; 0 and 59 are inside the minute; at 60 it is over
  for (const [since, state] of [[-1, 'written'], [0, 'waiting'], [59, 'waiting'], [60, 'written']]) {
    const broker = createFakeBroker();
    const one = browser(broker);
    await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
    assert.equal((await one.sync.run()).state, 'written');
    await one.stores.devices.add({ node: R, key: R, region: '', name: 'Hill' });
    one.clock.advance(since);
    assert.equal((await one.sync.run()).state, state, `${since} s after the last write`);
  }
});

test('a command server that keeps no book: nothing is written', async () => {
  const broker = createFakeBroker({ grant: (t, qos) => (t.startsWith('mcc/book/') ? 0x80 : qos) });
  const one = browser(broker);
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  assert.equal((await one.sync.run()).state, 'refused');
  assert.equal(publishes(broker).length, 0);
});

test('after a key replacement the merged book is written under the new key\'s ID', async () => {
  const broker = createFakeBroker();
  const db = memoryDb();
  const one = browser(broker, { db });
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  await one.stores.devices.add({ node: R, key: R, region: '', name: 'Gone' });
  await one.stores.devices.remove(R.slice(0, 8));
  await one.stores.book.removed(R);
  await one.sync.run();
  const next = keyFromSeed(new Uint8Array(32).fill(7));
  await copyStores(db, OWNER, next.publicKeyHex);
  const after = browser(broker, { handle: next, db, clock: clockAt(T0 + 500) });
  assert.equal((await after.sync.run()).state, 'written');
  const kept = await retainedBook(broker, next);
  assert.notEqual(B.topic(next.bookKeys().idHex), TOPIC);
  assert.equal(kept.doc.nodes[A].f.name[0], 'Meadow');
  assert.equal(B.listed(kept.doc.nodes[R]), false, 'the removal comes along');
  assert.ok(broker.retained.has(TOPIC), 'the old book is left to expire');
});

test('a write waits 60 s after a change, and pagehide gives a waiting change one more try', async () => {
  const broker = createFakeBroker();
  const timers = [];
  const clock = { ...clockAt(T0), setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; } };
  const one = browser(broker, { clock });
  const sync = createBookSync({ stores: one.stores, ring: { handle: () => owner, hold: () => () => {} }, config: () => config,
    connect: connectVia(broker), clock, waitSecs: 0.3 });
  await sync.start();
  assert.equal(publishes(broker).length, 0, 'an empty list is not written');
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  await new Promise((r) => { setTimeout(r, 10); });
  assert.deepEqual(timers.map((x) => x.ms), [60000]);
  await sync.flush();
  assert.equal(publishes(broker).length, 1, 'written at pagehide');
  assert.equal(timers[0].fn, null, 'the timer is cancelled');
  sync.stop();
  await one.stores.devices.update(A.slice(0, 8), { ver: 'v2' });
  await new Promise((r) => { setTimeout(r, 10); });
  assert.equal(timers.length, 1, 'stopped (locked): nothing scheduled');
  assert.equal(sync.flush(), null);
});

test('a node kept out on this device alone (discovery\'s undo) is not added back from the book', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  const two = browser(broker);
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  await one.sync.run();
  await two.stores.meta.set(META.ignored, [A.slice(0, 8)]);   // removed with discovery's undo, on this device only
  await two.sync.run();
  assert.equal(await two.stores.devices.get(A.slice(0, 8)), undefined);
});

test('a kept list with what cannot be used is cleaned, and not written again and again', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  const bad = { ['1'.repeat(64)]: { added: 5, f: { name: ['x', 'now'] } }, ['2'.repeat(64)]: { added: '5' } };
  await one.stores.book.save({ lastCounter: 0, lastSync: 0, lastWrite: 0, dirty: false, doc: { ...B.empty(), nodes: bad } });
  assert.deepEqual((await one.stores.book.state()).doc.nodes, { ['1'.repeat(64)]: { added: 5, f: {} } });
  const states = [];
  for (let i = 0; i < 4; i++) {
    states.push((await one.sync.run()).state);
    one.clock.advance(120);
  }
  assert.equal(states[0], 'written');
  assert.deepEqual(states.slice(2), ['unchanged', 'unchanged'], 'at most once more, when the node is added here');
});

// -- whose name wins: the owner's, with a time or without, over the one the node gave itself ----

const NODE8 = A.slice(0, 8);
async function put(broker, name, at, counter = T0) {
  const doc = { v: 1, at: counter, by: 'ha', nodes: { [A]: { added: 1795000000, removed: null, f: { name: [name, at] } } } };
  broker.retained.set(TOPIC, fromUtf8Bytes(await B.sealBook(owner, doc, counter)));
}
const served = async (broker) => (await retainedBook(broker)).doc.nodes[A].f.name;

for (const own of ['Aaa', 'Zzz']) {                     // before and after the owner's in the alphabet
  test(`a name without a date wins over the node's own (${own})`, async () => {
    const broker = createFakeBroker();
    const one = browser(broker);
    await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow', bookAt: {} });
    await put(broker, own, 3);
    assert.equal((await one.sync.run()).state, 'written');
    assert.equal((await one.stores.devices.get(NODE8)).name, 'Meadow');
    assert.deepEqual(await served(broker), ['Meadow', UNDATED_NAME_AT]);
    one.clock.advance(100);
    assert.equal((await one.sync.run()).state, 'unchanged');
    await put(broker, 'Hill', 1790000000, T0 + 200);    // a name given since wins
    await one.sync.run();
    assert.equal((await one.stores.devices.get(NODE8)).name, 'Hill');
  });

  test(`a found node's own name yields to one without a date from another tool (${own})`, async () => {
    const broker = createFakeBroker();
    const one = browser(broker);
    await one.stores.devices.add({ node: A, key: A, region: '', name: own, ownName: true });
    assert.deepEqual((await one.stores.devices.get(NODE8)).bookAt, { name: OWN_NAME_AT });
    await put(broker, 'Meadow', 0);
    assert.equal((await one.sync.run()).state, 'written');
    assert.equal((await one.stores.devices.get(NODE8)).name, 'Meadow');
    assert.deepEqual(await served(broker), ['Meadow', UNDATED_NAME_AT]);
  });
}

for (const name of ['', null, 5]) {
  test(`an undated value that is no name (${JSON.stringify(name)}) is left as it is`, async () => {
    const broker = createFakeBroker();
    const one = browser(broker);
    await one.stores.devices.add({ node: A, key: A, region: '', name: 'Own', ownName: true });
    await put(broker, name, 0);
    await one.sync.run();
    assert.equal((await one.stores.devices.get(NODE8)).name, 'Own');
    assert.deepEqual(await served(broker), ['Own', 1]);
  });
}

test('a name the owner cleared gives way to the node\'s own; other fields keep the time now', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  await one.sync.run();
  one.clock.advance(100);
  const cleared = (await one.stores.devices.update(NODE8, { name: '' })).bookAt.name;
  const d = await one.stores.devices.update(NODE8, { name: 'Own', ver: 'v1' }, { ownName: true });
  assert.deepEqual(d.bookAt, { name: OWN_NAME_AT, cleared, ver: T0 + 100 });
  await one.sync.run();
  assert.equal((await one.stores.devices.get(NODE8)).name, 'Own');
  assert.deepEqual(await served(broker), ['', cleared]);
  const named = (await one.stores.devices.update(NODE8, { name: 'Hill' })).bookAt.name;    // later than the clearing
  assert.equal(named, cleared + 1);
  one.clock.advance(100);
  await one.sync.run();
  assert.deepEqual(await served(broker), ['Hill', named]);
});

for (const c of M.book.names) {
  test(`the name cases every tool shares: ${c.name}`, async () => {
    const broker = createFakeBroker();
    const one = browser(broker);
    if (c.here) await one.stores.devices.add({ node: A, key: A, region: '', name: c.here[0], bookAt: { name: c.here[1] } });
    if (c.book) await put(broker, ...c.book);
    await one.sync.run();
    if (!(await one.stores.devices.get(NODE8))) await one.stores.devices.add({ node: A, key: A, region: '' });
    await one.stores.devices.update(NODE8, { name: c.own }, { ownName: true });
    one.clock.advance(100);
    await one.sync.run();
    assert.deepEqual([(await one.stores.devices.get(NODE8)).name, await served(broker)], [c.shown, c.kept]);
    one.clock.advance(100);
    const again = await one.sync.run();
    assert.deepEqual([again.state, again.took], ['unchanged', 0]);
  });
}

for (const cleared of [true, false]) {
  test(`the owner's name is not held up by another node's own (${cleared ? 'cleared' : 'never named'})`, async () => {
    const broker = createFakeBroker();
    const [one, two] = [browser(broker), browser(broker)];
    await one.stores.devices.add({ node: A, key: A, region: '', name: cleared ? 'Meadow' : '' });
    if (cleared) await one.stores.devices.update(NODE8, { name: '' });
    await one.stores.devices.update(NODE8, { name: 'Same' }, { ownName: true });
    await two.stores.devices.add({ node: R, key: R, region: '', name: 'same' });
    await two.sync.run();
    await one.sync.run();
    const names = Object.fromEntries((await one.stores.devices.list()).map((d) => [d.node, d.name]));
    assert.deepEqual(names, { [NODE8]: '', [R.slice(0, 8)]: 'same' });
    one.clock.advance(100);
    await one.sync.run();
    one.clock.advance(100);
    const again = await one.sync.run();
    assert.deepEqual([again.state, again.took], ['unchanged', 0]);
  });
}

test('the owner\'s name without a date is not moved aside', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  await one.stores.devices.add({ node: R, key: R, region: '', name: 'Hill', bookAt: {} });
  await put(broker, 'Hill', T0);
  await one.sync.run();
  assert.deepEqual([(await one.stores.devices.get(NODE8)).name, (await one.stores.devices.get(R.slice(0, 8))).name], ['', 'Hill']);
  one.clock.advance(100);
  assert.equal((await one.sync.run()).took, 0);
});

test('a node kept out here moves nobody aside', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  await one.stores.devices.add({ node: R, key: R, region: '', name: 'Hill', ownName: true });
  await one.stores.meta.set(META.ignored, [NODE8]);
  await put(broker, 'Hill', T0);
  await one.sync.run();
  assert.deepEqual((await one.stores.devices.list()).map((d) => d.name), ['Hill']);
  one.clock.advance(100);
  assert.equal((await one.sync.run()).took, 0);
});

test('the node\'s own name that another has is left out, and the rest of the answer is kept', async () => {
  const one = browser(createFakeBroker());
  await one.stores.devices.add({ node: R, key: R, region: '', name: 'Same' });
  await one.stores.devices.add({ node: A, key: A, region: '' });
  const d = await one.stores.devices.update(NODE8, { name: 'same', ver: 'v2' }, { ownName: true });
  assert.deepEqual([d.name, d.ver], ['', 'v2']);
});

test('a node without a name takes the time of a clearing once', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  await one.stores.devices.add({ node: A, key: A, region: '' });
  await put(broker, '', T0);
  await one.sync.run();
  assert.equal((await one.stores.devices.get(NODE8)).bookAt.name, T0);
  one.clock.advance(100);
  assert.equal((await one.sync.run()).took, 0);
});

test('the node\'s own name typed by the owner is the owner\'s', async () => {
  const one = browser(createFakeBroker());
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Own', ownName: true });
  assert.equal((await one.stores.devices.update(NODE8, { name: 'Own' }, { ownName: true })).bookAt.name, OWN_NAME_AT);
  assert.equal((await one.stores.devices.update(NODE8, { ver: 'v2' })).bookAt.name, OWN_NAME_AT);
  assert.equal((await one.stores.devices.update(NODE8, { name: 'Own' })).bookAt.name, T0);
});

test('two nodes cleared in another browser both lose their names', async () => {
  const broker = createFakeBroker();
  const [one, two] = [browser(broker), browser(broker)];
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  await one.stores.devices.add({ node: R, key: R, region: '', name: 'Hill' });
  await one.sync.run();
  await two.sync.run();
  one.clock.advance(100);
  for (const d of await one.stores.devices.list()) await one.stores.devices.update(d.node, { name: '' });
  await one.sync.run();
  await two.sync.run();
  assert.deepEqual((await two.stores.devices.list()).map((d) => d.name), ['', '']);
});

test('the node\'s own name never replaces one that came while it was asked', async () => {
  const one = browser(createFakeBroker());
  await one.stores.devices.add({ node: A, key: A, region: '', name: 'Meadow' });
  const given = { name: 'Own', ver: 'v1' };
  const d = await one.stores.devices.update(NODE8, given, { ownName: true });   // what a caller with an old device does
  assert.deepEqual([d.name, d.bookAt.name, d.ver, given.name], ['Meadow', T0, 'v1', 'Own']);
});

test('an undated name in the kept list wins over the node\'s own', async () => {
  const broker = createFakeBroker();
  const one = browser(broker);
  await one.stores.devices.add({ node: R, key: R, region: '', name: 'Meadow' });   // the name is taken here
  await one.stores.devices.add({ node: A, key: A, region: '' });
  await one.stores.book.update((state) => ({ ...state, doc: { ...state.doc,
    nodes: { ...state.doc.nodes, [A]: { added: 5, removed: null, f: { name: ['Meadow', 0] } } } } }));
  await put(broker, 'Own', 1);
  await one.sync.run();
  assert.deepEqual(await served(broker), ['Meadow', UNDATED_NAME_AT]);
});

test('an edit form sends only what was changed', () => {
  const shown = { name: 'Own', notes: '', meshOnly: null };
  assert.deepEqual(editedFields(shown, { name: 'Own', notes: 'on the roof', meshOnly: null }), { notes: 'on the roof' });
  assert.deepEqual(editedFields(shown, { name: '', notes: '', meshOnly: false }), { name: '', meshOnly: false });
});

// The form on the node's page, on a page of plain objects: enough to read its fields and to press Save.
test('a name the node gave itself becomes the owner\'s by typing it in the form', async () => {
  const before = { document: globalThis.document, Node: globalThis.Node };
  globalThis.Node = class {};
  class El extends globalThis.Node {
    constructor(tag) { super(); Object.assign(this, { tag, attrs: {}, kids: [], on: {} }); }
    setAttribute(k, v) { this.attrs[k] = v; if (k === 'value') this.value = v; }
    append(...kids) { this.kids.push(...kids); }
    addEventListener(name, f) { this.on[name] = f; }
    all(tag) { return this.kids.filter((k) => k instanceof El).flatMap((k) => [...(k.tag === tag ? [k] : []), ...k.all(tag)]); }
  }
  globalThis.document = { createElement: (tag) => new El(tag), createTextNode: (text) => Object.assign(new El('#'), { text }) };
  try {
    const sent = [];
    const svc = { rules: rulesFrom(Object.fromEntries(['cautions', 'commands', 'denylist', 'facts', 'firmware'].map((n) => [n, data(n)]))), stores: { devices: { update: async (_node, changes) => { sent.push(changes); } } } };
    const ctx = { t: (key, v) => key + (v?.name || ''), signal: undefined };
    const save = async (bookAt, typed, more = {}) => {
      const form = editForm(ctx, svc, { node: 'A1B2C3D4', name: 'Own', notes: '', ver: 'v1', bookAt, ...more }, () => {});
      const [name] = form.all('input');
      const shown = [name.value, form.all('#').some((n) => n.text === 'node.ownNameHintOwn')];
      if (typed !== undefined) name.value = typed;
      await form.on.submit({ preventDefault() {} });
      return shown;
    };
    assert.deepEqual(await save({ name: OWN_NAME_AT }), ['', true]);
    assert.deepEqual(await save({ name: OWN_NAME_AT }, 'Own'), ['', true]);
    assert.deepEqual(await save({ name: UNDATED_NAME_AT }), ['Own', false]);
    assert.deepEqual(await save({ name: UNDATED_NAME_AT }, ''), ['Own', false]);
    assert.deepEqual(sent, [{}, { name: 'Own' }, {}, { name: '' }]);
    // Listed with a number, since another node had the name: the form tells what the node says.
    assert.deepEqual(await save({ name: OWN_NAME_AT }, undefined, { name: 'Own-2', nodeName: 'Own' }), ['', true]);
    // Saved before that was kept: from its last message.
    assert.deepEqual(await save({ name: OWN_NAME_AT }, undefined, { name: 'Own-2', alive: { name: 'Own\n' }, heard: { name: 'Old' } }), ['', true]);
    assert.deepEqual(await save({ name: OWN_NAME_AT }, undefined, { name: 'Own-2', alive: null, heard: { name: 'Own' } }), ['', true]);
  } finally { Object.assign(globalThis, before); }
});

test('what the node calls itself is kept beside the name in the list, from its newest message', async () => {
  const { stores } = browser(createFakeBroker());
  await stores.devices.add({ node: A, key: A, region: '', name: 'Mast', notes: '' });
  const told = async (changes) => { const d = await stores.devices.update(NODE8, changes); return [d.name, d.nodeName]; };
  const alive = (name, sequence, boot = 1) => ({ alive: { name, boot, sequence, state: 'online' } });
  assert.deepEqual(await told(alive('First', 1)), ['Mast', 'First']);
  assert.deepEqual(await told({ nodeName: 'Newest' }), ['Mast', 'Newest']);              // what `get name` says after it
  assert.deepEqual(await told(alive('First', 1)), ['Mast', 'Newest'], 'the same message read again');
  assert.deepEqual(await told(alive('Second', 2)), ['Mast', 'Second']);
  assert.deepEqual(await told(alive('Third', 2, 2)), ['Mast', 'Third'], 'another start of the node');
  assert.deepEqual(await told(alive('', 3, 2)), ['Mast', 'Third'], 'a message without a name');
  assert.deepEqual(await told(alive('\n', 4, 2)), ['Mast', 'Third'], 'nor one with nothing to read in it');
  assert.deepEqual(await told({ alive: null }), ['Mast', 'Third']);
  assert.deepEqual(await told(alive('1234567890123', 5, 2)), ['Mast', '1234567890123'], 'an alive has room for the whole name');
  const heard = (name, sequence) => ({ heard: { name, boot: 5, sequence } });
  assert.deepEqual(await told(heard('123456789012', 1)), ['Mast', '123456789012']);
  assert.deepEqual(await told(heard('1234567890123', 2)), ['Mast', '1234567890123\u2026'], 'an announce may cut a long name');
  assert.deepEqual(await told(heard('G\u00f6teborg-\u00e5\u00e4', 3)), ['Mast', 'G\u00f6teborg-\u00e5\u00e4\u2026'], '13 bytes in 11 letters');
});

test('a name from a node comes in without control characters', async () => {
  const { stores } = browser(createFakeBroker());
  const ugly = ' Ha\u0000l\nl\u202e\u2028\u001b ', clean = 'Ha l l';
  const d = await stores.devices.add({ node: A, key: A, region: '', name: ugly, ownName: true });
  assert.equal(d.name, clean);
  const other = await stores.devices.add({ node: R, key: R, region: '' });
  const got = await stores.devices.update(other.node, { name: `${ugly}2`, alive: { name: ugly, boot: 1, sequence: 1 } }, { ownName: true });
  assert.deepEqual([got.name, got.nodeName, got.alive.name], ['Ha l l    2', clean, clean]);
  assert.equal(cleanName('\ud83d\udc68\u200d\ud83d\udc69 \u00c5'), '\ud83d\udc68\u200d\ud83d\udc69 \u00c5', 'an emoji of several parts stays');
  assert.deepEqual([cleanName(undefined), cleanName(null), cleanName('\n')], ['', '', '']);
  // The owner's own text is theirs.
  assert.equal((await stores.devices.update(NODE8, { name: 'My\tmast' })).name, 'My\tmast');
});
