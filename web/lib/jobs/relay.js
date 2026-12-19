// The relay road: a node of the owner's that is on MQTT (the relay) transmits a mesh request to
// another node (the target) and hands the answer back over MQTT (mccontrol-spec's
// docs/wire-format-mcc3.md, "A forward through a relay"). Here: which nodes can relay, the routes
// a relay can be asked for, what auto may pick, and the two replies read to help choose. No
// DOM, nothing sent.
//
//   route        what the relay sends                               on the wire
//   neighbour    once, with no hops; a 0xC2 target answers the      direct, path length 0, the
//                same way (the zero-hop flag)                        request's flags 0x02
//   path         along the path a result taught, kept per relay      direct, that path
//   flood        a flood in the relay's region home                  flood
//   flood-wide   a flood in the relay's default scope                flood-wide
//
// A flood costs every node in reach airtime and the relay admits one a minute at most, so it is the
// owner's word each time (`confirmed`), never auto's and never part of a send to several nodes.
//
// From lou-21 any Observer relays for anyone (a guest forward, within caps that keep its own
// owner's half of the budget), and the shared node store says which Observers caught a node's
// announce (`catchers` on the target, jobs.js): those are candidates too, the owner's own first,
// then the fewest hops (a zero-hop state packet is 0), then the best SNR. A relay that twice in a
// row brought no answer for this target is moved to the end of the list (demoted).
import { ALIVE_FLAG_RELAY, ROUTES, VIA } from '../protocol/mcc3.js';

export const RELAY_ROUTES = Object.freeze(['neighbour', 'path', 'flood', 'flood-wide']);
export const WIRE_ROUTE = Object.freeze({ neighbour: ROUTES.direct, path: ROUTES.direct, flood: ROUTES.flood, 'flood-wide': ROUTES['flood-wide'] });
export const isFlood = (route) => route === 'flood' || route === 'flood-wide';

// The relay judges `expiry <= its clock + 300`; half of that leaves room for a clock that is behind.
export const FORWARD_TTL_SECS = 150;
// The relay answers within 120 s; the rest is the way there and back.
export const RELAY_WAIT_SECS = 135;
// `neighbors` lists the 8 most recent adverts: a full list that lacks a node proves nothing.
export const NEIGHBOURS_SHOWN = 8;

const ALIVE_UPLINK = 0x02;

// An alive is fresh for two of the node's own intervals (it publishes every 15 min) and a minute.
function aliveFresh(alive, now) {
  const at = Date.parse(alive?.at);
  const every = Number(alive?.interval) > 0 ? Number(alive.interval) : 900;
  return Number.isFinite(at) && now - at <= (2 * every + 60) * 1000;
}

// Heard lately: its alive is fresh, or it answered a command over MQTT within the same time. The
// alive is read by the scan, which runs at most once an hour by itself (lib/discovery), so an
// Observer that answered `ver` a minute ago was "not heard" for half of every hour (a tester's two
// lou-22 Observers, 2026-12-19).
function heardLately(device, now) {
  const a = device?.alive;
  if (aliveFresh(a, now)) return true;
  return aliveFresh({ at: device?.lastHeardMqtt, interval: a?.interval }, now);
}

// Does the node say it relays? Its alive's flag, or its own OK to `set relay` since (jobs.js
// keeps that as `relay`); null when its alive is not ours or says neither.
export function relaying(alive) {
  if (!alive || alive.state === 'not-yours') return null;
  if (typeof alive.relay === 'boolean') return alive.relay;
  return Number.isInteger(alive.flags) ? Boolean(alive.flags & ALIVE_FLAG_RELAY) : null;
}

// Why `relay` cannot carry a command to `target` now ({ code, vars }), or null: it is the
// owner's (its alive opened), fresh, an Observer image of lou-20 or later, relaying, with its
// whole key, and not the target itself.
export function relayRefusal(rules, relay, target, now = Date.now()) {
  if (!relay) return { code: 'relayMissing', vars: {} };
  const vars = { name: relay.name || relay.node };
  if (target && relay.node === target.node) return { code: 'relaySelf', vars };
  const a = relay.alive;
  if (!relay.key || !a || a.state !== 'online' || !heardLately(relay, now)) return { code: 'relayNotHeard', vars };
  if (!(a.flags & ALIVE_UPLINK) || rules.canRelay(a.version || relay.ver) !== true) return { code: 'relayCannot', vars };
  if (relaying(a) !== true) return { code: 'relayOff', vars };
  return null;
}

// Two relays in a row with no answer for a target move that relay to the end of its list.
export const DEMOTE_AFTER = 2;

// The hops an announce travelled to its catcher: one by zero-hop state packet travelled none.
export const catcherHops = (c) => (c.via === VIA.zeroHop ? 0 : c.hops);

// Is `relayNode` demoted for `target`?
export const demoted = (target, relayNode) => (Number(target?.relayMisses?.[relayNode]) || 0) >= DEMOTE_AFTER;

