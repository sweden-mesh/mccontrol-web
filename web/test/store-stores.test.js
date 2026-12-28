// lib/store: devices, groups (RM-4), sets, history and meta, per key, over the in-memory db.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from '../lib/store/db.js';
import { deriveFacts, eventId, openStores, resultKind, validName } from '../lib/store/index.js';
import { rulesFrom } from '../lib/protocol/rules.js';
import { data } from './protocol-helpers.js';

const OWNER = 'A'.repeat(64);
const OTHER = 'B'.repeat(64);
const KEY = `A1B2C3D4${'0'.repeat(56)}`;
const sets = data('brokers').default_sets;
const rules = rulesFrom({ denylist: data('denylist'), cautions: data('cautions'), commands: data('commands'), firmware: data('firmware'), facts: data('facts') });

function clockAt(start = Date.parse('2026-11-17T10:00:00Z')) {
  let t = start;
  return { now: () => t, tick: (ms = 1000) => { t += ms; } };
}

test('devices: add by key or prefix, unique node and name, update, remove leaves groups', async () => {
  const s = openStores(memoryDb(), OWNER.toLowerCase());
  assert.equal(s.owner, OWNER);
  const d = await s.devices.add({ node: KEY, region: 'jkg', name: 'Meadow' });
  assert.equal(d.id, 'A1B2C3D4');
  assert.equal(d.key, KEY);
  assert.equal(d.region, 'JKG');
  assert.ok(d.created && d.updated);
  await assert.rejects(s.devices.add({ node: 'a1b2c3d4', region: 'JKG' }), /already/);
  await assert.rejects(s.devices.add({ node: 'E1F2A3B4', region: 'JKG', name: 'meadow' }), /named/);
  await assert.rejects(s.devices.add({ node: 'F355', region: 'JKG' }), /8 hex/);
  await assert.rejects(s.devices.add({ node: 'E1F2A3B4', region: 'J' }), /IATA/);
  const g = await s.devices.add({ node: 'E1F2A3B4', region: 'JKG' });
  assert.equal(g.key, null);
  assert.equal((await s.devices.update('e1f2a3b4', { name: 'Orchard' })).name, 'Orchard');
  await assert.rejects(s.devices.update('E1F2A3B4', { name: 'MEADOW' }), /named/);
  await s.groups.create('canary', ['A1B2C3D4', 'E1F2A3B4']);
  await s.devices.remove('E1F2A3B4');
  assert.deepEqual((await s.groups.get('canary')).members, ['A1B2C3D4']);
  assert.equal((await s.devices.list()).length, 1);
});

test('records of another key are invisible', async () => {
  const db = memoryDb();
  const a = openStores(db, OWNER);
  const b = openStores(db, OTHER);
  await a.devices.add({ node: KEY, region: 'JKG' });
  await a.history.append({ node: 'A1B2C3D4', command: 'ver', code: 0, reply: '> x' });
  assert.equal((await b.devices.list()).length, 0);
  assert.equal((await b.history.list()).length, 0);
  assert.throws(() => openStores(db, 'abc'), /64-hex/);
});

test('groups: one-word names, members change, a missing group says so', async () => {
  const s = openStores(memoryDb(), OWNER);
  await s.devices.add({ node: KEY, region: 'JKG' });
  await s.devices.add({ node: 'E1F2A3B4', region: 'JKG' });
  await assert.rejects(s.groups.create('two words'), /one word/);
  await s.groups.create('Canary', ['a1b2c3d4']);
  await assert.rejects(s.groups.create('canary'), /exists/);
  const g = await s.groups.change('canary', { add: ['E1F2A3B4'], remove: ['A1B2C3D4'] });
  assert.deepEqual(g.members, ['E1F2A3B4']);
  await s.groups.remove('canary');
  assert.equal(await s.groups.get('canary'), null);
  await assert.rejects(s.groups.remove('canary'), /No group/);
  assert.equal(validName('Site.North-1'), 'site.north-1');
});

