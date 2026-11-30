// The demo command server's sealed history (W-65g): what a real one keeps per node (lib/protocol/
// history.js), made up for the demo's invented nodes over the last 90 days, sealed with the nodes'
// own keys exactly as their alive messages and announces are, and thinned by the server's tiers.
//
//   demoRecords(n, ownerKey, nowMs) -> [194-byte record], oldest first
//
// A node on Wi-Fi: an alive every 15 minutes (the last 7 days whole, the hour's first before that),
// a battery that rises by day and falls by night and drifts down over the weeks, two restarts, and
// one night offline (the will, then nothing, then a restart). DEMO-Tallbacken goes offline for
// good 31 hours ago, as its alive says. A node without Wi-Fi: an announce every 12 hours. A node on
// mains has no battery reading (byte 31 is 0), only its boots and uptime. Nothing random: the same
// node gives the same curve on every start, moved to now.
import * as mcc3 from '../protocol/mcc3.js';
import { KIND_ALIVE, KIND_ANNOUNCE, KIND_OFFLINE, TIERS, record, thin } from '../protocol/history.js';
import { keyFromSeed } from '../key/handle.js';
import { fromHex } from '../bytes.js';
import { unb64url } from '../protocol/text.js';
import { ANNOUNCE_VERSION, DEMO_REGION } from './world.js';

export const DEMO_HISTORY_DAYS = 90;
const DAY = 86400;
const UPLINK = 0x02;

// The battery at `t` (Unix seconds): the node's own level now, the sun by day, a little higher weeks ago.
export function demoBatteryMv(n, t, nowS) {
  if (!n.mv) return 0;
  const hour = ((t % DAY) / 3600 + 1) % 24;                 // local time, near enough: UTC+1
  const sun = Math.max(0, Math.sin(((hour - 7) / 12) * Math.PI));
  const daysAgo = (nowS - t) / DAY;
  const wobble = ((Math.floor(t / 3600) * 7919 + n.i * 104729) % 41) - 20;
  return Math.round(n.mv - 60 + 160 * sun + 3.2 * daysAgo + wobble);
}

// The restarts (Unix seconds, oldest first) and the night offline: { start, end }.
function events(n, nowS) {
  const reboots = [nowS - (61 - n.i) * DAY - 13 * 3600, nowS - (23 + n.i) * DAY - 4 * 3600];
  const gap = { start: nowS - (18 + n.i) * DAY - 2 * 3600, end: nowS - (18 + n.i) * DAY + 7 * 3600 };
  return { reboots: [...reboots, gap.end].sort((a, b) => a - b), gap };
}

export function demoRecords(n, ownerKey, nowMs) {
  const nowS = Math.floor(nowMs / 1000);
  const handle = keyFromSeed(fromHex(n.seedHex));
  const from = nowS - DEMO_HISTORY_DAYS * DAY;
  const { reboots, gap } = events(n, nowS);
  const stop = n.kind === 'offline' ? nowS - 31 * 3600 : nowS;
  const bootAt = (t) => reboots.filter((r) => r <= t).length;
  const bootNow = 40 + n.i;
  const startedAt = (t) => reboots.filter((r) => r <= t).pop() ?? nowS - (9 + n.i * 3) * DAY - DEMO_HISTORY_DAYS * DAY;
  const out = [];
  if (n.kind === 'mesh') {
    const secret = handle.sharedSecret(ownerKey);
    const key = mcc3.maliveKey(secret, n.key);
    for (let t = from + 3600 * (n.i % 12); t <= stop; t += 12 * 3600) {
      const boot = bootNow - reboots.length + bootAt(t);
      const uptime = t - startedAt(t);
      const body = mcc3.sealAnnounce(key, ownerKey, n.key, { boot, sequence: Math.floor(uptime / (12 * 3600)) + 1, uptime, clock: t,
        last_counter: 100 + n.i * 7, flags: 0, battery_mv: demoBatteryMv(n, t, nowS), version: ANNOUNCE_VERSION, name: n.name });
      out.push(record(t + 2, KIND_ANNOUNCE, mcc3.signAnnounce(handle, body)));
    }
    return out;
  }
  const keys = mcc3.nodeKeys(handle, ownerKey);
  const flags = UPLINK | (n.kind === 'relay' ? mcc3.ALIVE_FLAG_RELAY : 0);
  let offline = false;
  for (let t = from + 37 * (n.i + 1); t <= stop;) {
    const inGap = t >= gap.start && t < gap.end;
    if (inGap && !offline) { out.push(record(gap.start + 41, KIND_OFFLINE)); offline = true; }
    if (!inGap) {
      offline = false;
      const boot = bootNow - reboots.length + bootAt(t);
      const uptime = t - startedAt(t);
      const alive = mcc3.sealAlive(keys, { boot, sequence: Math.floor(uptime / 900), uptime, clock: t, last_counter: 100 + n.i * 7,
        interval: 900, flags, mesh: 1, fingerprint: ownerKey.slice(0, 8), via: 0, battery_mv: demoBatteryMv(n, t, nowS),
        version: n.fw, region: DEMO_REGION, name: n.name }, { nonce: nonceAt(n, t) });
      out.push(record(t, KIND_ALIVE, unb64url(alive)));
    }
    t += nowS - t > TIERS.keepAllSecs ? 3600 : 900;
  }
  if (n.kind === 'offline') out.push(record(stop + 60, KIND_OFFLINE));
  return thin(out, nowS);
}

// A nonce made from the node and the time: the same record on every start, never twice for one key.
function nonceAt(n, t) {
  const out = new Uint8Array(mcc3.NONCE_LEN);
  new DataView(out.buffer).setUint32(0, t, true);
  new DataView(out.buffer).setUint32(4, n.i, true);
  out[8] = 0x48;
  return out;
}
