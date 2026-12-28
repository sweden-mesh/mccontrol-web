// W-67: a node with no battery reading of its own shows the one that Observers read by radio and Beacon
// kept. The answers have the documented shape (beacon-docs, api-contract.md, "Node telemetry").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRefresh, META } from '../lib/refresh/index.js';
import { batteryReading, needsAttention } from '../lib/jobs/overview.js';
import { refreshFleet } from '../lib/jobs/fleet.js';
import { beaconClient, polledBattery } from '../lib/stats/beacon-client.js';
import { batteryWords } from '../ui/screens/node-kit.js';
import { fakeBeacon, fakeClock, fakeJobs, HOUR, memStores, MIN, T0 } from './auto-fakes.js';

const BASE = 'https://beacon.test/api/v1';
const SOLAR = 'A1B2C3D4';
const RIDGE = '4F12F72B';
const keyOf = (node) => `${node.toLowerCase()}${'0'.repeat(56)}`;
const answer = (...points) => ({ range: '168h', interval: '1h', polled: points.length > 0, untrustedReadings: 0, foreign: 'none', points });
const point = (hoursAgo, batteryMv) => ({ t: T0 - hoursAgo * HOUR, readings: 1, ...(batteryMv === undefined ? {} : { batteryMv }) });
const iso = (hoursAgo) => new Date(T0 - hoursAgo * HOUR).toISOString();

// A Beacon over HTTP: `telemetry[node]` is the answer (a function is called) for a node read by radio.
async function setup({ telemetry = {}, nodes = [SOLAR], item = {}, observer = null } = {}) {
  const clock = fakeClock();
  const stores = memStores(clock);
  for (const n of nodes) await stores.devices.add({ node: n, key: keyOf(n), region: 'JKG', name: n });
  const asked = [];
  const world = { telemetry, item, observer, down: false };
  const fetch = async (url, opts = {}) => {
    const path = url.slice(BASE.length);
    asked.push({ path, url, opts });
    if (world.down) throw new TypeError('fetch failed');
    const ok = (body) => ({ ok: true, status: 200, json: async () => structuredClone(body) });
    const find = path.match(/^\/nodes\?pubkeyPrefix=([0-9a-f]+)&limit=2$/);
    if (find) return ok({ items: [{ id: `id-${find[1].slice(0, 8).toUpperCase()}`, publicKey: find[1], iatas: [], ...world.item }] });
    if (path.startsWith('/observers/') && world.observer) return ok(world.observer);
    const tel = path.match(/^\/nodes\/id-([0-9A-F]{8})\/telemetry\?range=168h&interval=1h$/);
    const a = tel && world.telemetry[tel[1]];
    if (typeof a === 'function') return a(opts);
    return a === undefined ? { ok: false, status: 404, json: async () => ({}) } : ok(a);
  };
  const beacon = beaconClient({ base: BASE, fetch });
  const writes = [];                                       // what the pass stored in `polled`
  const devices = { ...stores.devices, update: (n, c, o) => { if ('polled' in c) writes.push(n); return stores.devices.update(n, c, o); } };
  const r = createRefresh({ stores: { ...stores, devices }, beacon, jobs: fakeJobs(stores), clock });
  const polls = () => asked.filter((x) => x.path.includes('/telemetry'));
  return { clock, stores, beacon, writes, r, asked, polls, world, device: (n = SOLAR) => stores.devices.get(n) };
}

