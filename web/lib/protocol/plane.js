// mcc3 on the broker: a sealed command to one node, its sealed result, and the alive scan. A port
// of mccontrol-cli's mccontrol/plane.py (b52384b).
//
// The plane of lou-20 and later (IATA-2), keyed by the node alone and sealed to the owner. No
// IATA, no region, no broadcast: a command goes to `mcc/cmd/<KEY>` of one node, its result comes
// back on `mcc/r/<RID>`, a reply topic named only inside the sealed command, and the owner finds
// its nodes by opening the retained `mcc/alive/<KEY>` messages.
//
// The command key signs and seals; it never touches the broker. The broker login is a throwaway
// key drawn once per session (this page, until newSession()), as is the RID, so the broker sees
// neither the owner nor which session is whose. The broker takes `mcc/cmd` on its TLS listeners
// only, which the page's wss:// is; a plain ws:// test broker is refused here.
//
// `connect` replaces createMqttClient (tests pass a fake broker). Nothing here is sent without a
// call to sendMcc3 or forwardMcc3, or a write of the owner's book (withBook, writeBook), which goes
// to the command server only, never on the air; scanAlive and readBook only subscribe and read, and
// fetchHistory publishes only a request to the command server (mcc/hist/<RID>), never on the air.
import { throwawayKey } from '../key/handle.js';
import { makeResult } from './results.js';
import { DEFAULT_TTL_SECS, NODE_HEX_LEN } from './constants.js';
import { brokerUrl, waitFor } from './transport.js';
import { createMqttClient } from './mqtt-client.js';
import { SUBACK_FAILURE } from './mqtt-codec.js';
import { makeToken, username as tokenUsername } from './token.js';
import {
  ALIVE_FILTER, NODE_FILTER, Mcc3Error, Refused, TOPIC_ROOT, announceIsFor, announceSignatureOk, commandTopic, deriveKeys,
  guestKeys, maliveKey, newRid, nodeEntryKey, nodeFromTopic, openAlive, openAnnounceBody, openForwardResult, openNodeEntry,
  openResult, replyTopic, sealCommand, sealForward, sealGuestForward,
} from './mcc3.js';
import { fromHex, toHex } from '../bytes.js';
import { nodeKey } from './topics.js';
import { WAIT_RETAINED_SECS, openBook, topic as bookTopic } from './book.js';
import {
  HistoryError, KIND_ALIVE, KIND_ANNOUNCE, KIND_OFFLINE, MAX_KEYS, decodeChunk, encodeRequest, parseRecord,
  replyTopic as historyReplyTopic, requestTopic as historyRequestTopic,
} from './history.js';

const nowSecs = () => Math.floor(Date.now() / 1000);

let current = null;

// { handle, rid }: the throwaway broker login and the reply id, drawn once per page session.
export function session() {
  if (!current) current = Object.freeze({ handle: throwawayKey(), rid: newRid() });
  return current;
}

// Forget the session: the next connection draws a new login key and RID.
export function newSession() {
  current?.handle.forget();
  current = null;
}

// A token login with the throwaway key, never a configured username (the broker gives a
// password-file login nothing under mcc/), and never a plain listener.
function connectPlane(config, { connect = createMqttClient, onMessage, timeoutMs = 10000, now = nowSecs() } = {}) {
  if (config.insecure) throw new Mcc3Error('the mcc/ plane takes commands on the broker\'s TLS listeners only (wss://)');
  const { handle } = session();
  const client = connect({
    url: brokerUrl(config), username: tokenUsername(handle), password: makeToken(handle, config.broker, { now }),
    onMessage, connectTimeoutMs: timeoutMs,
  });
  return client.connect().then(() => client);
}

