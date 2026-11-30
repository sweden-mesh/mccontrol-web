// W-40: "Verify settings". The rule set as the national site publishes it (test/node-rules-sample.json,
// written by meshcoresverige's scripts/node-rules.mjs), fetched and kept; the firmware's answers read;
// each finding's verdict and mend; the order of the mend's commands; the demo's answers. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  NOT_MENDED, READS, RULES_KEY, RULES_PATH, countyFor, findings, lacks, loadRules, mendCommands, nameOk, readValues, suggestName, validRules,
} from '../lib/jobs/verify.js';
import { DEMO_NODE_RULES } from '../lib/demo/node-rules.js';
import { answer, newState } from '../lib/demo/answers.js';
import { demoAnswer } from '../lib/demo/beacon-world.js';
import { demoWorld } from '../lib/demo/world.js';

const SAMPLE = JSON.parse(readFileSync(new URL('./node-rules-sample.json', import.meta.url), 'utf8'));
const RULES_URL = JSON.parse(readFileSync(new URL('../lib/jobs/node-rules-source.json', import.meta.url), 'utf8')).url;
const JKP = '06';

// A node set as the guides say, in the firmware's own words (CommonCLI.cpp, CommonRadioPrefs.cpp).
const GOOD = Object.freeze({
  'get radio': '> 869.618,62.5,8,8',
  'get path.hash.mode': '> 2',
  'region list allowed': '*,eu,europe,se,se-jkp',
  'region home': ' home is se-jkp',
  'region default': ' default scope is se',
  'get flood.max.unscoped': '> 16',
  'get name': '> SE-JKP-Gisebo',
  'get mqtt.iata': '> JKG',
});
const check = (over = {}) => findings(SAMPLE, JKP, readValues({ ...GOOD, ...over }));
const one = (list, id) => list.find((f) => f.id === id);

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m };
}
const ok = (json) => async () => ({ ok: true, status: 200, json: async () => json });

test('the pinned sample is a rule set of format 1, and the demo holds the same', () => {
  assert.ok(validRules(SAMPLE));
  const { source, ...rest } = SAMPLE;
  assert.deepEqual(JSON.parse(JSON.stringify(DEMO_NODE_RULES)), rest);
  assert.equal(validRules(DEMO_NODE_RULES), true);
  assert.equal(SAMPLE.national.path_hash_mode, 2, 'mode 2: 3 bytes per hop');
  assert.equal(new URL(RULES_URL).pathname, RULES_PATH);
  assert.equal(source, RULES_URL, 'the site says where it publishes it');
  assert.equal(Object.keys(SAMPLE.counties).length, 21);
  assert.equal(validRules({ ...SAMPLE, format: 2 }), false);
  assert.equal(validRules({ ...SAMPLE, counties: { '06': { scope: 'x y' } } }), false);
});

test('the rule set is fetched, kept for a day, used stale when the site is down, and its absence is said', async () => {
  const storage = memoryStorage();
  let calls = 0;
  const get = async (url) => { calls += 1; assert.equal(url, RULES_URL); return { ok: true, status: 200, json: async () => SAMPLE }; };
  const first = await loadRules({ fetch: get, storage, now: 1000, url: RULES_URL });
  assert.deepEqual({ ok: Boolean(first.rules), stale: first.stale, at: first.at }, { ok: true, stale: false, at: 1000 });
  assert.ok(storage.m.has(RULES_KEY));
  await loadRules({ fetch: get, storage, now: 1000 + 3600e3 });
  assert.equal(calls, 1, 'under a day: the kept copy');
  const down = async () => { calls += 1; throw new Error('offline'); };
  const stale = await loadRules({ fetch: down, storage, now: 1000 + 25 * 3600e3, url: RULES_URL });
  assert.deepEqual({ ok: Boolean(stale.rules), stale: stale.stale, error: stale.error, at: stale.at }, { ok: true, stale: true, error: 'offline', at: 1000 });
  const none = await loadRules({ fetch: down, storage: memoryStorage(), now: 0, url: RULES_URL });
  assert.deepEqual({ rules: none.rules, error: none.error }, { rules: null, error: 'offline' });
  const wrong = await loadRules({ fetch: ok({ format: 9 }), storage: memoryStorage(), now: 0, url: RULES_URL });
  assert.match(wrong.error, /format 1/);
  const http = await loadRules({ fetch: async () => ({ ok: false, status: 404 }), storage: memoryStorage(), now: 0, url: RULES_URL });
  assert.match(http.error, /404/);
});

test('the reads are eight commands the plane admits, none of them a write', () => {
  assert.equal(READS.length, 8);
  for (const { command } of READS) assert.match(command, /^(get |region (home|default|list allowed)$)/);
});

