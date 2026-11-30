// lib/protocol/history.js against mccontrol-spec's vectors/history-vectors.json (W-65a), the file
// the CLI pins too: the constants, the three records byte for byte and opened with the owner's key,
// the topics, the requests, every answer's chunks, the thinning at each tier edge, and each refusal
// giving its outcome.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as H from '../lib/protocol/history.js';
import { openRecordWith } from '../lib/protocol/plane.js';
import { deriveKeys, maliveKey } from '../lib/protocol/mcc3.js';
import { keyFromSeed } from '../lib/key/handle.js';
import { fromHex, toHex } from '../lib/bytes.js';
import { unb64url } from '../lib/protocol/text.js';
import { M, otherOwnerKey } from './mcc3-fakes.js';

const V = JSON.parse(readFileSync(new URL('./history-vectors.json', import.meta.url), 'utf8'));
const owner = keyFromSeed(fromHex(V.keys.command_seed));
const NODE = V.keys.node;
const KIND = { A: H.KIND_ALIVE, M: H.KIND_ANNOUNCE, O: H.KIND_OFFLINE };
const outcome = (fn) => { try { fn(); } catch (e) { return e.outcome || e.message; } return 'accepted'; };

test('the constants are the vectors\' and protocol.json\'s', () => {
  const mine = {
    request_topic: `${H.REQUEST_TOPIC_PREFIX}<RID>`, reply_topic: `${H.REPLY_TOPIC_PREFIX}<RID>`,
    kind: { request: H.KIND_REQUEST, chunk: H.KIND_CHUNK, alive: H.KIND_ALIVE, announce: H.KIND_ANNOUNCE, offline: H.KIND_OFFLINE },
    record: H.RECORD, record_body: H.BODY, announce_bytes: H.ANNOUNCE_TRAVEL, request_head: H.REQUEST_HEAD, max_keys: H.MAX_KEYS,
    request_sizes: [...H.REQUEST_SIZES], chunk_head: H.CHUNK_HEAD, chunk_records: H.CHUNK_RECORDS, max_chunk_chars: H.MAX_CHUNK_CHARS,
    max_packet: H.MAX_PACKET, flags: { last: H.FLAG_LAST, cut: H.FLAG_CUT },
    tiers: { keep_all_secs: H.TIERS.keepAllSecs, hourly_until_secs: H.TIERS.hourlyUntilSecs, six_hourly_until_secs: H.TIERS.sixHourlyUntilSecs,
      announce_secs: H.TIERS.announceSecs, drop_after_secs: H.TIERS.dropAfterSecs, hour: H.TIERS.hour, six_hours: H.TIERS.sixHours },
    caps: { requests_per_hour: H.CAPS.requestsPerHour, bytes_per_hour: H.CAPS.bytesPerHour, chunks_per_answer: H.CAPS.chunksPerAnswer,
      stored_keys: H.CAPS.storedKeys },
    vectors: 'vectors/history-vectors.json',
  };
  assert.deepEqual(mine, V.constants);
  const protocol = JSON.parse(readFileSync(new URL('../lib/data/protocol.json', import.meta.url), 'utf8'));
  assert.deepEqual(protocol.mcc3_history, V.constants);
});

test('the keys are mcc3-vectors\' and the handle\'s', () => {
  assert.equal(owner.publicKeyHex, V.keys.command_key);
  assert.equal(M.keys.public.node, NODE);
  assert.equal(M.keys.public.other_node, V.keys.other_node);
  const s = owner.sharedSecret(NODE);
  assert.equal(toHex(deriveKeys(s, NODE).alive, true), V.keys.k_alive);
  assert.equal(toHex(maliveKey(s, NODE), true), V.keys.k_malive);
});

test('each record byte for byte, read back, and opened with the owner\'s key', () => {
  for (const r of V.records) {
    const published = r.kind === H.KIND_ALIVE ? unb64url(r.published) : fromHex(r.published);
    assert.equal(toHex(H.record(r.arrival, r.kind, published), true), r.record, r.name);
    const parsed = H.parseRecord(fromHex(r.record));
    assert.equal(parsed.arrival, r.arrival);
    assert.equal(parsed.kind, r.kind);
    const p = openRecordWith(owner, {}, NODE, parsed);
    if (r.kind === H.KIND_OFFLINE) {
      assert.equal(parsed.payload, null);
      assert.deepEqual(p, { arrival: r.arrival, kind: 'O' }, r.name);
      continue;
    }
    if (r.kind === H.KIND_ALIVE) assert.equal(parsed.payload, r.published);
    else assert.equal(toHex(parsed.payload, true), r.published);
    const o = r.opened;
    assert.deepEqual(p, { arrival: r.arrival, kind: String.fromCharCode(r.kind), boot: o.boot, sequence: o.sequence, uptime: o.uptime,
      clock: o.clock, batteryMv: o.battery_mv }, r.name);
  }
});

