// The debug report (operator 2026-12-19, planning/mccontrol/debug-report-plan-20261219.md): what the
// owner exports and sends when asking for help. Pure: it takes what the app keeps and gives plain
// JSON. Pseudonymous: a public key appears only as '#' + the first 8 bytes of SHA-256 of its 32
// bytes (the same node matches across reports; the key cannot be read back); any 64-hex run in free
// text is replaced the same way; values of sensitive settings show as '(hidden)'. Private and command
// keys never reach this module. Node names stay: they are public in every advert.
//
//   hashKey(hex)                       '#' + 16 hex, or null
//   scrubText(text)                    64-hex runs hashed, cut to 400 characters
//   scrubCommand(command)              a sensitive setting's value hidden
//   nodeFacts(rules, device, devices, now)   one node, with the relay rules' own verdicts
//   historyFacts(events, now)          the command history distilled
//   buildReport(parts)                 the whole report
import { sha256 } from '../../vendor/noble-hashes/sha2.js';
import { fromHex, toHex, utf8 } from '../bytes.js';
import { relayRefusal, noRelayWhy, relayCandidates, relaying } from '../jobs/relay.js';
import { resultKind } from '../store/index.js';

export const FORMAT = 'mccontrol-debug/1';
const HEX64 = /\b[0-9A-Fa-f]{64}\b/g;
// A setting whose value is the owner's secret or position: Wi-Fi, passwords, keys, the radio's place.
export const SENSITIVE = /(pwd|pass|ssid|secret|token|psk|prv|key|lat|lon|gps|position|guest)/i;
const HIDDEN = '(hidden)';

export function hashKey(hex) {
  const h = String(hex || '').trim();
  if (!/^[0-9A-Fa-f]{64}$/.test(h)) return null;
  return `#${toHex(sha256(fromHex(h)).subarray(0, 8))}`;
}

// A node's id in the report: its key's hash, or for a node kept by its first 8 hex only, a hash of
// those (marked 'n', so it is never mistaken for a key's).
export function nodeId(device) {
  return hashKey(device?.key) || (device?.node ? `#n${toHex(sha256(utf8(String(device.node).toUpperCase())).subarray(0, 6))}` : null);
}

export function scrubText(text, max = 400) {
  if (text === null || text === undefined) return null;
  const s = String(text).replace(HEX64, (m) => hashKey(m));
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// "set wifi.pwd hunter2" -> "set wifi.pwd (hidden)"; "get wifi.ssid" stays (its answer is hidden).
export function scrubCommand(command) {
  const c = String(command || '').trim();
  const m = /^(set\s+)(\S+)(\s+.*)?$/i.exec(c);
  if (m && m[3] && SENSITIVE.test(m[2])) return `${m[1]}${m[2]} ${HIDDEN}`;
  if (/^password\s/i.test(c)) return `password ${HIDDEN}`;
  return scrubText(c, 120);
}

// The answer to a read, unless the setting read is sensitive.
export function scrubReply(command, reply) {
  const name = String(command || '').replace(/^get\s+/i, '');
  if (SENSITIVE.test(name)) return reply === null || reply === undefined ? null : HIDDEN;
  return scrubText(reply, 200);
}

const ageS = (iso, now) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.round((now - t) / 1000) : null;
};

function aliveFacts(alive, now) {
  if (!alive) return null;
  const at = Date.parse(alive.at);
  const flags = Number.isInteger(alive.flags) ? alive.flags : null;
  return {
    state: alive.state ?? null,
    ageS: ageS(alive.at, now),
    intervalS: alive.interval ?? null,
    flags,
    uplink: flags === null ? null : Boolean(flags & 0x02),
    relayFlag: flags === null ? null : Boolean(flags & 0x10),
    relaying: relaying(alive),
    version: scrubText(alive.version, 80),
    region: alive.region ?? null,
    mesh: alive.mesh ?? null,
    // The node's clock against the time its alive was read: a wrong clock refuses commands (expired).
    clockOffsetS: Number.isFinite(at) && Number(alive.clock) > 0 ? Math.round(Number(alive.clock) - at / 1000) : null,
    batteryMv: alive.battery_mv ?? null,
    boot: alive.boot ?? null,
    sequence: alive.sequence ?? null,
  };
}

function heardFacts(heard, now) {
  if (!heard) return null;
  return {
    ageS: ageS(heard.at, now), by: hashKey(heard.by), byName: heard.byName || null, hops: heard.hops ?? null,
    snr: heard.snr ?? null, batteryMv: heard.batteryMv ?? null, version: scrubText(heard.version, 80),
  };
}

const safe = (fn) => { try { return fn(); } catch (err) { return `error: ${scrubText(err?.message || String(err), 120)}`; } };

