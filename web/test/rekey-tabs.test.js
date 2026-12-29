// The key replacement's screen (ui/screens/key-rekey.js) in two tabs: what the owner said yes to in a
// dialog must still be so when it is done, and drawing the block never clears a round the other tab made.
//
// The screen under test runs on a page of plain objects with its real services, on a stand-in
// IndexedDB (fake-idb.js); the other tab is a keyring and stores of its own on the same data. The keys
// are made for the test; nothing is sent.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fakeIdb } from './fake-idb.js';
import { indexedDbStorage } from '../lib/key/storage.js';
import { createKeyring } from '../lib/key/keyring.js';
import { indexedDb } from '../lib/store/db.js';
import { openStores } from '../lib/store/index.js';
import { META_ID, apply, start } from '../lib/jobs/rekey.js';

const PASS = 'correct horse battery';
const fast = { iterations: 1000 };
const VER = 'v1.18.0-lou-20-arrc-observer-0';
const NODE = 'C3'.repeat(32);
const OTHER = 'D4'.repeat(32);

// -- a page of plain objects --------------------------------------------------------------------

class El {
  constructor(tag) { Object.assign(this, { tag, attrs: {}, kids: [], on: {}, parent: null, disabled: false, returnValue: '' }); }
  setAttribute(k, v) { this.attrs[k] = v; if (k === 'disabled') this.disabled = true; if (k === 'value') this.value = v; }
  append(...kids) { for (const k of kids) { k.parent = this; this.kids.push(k); } }
  replaceChildren(...kids) { this.kids = []; this.append(...kids.map((k) => (k instanceof El ? k : text(k)))); }
  remove() { if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this); this.parent = null; }
  addEventListener(name, f) { this.on[name] = f; }
  get isConnected() { return this === document.body || Boolean(this.parent?.isConnected); }
  contains(el) { return el === this || this.kids.some((k) => k.contains(el)); }
  matches() { return false; }
  querySelector() { return null; }
  focus() {}
  select() {}
  showModal() {}
  close(value) { this.returnValue = value; this.on.close(); }
  get words() { return this.tag === '#' ? this.text : this.kids.map((k) => k.words).join('|'); }
  all(tag) { return this.kids.flatMap((k) => [...(k.tag === tag ? [k] : []), ...k.all(tag)]); }
  button(words) { return this.all('button').find((b) => b.words === words); }
}
const text = (t) => Object.assign(new El('#'), { text: String(t) });

// The tab under test is one page: one keyring and one set of services, on one IndexedDB. `ahead` is
// waited for before each of its transactions.
let ahead = null;
const idb = fakeIdb();
const files = new Map();
const readJson = (url) => { const k = String(url); if (!files.has(k)) files.set(k, JSON.parse(readFileSync(url, 'utf8'))); return files.get(k); };
globalThis.indexedDB = idb.tab({ before: (call) => ahead?.(call) });
globalThis.fetch = async (url) => {
  assert.match(String(url), /^file:/, 'nothing outside this folder is fetched');
  return { ok: true, json: async () => readJson(url) };
};
const { startKeySession } = await import('../ui/screens/key-session.js');
const { groupedHex } = await import('../ui/screens/key-kit.js');
const { rekeyBlock } = await import('../ui/screens/key-rekey.js');
const { render: keyScreen } = await import('../ui/screens/key.js');
const { render: unlockScreen } = await import('../ui/screens/unlock.js');
// A passkey that always gives the same bytes: enough for the fingerprint button.
const passkey = { create: async () => ({ rawId: new Uint8Array(16).buffer }),
  get: async () => ({ getClientExtensionResults: () => ({ prf: { results: { first: new Uint8Array(32).fill(7).buffer } } }) }) };
const here = await startKeySession({ ...fast, credentials: passkey, storageManager: null });
globalThis.Node = El;
globalThis.location = { href: 'http://localhost/' };
globalThis.document = { createElement: (tag) => new El(tag), createTextNode: text, addEventListener() {}, getElementById: () => null, head: new El('head'), body: new El('body'),
  activeElement: null, querySelector: () => null };