// The catchers of `target`'s announces, one per Observer (its best report), the owner's own
// first, then the fewest hops, then the best SNR, then the newest; demoted ones last.
export function rankCatchers(target, devices = []) {
  const mine = new Set(devices.filter((d) => d.key).map((d) => d.key.toUpperCase()));
  const best = new Map();
  const better = (a, b) => catcherHops(a) - catcherHops(b) || b.snr - a.snr || a.list - b.list || Date.parse(b.at) - Date.parse(a.at);
  for (const c of target?.catchers || []) {
    if (!c?.key || c.key === target.key) continue;
    const old = best.get(c.key);
    if (!old || better(c, old) < 0) best.set(c.key, c);
  }
  const rows = [...best.values()].map((c) => ({ ...c, own: mine.has(c.key), demoted: demoted(target, c.node) }));
  return rows.sort((a, b) => Number(a.demoted) - Number(b.demoted) || Number(b.own) - Number(a.own) || better(a, b));
}

// The relays that can carry a command to `target` now, each with what is known of the way:
// [{ device, guest, catcher, demoted, hears: true | false | null, snr, heardAt, path: { pathLen, path, at } | null }].
// The owner's nodes as relayRefusal admits them, and (lou-21) the strangers' Observers that caught
// the target's announce, as guests: `device` is then { node, key, name, guest: true }, not a stored
// device. In order: the catchers by rankCatchers (the owner's own first); then the owner's other
// nodes, those known to hear the target first, the strongest signal at the top, then those with a
// path, then the unchecked, then those whose neighbour list lacked it; by name within each; demoted
// ones last.
export function relayCandidates(rules, devices, target, now = Date.now()) {
  const rank = (c) => (c.hears === true ? 0 : c.path ? 1 : c.hears === null ? 2 : 3);
  const signal = (c) => (c.hears === true && Number.isFinite(c.snr) ? c.snr : -Infinity);
  const caught = rankCatchers(target, devices);
  const order = new Map(caught.map((c, i) => [c.key, i]));
  const of = (device, catcher) => {
    const finding = target?.relayHears?.[device.node] || null;
    const direct = catcher && catcherHops(catcher) === 0;
    const hears = finding ? finding.hears : direct ? true : null;
    return { device, guest: Boolean(device.guest), catcher: catcher || null, demoted: demoted(target, device.node),
      hears, snr: Number.isFinite(finding?.snr) ? finding.snr : direct ? catcher.snr : null,
      heardAt: finding?.at || (direct ? catcher.at : null), path: target?.relayPaths?.[device.node] || null };
  };
  const own = devices.filter((d) => relayRefusal(rules, d, target, now) === null)
    .map((d) => of(d, caught.find((c) => c.key === String(d.key || '').toUpperCase())));
  const guests = caught.filter((c) => !c.own && c.node !== target?.node)
    .map((c) => of({ node: c.node, key: c.key, name: c.name || '', guest: true }, c));
  const group = (c) => (c.demoted ? 2 : c.catcher ? 0 : 1);
  return [...own, ...guests].sort((a, b) => group(a) - group(b)
    || (a.catcher && b.catcher ? order.get(a.catcher.key) - order.get(b.catcher.key) : 0)
    || rank(a) - rank(b) || signal(b) - signal(a)
    || String(a.device.name || a.device.node).localeCompare(String(b.device.name || b.device.node)));
}

// Why no relay can carry a command to `target` ({ code, vars }), or null when one can: the most
// telling reason among the owner's nodes (switched off, before not heard, before none that could).
export function noRelayWhy(rules, devices, target, now = Date.now()) {
  if (relayCandidates(rules, devices, target, now).length) return null;
  // Only a node that could relay has a reason worth saying: a mesh-only node never heard over MQTT
  // is not "a relay not heard".
  const could = (d) => rules.canRelay(d.alive?.version || d.ver) !== false && !rules.deviceMeshOnly(d);
  const why = devices.filter((d) => d.node !== target?.node && could(d)).map((d) => relayRefusal(rules, d, target, now));
  for (const code of ['relayOff', 'relayNotHeard']) {
    const hit = why.find((w) => w?.code === code);
    if (hit) return { code: `none.${code}`, vars: hit.vars };
  }
  return { code: 'none.relayCannot', vars: {} };
}

// The relay's misses for `target` after one send through `relayNode`: an answer clears them, a
// relay that heard none (or said nothing) adds one, a refusal (nothing was sent) leaves them.
export function relayMisses(target, relayNode, status) {
  const kept = { ...(target?.relayMisses || {}) };
  if (status === 'answered') delete kept[relayNode];
  else if (status === null || status === 'no-answer') kept[relayNode] = (Number(kept[relayNode]) || 0) + 1;
  return kept;
}

