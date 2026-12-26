// ui/companion-session.js over a bridge: what the owner is told when it does not connect (W-31g).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect, disconnect, state } from '../ui/companion-session.js';
import { concat, utf8 } from '../lib/bytes.js';
import { CMD, RESP } from '../lib/mesh/frames.js';

const texts = ['en', 'sv'].map((l) => JSON.parse(readFileSync(new URL(`../i18n/${l}.json`, import.meta.url), 'utf8')));

// A bridge that opens (or closes with `refuse` before it does) and answers the app's start with a
// companion's name, or closes with `closeAtStart`, as mccontrol-bridge does when it reaches no radio.
function bridge({ refuse, closeAtStart }) {
  globalThis.WebSocket = class {
    constructor() {
      this.readyState = 0;
      setTimeout(() => { if (refuse) this.end(refuse); else { this.readyState = 1; this.onopen({}); } }, 0);
    }
    end(code) { this.readyState = 3; this.onclose({ code }); }
    send(data) {
      if (data[0] !== CMD.APP_START) return;
      const self = concat(Uint8Array.of(RESP.SELF_INFO, 1, 22, 22), new Uint8Array(32).fill(0xab), new Uint8Array(22), utf8('Bench'));
      setTimeout(() => (closeAtStart ? this.end(closeAtStart) : this.onmessage({ data: self.buffer.slice(0) })), 0);
    }
    close() { if (this.readyState !== 3) setTimeout(() => this.end(1000), 0); }
  };
}
const go = () => connect('network', { address: 'ws://10.0.0.5:8765' });

test('a bridge that reaches no companion is said to reach none, not "the companion disconnected"', async () => {
  bridge({ closeAtStart: 1011 });
  const s = await go();
  assert.deepEqual([s.status, s.errorKey], ['error', 'companion.net.companion']);
  for (const t of texts) assert.ok(t[s.errorKey]);
});

test('every other reason a bridge closes with during the start is said too', async () => {
  for (const [code, key] of [[1008, 'token'], [1013, 'busy'], [1009, 'tooBig']]) {
    bridge({ closeAtStart: code });
    assert.equal((await go()).errorKey, `companion.net.${key}`);
  }
});

test('a bridge that closes without a known reason leaves the companion\'s own words', async () => {
  bridge({ closeAtStart: 1000 });
  const s = await go();
  assert.deepEqual([s.status, s.errorKey], ['error', '']);
  assert.match(s.error, /companion/i);
});

test('one that never opens: the text names the other page, which a browser cannot tell apart', async () => {
  bridge({ refuse: 1006 });
  const s = await go();
  assert.equal(s.errorKey, 'companion.net.unreachable');
  assert.match(texts[0][s.errorKey], /another page is already attached/);
  assert.match(texts[1][s.errorKey], /en annan sida är redan ansluten/);
});

test('after a failure the next try connects, and the reason is gone', async () => {
  bridge({ closeAtStart: 1011 });
  await go();
  bridge({});
  const s = await go();
  assert.deepEqual([s.status, s.name, s.error, s.errorKey], ['connected', 'Bench', '', '']);
  await disconnect();
  assert.equal(state().status, 'none');
});