const there = createKeyring({ storage: indexedDbStorage(idb), ...fast });
const page = new AbortController();
after(() => { page.abort(); here.lock(); there.lock(); });

const settle = async (until, what) => {
  for (let i = 0; i < 400; i += 1) { if (until()) return; await new Promise((r) => { setTimeout(r, 2); }); }
  assert.fail(`waited in vain for ${what}`);
};
const quiet = () => new Promise((r) => { setTimeout(r, 60); });

// Both tabs with the same new key, two nodes in the list and a round under way (`backup`: saved, so nodes
// may be sent to), drawn in the tab under test.
async function setup({ round: begun = true } = {}) {
  ahead = null;
  for (const el of [...document.body.kids]) el.remove();
  if ((await there.status()).rekey) await there.rekeyAbort();
  await there.create(PASS, { replace: true });
  await here.unlock(PASS);
  const inUse = there.handle().publicKeyHex;
  const stores = openStores(indexedDb(idb), inUse);
  for (const [key, name] of [[NODE, 'one'], [OTHER, 'two']]) {
    await stores.devices.add({ node: key, key, region: '', name });
    await stores.devices.update(key.slice(0, 8), { ver: VER });
  }
  const s = { inUse, stores, said: [], round: () => stores.meta.get(META_ID) };
  // What the other tab does: start a replacement, and note how a step to a node went.
  s.begin = async () => {
    const next = await there.rekeyStart(PASS);
    await stores.meta.set(META_ID, start({ inUse, next, now: Date.now() }));
    await there.rekeyBackup(PASS);
    return next;
  };
  s.step = (key, ...steps) => stores.meta.change(META_ID, (r) => steps.reduce((x, [step, ok]) => apply(x, key.slice(0, 8), step, ok, Date.now()), r));
  s.end = async () => { await there.rekeyAbort(); await stores.meta.set(META_ID, null); };
  if (begun) { s.next = await s.begin(); await here.reconcile(); }
  await quiet();                 // the page has read the key's status again
  s.draw = async () => {
    const root = rekeyBlock({ t: (k, v) => (v ? `${k} ${JSON.stringify(v)}` : k), lang: 'en', signal: page.signal, announce() {},
      notify: (words, more) => s.said.push([words, more?.kind ?? 'info']) });
    document.body.append(root);
    return root;
  };
  // Press `words`, let the other tab do `act` while the dialog is open, and press the dialog's own button.
  s.press = async (root, words, act) => {
    await settle(() => root.button(words), words);
    root.button(words).on.click();
    await settle(() => document.body.all('dialog').length, 'the dialog');
    const [dialog] = document.body.all('dialog');
    await act();
    dialog.all('button')[1].on.click();
    await settle(() => s.said.length, 'an answer');
    await quiet();
    return dialog.words;
  };
  return s;
}

test('abort: a node the other tab proved while the dialog was open stops it', async () => {
  const s = await setup();
  await s.press(await s.draw(), 'rekey.abort', () => s.step(NODE, ['offer', true], ['prove', true]));
  const status = await there.status();
  assert.equal(status.rekey?.publicKeyHex, s.next, 'the replacement goes on');
  assert.equal((await s.round())?.nodes[NODE.slice(0, 8)].state, 'proved', 'and the round is kept');
  assert.deepEqual(s.said, [['rekey.abortTaken {"names":"one"}', 'error']]);
});

test('abort: a node the other tab sent the key to meanwhile is not in what the owner said yes to', async () => {
  const s = await setup();
  const root = await s.draw();
  await s.press(root, 'rekey.abort', () => s.step(NODE, ['offer', true]));
  assert.equal((await there.status()).rekey?.publicKeyHex, s.next);
  assert.deepEqual(s.said, [['rekey.overtaken', 'error']]);
  // drawn again: asked once more, it says which node, and goes through
  s.said.length = 0;
  assert.match(await s.press(root, 'rekey.abort', async () => {}), /rekey\.maybeTook \{"names":"one"\}/);
  assert.deepEqual(s.said, [['rekey.aborted', 'info']]);
  assert.equal((await there.status()).rekey, null);
  assert.equal(await s.round(), null);
});

