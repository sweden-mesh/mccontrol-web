// W-65g: the history fetched over MQTT from a fake command server (no real broker), opened with the
// owner's key and kept in the readings store. The exact reply topic is subscribed before the
// request goes out; a cut answer is asked again from where it stopped; another owner's records,
// altered ones and ones not of the format are dropped; a second load asks only from the newest
// arrival asked about; the demo's command server serves 90 days of a demo node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mcc3 from '../lib/protocol/mcc3.js';
import * as H from '../lib/protocol/history.js';
import { fetchHistory, newSession, session } from '../lib/protocol/plane.js';
import { loadReadings } from '../lib/jobs/history.js';
import { createFakeBroker } from '../lib/demo/broker.js';
import { configFor } from '../lib/protocol/transport.js';
import { memoryDb } from '../lib/store/db.js';
import { openStores } from '../lib/store/index.js';
import { fromUtf8, toHex } from '../lib/bytes.js';
import { unb64url } from '../lib/protocol/text.js';
import { demoWorld } from '../lib/demo/world.js';
import { demoPlane } from '../lib/demo/nodes.js';
import { keyFromSeed } from '../lib/key/handle.js';
import { fromHex } from '../lib/bytes.js';
import { data } from './protocol-helpers.js';
import { aliveFields, connectVia, nodeKey, otherNodeKey, otherOwnerKey, ownerKey } from './mcc3-fakes.js';

const owner = ownerKey();
const node = nodeKey();
const NODE = node.publicKeyHex;
const OTHER = otherNodeKey().publicKeyHex;
const config = { ...configFor(data('brokers'), ''), wait_secs: 2 };
const T0 = 1795000000;

// An alive record of `handle` sealed to `commandKey`, arriving at `t` with `mv`.
const aliveRec = (t, mv, { handle = node, commandKey = owner.publicKeyHex, boot = 3 } = {}) => H.record(t, H.KIND_ALIVE,
  unb64url(mcc3.sealAlive(mcc3.nodeKeys(handle, commandKey), aliveFields({ boot, sequence: t - T0, uptime: t - T0, clock: t, battery_mv: mv }))));
const series = (n, step = 900, from = T0) => Array.from({ length: n }, (_, i) => aliveRec(from + i * step, 3600 + (i % 50) * 20));

// A command server that answers history requests from `stored` (KEY -> records), as history.js's
// reference does; `limits(i)` gives the i-th answer's { budget, maxChunks }. It records each request.
function historyServer(stored, { limits = () => ({}), silentAfter = Infinity } = {}) {
  const requests = [];
  const broker = createFakeBroker({
    onPublish(b, p) {
      if (!p.topic.startsWith(H.REQUEST_TOPIC_PREFIX)) return;
      const req = H.decodeRequest(fromUtf8(p.payload));
      requests.push({ topic: p.topic, retain: p.retain, ...req });
      const chunks = H.answer(req.start, req.keys, stored, limits(requests.length - 1));
      const reply = `${H.REPLY_TOPIC_PREFIX}${p.topic.slice(H.REQUEST_TOPIC_PREFIX.length)}`;
      chunks.slice(0, silentAfter).forEach((c) => b.publish(reply, c));
    },
  });
  broker.requests = requests;
  return broker;
}

const subscribed = (broker) => broker.received.filter((p) => p.type === 'subscribe').flatMap((p) => p.topics.map((t) => t.topic));

