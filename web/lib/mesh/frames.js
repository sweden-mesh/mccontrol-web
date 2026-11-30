// The MeshCore companion protocol, the few frames the mesh road needs: a pure codec, no I/O.
// Read from the companion firmware (examples/companion_radio/MyMesh.cpp, docs/companion_protocol.md)
// and checked against meshcore_py, which mccontrol/mesh.py drives.
//
//   app -> companion   01 03 "      " "mccontrol"       CMD_APP_START (reply 05 SELF_INFO)
//                      1E <key 32>                      CMD_GET_CONTACT_BY_KEY (03 CONTACT | 01 ERR)
//                      04                               CMD_GET_CONTACTS (02 n, 03 ... , 04)
//                      09 <key 32> type flags plen path(64) name(32) last_advert(4) lat(4) lon(4)
//                                                       CMD_ADD_UPDATE_CONTACT (00 OK | 01 ERR)
//                      39 <key 32> <body>               CMD_SEND_ANON_REQ (06 SENT | 01 ERR)
//   a node's first key over an admin login (W-45):
//                      1A <key 32> <password>           CMD_SEND_LOGIN (06 SENT | 01 ERR 2: not a contact)
//                      02 01 00 ts(4) <prefix 6> <text> CMD_SEND_TXT_MSG, text type 1: a console command (06 SENT)
//                      0A                               CMD_SYNC_NEXT_MESSAGE (10 v3 message | 11 v3 channel | 0A none)
//   companion -> app   06 flood(1) tag(4) timeout_ms(4 LE)          RESP_CODE_SENT
//                      8C 00 tag(4) <data>                          PUSH_CODE_BINARY_RESPONSE
//                      83                                           PUSH_CODE_MSG_WAITING
//                      85 perms(1) prefix(6) ...                    PUSH_CODE_LOGIN_SUCCESS (perms bit 0: admin)
//                      86 00 prefix(6)                              PUSH_CODE_LOGIN_FAIL
//                      10 snr res res prefix(6) plen type ts(4) text   RESP_CODE_CONTACT_MSG_RECV_V3
//                      11 snr res res channel plen type ts(4) text     RESP_CODE_CHANNEL_MSG_RECV_V3
//
// Codes below 0x80 answer the command just sent; 0x80 and up are pushes that may come at any
// time (adverts, log lines, a waiting message) and are never taken as an answer.
//
// Over BLE (the Nordic UART service) one write or notification is one frame. Over USB serial a
// frame is framed: '<' len(2 LE) payload to the companion, '>' len(2 LE) payload from it.
import { concat, fromHex, toHex, utf8 } from '../bytes.js';

export const NUS = Object.freeze({
  service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
  rx: '6e400002-b5a3-f393-e0a9-e50e24dcca9e',      // app -> companion (write)
  tx: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',      // companion -> app (notify)
});

export const CMD = Object.freeze({
  APP_START: 1, SEND_TXT_MSG: 2, GET_CONTACTS: 4, ADD_UPDATE_CONTACT: 9, SYNC_NEXT_MESSAGE: 10, SEND_LOGIN: 26,
  GET_CONTACT_BY_KEY: 30, SEND_ANON_REQ: 57,
});
export const RESP = Object.freeze({
  OK: 0, ERR: 1, CONTACTS_START: 2, CONTACT: 3, END_OF_CONTACTS: 4, SELF_INFO: 5, SENT: 6, CONTACT_MSG: 7, CHANNEL_MSG: 8,
  NO_MORE_MESSAGES: 10, DISABLED: 15, CONTACT_MSG_V3: 16, CHANNEL_MSG_V3: 17,
});
export const PUSH = Object.freeze({ MSG_WAITING: 0x83, LOGIN_SUCCESS: 0x85, LOGIN_FAIL: 0x86, BINARY_RESPONSE: 0x8c });
export const TXT_TYPE_CLI = 1;       // TXT_TYPE_CLI_DATA: a console command to a repeater, and its answer
export const MAX_PASSWORD = 15;      // the companion and the repeater cut a password to 15 bytes
export const ERR = Object.freeze({ UNSUPPORTED_CMD: 1, NOT_FOUND: 2, TABLE_FULL: 3, BAD_STATE: 4, FILE_IO: 5, ILLEGAL_ARG: 6 });