export function nodeFacts(rules, device, devices = [], now = Date.now()) {
  const d = device || {};
  const ver = d.alive?.version || d.ver || null;
  const reads = {};
  for (const [command, r] of Object.entries(d.reads || {})) {
    reads[scrubCommand(command)] = { reply: scrubReply(command, r?.reply), ageS: ageS(r?.at, now), verified: r?.verified ?? null };
  }
  const relayHops = {};
  for (const [relay, x] of Object.entries(d.relayHears || {})) relayHops[nodeId({ node: relay, key: devices.find((o) => o.node === relay)?.key })] = { hears: x?.hears ?? null, snr: x?.snr ?? null, ageS: ageS(x?.at, now) };
  return {
    id: nodeId(d),
    name: d.name || null,
    ver: scrubText(ver, 80),
    storedVer: scrubText(d.ver, 80),
    meshOnly: safe(() => rules.deviceMeshOnly(d)),
    meshOnlySetByOwner: typeof d.meshOnly === 'boolean' ? d.meshOnly : null,
    canRelay: safe(() => rules.canRelay(ver)),
    speaksMesh: safe(() => rules.speaksMesh(ver)),
    hasWholeKey: Boolean(d.key),
    alive: aliveFacts(d.alive, now),
    heard: heardFacts(d.heard, now),
    catchers: Array.isArray(d.catchers) ? d.catchers.length : 0,
    lastHeardS: ageS(d.lastHeard, now),
    lastHeardMqttS: ageS(d.lastHeardMqtt, now),
    lastHeardMeshS: ageS(d.lastHeardMesh, now),
    lastSentS: ageS(d.lastSent, now),
    lastResult: d.lastResult ? { command: scrubCommand(d.lastResult.command), codeName: d.lastResult.codeName ?? null,
      ageS: ageS(d.lastResult.at, now), verified: d.lastResult.verified ?? null } : null,
    reads,
    road: d.road || null,
    relayChoice: d.relayChoice ? { relay: nodeId({ node: d.relayChoice.relay, key: devices.find((o) => o.node === d.relayChoice.relay)?.key }), route: d.relayChoice.route || null } : null,
    relayHears: relayHops,
    relayPaths: Object.keys(d.relayPaths || {}).length,
    relayMisses: Object.values(d.relayMisses || {}).reduce((a, b) => a + (Number(b) || 0), 0),
    fleet: d.fleet ? { batteryMv: d.fleet.batteryMv ?? null, firmware: scrubText(d.fleet.firmware, 80), seenS: ageS(d.fleet.seen, now) } : null,
    polled: d.polled ? { batteryMv: d.polled.batteryMv ?? null, ageS: ageS(d.polled.at, now) } : null,
    // The relay rules' own verdicts, as the screens use them: 'ok' or the reason's code.
    asRelay: safe(() => relayRefusal(rules, d, null, now)?.code ?? 'ok'),
    asTarget: safe(() => noRelayWhy(rules, devices, d, now)?.code ?? 'ok'),
    relayCandidates: safe(() => relayCandidates(rules, devices, d, now).length),
  };
}

const verbOf = (command) => {
  const words = String(command || '').trim().split(/\s+/);
  return (/^(get|set|clear)$/i.test(words[0]) ? words.slice(0, 2) : words.slice(0, 1)).join(' ').toLowerCase() || '?';
};

export function historyFacts(events = [], devices = [], now = Date.now(), recent = 40) {
  const byCommand = {};
  const byRoad = {};
  const keyOf = (node) => devices.find((d) => d.node === node)?.key;
  for (const e of events) {
    const kind = resultKind(e);
    if (kind === 'summary') continue;
    const verb = verbOf(e.command);
    const c = byCommand[verb] || (byCommand[verb] = { ok: 0, refused: {}, silent: 0, forged: 0, lastS: null });
    if (kind === 'ok') c.ok += 1;
    else if (kind === 'refused') c.refused[e.codeName || String(e.code)] = (c.refused[e.codeName || String(e.code)] || 0) + 1;
    else if (kind === 'silent') c.silent += 1;
    else if (kind === 'forged') c.forged += 1;
    const age = ageS(e.at, now);
    if (age !== null && (c.lastS === null || age < c.lastS)) c.lastS = age;
    const road = e.road || 'mqtt';
    const r = byRoad[road] || (byRoad[road] = { ok: 0, failed: 0, silent: 0, meanMs: null, n: 0 });
    if (kind === 'ok') r.ok += 1; else if (kind === 'silent') r.silent += 1; else r.failed += 1;
    if (Number.isFinite(e.tookMs) && kind !== 'silent') { r.meanMs = Math.round(((r.meanMs || 0) * r.n + e.tookMs) / (r.n + 1)); r.n += 1; }
  }
  for (const r of Object.values(byRoad)) delete r.n;
  const last = [...events].sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, recent).map((e) => ({
    ageS: ageS(e.at, now), node: e.node ? nodeId({ node: e.node, key: keyOf(e.node) }) : null, command: scrubCommand(e.command),
    road: e.road || 'mqtt', result: resultKind(e), codeName: e.codeName ?? null, tookMs: e.tookMs ?? null,
    advice: Array.isArray(e.advice) ? e.advice : [],
  }));
  return { total: events.length, byCommand, byRoad, recent: last };
}

// parts: { now, app, browser, storage, settings, key, status, devices, history, rules, log, controls }
export function buildReport(parts) {
  const now = parts.now ?? Date.now();
  const devices = parts.devices || [];
  return {
    format: FORMAT,
    generated: new Date(now).toISOString(),
    app: parts.app || null,
    browser: parts.browser || null,
    storage: parts.storage || null,
    settings: parts.settings || null,
    key: parts.key ? { id: hashKey(parts.key.publicKeyHex), autoLockMinutes: parts.key.autoLockMinutes ?? null,
      fingerprint: Boolean(parts.key.fingerprint), backupS: ageS(parts.key.backup?.at || parts.key.backup, now),
      persist: parts.key.persist ?? null, rekey: Boolean(parts.key.rekey) } : null,
    status: (parts.status || []).map((s) => ({ name: s.name ?? null, state: s.state ?? null, word: scrubText(s.word, 60) })),
    nodes: devices.map((d) => nodeFacts(parts.rules, d, devices, now)),
    history: historyFacts(parts.history || [], devices, now),
    ui: { decisions: parts.log?.decisions || {}, controls: parts.controls || [] },
    events: parts.log?.events || [],
  };
}