test('abort: a replacement the other tab started in place of this one is left alone', async () => {
  const s = await setup();
  let newer = null;
  await s.press(await s.draw(), 'rekey.abort', async () => { await s.end(); newer = await s.begin(); });
  assert.equal((await there.status()).rekey?.publicKeyHex, newer);
  assert.equal((await s.round())?.next, newer);
  assert.deepEqual(s.said, [['rekey.overtaken', 'error']]);
});

test('abort: a replacement the other tab starts right after it keeps its round', async () => {
  const s = await setup();
  const root = await s.draw();
  let newer = null;
  await s.press(root, 'rekey.abort', async () => {
    ahead = async ({ store, mode }) => { if (store === 'meta' && mode === 'readwrite') { ahead = null; newer = await s.begin(); await s.step(NODE, ['offer', true], ['prove', true]); } };
  });
  assert.deepEqual(s.said, [['rekey.aborted', 'info']]);
  assert.ok(newer);
  const kept = await s.round();
  assert.deepEqual([kept?.next, kept?.nodes[NODE.slice(0, 8)]?.state], [newer, 'proved']);
});

test('start: a round the other tab has made in place of this one is not written over', async () => {
  const s = await setup({ round: false });
  const root = await s.draw();
  await settle(() => root.button('rekey.start'), 'the way in');
  root.all('input')[0].value = PASS;
  let newer = null;
  ahead = async ({ store, mode }) => {
    if (store !== 'meta' || mode !== 'readwrite') return;
    ahead = null;
    await s.end();
    newer = await s.begin();
    await s.step(NODE, ['offer', true], ['prove', true]);
  };
  await root.all('form')[0].on.submit({ preventDefault() {} });
  await settle(() => newer && root.button('rekey.abort'), 'the round');
  await quiet();
  const kept = await s.round();
  assert.deepEqual([kept?.next, kept?.nodes[NODE.slice(0, 8)]?.state], [newer, 'proved']);
  await here.reconcile();        // as when the other tab's message arrives
  await quiet();
  assert.ok(root.words.includes(groupedHex(newer)));
});

test('start: the round is made for the new key', async () => {
  const s = await setup({ round: false });
  const root = await s.draw();
  await settle(() => root.button('rekey.start'), 'the way in');
  const [pass] = root.all('input');
  document.activeElement = Object.assign(pass, { value: PASS, matches: () => true });      // typed in, and Enter
  await root.all('form')[0].on.submit({ preventDefault() {} });
  await settle(() => root.button('rekey.abort'), 'the round');
  assert.equal((await s.round()).next, (await there.status()).rekey.publicKeyHex);
  document.activeElement = null;
});

test('finish: a node that joined the list meanwhile is not left behind unasked', async () => {
  const s = await setup();
  await s.step(NODE, ['offer', true], ['prove', true]);
  await s.step(OTHER, ['offer', true], ['prove', true]);
  const late = 'E5'.repeat(32);
  const root = await s.draw();
  await s.press(root, 'rekey.finish', async () => {
    await s.stores.devices.add({ node: late, key: late, region: '', name: 'three' });
    await s.stores.devices.update(late.slice(0, 8), { ver: VER });
  });
  assert.equal((await there.status()).publicKeyHex, s.inUse, 'not finished');
  assert.deepEqual(s.said, [['rekey.overtaken', 'error']]);
  s.said.length = 0;
  assert.match(await s.press(root, 'rekey.finish', async () => {}), /rekey\.finishLeft \{"names":"three"\}/);
  assert.deepEqual(s.said, [['rekey.finished', 'info']]);
  assert.equal((await there.status()).publicKeyHex, s.next);
});

test('finish: a replacement the other tab has finished is not finished again over the newer data', async () => {
  const s = await setup();
  await s.step(NODE, ['offer', true], ['prove', true]);
  await s.press(await s.draw(), 'rekey.finish', async () => {
    await there.rekeyFinish();
    await openStores(indexedDb(idb), s.next).devices.add({ node: NODE, key: NODE, region: '', name: 'renamed' });
  });
  assert.equal((await openStores(indexedDb(idb), s.next).devices.get(NODE.slice(0, 8))).name, 'renamed');
  assert.equal(s.said[0][1], 'error');
});

