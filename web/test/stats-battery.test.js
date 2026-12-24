// W-65h: the battery chart's arithmetic (lib/stats/battery.js) and the words around it
// (ui/screens/stats-battery.js): the range, the line broken at gaps and offline spans, restarts
// placed by the uptime, the volt axis, the crosshair's nearest point, the time ticks, the summary
// and what a fetch that went wrong says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RANGES, batteryView, nearest, voltScale } from '../lib/stats/battery.js';
import { SPARK, batterySpark, fetchNote, sparkPaths, summaryText, timeTicks } from '../ui/screens/stats-battery.js';
import { translator } from '../i18n/i18n.js';

const NOW = 1795000000;
const A = (t, mv, boot = 3, uptime = 100000) => ({ arrival: t, kind: 'A', boot, sequence: 1, uptime, clock: t, batteryMv: mv });
const en = translator(JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url), 'utf8')));
const ctx = { t: en, lang: 'en' };
const f = { v: (x) => x.toFixed(2) };

test('the range keeps only what arrived in it; offline marks and readings without a battery are not on the line', () => {
  const pts = [A(NOW - 8 * 86400, 3900), A(NOW - 3600, 3800), A(NOW - 1800, 0), { arrival: NOW - 900, kind: 'O' }, A(NOW - 600, 3700)];
  const v = batteryView(pts, { range: '7d', now: NOW * 1000 });
  assert.equal(v.from, NOW - RANGES['7d']);
  assert.deepEqual(v.readings.map((r) => [r.t, r.v]), [[NOW - 3600, 3.8], [NOW - 600, 3.7]]);
  assert.deepEqual(v.latest, { t: NOW - 600, v: 3.7 });
  assert.deepEqual([v.min, v.max, v.count], [3.7, 3.8, 2]);
  assert.deepEqual(v.offline, [{ from: NOW - 900, to: NOW - 600 }]);
});

test('the line breaks at a gap of more than three usual steps, and across an offline mark', () => {
  const step = 900;
  const pts = [];
  for (let i = 0; i < 10; i += 1) pts.push(A(NOW - 86000 + i * step, 3800));
  for (let i = 0; i < 5; i += 1) pts.push(A(NOW - 40000 + i * step, 3800));        // after a 10 h hole
  pts.push({ arrival: NOW - 35000, kind: 'O' });
  pts.push(A(NOW - 34000, 3800), A(NOW - 33100, 3800));                           // after the will, 2 steps on
  const v = batteryView(pts, { range: '24h', now: NOW * 1000 });
  assert.deepEqual(v.segments.map((s) => s.length), [10, 5, 2]);
  assert.equal(v.offline.length, 1);
});

test('an hourly series is not broken every hour; an announce every 12 h is one line', () => {
  const hourly = Array.from({ length: 48 }, (_, i) => A(NOW - 48 * 3600 + i * 3600, 3800));
  assert.equal(batteryView(hourly, { range: '7d', now: NOW * 1000 }).segments.length, 1);
  const ann = Array.from({ length: 20 }, (_, i) => ({ ...A(NOW - 20 * 43200 + i * 43200, 3900), kind: 'M' }));
  assert.equal(batteryView(ann, { range: '90d', now: NOW * 1000 }).segments.length, 1);
});

test('a restart is where the boot counter rises, at the arrival less the uptime when that is after the point before', () => {
  const pts = [A(NOW - 7200, 3800, 3), A(NOW - 3600, 3800, 4, 600), A(NOW - 1800, 3800, 5, 99999), A(NOW - 900, 3800, 5)];
  const v = batteryView(pts, { range: '24h', now: NOW * 1000 });
  assert.deepEqual(v.reboots, [NOW - 3600 - 600, NOW - 1800]);
});

test('points without a battery reading: no line, and the summary says why', () => {
  const v = batteryView([A(NOW - 600, null), A(NOW - 300, null)], { range: '24h', now: NOW * 1000 });
  assert.equal(v.noBattery, true);
  assert.match(summaryText(v, ctx, f, NOW), /no battery reading over the last 24 hours/);
  assert.match(summaryText(batteryView([], { range: '1y', now: NOW * 1000 }), ctx, f, NOW), /Nothing kept for the last year/);
});

test('the summary names the latest value and its age, the lowest and highest, restarts and offline spans', () => {
  const pts = [A(NOW - 7200, 3650, 3), A(NOW - 3600, 4100, 4, 60), { arrival: NOW - 1700, kind: 'O' }, A(NOW - 7300 + 7200, 3900, 4)];
  const text = summaryText(batteryView(pts, { range: '24h', now: NOW * 1000 }), ctx, f, NOW);
  assert.equal(text, '3.90 V, 1 min ago. Lowest 3.65 V, highest 4.10 V over the last 24 hours. Restarts: 1. Times offline: 1.');
});

