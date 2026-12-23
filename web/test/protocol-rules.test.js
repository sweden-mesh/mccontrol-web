// The checks before signing reproduce Python's answers in test/vectors.json: deny list,
// cautions, reads, firmware rules, facts and command building.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rulesFrom } from '../lib/protocol/rules.js';
import { V, data } from './protocol-helpers.js';

const rules = rulesFrom({
  denylist: data('denylist'), cautions: data('cautions'), commands: data('commands'),
  firmware: data('firmware'), facts: data('facts'),
});
const table = data('commands').table;
const C = V.checks;

test('deny list', () => {
  for (const c of C.refusal) assert.equal(rules.refusal(c.command), c.refusal, JSON.stringify(c.command));
});

test("MeshCore 1.19's read-only password is refused like the guest password (lou-22)", () => {
  for (const command of ['get ro.password', 'set ro.password x', 'set ro.password']) {
    assert.notEqual(rules.refusal(command), null, command);
    assert.equal(rules.refusal(command), rules.refusal(command.replace('ro.', 'guest.')), command);
  }
  assert.equal(rules.refusal('get repeat'), null);
});

test('broadcast refusals', () => {
  for (const c of C.broadcast_refusal) assert.equal(rules.broadcastRefusal(c.command), c.refusal, JSON.stringify(c.command));
});

test('cautions', () => {
  for (const c of C.caution) assert.equal(rules.caution(c.command), c.caution, JSON.stringify(c.command));
});

test('reads', () => {
  for (const c of C.is_read) assert.equal(rules.isRead(c.command), c.read, JSON.stringify(c.command));
});

test('the oldest firmware that admits a command', () => {
  for (const c of C.needs) assert.equal(rules.needs(c.command), c.tag, JSON.stringify(c.command));
});

// `lou-20rc` (operator 2026-11-23): revision 20, and the features are the token after it.
test("a release candidate's revision is not the feature rc", () => {
  const arrc = 'esp32s3-v1.18.0-lou-20rc-arrc-observer-1d365aba';
  assert.equal(rules.revision(arrc), 20);
  assert.equal(rules.features(arrc), 'arrc');
  assert.equal(rules.features('nrf52840-v1.18.0-lou-20rc-ar-a8ab24d0'), 'ar');
  assert.equal(rules.features('nrf52840-v1.18.0-lou-20rc2-rc-a8ab24d0'), 'rc');
  assert.equal(rules.features('nrf52840-v1.18.0-lou-20-rc-9ccbb597'), 'rc');
});

// lou-21: an Observer node has one image. It keeps `arrc` in its name because everything here is
// read from that tag; a name without it would admit no command at all.
test('the one Observer image of lou-21 reads as auto-reply and remote control', () => {
  const full = 'esp32s3-v1.18.0-lou-21-arrc-observer-1a2b3c4';
  assert.equal(rules.revision(full), 21);
  assert.equal(rules.features(full), 'arrc');
  assert.equal(rules.admits(full, 'ver'), true);
  assert.equal(rules.admits(full, 'ota update'), true);
  assert.equal(rules.meshOnly(full), false);
  assert.equal(rules.canRelay(full), true);
  assert.equal(rules.meshOnly('nrf52840-v1.18.0-lou-21-arrc-1a2b3c4'), true);
  const untagged = 'esp32s3-v1.18.0-lou-21-observer-1a2b3c4';
  assert.equal(rules.features(untagged), '');
  assert.equal(rules.admits(untagged, 'ver'), false);     // why the tag stays
});

test('firmware rules per version', () => {
  for (const f of C.firmware) {
    const v = f.version;
    assert.equal(rules.revision(v), f.revision, v);
    assert.equal(rules.features(v), f.features, v);
    assert.equal(rules.entryFor(v).tag, f.entry, v);
    assert.equal(rules.speaksV2(v), f.speaks_v2, v);
    assert.equal(rules.admitsUtf8(v), f.admits_utf8, v);
    assert.equal(rules.privateSubtype(v), f.private_subtype, v);
    for (const [cmd, want] of Object.entries(f.admits)) assert.equal(rules.admits(v, cmd), want, `${v} ${cmd}`);
    for (const [cmd, want] of Object.entries(f.lacks)) assert.equal(rules.lacks(v, cmd), want, `${v} ${cmd}`);
  }
});

test('facts from answers', () => {
  for (const c of C.facts) assert.deepEqual(rules.parseFacts(c.command, c.reply), c.facts, c.command);
  assert.equal(rules.reader('version'), 'ver');
  assert.equal(rules.reader('autoreply.channel'), 'get autoreply');
  assert.equal(rules.reader('txdelay'), 'get txdelay');
});

test('command building', () => {
  for (const c of C.build) {
    const entry = table.find((e) => e.text === c.text);
    assert.equal(rules.build(entry, c.values), c.built, c.text);
  }
});

test('a setting with a value arrives with its name: set announce.low 3600 from lou-21', () => {
  const lou20 = 'nrf52-v1.18.0-lou-20-rc-1a2b3c4d', lou21 = 'nrf52-v1.18.0-lou-21-rc-1a2b3c4d';
  for (const c of ['set announce.low 3600', 'set announce.critical 0', 'get announce.low']) {
    assert.equal(rules.admits(lou20, c), false, c);
    assert.equal(rules.admits(lou21, c), true, c);
  }
  assert.equal(rules.admits(lou20, 'get relay'), true);
  assert.equal(rules.admits(lou20, 'get relay.guest'), false);
});

test('advert and advert.zerohop travel from lou-21, exactly (L21-I8)', () => {
  const lou20 = 'esp32s3-v1.18.0-lou-20-arrc-observer-1a2b3c4d', lou21 = 'esp32s3-v1.18.0-lou-21-arrc-observer-1a2b3c4d';
  for (const c of ['advert', 'advert.zerohop']) {
    assert.equal(rules.admits(lou20, c), false, c);
    assert.equal(rules.admits(lou21, c), true, c);
  }
  assert.equal(rules.admits(lou21, 'advert now'), false);
});

test("an Observer's alive names it in short, o-lou-..., and it still reads as an Observer that can relay", () => {
  // The firmware's 31-character alive field (2026-12-05); a beta tester's lou-22 Observers, 2026-12-19.
  for (const v of ['o-lou-22-asarrc-24b0b17', 'o-lou-22rc-asarrc-127d3347']) {
    assert.equal(rules.revision(v), 22, v);
    assert.equal(rules.features(v), 'asarrc', v);
    assert.equal(rules.meshOnly(v), false, v);
    assert.equal(rules.canRelay(v), true, v);
  }
  assert.equal(rules.meshOnly('lou-22-asarrc-'), true, 'a mesh-only alive stays mesh-only');
  assert.equal(rules.canRelay('lou-22-asarrc-'), false);
});

test('a gdpr image names -gdpr and no -observer, in ver and in its alive, and is an Observer build, not mesh only', () => {
  // lou-24's gdpr images (F21 T-06): read as mesh only, a gdpr node with Wi-Fi was filed as mesh only.
  for (const v of ['esp32s3-v1.19.0-lou-24-asarrc-gdpr-1a2b3c4', 'lou-24-asarrc-gdpr-1a2b3c4', 'lou-24rc6-asarrc-gdpr-1a2b3c4']) {
    assert.equal(rules.revision(v), 24, v);
    assert.equal(rules.meshOnly(v), false, v);
    assert.equal(rules.canRelay(v), true, v);
  }
  assert.equal(rules.meshOnly('nrf52840-v1.19.0-lou-24-asarrc-1a2b3c4'), true);
});
