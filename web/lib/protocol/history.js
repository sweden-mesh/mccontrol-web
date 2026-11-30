// The sealed history the command server keeps per node (W-65): the alive messages and announces it
// saw, unread, with the time each arrived, fetched over MQTT. A port of mccontrol-cli's
// mccontrol/history.py; the wire format is mccontrol-spec's docs/wire-format-mcc3.md, section
// "History", and test/history-vectors.json pins every function byte for byte.
//
//   request  mcc/hist/<RID>  b64url( 'Q' start u32 | count u8 (1..32) | count x key (32) )
//   answer   mcc/h/<RID>     b64url( 'H' chunk number u16 | flags u8 | key (32) | n x record ), n <= 62
//            flags: bit 0 the last chunk, bit 1 cut short by a cap; then ask again for what is missing
//   record   arrival u32 (server clock) | kind u8 | 189 bytes
//            'A' the alive message's 189 bytes; 'M' the signed announce's bytes 1..164, zeros to 189;
//            'O' offline (the will: an empty alive), 189 zeros
//
// Each chunk holds one key's records, oldest first; a key with no record has no chunk; an answer
// with no record at all, or no budget left, is one empty chunk, flagged last, with a zero key. The
// server opens nothing: each record opens as the live message would (plane.js openRecordWith).
// The server's side (answer, thin, record, encodeChunk) is here for the vectors, the test fakes and
// the demo. Nothing here connects or sends.
import { ALIVE_SIZE, ANNOUNCE_SIZE, KIND, KIND_ANNOUNCE, Mcc3Error, RID_LEN, TOPIC_ROOT } from './mcc3.js';
import { concat, fromHex, toHex } from '../bytes.js';
import { b64url, unb64url } from './text.js';

export const REQUEST_TOPIC_PREFIX = `${TOPIC_ROOT}hist/`;
export const REPLY_TOPIC_PREFIX = `${TOPIC_ROOT}h/`;

export const KIND_REQUEST = 0x51;          // Q
export const KIND_CHUNK = 0x48;            // H
export const KIND_ALIVE = KIND.alive;      // A 0x41
export const KIND_OFFLINE = 0x4f;          // O
export { KIND_ANNOUNCE };                  // M 0x4D
export const RECORD_KINDS = Object.freeze([KIND_ALIVE, KIND_ANNOUNCE, KIND_OFFLINE]);

export const KEY_LEN = 32;
export const BODY = ALIVE_SIZE;            // 189
export const ANNOUNCE_TRAVEL = ANNOUNCE_SIZE - 1;   // 164: the announce's bytes 1..164
export const RECORD = 4 + 1 + BODY;        // 194
export const REQUEST_HEAD = 1 + 4 + 1;     // 6
export const MAX_KEYS = 32;
export const REQUEST_SIZES = Object.freeze(Array.from({ length: MAX_KEYS }, (_, i) => REQUEST_HEAD + KEY_LEN * (i + 1)));
export const CHUNK_HEAD = 1 + 2 + 1 + KEY_LEN;   // 36
export const MAX_PACKET = 16384;           // Mosquitto's max_packet_size on the command server
export const MAX_CHUNK_CHARS = MAX_PACKET - 256;
export const CHUNK_RECORDS = Math.floor((Math.floor((MAX_CHUNK_CHARS * 3) / 4) - CHUNK_HEAD) / RECORD);   // 62
export const FLAG_LAST = 0x01;
export const FLAG_CUT = 0x02;
export const MAX_ANSWER_CHUNKS = 512;

// What the server keeps (operator 2026-11-30), by age = now - arrival.
export const TIERS = Object.freeze({
  keepAllSecs: 7 * 86400, hourlyUntilSecs: 90 * 86400, sixHourlyUntilSecs: 400 * 86400, announceSecs: 400 * 86400,
  dropAfterSecs: 400 * 86400, hour: 3600, sixHours: 21600,
});
export const CAPS = Object.freeze({ requestsPerHour: 60, bytesPerHour: 16 * 1024 * 1024, chunksPerAnswer: MAX_ANSWER_CHUNKS, storedKeys: 50000 });

