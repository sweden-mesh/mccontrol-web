// The demo's companion radio for "Give a node its first key" (W-45, operator 2026-11-30: a keyless
// demo node shows the flow). A link at the frame level, as ble.js and serial.js give one, that answers
// the companion frames the flow sends (examples/companion_radio/MyMesh.cpp) and plays two keyless
// repeaters behind it, in the repeater firmware's words (MqttControlLogic.h, MqttControl.cpp,
// MqttCommandHooks.cpp). Nothing here is a radio, and nothing leaves the page. No DOM.
//
//   demoCompanionLink({ delayMs })   the link; openCompanion(link) opens it as any other
//   DEMO_KEYLESS                     the two nodes: { name, key, admin, guest, refusal }
//
// DEMO-Ödetorp takes the key: admin password `demo-admin`, guest password `demo-guest`; any other
// is silence, as on a real node. DEMO-Bäckhult still has the default admin password, so it refuses
// the key with the firmware's line. A chat message waits in the companion's queue from the start,
// so the flow shows what it does with messages that are not its own.
import { sha256 } from '../../vendor/noble-hashes/sha2.js';
import { concat, fromHex, toHex, utf8 } from '../bytes.js';
import { keyFromSeed } from '../key/handle.js';
import { CMD, ERR, PUSH, RESP, TXT_TYPE_CLI } from '../mesh/frames.js';

const keyOf = (name) => keyFromSeed(sha256(utf8(`mccontrol demo node ${name}`))).publicKeyHex.toUpperCase();

export const DEMO_KEYLESS = Object.freeze([
  Object.freeze({ name: 'DEMO-Ödetorp', key: keyOf('DEMO-Ödetorp'), hops: 2, admin: 'demo-admin', guest: 'demo-guest', refusal: null }),
  Object.freeze({ name: 'DEMO-Bäckhult', key: keyOf('DEMO-Bäckhult'), hops: 1, admin: 'password', guest: '',
    refusal: 'Err - the admin password is still the default: change it first (password <new>)' }),
]);
const FRIEND = Object.freeze({ name: 'DEMO-Ada', key: keyOf('DEMO-Ada'), text: 'Ses vid masten på lördag?' });

const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, true); return b; };
const name32 = (s) => { const b = new Uint8Array(32); b.set(utf8(s).subarray(0, 31)); return b; };