// Seal `command` for the node with `nodeKeyHex`, publish it on `mcc/cmd/<KEY>` and wait for its
// sealed result on this session's RID. `keys` are the node's (ownerKeys, or from the cached S).
// Resolves to { topic, payload, result } -- result null is silence. A result opens only under
// K_cmd, which only the node and the owner hold, so one that opens is the node's own (verified).
export async function sendMcc3({
  config, handle, keys, nodeKeyHex, command, counter, waitSecs = 20, ttl, progress, signal, connect, now = nowSecs(),
}) {
  const key = nodeKey(nodeKeyHex || '');
  if (!key) throw new Mcc3Error('mcc3 needs the node\'s whole public key (64 hex)');
  const node = key.slice(0, NODE_HEX_LEN);
  const { rid } = session();
  const expiry = now + (ttl || config.ttl_secs || DEFAULT_TTL_SECS);
  const payload = sealCommand(handle, key, counter, expiry, rid, command, { keys });
  const topic = commandTopic(key);
  const reply = replyTopic(rid);
  let result = null;
  const onMessage = (msgTopic, bytes) => {
    if (msgTopic !== reply) return;
    let r;
    try { r = openResult(keys, bytes); } catch { return; }      // another node's answer on this RID, or altered
    if (r.counter !== counter) return;
    result = Object.freeze({ ...makeResult(node, counter, r.code, r.command || command, r.reply, true), clock: r.clock || null });
  };
  const client = await connectPlane(config, { connect, onMessage, now });
  try {
    await client.subscribe([{ topic: reply, qos: 1 }]);
    await client.publish(topic, payload, { qos: 1 });
    await waitFor(waitSecs, () => result !== null, () => (result ? [node] : []), progress, { signal });
  } finally {
    await client.close();
  }
  return { topic, payload, result };
}

// -- a command that restarts the node (W-73, W-74) ---------------------------------------------

// How long to watch for the node to come back, in seconds. A reboot takes well under a minute;
// `ota update` reboots into update mode, downloads and reboots again (~1 min offline, more on a slow link).
export const RESTART_WAIT_SECS = Object.freeze({ reboot: 180, clkreboot: 180, 'ota update': 600 });
export const RETAINED_WAIT_MS = 2000;        // the retained alive comes right after the subscription, or not at all
export const UPTIME_SLACK_SECS = 30;         // with no alive before, a new one counts when its uptime fits the wait
const UPDATE_STARTS = /^>?\s*(Updating to |Beginning update)/;

const folded = (command) => String(command || '').toLowerCase().split(/\s+/).filter(Boolean).join(' ');

// Seconds to watch for the node's boot alive after `command`, or null for one that does not restart it.
export const restartWaitSecs = (command) => RESTART_WAIT_SECS[folded(command)] ?? null;

// Does the node restart after this answer? Not after a refusal, nor after an `ota update` that said
// anything but that it is updating (up to date, an error). Silence: perhaps.
export function restarts(command, result) {
  if (!result) return true;
  if (!result.ok) return false;
  if (folded(command) === 'ota update') return UPDATE_STARTS.test(result.reply || '');
  return true;
}

// The build an `ota update` answer names: "Updating to v1.19.0-lou-23 (c435adc): ..." gives
// "v1.19.0-lou-23 (c435adc)"; null when it names none.
export function updateTarget(reply) {
  const m = /^>?\s*Updating to (.+?): rebooting/.exec(reply || '');
  return m ? m[1].trim() : null;
}

// Does a `ver` answer show the build `target` names? Its short hash (the part in brackets, or all
// of it when that is a bare hash) found in the answer, or failing a hash its version.
export function runsBuild(target, verReply) {
  const t = String(target || '').trim();
  const ver = String(verReply || '').toLowerCase();
  if (!t || !ver) return false;
  const m = /^(.*?)\s*\(([0-9a-fA-F]{6,40})\)$/.exec(t);
  const bare = /^[0-9a-fA-F]{6,40}$/.test(t);
  const [version, hashed] = m ? [m[1], m[2].toLowerCase()] : bare ? ['', t.toLowerCase()] : [t, ''];
  if (hashed) return (ver.match(/[0-9a-f]{6,40}/g) || []).some((x) => x.startsWith(hashed) || hashed.startsWith(x));
  return Boolean(version) && ver.includes(version.toLowerCase());
}

