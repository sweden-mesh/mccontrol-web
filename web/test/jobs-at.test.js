// lou-23: `at +2h ...` and `at <date> <time> ...` turned into the epoch the node reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { atMoment } from '../lib/jobs/checks.js';

test('a relative or local at becomes the epoch', () => {
  assert.equal(atMoment('at +2h reboot', 1900000000), 'at 1900007200 reboot');
  assert.equal(atMoment('AT  +30m  get stats', 1900000000), 'at 1900001800 get stats');
  assert.equal(atMoment('at +1d set txdelay 0.5', 1900000000), 'at 1900086400 set txdelay 0.5');
  const want = Math.floor(new Date(2026, 11, 16, 3, 0).getTime() / 1000);
  assert.equal(atMoment('at 2026-12-16 03:00 reboot'), `at ${want} reboot`);
  assert.equal(atMoment('at 2026-12-16T03:00 reboot'), `at ${want} reboot`);
  for (const same of ['at 2026-13-40 03:00 reboot', 'at +2h', 'at 1900000000 reboot', 'get stats', 'at +2w ver']) {
    assert.equal(atMoment(same, 1900000000), same);
  }
});
