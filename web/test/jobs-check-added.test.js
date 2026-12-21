// A node just added (W-75): looked up on the command server (its retained alive, then the server's
// sealed history), then, if its alive was seen, one `ver` and on a good answer one `get sensors`,
// sealed over MQTT only. One try each. A node never seen, or heard only over the mesh, or one the
// owner said has radio only, gets no command. The real plane.js on the in-memory broker with a
// lou-22 node; the history is a fake loader. Nothing reaches a network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from '../lib/store/db.js';
import { openStores } from '../lib/store/index.js';
import { rulesFrom } from '../lib/protocol/rules.js';
import { createJobs } from '../lib/jobs/jobs.js';
import { newSession } from '../lib/protocol/plane.js';
import * as mcc3 from '../lib/protocol/mcc3.js';
import { data } from './protocol-helpers.js';
import { fakeTransport } from './jobs-fakes.js';
import { aliveFields, connectVia, mcc3Broker, nodeKey, ownerKey } from './mcc3-fakes.js';

const all = Object.fromEntries(['brokers', 'cautions', 'commands', 'denylist', 'facts', 'firmware', 'results'].map((n) => [n, data(n)]));
const rules = rulesFrom(all);
const owner = ownerKey();
const node = nodeKey();
const NODE = node.publicKeyHex;
const N = NODE.slice(0, 8);
const VER = 'v1.19.0-lou-22 (Build: 16-Dec-2026)';
const SENSORS = 'temp 4.5 C, humidity 81 %';
const NOW = Date.now();
const aliveOf = (over = {}) => mcc3.sealAlive(mcc3.nodeKeys(node, owner.publicKeyHex),
  aliveFields({ version: 'lou-22', clock: Math.floor(NOW / 1000) - 300, ...over }));

// retained: the alive payload (string), '' for the will, null for none. points: history readings
// [{ arrival, kind }]. answers: { command: { code, reply } }; a command not listed is silence.
async function setup({ retained = null, points = [], answers = {}, meshOnly = false, history = true } = {}) {
  newSession();
  const stores = openStores(memoryDb(), 'C'.repeat(64));
  await stores.devices.add({ node: NODE, key: NODE, region: '', name: 'mast' });
  if (meshOnly) await stores.devices.update(N, { meshOnly: true });
  const broker = mcc3Broker({
    nodes: [{ handle: node, commandKey: owner.publicKeyHex, answer: (c) => answers[c] || null }],
    retained: retained === null ? {} : { [`mcc/alive/${NODE}`]: retained },
  });
  const loads = [];
  const ring = { handle: () => owner, hold: () => () => {}, touch() {}, loadSecrets: async () => ({}), saveSecrets: async () => {} };
  const jobs = createJobs({
    ring, stores, rules, brokers: all.brokers, results: all.results, transport: fakeTransport({}), connect: connectVia(broker),
    waitSecs: 0.3, now: () => NOW,
    readingsLoader: async ({ stores: s, key }) => {
      loads.push(key);
      if (!history) throw new Error('keeps no history');
      await s.readings.add(key, points.map((p) => ({ boot: 1, sequence: 1, ...p })), null);
      return { start: 0, added: points.length, dropped: 0, cut: false, complete: true };
    },
  });
  return { stores, jobs, broker, loads };
}

const sent = (broker) => broker.opened.map((o) => o.command);

// -- the three outcomes ---------------------------------------------------------------------

test('a node never seen gets no command, only advice', async () => {
  const { stores, jobs, broker, loads } = await setup({ answers: { ver: { code: 0, reply: VER } } });
  const c = await jobs.checkAdded({ node: N });
  assert.equal(c.seen, 'never');
  assert.equal(c.outcome, 'never');
  assert.deepEqual(c.sent, []);
  assert.deepEqual(sent(broker), [], 'nothing reaches the node');
  assert.deepEqual(loads, [NODE], 'the history was asked');
  assert.equal((await stores.devices.get(N)).checked.outcome, 'never');
});

test('a node seen but silent gets one ver and nothing more', async () => {
  const old = Math.floor(NOW / 1000) - 3 * 86400;
  const { stores, jobs, broker } = await setup({ retained: '', points: [{ arrival: old, kind: 'A' }, { arrival: old + 60, kind: 'O' }] });
  const c = await jobs.checkAdded({ node: N });
  assert.equal(c.seen, 'offline');
  assert.equal(c.lastSeen, old * 1000);
  assert.equal(c.outcome, 'silent');
  assert.deepEqual(c.sent, ['ver']);
  assert.deepEqual(sent(broker), ['ver'], 'one try, no sensors after silence');
  assert.equal((await stores.devices.get(N)).alive.state, 'offline');
});

test('a node that answers gets ver, then get sensors, and keeps both', async () => {
  const { stores, jobs, broker, loads } = await setup({
    retained: aliveOf(), answers: { ver: { code: 0, reply: `> ${VER}` }, 'get sensors': { code: 0, reply: `> ${SENSORS}` } },
  });
  const c = await jobs.checkAdded({ node: N });
  assert.equal(c.seen, 'online');
  assert.equal(c.lastSeen, (Math.floor(NOW / 1000) - 300) * 1000);
  assert.equal(c.outcome, 'answered');
  assert.deepEqual(sent(broker), ['ver', 'get sensors']);
  assert.deepEqual(loads, [], 'online: no history asked');
  assert.equal(c.ver, VER);
  assert.equal(c.sensors, SENSORS);
  const d = await stores.devices.get(N);
  assert.equal(d.ver, VER);
  assert.equal(d.alive.state, 'online');
  assert.equal(d.checked.sensors, SENSORS);
});

// -- the rules around them ----------------------------------------------------------------------

test('no get sensors after a refused ver', async () => {
  const { jobs, broker } = await setup({ retained: aliveOf(), answers: { ver: { code: 14, reply: '' }, 'get sensors': { code: 0, reply: SENSORS } } });
  const c = await jobs.checkAdded({ node: N });
  assert.equal(c.outcome, 'refused');
  assert.deepEqual(sent(broker), ['ver']);
});

test('a node heard only over the mesh, or said to have radio only, gets no command', async () => {
  const at = Math.floor(NOW / 1000) - 7200;
  const heard = await setup({ points: [{ arrival: at, kind: 'M' }], answers: { ver: { code: 0, reply: VER } } });
  const c = await heard.jobs.checkAdded({ node: N });
  assert.equal(c.outcome, 'heard');
  assert.equal(c.lastSeen, at * 1000);
  assert.deepEqual(sent(heard.broker), []);
  const radio = await setup({ retained: aliveOf(), meshOnly: true, answers: { ver: { code: 0, reply: VER } } });
  assert.equal((await radio.jobs.checkAdded({ node: N })).outcome, 'heard');
  assert.deepEqual(sent(radio.broker), [], 'radio only: never a command by itself, whatever the server holds');
});

test('a command server without the history: never seen, nothing sent', async () => {
  const { jobs, broker } = await setup({ history: false, answers: { ver: { code: 0, reply: VER } } });
  assert.equal((await jobs.checkAdded({ node: N })).outcome, 'never');
  assert.deepEqual(sent(broker), []);
});