test('sets: the shipped one until removed, at most six steps', async () => {
  const s = openStores(memoryDb(), OWNER, { defaultSets: sets });
  assert.deepEqual(Object.keys(await s.sets.list()), ['add-scope']);
  await s.sets.save('reads', ['ver', ' get name ', '']);
  assert.deepEqual((await s.sets.list()).reads, ['ver', 'get name']);
  await assert.rejects(s.sets.save('x', []), /at least one/);
  await assert.rejects(s.sets.save('x', ['a', 'b', 'c', 'd', 'e', 'f', 'g']), /at most 6/);
  await s.sets.remove('add-scope');
  assert.deepEqual(Object.keys(await s.sets.list()), ['reads']);
  await assert.rejects(s.sets.remove('add-scope'), /No set/);
});

test('history: append-only events with stable ids, filters, and an import that never overwrites', async () => {
  const clock = clockAt();
  const s = openStores(memoryDb(), OWNER, { now: clock.now });
  const e1 = await s.history.append({ node: 'a1b2c3d4', command: 'ver', code: 0, reply: '> v', verified: true });
  clock.tick();
  const e2 = await s.history.append({ node: 'A1B2C3D4', command: 'get name', code: 14, reply: '', verified: true });
  clock.tick();
  const e3 = await s.history.append({ node: 'E1F2A3B4', command: 'ver', code: null });
  clock.tick();
  const e4 = await s.history.append({ node: null, region: 'JKG', command: 'ver', note: '1 of 2 answered' });
  assert.equal(new Set([e1.id, e2.id, e3.id, e4.id]).size, 4);
  assert.equal(e1.created, e1.updated);
  assert.equal(e1.v, 1);
  assert.equal(e1.node, 'A1B2C3D4');
  assert.deepEqual((await s.history.list()).map((e) => e.id), [e4.id, e3.id, e2.id, e1.id]);
  assert.deepEqual((await s.history.list({ result: 'refused' })).map((e) => e.id), [e2.id]);
  assert.deepEqual((await s.history.list({ result: 'silent' })).map((e) => e.id), [e3.id]);
  assert.deepEqual((await s.history.list({ node: 'all' })).map((e) => e.id), [e4.id]);
  assert.equal(resultKind(e4), 'summary');
  assert.equal(resultKind({ code: 0, verified: false, node: 'X' }), 'forged');

  const exported = await s.history.list();
  const fresh = openStores(memoryDb(), OWNER);
  assert.deepEqual(await fresh.history.import(exported), { added: 4, skipped: 0, foreign: 0 });
  assert.deepEqual(await fresh.history.import([...exported, { ...exported[0], owner: OTHER, id: 'zz' }, { bad: 1 }]),
    { added: 0, skipped: 5, foreign: 1 });
  assert.deepEqual((await fresh.history.list()).map((e) => e.id), exported.map((e) => e.id));
  await assert.rejects(fresh.history.import({}), /list/);
  // W-12: a crafted file cannot smuggle odd types into the history.
  const good = { id: 'x1', at: '2026-11-17T10:00:00.000Z', node: 'A1B2C3D4', command: 'ver', code: 0, reply: 'v1', verified: true };
  const bad = [
    { ...good, id: 'b1', verified: 'yes' }, { ...good, id: 'b2', node: '<img>' }, { ...good, id: 'b3', code: '0' },
    { ...good, id: 'b4', reply: 'x'.repeat(5000) }, { ...good, id: 'b5', at: 'soon' }, { ...good, id: 'b 6' },
    { ...good, id: 'b7', reply: { toString: 1 } },
  ];
  assert.deepEqual(await fresh.history.import([good, ...bad]), { added: 1, skipped: bad.length, foreign: 0 });
});

test('event ids sort by time', () => {
  assert.ok(eventId(1000) < eventId(2000));
  assert.match(eventId(Date.now()), /^[0-9a-z]{9}-[0-9a-f]{16}$/);
});