test('one request on mcc/hist/<RID>, not retained, after subscribing the exact mcc/h/<RID>; every record comes back', async () => {
  newSession();
  const recs = series(130);
  const broker = historyServer({ [NODE]: recs });
  const out = await fetchHistory({ config, wants: [{ key: NODE, start: 0 }], connect: connectVia(broker), waitSecs: 1 });
  const rid = toHex(session().rid, true);
  assert.deepEqual(subscribed(broker), [`mcc/h/${rid}`]);
  const order = broker.received.filter((p) => p.type === 'subscribe' || (p.type === 'publish' && p.topic.startsWith('mcc/hist/'))).map((p) => p.type);
  assert.deepEqual(order, ['subscribe', 'publish'], 'subscribed before the request');
  assert.deepEqual(broker.requests.map((r) => [r.topic, r.retain, r.start, r.keys]), [[`mcc/hist/${rid}`, false, 0, [NODE]]]);
  assert.equal(out.records[NODE].length, 130);
  assert.deepEqual(out.records[NODE].map((r) => r.arrival), recs.map(H.arrivalOf));
  assert.equal(out.seen[NODE], H.arrivalOf(recs[129]));
  assert.deepEqual([out.cut, out.complete, out.dropped], [false, true, 0]);
});

test('a cut answer is asked again from the last arrival, then the keys after it; nothing is lost or doubled', async () => {
  newSession();
  const a = series(150);
  const b = series(70, 900, T0 + 7);
  const one = H.encodeChunk(0, 0, NODE, a.slice(0, H.CHUNK_RECORDS)).length;
  // the first answer holds one chunk; the rest go whole
  const broker = historyServer({ [NODE]: a, [OTHER]: b }, { limits: (i) => (i === 0 ? { budget: one } : {}) });
  const out = await fetchHistory({ config, wants: [{ key: NODE, start: 0 }, { key: OTHER, start: 0 }], connect: connectVia(broker), waitSecs: 1 });
  const last = H.arrivalOf(a[H.CHUNK_RECORDS - 1]);
  assert.deepEqual(broker.requests.map((r) => [r.start, r.keys]), [[0, [NODE, OTHER]], [last, [NODE]], [0, [OTHER]]]);
  assert.deepEqual(out.records[NODE].map((r) => r.arrival), a.map(H.arrivalOf));
  assert.deepEqual(out.records[OTHER].map((r) => r.arrival), b.map(H.arrivalOf));
  assert.deepEqual([out.cut, out.complete], [false, true]);
});

test('a cap that leaves nothing for the ask again: it stops there, cut, with what came', async () => {
  newSession();
  const a = series(100);
  const one = H.encodeChunk(0, 0, NODE, a.slice(0, H.CHUNK_RECORDS)).length;
  const broker = historyServer({ [NODE]: a }, { limits: (i) => (i === 0 ? { budget: one } : { budget: 10 }) });
  const out = await fetchHistory({ config, wants: [{ key: NODE, start: 0 }], connect: connectVia(broker), waitSecs: 1 });
  assert.equal(broker.requests.length, 2);
  assert.equal(out.records[NODE].length, H.CHUNK_RECORDS);
  assert.deepEqual([out.cut, out.complete], [true, true]);
});

test('an answer that goes quiet before its last chunk is not complete, and nothing of it is taken', async () => {
  newSession();
  const broker = historyServer({ [NODE]: series(100) }, { silentAfter: 1 });
  const out = await fetchHistory({ config, wants: [{ key: NODE, start: 0 }], connect: connectVia(broker), waitSecs: 0.3 });
  assert.deepEqual(out.records, {});
  assert.equal(out.complete, false);
});

test('a command server that refuses the reply topic keeps no history: HistoryRefused, nothing published', async () => {
  newSession();
  const broker = createFakeBroker({ grant: (topic, qos) => (topic.startsWith('mcc/h/') ? 0x80 : qos) });
  await assert.rejects(fetchHistory({ config, wants: [{ key: NODE, start: 0 }], connect: connectVia(broker), waitSecs: 1 }),
    (e) => e.code === 'history-refused');
  assert.deepEqual(broker.received.filter((p) => p.type === 'publish'), []);
});

