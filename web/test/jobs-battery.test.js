// W-26j: no battery reading is "NA", never "0.00 V"; 0 mV and a missing value are the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batteryKnown, batteryReading, needsAttention, sensorsBatteryMv, voltsText } from '../lib/jobs/overview.js';

test('a battery reading: volts, or NA for 0 mV and for none', () => {
  assert.equal(voltsText(3980), '3.98 V');
  assert.equal(voltsText(3100), '3.10 V');
  for (const none of [0, null, undefined, NaN, -1]) {
    assert.equal(voltsText(none), 'NA');
    assert.equal(batteryKnown(none), false);
  }
});

test('0 mV is no reading, so it is not a low battery; 3.1 V is', () => {
  const rules = { revision: () => null, admits: () => true };
  const at = (mv, node) => ({ node, name: node, fleet: { batteryMv: mv, seen: '2026-11-18T10:00:00Z' } });
  const out = needsAttention([at(0, 'ZERO'), at(null, 'NONE'), at(3100, 'LOW')], { now: Date.parse('2026-11-18T11:00:00Z'), hours: 24, thresholdMv: 3500, rules });
  assert.deepEqual(out.filter((x) => x.kind === 'battery').map((x) => [x.node, x.vars.volts]), [['LOW', '3.10']]);
});

// W-64: a node without Wi-Fi is not on Beacon; its battery comes from its last get sensors answer.
test('get sensors: the battery read from the firmware\'s line, or none', () => {
  assert.equal(sensorsBatteryMv('> batt=3881mV mcu=21.5C temp=23.5C hum=40.5%'), 3881);
  assert.equal(sensorsBatteryMv('> batt=4100mV'), 4100);
  assert.equal(sensorsBatteryMv('batt=3700mV mcu=18.5C'), 3700);              // the demo's, no '>'
  for (const none of ['> (no sensors)', '> mcu=-7.3C', '> xbatt=3700mV', '> batt=3700V', '', null]) {
    assert.equal(sensorsBatteryMv(none), null, String(none));
  }
});

test('get sensors: the newest reading wins; a forged answer is never one; it can warn low', () => {
  const sensors = (reply, at, verified = true) => ({ 'get sensors': { reply, at, verified } });
  const d = { node: 'SOLAR', reads: sensors('> batt=3420mV mcu=5.0C', '2026-11-30T08:00:00Z') };
  assert.deepEqual(batteryReading(d), { mv: 3420, at: Date.parse('2026-11-30T08:00:00Z'), source: 'sensors', by: null, byName: null });
  // an older announce loses to it, a newer one wins
  assert.equal(batteryReading({ ...d, heard: { at: '2026-11-30T07:00:00Z', batteryMv: 3500, by: 'X' } }).source, 'sensors');
  assert.equal(batteryReading({ ...d, heard: { at: '2026-11-30T09:00:00Z', batteryMv: 3500, by: 'X' } }).source, 'heard');
  assert.equal(batteryReading({ node: 'F', reads: sensors('> batt=3420mV', '2026-11-30T08:00:00Z', false) }), null);
  assert.equal(batteryReading({ node: 'U', reads: sensors('> batt=3420mV', '2026-11-30T08:00:00Z', null) }).mv, 3420);
  assert.equal(batteryReading({ node: 'N', reads: sensors('> (no sensors)', '2026-11-30T08:00:00Z') }), null);
  const rules = { revision: () => null, admits: () => true, deviceMeshOnly: () => true };
  const out = needsAttention([d], { now: Date.parse('2026-11-30T09:00:00Z'), hours: 24, thresholdMv: 3500, rules });
  assert.deepEqual(out.filter((x) => x.kind === 'battery').map((x) => x.vars.volts), ['3.42']);
});

test('the words: a get sensors reading says where it came from', async () => {
  const { batteryWords } = await import('../ui/screens/node-kit.js');
  const { readFileSync } = await import('node:fs');
  for (const lang of ['en', 'sv']) {
    const strings = JSON.parse(readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'));
    const ctx = { lang, t: (k, v = {}) => String(strings[k] ?? k).replace(/\{(\w+)\}/g, (_, n) => v[n] ?? '') };
    const d = { node: 'SOLAR', reads: { 'get sensors': { reply: '> batt=3881mV', at: '2026-11-30T08:00:00Z', verified: true } } };
    const words = batteryWords(ctx, d, Date.parse('2026-11-30T10:00:00Z'));
    assert.match(words, /^3\.88 V, /);
    assert.ok(words.endsWith(strings['battery.fromSensors']), words);
    for (const k of ['battery.fromSensors', 'tile.readBattery', 'tile.readBatteryAir']) assert.ok(strings[k] && !/—|–/.test(strings[k]), `${lang} ${k}`);
  }
});

test('the alive message\'s battery (lou-21) is a reading like the others, the newest wins', () => {
  const d = { alive: { state: 'online', at: '2026-11-30T09:00:00Z', battery_mv: 3920 },
    fleet: { batteryMv: 4000, seen: '2026-11-30T06:00:00Z' } };
  assert.deepEqual(batteryReading(d), { mv: 3920, at: Date.parse('2026-11-30T09:00:00Z'), source: 'alive', by: null, byName: null });
  assert.equal(batteryReading({ ...d, alive: { ...d.alive, battery_mv: null } }).source, 'beacon');
});