const ctxOf = (lang) => {
  const strings = JSON.parse(readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'));
  return { lang, t: (k, v = {}) => String(strings[k] ?? k).replace(/\{(\w+)\}/g, (_, n) => v[n] ?? '') };
};

test('polledBattery: the newest point that has a battery, whatever the order', () => {
  assert.deepEqual(polledBattery(answer(point(9, 3700), point(3, 3900), point(6, 3800)), T0), { batteryMv: 3900, at: iso(3) });
  assert.deepEqual(polledBattery(answer(point(9, 3700), point(3), point(2, null), point(1, 0)), T0), { batteryMv: 3700, at: iso(9) });
  assert.deepEqual(polledBattery(answer(point(0, 3710)), T0), { batteryMv: 3710, at: iso(0) });
});

test('polledBattery: missing, null, 0, future and nonsense are no reading', () => {
  for (const mv of [undefined, null, 0, -5, '3900', NaN, 1e9]) assert.equal(polledBattery(answer(point(1, mv)), T0), null, String(mv));
  assert.equal(polledBattery(answer(point(-1, 3900)), T0), null);
  assert.equal(polledBattery(answer({ t: T0 + 5 * MIN + 1, batteryMv: 3900 }), T0), null);
  assert.deepEqual(polledBattery(answer(point(2, 3800), point(-1, 3900)), T0), { batteryMv: 3800, at: iso(2) });
  for (const t of [undefined, null, 0, '1', NaN]) assert.equal(polledBattery(answer({ t, batteryMv: 3900 }), T0), null, String(t));
  assert.equal(polledBattery(answer(), T0), null);
  assert.equal(polledBattery(answer(null, 5, 'x'), T0), null);
});

test('a node with no reading of its own gets the polled one, with its age and source, in both languages', async () => {
  const { r, device, polls, asked } = await setup({ telemetry: { [SOLAR]: answer(point(9, 3700), point(3, 3910)) } });
  await r.runBeacon();
  const d = await device();
  assert.deepEqual(d.polled, { batteryMv: 3910, at: iso(3) });
  assert.deepEqual(batteryReading(d), { mv: 3910, at: T0 - 3 * HOUR, source: 'polled', by: null, byName: null });
  assert.equal(batteryWords(ctxOf('en'), d, T0), '3.91 V, 3 hr. ago, read by radio, from Beacon');
  assert.match(batteryWords(ctxOf('sv'), d, T0), /^3\.91 V, .*3 .*, avläst via radio, från Beacon$/);
  assert.match(batteryWords(ctxOf('en'), d, T0 + 40 * 24 * HOUR), /^3\.91 V, 40 days ago, /);
  assert.equal(polls().length, 1);
  // Only the node's public key and Beacon's own id leave the page, as plain reads.
  assert.deepEqual(asked.map((x) => x.path), [`/nodes?pubkeyPrefix=${keyOf(SOLAR)}&limit=2`, `/nodes/id-${SOLAR}/telemetry?range=168h&interval=1h`]);
  for (const { opts } of asked) {
    assert.deepEqual(opts.headers, { Accept: 'application/json' });
    assert.deepEqual([opts.method, opts.body], [undefined, undefined]);
  }
});

test('nobody polls the node: no reading, never 0 V', async () => {
  const { r, device } = await setup({ telemetry: { [SOLAR]: answer() } });
  await r.runBeacon();
  const d = await device();
  assert.equal(d.polled ?? null, null);
  assert.equal(batteryReading(d), null);
  assert.equal(batteryWords(ctxOf('en'), d, T0), '');
  assert.equal(batteryReading({ polled: { batteryMv: 0, at: iso(1) } }), null);
});

test('the node\'s own reading wins, however old, and Beacon is not asked', async () => {
  const polled = { batteryMv: 3300, at: iso(0) };
  const own = {
    heard: { heard: { at: iso(900), batteryMv: 3800, by: 'X' } },
    alive: { alive: { state: 'online', at: iso(900), battery_mv: 3800 } },
    sensors: { reads: { 'get sensors': { reply: '> batt=3800mV', at: iso(900), verified: true } } },
  };
  for (const [source, fields] of Object.entries(own)) {
    const { r, stores, device, polls } = await setup({ telemetry: { [SOLAR]: answer(point(0, 3300)) } });
    await stores.devices.update(SOLAR, { ...fields, polled });
    assert.equal(batteryReading(await device()).source, source);
    await r.runBeacon();
    assert.equal(polls().length, 0, source);
    assert.equal((await device()).polled, null, source);
  }
  const status = (mv) => ({ lastStatusAt: T0 - HOUR, statusMetadata: { stats: { battery_mv: mv } } });
  const wifi = await setup({ telemetry: { [SOLAR]: answer(point(2, 3300)) }, item: { observerId: 'obs' }, observer: status(4100) });
  await wifi.r.runBeacon();
  assert.equal(wifi.polls().length, 0);
  assert.equal(batteryReading(await wifi.device()).source, 'beacon');
  wifi.world.observer = status(0);                        // a status without a battery is no reading
  await wifi.r.runBeacon();
  assert.equal(batteryReading(await wifi.device()).source, 'polled');
});

test('an answer for another node is not used, and its telemetry is not asked for', async () => {
  const { r, stores, device, polls } = await setup({ telemetry: { [SOLAR]: answer(point(1, 3900)) }, item: { publicKey: keyOf(RIDGE) } });
  await stores.devices.update(SOLAR, { polled: { batteryMv: 3700, at: iso(5) } });
  await r.runBeacon();
  assert.equal(polls().length, 0);
  assert.equal((await device()).polled, null);           // Beacon does not know the node: nothing stale stays
  assert.equal(r.state().beacon.unknown, 1);
});

test('a node Beacon gives no id for is not asked about', async () => {
  const { r, asked, device } = await setup({ item: { id: undefined }, telemetry: { [SOLAR]: answer(point(1, 3900)) } });
  await r.runBeacon();
  assert.equal(asked.length, 1);
  assert.equal((await device()).polled ?? null, null);
});

test('each node gets its own reading', async () => {
  const { r, device } = await setup({ nodes: [SOLAR, RIDGE], telemetry: { [SOLAR]: answer(point(1, 3900)), [RIDGE]: answer(point(2, 3600)) } });
  await r.runBeacon();
  assert.equal((await device(SOLAR)).polled.batteryMv, 3900);
  assert.equal((await device(RIDGE)).polled.batteryMv, 3600);
});

test('a point up to 5 minutes ahead counts as now: age 0, never negative', async () => {
  const { r, device } = await setup({ telemetry: { [SOLAR]: answer({ t: T0 + 5 * MIN, batteryMv: 3900 }) } });
  await r.runBeacon();
  const d = await device();
  assert.deepEqual(d.polled, { batteryMv: 3900, at: iso(0) });
  assert.equal(batteryWords(ctxOf('en'), d, T0), `3.90 V, ${ctxOf('en').t('node.justNow')}, read by radio, from Beacon`);
});

const A = '11111111'; const B = '22222222'; const C = '33333333';
const three = (mv = 3900) => ({ [A]: answer(point(1, mv)), [B]: answer(point(1, mv)), [C]: answer(point(1, mv)) });
const status = (code) => () => ({ ok: false, status: code, json: async () => ({}) });
const says = (body) => () => ({ ok: true, status: 200, json: async () => body });
const throwing = (err) => () => ({ ok: true, status: 200, json: async () => { throw err; } });
const nodesOf = (polls) => polls.map((x) => x.path.slice(10, 18));
const mvs = async (device) => Promise.all([A, B, C].map(async (n) => (await device(n)).polled?.batteryMv ?? null));

test('one node whose question fails keeps its value; the nodes after it get theirs', async () => {
  const bad = { 404: status(404), 500: status(500), 'not JSON': throwing(new SyntaxError('x')),
    '{}': says({}), null: says(null), error: says({ error: 'busy' }), 'points is no list': says({ points: { t: 1 } }) };
  for (const [name, a] of Object.entries(bad)) {
    const { r, stores, device, polls } = await setup({ nodes: [A, B, C], telemetry: { ...three(), [A]: a } });
    await stores.devices.update(A, { polled: { batteryMv: 3700, at: iso(5) } });
    await r.runBeacon();
    assert.deepEqual(nodesOf(polls()), [A, B, C], name);
    assert.deepEqual(await mvs(device), [3700, 3900, 3900], name);
    assert.equal((await device(A)).polled.at, iso(5), name);
    assert.deepEqual([r.state().beacon.updated, r.state().beacon.failed, r.state().beacon.error], [3, 0, null], name);
  }
});

test('no answer or a 429 ends the questions for this pass; the next pass goes on with the next node', async () => {
  const bad = { network: () => { throw new TypeError('fetch failed'); }, 'cut off': throwing(new TypeError('terminated')),
    'time limit': throwing(new DOMException('late', 'TimeoutError')), 429: status(429) };
  for (const [name, a] of Object.entries(bad)) {
    const { r, stores, device, polls } = await setup({ nodes: [A, B, C], telemetry: { ...three(), [A]: a } });
    await stores.devices.update(A, { polled: { batteryMv: 3700, at: iso(5) } });
    await r.runBeacon();
    assert.deepEqual(nodesOf(polls()), [A], name);
    assert.deepEqual([r.state().beacon.updated, r.state().beacon.failed, r.state().beacon.error], [3, 0, null], name);
    await r.runBeacon();
    assert.deepEqual(nodesOf(polls()), [A, B, C, A], name);
    assert.deepEqual(await mvs(device), [3700, 3900, 3900], name);
  }
});

test('Beacon down: the last reading stays with its age', async () => {
  const { r, device, world } = await setup({ telemetry: { [SOLAR]: answer(point(1, 3900)) } });
  await r.runBeacon();
  world.down = true;
  await r.runBeacon();
  assert.deepEqual((await device()).polled, { batteryMv: 3900, at: iso(1) });
});

test('the questions of a pass share 30 s; the next pass goes on after the last node asked', async () => {
  const nodes = [A, B, C, '44444444'];
  const limits = [];
  const { clock, stores, device } = await setup({ nodes });
  const beacon = fakeBeacon(Object.fromEntries(nodes.map((n) => [n, { item: { id: `id-${n}` } }])));
  const asked = [];
  beacon.polled = async (id, limit = 10000) => {
    asked.push(id.slice(3)); limits.push(limit);
    await clock.advance(Math.min(8000, limit));            // a slow Beacon that does answer, if it is given the time
    if (limit < 8000) throw Object.assign(new Error('late'), { code: 'unreachable', status: null });
    return answer(point(1, 3900));
  };
  const pass = () => createRefresh({ stores, beacon, jobs: fakeJobs(stores), clock }).runBeacon();   // as after a reload
  await pass();
  assert.deepEqual(asked, [A, B, C]);                      // 6 s left: no room for a whole question
  assert.equal(await stores.meta.get(META.polledLast), C);
  asked.length = 0;
  await pass();
  assert.deepEqual(asked, ['44444444', A, B]);
  assert.deepEqual(limits, Array(6).fill(10000));
  for (const n of nodes) assert.equal((await device(n)).polled.batteryMv, 3900, n);   // none is left out
});

test('a question that fits exactly in what is left is asked', async () => {
  const nodes = [A, B, C, '44444444'];
  const { clock, stores } = await setup({ nodes });
  const beacon = fakeBeacon(Object.fromEntries(nodes.map((n) => [n, { item: { id: `id-${n}` } }])));
  let asked = 0;
  beacon.polled = async () => { asked += 1; await clock.advance(10000); return answer(); };
  await createRefresh({ stores, beacon, jobs: fakeJobs(stores), clock }).runBeacon();
  assert.equal(asked, 3);
});

test('the page closed during the questions: a new firmware already seen is not forgotten', async () => {
  let reached;
  const asking = new Promise((ok) => { reached = ok; });
  const { r, stores } = await setup({ item: { observerId: 'obs' }, observer: { firmwareVersion: 'v2' },
    telemetry: { [SOLAR]: () => { reached(); return new Promise(() => {}); } } });   // never answered: nothing after it runs
  await stores.devices.update(SOLAR, { fleet: { firmware: 'v1' } });
  r.runBeacon();
  await asking;
  assert.deepEqual(await stores.meta.get(META.verDue), [SOLAR]);
});

test('a node removed, renamed or heard from while its question is under way', async () => {
  const during = async (act) => {
    const ctl = {};
    const s = await setup({ nodes: [A, B], telemetry: { [B]: answer(point(1, 3800)),
      [A]: async () => { await act(ctl.stores); return says(answer(point(1, 3900)))(); } } });
    ctl.stores = s.stores;
    await s.r.runBeacon();
    assert.deepEqual([s.r.state().beacon.updated, s.r.state().beacon.failed, s.r.state().beacon.error], [2, 0, null]);
    assert.equal((await s.device(B)).polled.batteryMv, 3800);
    return s.device(A);
  };
  assert.equal(await during((st) => st.devices.remove(A)) ?? null, null);
  const renamed = await during((st) => st.devices.update(A, { name: 'Meadow' }));
  assert.deepEqual([renamed.name, renamed.polled.batteryMv], ['Meadow', 3900]);
  const own = await during((st) => st.devices.update(A, { alive: { state: 'online', at: iso(0), battery_mv: 4000 } }));
  assert.equal(own.polled ?? null, null);
  assert.equal(batteryReading(own).source, 'alive');
  // Removed and added again with another key: the answer was about the node before.
  const other = await during(async (st) => { await st.devices.remove(A); await st.devices.add({ node: A, key: `${A}${'F'.repeat(56)}`, region: 'JKG', name: 'x' }); });
  assert.equal(other.polled ?? null, null);
});

test('a node removed between the last look and the write is no failure; a store that fails is told', async () => {
  for (const removed of [true, false]) {
    const { stores, beacon, clock } = await setup({ telemetry: { [SOLAR]: answer(point(1, 3900)) } });
    const devices = { ...stores.devices, async update(n, c) {
      if (!('polled' in c)) return stores.devices.update(n, c);
      if (removed) { await stores.devices.remove(n); return stores.devices.update(n, c); }
      throw new Error('disk full');
    } };
    const r = createRefresh({ stores: { ...stores, devices }, beacon, jobs: fakeJobs(stores), clock });
    await r.runBeacon();
    assert.deepEqual([r.state().beacon.failed, r.state().beacon.error], [0, removed ? null : 'disk full']);
  }
});

test('`polled` is written only when it changes', async () => {
  const { r, writes, world } = await setup({ telemetry: { [SOLAR]: answer() } });
  const pass = async (...points) => { world.telemetry = { [SOLAR]: answer(...points) }; await r.runBeacon(); return writes.length; };
  assert.equal(await pass(), 0);
  assert.equal(await pass(point(3, 3900)), 1);
  assert.equal(await pass(point(3, 3900)), 1);
  assert.equal(await pass(point(3, 3800)), 2);             // the hour's average moved
  assert.equal(await pass(point(2, 3800)), 3);
  assert.equal(await pass(), 4);
  assert.equal(await pass(), 4);
});

test('a question is given up on after 10 s, and a Beacon that says nothing does not hold the pass', async (t) => {
  const real = AbortSignal.timeout.bind(AbortSignal);
  const limits = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => { limits.push(ms); return real(20); });
  const alive = setTimeout(() => {}, 5000);              // the abort timer alone does not keep node running
  const silent = ({ signal }) => new Promise((_, no) => { if (!signal) no(new Error('no limit')); signal?.addEventListener('abort', () => no(signal.reason)); });
  const { r, device, beacon } = await setup({ telemetry: { [SOLAR]: silent } });
  await r.runBeacon();
  await assert.rejects(beacon.polled(`id-${SOLAR}`), { code: 'unreachable', status: null });
  clearTimeout(alive);
  assert.deepEqual(limits, [10000, 10000]);
  assert.equal(r.state().running, null);
  assert.equal(r.state().beacon.updated, 1);
  assert.equal(batteryReading(await device()), null);
});

