// lib/protocol/book.js against the `book` section of mccontrol-spec's test/mcc3-vectors.json (the
// file the CLI and Home Assistant pin too): the ID and K_book, the sealed book byte for byte from
// its deflated body, the merge cases, and every refusal giving its outcome.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as B from '../lib/protocol/book.js';
import { keyFromSeed } from '../lib/key/handle.js';
import { fromHex, toHex, utf8 } from '../lib/bytes.js';
import { b64url, unb64url } from '../lib/protocol/text.js';
import { chacha20poly1305 } from '../vendor/noble-ciphers/chacha.js';

const V = JSON.parse(readFileSync(new URL('./mcc3-vectors.json', import.meta.url), 'utf8')).book;
const owner = keyFromSeed(fromHex(V.keys.command_seed));
const S = V.sealed;
const ID = V.keys.id;

const refusal = async (promise) => {
  try { await promise; } catch (e) { return e.outcome || e.name; }
  return 'opened';
};

test('the constants are the vectors\'', () => {
  const c = V.constants;
  assert.deepEqual([B.KIND, B.FORMAT, { ...B.INFO }, B.SIG_LABEL, B.HEAD, B.BLOCK, B.MAX_BLOCKS, [...B.SIZES], B.MAX_BODY, B.VERSION,
    [...B.BY], [...B.PLAIN_FIELDS], [...B.RELAY_FIELDS], B.WAIT_RETAINED_SECS, B.MIN_WRITE_GAP_SECS, B.REWRITE_AFTER_DAYS,
    B.SERVER_EXPIRY_DAYS, B.TERMINAL_READ_AFTER_SECS, `${B.TOPIC_PREFIX}<ID>`],
  [c.kind, c.format, c.hkdf_info, c.sig_label, c.head, c.block, c.max_blocks, c.sizes, c.max_body, c.version, c.by,
    c.plain_fields, c.relay_fields, c.wait_retained_secs, c.min_write_gap_secs, c.rewrite_after_days, c.server_expiry_days,
    c.terminal_read_after_secs, c.topic]);
});

test('the keys: the ID and K_book come from the handle, the topic from the ID', () => {
  assert.equal(owner.publicKeyHex, V.keys.command_key);
  const k = owner.bookKeys();
  assert.equal(k.idHex, ID);
  assert.equal(toHex(k.key, true), V.keys.k_book);
  assert.equal(B.topic(k.idHex), V.keys.topic);
  assert.equal(B.topic(ID.toLowerCase()), V.keys.topic);
  assert.ok(Object.isFrozen(k));
  owner.bookKeys().key.fill(0); // a copy each call: the caller cannot change the next one
  assert.equal(toHex(owner.bookKeys().key, true), V.keys.k_book);
});

test('a locked handle makes no book keys', () => {
  const h = keyFromSeed(fromHex(V.keys.command_seed));
  h.forget();
  assert.throws(() => h.bookKeys(), /locked/);
});

test('canonical JSON: the vector\'s text, keys sorted by code point, whole numbers without .0', () => {
  assert.equal(B.canonicalString(S.doc), S.canonical);
  assert.equal(B.canonicalString({ b: 1.0, a: [-6.5, null, true], 'é': 'x', z: { y: 'å' } }), '{"a":[-6.5,null,true],"b":1,"z":{"y":"å"},"é":"x"}');
  assert.equal(B.canonicalString({ '\u{1F600}': 1, '�': 2 }), '{"�":2,"\u{1F600}":1}');
  assert.throws(() => B.canonical({ a: NaN }));
});

test('the sealed book: byte for byte from its deflated body, and opened again', async () => {
  const body = fromHex(S.body);
  assert.equal(new TextDecoder().decode(await B.inflate(body)), S.canonical);
  const payload = B.sealBody(owner, body, S.counter, { nonce: S.nonce });
  assert.equal(payload, S.payload);
  assert.equal(unb64url(payload).length, S.bytes);
  assert.equal(unb64url(payload).length, B.SIZES[S.blocks - 1]);
  const got = await B.openBook(owner, ID, S.payload);
  assert.equal(got.counter, S.counter);
  assert.deepEqual(got.doc, S.doc);
  // the same payload as MQTT bytes, and an equal counter, open too
  assert.deepEqual((await B.openBook(owner, ID, utf8(S.payload), { lastCounter: S.counter })).doc, S.doc);
});

