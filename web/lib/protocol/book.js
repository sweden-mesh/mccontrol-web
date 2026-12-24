// The owner's node book (W-42): one sealed, retained message per command key on `mcc/book/<ID>`.
// A port of mccontrol-cli's mccontrol/book.py; the format is mccontrol-spec's wire-format-mcc3.md
// ("The owner's book") and the `book` section of test/mcc3-vectors.json pins it byte for byte.
//
//   ID       HKDF-SHA256(command seed, salt empty, "mcc3/bookid/")    topic mcc/book/<ID upper hex>
//   K_book   HKDF-SHA256(command seed, salt empty, "mcc3/bookkey/")   ChaCha20-Poly1305 key
//   message  'B' 1 nonce(12) ChaCha20-Poly1305[K_book](plain) tag(16), AAD the 14 head bytes then the ID
//   plain    counter u64 LE, signature(64), body length u16 LE, body, zeros to 2 + body + pad = 256 k
//   signed   "mcc3/book|" ID counter length body, by the command key
//   body     raw DEFLATE of canonical JSON
//
// The ID and K_book come from the key handle (handle.bookKeys()); the seed never leaves it.
// DEFLATE is the platform's CompressionStream('deflate-raw'), so sealing and opening are async.
// Nothing here connects or sends.
import { chacha20poly1305 } from '../../vendor/noble-ciphers/chacha.js';
import { ed25519 } from '../../vendor/noble-curves/ed25519.js';
import { concat, fromHex, utf8 } from '../bytes.js';
import { NONCE_LEN, Refused, SIG_LEN, TAG_LEN, TOPIC_ROOT } from './mcc3.js';
import { b64url, unb64url } from './text.js';

export const KIND = 0x42; // "B"
export const FORMAT = 1;
export const INFO = Object.freeze({ id: 'mcc3/bookid/', key: 'mcc3/bookkey/' });
export const SIG_LABEL = 'mcc3/book|';
export const TOPIC_PREFIX = `${TOPIC_ROOT}book/`;
export const HEAD = 2 + NONCE_LEN; // 14: kind, format, nonce
export const BLOCK = 256;
export const MAX_BLOCKS = 23;
export const SIZES = Object.freeze(Array.from({ length: MAX_BLOCKS }, (_, i) => HEAD + 8 + SIG_LEN + BLOCK * (i + 1) + TAG_LEN));
export const MAX_BODY = BLOCK * MAX_BLOCKS - 2;
export const MAX_INFLATED = 1 << 20; // a body that inflates beyond this is refused, not read
export const VERSION = 1;
export const BY = Object.freeze(['cli', 'web', 'ha']);
export const PLAIN_FIELDS = Object.freeze(['name', 'ver', 'meshOnly', 'relayChoice']);
export const RELAY_FIELDS = Object.freeze(['relayHears', 'relayPaths']);
const NODE_KEY = /^[0-9A-F]{64}$/;
const MAX_TIME = 32503680000; // the year 3000, Unix seconds: beyond it a time is a mistake, milliseconds for one
// How the tools use it (protocol.json mcc3_book): a write waits at most 2 s for the retained book,
// at most one write a minute, written again after 30 days so the server's 180-day expiry never
// drops a book in use; the terminal tool reads again after 5 minutes.
export const WAIT_RETAINED_SECS = 2;
export const MIN_WRITE_GAP_SECS = 60;
export const REWRITE_AFTER_DAYS = 30;
export const SERVER_EXPIRY_DAYS = 180;
export const TERMINAL_READ_AFTER_SECS = 300;

// A book that does not fit in 23 blocks even after prune(): nothing is written and the owner is told.
export class TooBig extends Error {
  constructor(message) { super(message); this.name = 'TooBig'; }
}

export const topic = (idHex) => TOPIC_PREFIX + idHex.toUpperCase();

// -- the body --------------------------------------------------------------------------------

// Python's sort of str keys: by code point, which is also the order of their UTF-8 bytes.
function byCodePoint(a, b) {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d) return d;
  }
  return x.length - y.length;
}

