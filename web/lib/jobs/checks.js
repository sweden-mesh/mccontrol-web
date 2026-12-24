// The checks before anything is signed: the deny list, the area-act rules, plain ASCII for old
// firmware, what each plane needs of the node (mcc3 its whole key, the old scheme an IATA code it
// learns by itself), and what the node's firmware admits. A port of the checks in
// mccontrol/actions.py's send and api/jobs.py's _vet, driven by rules.js (lib/data/).
//
// A refusal is { code, vars }: the screens say it through t(`send.why.${code}`, vars), so the
// same reason reads the same everywhere. `vars.detail` carries the deny list's own sentence.
import { isTransmit } from '../protocol/envelope.js';
import { squash } from '../protocol/text.js';
import { MESH } from '../protocol/constants.js';
import { MESH_AFTER_MINS, chooseRoad } from './road.js';
import { MESH_MAX_COMMAND } from '../protocol/mcc3.js';
import { oldRegion, scheme } from './scheme.js';

export class JobError extends Error {
  constructor(code, vars = {}, message = code) {
    super(message);
    this.code = code;
    this.vars = vars;
  }
}

const ascii = (text) => /^[\x00-\x7f]*$/.test(text);
const bytes = (text) => new TextEncoder().encode(text).length;

// Why every road `road` may take would refuse `text` to `device` (api/jobs.py's _refusal): over
// the mesh the repair allowance travels and a mesh-only node refuses what needs an uplink; auto
// refuses only what both roads refuse. A relay carries the mesh road's request, so its rules.
const meshMax = (rules, device) => (scheme(rules, device) === 'mcc3' ? MESH_MAX_COMMAND : MESH.max_command);

function roadRefusal(rules, text, device, road) {
  if (road === 'mqtt' || !device) return rules.refusal(text);
  const only = rules.deviceMeshOnly(device);
  const max = meshMax(rules, device);
  let onMesh = rules.meshRefusal(text, only);
  if (onMesh === null && bytes(text) > max) onMesh = `over the mesh a command is 1..${max} bytes`;
  return road === 'mesh' || road === 'relay' || only ? onMesh : (onMesh && rules.refusal(text));
}

// What the mesh road needs of the node before anything is signed (actions.send_mesh): a
// command of at most 59 bytes (57 to lou-20 and later, 0xC2), the node's whole key, firmware
// that speaks it.
export function meshBlocker(rules, text, device) {
  const name = device.name || device.node;
  const max = meshMax(rules, device);
  if (bytes(text) > max) return { code: 'meshTooLong', vars: { bytes: bytes(text), max } };
  if (!device.key || !/^[0-9A-Fa-f]{64}$/.test(device.key)) return { code: 'meshNoKey', vars: { name } };
  if (scheme(rules, device) === 'old' && rules.speaksMesh(device.ver) === false) return { code: 'meshOldFirmware', vars: { name, version: device.ver } };
  return null;
}

// Why `command` cannot go to `device` (or, with `area`, to each of the owner's nodes in that
// county, one sealed command each: there is no broadcast) by `road` ('mqtt', 'mesh', 'relay' or
// 'auto'), or null. An area act refuses a command that transmits, the mesh road and a relay.
export function blocker(rules, { command, device = null, area = null, road = 'mqtt' }) {
  const text = clockNow(squash(command));
  if (!text) return { code: 'empty', vars: {} };
  if (area && road === 'mesh') return { code: 'meshBroadcast', vars: {} };
  if (area && road === 'relay') return { code: 'relayOne', vars: {} };
  const denied = roadRefusal(rules, text, area ? null : device, area ? 'mqtt' : road);
  if (denied) return { code: 'denied', vars: { command: text, detail: denied } };
  if (area) return isTransmit(text) ? { code: 'broadcastTransmit', vars: { command: text } } : null;
  if (!device) return { code: 'noTarget', vars: {} };
  const only = rules.deviceMeshOnly(device);
  const plane = scheme(rules, device);
  if (plane === 'mcc3' && !(device.key && /^[0-9A-Fa-f]{64}$/.test(device.key))) {
    return { code: 'mcc3NoKey', vars: { name: device.name || device.node } };
  }
  if (plane === 'old' && !only && !oldRegion(device)) return { code: 'noRegion', vars: { name: device.name || device.node } };
  if (only && road === 'mqtt') return { code: 'meshOnlyNode', vars: { name: device.name || device.node } };
  if (road === 'mesh' || road === 'relay' || only) {
    const mesh = meshBlocker(rules, text, device);
    if (mesh) return mesh;
  }
  if (plane === 'old' && !ascii(text) && !rules.admitsUtf8(device.ver)) {
    return { code: 'oldAscii', vars: { name: device.name || device.node, version: device.ver || '?' } };
  }
  return null;
}