test('facts: newest answer wins, a forged one counts for nothing, unknown reads stay raw', async () => {
  const device = { reads: { ver: { reply: '> v1.17.1-ar-10', at: '2026-11-01T00:00:00Z', verified: null },
    board: { reply: '> Heltec V3', at: '2026-11-01T00:00:00Z', verified: true } } };
  const events = [
    { at: '2026-11-02T00:00:00Z', command: 'ver', code: 0, reply: '> v1.18.0-lou-18', verified: true },
    { at: '2026-11-03T00:00:00Z', command: 'ver', code: 0, reply: '> forged', verified: false },
    { at: '2026-11-02T00:00:00Z', command: 'set txdelay 0.5', code: 0, reply: 'OK', verified: true },
  ];
  const { facts, raw } = deriveFacts(device, events, rules.parseFacts);
  assert.equal(facts.version.value, 'v1.18.0-lou-18');
  assert.equal(facts.txdelay.value, '0.5');
  assert.equal(raw.board.reply, '> Heltec V3');
});

// A database where `act` happens just before a device is saved: what another tab, or the owner, can do
// between another job's read and its write.
function justBeforeSaving(act) {
  const db = memoryDb();
  let armed = false;
  const first = async (store) => { if (armed && store === 'devices') { armed = false; await act(openStores(db, OWNER)); } };
  const stores = openStores({ ...db,
    put: async (store, record) => { await first(store); return db.put(store, record); },
    change: async (store, ...rest) => { await first(store); return db.change(store, ...rest); } }, OWNER);
  return { stores, arm: () => { armed = true; } };
}

test('a node removed, renamed or changed just before another job saves it stays so', async () => {
  const save = async (act, changes = { ver: 'v2' }) => {
    const { stores, arm } = justBeforeSaving(act);
    await stores.devices.add({ node: KEY, region: 'JKG', name: 'Meadow' });
    arm();
    const saved = await stores.devices.update('a1b2c3d4', changes).catch((e) => e.message);
    return { saved, now: await stores.devices.get('A1B2C3D4') };
  };
  const removed = await save((s) => s.devices.remove('A1B2C3D4'));
  assert.equal(removed.saved, 'No such node.');
  assert.equal(removed.now ?? null, null);
  const renamed = await save((s) => s.devices.update('A1B2C3D4', { name: 'Orchard' }));
  assert.deepEqual([renamed.now.name, renamed.now.ver], ['Orchard', 'v2']);
  assert.deepEqual(renamed.saved, renamed.now);
  // Both change a book field: the later one gets the later time, or a merge would undo it.
  const twice = await save((s) => s.devices.update('A1B2C3D4', { name: 'Orchard' }), { name: 'Brook' });
  const once = await save(() => {}, { name: 'Brook' });
  assert.equal(twice.now.name, 'Brook');
  assert.ok(twice.now.bookAt.name > once.now.bookAt.name, `${twice.now.bookAt.name} ${once.now.bookAt.name}`);
});

test('a refused change saves nothing', async () => {
  const s = openStores(memoryDb(), OWNER);
  await s.devices.add({ node: KEY, region: 'JKG', name: 'Meadow' });
  await s.devices.add({ node: 'E1F2A3B4', region: 'JKG', name: 'Orchard' });
  const before = await s.devices.get('A1B2C3D4');
  await assert.rejects(s.devices.update('A1B2C3D4', { ver: 'v2', region: 'J' }), /IATA/);
  await assert.rejects(s.devices.update('A1B2C3D4', { ver: 'v2', name: 'orchard' }), /named/);
  await assert.rejects(s.devices.update('F1F2F3F4', { ver: 'v2' }), /No such node/);
  assert.deepEqual(await s.devices.get('A1B2C3D4'), before);
  assert.equal((await s.devices.list()).length, 2);
});

test('a saved node keeps when it was added and gets the time it was changed', async () => {
  const clock = clockAt();
  const s = openStores(memoryDb(), OWNER, { now: clock.now });
  const added = await s.devices.add({ node: KEY, region: 'JKG' });
  clock.tick(5000);
  const saved = await s.devices.update('A1B2C3D4', { ver: 'v2' });
  assert.equal(saved.created, added.created);
  assert.equal(Date.parse(saved.updated) - Date.parse(added.updated), 5000);
});