const sortedKeys = (obj) => Object.keys(obj).sort(byCodePoint);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function canonicalText(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalText).join(',')}]`;
  if (isObj(value)) return `{${sortedKeys(value).map((k) => `${JSON.stringify(k)}:${canonicalText(value[k])}`).join(',')}}`;
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('the book holds no NaN or Infinity');
  return JSON.stringify(value ?? null);
}

// Canonical JSON as text: keys sorted, no spaces, as book.py's canonical() writes it.
export const canonicalString = (value) => canonicalText(value);
// ... and as UTF-8 bytes.
export const canonical = (value) => utf8(canonicalText(value));

function cmpBytes(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

const cmpCanonical = (a, b) => cmpBytes(canonical(a), canonical(b));

async function streamBytes(stream, limit = Infinity) {
  const reader = stream.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new Error('too long');
    }
    parts.push(value);
  }
  return concat(...parts);
}

const through = (bytes, transform) => new Blob([bytes]).stream().pipeThrough(transform);

export const deflate = (bytes) => streamBytes(through(bytes, new CompressionStream('deflate-raw')));

async function inflateOnce(bytes) {
  try {
    return await streamBytes(through(bytes, new DecompressionStream('deflate-raw')), MAX_INFLATED);
  } catch {
    return null;
  }
}

// The whole of `bytes` must be one DEFLATE stream: Node's DecompressionStream ignores bytes after
// the end where a browser refuses them, so a stream that still inflates without its last byte had
// something after its end (a stream's last byte always holds part of its end-of-block code).
export async function inflate(bytes) {
  if (!bytes.length) throw new Refused('bad-body');
  const out = await inflateOnce(bytes);
  if (out === null || (await inflateOnce(bytes.subarray(0, bytes.length - 1))) !== null) throw new Refused('bad-body');
  return out;
}

export const bodyOf = (doc) => deflate(canonical(doc));

export const empty = (by = 'web', at = 0) => ({ v: VERSION, at, by, nodes: {} });

// -- sealing ---------------------------------------------------------------------------------

function u64(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

const u16 = (value) => Uint8Array.of(value & 0xff, value >> 8);

const signed = (bookId, counter, body) => concat(utf8(SIG_LABEL), bookId, u64(counter), u16(body.length), body);

const asNonce = (nonce) => (nonce == null ? globalThis.crypto.getRandomValues(new Uint8Array(NONCE_LEN))
  : (typeof nonce === 'string' ? fromHex(nonce) : nonce));

// The base64url payload for an already deflated body (the vectors give it as input, so another
// DEFLATE encoder can still be checked). `handle` is the command key's handle. TooBig when the
// body needs more than 23 blocks.
export function sealBody(handle, body, counter, { nonce = null } = {}) {
  if (body.length > MAX_BODY) throw new TooBig(`the book's body is ${body.length} bytes, at most ${MAX_BODY} fit`);
  if (!(Number.isSafeInteger(counter) && counter >= 0)) throw new RangeError('a book counter is a whole number from 0');
  const { idHex, key } = handle.bookKeys();
  const bookId = fromHex(idHex);
  const n = asNonce(nonce);
  const sig = handle.sign(signed(bookId, counter, body));
  const blocks = Math.max(1, Math.ceil((2 + body.length) / BLOCK));
  const tail = concat(u16(body.length), body);
  const plain = concat(u64(counter), sig, tail, new Uint8Array(BLOCK * blocks - tail.length));
  const head = concat(Uint8Array.of(KIND, FORMAT), n);
  return b64url(concat(head, chacha20poly1305(key, n, concat(head, bookId)).encrypt(plain)));
}

export async function sealBook(handle, doc, counter, opts = {}) {
  return sealBody(handle, await bodyOf(doc), counter, opts);
}

