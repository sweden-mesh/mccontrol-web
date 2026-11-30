// W-45: a node's first key over an admin login through the companion. The frames (from the companion
// firmware, examples/companion_radio/MyMesh.cpp), the companion's login and console command against a
// fake link, the job's steps and refusals, the try limit, the plain ws:// refusal, the demo's keyless
// nodes, and the password kept out of everything but the one login frame. Nothing transmits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, fromHex, toHex, utf8 } from '../lib/bytes.js';
import {
  CMD, ERR, PUSH, RESP, TXT_TYPE_CLI, parseFrame, sendCli, sendLogin, syncNext,
} from '../lib/mesh/frames.js';
import { CompanionError, openCompanion } from '../lib/mesh/companion.js';
import { createUsbLog, isLogin } from '../lib/mesh/usblog.js';
import { serialFrame } from '../lib/mesh/frames.js';
import {
  FirstKeyError, LOGINS, WINDOW_MS, createFirstKey, loginsLeft, passwordProblem, verdictOf,
} from '../lib/jobs/firstkey.js';
import { DEMO_KEYLESS, demoCompanionLink } from '../lib/demo/companion.js';

const NODE = 'AB'.repeat(32);
const OWNER = 'CD'.repeat(32);
const PASSWORD = 'Sw0rdfish-42';
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, true); return b; };
const later = (fn, ms = 0) => setTimeout(fn, ms);
const FAST = { loginMs: 200, cliMs: 300, rebootMs: 50 };

// A companion with one keyless repeater behind it. `answers`: console text -> the node's reply (or
// null: no reply); `admin`/`guest`: its passwords (any other: silence); `queued`: frames already in
// the companion's message queue; `fail`: answer a login with PUSH_CODE_LOGIN_FAIL.
function fakeLink({ admin = PASSWORD, guest = 'guest-pass', answers = {}, queued = [], fail = false, secure } = {}) {
  let frameFn = () => {};
  const written = [];
  const queue = [...queued];
  const emit = (b, ms = 0) => later(() => frameFn(b), ms);
  const msg = (key, type, text) => concat(Uint8Array.of(RESP.CONTACT_MSG_V3, 20, 0, 0), fromHex(key).subarray(0, 6),
    Uint8Array.of(1, type), u32(1700000000), utf8(text));
  const link = {
    kind: secure === false ? 'network' : 'fake', secure, written, queue, msg,
    onFrame(fn) { frameFn = fn; },
    onClose() {},
    async close() {},
    async write(frame) {
      written.push(frame);
      const code = frame[0];
      if (code === CMD.APP_START) {
        emit(concat(Uint8Array.of(RESP.SELF_INFO, 1, 22, 22), new Uint8Array(32).fill(0xab), new Uint8Array(22), utf8('fake')));
      } else if (code === CMD.SEND_LOGIN) {
        emit(concat(Uint8Array.of(RESP.SENT, 1), u32(7), u32(1000)));
        emit(Uint8Array.of(0x88, 1, 2));                        // a log push, never an answer
        const pw = new TextDecoder().decode(frame.subarray(33));
        if (fail) { emit(concat(Uint8Array.of(PUSH.LOGIN_FAIL, 0), fromHex(NODE).subarray(0, 6)), 5); return; }
        if (pw === admin) emit(concat(Uint8Array.of(PUSH.LOGIN_SUCCESS, 3), fromHex(NODE).subarray(0, 6), u32(1), Uint8Array.of(3, 1)), 5);
        else if (pw === guest) emit(concat(Uint8Array.of(PUSH.LOGIN_SUCCESS, 0), fromHex(NODE).subarray(0, 6), u32(1), Uint8Array.of(1, 1)), 5);
      } else if (code === CMD.SEND_TXT_MSG) {
        emit(concat(Uint8Array.of(RESP.SENT, 0), u32(0), u32(800)));
        const text = new TextDecoder().decode(frame.subarray(13));
        const reply = text in answers ? answers[text] : 'Unknown command';
        if (reply !== null) later(() => { queue.push(msg(NODE, TXT_TYPE_CLI, reply)); frameFn(Uint8Array.of(PUSH.MSG_WAITING)); }, 10);
      } else if (code === CMD.SYNC_NEXT_MESSAGE) {
        emit(queue.length ? queue.shift() : Uint8Array.of(RESP.NO_MORE_MESSAGES));
      } else {
        emit(Uint8Array.of(RESP.ERR, ERR.UNSUPPORTED_CMD));
      }
    },
  };
  return link;
}

