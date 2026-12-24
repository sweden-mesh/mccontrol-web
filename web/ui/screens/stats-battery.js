// The battery chart (W-65h): a node's battery over 24 hours, 7 days, 90 days or a year, from the
// command server's sealed history, opened in this browser with the owner's key (lib/jobs/history.js)
// and kept in the readings store. One series, so no legend for it: the caption names it. The key
// under the plot says what the two other marks are, restarts and offline spans. Every value is also
// in words (the summary), in the readout line that follows the pointer and the arrow keys, and in a
// table. Beacon stays the source of the traffic chart (stats-chart.js).
//
//   const panel = batteryPanel(el, nodeId, ctx, { range, svc, locked });  panel.ready; panel.show(range)
//
// What is kept here is drawn at once; when the key is unlocked the command server is then asked for
// what is newer, and the chart is drawn again. Plain SVG, no library. Nothing is sent on the air.
import { h } from '../dom.js';
import { ageParts } from '../../lib/stats/beacon-client.js';
import { RANGES, batteryView, bucketed, nearest, voltScale } from '../../lib/stats/battery.js';
import { useStatsStyles } from './stats-chart.js';

const SVG = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');
const HEIGHT = 180;
const PAD = { top: 10, right: 8, bottom: 22, left: 44 };
export const BATTERY_RANGES = Object.freeze(Object.keys(RANGES));

function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
  for (const c of children) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

