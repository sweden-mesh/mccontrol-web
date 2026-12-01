#!/usr/bin/env node
// The demo's smoke test (W-39): `?demo=1` in a real browser. A demo page must reach nothing and leave
// nothing: it fails on any request to a host other than the page's own (the basemap is answered here,
// as in the other smokes), any WebSocket, any IndexedDB database, anything written to localStorage but
// the display settings, a console error, an uncaught page error or a CSP violation.
// Not part of `node --test` (CI has no Chrome); see web/README.md, "Smoke test".
//
//   node web/test/smoke/demo.mjs [--root DIR] [--out DIR]
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, puppeteer } from './run.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const BASEMAP = 'https://tiles.openfreemap.org/';
const STUB_STYLE = JSON.stringify({ version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#8aa' } }] });
const SHARED = ['theme', 'lang', 'layout', 'scheme', 'colorblind'].map((n) => `mccontrol.${n}`);

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? resolve(process.argv[i + 1]) : fallback; };
const root = arg('--root', resolve(HERE, '../..'));
const out = arg('--out', mkdtempSync(join(tmpdir(), 'mccontrol-demo-')));
mkdirSync(out, { recursive: true });

const server = await serve(root);
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await puppeteer().launch({ headless: true,
  executablePath: existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined,
  args: [...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), '--disable-dev-shm-usage'] });
const failures = [];
const report = (where, problems) => {
  for (const p of problems) failures.push(`${where}: ${p}`);
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${where}${problems.length ? `\n       ${problems.join('\n       ')}` : ''}`);
};

// A demo page with the watches on. `storage` is this device's display settings.
export async function open(storage, width, { path = '/?demo=1' } = {}) {
  const problems = [];
  const page = await browser.newPage();
  await page.setViewport({ width, height: 800 });
  await page.evaluateOnNewDocument((s) => { for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); }, storage);
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    if (url.startsWith(origin) || url.startsWith('data:') || url.startsWith('blob:')) { req.continue(); return; }
    if (url.startsWith(BASEMAP)) { req.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: STUB_STYLE }); return; }
    problems.push(`a request left the page: ${url.slice(0, 120)}`);
    req.abort();
  });
  const cdp = await page.createCDPSession();
  await cdp.send('Network.enable');
  cdp.on('Network.webSocketCreated', (e) => problems.push(`a WebSocket was opened: ${e.url}`));
  page.on('console', (m) => { if (m.type() === 'error' || /key store unavailable|are off:/.test(m.text())) problems.push(`console: ${m.text().slice(0, 200)}`); });
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  await page.evaluateOnNewDocument(() => document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP: ${e.violatedDirective} ${e.blockedURI}`)));
  await page.goto(`${origin}${path}`, { waitUntil: 'load' });
  await page.waitForSelector('html[data-started]', { timeout: 15000 }).catch(() => problems.push('the page did not start'));
  return { page, problems };
}

// What a demo page left behind: IndexedDB databases and localStorage keys that are not display settings.
export async function leftBehind(page) {
  return page.evaluate(async (shared) => {
    const dbs = (await indexedDB.databases()).map((d) => d.name);
    // The page's own localStorage is the demo's stand-in: ask the browser's real one through a new frame.
    const frame = document.createElement('iframe');
    frame.hidden = true;
    document.body.append(frame);
    const real = frame.contentWindow.localStorage;
    const extra = Array.from({ length: real.length }, (_, i) => real.key(i)).filter((k) => !shared.includes(k));
    frame.remove();
    return { dbs, extra };
  }, SHARED);
}

const until = async (page, fn, arg, ms = 20000) => page.waitForFunction(fn, { timeout: ms, polling: 100 }, arg).then(() => true, () => false);
const dlgText = () => document.querySelector('dialog[open]')?.innerText || '';

