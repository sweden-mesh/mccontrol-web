// The owner's node book on the command server (W-42): one lib/book/sync.js per key, started when
// the key is unlocked and stopped when it is locked, with one more try for a waiting change when
// the page goes away. Says once, at the first sync, what the book is; says when it is too big.
// The demo keeps no book: nothing is read or published on mcc/book there. No DOM beyond `pagehide`.
//
//   startBook({ t, notify })   the shell, once, after the strings are loaded; t is a getter
//   bookSync()                 the running sync of the key in use, or null (Setup's switch)
import { createBookSync } from '../lib/book/sync.js';
import { keyStatus, onKeyStatus, currentHandle, holdKey } from './screens/key-session.js';
import { services } from './screens/node-services.js';
import { brokerConfig } from './screens/settings-store.js';
import { dataChanged } from './tiles/sources.js';
import { isDemo } from './demo/mode.js';

export const NOTICE = 'book.notice';

let live = null;          // { owner, sync, off }
let following = Promise.resolve();

export const bookSync = () => live?.sync || null;

async function follow(status, say) {
  const owner = status.exists ? status.publicKeyHex : null;
  if (live && (live.owner !== owner || status.locked)) {
    live.sync.stop();
    live.off();
    live = null;
  }
  if (!owner || status.locked || live) return;
  const svc = await services(owner);
  const sync = createBookSync({
    stores: svc.stores, ring: { handle: currentHandle, hold: holdKey }, config: () => brokerConfig(svc.data.brokers, ''),
  });
  const off = sync.on(async (r) => {
    const t = say.t();
    if (r.took) dataChanged('devices');
    if (r.state === 'too-big') say.notify(t('book.tooBig'), { kind: 'warning' });
    if (['written', 'unchanged', 'waiting'].includes(r.state) && !(await svc.stores.meta.get(NOTICE))) {
      await svc.stores.meta.set(NOTICE, true);
      say.notify(t('book.notice'));
    }
  });
  live = { owner, sync, off };
  sync.start().catch((e) => console.warn('the node book:', e?.message || e));
}

export function startBook({ t, notify }) {
  if (isDemo()) return;   // the demo's invented key keeps no book on any command server
  const say = { t, notify };
  const queue = (s) => { following = following.then(() => follow(s, say)).catch((e) => console.warn('the node book:', e)); };
  onKeyStatus(queue);
  queue(keyStatus());
  addEventListener('pagehide', () => { live?.sync.flush(); });
}
