// W-67: a node with no battery reading of its own shows the one that Observers read by radio and Beacon
// kept. The answers have the documented shape (beacon-docs, api-contract.md, "Node telemetry").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRefresh } from '../lib/refresh/index.js';
import { batteryReading, needsAttention } from '../lib/jobs/overview.js';
import { beaconClient, polledBattery } from '../lib/stats/beacon-client.js';
import { batteryWords } from '../ui/screens/node-kit.js';
import { fakeClock, fakeJobs, HOUR, memStores, MIN, T0 } from './auto-fakes.js';

const BASE = 'https://beacon.test/api/v1';
const SOLAR = 'A1B2C3D4';
const RIDGE = '4F12F72B';
const keyOf = (node) => `${node.toLowerCase()}${'0'.repeat(56)}`;
const answer = (...points) => ({ range: '168h', interval: '1h', polled: points.length > 0, untrustedReadings: 0, foreign: 'none', points });
const point = (hoursAgo, batteryMv) => ({ t: T0 - hoursAgo * HOUR, readings: 1, ...(batteryMv === undefined ? {} : { batteryMv }) });
const iso = (hoursAgo) => new Date(T0 - hoursAgo * HOUR).toISOString();

// A Beacon over HTTP: `telemetry[node]` is the answer (a function is called) for a node read by radio.
async function setup({ telemetry = {}, nodes = [SOLAR], item = {}, observer = null, polledTimeoutMs } = {}) {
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
  const beacon = beaconClient({ base: BASE, fetch, polledTimeoutMs });
  const r = createRefresh({ stores, beacon, jobs: fakeJobs(stores), clock });
  const polls = () => asked.filter((x) => x.path.includes('/telemetry'));
  return { clock, stores, r, asked, polls, world, device: (n = SOLAR) => stores.devices.get(n) };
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
  assert.deepEqual(polledBattery(answer(point(2, 3800), point(-1, 3900)), T0), { batteryMv: 3800, at: iso(2) });
  for (const t of [undefined, null, 0, '1', NaN]) assert.equal(polledBattery(answer({ t, batteryMv: 3900 }), T0), null, String(t));
  for (const a of [null, undefined, 'x', 7, [], {}, { points: null }, { points: 'no' }, { points: { t: 1 } }, answer(), answer(null, 5)]) {
    assert.equal(polledBattery(a, T0), null, JSON.stringify(a));
  }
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

test('Beacon down, or failing on this one question: the last reading stays with its age, the pass goes on', async () => {
  const bad = {
    'not found': undefined,
    'not JSON': () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } }),
    unreachable: () => { throw new TypeError('fetch failed'); },
  };
  for (const [name, a] of Object.entries(bad)) {
    const { r, device, polls, world } = await setup({ nodes: [SOLAR, RIDGE], telemetry: { [SOLAR]: answer(point(1, 3900)), [RIDGE]: answer(point(1, 3800)) } });
    await r.runBeacon();
    world.telemetry = { [SOLAR]: a, [RIDGE]: a };
    const before = polls().length;
    await r.runBeacon();
    assert.equal(polls().length - before, 1, `${name}: asked once in the pass`);
    assert.deepEqual((await device()).polled, { batteryMv: 3900, at: iso(1) }, name);
    assert.deepEqual([r.state().beacon.updated, r.state().beacon.failed, r.state().beacon.error], [2, 0, null], name);
    assert.equal((await device(RIDGE)).fleet.beaconId, `id-${RIDGE}`, name);
    world.down = true;
    await r.runBeacon();
    assert.equal((await device()).polled.batteryMv, 3900, name);
  }
});

test('a Beacon that says nothing is given up on after a while', async () => {
  const alive = setTimeout(() => {}, 5000);              // the abort timer alone does not keep node running
  let limited = false;
  const silent = ({ signal }) => new Promise((_, no) => { limited = Boolean(signal); signal?.addEventListener('abort', () => no(signal.reason)); if (!signal) no(new Error('no limit')); });
  const { r, device } = await setup({ telemetry: { [SOLAR]: silent }, polledTimeoutMs: 20 });
  await r.runBeacon();
  clearTimeout(alive);
  assert.ok(limited, 'the question carries a time limit');
  assert.equal(r.state().running, null);
  assert.equal(r.state().beacon.updated, 1);
  assert.equal(batteryReading(await device()), null);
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