export const MAX_FRAME = 176;        // MAX_FRAME_SIZE in the companion
export const PATH_SIZE = 64;         // MAX_PATH_SIZE
export const NAME_SIZE = 32;
export const OUT_PATH_UNKNOWN = 0xff; // a contact with no path: requests flood
export const ADV_TYPE_REPEATER = 2;
export const SERIAL_BAUD = 115200;
const TO_COMPANION = 0x3c;           // '<'
const FROM_COMPANION = 0x3e;         // '>'

const key32 = (keyHex) => {
  const key = fromHex(String(keyHex || ''));
  if (key.length !== 32) throw new Error("a companion frame needs the node's whole 32-byte key");
  return key;
};

const u32 = (n) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n >>> 0, true);
  return out;
};

// UTF-8 of `text` cut to at most `max` bytes on a character boundary.
export function utf8Cut(text, max) {
  let out = utf8(text);
  if (out.length <= max) return out;
  let end = max;
  while (end > 0 && (out[end] & 0xc0) === 0x80) end -= 1;
  out = out.subarray(0, end);
  return out;
}

export const appStart = (name = 'mccontrol') => concat(Uint8Array.of(CMD.APP_START, 3), utf8('      '), utf8(name));
export const getContactByKey = (keyHex) => concat(Uint8Array.of(CMD.GET_CONTACT_BY_KEY), key32(keyHex));
export const getContacts = () => Uint8Array.of(CMD.GET_CONTACTS);

// A repeater with no path, as mccontrol/mesh.py adds it: the first request floods, and the
// node's path return teaches the companion a path for the next one. The name is cut to 31 bytes.
export function addContact(keyHex, name, now = Math.floor(Date.now() / 1000)) {
  const nameBytes = new Uint8Array(NAME_SIZE);
  nameBytes.set(utf8Cut(name || String(keyHex).slice(0, 8), NAME_SIZE - 1));
  return concat(Uint8Array.of(CMD.ADD_UPDATE_CONTACT), key32(keyHex),
    Uint8Array.of(ADV_TYPE_REPEATER, 0, OUT_PATH_UNKNOWN), new Uint8Array(PATH_SIZE), nameBytes,
    u32(now), u32(0), u32(0));
}

export const sendAnonReq = (keyHex, body) => concat(Uint8Array.of(CMD.SEND_ANON_REQ), key32(keyHex), body);

// An admin login. The password is never cut here: one longer than 15 bytes would log in as
// something else, so it is refused (the page says so before it gets here).
export function sendLogin(keyHex, password) {
  const pw = utf8(String(password ?? ''));
  if (!pw.length) throw new Error('an admin login needs a password');
  if (pw.length > MAX_PASSWORD) throw new Error(`a password is at most ${MAX_PASSWORD} bytes`);
  return concat(Uint8Array.of(CMD.SEND_LOGIN), key32(keyHex), pw);
}

// One console command to a repeater the companion is logged in to. The companion puts its own
// clock in the message (MyMesh.cpp: CLI data uses the radio's RTC), so `ts` only fills the field.
export function sendCli(keyHex, text, ts = Math.floor(Date.now() / 1000)) {
  const body = utf8(String(text || ''));
  if (!body.length) throw new Error('an empty console command');
  const frame = concat(Uint8Array.of(CMD.SEND_TXT_MSG, TXT_TYPE_CLI, 0), u32(ts), key32(keyHex).subarray(0, 6), body);
  if (frame.length > MAX_FRAME) throw new Error(`a console command is at most ${MAX_FRAME - 13} bytes`);
  return frame;
}

export const syncNext = () => Uint8Array.of(CMD.SYNC_NEXT_MESSAGE);

const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const cString = (bytes) => {
  const end = bytes.indexOf(0);
  return new TextDecoder('utf-8').decode(end < 0 ? bytes : bytes.subarray(0, end));
};

