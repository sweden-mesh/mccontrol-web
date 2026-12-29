// Every sentence the key library refuses with has a text in the page's languages (W-106).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { keyText, knownText } from '../ui/key-errors.js';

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
const files = readdirSync(lib).filter((f) => f.endsWith('.js')).map((f) => readFileSync(new URL(f, lib), 'utf8'));
const db = readFileSync(new URL('../lib/store/db.js', import.meta.url), 'utf8');   // a key replacement keeps its notes there
const SENTENCE = /(?:\b\w*Error\(\s*|\bCHANGED = )(['"`])((?:(?!\1).)+)\1/g;
const refusals = [...new Set([...files, db].flatMap((s) => [...s.matchAll(SENTENCE)].map((m) => m[2].replace(/\$\{[^}]*\}/g, '9'))))];

// Which text each one gets, written out by hand: a table that gives the wrong text would else pass.
const WANTED = {
  'The passphrase is wrong, or the file was changed.': 'unlock.wrong',
  'The passphrase needs at least 9 characters.': 'unlock.problem.short',
  'The key was changed in another tab. Nothing was saved; try again.': 'keyerr.changed',
  'This browser already holds a key. Replacing it silences every node set up with it.': 'keyerr.exists',
  'There is no key in this browser.': 'keyerr.none',
  'The key is locked.': 'send.locked',
  'this key is locked': 'send.locked',
  'A key replacement is under way. Finish or abort it first.': 'keyerr.replacing',
  'A key replacement is already under way.': 'keyerr.replacing',
  'No key replacement is under way.': 'keyerr.notReplacing',
  'That is the key in use.': 'keyerr.inUse',
  'No such replaced key is kept here.': 'keyerr.noReplaced',
  'The key store refused the change.': 'keyerr.store',
  'The browser refused to store the change.': 'keyerr.full',
  'A backup needs a passphrase.': 'unlock.problem.empty',
  'This is not an mccontrol key backup.': 'unlock.kind.unknown',
  'The file is not valid JSON.': 'unlock.kind.unknown',
  'The file holds neither a backup nor the 64 hex characters of a seed.': 'unlock.kind.unknown',
  'A backup of version 9; this mccontrol reads version 9.': 'keyerr.backupVersion',
  "The backup's 9 is not 9 bytes of hex.": 'keyerr.backupDamaged',
  'The backup uses 9/9; this mccontrol reads 9/9.': 'keyerr.backupDamaged',
  "The backup's iteration count is out of range.": 'keyerr.backupDamaged',
  "The backup's public key does not match the key inside it.": 'keyerr.backupDamaged',
  'This browser cannot unlock with a fingerprint or face.': 'keyerr.fpNone',
  'No passkey was made.': 'keyerr.fpNotMade',
  'The passkey works, but this browser did not hand over its secret, so it cannot unlock the key here. The passphrase still does.': 'keyerr.fpUnusable',
  'The passkey gave a different secret the second time; it cannot unlock the key.': 'keyerr.fpUnusable',
  'The passkey did not hand over its secret. Unlock with the passphrase.': 'unlock.fingerprintFailed',
  'That passkey does not open this key. Unlock with the passphrase.': 'unlock.fingerprintFailed',
  'Fingerprint or face unlock is not set up.': 'keyerr.fpOff',
};
// For whoever writes the page, never met by the person using it.
const OURS = ['no store named 9', 'a record needs an owner and an id', 'a seed is 32 bytes', 'a keyring needs a storage', 'Auto-lock is 5, 15 or 60 minutes, or when the tab closes.'];

test('the list above is what the library says, no more and no less', () => {
  assert.deepEqual(refusals.filter((r) => !OURS.includes(r)).sort(), Object.keys(WANTED).filter((k) => refusals.includes(k)).sort());
  assert.deepEqual(Object.keys(WANTED).filter((k) => !refusals.includes(k)), []);
});

// A refusal written in a way the search above does not know would slip by it.
test('every throw and reject in the library has a sentence, or passes on what it was given', () => {
  const known = /Error\(\s*['"`]|Error\(CHANGED\)|throw (e|err|error);|reject\((refused \|\| )?(request|tx|open)\.error\b|throw e;/;
  for (const source of files) {
    for (const m of source.matchAll(/\b(throw |reject\()/g)) {
      if (source.slice(0, m.index).split('\n').at(-1).includes('//')) continue;
      const said = source.slice(m.index, m.index + 160).split(';')[0] + ';';
      assert.match(said, known, said);
    }
  }
});

for (const [sentence, wanted] of Object.entries(WANTED)) {
  test(`has the right text in both languages: ${sentence}`, () => {
    assert.equal(keyText((k) => k, new Error(sentence)), wanted);
    const [en, sv] = ['en', 'sv'].map((lang) => keyText(say(lang), new Error(sentence)));
    assert.notEqual(en, sv);
    assert.notEqual(sv, sentence);
  });
}

test("the browser's own errors go by their name", () => {
  const named = (name) => Object.assign(new Error('See: https://www.w3.org/'), { name });
  assert.match(keyText(say('sv'), named('NotAllowedError')), /kanske avbröt/);
  assert.match(keyText(say('sv'), named('QuotaExceededError')), /kan vara full/);
  assert.equal(knownText((k) => k, named('SecurityError')), null);
  assert.equal(knownText((k) => k, named('toString')), null);
});

test('no line of the table is left over', () => {
  const source = readFileSync(new URL('../ui/key-errors.js', import.meta.url), 'utf8');
  const lines = source.match(/^ {2}\[\/.*\],$/gm);
  assert.equal(new Set(lines.map((l) => /'([\w.]+)'\],$/.exec(l)[1])).size, lines.length, 'one line for each text');
  for (const line of lines) assert.ok(Object.values(WANTED).includes(/'([\w.]+)'\],$/.exec(line)[1]), line);
});

test('the number and the version are said', () => {
  assert.match(keyText(say('sv'), new Error('The passphrase needs at least 8 characters.')), /minst 8 tecken/);
  assert.match(keyText(say('sv'), new Error('A backup of version 7; this mccontrol reads version 1.')), /version 7,/);
  assert.match(keyText(say('sv'), new Error('A backup of version 2 beta; this mccontrol reads version 1.')), /version 2 beta,/);
  assert.equal(keyText((k) => k, new Error('A backup of version undefined; this mccontrol reads version 1.')), 'keyerr.backupDamaged');
});

test('an error nobody has foreseen is shown as it is', () => {
  assert.equal(keyText(say('sv'), new Error('something new')), 'something new');
  assert.equal(keyText(say('sv'), 'just a string'), 'just a string');
  assert.equal(keyText(say('sv'), new Error('Say: There is no key in this browser')), 'Say: There is no key in this browser');
});

// Read from the source, since each of these lines needs its own way for the browser to fail.
test('no key screen shows the library\'s own sentence', () => {
  for (const file of ['key.js', 'key-rekey.js', 'unlock.js', 'debug-report.js']) {
    const source = readFileSync(new URL(`../ui/screens/${file}`, import.meta.url), 'utf8');
    assert.match(source, /keyText\(t, /, file);
    for (const line of source.split('\n')) {
      assert.doesNotMatch(line, /(textContent = |notify\(|\}, |debug\.failed', \{ reason: )(ex|err)\??\.message/, `${file}: ${line.trim()}`);
    }
  }
});