// A request, chunk or record that is not of the format; `outcome` is the vectors' word for why.
export class HistoryError extends Error {
  constructor(outcome) { super(outcome); this.name = 'HistoryError'; this.outcome = outcome; }
}

const ridHex = (rid) => {
  if (!(rid instanceof Uint8Array) || rid.length !== RID_LEN) throw new Mcc3Error(`a reply id is ${RID_LEN} bytes`);
  return toHex(rid, true);
};
export const requestTopic = (rid) => REQUEST_TOPIC_PREFIX + ridHex(rid);
export const replyTopic = (rid) => REPLY_TOPIC_PREFIX + ridHex(rid);

const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const u32 = (n) => { const out = new Uint8Array(4); view(out).setUint32(0, n, true); return out; };
const lenient = new TextDecoder('utf-8');

function keyBytes(k) {
  let raw;
  try { raw = typeof k === 'string' ? fromHex(k) : Uint8Array.from(k); } catch { raw = null; }
  if (!raw || raw.length !== KEY_LEN) throw new HistoryError('a key is 32 bytes');
  return raw;
}

function unb64(payload) {
  const text = payload instanceof Uint8Array ? lenient.decode(payload) : String(payload ?? '');
  try { return unb64url(text); } catch { throw new HistoryError('not-base64url'); }
}

// The request's payload: records that arrived at or after `start` (Unix seconds), for 1..32 keys.
export function encodeRequest(start, keys) {
  const raw = keys.map(keyBytes);
  if (raw.length < 1 || raw.length > MAX_KEYS) throw new HistoryError(`1 to ${MAX_KEYS} keys`);
  if (!(Number.isInteger(start) && start >= 0 && start <= 0xffffffff)) throw new HistoryError('start is a u32');
  return b64url(concat(Uint8Array.of(KIND_REQUEST), u32(start), Uint8Array.of(raw.length), ...raw));
}

// { start, keys: [KEY hex] }, or HistoryError.
export function decodeRequest(payload) {
  const raw = unb64(payload);
  if (!raw.length || raw[0] !== KIND_REQUEST) throw new HistoryError('not-request');
  if (raw.length < REQUEST_HEAD) throw new HistoryError('bad-size');
  const start = view(raw).getUint32(1, true);
  const count = raw[5];
  if (count < 1 || count > MAX_KEYS || raw.length !== REQUEST_HEAD + KEY_LEN * count) throw new HistoryError('bad-size');
  const keys = Array.from({ length: count }, (_, i) => toHex(raw.subarray(REQUEST_HEAD + KEY_LEN * i, REQUEST_HEAD + KEY_LEN * (i + 1)), true));
  return { start, keys };
}

// One 194-byte record. `body`: the alive's 189 bytes, the announce's 165 (its first byte dropped)
// or 164, nothing for offline.
export function record(arrival, kind, body = new Uint8Array(0)) {
  let b = Uint8Array.from(body);
  if (kind === KIND_ALIVE && b.length !== BODY) throw new HistoryError('an alive record holds 189 bytes');
  if (kind === KIND_ANNOUNCE) {
    if (b.length === ANNOUNCE_SIZE) b = b.subarray(1);
    if (b.length !== ANNOUNCE_TRAVEL) throw new HistoryError('an announce record holds bytes 1..164');
  }
  if (kind === KIND_OFFLINE && b.length) throw new HistoryError('an offline record holds nothing');
  if (!RECORD_KINDS.includes(kind)) throw new HistoryError('unknown kind');
  return concat(u32(arrival), Uint8Array.of(kind), b, new Uint8Array(BODY - b.length));
}

export const arrivalOf = (rec) => view(rec).getUint32(0, true);