// W-45: "Give a node its first key" against the demo's companion: DEMO-Ödetorp, admin password demo-admin.
async function firstKeyWalk(page, shot) {
  const problems = [];
  await page.evaluate(() => { location.hash = '#firstkey'; });
  if (!await until(page, () => document.querySelector('dialog[open] .firstkey select option'))) return ['first key: no node picker'];
  await page.type('dialog[open] .firstkey input[type="password"]', 'demo-admin');
  const press = async (label) => page.evaluate((re) => {
    const b = [...document.querySelectorAll('dialog[open] .firstkey button')].find((x) => new RegExp(re).test(x.textContent) && !x.hidden && !x.disabled);
    b?.click();
    return Boolean(b);
  }, label);
  const steps = [['^(Log in|Logga in)$', /Put the key|Lägg nyckeln/], ['^(Put the key|Lägg nyckeln)', /Switch the command|Slå på/],
    ['^(Switch the command|Slå på)', /Restart the node|Starta om noden/], ['^(Restart the node|Starta om noden)$', /Done|Klart/]];
  for (const [label, next] of steps) {
    if (!await press(label)) { problems.push(`first key: no button ${label}`); break; }
    if (!await until(page, (re) => new RegExp(re).test(document.querySelector('dialog[open]')?.innerText || ''), next.source)) { problems.push(`first key: never reached ${next}`); break; }
  }
  if (await page.evaluate(() => document.querySelector('dialog[open] input[type="password"]')?.value)) problems.push('first key: the password is still in the field');
  if (!/Ses vid masten/.test(await page.evaluate(dlgText))) problems.push('first key: the chat message taken from the queue is not shown');
  if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) problems.push('first key: the page scrolls sideways');
  await page.screenshot({ path: shot, fullPage: true });
  return problems;
}

// W-40: "Verify settings" on DEMO-Rosenlund (path hash mode 0): read, the fault ticked, Mend, read back.
async function verifyWalk(page, shot) {
  const problems = [];
  const node = await page.evaluate(async () => {
    const { services } = await import('./ui/screens/node-services.js');
    const { currentHandle } = await import('./ui/screens/key-session.js');
    const svc = await services(currentHandle().publicKeyHex);
    return (await svc.stores.devices.list()).find((d) => d.name === 'DEMO-Rosenlund')?.node;
  });
  await page.evaluate((n) => { location.hash = `#nodeinfo/${n}`; }, node);
  if (!await until(page, () => document.querySelector('dialog[open] .verify select')?.value === '06')) return ['verify: the county is not Jönköping from the region home'];
  await page.click('dialog[open] .verify .row .button');
  if (!await until(page, () => document.querySelector('dialog[open] .verify-table'), null, 40000)) return ['verify: no report'];
  const rows = await page.evaluate(() => [...document.querySelectorAll('dialog[open] .verify-table tbody tr')].map((r) => r.className));
  if (!rows.includes('verify-fault')) problems.push(`verify: no fault in ${rows.join(' ')}`);
  await page.screenshot({ path: shot.replace('.png', '-report.png'), fullPage: true });
  const mend = await page.evaluate(() => { const b = [...document.querySelectorAll('dialog[open] .verify button')].find((x) => /Mend|Rätta/.test(x.textContent)); b?.click(); return Boolean(b); });
  if (!mend) return [...problems, 'verify: no Mend button'];
  if (!await until(page, () => document.querySelector('dialog.dlg[open] ol.verify-cmds'))) return [...problems, 'verify: the commands were not shown'];
  const cmds = await page.evaluate(() => [...document.querySelectorAll('dialog.dlg[open] ol.verify-cmds li')].map((l) => l.textContent));
  if (!cmds.includes('set path.hash.mode 2')) problems.push(`verify: the commands are ${cmds.join('; ')}`);
  await page.screenshot({ path: shot.replace('.png', '-confirm.png') });
  await page.click('dialog.dlg[open] .row-end .button');
  if (!await until(page, () => !document.querySelector('dialog.dlg[open]'))) problems.push('verify: the confirmation did not close');
  if (!await until(page, () => /Mended and read again|Rättat och läst igen/.test(document.querySelector('dialog[open] .verify')?.innerText || ''), null, 150000)) problems.push('verify: no read-back');
  else if (await page.evaluate(() => document.querySelectorAll('dialog[open] .verify-table tr.verify-fault').length)) problems.push('verify: a fault is left after Mend');
  if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) problems.push('verify: the page scrolls sideways');
  await page.screenshot({ path: shot, fullPage: true });
  return problems;
}