test('the firmware\'s answers are read; a missing setting is "not on this version", silence is unread', () => {
  const v = readValues({ ...GOOD, 'get mqtt.iata': '??: mqtt.iata', 'get name': null });
  assert.deepEqual(v.radio, { freq: 869.618, bw: 62.5, sf: 8, cr: 8 });
  assert.equal(v.path_hash_mode, 2);
  assert.deepEqual(v.regions, ['*', 'eu', 'europe', 'se', 'se-jkp']);
  assert.equal(v.home_region, 'se-jkp');
  assert.equal(v.default_region, 'se');
  assert.equal(v.flood_max_unscoped, 16);
  assert.equal(v.observer_iata, null);
  assert.equal(v.name, undefined);
  assert.equal(readValues({ ...GOOD, 'region home': ' home is *' }).home_region, '');
  assert.equal(readValues({ ...GOOD, 'region default': ' default scope is <null>' }).default_region, '');
  assert.deepEqual(readValues({ ...GOOD, 'region list allowed': '-none-' }).regions, []);
  for (const r of ['??: x', 'Unknown command', 'unknown config: x', 'Err - ??']) assert.ok(lacks(r), r);
  assert.ok(!lacks('> 2'));
});

test('a node set as the guides say is right on every setting, and nothing is offered to mend', () => {
  const list = check();
  assert.deepEqual(list.map((f) => [f.id, f.verdict]), READS.map((r) => [r.id, 'ok']));
  assert.deepEqual(mendCommands(list), []);
});

test('path hash: mode 0 is a fault, ticked; mode 1 advice, not ticked; both mended with mode 2', () => {
  const zero = one(check({ 'get path.hash.mode': '> 0' }), 'path_hash_mode');
  assert.deepEqual({ v: zero.verdict, t: zero.ticked, m: zero.mend }, { v: 'fault', t: true, m: ['set path.hash.mode 2'] });
  const oneByte = one(check({ 'get path.hash.mode': '> 1' }), 'path_hash_mode');
  assert.deepEqual({ v: oneByte.verdict, t: oneByte.ticked }, { v: 'advice', t: false });
});

test('the home region: none or another county\'s is a fault; a municipality region in the county is right', () => {
  const none = one(check({ 'region home': ' home is *' }), 'home_region');
  assert.deepEqual({ v: none.verdict, t: none.ticked }, { v: 'fault', t: true });
  assert.deepEqual(none.mend, ['region home se-jkp', 'region save']);
  assert.equal(one(check({ 'region home': ' home is se-sth' }), 'home_region').verdict, 'fault');
  assert.equal(one(check({ 'region home': ' home is se0680' }), 'home_region').verdict, 'ok');
  assert.equal(one(check({ 'region home': ' home is se06' }), 'home_region').verdict, 'fault', 'the prefix alone is no municipality');
  // the county's region missing: it and the ones above it are put first
  const bare = one(check({ 'region home': ' home is *', 'region list allowed': '*' }), 'home_region');
  assert.deepEqual(bare.mend, ['region put eu', 'region put se eu', 'region put se-jkp se', 'region home se-jkp', 'region save']);
});

test('the radio and the map code: a fault, never mended from afar', () => {
  const list = check({ 'get radio': '> 869.525,250,11,5', 'get mqtt.iata': '> STO' });
  for (const id of ['radio', 'observer_iata']) {
    assert.deepEqual({ v: one(list, id).verdict, m: one(list, id).mend, t: one(list, id).ticked }, { v: 'fault', m: null, t: false }, id);
  }
  assert.deepEqual(NOT_MENDED, ['radio', 'observer_iata']);
  assert.ok(!mendCommands(list).some((c) => /radio|iata/.test(c)));
});

test('advice: missing or extra regions, another default region, the flood limit, a name off the pattern', () => {
  const list = check({
    'region list allowed': 'se,se-jkp,se-sth', 'region default': ' default scope is se-jkp', 'get flood.max.unscoped': '> 64', 'get name': '> SE-JKG-Kilallen-bb12',
  });
  const regions = one(list, 'regions');
  assert.deepEqual({ v: regions.verdict, missing: regions.missing, extra: regions.extra }, { v: 'advice', missing: ['*', 'eu', 'europe'], extra: ['se-sth'] });
  assert.deepEqual(regions.mend, ['region allowf *', 'region put eu', 'region put europe eu', 'region save']);
  for (const id of ['regions', 'default_region', 'flood_max_unscoped', 'name']) {
    assert.deepEqual({ v: one(list, id).verdict, t: one(list, id).ticked }, { v: 'advice', t: false }, id);
  }
  assert.deepEqual(one(list, 'name').mend, ['set name SE-JKP-Kilallen-bb12']);
  assert.equal(one(check({ 'region list allowed': '*,eu,europe,se,se-jkp,se-sth' }), 'regions').verdict, 'advice', 'extra alone');
  assert.equal(one(check({ 'region list allowed': '*,eu,europe,se,se-jkp,se0680' }), 'regions').verdict, 'ok', 'a municipality region is no extra');
  assert.equal(nameOk(SAMPLE.counties[JKP], 'SE06-Gisebo'), true);
  assert.equal(nameOk(SAMPLE.counties[JKP], 'SE-JKP-'), false);
  assert.equal(suggestName(SAMPLE.counties[JKP], 'Gisebo'), 'SE-JKP-Gisebo');
});

