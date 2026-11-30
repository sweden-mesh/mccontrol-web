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
// to the command server only, never on the air; scanAlive and readBook only subscribe and read.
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
  const onMessage = (msgTopic, bytes) => {
    if (msgTopic !== reply) return;
    let r;
    try { r = openForwardResult(keys, bytes); } catch { return; }      // a command's result, another relay's, or altered
    if (r.counter === counter) result = r;
  };
  const client = await connectPlane(config, { connect, onMessage, now });
  try {
    await client.subscribe([{ topic: reply, qos: 1 }]);
    await client.publish(topic, payload, { qos: 1 });
    await waitFor(waitSecs, () => result !== null, () => (result ? [key.slice(0, NODE_HEX_LEN)] : []), progress, { signal });
  } finally {
    await client.close();
  }
  return { topic, payload, result };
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
//   read({ lastCounter })  the retained book, waited for at most `waitSecs`: { counter, doc }, or
//                          null when there is none, it is empty, or it does not open (a reader
//                          refuses silently and changes nothing)
//   write(payload)         publish it retained (QoS 1); '' clears the server's copy
// The ID and K_book come from `handle.bookKeys()`; the seed stays in the handle.
export async function withBook({ config, handle, connect, waitSecs = WAIT_RETAINED_SECS, signal }, work) {
  const topic = bookTopic(handle.bookKeys().idHex);
  let got = null;
  let subscribed = false;
  const onMessage = (msgTopic, bytes) => { if (msgTopic === topic && got === null) got = bytes || new Uint8Array(0); };
  const client = await connectPlane(config, { connect, onMessage });
  try {
    const read = async ({ lastCounter = null } = {}) => {
      if (!subscribed) {
        const granted = await client.subscribe([{ topic, qos: 1 }]);
        if (granted?.[0] === SUBACK_FAILURE) throw new BookRefused(`${config.broker} keeps no book`);
        subscribed = true;
        await waitFor(waitSecs, () => got !== null, () => [], null, { signal });
      }
      if (!got || !got.length) return null;
      try { return await openBook(handle, handle.bookKeys().idHex, got, { lastCounter }); } catch (e) {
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

export const readBook = ({ lastCounter = null, ...opts }) => withBook(opts, (b) => b.read({ lastCounter }));

export const writeBook = ({ payload, ...opts }) => withBook(opts, (b) => b.write(payload));