test('the button: a node with a polled battery is not "without data"; one Beacon does not know loses it', async () => {
  const { stores, beacon, world, device } = await setup({ nodes: [SOLAR, RIDGE] });
  await stores.devices.update(SOLAR, { polled: { batteryMv: 3900, at: iso(2) } });
  assert.deepEqual(await refreshFleet({ stores, client: beacon }), { updated: 1, failed: 1 });
  assert.equal((await device()).polled.batteryMv, 3900);
  world.down = true;
  assert.deepEqual(await refreshFleet({ stores, client: beacon }), { updated: 0, failed: 2 });
  assert.equal((await device()).polled.batteryMv, 3900);
  world.down = false;
  world.item = { publicKey: 'f'.repeat(64) };
  assert.deepEqual(await refreshFleet({ stores, client: beacon }), { updated: 0, failed: 2 });
  assert.equal((await device()).polled, null);
});

test('a reading that is gone from Beacon is dropped', async () => {
  const { r, device, world, clock } = await setup({ telemetry: { [SOLAR]: answer(point(1, 3900)) } });
  await r.runBeacon();
  world.telemetry = { [SOLAR]: answer() };
  await clock.advance(15 * MIN);
  await r.runBeacon();
  assert.equal((await device()).polled, null);
});

test('a low polled battery warns like any other reading', () => {
  const rules = { revision: () => null, admits: () => true, deviceMeshOnly: () => true };
  const d = { node: SOLAR, polled: { batteryMv: 3300, at: iso(2) } };
  const out = needsAttention([d], { now: T0, hours: 24, thresholdMv: 3500, rules });
  assert.deepEqual(out.map((x) => [x.kind, x.vars.volts]), [['battery', '3.30']]);
});