// W-65h: the battery chart from the demo command server's history: 90 days fetched over the demo
// broker on the battery link, the line and the restarts drawn in every range, a table that opens, and
// no sideways scroll. One screenshot per range.
export async function batteryWalk(page, shot) {
  const problems = [];
  const node = await page.evaluate(async () => {
    const { services } = await import('./ui/screens/node-services.js');
    const { currentHandle } = await import('./ui/screens/key-session.js');
    const svc = await services(currentHandle().publicKeyHex);
    return (await svc.stores.devices.list()).find((d) => d.name === 'DEMO-Ekbacken').node;
  });
  await page.evaluate((n) => { location.hash = `#stats/${n}/battery`; }, node);
  if (!await until(page, () => document.querySelector('dialog[open] .batt-line path') && !document.querySelector('dialog[open] .is-refreshing'))) return [...problems, 'battery: no line drawn'];
  if (!await until(page, () => document.activeElement?.id === 'stats-battery-title', null, 3000)) problems.push('battery: the link did not land on the battery heading');
  const asked = await page.evaluate(async () => {
    const { broker } = await (await import('./ui/demo/mode.js')).demoPlaneReady();
    return broker.received.filter((x) => x.type === 'publish' && x.topic.startsWith('mcc/hist/')).length;
  });
  if (asked !== 1) problems.push(`battery: ${asked} history requests, not 1`);
  for (const range of ['24h', '7d', '90d', '1y']) {
    await page.click(`dialog[open] input[name="battery-range"][value="${range}"]`);
    await new Promise((ok) => setTimeout(ok, 400));
    const seen = await page.evaluate(() => ({
      paths: document.querySelectorAll('dialog[open] .batt-line path').length,
      reboots: document.querySelectorAll('dialog[open] .batt-reboot line').length,
      offline: document.querySelectorAll('dialog[open] .batt-offline rect').length,
      summary: document.querySelector('dialog[open] .batt-chart .stats-summary')?.textContent || '',
      sideways: document.documentElement.scrollWidth > innerWidth,
    }));
    if (!seen.paths) problems.push(`battery ${range}: no line`);
    if (!/ V /.test(seen.summary)) problems.push(`battery ${range}: the summary is "${seen.summary}"`);
    if (range === '90d' && (seen.reboots < 2 || seen.offline < 1)) problems.push(`battery 90d: ${seen.reboots} restarts and ${seen.offline} offline spans drawn`);
    if (seen.sideways) problems.push(`battery ${range}: the page scrolls sideways`);
    await page.evaluate(() => document.querySelector('dialog[open] .batt-chart')?.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: shot.replace('.png', `-${range}.png`) });
  }
  await page.evaluate(() => document.querySelector('dialog[open] .batt-chart svg').focus());
  await page.keyboard.press('ArrowLeft');
  if (!/ V /.test(await page.evaluate(() => document.querySelector('dialog[open] .batt-chart .stats-readout')?.textContent || ''))) problems.push('battery: the arrow keys read no point');
  await page.click('dialog[open] .batt-chart details summary');
  await until(page, () => document.querySelector('dialog[open] .batt-chart tbody tr'), null, 5000);
  const rows = await page.evaluate(() => document.querySelectorAll('dialog[open] .batt-chart tbody tr').length);
  if (rows < 2000) problems.push(`battery: the table has ${rows} rows over a year`);
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    for (const [look, storage] of Object.entries({ standard: {}, retro: { 'mccontrol.layout': 'retro' } })) {
      for (const width of [360, 1280]) {
        const { page, problems } = await open(storage, width);
        await new Promise((ok) => setTimeout(ok, 1500));
        const names = await page.evaluate(() => document.body.innerText.match(/DEMO-[\p{L}]+/gu) || []);
        if (new Set(names).size < 7) problems.push(`the fleet is not on the page (${new Set(names).size} demo nodes named)`);
        if (await page.evaluate(() => document.documentElement.hasAttribute('data-gate'))) problems.push('the unlock gate is still up');
        const left = await leftBehind(page);
        if (left.dbs.length) problems.push(`IndexedDB databases: ${left.dbs.join(', ')}`);
        if (left.extra.length) problems.push(`localStorage keys: ${left.extra.join(', ')}`);
        if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) problems.push('the page scrolls sideways');
        // The banner: on the page, above the status line, with the way out; "Demo" in the title.
        const banner = await page.evaluate(() => {
          const b = document.getElementById('demo-banner'), st = document.getElementById('statusline');
          if (!b) return null;
          const r = b.getBoundingClientRect();
          return { text: b.innerText, href: b.querySelector('a')?.getAttribute('href'), above: [st, document.getElementById('main')].every((e) => { const o = e.getBoundingClientRect(); return o.height === 0 || r.bottom <= o.top + 1 || o.bottom <= r.top + 1; }), visible: r.height > 0 && r.top >= 0 && r.top < 4, title: document.title };
        });
        if (!banner) problems.push('no demo banner');
        else {
          if (!banner.visible || !banner.above) problems.push('the banner is not at the top, clear of the status line and the page');
          if (banner.href !== '/') problems.push(`the way out goes to ${banner.href}`);
          if (!/^Demo · /.test(banner.title)) problems.push(`the title is "${banner.title}"`);
        }
        // A modal over the page still says Demo; the key screen shows the note and no key actions.
        await page.evaluate(() => { location.hash = '#setup/key'; });
        await page.waitForSelector('dialog[open] .demo-tag', { timeout: 5000 }).catch(() => problems.push('a modal without the Demo tag'));
        const key = await page.evaluate(() => ({ note: Boolean(document.querySelector('dialog[open] .demo-note')), buttons: [...document.querySelectorAll('dialog[open] .key-screen button')].map((b) => b.textContent.trim()) }));
        if (!key.note) problems.push('the key screen has no demo note');
        if (key.buttons.some((b) => /back ?up|säkerhetskop|passphrase|lösenfras|private|privata|replace|byt|lock|lås/i.test(b))) problems.push(`the key screen offers: ${key.buttons.join(', ')}`);
        await page.screenshot({ path: join(out, `demo-${look}-${width}-key.png`) });
        await page.evaluate(() => { location.hash = ''; });
        // v2: a command to a simulated node comes back and lands in the history; read-only (v1), no
        // control that sends is live.
        const readOnly = await page.evaluate(async () => (await import('./ui/demo/mode.js')).demoReadOnly());
        if (readOnly) {
          let sendOff = 0;
          for (const hash of ['#send']) {
            await page.evaluate((x) => { location.hash = x; }, hash);
            await new Promise((ok) => setTimeout(ok, 700));
            const live = await page.evaluate(() => [...document.querySelectorAll('.cmd-line .cmd-send, .send-form .row > button.button, .companion-brief, .mesh-check')].filter((b) => !b.disabled).map((b) => b.textContent.trim()));
            if (live.length) problems.push(`${hash}: live send controls: ${live.join(', ')}`);
            sendOff += await page.evaluate(() => document.querySelectorAll('[data-demo-off]').length);
          }
          if (!sendOff) problems.push('no send control was found to switch off (the selectors no longer match)');
        } else {
          const sent = await page.evaluate(async () => {
            const { services } = await import('./ui/screens/node-services.js');
            const { currentHandle } = await import('./ui/screens/key-session.js');
            const svc = await services(currentHandle().publicKeyHex);
            const node = (await svc.stores.devices.list()).find((d) => d.name === 'DEMO-Vattentornet');
            const before = (await svc.stores.history.list()).length;
            const out = await svc.jobs.send({ command: 'get radio', nodes: [node.node] });
            const o = out.outcomes[0];
            return { code: o.result?.code ?? null, reply: o.result?.reply ?? null, verified: o.result?.verified ?? null, why: o.reason?.code ?? null,
              added: (await svc.stores.history.list()).length - before };
          });
          if (sent.code !== 0 || sent.reply !== '869.618,62.5,8,8' || sent.verified !== true) problems.push(`the simulated node did not answer: ${JSON.stringify(sent)}`);
          if (sent.added < 1) problems.push('the answer did not land in the history');
          await page.evaluate(() => { location.hash = '#history'; });
          await new Promise((ok) => setTimeout(ok, 600));
          if (!(await page.evaluate(() => /get radio/.test(document.querySelector('dialog[open]')?.innerText || '')))) problems.push('the history screen does not show the command');
          await page.screenshot({ path: join(out, `demo-${look}-${width}-history.png`) });
        }
        await page.evaluate(() => { location.hash = ''; });
        if (!readOnly) {
          problems.push(...await firstKeyWalk(page, join(out, `demo-${look}-${width}-firstkey.png`)));
          problems.push(...await verifyWalk(page, join(out, `demo-${look}-${width}-verify.png`)));
          await page.evaluate(() => { location.hash = ''; });
        }
        // W-42: the demo keeps no owner's book: no sync runs, and its command server was sent nothing on mcc/book.
        const book = await page.evaluate(async (ro) => {
          const running = Boolean((await import('./ui/book.js')).bookSync());
          if (ro) return { running, used: 0, sent: 1 };
          const { broker } = await (await import('./ui/demo/mode.js')).demoPlaneReady();
          const used = broker.received.filter((x) => (x.type === 'publish' && x.topic.startsWith('mcc/book'))
            || (x.type === 'subscribe' && x.topics.some((t) => t.topic.startsWith('mcc/book')))).length;
          return { running, used, sent: broker.received.filter((x) => x.type === 'publish').length };
        }, readOnly);
        if (book.running) problems.push('a book sync runs in the demo');
        if (book.used) problems.push(`the demo used mcc/book ${book.used} times`);
        if (!book.sent) problems.push('the demo broker saw no publish at all (the mcc/book check reads the wrong broker)');
        const foot = await page.evaluate(() => document.body.innerText);
        if (/unreachable|kan inte nås|not registered/i.test(foot)) problems.push('the status still speaks of an unreachable command server');
        await page.screenshot({ path: join(out, `demo-${look}-${width}.png`) });
        report(`demo ${look} ${width}px`, problems);
        await page.close();
      }
    }
    // W-65h: the battery chart, dark and light, narrow and wide.
    for (const [look, storage] of Object.entries({ dark: { 'mccontrol.layout': 'standard', 'mccontrol.scheme': 'dark' }, light: { 'mccontrol.layout': 'standard', 'mccontrol.scheme': 'light' } })) {
      for (const width of [360, 1280]) {
        const { page, problems } = await open(storage, width);
        await new Promise((ok) => setTimeout(ok, 1500));
        problems.push(...await batteryWalk(page, join(out, `demo-battery-${look}-${width}.png`)));
        report(`demo battery ${look} ${width}px`, problems);
        await page.close();
      }
    }
    // The ordinary page is unchanged: it opens its key store as before.
    {
      const problems = [];
      const page = await browser.newPage();
      await page.evaluateOnNewDocument(() => { globalThis.WebSocket = class extends EventTarget { constructor() { super(); this.readyState = 3; } send() {} close() {} }; });
      await page.goto(`${origin}/`, { waitUntil: 'load' });
      await page.waitForSelector('html[data-started]', { timeout: 15000 }).catch(() => problems.push('the page did not start'));
      const dbs = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
      if (!dbs.includes('mccontrol-key')) problems.push(`the ordinary page did not open its key store (${dbs.join(', ') || 'none'})`);
      // The way in: one link on the gate, to this page with ?demo=1; and no banner here.
      const entry = await page.evaluate(() => ({ href: document.querySelector('dialog[open] .demo-entry a')?.getAttribute('href'), banner: Boolean(document.getElementById('demo-banner')) }));
      if (entry.href !== '/?demo=1') problems.push(`the gate's demo link goes to ${entry.href}`);
      if (entry.banner) problems.push('the ordinary page shows the demo banner');
      report('ordinary page', problems);
      await page.close();
    }
  } finally { await browser.close(); server.close(); }
  console.log(`screenshots: ${out}`);
  if (failures.length) { console.log(`\n${failures.length} problem(s)`); process.exit(1); }
}
