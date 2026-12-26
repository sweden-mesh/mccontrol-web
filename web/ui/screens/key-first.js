// "Give a node its first key" (W-45): a repeater with no command key gets this browser's key over
// an admin login, through the owner's companion. The steps of lib/jobs/firstkey.js, each one press:
// pick the node, type its admin password, log in, set the key, switch the command plane on (and on an
// Observer image restart the node), then the node is added to the list as one without Wi-Fi.
//
// The admin password lives in the password field and in the one call that builds the login frame;
// it is never stored, logged, put in the history or in an error, and the field is emptied once the
// login is sent (operator 2026-11-30: never stored). A plain ws:// bridge is refused before anything
// is sent: the password crosses only TLS, Bluetooth or USB (operator 2026-11-30).
//
// In the demo the companion is the demo's own (lib/demo/companion.js), opened for this dialog only.
import { h } from '../dom.js';
import { useStyles, uid } from './key-kit.js';
import { put } from './node-kit.js';
import { companionChooser } from './road-kit.js';
import { keyStatus, onKeyStatus, unlockHash } from './key-session.js';
import { services } from './node-services.js';
import { companion, onCompanion, state as companionState } from '../companion-session.js';
import { isDemo } from '../demo/mode.js';
import { addMeshNode } from '../automation.js';
import { CompanionError, openCompanion } from '../../lib/mesh/companion.js';
import { demoCompanionLink } from '../../lib/demo/companion.js';
import { FirstKeyError, LOGINS, createFirstKey, loginsLeft, passwordProblem } from '../../lib/jobs/firstkey.js';

export const route = 'firstkey';
export const title = 'firstkey.title';

const KEY_RE = /^[0-9A-Fa-f]{64}$/;

