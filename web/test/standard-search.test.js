// W-29g: the standard layout's node search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nodeMatches } from '../ui/standard/search.js';

const d = { name: 'SE-JKG-Väster-64bd', node: '64BD6AF7', key: '64BD6AF7' + 'ab'.repeat(28) };

test('name: substring, case and diacritics ignored', () => {
  assert.ok(nodeMatches(d, 'vaster'));
  assert.ok(nodeMatches(d, 'VÄST'));
  assert.ok(nodeMatches(d, '  '));
  assert.ok(!nodeMatches(d, 'öster'));
  assert.ok(nodeMatches({ name: 'SE-JKG-Öxnehaga-fb4a', node: 'FB4A2EE5' }, 'oxne'));
});

test('hex: a prefix of the public key or the control id, not a substring', () => {
  assert.ok(nodeMatches(d, '64bd6'));
  assert.ok(nodeMatches(d, '64BD6AF7AB'));
  assert.ok(!nodeMatches(d, 'd12c'));
  assert.ok(nodeMatches({ name: 'x', node: 'D12C0000' }, 'd12c'));
});