// The ordinary question about a node's status, before the one about its polled battery.
test('a node removed during its own status question is not counted as failed, in the pass and with the button', async () => {
  for (const down of [false, true]) {
    const ctl = {};
    const client = (beacon) => ({ ...beacon, findNode: async (k) => {
      if (k === keyOf(A)) await ctl.stores.devices.remove(A);
      if (down && k === keyOf(A)) throw Object.assign(new Error('no'), { code: 'unreachable' });
      return beacon.findNode(k);
    } });
    const world = { nodes: [A, B], item: { observerId: 'obs' }, observer: { lastStatusAt: T0, firmwareVersion: 'v2' } };
    const s = await setup(world);
    ctl.stores = s.stores;
    const r = createRefresh({ stores: s.stores, beacon: client(s.beacon), jobs: fakeJobs(s.stores), clock: s.clock });
    await r.runBeacon();
    assert.deepEqual([r.state().beacon.updated, r.state().beacon.failed, r.state().beacon.error], [1, 0, null], String(down));
    assert.equal((await s.stores.devices.list()).length, 1);
    const b = await setup(world);
    ctl.stores = b.stores;
    assert.deepEqual(await refreshFleet({ stores: b.stores, client: client(b.beacon) }), { updated: 1, failed: 0 }, String(down));
    assert.equal((await b.device(B)).fleet.firmware, 'v2');
  }
});