// One frame from the companion, as { code, push, kind, ... }.
export function parseFrame(frame) {
  const f = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
  if (!f.length) return { code: null, push: false, kind: 'empty' };
  const code = f[0];
  const push = code >= 0x80;
  if (code === RESP.OK) return { code, push, kind: 'ok' };
  if (code === RESP.ERR) return { code, push, kind: 'error', error: f.length > 1 ? f[1] : null };
  if (code === RESP.DISABLED) return { code, push, kind: 'disabled' };
  if (code === RESP.SELF_INFO && f.length >= 36) {
    return { code, push, kind: 'selfInfo', publicKey: toHex(f.subarray(4, 36), true),
      name: f.length > 58 ? cString(f.subarray(58)) : '' };
  }
  if (code === RESP.CONTACTS_START) return { code, push, kind: 'contactsStart', count: f.length >= 5 ? view(f).getUint32(1, true) : null };
  if (code === RESP.END_OF_CONTACTS) return { code, push, kind: 'contactsEnd' };
  if (code === RESP.CONTACT && f.length >= 1 + 32 + 3 + PATH_SIZE + NAME_SIZE) {
    const plen = f[35];
    return {
      code, push, kind: 'contact', publicKey: toHex(f.subarray(1, 33), true), type: f[33], flags: f[34],
      // 0xFF: no path, a request floods; else the low six bits are the hops
      hops: plen === OUT_PATH_UNKNOWN ? -1 : plen & 0x3f,
      name: cString(f.subarray(36 + PATH_SIZE, 36 + PATH_SIZE + NAME_SIZE)),
    };
  }
  if (code === RESP.SENT && f.length >= 10) {
    return { code, push, kind: 'sent', flood: f[1] === 1, tag: toHex(f.subarray(2, 6), true), timeoutMs: view(f).getUint32(6, true) };
  }
  if (code === PUSH.BINARY_RESPONSE && f.length >= 6) {
    return { code, push, kind: 'binaryResponse', tag: toHex(f.subarray(2, 6), true), data: f.slice(6) };
  }
  if (code === PUSH.MSG_WAITING) return { code, push, kind: 'msgWaiting' };
  if (code === PUSH.LOGIN_SUCCESS && f.length >= 8) {
    return { code, push, kind: 'loginSuccess', admin: (f[1] & 1) === 1, prefix: toHex(f.subarray(2, 8), true) };
  }
  if (code === PUSH.LOGIN_FAIL && f.length >= 8) return { code, push, kind: 'loginFail', prefix: toHex(f.subarray(2, 8), true) };
  if (code === RESP.NO_MORE_MESSAGES) return { code, push, kind: 'noMoreMessages' };
  // A message from the companion's queue (v3 with SNR first, as app start asks for, or the old form).
  if ((code === RESP.CONTACT_MSG_V3 && f.length >= 16) || (code === RESP.CONTACT_MSG && f.length >= 13)) {
    const i = code === RESP.CONTACT_MSG_V3 ? 4 : 1;
    const type = f[i + 7];
    const text = f.subarray(i + 12 + (type === 2 ? 4 : 0));   // a signed message has the sender's 4 bytes first
    return { code, push, kind: 'message', from: toHex(f.subarray(i, i + 6), true), hops: f[i + 6] === OUT_PATH_UNKNOWN ? -1 : f[i + 6],
      type, ts: view(f).getUint32(i + 8, true), text: new TextDecoder('utf-8').decode(text) };
  }
  if ((code === RESP.CHANNEL_MSG_V3 && f.length >= 11) || (code === RESP.CHANNEL_MSG && f.length >= 8)) {
    const i = code === RESP.CHANNEL_MSG_V3 ? 4 : 1;
    return { code, push, kind: 'channelMessage', channel: f[i], ts: view(f).getUint32(i + 3, true),
      text: new TextDecoder('utf-8').decode(f.subarray(i + 7)) };
  }
  return { code, push, kind: push ? 'push' : 'other' };
}

// -- USB serial framing -----------------------------------------------------------------------

export function serialFrame(payload) {
  if (payload.length > MAX_FRAME) throw new Error(`a companion frame is at most ${MAX_FRAME} bytes`);
  return concat(Uint8Array.of(TO_COMPANION, payload.length & 0xff, payload.length >> 8), payload);
}

// Bytes from the companion's serial port in, whole frames out. Anything before a '>' (a boot
// message, debug text) is skipped.
export function serialDeframer() {
  let buf = new Uint8Array(0);
  return {
    push(chunk) {
      buf = concat(buf, chunk);
      const frames = [];
      for (;;) {
        const start = buf.indexOf(FROM_COMPANION);
        if (start < 0) { buf = new Uint8Array(0); break; }
        if (start > 0) buf = buf.slice(start);
        if (buf.length < 3) break;
        const len = buf[1] | (buf[2] << 8);
        if (len === 0 || len > MAX_FRAME) { buf = buf.slice(1); continue; }
        if (buf.length < 3 + len) break;
        frames.push(buf.slice(3, 3 + len));
        buf = buf.slice(3 + len);
      }
      return frames;
    },
  };
}
