// The battery chart's arithmetic (W-65h), from a node's readings (the command server's sealed
// history, opened: lib/jobs/history.js). No DOM.
//
//   batteryView(points, { range, now })  ->
//     { range, from, to, readings: [{ t, v, kind, boot }], segments: [[index]], offline: [{ from, to }],
//       reboots: [t], latest: { t, v } | null, min, max, count, noBattery }
//
// Times are Unix seconds, volts are volts. A line is broken where two readings are further apart
// than three times the usual step (at least an hour), or where the node went offline between them.
// A restart is where the boot counter rises, placed at the arrival less the uptime when that falls
// after the reading before it. An offline span runs from the will to the next point heard.
export const RANGES = Object.freeze({ '24h': 86400, '7d': 7 * 86400, '90d': 90 * 86400, '1y': 365 * 86400 });

const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

export function batteryView(points, { range = '7d', now = Date.now() } = {}) {
  const to = Math.floor(now / 1000);
  const from = to - RANGES[range];
  const all = [...points].sort((a, b) => a.arrival - b.arrival);
  const heard = all.filter((p) => p.kind !== 'O');
  const inView = all.filter((p) => p.arrival >= from && p.arrival <= to);
  const readings = inView.filter((p) => p.kind !== 'O' && p.batteryMv)
    .map((p) => ({ t: p.arrival, v: p.batteryMv / 1000, kind: p.kind, boot: p.boot }));

  const offline = [];
  for (const o of all.filter((p) => p.kind === 'O')) {
    const next = heard.find((p) => p.arrival > o.arrival);
    const end = next ? next.arrival : to;
    if (end >= from && o.arrival <= to) offline.push({ from: Math.max(o.arrival, from), to: Math.min(end, to) });
  }

  const reboots = [];
  for (let i = 1; i < heard.length; i += 1) {
    const [a, b] = [heard[i - 1], heard[i]];
    if (!(b.boot > a.boot)) continue;
    const at = Number.isFinite(b.uptime) && b.arrival - b.uptime > a.arrival ? b.arrival - b.uptime : b.arrival;
    if (at >= from && at <= to) reboots.push(at);
  }

  const step = median(readings.slice(1).map((r, i) => r.t - readings[i].t));
  const gap = Math.max(3 * step, 3600);
  const segments = [];
  readings.forEach((r, i) => {
    const prev = readings[i - 1];
    const broken = !prev || r.t - prev.t > gap || offline.some((o) => o.from >= prev.t && o.from < r.t);
    if (broken) segments.push([]);
    segments[segments.length - 1].push(i);
  });

  const vs = readings.map((r) => r.v);
  const last = readings[readings.length - 1];
  return {
    range, from, to, readings, segments, offline, reboots,
    latest: last ? { t: last.t, v: last.v } : null,
    min: vs.length ? Math.min(...vs) : null, max: vs.length ? Math.max(...vs) : null,
    count: readings.length, heard: inView.filter((p) => p.kind !== 'O').length,
    noBattery: !readings.length && inView.some((p) => p.kind !== 'O'),
  };
}

// Too many readings for the width: each segment folded into buckets of `size` seconds (by time, from
// the range's start), [{ t (the bucket's middle, or its one reading's time), lo, hi, mean }] per
// segment, so the chart draws the day's swing as a band and its mean as the line.
export function bucketed(view, size) {
  return view.segments.map((seg) => {
    const out = [];
    for (const i of seg) {
      const r = view.readings[i];
      const b = Math.floor((r.t - view.from) / size);
      let last = out[out.length - 1];
      if (!last || last.b !== b) out.push(last = { b, ts: [], vs: [] });
      last.ts.push(r.t);
      last.vs.push(r.v);
    }
    return out.map(({ b, ts, vs }) => ({ t: ts.length === 1 ? ts[0] : view.from + (b + 0.5) * size, lo: Math.min(...vs), hi: Math.max(...vs),
      mean: vs.reduce((a, v) => a + v, 0) / vs.length }));
  });
}

// The volt axis: a top and bottom on a round step, three to six lines, at least 0.2 V tall.
export function voltScale(min, max) {
  let lo = Math.floor((min - 0.05) * 10) / 10;
  let hi = Math.ceil((max + 0.05) * 10) / 10;
  if (hi - lo < 0.2) { lo = Math.round((lo - 0.1) * 10) / 10; hi = Math.round((hi + 0.1) * 10) / 10; }
  const span = hi - lo;
  const step = [0.1, 0.2, 0.25, 0.5, 1].find((s) => span / s <= 5) || 1;
  lo = Math.floor(lo / step + 1e-9) * step;
  hi = Math.ceil(hi / step - 1e-9) * step;
  const ticks = [];
  for (let v = lo; v <= hi + 1e-9; v += step) ticks.push(Math.round(v * 100) / 100);
  return { lo: ticks[0], hi: ticks[ticks.length - 1], step, ticks };
}

// The reading nearest to time `t` (the crosshair snaps to it), or -1.
export function nearest(readings, t) {
  let lo = 0;
  let hi = readings.length - 1;
  if (hi < 0) return -1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (readings[mid].t < t) lo = mid + 1; else hi = mid;
  }
  return lo > 0 && t - readings[lo - 1].t < readings[lo].t - t ? lo - 1 : lo;
}