test('two commands at the same moment get a counter each, to the node and to its relay', async () => {
  const s = openStores(memoryDb(), OWNER);
  await s.devices.add({ node: KEY, region: 'JKG' });
  for (const [take, field] of [['nextCounter', 'counter'], ['nextForwardCounter', 'forwardCounter']]) {
    const got = await Promise.all([1, 2, 3].map(() => s.devices[take]('A1B2C3D4', 1000)));
    assert.deepEqual(got.sort(), [1000, 1001, 1002], take);
    assert.equal((await s.devices.get('A1B2C3D4'))[field], 1002);
    assert.equal(await s.devices[take]('A1B2C3D4', 5000), 5000, 'the clock is ahead again');
    await assert.rejects(s.devices[take]('FFFFFFFF', 1000), /No such node/);
  }
  await s.devices.update('A1B2C3D4', { alive: { last_counter: 9000 } });
  assert.equal(await s.devices.nextCounter('A1B2C3D4', 6000), 9001, 'above the last one the node took');
});

test('a setting changed twice at the same moment keeps both changes', async () => {
  const s = openStores(memoryDb(), OWNER);
  const got = await Promise.all(['a', 'b'].map((n) => s.meta.change('list', (was) => [...(was || []), n])));
  assert.deepEqual(got.at(-1), ['a', 'b']);
  assert.deepEqual(await s.meta.get('list'), ['a', 'b']);
});

test('one thing known of an alive is added to the alive kept at that moment', async () => {
  const s = openStores(memoryDb(), OWNER);
  await s.devices.add({ node: KEY, region: 'JKG' });
  await s.devices.update('A1B2C3D4', { alive: (kept) => ({ ...kept, relay: true }) });
  assert.deepEqual((await s.devices.get('A1B2C3D4')).alive, { relay: true }, 'none kept yet');
  await Promise.all([s.devices.update('A1B2C3D4', { alive: { last_counter: 9000 } }), s.devices.update('A1B2C3D4', { alive: (kept) => ({ ...kept, relay: false }) })]);
  assert.deepEqual((await s.devices.get('A1B2C3D4')).alive, { last_counter: 9000, relay: false });
});

test('the last counter a node took never goes back, whichever alive is saved last', async () => {
  const s = openStores(memoryDb(), OWNER);
  await s.devices.add({ node: KEY, region: 'JKG' });
  const save = async (alive) => (await s.devices.update('A1B2C3D4', { alive })).alive;
  assert.deepEqual(await save({ state: 'offline' }), { state: 'offline' }, 'none known: none made up');
  await save({ state: 'online', boot: 2, last_counter: 9000 });
  assert.deepEqual(await save({ state: 'online', boot: 1, last_counter: 5 }), { state: 'online', boot: 1, last_counter: 9000 }, 'read before the one kept');
  assert.deepEqual(await save({ state: 'offline' }), { state: 'offline', last_counter: 9000 }, 'one that says no counter');
  assert.equal((await save({ last_counter: 9001 })).last_counter, 9001);
  assert.equal(await save(null), null);
});

test('two answers kept at the same moment both stay', async () => {
  const s = openStores(memoryDb(), OWNER);
  await s.devices.add({ node: KEY, region: 'JKG' });
  await Promise.all([s.devices.rememberRead('A1B2C3D4', 'ver', '> v1', true), s.devices.rememberRead('A1B2C3D4', 'get  name', '> Mast', false)]);
  const { reads } = await s.devices.get('A1B2C3D4');
  assert.deepEqual([reads.ver.reply, reads.ver.verified, reads['get name'].reply, reads['get name'].verified], ['> v1', true, '> Mast', false]);
  await assert.rejects(s.devices.rememberRead('FFFFFFFF', 'ver', '> v1', true), /No such node/);
});

test('updateListed: a node that is gone gives null, and any other fault is still told', async () => {
  const s = openStores(memoryDb(), OWNER);
  await s.devices.add({ node: KEY, region: 'JKG', name: 'Mast' });
  await s.devices.add({ node: 'B'.repeat(64), region: 'JKG', name: 'Barn' });
  assert.equal((await s.devices.updateListed('A1B2C3D4', { ver: 'v2' })).ver, 'v2');
  await assert.rejects(s.devices.updateListed('A1B2C3D4', { name: 'Barn' }));
  await s.devices.remove('A1B2C3D4');
  assert.equal(await s.devices.updateListed('A1B2C3D4', { ver: 'v3' }), null);
  assert.equal(await s.devices.get('A1B2C3D4'), undefined);
});