function formats(lang) {
  const v = new Intl.NumberFormat(lang, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const axis = new Intl.NumberFormat(lang, { minimumFractionDigits: 1, maximumFractionDigits: 2 });
  const full = new Intl.DateTimeFormat(lang, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const tick = {
    '24h': new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    '7d': new Intl.DateTimeFormat(lang, { weekday: 'short' }),
    '90d': new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short' }),
    '1y': new Intl.DateTimeFormat(lang, { month: 'short' }),
  };
  return { v: (x) => v.format(x), axis: (x) => axis.format(x), full: (t) => full.format(t * 1000), tick: (range, t) => tick[range].format(t * 1000) };
}

const age = (t, nowS, ctx) => { const [key, n] = ageParts(Math.max(0, nowS - t)); return ctx.t(key, { n }); };

// The times on the time axis: every 6 hours, each midnight, every other Monday, each month's first.
export function timeTicks(range, from, to) {
  const out = [];
  const d = new Date(from * 1000);
  d.setMinutes(0, 0, 0);
  if (range === '24h') {
    d.setHours(d.getHours() + (6 - (d.getHours() % 6)) % 6);
    for (; d.getTime() / 1000 <= to; d.setHours(d.getHours() + 6)) out.push(d.getTime() / 1000);
    return out.filter((t) => t >= from);
  }
  d.setHours(0);
  if (range === '1y') {
    d.setDate(1);
    for (d.setMonth(d.getMonth() + 1); d.getTime() / 1000 <= to; d.setMonth(d.getMonth() + 1)) out.push(d.getTime() / 1000);
    return out;
  }
  d.setDate(d.getDate() + 1);
  if (range === '90d') {
    while (d.getDay() !== 1) d.setDate(d.getDate() + 1);
  }
  for (; d.getTime() / 1000 <= to; d.setDate(d.getDate() + (range === '90d' ? 14 : 1))) out.push(d.getTime() / 1000);
  return out;
}

export function summaryText(view, ctx, f, nowS) {
  const span = ctx.t(`batt.span.${view.range}`);
  if (view.noBattery) return ctx.t('batt.noReading', { period: span });
  if (!view.latest) return ctx.t('batt.nothing', { period: span });
  const parts = [ctx.t('batt.summary', { v: f.v(view.latest.v), age: age(view.latest.t, nowS, ctx), min: f.v(view.min), max: f.v(view.max), period: span })];
  if (view.reboots.length) parts.push(ctx.t('batt.reboots', { n: view.reboots.length }));
  if (view.offline.length) parts.push(ctx.t('batt.offlineCount', { n: view.offline.length }));
  return parts.join(' ');
}

function readoutText(r, ctx, f, nowS) {
  return ctx.t(r.kind === 'M' ? 'batt.readoutAnnounce' : 'batt.readout', { v: f.v(r.v), time: f.full(r.t), age: age(r.t, nowS, ctx) });
}

function drawPlot(svg, view, width, f, active) {
  const { readings, from, to, range } = view;
  const scale = voltScale(view.min, view.max);
  const base = HEIGHT - PAD.bottom;
  const x = (t) => PAD.left + ((t - from) / (to - from)) * (width - PAD.left - PAD.right);
  const y = (v) => base - ((v - scale.lo) / (scale.hi - scale.lo)) * (base - PAD.top);
  svg.setAttribute('viewBox', `0 0 ${width} ${HEIGHT}`);
  svg.setAttribute('width', width);
  svg.setAttribute('height', HEIGHT);
  const bands = s('g', { class: 'batt-offline' }, ...view.offline.map((o) => s('rect', {
    x: x(o.from), y: PAD.top, width: Math.max(3, x(o.to) - x(o.from)), height: base - PAD.top })));
  const grid = s('g', { class: 'stats-grid' });
  for (const v of scale.ticks) {
    grid.append(s('line', { x1: PAD.left, x2: width - PAD.right, y1: y(v), y2: y(v) }),
      s('text', { x: PAD.left - 6, y: y(v), class: 'stats-ytick', 'dominant-baseline': 'middle', 'text-anchor': 'end' },
        v === scale.hi ? `${f.axis(v)} V` : f.axis(v)));
  }
  const reboots = s('g', { class: 'batt-reboot' }, ...view.reboots.map((t) => s('line', { x1: x(t), x2: x(t), y1: PAD.top, y2: base })));
  // More readings than pixels: each 3 px of time is one bucket, its swing a band and its mean the line.
  const plotW = width - PAD.left - PAD.right;
  const size = ((to - from) / plotW) * 3;
  const dense = readings.length > plotW;
  const series = dense ? bucketed(view, size)
    : view.segments.map((seg) => seg.map((i) => ({ t: readings[i].t, lo: readings[i].v, hi: readings[i].v, mean: readings[i].v })));
  const path = (pts, key) => pts.map((p, k) => `${k ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p[key]).toFixed(1)}`).join('');
  const band = s('g', { class: 'batt-band' });
  const line = s('g', { class: 'batt-line' });
  for (const pts of series) {
    if (pts.length === 1) {
      line.append(s('circle', { cx: x(pts[0].t), cy: y(pts[0].mean), r: 2.5, class: 'batt-dot' }));
      continue;
    }
    if (dense) band.append(s('path', { d: `${path(pts, 'hi')}${path([...pts].reverse(), 'lo').replace(/^M/, 'L')}Z` }));
    line.append(s('path', { d: path(pts, 'mean') }));
  }
  const ticks = s('g', { class: 'stats-xticks' });
  let lastX = -Infinity;
  for (const t of timeTicks(range, from, to)) {
    const at = x(t);
    if (at - lastX < 44 || at > width - PAD.right - 12) continue;
    lastX = at;
    ticks.append(s('text', { x: at, y: HEIGHT - 6, 'text-anchor': 'middle' }, f.tick(range, t)));
  }
  const parts = [bands, grid, band, reboots, line, ticks];
  if (active != null && readings[active]) {
    const r = readings[active];
    parts.push(s('line', { class: 'batt-cross', x1: x(r.t), x2: x(r.t), y1: PAD.top, y2: base }),
      s('circle', { class: 'batt-marker', cx: x(r.t), cy: y(r.v), r: 4 }));
  }
  svg.replaceChildren(...parts);
  return { x, dense };
}

function tableOf(view, points, ctx, f, nowS) {
  const rows = points.filter((p) => p.arrival >= view.from && p.arrival <= view.to).reverse();
  return h('table', { class: 'stats-table' },
    h('caption', {}, ctx.t(`batt.chartTitle.${view.range}`)),
    h('thead', {}, h('tr', {}, ['time', 'age', 'battery', 'boot'].map((c) => h('th', { scope: 'col' }, ctx.t(`batt.col.${c}`))))),
    h('tbody', {}, rows.map((p) => h('tr', {},
      h('th', { scope: 'row' }, f.full(p.arrival)),
      h('td', {}, age(p.arrival, nowS, ctx)),
      h('td', {}, p.kind === 'O' ? ctx.t('batt.offline') : p.batteryMv ? f.v(p.batteryMv / 1000) : ctx.t('batt.noValue')),
      h('td', {}, p.kind === 'O' ? '' : String(p.boot))))));
}

export function batteryFigure(view, points, ctx, now = Date.now()) {
  const { t, lang, signal } = ctx;
  const f = formats(lang);
  const nowS = Math.floor(now / 1000);
  const summary = h('span', { class: 'stats-summary' }, summaryText(view, ctx, f, nowS));
  const caption = h('figcaption', {}, h('span', { class: 'stats-chart-title' }, t(`batt.chartTitle.${view.range}`)), summary);
  if (!view.readings.length) return h('figure', { class: 'stats-chart batt-chart' }, caption);
  const plotWrap = h('div', { class: 'stats-plot' });
  const readout = h('p', { class: 'stats-readout', 'aria-live': 'polite' });
  const svg = s('svg', { class: 'stats-svg', role: 'img', tabindex: 0, 'aria-label': t('batt.chartLabel') });
  plotWrap.append(svg);
  let active = null;
  let geometry = null;
  const width = () => Math.max(240, Math.floor(plotWrap.clientWidth || 320));
  const bandKey = h('span', { hidden: true }, h('span', { class: 'batt-key-band', 'aria-hidden': 'true' }), t('batt.keyBand'));
  const redraw = () => { geometry = drawPlot(svg, view, width(), f, active); bandKey.hidden = !geometry.dense; };
  const select = (i) => {
    active = i == null ? null : Math.max(0, Math.min(view.readings.length - 1, i));
    readout.textContent = active == null ? '' : readoutText(view.readings[active], ctx, f, nowS);
    redraw();
  };
  svg.addEventListener('pointermove', (e) => {
    const box = svg.getBoundingClientRect();
    const px = (e.clientX - box.left) * (width() / box.width);
    if (px < PAD.left || !geometry) { select(null); return; }
    const tAt = view.from + ((px - PAD.left) / (width() - PAD.left - PAD.right)) * (view.to - view.from);
    select(nearest(view.readings, tAt));
  }, { signal });
  svg.addEventListener('pointerleave', () => { if (document.activeElement !== svg) select(null); }, { signal });
  svg.addEventListener('blur', () => select(null), { signal });
  svg.addEventListener('focus', () => { if (active == null) select(view.readings.length - 1); }, { signal });
  svg.addEventListener('keydown', (e) => {
    const last = view.readings.length - 1;
    const page = Math.max(1, Math.round(view.readings.length / 20));
    const next = { ArrowLeft: (active ?? last) - 1, ArrowRight: (active ?? last) + 1, PageUp: (active ?? last) - page,
      PageDown: (active ?? last) + page, Home: 0, End: last }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    select(next);
  }, { signal });
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => redraw());
    ro.observe(plotWrap);
    signal?.addEventListener('abort', () => ro.disconnect(), { once: true });
  }
  const key = h('p', { class: 'batt-key' }, bandKey,
    view.reboots.length ? h('span', {}, h('span', { class: 'batt-key-reboot', 'aria-hidden': 'true' }), t('batt.keyReboot')) : null,
    view.offline.length ? h('span', {}, h('span', { class: 'batt-key-offline', 'aria-hidden': 'true' }), t('batt.keyOffline')) : null);
  // The table can hold thousands of rows: made when it is opened.
  const wrap = h('div', { class: 'stats-table-wrap', role: 'region', tabindex: 0, 'aria-label': t(`batt.chartTitle.${view.range}`) });
  const details = h('details', { class: 'stats-details' }, h('summary', {}, t('stats.table')), wrap);
  details.addEventListener('toggle', () => { if (details.open && !wrap.firstChild) wrap.append(tableOf(view, points, ctx, f, nowS)); }, { signal });
  queueMicrotask(redraw);
  return h('figure', { class: 'stats-chart batt-chart' }, caption, plotWrap, key, readout, details);
}

