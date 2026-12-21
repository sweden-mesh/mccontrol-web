// A command that restarts the node (W-73, W-74): after `reboot` or `ota update` the page watches
// the node's own alive for its boot message instead of calling silence a failure, and after an
// update sends `ver` and holds it against the build the node announced. A FAKE plane connection
// plays a lou-20 node on a FAKE clock: what it publishes, and when, is the test's script. Nothing
// reaches a network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from '../lib/store/db.js';
import { openStores, resultKind } from '../lib/store/index.js';
import { rulesFrom } from '../lib/protocol/rules.js';
import { createJobs } from '../lib/jobs/jobs.js';
import {
  newSession, restartWaitSecs, restarts, runsBuild, sendRestartMcc3, sendMcc3, updateTarget,
} from '../lib/protocol/plane.js';
import * as mcc3 from '../lib/protocol/mcc3.js';
import { data } from './protocol-helpers.js';
import { aliveFields, nodeKey, ownerKey } from './mcc3-fakes.js';
import { readFileSync } from 'node:fs';
import { explainEvent } from '../ui/screens/node-kit.js';
import { translator } from '../i18n/i18n.js';

const all = Object.fromEntries(['brokers', 'cautions', 'commands', 'denylist', 'facts', 'firmware', 'results'].map((n) => [n, data(n)]));
const rules = rulesFrom(all);
const owner = ownerKey();
const node = nodeKey();
const NODE = node.publicKeyHex;
const N = NODE.slice(0, 8);
const LOU22 = 'v1.19.0-lou-22-arrc-observer-24b0b17a';
const bytes = (s) => new TextEncoder().encode(s);
const nodeSide = () => mcc3.nodeKeys(node, owner.publicKeyHex);
const alive = (over = {}) => bytes(mcc3.sealAlive(nodeSide(), aliveFields({ version: 'lou-22', ...over })));