// sendMcc3 for a command that restarts the node, then watch its alive until it is back: on one
// connection the node's own `mcc/alive/<KEY>` is read first (the retained one is the alive before),
// the command published, and its answer and the alive watched together. The node is back when an
// alive that opens under our key has a higher boot counter than the one before (`before`, the
// device's kept alive, when the retained one did not come); with no alive before at all, when its
// uptime fits inside the wait. The node often restarts before it answers, so silence is no failure.
// `secrets` as openAliveWith's. `clock` (ms) and `sleep(ms)` are the tests' to replace.
//
// Resolves to { topic, payload, result, watch: { state, afterSecs, waitedSecs, fields, gone } }:
// state 'back', 'notBack' (nothing within `waitSecs`), 'noRestart' (a refusal, or an `ota update`
// that did not start) or 'stopped' (cancelled). `gone`: the will (an empty alive) was seen.
export async function sendRestartMcc3({
  config, handle, keys, secrets, nodeKeyHex, command, counter, before = null, waitSecs = null, ttl, progress, signal, connect,
  now = nowSecs(), clock = () => performance.now(), sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }),
}) {
  const key = nodeKey(nodeKeyHex || '');
  if (!key) throw new Mcc3Error('mcc3 needs the node\'s whole public key (64 hex)');
  const total = waitSecs ?? restartWaitSecs(command) ?? RESTART_WAIT_SECS.reboot;
  const node = key.slice(0, NODE_HEX_LEN);
  const { rid } = session();
  const payload = sealCommand(handle, key, counter, now + (ttl || config.ttl_secs || DEFAULT_TTL_SECS), rid, command, { keys });
  const topic = commandTopic(key);
  const reply = replyTopic(rid);
  const aliveTopic = `${TOPIC_ROOT}alive/${key}`;
  let result = null;
  let alives = [];
  const onMessage = (msgTopic, bytes) => {
    if (msgTopic === aliveTopic) { alives.push(openAliveWith(handle, secrets, key, bytes)); return; }
    if (msgTopic !== reply) return;
    let r;
    try { r = openResult(keys, bytes); } catch { return; }
    if (r.counter !== counter) return;
    result = Object.freeze({ ...makeResult(node, counter, r.code, r.command || command, r.reply, true), clock: r.clock || null });
  };
  const watch = { state: 'notBack', afterSecs: null, waitedSecs: 0, fields: null, gone: false };
  const client = await connectPlane(config, { connect, onMessage, now });
  try {
    await client.subscribe([{ topic: aliveTopic, qos: 1 }]);
    let start = clock();
    while (!alives.length && clock() - start < RETAINED_WAIT_MS && !signal?.aborted) await sleep(100);
    const first = alives[0] || null;
    alives = [];
    const base = first?.[0] === 'ours' ? first[1] : (Number.isFinite(before?.boot) ? before : null);
    await client.subscribe([{ topic: reply, qos: 1 }]);
    await client.publish(topic, payload, { qos: 1 });
    start = clock();
    for (;;) {
      const elapsed = (clock() - start) / 1000;
      const came = alives;
      alives = [];
      for (const [state, fields] of came) {
        if (state === 'empty') watch.gone = true;
        else if (state === 'ours' && (base ? fields.boot > base.boot : fields.uptime <= elapsed + UPTIME_SLACK_SECS)) {
          Object.assign(watch, { state: 'back', afterSecs: Math.round(elapsed), fields });
        }
      }
      if (watch.state === 'back') break;
      if (result && !restarts(command, result)) { watch.state = 'noRestart'; break; }
      if (progress?.(Math.min(elapsed, total), total, result ? [node] : []) || signal?.aborted) { watch.state = 'stopped'; break; }
      if (elapsed >= total) break;
      await sleep(Math.min(200, Math.max(0, (total - elapsed) * 1000)));
    }
    watch.waitedSecs = Math.round((clock() - start) / 1000);
  } finally {
    await client.close();
  }
  return { topic, payload, result, watch };
}