test('this platform\'s DEFLATE: a book sealed here opens to the same document', async () => {
  const payload = await B.sealBook(owner, S.doc, S.counter + 1);
  const got = await B.openBook(owner, ID, payload);
  assert.equal(got.counter, S.counter + 1);
  assert.equal(B.canonicalString(got.doc), S.canonical);
  assert.equal(B.canonicalString(JSON.parse(new TextDecoder().decode(await B.inflate(await B.bodyOf(S.doc))))), S.canonical);
});

test('the sizes: one block for an empty book, 102 + 256 k, at most 23 blocks', async () => {
  const one = unb64url(B.sealBody(owner, new Uint8Array(254), 1));
  assert.equal(one.length, 358);
  assert.equal(unb64url(B.sealBody(owner, new Uint8Array(255), 1)).length, 614);
  assert.equal(unb64url(B.sealBody(owner, new Uint8Array(B.MAX_BODY), 1)).length, 5990);
  assert.throws(() => B.sealBody(owner, new Uint8Array(B.MAX_BODY + 1), 1), B.TooBig);
  assert.throws(() => B.sealBody(owner, new Uint8Array(1), -1), RangeError);
  assert.equal(unb64url(await B.sealBook(owner, B.empty(), 1)).length, 358);
});

for (const r of V.refusals) {
  test(`refused: ${r.name}`, async () => {
    assert.equal(await refusal(B.openBook(owner, r.id, r.payload, { lastCounter: r.last_counter })), r.outcome);
  });
}

// A book sealed correctly around a chosen plaintext, to reach the refusals past the tag.
function sealPlain(plain, { kind = B.KIND, format = B.FORMAT } = {}) {
  const { idHex, key } = owner.bookKeys();
  const nonce = new Uint8Array(12).fill(7);
  const head = Uint8Array.of(kind, format, ...nonce);
  const sealed = chacha20poly1305(key, nonce, Uint8Array.of(...head, ...fromHex(idHex))).encrypt(plain);
  return b64url(Uint8Array.of(...head, ...sealed));
}

function plainOf(body, { length = body.length, counter = 5 } = {}) {
  const { idHex } = owner.bookKeys();
  const signedPart = (n) => {
    const out = new Uint8Array(8 + 2);
    new DataView(out.buffer).setBigUint64(0, BigInt(counter), true);
    new DataView(out.buffer).setUint16(8, n, true);
    return out;
  };
  const sp = signedPart(length);
  const sig = owner.sign(Uint8Array.of(...utf8(B.SIG_LABEL), ...fromHex(idHex), ...sp, ...body));
  const plain = new Uint8Array(8 + 64 + 256 * Math.max(1, Math.ceil((2 + body.length) / 256)));
  plain.set(sp.subarray(0, 8), 0);
  plain.set(sig, 8);
  plain.set(sp.subarray(8), 72);
  plain.set(body, 74);
  return plain;
}

test('refused past the tag: a length beyond the plaintext, a body that does not inflate or parse', async () => {
  const good = await B.bodyOf({ v: 1, nodes: {} });
  assert.deepEqual((await B.openBook(owner, ID, sealPlain(plainOf(good)))).doc, { v: 1, nodes: {} });
  assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(good, { length: 255 })))), 'bad-length');
  assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(Uint8Array.of(0xff, 0xff, 0xff))))), 'bad-body');
  assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(new Uint8Array(0))))), 'bad-body');
  assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(Uint8Array.of(...good, 1, 2))))), 'bad-body');
  assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(good.subarray(0, good.length - 1))))), 'bad-body');
  for (const text of ['[1]', '{"nodes":[]}', 'not json', '{"v":1}']) {
    assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(await B.deflate(utf8(text)))))), 'bad-body', text);
  }
  assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(await B.deflate(Uint8Array.of(0xc3, 0x28, 0x7b)))))), 'bad-body');
  // inflating past 1 MiB is refused, not read
  const bomb = await B.deflate(utf8(`{"v":1,"nodes":{},"x":"${'a'.repeat(B.MAX_INFLATED)}"}`));
  assert.ok(bomb.length < B.MAX_BODY);
  assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(bomb)))), 'bad-body');
});