const OK_ANSWERS = { [`set cmd.pubkey ${OWNER}`]: 'OK', 'set cmd on': 'OK - slot 3, preset mccontrol, packets on; reboot to apply', reboot: null };

test('the frames the companion firmware reads for a login, a console command and the queue', () => {
  assert.equal(toHex(sendLogin(NODE, 'abc'), true), `1A${NODE}616263`);
  assert.throws(() => sendLogin(NODE, ''), /password/);
  assert.throws(() => sendLogin(NODE, 'x'.repeat(16)), /15 bytes/);
  assert.equal(sendLogin(NODE, 'å'.repeat(7)).length, 1 + 32 + 14);
  assert.throws(() => sendLogin(NODE, 'å'.repeat(8)), /15 bytes/, 'counted in bytes, not characters');
  // 02 type 1 attempt 0, the time, the node's first six bytes, the text
  assert.equal(toHex(sendCli(NODE, 'set cmd on', 0x01020304), true), `02010004030201${'AB'.repeat(6)}${toHex(utf8('set cmd on'), true)}`);
  assert.equal(toHex(syncNext(), true), '0A');
});

test('the login pushes, the waiting tickle and the queued messages parse', () => {
  const ok = parseFrame(concat(Uint8Array.of(0x85, 3), fromHex(NODE).subarray(0, 6), u32(9), Uint8Array.of(3, 1)));
  assert.deepEqual({ kind: ok.kind, admin: ok.admin, prefix: ok.prefix, push: ok.push }, { kind: 'loginSuccess', admin: true, prefix: 'AB'.repeat(6), push: true });
  assert.equal(parseFrame(concat(Uint8Array.of(0x85, 2), fromHex(NODE).subarray(0, 6))).admin, false, 'bit 0 is admin');
  assert.equal(parseFrame(concat(Uint8Array.of(0x86, 0), fromHex(NODE).subarray(0, 6))).kind, 'loginFail');
  assert.equal(parseFrame(Uint8Array.of(0x83)).kind, 'msgWaiting');
  assert.equal(parseFrame(Uint8Array.of(10)).kind, 'noMoreMessages');
  const m = parseFrame(concat(Uint8Array.of(16, 20, 0, 0), fromHex(NODE).subarray(0, 6), Uint8Array.of(0xff, 1), u32(5), utf8('OK')));
  assert.deepEqual({ kind: m.kind, from: m.from, hops: m.hops, type: m.type, ts: m.ts, text: m.text },
    { kind: 'message', from: 'AB'.repeat(6), hops: -1, type: 1, ts: 5, text: 'OK' });
  const old = parseFrame(concat(Uint8Array.of(7), fromHex(NODE).subarray(0, 6), Uint8Array.of(2, 0), u32(5), utf8('hej')));
  assert.deepEqual({ kind: old.kind, hops: old.hops, text: old.text }, { kind: 'message', hops: 2, text: 'hej' });
  const signed = parseFrame(concat(Uint8Array.of(16, 0, 0, 0), fromHex(NODE).subarray(0, 6), Uint8Array.of(0, 2), u32(5), Uint8Array.of(1, 2, 3, 4), utf8('hi')));
  assert.equal(signed.text, 'hi', 'a signed message has the sender\'s 4 bytes before the text');
  const ch = parseFrame(concat(Uint8Array.of(17, 0, 0, 0, 2, 0xff, 0), u32(5), utf8('#jkp hej')));
  assert.deepEqual({ kind: ch.kind, channel: ch.channel, text: ch.text }, { kind: 'channelMessage', channel: 2, text: '#jkp hej' });
});