// { counter, doc } of a book read on `mcc/book/<idHex>`, or Refused: a size not 102 + 256 k
// ('bad-size'), a wrong kind or format ('bad-kind'), a tag that fails ('tag'), a body length beyond
// the plaintext ('bad-length'), a bad signature ('sig-invalid'), a counter lower than
// `lastCounter` ('old-counter'), a body that does not inflate or parse ('bad-body'). The checks run
// in book.py's order. The caller drops a refused book silently and changes nothing.
export async function openBook(handle, idHex, payload, { lastCounter = null } = {}) {
  let raw;
  try {
    raw = unb64url(payload instanceof Uint8Array ? new TextDecoder().decode(payload) : String(payload ?? ''));
  } catch {
    throw new Refused('bad-size');
  }
  if (!SIZES.includes(raw.length)) throw new Refused('bad-size');
  if (raw[0] !== KIND || raw[1] !== FORMAT) throw new Refused('bad-kind');
  const { key } = handle.bookKeys();
  const bookId = fromHex(idHex);
  const head = raw.subarray(0, HEAD);
  let plain;
  try {
    plain = chacha20poly1305(key, raw.subarray(2, HEAD), concat(head, bookId)).decrypt(raw.subarray(HEAD));
  } catch {
    throw new Refused('tag');
  }
  const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  const counter = Number(view.getBigUint64(0, true));
  const sig = plain.subarray(8, 8 + SIG_LEN);
  const length = view.getUint16(8 + SIG_LEN, true);
  const start = 8 + SIG_LEN + 2;
  if (start + length > plain.length) throw new Refused('bad-length');
  const body = plain.subarray(start, start + length);
  let good = false;
  try { good = ed25519.verify(sig, signed(bookId, view.getBigUint64(0, true), body), fromHex(handle.publicKeyHex)); } catch { good = false; }
  if (!good) throw new Refused('sig-invalid');
  if (lastCounter != null && counter < lastCounter) throw new Refused('old-counter');
  let doc;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await inflate(body));
    if (tooDeep(text)) throw new Error('too deep');
    doc = JSON.parse(text);
  } catch {
    throw new Refused('bad-body');
  }
  if (!isObj(doc) || !isObj(doc.nodes)) throw new Refused('bad-body');
  return { counter, doc: clean(doc) };
}

// -- merging ---------------------------------------------------------------------------------

// Whether canonical JSON can say it: no infinite number, no half of a character pair (which
// JSON.stringify writes as an escape of its own).
function writable(name, value) {
  try { return alike({ [name]: value }) && !/(^|[^\\])(\\\\)*\\ud[89a-f]/.test(canonicalText({ [name]: value })); } catch { return false; }
}

// Whether Python writes it as JavaScript does: no number either would write with an exponent, and no
// `__proto__`, which is not a name like others here.
function alike(value) {
  if (isObj(value)) return !Object.hasOwn(value, '__proto__') && Object.values(value).every(alike);
  if (Array.isArray(value)) return value.every(alike);
  return typeof value !== 'number' || value === 0 || (Math.abs(value) >= 1e-4 && Math.abs(value) < 1e15);
}

// Lists and objects inside each other: ours needs 6, and Python gives up near 1,000.
const MAX_DEPTH = 32;
function tooDeep(text) {
  let depth = 0;
  let deepest = 0;
  for (const c of text.replace(/"[^"\\]*(?:\\[^][^"\\]*)*(?:"|\\?$)/g, '')) {
    if (c === '[' || c === '{') depth += 1;
    else if (c === ']' || c === '}') depth -= 1;
    if (depth > deepest) deepest = depth;
  }
  return deepest > MAX_DEPTH;
}

// The book without what no program writes: a node whose key is not 64 upper-case hex or whose `added`
// or `removed` is neither a time nor null (never), a field without a time of its own, and a value JSON
// cannot say. One such entry must not stop the rest of the list; what this program knows of the node
// stays. Times are Unix seconds. book.py's clean() must give the same.
export function clean(doc) {
  const only = (o, keep) => Object.fromEntries(Object.entries(o).filter(([k, v]) => keep(k, v)));
  const isTime = (v) => typeof v === 'number' && (v === 0 || v >= 1) && v < MAX_TIME;
  const timed = (name, item) => stamped(item) && isTime(item[1]) && writable(name, item);
  const usable = (name, item) => {
    if (PLAIN_FIELDS.includes(name)) return timed(name, item);
    if (RELAY_FIELDS.includes(name)) return isObj(item);
    return item !== null && writable(name, item); // a newer program's own: left alone
  };
  const nodes = {};
  for (const [key, entry] of Object.entries(doc.nodes)) {
    if (!NODE_KEY.test(key) || !isObj(entry) || !['added', 'removed'].every((k) => entry[k] == null || isTime(entry[k]))) continue;
    nodes[key] = only(entry, (k, v) => k !== 'f' && writable(k, v));
    if (isObj(entry.f)) {
      nodes[key].f = Object.fromEntries(Object.entries(only(entry.f, usable))
        .map(([n, item]) => [n, RELAY_FIELDS.includes(n) ? only(item, timed) : item]));
    }
  }
  return { ...only(doc, (k, v) => k !== 'nodes' && (k === 'at' ? isTime(v) : writable(k, v))), nodes };
}

