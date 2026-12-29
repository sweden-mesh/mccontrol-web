// Every sentence the key library refuses with has a text in the page's languages (W-106).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { keyText } from '../ui/key-errors.js';

const lib = new URL('../lib/key/', import.meta.url);
const texts = (lang) => JSON.parse(readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'));
const say = (lang) => (key, vars = {}) => {
  assert.ok(texts(lang)[key], `${lang}.json lacks ${key}`);
  return texts(lang)[key].replace(/\{(\w+)\}/g, (_, name) => {
    assert.ok(name in vars, `${key} needs ${name}`);
    return vars[name];
  });
};

// The sentences as they stand in the source; ${...} becomes 9, which fits a number and a word.
// A TypeError is for whoever writes the page, never for the person using it, and so is the one
// about auto-lock: the page offers only the choices the library takes.
const SENTENCE = /(?:new Error\(|\bCHANGED = )(['"`])((?:(?!\1).)+)\1/g;
const refusals = readdirSync(lib).filter((f) => f.endsWith('.js')).flatMap((f) =>
  [...readFileSync(new URL(f, lib), 'utf8').matchAll(SENTENCE)].map((m) => m[2].replace(/\$\{[^}]*\}/g, '9')))
  .filter((r) => !r.startsWith('Auto-lock is '));

test('the search finds the refusals, also those in back quotes and in a constant', () => {
  assert.ok(refusals.length >= 35, `${refusals.length} found`);
  for (const start of ['The key was changed in another tab', 'The passphrase needs at least 9', "The backup's public key"]) {
    assert.ok(refusals.some((r) => r.startsWith(start)), start);
  }
});

for (const sentence of new Set(refusals)) {
  test(`has a text in both languages: ${sentence}`, () => {
    const key = [];
    keyText((k) => { key.push(k); return k; }, new Error(sentence));
    assert.equal(key.length, 1, 'no text for it in ui/key-errors.js');
    const [en, sv] = ['en', 'sv'].map((lang) => keyText(say(lang), new Error(sentence)));
    assert.notEqual(en, sv);
    assert.notEqual(sv, sentence);
  });
}

test('no line of the table is left over', () => {
  const source = readFileSync(new URL('../ui/key-errors.js', import.meta.url), 'utf8');
  const lines = source.match(/^ {2}\[\/.*\],$/gm);
  const used = new Set();
  for (const r of refusals) keyText((k) => { used.add(k); return k; }, new Error(r));
  for (const line of lines) assert.ok(used.has(/'([\w.]+)'\],$/.exec(line)[1]), line);
});

test('the number and the version are said', () => {
  assert.match(keyText(say('sv'), new Error('The passphrase needs at least 8 characters.')), /minst 8 tecken/);
  assert.match(keyText(say('sv'), new Error('A backup of version 7; this mccontrol reads version 1.')), /version 7,/);
});

test('an error nobody has foreseen is shown as it is', () => {
  assert.equal(keyText(say('sv'), new Error('QuotaExceededError')), 'QuotaExceededError');
  assert.equal(keyText(say('sv'), 'just a string'), 'just a string');
  assert.equal(keyText(say('sv'), new Error('Say: There is no key in this browser')), 'Say: There is no key in this browser');
});

// Read from the source, since each of these lines needs its own way for the browser to fail.
test('no key screen shows the library\'s own sentence', () => {
  for (const file of ['key.js', 'key-rekey.js', 'unlock.js']) {
    const source = readFileSync(new URL(`../ui/screens/${file}`, import.meta.url), 'utf8');
    assert.match(source, /keyText\(t, /, file);
    for (const line of source.split('\n')) {
      assert.doesNotMatch(line, /(textContent = |notify\(|\}, )(ex|err)\??\.message/, `${file}: ${line.trim()}`);
    }
  }
});