test('a chunk for a key not asked about, and a chunk not of the format, are dropped', async () => {
  newSession();
  const broker = createFakeBroker({
    onPublish(b, p) {
      if (!p.topic.startsWith(H.REQUEST_TOPIC_PREFIX)) return;
      const reply = `${H.REPLY_TOPIC_PREFIX}${p.topic.slice(H.REQUEST_TOPIC_PREFIX.length)}`;
      b.publish(reply, 'not a chunk');
      b.publish(reply, H.encodeChunk(0, 0, OTHER, [aliveRec(T0, 3700)]));
      b.publish(reply, H.encodeChunk(1, H.FLAG_LAST, NODE, [aliveRec(T0 + 60, 3800)]));
    },
  });
  const out = await fetchHistory({ config, wants: [{ key: NODE, start: 0 }], connect: connectVia(broker), waitSecs: 1 });
  assert.deepEqual(Object.keys(out.records), [NODE]);
  assert.equal(out.records[NODE].length, 1);
  assert.equal(out.dropped, 1);
});

test('loadReadings keeps ours, drops another owner\'s, altered and malformed records; the second load asks from the newest', async () => {
  newSession();
  const stores = openStores(memoryDb(), owner.publicKeyHex);
  const altered = aliveRec(T0 + 1800, 3900);
  altered[100] ^= 1;
  const badPad = H.record(T0 + 2700, H.KIND_OFFLINE);
  badPad[150] = 1;
  const stored = { [NODE]: [
    aliveRec(T0, 3920),
    aliveRec(T0 + 900, 3700, { commandKey: otherOwnerKey().publicKeyHex }),    // the node sealed to another owner
    altered, badPad,
    H.record(T0 + 3600, H.KIND_OFFLINE),
    aliveRec(T0 + 4500, 3880, { boot: 4 }),
  ] };
  const broker = historyServer(stored);
  const now = () => (T0 + 5000) * 1000;
  const load = () => loadReadings({ stores, handle: owner, secrets: {}, config, connect: connectVia(broker), key: NODE, waitSecs: 1, now });
  const first = await load();
  assert.deepEqual([first.start, first.added, first.dropped, first.cut, first.complete], [0, 3, 3, false, true]);
  const kept = await stores.readings.list(NODE);
  assert.deepEqual(kept.map((p) => [p.arrival, p.kind, p.batteryMv ?? null, p.boot ?? null]),
    [[T0, 'A', 3920, 3], [T0 + 3600, 'O', null, null], [T0 + 4500, 'A', 3880, 4]]);
  assert.equal(await stores.readings.cursor(NODE), T0 + 4500);

  stored[NODE].push(aliveRec(T0 + 5400, 3860, { boot: 4 }));
  const second = await load();
  assert.equal(broker.requests[1].start, T0 + 4500, 'only from the newest arrival asked about');
  assert.equal(second.added, 2, 'the newest again (the same id) and the new one');
  assert.equal((await stores.readings.list(NODE)).length, 4);
  assert.equal(await stores.readings.cursor(NODE), T0 + 5400);
});

test('a cursor moved by a record that did not open is not asked again from the start', async () => {
  newSession();
  const stores = openStores(memoryDb(), owner.publicKeyHex);
  const broker = historyServer({ [NODE]: [aliveRec(T0, 3700, { commandKey: otherOwnerKey().publicKeyHex })] });
  const load = () => loadReadings({ stores, handle: owner, secrets: {}, config, connect: connectVia(broker), key: NODE, waitSecs: 1, now: () => T0 * 1000 });
  await load();
  await load();
  assert.deepEqual(broker.requests.map((r) => r.start), [0, T0]);
  assert.deepEqual(await stores.readings.list(NODE), []);
});

test('the readings store: ranges by node and time, the same point once, old ones pruned', async () => {
  const stores = openStores(memoryDb(), owner.publicKeyHex);
  await stores.readings.add(NODE, [{ arrival: 300, kind: 'A', boot: 1, sequence: 2, batteryMv: 3700 }, { arrival: 100, kind: 'O' }], 300);
  await stores.readings.add(NODE, [{ arrival: 300, kind: 'A', boot: 1, sequence: 2, batteryMv: 3700 }], 200);
  await stores.readings.add(OTHER, [{ arrival: 200, kind: 'A', boot: 1, sequence: 1, batteryMv: 4000 }], 200);
  assert.deepEqual((await stores.readings.list(NODE)).map((p) => p.arrival), [100, 300]);
  assert.deepEqual((await stores.readings.list(NODE, 101)).map((p) => p.arrival), [300]);
  assert.equal(await stores.readings.cursor(NODE), 300, 'the cursor never moves back');
  assert.equal(await stores.readings.prune(NODE, 300), 1);
  assert.deepEqual((await stores.readings.list(NODE)).map((p) => p.arrival), [300]);
  assert.deepEqual((await stores.readings.list(OTHER)).map((p) => p.arrival), [200]);
});