// Have the relay with `relayKeyHex` transmit `body` (a mesh request from its sub-type byte on) to
// the target by `route` (0 direct along `path`, 1 flood, 2 flood-wide), and wait for its sealed
// result on this session's RID. `keys` are the RELAY's: a result opens only under its K_fwd, and
// the one awaited echoes `counter`. Resolves to { topic, payload, result } -- result (mcc3.js's
// openForwardResult) null is a relay that said nothing: older firmware, offline, or not ours.
//
// With `guestKeyHex` (the guest key, handle.guest(), not the command key) the relay is a stranger's (lou-21): the
// forward is a guest forward (kind 'G') and `keys` are guestKeys(S, relay key), K_gfwd.
export async function forwardMcc3({
  config, keys, relayKeyHex, targetKeyHex, counter, route, body, pathLen = 0, path = new Uint8Array(0),
  waitSecs = 135, ttl = 150, progress, signal, connect, now = nowSecs(), guestKeyHex = null,
}) {
  const key = nodeKey(relayKeyHex || '');
  if (!key) throw new Mcc3Error('a relay is named by its whole public key (64 hex)');
  const { rid } = session();
  const payload = guestKeyHex
    ? sealGuestForward(keys, guestKeyHex, key, counter, now + ttl, rid, targetKeyHex, route, body, { pathLen, path })
    : sealForward(keys, key, counter, now + ttl, rid, targetKeyHex, route, body, { pathLen, path });
  const topic = commandTopic(key);
  const reply = replyTopic(rid);
  let result = null;
  let replay = null;
  const onMessage = (msgTopic, bytes) => {
    if (msgTopic !== reply) return;
    let r;
    try { r = openForwardResult(keys, bytes); } catch { return; }      // a command's result, another relay's, or altered
    if (r.counter !== counter) return;
    if (r.name === 'replay') replay = r;      // MQTT can deliver it twice: the first copy's answer may still come
    else result = r;
  };
  const client = await connectPlane(config, { connect, onMessage, now });
  try {
    await client.subscribe([{ topic: reply, qos: 1 }]);
    await client.publish(topic, payload, { qos: 1 });
    await waitFor(waitSecs, () => result !== null, () => (result ? [key.slice(0, NODE_HEX_LEN)] : []), progress, { signal });
  } finally {
    await client.close();
  }
  return { topic, payload, result: result ?? replay };
}

// -- alive -------------------------------------------------------------------------------------

// [state, fields] for one alive message: ['ours', fields] when it opens under our command key,
// ['empty', null] for the will (the node went offline), ['foreign', null] when it does not open
// (another owner's node, or altered). `secrets` maps node KEY to S hex and gains the S of a key
// not seen before (one X25519); every later open is one AEAD.
export function openAliveWith(handle, secrets, key, payload) {
  if (!payload || !payload.length) return ['empty', null];
  let s = secrets[key];
  if (!s) s = secrets[key] = toHex(handle.sharedSecret(key), true);
  try {
    return ['ours', openAlive(deriveKeys(fromHex(s), key), payload)];
  } catch (e) {
    if (e instanceof Refused) return ['foreign', null];
    throw e;
  }
}

// One node's retained alive, on its exact `mcc/alive/<KEY>` (W-75): [state, fields] as
// openAliveWith's, or null when the broker holds none. Reads only: nothing is published.
export async function retainedAlive({
  config, handle, secrets, key, connect, signal, waitMs = RETAINED_WAIT_MS,
  clock = () => performance.now(), sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }),
}) {
  const k = nodeKey(key || '');
  if (!k) throw new Mcc3Error('mcc3 needs the node\'s whole public key (64 hex)');
  const aliveTopic = `${TOPIC_ROOT}alive/${k}`;
  let got = null;
  const onMessage = (msgTopic, bytes) => { if (msgTopic === aliveTopic && got === null) got = bytes; };
  const client = await connectPlane(config, { connect, onMessage });
  try {
    await client.subscribe([{ topic: aliveTopic, qos: 1 }]);
    const start = clock();
    while (got === null && clock() - start < waitMs && !signal?.aborted) await sleep(100);
  } finally {
    await client.close();
  }
  return got === null ? null : openAliveWith(handle, secrets, k, got);
}

// Does an alive with `fields` replace one with `than`? A higher (boot, sequence) wins; anything
// lower is stale, a replay by the broker.
export function newer(fields, than) {
  if (!than) return true;
  const b = than.boot ?? -1;
  const q = than.sequence ?? -1;
  return fields.boot > b || (fields.boot === b && fields.sequence > q);
}

// K_gfwd for a guest forward through the stranger's relay `relayKey`; `handle` is the guest key's.
export function guestKeysWith(handle, secrets, relayKey) {
  if (!secrets[relayKey]) secrets[relayKey] = toHex(handle.sharedSecret(relayKey), true);
  return guestKeys(fromHex(secrets[relayKey]), relayKey);
}