test('a login: admin, guest, refused or silence, matched to the node by its key prefix', async () => {
  const c = await openCompanion(fakeLink({ guest: 'guest-pass' }));
  assert.deepEqual(await c.login(NODE, PASSWORD, { ms: 200 }), { result: 'admin', flood: true, timeoutMs: 1000 });
  assert.equal((await c.login(NODE, 'guest-pass', { ms: 200 })).result, 'guest');
  assert.equal((await c.login(NODE, 'wrong', { ms: 50 })).result, 'silent');
  const f = await openCompanion(fakeLink({ fail: true }));
  assert.equal((await f.login(NODE, PASSWORD, { ms: 200 })).result, 'failed');
});

test('a console command: its answer is read from the queue; the owner\'s other messages are handed back', async () => {
  const link = fakeLink({ answers: { ver: 'v1.18.0-lou-20' } });
  link.queue.push(link.msg('EE'.repeat(32), 0, 'a chat message for the owner'));
  link.queue.push(link.msg(NODE, 0, 'the node chatting, not its console'));
  const c = await openCompanion(link);
  const out = await c.cli(NODE, 'ver', { ms: 500, pollMs: 20 });
  assert.equal(out.reply, 'v1.18.0-lou-20');
  assert.deepEqual(out.others.map((m) => m.text), ['a chat message for the owner', 'the node chatting, not its console']);
  const quiet = await c.cli(NODE, 'reboot', { ms: 60, pollMs: 20 });
  assert.equal(quiet.reply, 'Unknown command', 'the fake answers unknown commands');
  const none = await openCompanion(fakeLink({ answers: { reboot: null } }));
  assert.equal((await none.cli(NODE, 'reboot', { ms: 60, pollMs: 20 })).reply, null);
});