// Everything a send screen shows before the button: the blocker, the caution, the table entry the
// command stops short of a value for (incomplete), and what the
// node's firmware says about the command (admits: true | false | null when the version is not
// known; lacks: 'ar' | 'rc' | null; needs: the oldest tag that admits it), whether it goes
// encrypted (v2: the firmware opens it and the whole key is known), and for one node the road
// it would take now ({ road, why } from road.js, with what the device itself remembers).
export function preflight(rules, { command, device = null, area = null, road = 'mqtt', meshAfterMins = MESH_AFTER_MINS, now = Date.now() }) {
  const text = squash(command);
  const judged = clockNow(text);
  const block = blocker(rules, { command: text, device, area, road });
  const known = Boolean(device?.ver);
  let choice = null;
  if (!area && device && text) {
    try { choice = chooseRoad(rules, { device, command: judged, via: road, meshAfterMins, now }); } catch { choice = null; }
  }
  const onMesh = choice?.road === 'mesh' || choice?.road === 'relay';
  return Object.freeze({
    command: text,
    block,
    caution: text ? rules.caution(text) : null,
    incomplete: text ? rules.missingValue(text) : null,
    admits: known && text && !onMesh ? rules.admits(device.ver, judged) : null,
    lacks: known && text && !onMesh ? rules.lacks(device.ver, judged) : null,
    needs: text ? rules.needs(judged) : null,
    v2: Boolean(!area && !onMesh && device?.key && rules.speaksV2(device.ver) && scheme(rules, device) === 'old'),
    mcc3: Boolean(!area && device && scheme(rules, device) === 'mcc3'),
    read: text ? rules.isRead(text) : false,
    road: choice,
  });
}

// A set's steps with {arg} filled in; refuses a set that needs a value and has none.
export function fillSteps(steps, arg) {
  const value = String(arg || '').trim();
  if (steps.some((s) => s.includes('{arg}')) && !value) throw new JobError('needsArg', {}, 'this set needs a value for {arg}');
  return steps.map((s) => s.replaceAll('{arg}', value));
}

// `time now` as the node reads it, `time <epoch>`: this computer's clock, for a node whose own is
// behind (lou-20, the mesh road) or ahead (lou-21, either road). Anything else unchanged. Every
// check judges this form, and it is made again when a step goes out (actions.clock_now).
export function clockNow(command, now = Math.floor(Date.now() / 1000)) {
  return squash(command).toLowerCase() === 'time now' ? `time ${now}` : command;
}

// `at +<n>m|h|d <command>` or `at <YYYY-MM-DD> <HH:MM> <command>` (this computer's local time) as
// the node reads it, `at <epoch> <command>` (lou-23; actions.at_moment). Anything else unchanged.
const AT_RELATIVE = /^at \+([0-9]{1,6})([mhd]) (.+)$/i;
const AT_LOCAL = /^at ([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}) (.+)$/i;
const AT_UNIT_SECS = { m: 60, h: 3600, d: 86400 };

export function atMoment(command, now = Math.floor(Date.now() / 1000)) {
  const text = String(command || '').split(/\s+/).filter(Boolean).join(' ');
  let m = AT_RELATIVE.exec(text);
  if (m) return `at ${now + Number(m[1]) * AT_UNIT_SECS[m[2].toLowerCase()]} ${m[3]}`;
  m = AT_LOCAL.exec(text);
  if (m) {
    const [y, mo, d, h, mi] = m.slice(1, 6).map(Number);
    const moment = new Date(y, mo - 1, d, h, mi);
    if (moment.getFullYear() !== y || moment.getMonth() !== mo - 1 || moment.getDate() !== d
        || moment.getMinutes() !== mi) return command;
    return `at ${Math.floor(moment.getTime() / 1000)} ${m[6]}`;
  }
  return command;
}
