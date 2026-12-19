// A disabled road option tapped on a phone says why in a toast (no hover there for the tooltip).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tapWhy } from '../ui/tiles/node-view.js';

function fakeLabel() {
  const handlers = [];
  return { title: '', addEventListener: (type, fn) => { if (type === 'click') handlers.push(fn); }, tap: () => handlers.forEach((fn) => fn()) };
}
const ctxWith = (shown) => ({ notify: (text, opts) => shown.push([text, opts.kind]), signal: undefined });

test('a tap on a disabled option with a reason shows the reason', () => {
  const shown = [];
  const label = fakeLabel();
  const input = { disabled: true };
  tapWhy(ctxWith(shown), label, input);
  label.title = 'No relay: relaying is switched off on Meadow.';
  label.tap();
  assert.deepEqual(shown, [['No relay: relaying is switched off on Meadow.', 'info']]);
});

test('an enabled option, or a disabled one with no reason, shows nothing', () => {
  const shown = [];
  const label = fakeLabel();
  const input = { disabled: false };
  tapWhy(ctxWith(shown), label, input);
  label.title = 'stale reason';
  label.tap();
  input.disabled = true;
  label.title = '';
  label.tap();
  assert.deepEqual(shown, []);
});