test('the queue is read only while an answer is awaited, never on its own', async () => {
  const link = fakeLink();
  link.queue.push(link.msg('EE'.repeat(32), 0, 'waiting'));
  const c = await openCompanion(link);
  await c.login(NODE, PASSWORD, { ms: 100 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(link.written.filter((f) => f[0] === CMD.SYNC_NEXT_MESSAGE).length, 0);
  assert.equal(link.queue.length, 1);
});

test('the whole flow: login, key, plane on, reboot', async () => {
  const link = fakeLink({ answers: OK_ANSWERS });
  const c = await openCompanion(link);
  const job = createFirstKey({ companion: c, ownerKeyHex: OWNER, nodeKeyHex: NODE, book: new Map(), waits: FAST });
  await assert.rejects(job.setKey(), (e) => e instanceof FirstKeyError && e.code === 'order');
  assert.deepEqual(await job.login(PASSWORD), { result: 'admin', flood: true, left: LOGINS - 1 });
  await assert.rejects(job.planeOn(), (e) => e.code === 'order', 'the plane waits for the key');
  const k = await job.setKey();
  assert.deepEqual({ reply: k.reply, ok: k.ok, reason: k.reason }, { reply: 'OK', ok: true, reason: null });
  const p = await job.planeOn();
  assert.equal(p.ok, true);
  assert.equal(p.needsReboot, true);
  await job.reboot();
  const texts = link.written.filter((f) => f[0] === CMD.SEND_TXT_MSG).map((f) => new TextDecoder().decode(f.subarray(13)));
  assert.deepEqual(texts, [`set cmd.pubkey ${OWNER}`, 'set cmd on', 'reboot']);
  assert.equal(link.written.filter((f) => f[0] === CMD.SEND_LOGIN).length, 1, 'one login, never repeated by itself');
});

test('each refusal of the firmware is named; its line is kept word for word', async () => {
  const cases = {
    'Err - a key is set: replace or clear it over USB': 'keySet',
    'Err - the admin password is still the default: change it first (password <new>)': 'defaultPassword',
    'Err - the admin password is under 8 characters: change it first (password <new>)': 'shortPassword',
    'Err - the admin password equals the guest password: change one first': 'guestPassword',
    'Err - use: set cmd.pubkey <64 hex characters, the PUBLIC key>': 'badKey',
    'Unknown command': 'unknownCommand',
    'Err - something new': 'other',
  };
  for (const [reply, reason] of Object.entries(cases)) {
    const c = await openCompanion(fakeLink({ answers: { [`set cmd.pubkey ${OWNER}`]: reply } }));
    const job = createFirstKey({ companion: c, ownerKeyHex: OWNER, nodeKeyHex: NODE, book: new Map(), waits: FAST });
    await job.login(PASSWORD);
    const r = await job.setKey();
    assert.deepEqual({ reply: r.reply, ok: r.ok, reason: r.reason }, { reply, ok: false, reason }, reply);
    await assert.rejects(job.planeOn(), (e) => e.code === 'order', 'no plane after a refused key');
  }
  assert.deepEqual(verdictOf('Err - no free slot 3-6: free one over USB'), { ok: false, reason: 'noSlot', needsReboot: false });
  assert.deepEqual(verdictOf('OK'), { ok: true, reason: null, needsReboot: false });
  assert.deepEqual(verdictOf(null), { ok: false, reason: 'silent', needsReboot: false });
});

test('a guest login goes no further; silence counts against the tries', async () => {
  const book = new Map();
  const c = await openCompanion(fakeLink({ answers: OK_ANSWERS }));
  const job = createFirstKey({ companion: c, ownerKeyHex: OWNER, nodeKeyHex: NODE, book, waits: FAST });
  assert.equal((await job.login('guest-pass')).result, 'guest');
  await assert.rejects(job.setKey(), (e) => e.code === 'order');
  const s = await job.login('wrong-one');
  assert.deepEqual({ result: s.result, left: s.left }, { result: 'silent', left: 1 });
});

test('three logins per node in ten minutes, then none until the window passes', async () => {
  const book = new Map();
  let now = 1_000_000;
  const link = fakeLink();
  const c = await openCompanion(link);
  const job = createFirstKey({ companion: c, ownerKeyHex: OWNER, nodeKeyHex: NODE, book, now: () => now, waits: { loginMs: 20 } });
  for (let i = 0; i < LOGINS; i += 1) await job.login('wrong');
  await assert.rejects(job.login(PASSWORD), (e) => e.code === 'tries');
  assert.equal(link.written.filter((f) => f[0] === CMD.SEND_LOGIN).length, LOGINS, 'the fourth is never sent');
  assert.equal(loginsLeft(NODE, now, book), 0);
  now += WINDOW_MS;
  assert.equal(loginsLeft(NODE.toLowerCase(), now, book), LOGINS);
  assert.equal((await job.login(PASSWORD)).result, 'admin');
});

test('no login over a plain ws:// bridge; the page refuses a password the companion would cut', async () => {
  const plain = await openCompanion(fakeLink({ secure: false }));
  assert.equal(plain.secure, false);
  const job = createFirstKey({ companion: plain, ownerKeyHex: OWNER, nodeKeyHex: NODE, book: new Map(), waits: FAST });
  await assert.rejects(job.login(PASSWORD), (e) => e.code === 'insecure');
  const tls = await openCompanion(fakeLink({ secure: true }));
  assert.equal(tls.secure, true, 'wss:// is secure');
  assert.equal((await openCompanion(fakeLink())).secure, true, 'USB and Bluetooth are direct');
  assert.equal(passwordProblem(''), 'empty');
  assert.equal(passwordProblem('x'.repeat(15)), null);
  assert.equal(passwordProblem('x'.repeat(16)), 'long');
  const c = await openCompanion(fakeLink());
  const j2 = createFirstKey({ companion: c, ownerKeyHex: OWNER, nodeKeyHex: NODE, book: new Map(), waits: FAST });
  await assert.rejects(j2.login('x'.repeat(16)), (e) => e.code === 'password' && !e.message.includes('xxxx'));
  assert.throws(() => createFirstKey({ companion: c, ownerKeyHex: OWNER, nodeKeyHex: 'nope' }), (e) => e.code === 'key');
});

test('the password is in the one login frame and nowhere else: not in the job, results, errors or the USB capture', async () => {
  const link = fakeLink({ answers: OK_ANSWERS });
  const c = await openCompanion(link);
  const job = createFirstKey({ companion: c, ownerKeyHex: OWNER, nodeKeyHex: NODE, book: new Map(), waits: FAST });
  const results = [await job.login(PASSWORD), await job.setKey(), await job.planeOn(), await job.reboot()];
  const pw = toHex(utf8(PASSWORD), true);
  const carrying = link.written.filter((f) => toHex(f, true).includes(pw));
  assert.equal(carrying.length, 1);
  assert.equal(carrying[0][0], CMD.SEND_LOGIN);
  assert.ok(!JSON.stringify(results).includes(PASSWORD));
  assert.ok(!JSON.stringify(job).includes(PASSWORD));
  for (const k of Object.keys(job)) assert.ok(!String(job[k]).includes(PASSWORD), k);
  const errors = [];
  for (const bad of [() => job.login(`${PASSWORD}${'x'.repeat(10)}`)]) { try { await bad(); } catch (e) { errors.push(e); } }
  assert.ok(errors.length && errors.every((e) => !e.message.includes(PASSWORD)));
  // the USB debug capture writes the login without its bytes, bare or framed for serial
  const log = createUsbLog({ enabled: true, now: () => 0 });
  log.bytes('out', serialFrame(sendLogin(NODE, PASSWORD)));
  log.bytes('out', sendLogin(NODE, PASSWORD));
  log.bytes('out', serialFrame(syncNext()));
  assert.ok(!log.text().includes(PASSWORD) && !log.text().toUpperCase().includes(pw));
  assert.match(log.lines[0], /admin login, the password not shown/);
  assert.match(log.lines[2], /3c 01 00 0a/, 'other frames are still shown');
  assert.equal(isLogin(serialFrame(syncNext())), false);
});

test('the demo: DEMO-Ödetorp takes the key, DEMO-Bäckhult refuses with the firmware\'s line, a chat message comes back', async () => {
  const c = await openCompanion(demoCompanionLink({ delayMs: 5 }));
  assert.equal(c.secure, true);
  const contacts = await c.contacts();
  assert.deepEqual(contacts.map((x) => x.name), DEMO_KEYLESS.map((n) => n.name));
  assert.ok(DEMO_KEYLESS.every((n) => n.name.startsWith('DEMO-')));
  const [odetorp, backhult] = DEMO_KEYLESS;
  const job = createFirstKey({ companion: c, ownerKeyHex: OWNER, nodeKeyHex: odetorp.key, book: new Map(), waits: FAST });
  assert.equal((await job.login('not-it')).result, 'silent');
  assert.equal((await job.login('demo-guest')).result, 'guest');
  assert.equal((await job.login('demo-admin')).result, 'admin');
  const k = await job.setKey();
  assert.equal(k.ok, true);
  assert.deepEqual(k.others.map((m) => m.text), ['Ses vid masten på lördag?']);
  assert.equal((await job.planeOn()).needsReboot, true);
  const b = createFirstKey({ companion: c, ownerKeyHex: OWNER, nodeKeyHex: backhult.key, book: new Map(), waits: FAST });
  assert.equal((await b.login('password')).result, 'admin');
  assert.equal((await b.setKey()).reason, 'defaultPassword');
  await c.close();
});

test('a node the companion does not know is said as such', async () => {
  const link = fakeLink();
  const orig = link.write;
  link.write = async (f) => (f[0] === CMD.SEND_LOGIN ? setTimeout(() => link._fn?.(Uint8Array.of(RESP.ERR, ERR.NOT_FOUND)), 0) : orig(f));
  const onFrame = link.onFrame;
  link.onFrame = (fn) => { link._fn = fn; onFrame(fn); };
  const c = await openCompanion(link);
  await assert.rejects(c.login(NODE, PASSWORD, { ms: 50 }), (e) => e instanceof CompanionError && e.code === 'notContact');
});