// One entry of the shared node store (`mcc/node/<KEY>`, lou-21), checked in the note's order:
// the owner tag with this command key (one SHA-256; nearly every entry stops here), the node's
// signature, then the seal with K_malive. Resolves to { ...announce fields, node_key, report,
// catchers } or null: another owner's entry, a forged or altered one, never shows as a node.
// `secrets` as openAliveWith's; `topicKey` the KEY of the topic, which must be the node's.
export function openNodeWith(handle, secrets, topicKey, payload) {
  let entry;
  try { entry = openNodeEntry(payload); } catch { return null; }
  if (entry.node_key !== topicKey) return null;
  if (!announceIsFor(handle.publicKeyHex, entry.announce) || !announceSignatureOk(entry.announce)) return null;
  const node = entry.node_key;
  if (!secrets[node]) secrets[node] = toHex(handle.sharedSecret(node), true);
  try {
    const fields = openAnnounceBody(maliveKey(fromHex(secrets[node]), node), handle.publicKeyHex, entry.announce);
    return { ...fields, report: entry.report, catchers: entry.catchers };
  } catch (e) {
    if (e instanceof Refused || e instanceof Mcc3Error) return null;
    throw e;
  }
}

const yieldNow = () => new Promise((r) => { setTimeout(r, 0); });

// Subscribe `mcc/alive/+` and read the retained snapshot (and any live update) for `waitSecs`.
// Resolves to { KEY: { state, fields, at } }, the newest per node. Reads only: nothing is
// published. The first sight of a key costs an X25519 (~1 ms); messages are opened in slices of
// `sliceMs` with a yield between, so a scan of thousands of keys leaves the page responsive.
//
// With `nodes` (a Map), the shared node store `mcc/node/+` is read on the same connection and the
// map gains node KEY -> payload, unopened: the caller tries them (openNodeWith). A command server
// that does not keep the store refuses that one filter; nothing is found there then, and nothing
// else changes.
export async function scanAlive({
  config, handle, secrets, waitSecs = 10, progress, signal, connect, now = () => Date.now(), sliceMs = 15, nodes = null,
}) {
  const seen = {};
  const queue = [];
  let refused = false;
  const onMessage = (topic, bytes) => {
    const entry = nodes ? nodeEntryKey(topic) : null;
    if (entry) {
      if (bytes?.length) nodes.set(entry, bytes); else nodes.delete(entry);   // emptied
      return;
    }
    if (!topic.startsWith(`${TOPIC_ROOT}alive/`)) return;
    const key = nodeFromTopic(topic);
    if (key) queue.push([key, bytes]);
  };
  async function drain() {
    let start = performance.now();
    while (queue.length) {
      const [key, bytes] = queue.shift();
      const [state, fields] = openAliveWith(handle, secrets, key, bytes);
      const old = seen[key];
      if (!(state === 'ours' && old?.state === 'ours' && !newer(fields, old.fields))) seen[key] = { state, fields, at: now() };
      if (performance.now() - start > sliceMs) { await yieldNow(); start = performance.now(); }
    }
  }
  const client = await connectPlane(config, { connect, onMessage });
  try {
    const granted = await client.subscribe([{ topic: ALIVE_FILTER, qos: 1 }, ...(nodes ? [{ topic: NODE_FILTER, qos: 1 }] : [])]);
    if (granted?.[0] === SUBACK_FAILURE) refused = true;
    if (!refused) {
      const ours = () => Object.keys(seen).filter((k) => seen[k].state === 'ours');
      const started = now();
      while (!(signal?.aborted)) {
        await drain();
        const elapsed = (now() - started) / 1000;
        if (progress?.(Math.min(elapsed, waitSecs), waitSecs, ours()) || elapsed >= waitSecs) break;
        await waitFor(Math.min(0.2, waitSecs - elapsed), () => queue.length > 0, () => [], null, { signal });
      }
      await drain();
    }
  } finally {
    await client.close();
  }
  if (refused) throw new Error(`${config.broker} refused the subscription to ${ALIVE_FILTER}`);
  return seen;
}

// -- the owner's node book (W-42) --------------------------------------------------------------

// The command server does not keep books (it refused the subscription): nothing is written then.
export class BookRefused extends Error {
  constructor(message) { super(message); this.name = 'BookRefused'; this.code = 'book-refused'; }
}

