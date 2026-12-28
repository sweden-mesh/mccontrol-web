// The debug report and its log (operator 2026-12-19, planning/mccontrol/debug-report-plan-20261219.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rulesFrom } from '../lib/protocol/rules.js';
import { keyFromSeed } from '../lib/key/handle.js';
import { buildReport, hashKey, historyFacts, nodeFacts, scrubCommand, scrubReply, scrubText } from '../lib/debug/report.js';
import { createDebugLog, openLog, sealLog } from '../lib/debug/log.js';
import { data } from './protocol-helpers.js';

const rules = rulesFrom(Object.fromEntries(['brokers', 'cautions', 'commands', 'denylist', 'facts', 'firmware', 'results'].map((n) => [n, data(n)])));
const NOW = Date.parse('2026-12-19T11:40:00Z');
const ago = (mins) => new Date(NOW - mins * 60000).toISOString();
const OBS = 'esp32s3-v1.19.0-lou-22-asarrc-observer-24b0b17';
const SOLAR = 'nrf52840-v1.19.0-lou-22-asarrc-92adc02';
const K1 = '30F47F35D0380CFBCADD40E92C34BF1C7F453A0EF5097B4FD5DE6E91074206E2';
const K2 = '1E07EA63524CA98F54DC77A72ED0D50A63783933D5F00510FF6AF8AF81DF6383';
const K3 = '39C0D03234795347783BEA5C88B224F042A68FECC75A23C48D0D866B16519537';
const observer = (key, name, over = {}, alive = {}) => ({ node: key.slice(0, 8), key, name, ver: OBS,
  alive: { state: 'online', at: ago(50), interval: 900, flags: 0x12, relay: true, version: OBS, clock: Math.floor(NOW / 1000) - 3000, ...alive }, ...over });
const solar = { node: K3.slice(0, 8), key: K3, name: 'SE-JKG-TallbackaS-39C0', ver: null, meshOnly: true, alive: null };

