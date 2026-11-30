// W-29g: the standard layout's node search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nodeMatches } from '../ui/standard/search.js';

const d = { name: 'SE-JKG-Väster-65c1', node: '9E8F7A6B', key: '9E8F7A6B' + 'ab'.repeat(28) };

test('name: substring, case and diacritics ignored', () => {
  assert.ok(nodeMatches(d, 'vaster'));
  assert.ok(nodeMatches(d, 'VÄST'));
  assert.ok(nodeMatches(d, '  '));
  assert.ok(!nodeMatches(d, 'öster'));
  assert.ok(nodeMatches({ name: 'SE-JKG-Öxnehaga-7316', node: '7A8B9C0D' }, 'oxne'));
});

test('hex: a prefix of the public key or the control id, not a substring', () => {
  assert.ok(nodeMatches(d, '9e8f7'));
  assert.ok(nodeMatches(d, '9E8F7A6BAB'));
  assert.ok(!nodeMatches(d, '7a6b'));
  assert.ok(nodeMatches({ name: 'x', node: '7A6B0000' }, '7a6b'));
});