test('the demo\'s command server serves 90 days of a demo node, opened by the demo owner\'s key', async () => {
  newSession();
  const world = demoWorld();
  const rules = { canRelay: () => true, refusal: () => null, meshRefusal: () => null };
  const plane = demoPlane(world, { rules, delay: () => 0 });
  const handle = keyFromSeed(fromHex(world.owner.seedHex));
  const stores = openStores(memoryDb(), handle.publicKeyHex);
  const n = world.nodes.find((x) => x.name === 'DEMO-Ekbacken');
  const now = Date.now();
  const r = await loadReadings({ stores, handle, secrets: {}, config, connect: connectVia(plane.broker), key: n.key, waitSecs: 2 });
  assert.deepEqual([r.dropped, r.cut, r.complete], [0, false, true]);
  const points = await stores.readings.list(n.key);
  const days = (now / 1000 - points[0].arrival) / 86400;
  assert.ok(days > 89 && days <= 90, `the oldest point is ${days} days old`);
  assert.ok(points.length > 2000, `${points.length} points`);
  assert.ok(points.some((p) => p.kind === 'O'), 'a night offline');
  assert.ok(new Set(points.map((p) => p.boot).filter(Boolean)).size >= 3, 'restarts');
  assert.ok(points.filter((p) => p.kind === 'A').every((p) => p.batteryMv > 3500 && p.batteryMv < 4600));
  const mesh = world.nodes.find((x) => x.kind === 'mesh');
  await loadReadings({ stores, handle, secrets: {}, config, connect: connectVia(plane.broker), key: mesh.key, waitSecs: 2 });
  const announces = await stores.readings.list(mesh.key);
  assert.ok(announces.length >= 170 && announces.every((p) => p.kind === 'M' && p.batteryMv), `${announces.length} announces`);
});

test('jobs.readings: the key held, the node\'s whole key passed, a new shared secret saved; locked, nothing is asked', async () => {
  const { createJobs } = await import('../lib/jobs/jobs.js');
  const { rulesFrom } = await import('../lib/protocol/rules.js');
  const d = Object.fromEntries(['commands', 'cautions', 'denylist', 'facts', 'firmware', 'help', 'protocol', 'results', 'brokers', 'areas'].map((x) => [x, data(x)]));
  const stores = openStores(memoryDb(), owner.publicKeyHex);
  let saved = null;
  let held = 0;
  const calls = [];
  const build = (handle) => createJobs({ ring: { handle: () => handle, hold: () => { held += 1; return () => {}; }, touch() {},
    loadSecrets: async () => ({}), saveSecrets: async (m) => { saved = m; } }, stores, rules: rulesFrom(d), brokers: d.brokers, results: d.results,
  readingsLoader: async (a) => { calls.push(a); a.secrets[a.key] = 'S'; return { start: 0, added: 0, dropped: 0, cut: false, complete: true }; } });
  await assert.rejects(build(null).readings({ key: NODE }), (e) => e.code === 'locked');
  assert.equal(calls.length, 0);
  const out = await build(owner).readings({ key: NODE });
  assert.equal(out.complete, true);
  assert.deepEqual([calls[0].key, calls[0].handle, calls[0].stores, held], [NODE, owner, stores, 1]);
  assert.ok(calls[0].config.broker, 'the command server\'s settings');
  assert.deepEqual(saved, { [NODE]: 'S' });
});
