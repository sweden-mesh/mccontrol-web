// A node's first command key over an admin login, through the owner's companion (W-45; design:
// planning/mccontrol/first-key-admin-login-design-20261125.md). A keyless node opens no sealed
// command, so the key goes in as the repeater's own console would take it: log in as its admin,
// `set cmd.pubkey <the page's key>`, `set cmd on`, and on an Observer image a `reboot`.
//
//   const job = createFirstKey({ companion, ownerKeyHex, nodeKeyHex })
//   await job.login(password)   { result: 'admin' | 'guest' | 'failed' | 'silent', left, flood }
//   await job.setKey()          { reply, ok, reason, others }
//   await job.planeOn()         { reply, ok, reason, needsReboot, others }
//   await job.reboot()          { others }   (a reboot answers nothing)
//
// Each step is one press of the owner's and is never repeated by itself. At most LOGINS logins per
// node in WINDOW_MS (the repeater locks a sender out for 10 minutes after 5 wrong ones, and wrong
// looks like lost: both are silence). The password is a parameter of login() and nothing else: it
// is not kept, returned, logged or put in an error. No DOM.
import { utf8 } from '../bytes.js';
import { MAX_PASSWORD } from '../mesh/frames.js';

export const LOGINS = 3;
export const WINDOW_MS = 10 * 60 * 1000;
export const THROTTLE_AFTER = 5;           // wrong logins before the repeater refuses the companion (LoginThrottle.h)
export const REBOOT_WAIT_MS = 3000;        // how long the queue is read after a reboot (it answers nothing)

// Logins tried per node key, as times (ms); kept for the page's life only, never stored.
const tried = new Map();

export function loginsLeft(nodeKeyHex, now = Date.now(), book = tried) {
  const recent = (book.get(String(nodeKeyHex).toUpperCase()) || []).filter((t) => now - t < WINDOW_MS);
  return Math.max(0, LOGINS - recent.length);
}

function countLogin(nodeKeyHex, now, book) {
  const k = String(nodeKeyHex).toUpperCase();
  book.set(k, [...(book.get(k) || []).filter((t) => now - t < WINDOW_MS), now]);
}

// null, or why the page refuses the password before anything is sent: 'empty' | 'long'.
export function passwordProblem(password) {
  const n = utf8(String(password ?? '')).length;
  if (!n) return 'empty';
  if (n > MAX_PASSWORD) return 'long';
  return null;
}

// The firmware's answers to `set cmd.pubkey` and `set cmd on` (MqttControlLogic.h, MqttControl.cpp,
// MqttCommandHooks.cpp), as a reason word the page explains under the firmware's own line.
const REFUSALS = [
  [/^Err - a key is set/i, 'keySet'],
  [/^Err - the admin password is still the default/i, 'defaultPassword'],
  [/^Err - the admin password is under 8 characters/i, 'shortPassword'],
  [/^Err - the admin password equals the guest password/i, 'guestPassword'],
  [/^Err - use: set cmd\.pubkey/i, 'badKey'],
  [/^Err - no free slot/i, 'noSlot'],
  [/^Unknown command/i, 'unknownCommand'],
];

export function verdictOf(reply) {
  const text = String(reply ?? '').trim();
  if (!text) return { ok: false, reason: 'silent', needsReboot: false };
  if (/^OK\b/.test(text)) return { ok: true, reason: null, needsReboot: /reboot to apply/i.test(text) };
  for (const [re, reason] of REFUSALS) if (re.test(text)) return { ok: false, reason, needsReboot: false };
  return { ok: false, reason: 'other', needsReboot: false };
}

export class FirstKeyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;    // 'insecure' | 'password' | 'tries' | 'order' | 'key'
  }
}

export function createFirstKey({ companion, ownerKeyHex, nodeKeyHex, now = () => Date.now(), book = tried, waits = {} }) {
  const node = String(nodeKeyHex || '').toUpperCase();
  const owner = String(ownerKeyHex || '').toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(node)) throw new FirstKeyError('key', "the node's public key is 64 hex characters");
  if (!/^[0-9A-F]{64}$/.test(owner)) throw new FirstKeyError('key', 'there is no unlocked key to give the node');
  let admin = false;
  let keySet = false;

  return Object.freeze({
    node,
    get admin() { return admin; },

    async login(password) {
      if (!companion.secure) throw new FirstKeyError('insecure', 'an admin password never crosses a plain ws:// bridge');
      const problem = passwordProblem(password);
      if (problem) throw new FirstKeyError('password', problem === 'long' ? `the companion cuts a password to ${MAX_PASSWORD} bytes` : 'type the admin password');
      if (!loginsLeft(node, now(), book)) throw new FirstKeyError('tries', `${LOGINS} logins in 10 minutes already`);
      countLogin(node, now(), book);
      const out = await companion.login(node, password, { ms: waits.loginMs ?? null });
      admin = out.result === 'admin';
      return { result: out.result, flood: out.flood, left: loginsLeft(node, now(), book) };
    },

    async setKey() {
      if (!admin) throw new FirstKeyError('order', 'log in as the admin first');
      const out = await companion.cli(node, `set cmd.pubkey ${owner}`, { ms: waits.cliMs ?? null });
      const v = verdictOf(out.reply);
      keySet = v.ok;
      return { reply: out.reply, ...v, others: out.others };
    },

    async planeOn() {
      if (!keySet) throw new FirstKeyError('order', 'set the key first');
      const out = await companion.cli(node, 'set cmd on', { ms: waits.cliMs ?? null });
      return { reply: out.reply, ...verdictOf(out.reply), others: out.others };
    },

    async reboot() {
      if (!keySet) throw new FirstKeyError('order', 'set the key first');
      const out = await companion.cli(node, 'reboot', { ms: waits.rebootMs ?? REBOOT_WAIT_MS });
      return { others: out.others };
    },
  });
}