// What a fetch that did not go as asked says, in words; '' when it went well.
export function fetchNote(result, err, ctx) {
  if (err) {
    if (err.code === 'history-refused') return ctx.t('batt.serverNone');
    if (err.code === 'locked') return ctx.t('batt.locked');
    return ctx.t('batt.fetchFailed');
  }
  if (!result.complete) return ctx.t('batt.noAnswer');
  if (result.cut) return ctx.t('batt.cut');
  return '';
}

// The panel in `el`: what is kept is drawn at once in `range`; then, unlocked, the command server is
// asked once for what is newer and the chart drawn again. show(range) draws another range from what
// is kept, asking nothing. `svc` is the key's services (node-services.js).
export function batteryPanel(el, nodeId, ctx, { range = '7d', svc, locked = false, fetch = true, now = () => Date.now() } = {}) {
  useStatsStyles();
  const id = String(nodeId || '').toUpperCase();
  const note = h('p', { class: 'stats-note muted', role: 'status' });
  const slot = h('div', {});
  let key = null;
  const draw = async () => {
    if (!key) return;
    const points = await svc.stores.readings.list(key, Math.floor(now() / 1000) - RANGES[range]);
    if (ctx.signal?.aborted) return;
    slot.replaceChildren(batteryFigure(batteryView(points, { range, now: now() }), points, ctx, now()));
  };
  const ready = (async () => {
    const device = id.length === 64 ? null : await svc.stores.devices.get(id.slice(0, 8));
    key = id.length === 64 ? id : (device?.key || '').toUpperCase() || null;
    if (!key) { el.replaceChildren(h('p', { class: 'stats-note muted' }, ctx.t('batt.noKey'))); return; }
    el.replaceChildren(slot, note);
    await draw();
    if (!fetch) return;
    if (locked) { note.textContent = ctx.t('batt.locked'); return; }
    note.textContent = ctx.t('batt.asking');
    slot.classList.add('is-refreshing');
    let result = null;
    let err = null;
    try { result = await svc.jobs.readings({ key, signal: ctx.signal }); } catch (e) { err = e; }
    if (ctx.signal?.aborted) return;
    slot.classList.remove('is-refreshing');
    note.textContent = fetchNote(result, err, ctx);
    if (result?.added) await draw();
  })();
  return { ready, show: async (r) => { range = r; await draw(); } };
}