export function render(ctx) {
  useStyles();
  const { t } = ctx;
  const body = h('div', { class: 'firstkey' });
  const root = h('section', { 'aria-labelledby': 'firstkey-title', class: 'scr key-screen' },
    h('h1', { id: 'firstkey-title' }, t('firstkey.title')),
    h('p', {}, t('firstkey.lede')), body);

  let demoRadio = null;
  let job = null;
  let contacts = null;           // [{ publicKey, name, hops }] repeaters on the companion
  const others = [];             // messages taken from the companion's queue that were not ours
  const said = h('div', { class: 'firstkey-steps' });
  const othersBox = h('section', { class: 'key-block', 'aria-labelledby': 'firstkey-others', hidden: true },
    h('h3', { id: 'firstkey-others' }, t('firstkey.others.title')), h('p', { class: 'hint-line' }, t('firstkey.others.body')),
    h('ul', { class: 'firstkey-others' }));

  const radio = () => demoRadio || companion();
  const nameOfPrefix = (prefix) => contacts?.find((c) => c.publicKey.startsWith(prefix))?.name || prefix;

  function keep(list) {
    if (!list?.length) return;
    others.push(...list);
    othersBox.hidden = false;
    put(othersBox.querySelector('ul'), others.map((m) => h('li', {},
      h('span', { class: 'muted' }, m.kind === 'channelMessage' ? t('firstkey.others.channel', { n: m.channel }) : nameOfPrefix(m.from)),
      ' ', m.text)));
  }

  // What stands in the way, with its way out; null when the flow can start.
  function gate() {
    const k = keyStatus();
    if (!k.exists) return [h('p', {}, t('firstkey.needKey'), ' ', h('a', { href: '#setup/key' }, t('firstkey.toKey')))];
    if (k.locked) return [h('p', {}, t('send.locked'), ' ', h('a', { href: unlockHash(route) }, t('nav.unlock')))];
    if (isDemo()) return null;
    if (companionState().status !== 'connected' || !companion()) {
      const b = h('button', { type: 'button', class: 'button' }, t('mesh.find.connect'));
      b.addEventListener('click', () => companionChooser(ctx));
      return [h('p', {}, t('firstkey.needCompanion')), h('p', {}, b)];
    }
    if (!companion().secure) return [h('p', { class: 'err' }, t('firstkey.insecure'))];
    return null;
  }

  const line = (text, cls = 'hint-line') => h('p', { class: cls, role: 'status' }, text);
  const replyLine = (reply) => h('p', {}, t('firstkey.nodeSaid'), ' ', h('code', {}, reply || '–'));
  const why = (err) => (err instanceof FirstKeyError ? t(`firstkey.err.${err.code}`)
    : err instanceof CompanionError ? t('send.why.companion', { detail: err.message }) : err?.message || String(err));

  function busy(b, on) { b.disabled = on; b.setAttribute('aria-busy', String(on)); }

  // 1. the node, 2. the password and the login
  function start() {
    const picker = h('select', { id: uid('fk-node') });
    const keyInput = h('input', { type: 'text', id: uid('fk-key'), spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off',
      class: 'mono', maxlength: '64', placeholder: t('firstkey.keyPlaceholder') });
    const keyField = h('div', { class: 'field', hidden: true }, h('label', { for: keyInput.id }, t('firstkey.keyLabel')), keyInput);
    const pw = h('input', { type: 'password', id: uid('fk-pw'), autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off',
      'aria-describedby': 'fk-pw-hint' });
    const login = h('button', { type: 'button', class: 'button' }, t('firstkey.login'));
    const out = h('div', { role: 'status' });
    const nodeKey = () => (picker.value === 'key' ? keyInput.value.trim().toUpperCase() : picker.value);

    put(picker, [...(contacts || []).map((c) => h('option', { value: c.publicKey },
      `${c.name || c.publicKey.slice(0, 8)} · ${c.hops < 0 ? t('firstkey.flood') : t('firstkey.hops', { n: c.hops })}`)),
    h('option', { value: 'key' }, t('firstkey.byKey'))]);
    picker.addEventListener('change', () => { keyField.hidden = picker.value !== 'key'; });
    keyField.hidden = picker.value !== 'key';

    login.addEventListener('click', async () => {
      const key = nodeKey();
      if (!KEY_RE.test(key)) { put(out, [line(t('firstkey.badKey'), 'err')]); return; }
      const problem = passwordProblem(pw.value);
      if (problem) { put(out, [line(t(`firstkey.pw.${problem}`), 'err')]); return; }
      if (!loginsLeft(key)) { put(out, [line(t('firstkey.err.tries'), 'err')]); return; }
      busy(login, true);
      put(out, [line(t('firstkey.loggingIn'))]);
      try {
        const r = radio();
        if (picker.value === 'key' && !(await r.contact(key))) await r.addContact(key, key.slice(0, 8));
        job = createFirstKey({ companion: r, ownerKeyHex: keyStatus().publicKeyHex, nodeKeyHex: key });
        const sending = job.login(pw.value);
        pw.value = '';                                 // gone from the page once it is in the frame
        const res = await sending;
        if (res.result === 'admin') { setKeyStep(); return; }
        put(out, [line(res.result === 'guest' ? t('firstkey.guest') : res.result === 'failed' ? t('firstkey.failed')
          : t('firstkey.silent', { left: res.left, max: LOGINS }), 'err')]);
      } catch (err) {
        put(out, [line(why(err), 'err')]);
      } finally {
        busy(login, false);
      }
    });

    put(said, [
      h('div', { class: 'field' }, h('label', { for: picker.id }, t('firstkey.node')), picker,
        h('p', { class: 'hint-line' }, contacts?.length ? t('firstkey.nodeHint') : t('firstkey.noContacts'))),
      keyField,
      h('div', { class: 'field' }, h('label', { for: pw.id }, t('firstkey.password')), pw,
        h('p', { class: 'hint-line', id: 'fk-pw-hint' }, t('firstkey.passwordHint'))),
      h('p', { class: 'row wrap' }, login, h('span', { class: 'muted' }, t('firstkey.loginAir'))),
      out]);
  }

  // 3. the key
  function setKeyStep() {
    const b = h('button', { type: 'button', class: 'button' }, t('firstkey.setKey'));
    const out = h('div', { role: 'status' });
    b.addEventListener('click', async () => {
      busy(b, true);
      put(out, [line(t('firstkey.waiting'))]);
      try {
        const r = await job.setKey();
        keep(r.others);
        if (r.ok) { planeStep(); return; }
        put(out, [replyLine(r.reply), line(t(`firstkey.why.${r.reason}`), 'err')]);
      } catch (err) { put(out, [line(why(err), 'err')]); } finally { busy(b, false); }
    });
    put(said, [line(t('firstkey.loggedIn')), h('p', {}, t('firstkey.setKeyBody')), h('p', { class: 'row wrap' }, b,
      h('span', { class: 'muted' }, t('firstkey.cliAir'))), out]);
  }

  // 4. the command plane, and a reboot on an Observer image
  function planeStep() {
    const b = h('button', { type: 'button', class: 'button' }, t('firstkey.planeOn'));
    const out = h('div', { role: 'status' });
    b.addEventListener('click', async () => {
      busy(b, true);
      put(out, [line(t('firstkey.waiting'))]);
      try {
        const r = await job.planeOn();
        keep(r.others);
        if (!r.ok) { put(out, [replyLine(r.reply), line(t(`firstkey.why.${r.reason}`), 'err')]); return; }
        if (!r.needsReboot) { await done(r.reply); return; }
        const rb = h('button', { type: 'button', class: 'button' }, t('firstkey.reboot'));
        rb.addEventListener('click', async () => {
          busy(rb, true);
          try { keep((await job.reboot()).others); await done(r.reply); } catch (err) { put(out, [line(why(err), 'err')]); } finally { busy(rb, false); }
        });
        b.hidden = true;
        put(out, [replyLine(r.reply), h('p', {}, t('firstkey.rebootBody')), h('p', {}, rb)]);
      } catch (err) { put(out, [line(why(err), 'err')]); } finally { busy(b, false); }
    });
    put(said, [line(t('firstkey.keyIsSet')), h('p', {}, t('firstkey.planeBody')), h('p', { class: 'row wrap' }, b), out]);
  }

  // 5. into the list, and the history keeps what was done (never the password)
  async function done(planeReply) {
    const key = job.node;
    const name = contacts?.find((c) => c.publicKey === key)?.name || '';   // unnamed until the owner names it: the id stands in
    const out = [h('p', { role: 'status' }, h('strong', {}, t('firstkey.done')))];
    try {
      const d = await addMeshNode({ node: key.slice(0, 8), key, name });
      const svc = await services(keyStatus().publicKeyHex);
      const note = t('firstkey.historyNote', { fingerprint: keyStatus().fingerprint || '' });
      await svc.stores.history.append({ node: d.node, command: 'set cmd.pubkey', code: 0, reply: 'OK', note, road: 'mesh' });
      await svc.stores.history.append({ node: d.node, command: 'set cmd on', code: 0, reply: planeReply, note, road: 'mesh' });
      out.push(h('p', {}, t('firstkey.added'), ' ', h('a', { href: `#node/${d.node}` }, t('mesh.find.open'))));
    } catch (err) {
      out.push(line(t('firstkey.notAdded', { error: err?.message || String(err) }), 'err'));
    }
    out.push(h('p', { class: 'hint-line' }, t('firstkey.adminNote')));
    put(said, out);
  }

  async function draw() {
    const g = gate();
    if (g) { put(body, g); return; }
    try {
      if (isDemo() && !demoRadio) {
        demoRadio = await openCompanion(demoCompanionLink());
        ctx.signal?.addEventListener('abort', () => demoRadio?.close(), { once: true });
      }
      contacts = (await radio().contacts()).filter((c) => c.type === 2 && KEY_RE.test(c.publicKey));
    } catch (err) {
      put(body, [line(why(err), 'err')]);
      return;
    }
    put(body, [isDemo() ? h('p', { class: 'hint-line' }, t('firstkey.demo')) : null, said, othersBox]);
    start();
  }

  draw();
  // a key unlocked, a companion connected or gone: start over (nothing was sent by drawing)
  const offK = onKeyStatus(() => { if (!job) draw(); });
  const offC = onCompanion(() => { if (!job && !isDemo()) draw(); });
  ctx.signal?.addEventListener('abort', () => { offK(); offC(); }, { once: true });
  return root;
}