test('a setting this firmware lacks or that went unanswered is never a fault and never mended', () => {
  const list = findings(SAMPLE, JKP, readValues({ ...GOOD, 'get path.hash.mode': 'Unknown command', 'get flood.max.unscoped': null }));
  assert.deepEqual([one(list, 'path_hash_mode').verdict, one(list, 'path_hash_mode').mend], ['version', null]);
  assert.deepEqual([one(list, 'flood_max_unscoped').verdict, one(list, 'flood_max_unscoped').mend], ['unread', null]);
});

test('the mend: the ticked findings only, regions before the home, one region save, the owner\'s own name', () => {
  const list = check({
    'get path.hash.mode': '> 0', 'region home': ' home is *', 'region list allowed': 'se', 'get flood.max.unscoped': '> 64', 'get name': '> Gisebo',
  });
  assert.deepEqual(mendCommands(list), ['region put eu', 'region put se-jkp se', 'region home se-jkp', 'region save', 'set path.hash.mode 2'],
    'faults only, by default; the home\'s missing parents put first');
  const all = mendCommands(list, { picked: new Set(['regions', 'home_region', 'path_hash_mode', 'flood_max_unscoped', 'name']), name: 'SE-JKP-Gisebo-2' });
  assert.deepEqual(all, [
    'region allowf *', 'region put eu', 'region put europe eu', 'region put se-jkp se', 'region home se-jkp', 'region save',
    'set path.hash.mode 2', 'set flood.max.unscoped 16', 'set name SE-JKP-Gisebo-2',
  ]);
  assert.equal(all.filter((c) => c === 'region save').length, 1);
  assert.deepEqual(mendCommands(list, { picked: new Set(['flood_max_unscoped']) }), ['set flood.max.unscoped 16'], 'no save without a region command');
  assert.deepEqual(mendCommands(check({ 'region default': ' default scope is se-jkp' }), { picked: new Set(['default_region']) }),
    ['region default se'], 'region default saves itself');
});

test('the county of a region home', () => {
  assert.equal(countyFor(SAMPLE, 'se-jkp'), '06');
  assert.equal(countyFor(SAMPLE, 'SE-JKP'), '06');
  assert.equal(countyFor(SAMPLE, 'se0680'), '06');
  assert.equal(countyFor(SAMPLE, 'se08'), '08');
  assert.equal(countyFor(SAMPLE, 'se'), null);
  assert.equal(countyFor(SAMPLE, ''), null);
});

test('the demo answers the reads in the firmware\'s words; DEMO-Rosenlund has a 1-byte path hash', () => {
  const world = demoWorld();
  const rosenlund = world.nodes.find((n) => n.name === 'DEMO-Rosenlund');
  const s = newState(world, rosenlund);
  const replies = Object.fromEntries(READS.map(({ command }) => [command, answer(s, command, { now: 0, neighbours: [] }).reply]));
  const list = findings(SAMPLE, JKP, readValues(replies));
  assert.equal(one(list, 'path_hash_mode').verdict, 'fault');
  assert.equal(one(list, 'home_region').verdict, 'ok');
  assert.equal(one(list, 'radio').verdict, 'ok');
  assert.equal(one(list, 'observer_iata').verdict, 'ok');
  for (const c of mendCommands(list, { picked: new Set(list.filter((f) => f.mend).map((f) => f.id)) })) {
    assert.equal(answer(s, c, { now: 0, neighbours: [] }).reply.startsWith('OK'), true, c);
  }
  const after = findings(SAMPLE, JKP, readValues(Object.fromEntries(READS.map(({ command }) => [command, answer(s, command, { now: 0, neighbours: [] }).reply]))));
  assert.deepEqual(after.filter((f) => f.verdict !== 'ok').map((f) => f.id), [], 'read back: all right');
  const a = demoAnswer(RULES_URL, { origin: 'https://mccontrol.meshcoresverige.se' });
  assert.equal(a.status, 200);
  assert.equal(a.json, DEMO_NODE_RULES);
});