export function demoCompanionLink({ delayMs = 1200, now = () => Math.floor(Date.now() / 1000) } = {}) {
  let frameFn = () => {};
  const closers = [];
  let open = true;
  let tag = 0x0de70000;
  const queue = [];                 // frames for CMD_SYNC_NEXT_MESSAGE, oldest first
  const state = new Map(DEMO_KEYLESS.map((n) => [n.key, { admin: false, key: null, plane: false }]));
  const emit = (bytes, ms = 0) => setTimeout(() => { if (open) frameFn(bytes); }, ms);
  const message = (key, type, text) => concat(Uint8Array.of(RESP.CONTACT_MSG_V3, 24, 0, 0), fromHex(key).subarray(0, 6),
    Uint8Array.of(0xff, type), u32(now()), utf8(text));
  const enqueue = (frame, ms) => setTimeout(() => { if (!open) return; queue.push(frame); frameFn(Uint8Array.of(PUSH.MSG_WAITING)); }, ms);
  queue.push(message(FRIEND.key, 0, FRIEND.text));

  const contact = (n) => concat(Uint8Array.of(RESP.CONTACT), fromHex(n.key), Uint8Array.of(2, 0, n.hops), new Uint8Array(64),
    name32(n.name), u32(0), u32(0), u32(0), u32(0));
  const byPrefix = (prefix) => DEMO_KEYLESS.find((n) => n.key.startsWith(toHex(prefix, true)));

  // What a keyless node answers on its console, as the firmware words it.
  function consoleAnswer(n, text) {
    const s = state.get(n.key);
    if (!s.admin) return null;                       // a guest's command gets no reply (MyMesh.cpp)
    const m = /^set cmd\.pubkey (\S+)$/.exec(text);
    if (m) {
      if (n.refusal) return n.refusal;
      if (s.key) return 'Err - a key is set: replace or clear it over USB';
      if (!/^[0-9a-fA-F]{64}$/.test(m[1])) return 'Err - use: set cmd.pubkey <64 hex characters, the PUBLIC key>';
      s.key = m[1].toUpperCase();
      return 'OK';
    }
    if (text === 'set cmd on') { s.plane = true; return 'OK - slot 3, preset mccontrol, packets on; reboot to apply'; }
    if (text === 'reboot') return null;
    return 'Unknown command';
  }

  return {
    kind: 'demo',
    label: 'DEMO-Companion',
    secure: true,
    onFrame(fn) { frameFn = fn; },
    onClose(fn) { closers.push(fn); },
    async close() { if (!open) return; open = false; for (const fn of closers) fn(); },
    async write(frame) {
      if (!open) throw new Error('the demo companion is closed');
      const code = frame[0];
      if (code === CMD.APP_START) {
        emit(concat(Uint8Array.of(RESP.SELF_INFO, 1, 22, 22), fromHex(keyOf('DEMO-Companion')), new Uint8Array(22), utf8('DEMO-Companion')));
      } else if (code === CMD.GET_CONTACTS) {
        emit(concat(Uint8Array.of(RESP.CONTACTS_START), u32(DEMO_KEYLESS.length)));
        for (const n of DEMO_KEYLESS) emit(contact(n));
        emit(Uint8Array.of(RESP.END_OF_CONTACTS));
      } else if (code === CMD.GET_CONTACT_BY_KEY) {
        const n = DEMO_KEYLESS.find((x) => x.key === toHex(frame.subarray(1, 33), true));
        emit(n ? contact(n) : Uint8Array.of(RESP.ERR, ERR.NOT_FOUND));
      } else if (code === CMD.ADD_UPDATE_CONTACT) {
        emit(Uint8Array.of(RESP.OK));
      } else if (code === CMD.SEND_LOGIN) {
        const n = DEMO_KEYLESS.find((x) => x.key === toHex(frame.subarray(1, 33), true));
        if (!n) { emit(Uint8Array.of(RESP.ERR, ERR.NOT_FOUND)); return; }
        const t = u32((tag += 1));
        emit(concat(Uint8Array.of(RESP.SENT, 1), t, u32(4000)));
        const pw = new TextDecoder().decode(frame.subarray(33));
        const role = pw === n.admin ? 1 : n.guest && pw === n.guest ? 0 : null;
        if (role === null) return;                   // a wrong password: silence
        state.get(n.key).admin = role === 1;
        emit(concat(Uint8Array.of(PUSH.LOGIN_SUCCESS, role), fromHex(n.key).subarray(0, 6), u32(now()), Uint8Array.of(role ? 3 : 1, 1)), delayMs);
      } else if (code === CMD.SEND_TXT_MSG && frame[1] === TXT_TYPE_CLI) {
        const n = byPrefix(frame.subarray(7, 13));
        if (!n) { emit(Uint8Array.of(RESP.ERR, ERR.NOT_FOUND)); return; }
        emit(concat(Uint8Array.of(RESP.SENT, 0), u32(0), u32(3000)));
        const reply = consoleAnswer(n, new TextDecoder().decode(frame.subarray(13)));
        if (reply !== null) enqueue(message(n.key, TXT_TYPE_CLI, reply), delayMs);
      } else if (code === CMD.SYNC_NEXT_MESSAGE) {
        emit(queue.length ? queue.shift() : Uint8Array.of(RESP.NO_MORE_MESSAGES));
      } else {
        emit(Uint8Array.of(RESP.ERR, ERR.UNSUPPORTED_CMD));
      }
    },
  };
}