test('another owner opens none of them; a record under another node\'s key opens nothing', () => {
  const other = otherOwnerKey();
  for (const r of V.records.filter((x) => x.kind !== H.KIND_OFFLINE)) {
    assert.equal(openRecordWith(other, {}, NODE, H.parseRecord(fromHex(r.record))), null, r.name);
    assert.equal(openRecordWith(owner, {}, V.keys.other_node, H.parseRecord(fromHex(r.record))), null, r.name);
  }
});

test('a record altered anywhere in its body does not open', () => {
  for (const r of V.records.filter((x) => x.kind !== H.KIND_OFFLINE)) {
    const body = fromHex(r.record);
    for (const at of [5, 20, 60, 120, r.kind === H.KIND_ALIVE ? 193 : 168]) {
      const bad = Uint8Array.from(body);
      bad[at] ^= 0x01;
      assert.equal(openRecordWith(owner, {}, NODE, H.parseRecord(bad)), null, `${r.name}, byte ${at}`);
    }
  }
});

test('the topics for the vectors\' RID', () => {
  const rid = fromHex(V.topics.rid);
  assert.equal(H.requestTopic(rid), V.topics.request);
  assert.equal(H.replyTopic(rid), V.topics.reply);
});

test('the requests, both ways', () => {
  for (const q of V.requests) {
    const payload = H.encodeRequest(q.start, q.keys);
    assert.equal(payload, q.payload, q.name);
    assert.equal(unb64url(payload).length, q.bytes);
    assert.deepEqual(H.decodeRequest(payload), { start: q.start, keys: q.keys });
  }
});

test('every answer\'s chunks, and what a reader takes from them', () => {
  for (const a of V.answers) {
    const stored = Object.fromEntries(Object.entries(a.stored).map(([k, list]) => [k, list.map(fromHex)]));
    const opts = { ...(a.budget !== undefined ? { budget: a.budget } : {}), ...(a.max_chunks !== undefined ? { maxChunks: a.max_chunks } : {}) };
    assert.deepEqual(H.answer(a.start, a.keys, stored, opts), a.chunks, a.name);
    a.chunks.forEach((text, i) => {
      const c = H.decodeChunk(text);
      assert.equal(c.number, i);
      assert.equal(c.last, i === a.chunks.length - 1, a.name);
      assert.ok(c.records.length <= H.CHUNK_RECORDS);
      assert.ok(text.length <= H.MAX_CHUNK_CHARS);
      for (const rec of c.records) assert.ok(H.arrivalOf(rec) >= a.start);
    });
  }
  const cut = V.answers.filter((a) => a.budget !== undefined || a.max_chunks !== undefined);
  for (const a of cut) assert.equal(H.decodeChunk(a.chunks[a.chunks.length - 1]).cut, true, a.name);
});

test('the thinning keeps what the vectors keep at each tier edge', () => {
  const { now, records } = V.thinning;
  const filler = { A: new Uint8Array(H.BODY), M: new Uint8Array(H.ANNOUNCE_TRAVEL), O: new Uint8Array(0) };
  const list = records.map((r) => H.record(r.arrival, KIND[r.kind], filler[r.kind]));
  const kept = new Set(H.thin(list, now).map((r) => `${H.arrivalOf(r)}${String.fromCharCode(r[4])}`));
  for (const r of records) assert.equal(kept.has(`${r.arrival}${r.kind}`), r.kept, r.why);
});

test('every refusal gives its outcome', () => {
  const read = { request: H.decodeRequest, chunk: H.decodeChunk, record: (x) => H.parseRecord(fromHex(x)) };
  for (const r of V.refusals) assert.equal(outcome(() => read[r.kind](r.input)), r.outcome, r.name);
});