export const stamped = (item) => Array.isArray(item) && item.length === 2 && typeof item[1] === 'number';

// Two values with no rule of their own: the larger canonical JSON, so the merge stays commutative.
const larger = (a, b) => (cmpCanonical(a, b) >= 0 ? a : b);

// The larger t wins; on an equal t, the larger canonical JSON of the value.
export function newer(a, b) {
  if (!(stamped(a) && stamped(b))) return larger(a, b);
  if (a[1] !== b[1]) return a[1] > b[1] ? a : b;
  return cmpCanonical(a[0], b[0]) >= 0 ? a : b;
}

const maxTime = (a, b) => (a == null ? b : (b == null ? a : Math.max(a, b)));

function union(a, b, both) {
  const out = {};
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(byCodePoint)) {
    if (!(k in a)) out[k] = b[k];
    else if (!(k in b)) out[k] = a[k];
    else out[k] = both(k, a[k], b[k]);
  }
  return out;
}

const mergeField = (_name, a, b) => (isObj(a) && isObj(b) ? union(a, b, (_k, x, y) => newer(x, y)) : newer(a, b));

function mergeNode(a, b) {
  return union(a, b, (k, x, y) => {
    if (k === 'added' || k === 'removed') return maxTime(x, y);
    if (k === 'f' && isObj(x) && isObj(y)) return union(x, y, mergeField);
    return larger(x, y);
  });
}

// Commutative and idempotent. `at` and `by` come with the newer of the two and take no part.
export function merge(a, b) {
  a = a || empty();
  b = b || empty();
  const aFirst = (a.at || 0) !== (b.at || 0) ? (a.at || 0) > (b.at || 0) : cmpCanonical(a.by, b.by) >= 0;
  const [first, second] = aFirst ? [a, b] : [b, a];
  return union(a, b, (k, x, y) => {
    if (k === 'at' || k === 'by') return k in first ? first[k] : second[k];
    if (k === 'nodes') return union(x, y, (_key, p, q) => mergeNode(p, q));
    return larger(x, y);
  });
}

// A node is listed when it was never removed, or added again after its removal.
export function listed(entry) {
  const removed = entry?.removed;
  const added = entry?.added;
  return removed == null || (added != null && added > removed);
}

// Equal books, ignoring `at` and `by`.
export function same(a, b) {
  const strip = (d) => Object.fromEntries(Object.entries(d || empty()).filter(([k]) => k !== 'at' && k !== 'by'));
  return canonicalString(strip(a)) === canonicalString(strip(b));
}

// -- size ------------------------------------------------------------------------------------

export const fits = async (doc) => (await bodyOf(doc)).length <= MAX_BODY;

// Whether the server's book should be replaced by `mine`, which has been merged with it. A book that has
// to be cut to size differs only in the nodes listed: each program cuts the removed ones at another
// place, since their DEFLATE differs, and would write them back and forth.
export async function differs(mine, server) {
  const ours = { ...mine, at: server.at, by: server.by };
  if (await fits(ours)) return !same(ours, server);
  const live = (d) => ({ ...d, nodes: Object.fromEntries(Object.entries(d.nodes).filter(([, e]) => listed(e))) });
  return !same(live(ours), live(server));
}

// A copy that fits: first without the fields of removed nodes, then without the oldest removal
// entries. A removal of a node that `server` still lists goes last: without it the program that lists
// the node would write it back for ever, and at least one such removal must get through. TooBig when
// the listed nodes leave no room; the caller then writes nothing and says so.
export async function prune(doc, server = null) {
  if (await fits(doc)) return doc;
  const out = JSON.parse(canonicalString(doc));
  const gone = Object.keys(out.nodes).filter((key) => !listed(out.nodes[key]));
  for (const key of gone) delete out.nodes[key].f;
  if (await fits(out)) return out;
  const unheard = (key) => Boolean(server && Object.hasOwn(server.nodes, key) && listed(server.nodes[key]));
  gone.sort((x, y) => (unheard(x) - unheard(y)) || ((out.nodes[x].removed || 0) - (out.nodes[y].removed || 0)) || byCodePoint(x, y));
  if (gone.length && unheard(gone.at(-1))) gone.pop();
  for (const key of gone) {
    delete out.nodes[key];
    if (await fits(out)) return out;
  }
  throw new TooBig('the book is too big even without the removed nodes');
}