// One connection to the owner's book on the exact `mcc/book/<ID>`, never `mcc/book/+`: the ID is
// the book's secret, since the broker cannot refuse an overwrite or an empty publish from any login.
// `work({ read, write, topic })`:
//   read()                 the retained book, waited for at most `waitSecs`: { counter, doc }, or
//                          null when there is none, it is empty, or it does not open (a reader
//                          refuses silently and changes nothing). A counter lower than one seen
//                          before is no reason: another writer's clock may be behind, and merging
//                          loses nothing
//   write(payload)         publish it retained (QoS 1); '' clears the server's copy
// The ID and K_book come from `handle.bookKeys()`; the seed stays in the handle.
export async function withBook({ config, handle, connect, waitSecs = WAIT_RETAINED_SECS, signal }, work) {
  const topic = bookTopic(handle.bookKeys().idHex);
  let got = null;
  let subscribed = false;
  const onMessage = (msgTopic, bytes) => { if (msgTopic === topic && got === null) got = bytes || new Uint8Array(0); };
  const client = await connectPlane(config, { connect, onMessage });
  try {
    const read = async () => {
      if (!subscribed) {
        const granted = await client.subscribe([{ topic, qos: 1 }]);
        if (granted?.[0] === SUBACK_FAILURE) throw new BookRefused(`${config.broker} keeps no book`);
        subscribed = true;
        await waitFor(waitSecs, () => got !== null, () => [], null, { signal });
      }
      if (!got || !got.length) return null;
      try { return await openBook(handle, handle.bookKeys().idHex, got); } catch (e) {
        if (e instanceof Refused) return null;
        throw e;
      }
    };
    const write = (payload) => client.publish(topic, payload, { qos: 1, retain: true });
    return await work({ read, write, topic });
  } finally {
    await client.close();
  }
}

export const readBook = (opts) => withBook(opts, (b) => b.read());

export const writeBook = ({ payload, ...opts }) => withBook(opts, (b) => b.write(payload));

// -- the command server's sealed history (W-65g) -----------------------------------------------

// One history record opened as the live message would be: { arrival, kind: 'A' | 'M' | 'O', boot,
// sequence, uptime, clock, batteryMv } (an offline mark has arrival and kind only), or null for one
// that does not open: another owner's node, or altered. `key` is the node the chunk was asked for;
// an announce must name it, carry this command key's owner tag and the node's own signature, and
// open under K_malive. `secrets` as openAliveWith's.
export function openRecordWith(handle, secrets, key, rec) {
  const { arrival, kind, payload } = rec;
  if (kind === KIND_OFFLINE) return { arrival, kind: 'O' };
  if (kind === KIND_ALIVE) {
    const [state, f] = openAliveWith(handle, secrets, key, payload);
    if (state !== 'ours') return null;
    return { arrival, kind: 'A', boot: f.boot, sequence: f.sequence, uptime: f.uptime, clock: f.clock, batteryMv: f.battery_mv ?? null };
  }
  if (kind !== KIND_ANNOUNCE) return null;
  if (toHex(payload.subarray(1, 33), true) !== key) return null;
  if (!announceIsFor(handle.publicKeyHex, payload) || !announceSignatureOk(payload)) return null;
  if (!secrets[key]) secrets[key] = toHex(handle.sharedSecret(key), true);
  try {
    const f = openAnnounceBody(maliveKey(fromHex(secrets[key]), key), handle.publicKeyHex, payload);
    return { arrival, kind: 'M', boot: f.boot, sequence: f.sequence, uptime: f.uptime, clock: f.clock, batteryMv: f.battery_mv || null };
  } catch (e) {
    if (e instanceof Refused || e instanceof Mcc3Error) return null;
    throw e;
  }
}

// The command server refused the subscription to `mcc/h/<RID>`: it keeps no history (one without
// W-65d). Nothing was published.
export class HistoryRefused extends Error {
  constructor(message) { super(message); this.name = 'HistoryRefused'; this.code = 'history-refused'; }
}

// How many requests one fetchHistory may publish: the first, and the asks again after a cut. The
// server allows a login 60 an hour.
export const HISTORY_MAX_REQUESTS = 8;