test('refused: a wrong format, not base64url, an empty payload', async () => {
  const good = await B.bodyOf(B.empty());
  assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(good), { format: 2 }))), 'bad-kind');
  assert.equal(await refusal(B.openBook(owner, ID, `${S.payload.slice(0, -1)}=`)), 'bad-size');
  assert.equal(await refusal(B.openBook(owner, ID, '')), 'bad-size');
  // another owner's key opens nothing on this ID
  const other = keyFromSeed(new Uint8Array(32).fill(9));
  assert.equal(await refusal(B.openBook(other, ID, S.payload)), 'tag');
});

for (const m of V.merges) {
  test(`merge: ${m.name}`, () => {
    const ab = B.merge(m.a, m.b);
    assert.equal(B.canonicalString(ab), m.merged_canonical);
    assert.deepEqual(ab, m.merged);
    assert.equal(B.canonicalString(B.merge(m.b, m.a)), m.merged_canonical, 'commutative');
    assert.equal(B.canonicalString(B.merge(ab, ab)), m.merged_canonical, 'idempotent');
    assert.equal(B.canonicalString(B.merge(ab, m.a)), m.merged_canonical, 'absorbs a');
    for (const [key, want] of Object.entries(m.listed)) assert.equal(B.listed(ab.nodes[key]), want, key);
  });
}

test('merge: equal t goes to the larger value, unknown fields and node keys are carried, null is smallest', () => {
  const K = 'A'.repeat(64);
  const a = { v: 1, at: 5, by: 'web', x: 1, nodes: { [K]: { added: null, removed: 3, extra: 'p', f: { name: ['Alpha', 10], zz: [1, 2], relayHears: { R: [{ hears: true, snr: -1 }, 4] } } } } };
  const b = { v: 1, at: 5, by: 'cli', y: 2, nodes: { [K]: { added: 4, removed: null, f: { name: ['Beta', 10], relayHears: { R: [{ hears: false, snr: -9 }, 4], Q: [{ hears: true, snr: 0 }, 1] } } } } };
  const m = B.merge(a, b);
  assert.equal(B.canonicalString(m), B.canonicalString(B.merge(b, a)));
  assert.deepEqual(m.nodes[K].f.name, ['Beta', 10]);
  assert.deepEqual(m.nodes[K].f.relayHears.R, [{ hears: true, snr: -1 }, 4]);
  assert.deepEqual(m.nodes[K].f.relayHears.Q, [{ hears: true, snr: 0 }, 1]);
  assert.deepEqual(m.nodes[K].f.zz, [1, 2]);
  assert.equal(m.nodes[K].extra, 'p');
  assert.equal(m.x, 1);
  assert.equal(m.y, 2);
  assert.deepEqual([m.nodes[K].added, m.nodes[K].removed], [4, 3]);
  assert.equal(B.listed(m.nodes[K]), true);
  assert.equal(m.by, 'web'); // equal at: the larger canonical `by`
  assert.equal(B.listed({ added: 3, removed: 3 }), false);
  assert.equal(B.listed({ added: null, removed: null }), true);
  assert.equal(B.listed({}), true);
  assert.deepEqual(B.merge(null, null), B.empty());
});

test('same() ignores at and by only', () => {
  assert.ok(B.same({ ...S.doc, at: 1, by: 'ha' }, S.doc));
  assert.ok(!B.same({ ...S.doc, v: 2 }, S.doc));
  assert.ok(B.same(null, B.empty()));
});