// Milliseconds that pass only when the code under test sleeps; each sleep delivers what is due.
function fakeClock() {
  const c = { t: 0, due: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => {
    c.t += Math.max(ms, 10);
    const ready = c.due.filter((d) => d.at <= c.t).sort((a, b) => a.at - b.at);
    c.due = c.due.filter((d) => d.at > c.t);
    for (const d of ready) d.deliver();
  };
  return c;
}

// The node: the retained alive, and per command what it does `after` seconds:
// ['answer', code, reply] or ['alive', bytes].
function fakeNode(clock, { retained = null, plan = {} } = {}) {
  const n = { published: [] };
  n.connect = (opts) => ({
    async connect() {},
    async subscribe(list) {
      for (const { topic } of list) {
        if (topic === `mcc/alive/${NODE}` && retained) clock.due.push({ at: clock.t + 50, deliver: () => opts.onMessage(topic, retained) });
      }
      return list.map(() => 1);
    },
    async publish(topic, payload) {
      n.published.push(topic);
      if (topic !== mcc3.commandTopic(NODE)) return;
      const cmd = mcc3.openCommand(node, owner.publicKeyHex, payload);
      for (const [after, what, ...rest] of plan[cmd.command] || []) {
        const deliver = what === 'answer'
          ? () => opts.onMessage(mcc3.replyTopic(cmd.rid), bytes(mcc3.sealResult(nodeSide(), cmd.counter, rest[0], 1795000005, cmd.command, rest[1])))
          : () => opts.onMessage(`mcc/alive/${NODE}`, rest[0]);
        clock.due.push({ at: clock.t + after * 1000, deliver });
      }
    },
    async close() {},
  });
  return n;
}

const CONFIG = { broker: 'broker.invalid', port: 443, ttl_secs: 300 };

function watch(clock, n, command = 'reboot', more = {}) {
  newSession();
  return sendRestartMcc3({ config: CONFIG, handle: owner, keys: mcc3.deriveKeys(owner.sharedSecret(NODE), NODE), secrets: {},
    nodeKeyHex: NODE, command, counter: 100, connect: n.connect, clock: clock.now, sleep: clock.sleep, ...more });
}

// -- the watch (plane.js) ------------------------------------------------------------------------

test('a reboot without an answer is back when the boot alive comes, not a silence', async () => {
  const c = fakeClock();
  const n = fakeNode(c, { retained: alive({ boot: 3 }), plan: { reboot: [[2, 'alive', new Uint8Array(0)], [41, 'alive', alive({ boot: 4, uptime: 12 })]] } });
  const out = await watch(c, n);
  assert.equal(out.result, null);
  assert.equal(out.watch.state, 'back');
  assert.equal(out.watch.afterSecs, 41);
  assert.equal(out.watch.gone, true);
  assert.equal(out.watch.fields.boot, 4);
  assert.ok(c.t < 60000, 'it stops at the alive, not at the end of the wait');
});

test('a replay of the alive before is not back, and the wait ends not back after 3 min', async () => {
  const c = fakeClock();
  const n = fakeNode(c, { retained: alive({ boot: 3 }), plan: { reboot: [[1, 'answer', 0, 'OK - rebooting'], [30, 'alive', alive({ boot: 3, sequence: 2, uptime: 5 })]] } });
  const out = await watch(c, n);
  assert.equal(out.result.reply, 'OK - rebooting');
  assert.equal(out.watch.state, 'notBack');
  assert.equal(out.watch.waitedSecs, 180);
});

test('with no retained alive, the kept one is the alive before', async () => {
  const c = fakeClock();
  const n = fakeNode(c, { plan: { reboot: [[20, 'alive', alive({ boot: 4, sequence: 2, uptime: 15 })], [50, 'alive', alive({ boot: 5, uptime: 10 })]] } });
  const out = await watch(c, n, 'reboot', { before: { boot: 4, sequence: 1 } });
  assert.equal(out.watch.state, 'back');
  assert.equal(out.watch.afterSecs, 50, 'boot 4 is the boot it had, however young');
});

test('with no alive before at all, a young uptime counts', async () => {
  const c = fakeClock();
  const n = fakeNode(c, { plan: { reboot: [[20, 'alive', alive({ boot: 7, uptime: 999 })], [45, 'alive', alive({ boot: 8, uptime: 15 })]] } });
  const out = await watch(c, n);
  assert.equal(out.watch.afterSecs, 45);
});

test('a refusal, or an update that does not start, ends the watch at once', async () => {
  let c = fakeClock();
  let out = await watch(c, fakeNode(c, { retained: alive(), plan: { reboot: [[1, 'answer', 6, '']] } }));
  assert.equal(out.watch.state, 'noRestart');
  assert.ok(c.t < 5000);
  c = fakeClock();
  out = await watch(c, fakeNode(c, { retained: alive(), plan: { 'ota update': [[1, 'answer', 0, '> up to date: v1.19.0-lou-22 (24b0b17)']] } }), 'ota update');
  assert.equal(out.watch.state, 'noRestart');
  assert.ok(c.t < 5000);
});

test('ota update is watched for 10 minutes, reboot for 3, a read not at all', async () => {
  const c = fakeClock();
  const out = await watch(c, fakeNode(c, { retained: alive(), plan: { 'ota update': [[1, 'answer', 0, '> Updating to v1.19.0-lou-23 (c435adc): rebooting into update mode (~1 min offline).']] } }), 'ota update');
  assert.equal(out.watch.state, 'notBack');
  assert.equal(out.watch.waitedSecs, 600);
  assert.equal(restartWaitSecs('OTA  Update'), 600);
  assert.equal(restartWaitSecs('clkreboot'), 180);
  assert.equal(restartWaitSecs('ver'), null);
  assert.equal(restarts('reboot', null), true);
});

test('cancelling stops the watch', async () => {
  const c = fakeClock();
  const out = await watch(c, fakeNode(c, { retained: alive() }), 'reboot', { progress: (elapsed) => elapsed > 10 });
  assert.equal(out.watch.state, 'stopped');
  assert.ok(c.t >= 10000 && c.t < 15000);
});

test('the build an update names, and whether ver shows it', () => {
  const reply = "> Updating to v1.19.0-lou-23 (c435adc): rebooting into update mode (~1 min offline). Check 'get ota' and 'ver' after.";
  assert.equal(updateTarget(reply), 'v1.19.0-lou-23 (c435adc)');
  assert.equal(updateTarget('Beginning update... (node will reboot if successful)'), null);
  const target = 'v1.19.0-lou-23 (c435adc)';
  assert.ok(runsBuild(target, 'v1.19.0-lou-23-arrc-observer-c435adc4 (Build: 20-Dec-2026)'));
  assert.ok(!runsBuild(target, 'v1.19.0-lou-22-arrc-observer-24b0b17a (Build: 10-Dec-2026)'));
  assert.ok(runsBuild('c435adc', 'v1.19.0-lou-23-arrc-c435adc (Build: x)'));
  assert.ok(runsBuild('v1.19.0-lou-23', 'v1.19.0-lou-23-arrc (Build: x)'));
  assert.ok(!runsBuild('v1.19.0-lou-23', 'v1.19.0-lou-22-arrc (Build: x)'));
});

// -- the jobs and what they keep ------------------------------------------------------------------

async function setup(n, c) {
  newSession();
  const stores = openStores(memoryDb(), 'C'.repeat(64));
  await stores.devices.add({ node: NODE, key: NODE, region: '', name: 'mast' });
  await stores.devices.update(N, { ver: LOU22, alive: { state: 'online', boot: 4, sequence: 1, version: 'lou-22' } });
  const ring = { handle: () => owner, hold: () => () => {}, touch() {}, loadSecrets: async () => ({}), saveSecrets: async () => {} };
  const jobs = createJobs({
    ring, stores, rules, brokers: all.brokers, results: all.results, connect: n.connect, waitSecs: 1,
    plane: {
      send: (o) => sendMcc3({ ...o, waitSecs: 0.05 }),
      restart: (o) => sendRestartMcc3({ ...o, clock: c.now, sleep: c.sleep }),
    },
  });
  return { stores, jobs };
}

// `ver` and `get ota` go through sendMcc3 (real time, answered at once): the fake answers them without the clock.
function instantly(n, c) {
  const connect = n.connect;
  n.connect = (opts) => {
    const client = connect(opts);
    const publish = client.publish;
    client.publish = async (topic, payload) => {
      await publish(topic, payload);
      for (const d of c.due.filter((x) => x.at - c.t <= 500)) { c.due.splice(c.due.indexOf(d), 1); d.deliver(); }
    };
    return client;
  };
  return n;
}

const updatePlan = (verReply, otaReply = '> channel stable, last: failed (HTTP 404)') => ({
  'ota update': [[1, 'answer', 0, "> Updating to v1.19.0-lou-23 (c435adc): rebooting into update mode (~1 min offline). Check 'get ota' and 'ver' after."],
    [3, 'alive', new Uint8Array(0)], [95, 'alive', alive({ boot: 5, uptime: 20, version: 'lou-23' })]],
  ver: [[0.2, 'answer', 0, verReply]],
  'get ota': [[0.2, 'answer', 0, otaReply]],
});

test('reboot: the outcome is back after N s, the event says so and the device keeps the new alive', async () => {
  const c = fakeClock();
  const n = fakeNode(c, { retained: alive({ boot: 4 }), plan: { reboot: [[38, 'alive', alive({ boot: 5, uptime: 8 })]] } });
  const { stores, jobs } = await setup(n, c);
  const out = await jobs.send({ command: 'reboot', nodes: [N] });
  const o = out.outcomes[0];
  assert.equal(o.result, null);
  assert.deepEqual({ state: o.event.restart.state, afterSecs: o.event.restart.afterSecs }, { state: 'back', afterSecs: 38 });
  assert.equal(resultKind(o.event), 'ok', 'back is no silence');
  assert.deepEqual(o.event.advice, []);
  const d = await stores.devices.get(N);
  assert.equal(d.alive.boot, 5);
  assert.equal(resultKind({ ...d.lastResult, node: N, note: '' }), 'ok');
});

test('reboot not back: its own kind, never a silence', async () => {
  const c = fakeClock();
  const n = fakeNode(c, { retained: alive({ boot: 4 }), plan: { reboot: [[1, 'answer', 0, 'OK - rebooting']] } });
  const { jobs } = await setup(n, c);
  const out = await jobs.send({ command: 'reboot', nodes: [N] });
  assert.equal(out.outcomes[0].event.restart.state, 'notBack');
  assert.equal(resultKind(out.outcomes[0].event), 'notBack');
});

test('ota update back on the announced build: one ver, updated', async () => {
  const c = fakeClock();
  const n = instantly(fakeNode(c, { retained: alive({ boot: 4 }), plan: updatePlan('> v1.19.0-lou-23-arrc-observer-c435adc4 (Build: 20-Dec-2026)') }), c);
  const { stores, jobs } = await setup(n, c);
  const out = await jobs.send({ command: 'ota update', nodes: [N] });
  const r = out.outcomes[0].event.restart;
  assert.equal(r.state, 'back');
  assert.equal(r.updated, true);
  assert.equal(r.version, 'v1.19.0-lou-23-arrc-observer-c435adc4');
  assert.equal(r.target, 'v1.19.0-lou-23 (c435adc)');
  assert.equal(resultKind(out.outcomes[0].event), 'ok');
  assert.equal(n.published.filter((t) => t === mcc3.commandTopic(NODE)).length, 2, 'ota update and ver, nothing more');
  assert.ok((await stores.devices.get(N)).ver.startsWith('v1.19.0-lou-23'));
  const rows = await stores.history.list({});
  assert.deepEqual(rows.map((e) => e.command).sort(), ['ota update', 'ver']);
  const [ota, ver] = ['ota update', 'ver'].map((c) => rows.find((e) => e.command === c));
  assert.ok(ota.at >= ver.at, 'the verdict lands last');
});

test('ota update back on the old build: still on, with get ota, and never a second update', async () => {
  const c = fakeClock();
  const n = instantly(fakeNode(c, { retained: alive({ boot: 4 }), plan: updatePlan('> v1.19.0-lou-22-arrc-observer-24b0b17a (Build: 10-Dec-2026)') }), c);
  const { jobs } = await setup(n, c);
  const out = await jobs.send({ command: 'ota update', nodes: [N] });
  const r = out.outcomes[0].event.restart;
  assert.equal(r.updated, false);
  assert.equal(r.version, 'v1.19.0-lou-22-arrc-observer-24b0b17a');
  assert.equal(r.ota, 'channel stable, last: failed (HTTP 404)');
  assert.equal(resultKind(out.outcomes[0].event), 'notUpdated');
  assert.equal(n.published.filter((t) => t === mcc3.commandTopic(NODE)).length, 3, 'ota update, ver, get ota');
});

test('ota update not back: no ver is sent', async () => {
  const c = fakeClock();
  const plan = updatePlan('> x');
  plan['ota update'] = plan['ota update'].slice(0, 1);
  const n = fakeNode(c, { retained: alive({ boot: 4 }), plan });
  const { jobs } = await setup(n, c);
  const out = await jobs.send({ command: 'ota update', nodes: [N] });
  assert.equal(out.outcomes[0].event.restart.state, 'notBack');
  assert.equal(out.outcomes[0].event.restart.waitedSecs, 600);
  assert.equal(n.published.filter((t) => t === mcc3.commandTopic(NODE)).length, 1);
});

test('the update job is done at once when the watched update came back on the release', async () => {
  const c = fakeClock();
  const n = instantly(fakeNode(c, { retained: alive({ boot: 4 }), plan: updatePlan('> v1.19.0-lou-23-arrc-observer-c435adc4 (Build: 20-Dec-2026)') }), c);
  const { jobs } = await setup(n, c);
  const stages = [];
  const res = await jobs.update({ node: N, target: 'v1.19.0-lou-23', onStage: (s) => stages.push(s.stage) });
  assert.equal(res.ok, true);
  assert.ok(res.version.startsWith('v1.19.0-lou-23'));
  assert.equal(stages.at(-1), 'done');
  assert.ok(!stages.includes('checking'), 'no polling after a watched update');
});

test('the words, in both languages: back, not back yet (no error), updated, still on with get ota', () => {
  const base = { node: N, command: 'reboot', code: null, reply: null, verified: null, note: '', road: 'mqtt' };
  for (const lang of ['en', 'sv']) {
    const strings = JSON.parse(readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'));
    const ctx = { t: translator(strings), lang };
    const say = (restart, more = {}) => explainEvent(ctx, null, { ...base, ...more, restart });
    let x = say({ state: 'back', afterSecs: 41, version: 'lou-22' });
    assert.equal(x.kind, 'ok');
    assert.equal(x.text, strings['send.res.backAfter'].replace('{secs}', '41'));
    x = say({ state: 'notBack', waitedSecs: 180 }, { code: 0, reply: '> OK - rebooting', verified: true });
    assert.equal(x.kind, 'notBack');
    assert.equal(x.text, strings['send.res.notBack'].replace('{mins}', '3'));
    assert.ok(x.help.includes('OK - rebooting') && x.help.includes(strings['send.res.notBackHelp']), x.help);
    x = say({ state: 'back', afterSecs: 95, version: 'v1.19.0-lou-23', target: 'v1.19.0-lou-23 (c435adc)', updated: true }, { command: 'ota update' });
    assert.equal(x.text, strings['send.res.updated'].replace('{version}', 'v1.19.0-lou-23'));
    x = say({ state: 'back', afterSecs: 95, version: 'v1.19.0-lou-22', target: 'v1.19.0-lou-23 (c435adc)', updated: false, ota: 'last: failed' }, { command: 'ota update' });
    assert.equal(x.kind, 'notUpdated');
    assert.ok(x.text.includes('v1.19.0-lou-22') && x.text.includes('v1.19.0-lou-23 (c435adc)'), x.text);
    assert.ok(x.help.includes('get ota: last: failed'), x.help);
    // a refusal stays a refusal, whatever the watch said
    assert.equal(resultKind({ ...base, code: 6, restart: { state: 'noRestart' } }), 'refused');
    for (const k of ['send.res.backAfter', 'send.res.notBack', 'send.res.notBackHelp', 'send.res.updated', 'send.res.stillOn',
      'send.res.getOta', 'send.res.nodeSaid', 'send.res.runs', 'history.kind.notBack', 'history.kind.notUpdated']) {
      assert.ok(strings[k] && !strings[k].includes('\u2014'), `${lang} ${k}`);
    }
  }
});