// What is kept of the way from a relay to a target after one send: { pathLen, path, at, fails?,
// next? } or null for none. A path that works is not thrown away for one a flood just taught: the
// new one waits as `next` until the kept one fails. A send along the kept path that got no answer
// twice running drops it, for the waiting one when there is one. `taught` is { pathLen, path } from
// the relay's result, or null.
export const PATH_FAILS = 2;
export function keptRelayPath(stored, { route, status, taught = null, at }) {
  const same = (a, b) => a && b && a.pathLen === b.pathLen && a.path === b.path;
  const fresh = taught ? { pathLen: taught.pathLen, path: taught.path, at } : null;
  if (route === 'path' && stored) {
    if (status === 'answered') return fresh || { pathLen: stored.pathLen, path: stored.path, at: stored.at };
    if (status !== 'no-answer') return stored;                      // nothing was sent: no evidence
    const fails = (stored.fails || 0) + 1;
    if (fails < PATH_FAILS) return { ...stored, fails };
    return stored.next || null;
  }
  if (!fresh) return stored || null;
  if (!stored || same(stored, fresh)) return fresh;
  return { ...stored, next: fresh };
}

// The routes to offer through one candidate, the cheapest first.
// A relay's neighbour list holds only what it heard an advert from since it started, so a list
// without the target proves nothing (absence of evidence): the zero-hop route stays, last.
// A catcher that heard the announce over hops is not likely to reach the node with none either.
export const routesFor = (candidate) => (candidate.hears === false || (candidate.hears !== true && candidate.catcher && catcherHops(candidate.catcher) > 0)
  ? [candidate.path ? 'path' : null, 'flood', 'flood-wide', 'neighbour']
  : ['neighbour', candidate.path ? 'path' : null, 'flood', 'flood-wide']).filter(Boolean);

// What auto may take: a relay known to hear the target directly, else one with a stored path;
// { relay, route } or null. Never a flood, never a guess, and never a demoted relay.
export function autoRelay(rules, devices, target, now = Date.now()) {
  const all = relayCandidates(rules, devices, target, now).filter((c) => !c.demoted);
  const near = all.find((c) => c.hears === true);
  if (near) return { relay: near.device, route: 'neighbour' };
  const known = all.find((c) => c.path);
  return known ? { relay: known.device, route: 'path' } : null;
}

// One `neighbors` reply -> [{ prefix, secsAgo, snr }]; [] for "-none-" or anything else. A line
// is "<8 hex of the key>:<seconds since>:<SNR x 4>" (simple_repeater MyMesh::formatNeighborsReply).
export function parseNeighbors(reply) {
  const out = [];
  for (const line of String(reply || '').replace(/^>\s*/, '').split(/[\n,]+/)) {
    const m = line.trim().match(/^([0-9A-Fa-f]{8}):(-?\d+):(-?\d+)$/);
    if (m) out.push({ prefix: m[1].toUpperCase(), secsAgo: Number(m[2]), snr: Number(m[3]) / 4 });
  }
  return out;
}

// Does a relay's `neighbors` reply name the target? { hears: true, snr } when its key prefix is
// there; { hears: false } when the list is whole (shorter than the firmware shows, or "-none-")
// and lacks it; null when the reply is not such a list, or is full: the target may have been
// pushed out of it.
export function hearsTarget(reply, targetKey) {
  const text = String(reply || '').replace(/^>\s*/, '').trim();
  const rows = parseNeighbors(text);
  const prefix = String(targetKey || '').slice(0, 8).toUpperCase();
  if (!/^[0-9A-F]{8}$/.test(prefix)) return null;
  const hit = rows.find((r) => r.prefix === prefix);
  if (hit) return { hears: true, snr: hit.snr };
  const lines = text.split(/[\n,]+/).map((l) => l.trim()).filter(Boolean);
  const whole = text === '-none-' || (rows.length > 0 && rows.length === lines.length && rows.length < NEIGHBOURS_SHOWN);
  return whole ? { hears: false, snr: null } : null;
}

// `get relay`: { on: true, phase, left, floods } from "> own, forwarded 3, answered 2, refused 0,
// burst, 39.9 s airtime left, floods today 1 of 100" (left in seconds of airtime, floods sent today),
// { on: false } from "> off", null for anything else.
export function parseRelayState(reply) {
  const text = String(reply || '').replace(/^>\s*/, '').trim();
  if (/^off\b/i.test(text)) return { on: false };
  if (!/^own\b/i.test(text)) return null;
  const m = text.match(/\b(idle|burst|cooldown),\s*(\d+(?:\.\d+)?)\s*s\s+airtime\s+left,\s*floods\s+today\s+(\d+)\s+of\s+\d+/i);
  return m ? { on: true, phase: m[1].toLowerCase(), left: Number(m[2]), floods: Number(m[3]) }
    : { on: true, phase: null, left: null, floods: null };
}

// "direct, N hops" of a stored path: the hash count of MeshCore's path length byte.
export const pathHops = (stored) => (stored ? stored.pathLen & 63 : null);