test('prune: the fields of removed nodes go first, then the oldest removals, then TooBig', async () => {
  const hex = (i) => i.toString(16).toUpperCase().padStart(64, '0');
  const noise = (i) => toHex(owner.sign(utf8(`n${i}`)));
  const doc = B.empty('web', 1);
  for (let i = 0; i < 50; i++) doc.nodes[hex(i)] = { added: 1, removed: 100 + i, f: { name: [noise(i), 1], ver: [noise(i + 1000), 1] } };
  doc.nodes[hex(99)] = { added: 1, removed: null, f: { name: ['kept', 1] } };
  assert.deepEqual(await B.prune(B.empty()), B.empty());
  assert.ok(!(await B.fits(doc)));
  const out = await B.prune(doc);
  assert.ok(await B.fits(out));
  assert.ok(Object.values(out.nodes).filter((e) => !B.listed(e)).every((e) => !('f' in e)));
  assert.deepEqual(out.nodes[hex(99)], doc.nodes[hex(99)]);
  assert.equal(Object.keys(out.nodes).length, 51);
  // too many removals even without their fields: the oldest go
  const many = B.empty('web', 1);
  for (let i = 0; i < 400; i++) many.nodes[toHex(owner.sign(utf8(`k${i}`))).slice(0, 64).toUpperCase()] = { added: 1, removed: 1000 + i };
  many.nodes[hex(99)] = { added: 1, removed: null, f: { name: ['kept', 1] } };
  const pruned = await B.prune(many);
  assert.ok(await B.fits(pruned));
  const left = Object.values(pruned.nodes).filter((e) => !B.listed(e)).map((e) => e.removed);
  assert.ok(left.length < 400 && left.length > 0);
  assert.equal(Math.min(...left), 1000 + 400 - left.length, 'the oldest removals went');
  assert.ok(pruned.nodes[hex(99)]);
  // listed nodes alone too big: nothing to drop
  const big = B.empty('web', 1);
  for (let i = 0; i < 60; i++) big.nodes[hex(i)] = { added: 1, removed: null, f: { name: [noise(i), 1], ver: [noise(i + 500), 1] } };
  await assert.rejects(B.prune(big), B.TooBig);
});

// A list no program writes, signed by the right key all the same. The same file and the same result are
// in mccontrol-cli, mccontrol-web and the Home Assistant integration: they share the list.
const ODD = JSON.parse(readFileSync(new URL('./book-odd.json', import.meta.url), 'utf8'));

test('what cannot be used is left out, and the rest of the list is read', async () => {
  const { doc } = await B.openBook(owner, ID, sealPlain(plainOf(await B.deflate(utf8(ODD.text)))));
  assert.deepEqual(doc, ODD.want);
  assert.deepEqual(B.clean(doc), doc);
  const [first, other] = ['1'.repeat(64), 'A'.repeat(64)];
  const nodes = Object.fromEntries([first, other].map((k) => [k, { added: 3, f: { name: ['Mine', 3] } }]));
  const merged = B.merge({ v: 1, at: 9, by: 'web', nodes }, doc);
  assert.deepEqual(merged.nodes[first], nodes[first]);
  assert.deepEqual(merged.nodes[other].f.name, ['Hill', 5]);
  assert.equal(merged.at, 9);
  assert.deepEqual(await B.prune(merged), merged);
  assert.deepEqual(B.clean(merged), merged);
});

test('a list nested too deep is refused, and brackets in a name do not count', async () => {
  for (const [depth, opens] of [[32, true], [33, false], [5000, false]]) {
    const text = `{"nodes":{},"name":"[[\\"${'['.repeat(40)}","x":${'['.repeat(depth - 1)}${']'.repeat(depth - 1)}}`;
    const got = await refusal(B.openBook(owner, ID, sealPlain(plainOf(await B.deflate(utf8(text))))));
    assert.equal(got, opens ? 'opened' : 'bad-body', `${depth} deep`);
  }
});

test('a list cut to size elsewhere by another program is not written again', async () => {
  const key = () => toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)), true);
  const nodes = Object.fromEntries(Array.from({ length: 240 }, (_, i) => [key(), { added: 1, removed: i < 120 ? null : 1000 + i, f: {} }]));
  const mine = { v: 1, at: 5, by: 'web', nodes };
  const server = { ...await B.prune(mine), at: 9, by: 'cli' };
  const gone = Object.keys(server.nodes).filter((k) => !B.listed(server.nodes[k])).sort((a, b) => nodes[a].removed - nodes[b].removed);
  const live = Object.keys(nodes).find((k) => B.listed(nodes[k]));
  assert.ok(gone.length > 1);
  assert.equal(await B.differs(mine, server), false);
  const { [gone[0]]: _one, ...shorter } = server.nodes; // the other program kept one removal less
  assert.equal(await B.differs(mine, { ...server, nodes: shorter }), false);
  const { [live]: _node, ...without } = shorter;
  assert.equal(await B.differs(mine, { ...server, nodes: without }), true, 'it lacks a node');
  assert.equal(await B.differs(mine, { ...server, nodes: { ...shorter, [gone[0]]: { added: 1 } } }), true, 'it lists a removed one');
  assert.equal(await B.differs(mine, { ...server, nodes: { ...shorter, [live]: { added: 1, f: { name: ['Old', 1] } } } }), true);
});