// Ask the command server for the records of `wants` ([{ key, start }]: what arrived at or after
// `start`, Unix seconds) on one connection: subscribe the exact `mcc/h/<RID>` first, then publish
// each request, not retained, on `mcc/hist/<RID>` (keys of the same start together, 32 at most),
// and read its chunks until the one flagged last. A chunk flagged cut is asked again: the key it
// stopped in from its last arrival (a record met twice at that second is kept once), the keys after
// it from their start. An ask that brought nothing new ends it.
//
// Resolves to { records: { KEY: [{ arrival, kind, payload }] } unopened, oldest first; seen: { KEY:
// newest arrival of any record, opened or not }; dropped: records and chunks not of the format;
// cut: the server's cap (or HISTORY_MAX_REQUESTS) left something out; complete: no answer went
// quiet for `waitSecs` before its last chunk }. A chunk for a key not asked about is dropped. A
// server that refuses the subscription is a HistoryRefused, and nothing is published.
export async function fetchHistory({ config, wants, connect, waitSecs = 20, signal, maxRequests = HISTORY_MAX_REQUESTS }) {
  const { rid } = session();
  const reply = historyReplyTopic(rid);
  const records = {};
  const seen = {};
  const edge = {};                                       // KEY -> hex of the records at seen[KEY]
  let dropped = 0;
  let cut = false;
  let complete = true;
  let got = [];
  const onMessage = (msgTopic, bytes) => {
    if (msgTopic !== reply) return;
    try { got.push(decodeChunk(bytes)); } catch { dropped += 1; }
  };
  // [{ start, keys }]: each wanted key once, grouped by start, at most 32 keys a request.
  const queue = [];
  for (const { key, start } of wants) {
    const k = nodeKey(key || '');
    if (!k) throw new Mcc3Error('history is asked for by the node\'s whole public key (64 hex)');
    let q = queue.find((x) => x.start === start && x.keys.length < MAX_KEYS);
    if (!q) queue.push(q = { start, keys: [] });
    if (!q.keys.includes(k)) q.keys.push(k);
  }
  const keep = (k, r, raw) => {
    const hex = toHex(raw);
    if (r.arrival === seen[k]) {
      if (edge[k].has(hex)) return false;
      edge[k].add(hex);
    } else if (seen[k] === undefined || r.arrival > seen[k]) {
      seen[k] = r.arrival;
      edge[k] = new Set([hex]);
    }
    (records[k] ||= []).push(r);
    return true;
  };
  const whole = () => {
    const last = got.find((c) => c.last);
    return Boolean(last) && new Set(got.map((c) => c.number)).size === last.number + 1;
  };
  const client = await connectPlane(config, { connect, onMessage });
  try {
    const granted = await client.subscribe([{ topic: reply, qos: 1 }]);
    if (granted?.[0] === SUBACK_FAILURE) throw new HistoryRefused(`${config.broker} keeps no history`);
    let asked = 0;
    while (queue.length && asked < maxRequests && !signal?.aborted) {
      const { start, keys } = queue.shift();
      got = [];
      asked += 1;
      await client.publish(historyRequestTopic(rid), encodeRequest(start, keys), { qos: 1 });
      // Quiet for waitSecs: given up. Each chunk that comes starts the wait again.
      for (let n = -1; !whole() && got.length !== n && !signal?.aborted;) {
        n = got.length;
        await waitFor(waitSecs, () => whole() || got.length !== n, () => [], null, { signal });
      }
      if (!whole()) { complete = false; break; }
      const chunks = [...new Map(got.map((c) => [c.number, c])).values()].sort((a, b) => a.number - b.number);
      let fresh = 0;
      let stopped = null;
      for (const c of chunks) {
        if (!keys.includes(c.key)) continue;             // the zero key of an empty answer, or a key not asked about
        stopped = c.key;
        for (const raw of c.records) {
          let r;
          try { r = parseRecord(raw); } catch (e) { if (e instanceof HistoryError) { dropped += 1; continue; } throw e; }
          if (r.arrival >= start && keep(c.key, r, raw)) fresh += 1;
        }
      }
      if (!chunks[chunks.length - 1].cut) continue;
      if (!fresh) { cut = true; break; }                 // the cap left nothing for this ask
      const rest = keys.slice(stopped ? keys.indexOf(stopped) + 1 : 0);
      if (rest.length) queue.unshift({ start, keys: rest });
      if (stopped) queue.unshift({ start: seen[stopped] ?? start, keys: [stopped] });
    }
    if (queue.length && complete) cut = true;
  } finally {
    await client.close();
  }
  for (const k of Object.keys(records)) records[k].sort((a, b) => a.arrival - b.arrival);
  return { records, seen, dropped, cut, complete };
}