test('a key is a short, stable hash; a text loses every 64-hex run', () => {
  assert.match(hashKey(K1), /^#[0-9a-f]{16}$/);
  assert.equal(hashKey(K1), hashKey(K1.toLowerCase()));
  assert.notEqual(hashKey(K1), hashKey(K2));
  assert.equal(hashKey('nope'), null);
  const t = scrubText(`key ${K1} and ${K2}.`);
  assert.ok(!t.includes(K1) && !t.includes(K2));
  assert.ok(t.includes(hashKey(K1)));
});

test('sensitive values are hidden, ordinary ones kept', () => {
  assert.equal(scrubCommand('set wifi.pwd hunter2'), 'set wifi.pwd (hidden)');
  assert.equal(scrubCommand('set wifi.ssid Home'), 'set wifi.ssid (hidden)');
  assert.equal(scrubCommand(`set cmd.pubkey ${K1}`), 'set cmd.pubkey (hidden)');
  assert.equal(scrubCommand('set lat 57.7'), 'set lat (hidden)');
  assert.equal(scrubCommand('password s3cret'), 'password (hidden)');
  assert.equal(scrubCommand('set relay any'), 'set relay any');
  assert.equal(scrubCommand('get wifi.ssid'), 'get wifi.ssid');
  assert.equal(scrubReply('get wifi.ssid', '> Home'), '(hidden)');
  assert.equal(scrubReply('get relay', '> own, forwarded 0'), '> own, forwarded 0');
});

test("the tester's case: the relay rules' verdicts per node, with no key in the report", () => {
  // Two lou-22 Observers whose alives were read 50 min ago, one answered over MQTT a minute ago.
  const a = observer(K1, 'SE-JKP-Gråneryd-30F4', { lastHeardMqtt: ago(1) });
  const b = observer(K2, 'SE-JKP-Strandängen');
  const devices = [solar, a, b];
  const fa = nodeFacts(rules, a, devices, NOW);
  assert.equal(fa.canRelay, true);
  assert.equal(fa.alive.ageS, 3000);
  assert.equal(fa.alive.uplink, true);
  assert.equal(fa.alive.relaying, true);
  assert.equal(fa.alive.clockOffsetS, 0);
  assert.equal(fa.asRelay, 'ok', 'answered over MQTT lately: heard');
  assert.equal(nodeFacts(rules, b, devices, NOW).asRelay, 'relayNotHeard', 'stale alive, no answer');
  const fs = nodeFacts(rules, solar, devices, NOW);
  assert.equal(fs.meshOnly, true);
  assert.equal(fs.asTarget, 'ok');
  assert.equal(fs.relayCandidates, 1);
  assert.equal(fs.polled, null);
  assert.deepEqual(nodeFacts(rules, { ...solar, polled: { batteryMv: 3870, at: ago(60) } }, devices, NOW).polled, { batteryMv: 3870, ageS: 3600 });
  const report = JSON.stringify(buildReport({ now: NOW, rules, devices, key: { publicKeyHex: K2 } }));
  for (const k of [K1, K2, K3]) assert.ok(!report.includes(k), 'no whole key');
  assert.ok(!report.includes(K1.slice(0, 8)), 'no node id either');
});

test('the history distilled: per command and road, the newest first', () => {
  const ev = (mins, command, code, road = 'mqtt', tookMs = 2000) => ({ at: ago(mins), node: K1.slice(0, 8), command, code,
    codeName: code === null ? null : code === 0 ? 'ok' : 'expired', verified: code === null ? null : true, road, tookMs });
  const h = historyFacts([ev(5, 'ver', 0), ev(4, 'get relay', 0), ev(3, 'set wifi.pwd x', 10), ev(2, 'ver', null, 'relay', null)],
    [observer(K1, 'n')], NOW);
  assert.deepEqual(h.byCommand.ver, { ok: 1, refused: {}, silent: 1, forged: 0, lastS: 120 });
  assert.deepEqual(h.byCommand['set wifi.pwd'].refused, { expired: 1 });
  assert.equal(h.byRoad.mqtt.ok, 2);
  assert.equal(h.byRoad.mqtt.failed, 1);
  assert.equal(h.byRoad.relay.silent, 1);
  assert.equal(h.recent[0].command, 'ver');
  assert.equal(h.recent[1].command, 'set wifi.pwd (hidden)');
  assert.equal(h.recent[0].node, hashKey(K1));
});

test('the log is bounded, keeps the latest decision, and opens only under its key', () => {
  let t = NOW;
  const log = createDebugLog({ now: () => (t += 1000), maxEvents: 3, maxBytes: 10000 });
  for (let i = 0; i < 5; i += 1) log.add('toast', { text: `t${i}` });
  assert.deepEqual(log.snapshot().events.map((e) => e.text), ['t2', 't3', 't4']);
  log.decide('road:30F47F35', 'relay', { disabled: true, why: 'not heard' });
  log.saved();
  log.decide('road:30F47F35', 'relay', { disabled: true, why: 'not heard' });
  assert.equal(log.dirty, false, 'the same verdict again is no change');
  log.decide('road:30F47F35', 'relay', { disabled: false, why: '' });
  assert.equal(log.snapshot().decisions['road:30F47F35'].relay.disabled, false);
  const small = createDebugLog({ now: () => NOW, maxEvents: 100, maxBytes: 400 });
  for (let i = 0; i < 20; i += 1) small.add('error', { message: 'x'.repeat(50) });
  assert.ok(small.size() <= 400 && small.count() < 20, 'trimmed by size');
  const handle = keyFromSeed(new Uint8Array(32).fill(7));
  const other = keyFromSeed(new Uint8Array(32).fill(8));
  const sealed = sealLog(handle, log.snapshot());
  // A long text: two letters turn up in random bytes by chance now and then.
  assert.ok(JSON.stringify(log.snapshot()).includes('road:30F47F35'));
  assert.ok(!new TextDecoder().decode(sealed).includes('road:30F47F35'), 'sealed, not readable');
  assert.deepEqual(openLog(handle, sealed), log.snapshot());
  assert.throws(() => openLog(other, sealed));
  const again = createDebugLog({ now: () => NOW });
  again.add('status', { name: 'broker' });
  again.restore(openLog(handle, sealed));
  assert.deepEqual(again.snapshot().events.map((e) => e.kind), ['toast', 'toast', 'toast', 'status'], 'saved first, then this page');
});