test('a removal the server has not heard of is not cut away', async () => {
  // the oldest goes first, but not while the server still lists that node: the program that lists it
  // would never hear of the removal, and the two would write over each other for ever
  const key = () => toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)), true);
  const nodes = Object.fromEntries(Array.from({ length: 280 }, (_, i) => [key(), { added: 1, removed: i < 120 ? null : 1000 + i, f: {} }]));
  const mine = { v: 1, at: 5, by: 'web', nodes };
  const [oldest, other] = Object.keys(nodes).filter((k) => !B.listed(nodes[k]));
  const server = { v: 1, at: 9, by: 'cli', nodes: { [oldest]: { added: 1, f: {} }, [other]: { added: 1, removed: 2 } } };
  assert.ok(!(oldest in (await B.prune(mine)).nodes));
  const out = await B.prune(mine, server);
  assert.ok(await B.fits(out));
  assert.ok(oldest in out.nodes && !(other in out.nodes));
  // many removed at once: as many as fit are told, the newest first, and the list is not too big
  const listing = { ...server, nodes: Object.fromEntries(Object.keys(nodes).map((k) => [k, { added: 1 }])) };
  const told = Object.values((await B.prune(mine, listing)).nodes).filter((e) => !B.listed(e)).map((e) => e.removed);
  assert.ok(told.length > 0);
  assert.equal(Math.min(...told), 1000 + 280 - told.length);
  // no room for even one of them: nothing is written, else the other program puts all back for ever
  const all = Object.entries(nodes);
  let n = all.length;
  const upTo = (count) => Object.fromEntries(all.slice(0, count).map(([k, e]) => [k, { ...e, removed: null }]));
  while (!await B.fits({ ...mine, nodes: upTo(n) })) n -= 1;
  const crowded = { ...mine, nodes: { ...Object.fromEntries(all), ...upTo(n) } };
  await assert.rejects(B.prune(crowded, listing), B.TooBig);
  assert.ok(Object.values((await B.prune(crowded, null)).nodes).every((e) => B.listed(e))); // nobody lists them: cut
});

test('a text without its last quote is looked through once, and a byte order mark is refused', async () => {
  // looked for again from every quote, this took a minute; the time is the test's own
  const began = performance.now();
  for (const end of ['', '\\']) {
    const text = `"${'\\"'.repeat(400000)}${end}`;
    assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(await B.deflate(utf8(text)))))), 'bad-body');
  }
  assert.ok(performance.now() - began < 5000);
  assert.equal(await refusal(B.openBook(owner, ID, sealPlain(plainOf(await B.deflate(utf8('\ufeff{"nodes":{}}')))))), 'bad-body');
});

test('a list that fits is compared whole', async () => {
  const mine = { v: 1, at: 5, by: 'web', nodes: { ['A'.repeat(64)]: { added: 1, removed: 2 } } };
  assert.equal(await B.differs(mine, { ...mine, at: 9, by: 'cli' }), false);
  assert.equal(await B.differs(mine, { ...mine, nodes: {} }), true, 'a removal the server has not heard of');
});

test('a field named as something every object has is merged like any other', () => {
  const node = (f) => ({ v: 1, at: 1, by: 'web', nodes: { ['A'.repeat(64)]: { added: 1, f } } });
  const merged = B.merge(node({ constructor: ['c', 5] }), node({ toString: ['t', 5] }));
  assert.deepEqual(merged.nodes['A'.repeat(64)].f, { constructor: ['c', 5], toString: ['t', 5] });
});