test('drawing the block at any moment of the other tab\'s start, or new start, keeps the newer round and what is proved in it', async () => {
  // no round, one under way, and one left over from a replacement that ended
  for (const round of [false, true, 'left over']) {
    let struck = true;
    for (let moment = 1; struck; moment += 1) {
      const s = await setup({ round });
      if (round === 'left over') await there.rekeyAbort();
      let count = 0;
      let newer = null;
      let other = null;
      ahead = async () => {
        count += 1;
        if (count !== moment) return;
        ahead = null;
        other = (async () => {
          if (round === true) await s.end();
          newer = await s.begin();
          await s.step(NODE, ['offer', true], ['prove', true]);
        })();
        await other;
      };
      const root = await s.draw();
      await settle(() => root.button('rekey.start') || root.button('rekey.abort'), 'the block');
      await quiet();
      struck = Boolean(other);
      ahead = null;
      if (struck) {
        await other;
        const kept = await s.round();
        assert.equal(kept?.next, newer, `round ${round}, the other tab ahead of transaction ${moment}`);
        assert.equal(kept.nodes[NODE.slice(0, 8)]?.state, 'proved', `round ${round}, transaction ${moment}`);
        assert.equal(root.words.includes(groupedHex(newer)), root.words.includes('rekey.state.proved'),
          `round ${round}, transaction ${moment}: the key and the nodes drawn are of the same round`);
      } else assert.ok(moment > 3, 'there were several moments to try');
      root.remove();
    }
  }
});

test('a round left over from a replacement that ended elsewhere is cleared', async () => {
  const s = await setup();
  await there.rekeyAbort();
  const root = await s.draw();
  await settle(() => root.button('rekey.start'), 'the way in');
  assert.equal(await s.round(), null);
});

test('the key tab: a backup that another tab overtook gives no file and says why; only a wrong passphrase is called that', async () => {
  await setup({ round: false });
  const saved = [];
  const { createObjectURL } = URL;
  URL.createObjectURL = (blob) => { saved.push(blob); return 'blob:x'; };
  try {
    const root = keyScreen({ t: (k) => k, lang: 'en', signal: page.signal, announce() {}, notify() {}, route: 'key', args: [] });
    document.body.append(root);
    await quiet();
    const form = root.all('form').find((f) => f.button('unlock.download'));
    const [pass] = form.all('input');
    const says = () => form.kids.at(-1).textContent;
    const send = async (value) => { pass.value = value; await form.on.submit({ preventDefault() {} }); };
    await send('not the passphrase');
    assert.equal(says(), 'unlock.wrong');
    ahead = async ({ store, mode }) => {
      if (store !== 'keys' || mode !== 'readwrite') return;
      ahead = null;
      await there.changePassphrase(PASS, 'another long passphrase');
    };
    await send(PASS);
    assert.equal(ahead, null);
    assert.equal(says(), 'keyerr.changed');
    assert.deepEqual([saved.length, (await there.status()).backup], [0, null]);
  } finally { URL.createObjectURL = createObjectURL; }
});

// The unlock screen in the tab under test: `args` as in its address, `went` where it navigated to.
function openUnlock(...args) {
  const went = [];
  const left = new AbortController();
  const root = unlockScreen({ t: (k) => k, lang: 'en', signal: left.signal, announce() {}, notify() {}, route: 'unlock', args, navigate: (to) => went.push(to) });
  document.body.append(root);
  const [form] = root.all('form');
  return { root, went, form, leave: () => { left.abort(); root.remove(); }, says: (f) => f.kids.at(-1).textContent };
}
const SUBMIT = { preventDefault() {} };

