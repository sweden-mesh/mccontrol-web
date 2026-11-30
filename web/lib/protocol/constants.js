// The protocol's fixed numbers and tags. They are the firmware's, as envelope.py states them;
// test/protocol-envelope.test.js pins every one to lib/data/protocol.json, so a change in Python
// that is not made here turns the tests red.
export const TOPIC_PREFIX = 'meshcore/';
export const FIELD_SEP = '|';
export const V1 = 'v1';
export const V2 = 'v2';
export const R1 = 'r1';
export const R2 = 'r2';
export const R3 = 'r3';
export const SIG_HEX_LEN = 128;
export const MAX_PAYLOAD = 512;
export const MAX_TOPIC = 160;
export const MAX_COMMAND = 160;
export const MAX_FUTURE_SECS = 3600;
export const DEFAULT_TTL_SECS = 300;
export const NODE_HEX_LEN = 8;
export const KEY_HEX_LEN = 64;
export const V2_INFO = 'mccontrol-v2|';
export const V2_COMMAND_PADS = Object.freeze([64, 160]);
export const R3_PADS = Object.freeze([256, 512]);
export const TAG_LEN = 16;
export const DIR_COMMAND = 0x00;
export const DIR_RESULT = 0x01;
export const REGISTER_TOPIC = 'mccontrol/register';
export const REGISTER_VERSION = 'reg1';
export const TOKEN = Object.freeze({ username_prefix: 'v1_', lifetime_secs: 86400, client: 'mccontrol' });
// The mesh road (OTM-1 firmware, mccontrol/mesh.py): an anonymous request through the owner's
// companion radio. protocol.json's `mesh` pins these too.
export const MESH = Object.freeze({
  subtype: 0xc1, cmd_send_anon_req: 57, max_command: 59, head: 73, response_head: 9,
  mesh_only_region: 'mesh', clock_set_from: 1735689600,
  road: 'the lou-19 mesh road (sub-type 0xC1), which lou-20 also takes and lou-21 refuses; '
    + 'the 0xC2 road of lou-20 and later is in vectors/mcc3-vectors.json (constants, mesh_requests)',
});