// The node page's sparkline: 7 days, what is kept here at once, then (unlocked) what is newer, asked
// at most every 15 minutes per node, since the page is drawn again whenever the node's data change.
// Same line, same volt axis as the chart above, so a battery that hardly moves looks flat.
export const SPARK = Object.freeze({ range: '7d', w: 160, h: 36, askEvery: 15 * 60000 });
const asked = new Map();   // node key -> when the command server was last asked

export function sparkPaths(view, { w, h: tall } = SPARK, pad = 3) {
  if (!view.readings.length) return { lines: [], dots: [] };
  const { lo, hi } = voltScale(view.min, view.max);
  const at = (i) => {
    const r = view.readings[i];
    return `${(pad + ((r.t - view.from) / (view.to - view.from)) * (w - 2 * pad)).toFixed(1)},${(pad + ((hi - r.v) / (hi - lo)) * (tall - 2 * pad)).toFixed(1)}`;
  };
  return { lines: view.segments.filter((seg) => seg.length > 1).map((seg) => seg.map(at).join(' ')),
    dots: [...new Set([...view.segments.filter((seg) => seg.length === 1).map((seg) => seg[0]), view.readings.length - 1])].map((i) => at(i).split(',')) };
}

// `el` is filled when there is something to draw, and left empty when not.
export async function batterySpark(el, device, ctx, { svc, locked = false, now = () => Date.now() }) {
  const key = (device.key || '').toUpperCase();
  if (!key) return;
  const f = formats(ctx.lang);
  const draw = async () => {
    const points = await svc.stores.readings.list(key, Math.floor(now() / 1000) - RANGES[SPARK.range]);
    if (ctx.signal?.aborted) return;
    const view = batteryView(points, { range: SPARK.range, now: now() });
    if (!view.latest) { el.replaceChildren(); return; }
    const { lines, dots } = sparkPaths(view);
    el.replaceChildren(
      s('svg', { class: 'batt-spark', viewBox: `0 0 ${SPARK.w} ${SPARK.h}`, width: SPARK.w, height: SPARK.h, 'aria-hidden': 'true', focusable: 'false' },
        ...lines.map((points_) => s('polyline', { points: points_, class: 'spark-line' })),
        ...dots.map(([cx, cy]) => s('circle', { cx, cy, r: 2, class: 'spark-dot' }))),
      h('span', { class: 'muted batt-spark-words' }, ctx.t('batt.spark', { min: f.v(view.min), max: f.v(view.max) })));
  };
  await draw();
  if (locked || now() - (asked.get(key) ?? -Infinity) < SPARK.askEvery) return;
  asked.set(key, now());
  try {
    const result = await svc.jobs.readings({ key, signal: ctx.signal });
    if (result.added) await draw();
  } catch { asked.delete(key); /* what is kept stays; the statistics page says why */ }
}