test('the unlock screen: a key that another tab replaced at that moment is told, for all four ways in', async () => {
  // The other tab makes a key ahead of the last look, when the passphrase was right, or the key is stored.
  const overtake = (stored) => {
    let ready = !stored;
    let looks = 0;
    ahead = async ({ store, mode }) => {
      if (store !== 'keys') return;
      if (mode === 'readwrite') { ready = true; return; }
      if (!ready || (looks += 1) < 2) return;
      ahead = null;
      await there.create(PASS, { replace: true });
    };
  };
  const told = async (s, f, what) => {
    assert.equal(ahead, null, `${what}: the other tab did come in between`);
    assert.equal(s.says(f), 'unlock.overtaken', what);
    await quiet();
    assert.deepEqual([s.went, here.handle()], [[], null], what);
    s.leave();
  };

  await setup({ round: false });
  await here.enableFingerprint(PASS);
  here.lock();
  await quiet();
  let s = openUnlock();
  s.form.all('input')[0].value = PASS;
  overtake(false);
  await s.form.on.submit(SUBMIT);
  await told(s, s.form, 'unlock');

  await setup({ round: false });
  await here.enableFingerprint(PASS);
  here.lock();
  await quiet();
  s = openUnlock();
  overtake(false);
  await s.form.button('unlock.fingerprint').on.click();
  await told(s, s.form, 'fingerprint');

  for (const [what, button] of [['make', 'unlock.make'], ['import', 'unlock.import']]) {
    await setup({ round: false });
    s = openUnlock('replace');
    s.root.button(button).on.click();
    const [form] = s.root.all('form');
    const secret = form.all('input').filter((i) => i.attrs.type === 'password' && i.attrs.autocomplete === 'new-password');
    for (const i of secret) i.value = PASS;
    const [paste] = form.all('textarea');
    if (paste) { paste.value = '5a'.repeat(32); paste.on.input(); }
    overtake(true);
    await form.on.submit(SUBMIT);
    if (paste) assert.equal(paste.value, '5a'.repeat(32), 'the pasted key is still in its field');
    await told(s, form, what);
  }
});

test('unlocking and showing the private key: only a wrong passphrase is called that', async () => {
  const { inUse } = await setup({ round: false });
  const tab = keyScreen({ t: (k) => k, lang: 'en', signal: page.signal, announce() {}, notify() {}, route: 'key', args: [] });
  document.body.append(tab);
  const show = tab.all('details').find((d) => d.kids[0].words === 'keyscreen.seed').all('form')[0];
  here.lock();
  await quiet();
  const s = openUnlock();
  const says = async (form, pass) => { form.all('input')[0].value = pass; await form.on.submit(SUBMIT); return s.says(form); };
  for (const form of [s.form, show]) assert.equal(await says(form, 'not the passphrase'), 'unlock.wrong');
  await indexedDbStorage(idb).remove(inUse);
  for (const form of [s.form, show]) assert.equal(await says(form, PASS), 'keyerr.none');
  s.leave();
});

test('setting up the fingerprint: a cancelled prompt does not blame the browser, one that cannot is named', async () => {
  await setup({ round: false });
  const { create } = passkey;
  const had = Object.getOwnPropertyDescriptor(globalThis, 'PublicKeyCredential');
  globalThis.PublicKeyCredential = class {};
  try {
    const tab = keyScreen({ t: (k) => k, lang: 'en', signal: page.signal, announce() {}, notify() {}, route: 'key', args: [] });
    document.body.append(tab);
    await quiet();
    const form = tab.all('form').find((f) => f.button('keyscreen.fingerprintTry'));
    const says = async (name) => {
      passkey.create = async () => { throw Object.assign(new Error('See: https://www.w3.org/'), { name }); };
      form.all('input')[0].value = PASS;
      await form.on.submit(SUBMIT);
      return form.kids.at(-1).textContent;
    };
    assert.equal(await says('NotAllowedError'), 'keyerr.fpCancelled');
    assert.equal(await says('SecurityError'), 'keyscreen.fingerprintNo');
    assert.equal((await here.status()).fingerprint, false);
  } finally {
    passkey.create = create;
    if (had) Object.defineProperty(globalThis, 'PublicKeyCredential', had); else delete globalThis.PublicKeyCredential;
  }
});