// { arrival, kind, payload }: `payload` is what the live message carried, ready to open (the alive's
// base64url text; the announce's 165 bytes with byte 0 made again from the key; null for offline),
// or HistoryError.
export function parseRecord(raw) {
  if (!(raw instanceof Uint8Array) || raw.length !== RECORD) throw new HistoryError('bad-size');
  const arrival = arrivalOf(raw);
  const kind = raw[4];
  const body = raw.subarray(5);
  let payload;
  if (kind === KIND_ALIVE) {
    payload = b64url(body);
  } else if (kind === KIND_ANNOUNCE) {
    if (body.subarray(ANNOUNCE_TRAVEL).some((b) => b)) throw new HistoryError('bad-padding');
    payload = concat(body.subarray(0, 1), body.subarray(0, ANNOUNCE_TRAVEL));
  } else if (kind === KIND_OFFLINE) {
    if (body.some((b) => b)) throw new HistoryError('bad-padding');
    payload = null;
  } else {
    throw new HistoryError('unknown-kind');
  }
  return { arrival, kind, payload };
}

export function encodeChunk(number, flags, key, records) {
  if (records.length > CHUNK_RECORDS) throw new HistoryError(`at most ${CHUNK_RECORDS} records a chunk`);
  const head = new Uint8Array(4);
  head[0] = KIND_CHUNK;
  view(head).setUint16(1, number, true);
  head[3] = flags;
  return b64url(concat(head, keyBytes(key), ...records));
}

// { number, last, cut, key, records: [194-byte records] }, or HistoryError.
export function decodeChunk(payload) {
  const raw = unb64(payload);
  if (raw.length < CHUNK_HEAD || raw[0] !== KIND_CHUNK || (raw.length - CHUNK_HEAD) % RECORD) throw new HistoryError('not-chunk');
  const n = (raw.length - CHUNK_HEAD) / RECORD;
  if (n > CHUNK_RECORDS) throw new HistoryError('not-chunk');
  const flags = raw[3];
  return { number: view(raw).getUint16(1, true), last: Boolean(flags & FLAG_LAST), cut: Boolean(flags & FLAG_CUT),
    key: toHex(raw.subarray(4, CHUNK_HEAD), true),
    records: Array.from({ length: n }, (_, i) => raw.slice(CHUNK_HEAD + RECORD * i, CHUNK_HEAD + RECORD * (i + 1))) };
}

// The chunks the server sends for a request (for the fakes and the demo, as the CLI's reference):
// `stored` maps KEY hex to its records in file order; only those with arrival >= start, per key in
// request order. A chunk goes only while the text sent stays within `budget` characters and there
// are at most `maxChunks`; the last one sent is then flagged cut. Nothing fits: one empty chunk.
export function answer(start, keys, stored, { maxChunks = MAX_ANSWER_CHUNKS, budget = null } = {}) {
  const parts = [];
  for (const k of keys) {
    const recs = (stored[k.toUpperCase()] || []).filter((r) => arrivalOf(r) >= start);
    for (let i = 0; i < recs.length; i += CHUNK_RECORDS) parts.push([k, recs.slice(i, i + CHUNK_RECORDS)]);
  }
  let out = [];
  let spent = 0;
  let cut = false;
  for (const [k, recs] of parts) {
    const size = encodeChunk(0, 0, k, recs).length;
    if (out.length === maxChunks || (budget !== null && spent + size > budget)) { cut = true; break; }
    out.push([k, recs]);
    spent += size;
  }
  if (!out.length) out = [[new Uint8Array(KEY_LEN), []]];
  const flags = FLAG_LAST | (cut ? FLAG_CUT : 0);
  return out.map(([k, recs], i) => encodeChunk(i, i === out.length - 1 ? flags : 0, k, recs));
}

// What the server's sweep keeps of one key's records, in file order (the tiers above).
export function thin(records, now) {
  const kept = [];
  const last = new Map();
  for (const r of records) {
    const arrival = arrivalOf(r);
    const kind = r[4];
    const age = now - arrival;
    if (age >= TIERS.dropAfterSecs) continue;
    if (age >= TIERS.keepAllSecs && kind !== KIND_ANNOUNCE) {
      const size = age < TIERS.hourlyUntilSecs ? TIERS.hour : TIERS.sixHours;
      const prev = last.get(kind);
      if (prev !== undefined && Math.floor(prev / size) === Math.floor(arrival / size)) continue;
    }
    kept.push(r);
    last.set(kind, arrival);
  }
  return kept;
}