test('the volt axis: round steps, the readings inside, three to six lines', () => {
  for (const [lo, hi] of [[3.61, 4.12], [3.9, 3.9], [3.0, 4.2], [3.95, 4.02]]) {
    const s = voltScale(lo, hi);
    assert.ok(s.lo <= lo && s.hi >= hi, `${lo}..${hi} in ${s.lo}..${s.hi}`);
    assert.ok(s.ticks.length >= 3 && s.ticks.length <= 6, `${s.ticks}`);
    assert.ok(s.hi - s.lo >= 0.2);
  }
  assert.deepEqual(voltScale(3.61, 4.12).ticks, [3.4, 3.6, 3.8, 4, 4.2]);
});

test('the crosshair snaps to the nearest reading', () => {
  const r = [{ t: 10 }, { t: 20 }, { t: 40 }];
  assert.deepEqual([nearest(r, 0), nearest(r, 14), nearest(r, 16), nearest(r, 31), nearest(r, 99), nearest([], 5)], [0, 0, 1, 2, 2, -1]);
});

test('time ticks fall in the range: every 6 hours, each midnight, every other Monday, each first of a month', () => {
  for (const range of Object.keys(RANGES)) {
    const from = NOW - RANGES[range];
    const ticks = timeTicks(range, from, NOW);
    assert.ok(ticks.length >= 2, range);
    assert.ok(ticks.every((t) => t >= from && t <= NOW), range);
    const d = ticks.map((t) => new Date(t * 1000));
    if (range === '24h') assert.ok(d.every((x) => x.getHours() % 6 === 0 && x.getMinutes() === 0));
    if (range === '7d') assert.ok(d.every((x) => x.getHours() === 0) && ticks.length >= 6);
    if (range === '90d') assert.ok(d.every((x) => x.getDay() === 1) && ticks.length >= 6);
    if (range === '1y') assert.ok(d.every((x) => x.getDate() === 1) && ticks.length >= 11);
  }
});

test('what a fetch that went wrong says; nothing when it went well', () => {
  assert.equal(fetchNote({ complete: true, cut: false }, null, ctx), '');
  assert.match(fetchNote(null, { code: 'history-refused' }, ctx), /keeps no history yet/);
  assert.match(fetchNote(null, { code: 'locked' }, ctx), /Unlock your key/);
  assert.match(fetchNote({ complete: false }, null, ctx), /did not answer/);
  assert.match(fetchNote({ complete: true, cut: true }, null, ctx), /limit cut the answer short/);
});

test('a dense series folds into buckets: the lowest, highest and mean of each, never across a break', async () => {
  const { bucketed } = await import('../lib/stats/battery.js');
  const F = NOW - 86400;     // the range's start: buckets of an hour from here
  const pts = [A(F + 6000, 3800), A(F + 6900, 4000), A(F + 7300, 3900), { arrival: F + 7400, kind: 'O' }, A(F + 7500, 3700), A(F + 7600, 3500)];
  const v = batteryView(pts, { range: '24h', now: NOW * 1000 });
  const b = bucketed(v, 3600);
  assert.equal(b.length, 2, 'one list per segment');
  const close = (a, e) => Math.abs(a - e) < 1e-9;
  assert.equal(b[0].length, 2);
  assert.ok(close(b[0][0].lo, 3.8) && close(b[0][0].hi, 4.0) && close(b[0][0].mean, 3.9));
  assert.equal(b[0][1].t, F + 7300, 'a bucket of one keeps its time');
  assert.equal(b[1].length, 1);
  assert.ok(close(b[1][0].lo, 3.5) && close(b[1][0].hi, 3.7));
});

test('the sparkline: one line per unbroken run on the chart\'s volt axis, a dot for a lone reading and the newest', () => {
  const v = batteryView([A(NOW - 6 * 86400, 4180), A(NOW - 6 * 86400 + 3600, 4200), A(NOW - 6 * 86400 + 7200, 4190), A(NOW - 86400, 4190)], { range: '7d', now: NOW * 1000 });
  const { lines, dots } = sparkPaths(v);
  assert.equal(lines.length, 1);
  assert.equal(dots.length, 1);
  const ys = lines[0].split(' ').map((p) => Number(p.split(',')[1]));
  assert.ok(ys[0] - ys[1] > 0 && ys[0] - ys[1] < SPARK.h / 4, `20 mV is a small step, not the whole height: ${ys}`);
  assert.deepEqual(sparkPaths(batteryView([], { range: '7d', now: NOW * 1000 })), { lines: [], dots: [] });
});

test('the sparkline asks the command server once in 15 minutes per node, never with a locked key, again after a failure', async () => {
  let asks = 0;
  let fail = true;
  let t = NOW * 1000;
  const svc = { stores: { readings: { list: async () => [] } }, jobs: { readings: async () => { asks += 1; if (fail) throw new Error('down'); return { added: 0 }; } } };
  const go = (locked = false) => batterySpark({ replaceChildren() {} }, { key: 'ab'.repeat(32) }, ctx, { svc, locked, now: () => t });
  await go(true);
  assert.equal(asks, 0);
  await go(); await go();
  assert.equal(asks, 2, 'a failed ask is not remembered');
  fail = false;
  await go(); await go();
  assert.equal(asks, 3);
  t += SPARK.askEvery;
  await go();
  assert.equal(asks, 4);
});
