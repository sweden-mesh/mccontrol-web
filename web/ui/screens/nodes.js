// My nodes (W-7): every node set up with this key, as a table on a wide screen and as cards on
// a phone (the same <table>, restyled under ~700 px by a container query). Search is the first
// control under the heading; a group narrows the list. Nodes are added by discovery (the alive
// messages of lou-20 and later, opened with this key wherever the node is: nothing is sent and no
// region is chosen, IATA-2) or by pasting a whole key. Each row says whether the node is online
// (its alive opens), offline (its will cleared it) or no longer yours (it opens with another key).
import { h } from '../dom.js';
import { dataChanged } from '../tiles/sources.js';   // the page's lists follow a node added, renamed or forgotten here
import { lowBatteryVolts, notHeardHours } from './settings-store.js';
import { brokerText } from './key-register.js';
import { lastHeard, shortVersion } from '../../lib/jobs/overview.js';
import { updateAvailable } from '../../lib/jobs/releases.js';
import {
  batteryOf, byName, explainEvent, field, heardOf, nameOf, outcomeTag, progressLine, screen, when, withServices, put, lockedNote } from './node-kit.js';

export const route = 'nodes';
export const title = 'nav.nodes';

const HOURS = () => notHeardHours();

function heardCell(ctx, d, now) {
  const at = lastHeard(d);
  // A node without Wi-Fi last heard by its announce: who heard it, and when (L21-D8).
  if (d.heard?.at && at === Date.parse(d.heard.at)) return heardOf(ctx, d, now);
  if (at === null) return h('span', { class: 'muted' }, ctx.t('nodes.heardUnknown'));
  const quiet = now - at > HOURS(ctx) * 3600000;
  return h('span', { class: quiet ? 'warn-text' : '' }, quiet ? `${ctx.t('nodes.quiet')} ` : '', when(ctx, at));
}

// The newest reading, Beacon's or the announce's, with its age and source (L21-D8).
function batteryCell(ctx, d, now) {
  return batteryOf(ctx, d, { now, lowMv: lowBatteryVolts() * 1000 });
}

function versionCell(ctx, svc, d, release) {
  if (!d.ver) return h('span', { class: 'muted' }, ctx.t('nodes.verUnknown'));
  const up = updateAvailable(svc.rules, d.ver, release);
  return h('span', {}, h('code', { title: d.ver }, shortVersion(svc.rules, d.ver)),
    up ? h('span', { class: 'tag tag-update' }, ctx.t('update.available')) : null);
}

// online / offline / not yours, from the node's alive (lou-20 and later); a dash before that.
export function stateCell(ctx, d) {
  const state = d.alive?.state;
  if (!state) return h('span', { class: 'muted' }, '–');
  return h('span', { class: state === 'online' ? '' : 'warn-text' }, ctx.t(`alive.${state}`));
}

function resultCell(ctx, svc, d) {
  if (!d.lastResult) return h('span', { class: 'muted' }, '–');
  const x = explainEvent(ctx, svc, { ...d.lastResult, node: d.node, note: '' });
  return h('span', {}, outcomeTag(ctx, x.kind), ' ', h('code', {}, d.lastResult.command));
}

// The table: header row, one row per node; each data cell also carries its label for the card
// layout (hidden in the table layout, shown in the cards).
function table(ctx, svc, devices, release) {
  const now = Date.now();
  const cols = ['nodes.colState', 'nodes.colHeard', 'nodes.colVersion', 'nodes.colBattery', 'nodes.colResult'];
  const cell = (key, content) => h('td', {}, h('span', { class: 'cell-label', 'aria-hidden': 'true' }, ctx.t(key)), content);
  return h('div', { class: 'table-wrap', role: 'region', 'aria-labelledby': 'nodes-caption', tabindex: '0' },
    h('table', { class: 'nodes-table' },
      h('caption', { id: 'nodes-caption', class: 'visually-hidden' }, ctx.t('nodes.caption', { n: devices.length })),
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, ctx.t('nodes.colName')), cols.map((c) => h('th', { scope: 'col' }, ctx.t(c))))),
      h('tbody', {}, devices.map((d) => h('tr', {},
        h('th', { scope: 'row' }, h('a', { href: `#/node/${d.node}` }, nameOf(d)),
          d.name ? h('code', { class: 'node-id' }, d.node) : null),
        cell(cols[0], stateCell(ctx, d)),
        cell(cols[1], heardCell(ctx, d, now)),
        cell(cols[2], versionCell(ctx, svc, d, release)),
        cell(cols[3], batteryCell(ctx, d, now)),
        cell(cols[4], resultCell(ctx, svc, d)))))));
}

// "Find your nodes" is open by default up to this many nodes.
export const FEW_NODES = 2;

// "Find my nodes": the alive scan, as discovery does it by itself; nothing is sent.
function discoverForm(ctx, svc, redraw) {
  const button = h('button', { type: 'submit', class: 'button' }, ctx.t('nodes.discoverButton'));
  const out = h('div', { 'aria-live': 'polite' });
  const form = h('form', { class: 'stack' }, h('p', {}, ctx.t('nodes.discoverAuto')),
    h('p', { class: 'muted small' }, ctx.t('nodes.discoverExplain')),
    h('div', { class: 'row' }, button), out);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    button.disabled = true;
    const bar = progressLine();
    put(out, bar.el);
    try {
      const found = await svc.jobs.discoverAlive({
        signal: ctx.signal,
        onProgress: (s) => bar.set(s.total ? s.elapsed / s.total : null, ctx.t('nodes.discoverWait', { n: s.answered, secs: Math.ceil(s.total - s.elapsed) })),
      });
      redraw();
      if (!found.length) { put(out, h('p', {}, ctx.t('nodes.discoverNone'))); return; }
      // Find reads alive messages only: a node without MQTT leaves none and is never in this list.
      const byKey = h('button', { type: 'button', class: 'link-button' }, ctx.t('nodes.addByKey'));
      byKey.addEventListener('click', () => {
        const d = document.getElementById('add-by-key');
        if (!d) return;
        d.open = true;
        d.scrollIntoView({ block: 'nearest' });
        d.querySelector('input, textarea')?.focus();
      });
      const notHere = h('p', { class: 'muted small' }, ctx.t('nodes.discoverNotMesh'), ' ', byKey);
      put(out, h('ul', { class: 'found' }, found.map((f) => {
        const name = h('input', { type: 'text', value: f.name || '', autocomplete: 'off', class: 'short' });
        const add = h('button', { type: 'button', class: 'tool' }, ctx.t('nodes.adopt'));
        add.addEventListener('click', async () => {
          try {
            await svc.jobs.adopt({ node: f.key, key: f.key, region: '', alive: f.alive, heard: f.heard, catchers: f.catchers }, name.value, { owner: true, nodeName: f.name });
            add.replaceWith(h('span', {}, ctx.t('nodes.adopted')));
            redraw();
            dataChanged('devices');
          } catch (err) { ctx.notify(err.message, { kind: 'error' }); }
        });
        return h('li', {}, h('code', {}, f.node), ' ', h('span', {}, ctx.t(`alive.${f.state}`, { name: f.heard?.byName || f.heard?.by })), ' ',
          f.knownAs ? h('span', {}, ctx.t('nodes.knownAs', { name: f.knownAs }))
            : f.state === 'online' || f.state === 'heard' ? [field(ctx.t('nodes.nameFor', { node: f.node }), name), add] : null);
      })), notHere);
    } catch (err) {
      put(out, h('p', { class: 'err', role: 'alert' }, err.code === 'locked' ? lockedNote(ctx) : brokerText(ctx.t, err.message)));
    } finally { button.disabled = false; }
  }, { signal: ctx.signal });
  return form;
}

// What the look-up after an add found (W-75), as a row for the new node: when it was last seen,
// and the version and sensors it answered; for a node never seen, what to check on it.
export function checkedView(ctx, c) {
  const lines = [];
  const age = c.lastSeen ? when(ctx, c.lastSeen) : null;
  if (c.seen === 'online') lines.push(h('p', {}, ctx.t('nodes.check.lastSeen'), ' ', age, ctx.t('nodes.check.online')));
  else if (c.seen === 'offline' && age) lines.push(h('p', {}, ctx.t('nodes.check.lastSeen'), ' ', age, ctx.t('nodes.check.offlineNow')));
  else if (c.seen === 'offline') lines.push(h('p', {}, ctx.t('nodes.check.offline')));
  else if (c.seen === 'history') lines.push(h('p', {}, ctx.t('nodes.check.lastSeen'), ' ', age, '.'));
  else if (c.seen === 'notYours') lines.push(h('p', { class: 'warn-text' }, ctx.t('nodes.check.notYours')));
  else if (c.seen === 'heard') lines.push(h('p', {}, age ? [ctx.t('nodes.check.heardAt'), ' ', age, '. '] : null, ctx.t('nodes.check.heard')));
  else {
    lines.push(h('p', {}, ctx.t('nodes.check.never')), h('p', { class: 'muted small' }, ctx.t('nodes.check.advice')));
    return lines;
  }
  if (c.outcome === 'silent') lines.push(h('p', { class: 'warn-text' }, ctx.t('nodes.check.silent')));
  if (c.outcome === 'refused') lines.push(h('p', { class: 'warn-text' }, ctx.t('nodes.check.refused', { command: c.sent[c.sent.length - 1] })));
  const rows = [['nodes.check.version', c.ver], ['nodes.check.sensors', c.sensors]].filter(([, v]) => v !== null && v !== undefined);
  if (rows.length) lines.push(h('dl', { class: 'checked' }, rows.map(([k, v]) => [h('dt', {}, ctx.t(k)), h('dd', {}, h('code', {}, v || '–'))])));
  return lines;
}

function addForm(ctx, svc, redraw) {
  const key = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', class: 'mono' });
  const name = h('input', { type: 'text', autocomplete: 'off' });
  const out = h('div', { 'aria-live': 'polite' });
  // A bare key does not say how the node is connected, so the owner says. Connected to the internet
  // (Wi-Fi and MQTT, as an Observer is) comes first and is the start (operator 2026-11-27).
  const uplink = h('select', {}, ['mqtt', 'mesh'].map((v) => h('option', { value: v }, ctx.t(`nodes.uplink.${v}`))));
  const submit = h('button', { type: 'submit', class: 'button' }, ctx.t('nodes.add'));
  const form = h('form', { class: 'stack' },
    field(ctx.t('nodes.key'), key, ctx.t('nodes.keyHint')),
    field(ctx.t('nodes.name'), name),
    field(ctx.t('nodes.uplink'), uplink, ctx.t('nodes.uplinkHint')),
    h('p', { class: 'muted small' }, ctx.t('nodes.check.explain')),
    h('div', { class: 'row' }, submit), out);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    let k;
    try {
      k = key.value.replace(/\s+/g, '').toUpperCase();
      if (!/^[0-9A-F]{64}$/.test(k)) throw new Error(ctx.t('nodes.wholeKey'));
      await svc.stores.devices.add({ node: k, key: k, region: '', name: name.value });
      await svc.stores.book.added(k);   // the owner's add: listed in the book again, even after a removal
      await svc.stores.devices.update(k.slice(0, 8), { meshOnly: uplink.value === 'mesh' });
      form.reset();
      redraw();
      dataChanged('devices');
    } catch (err) { put(out, h('p', {}, err.message)); return; }
    // W-75: look it up; one ver and one get sensors if its alive was seen (MQTT only).
    const added = h('p', {}, ctx.t('nodes.added'), ' ', ctx.t('nodes.check.looking'));
    put(out, added);
    submit.disabled = true;
    try {
      const c = await svc.jobs.checkAdded({ node: k.slice(0, 8), signal: ctx.signal });
      const d = await svc.stores.devices.get(k.slice(0, 8));
      put(out, h('div', { class: 'checked-node' }, h('p', {}, h('a', { href: `#/node/${d.node}` }, nameOf(d)), ' ', h('code', { class: 'node-id' }, d.node)), checkedView(ctx, c)));
      redraw();
    } catch (err) {
      if (!ctx.signal.aborted) put(out, h('p', {}, ctx.t('nodes.added'), ' ', err.code === 'locked' ? lockedNote(ctx) : err.code === 'demo' ? ctx.t('demo.sendOff') : ctx.t('nodes.check.failed', { detail: err.message })));
    } finally { submit.disabled = false; }
  }, { signal: ctx.signal });
  return form;
}

export function render(ctx) {
  const body = h('div', {});
  const el = screen('nodes', ctx.t('nav.nodes'), body);
  withServices(ctx, body, async (svc) => {
    const search = h('input', { type: 'search', autocomplete: 'off', enterkeyhint: 'search', class: 'search' });
    const groupFilter = h('select', {});
    const groupField = field(ctx.t('nodes.group'), groupFilter);
    const listSlot = h('div', {});
    const tools = h('div', { class: 'row wrap' });
    let release = null;

    async function draw() {
      const all = (await svc.stores.devices.list()).sort(byName(ctx.lang));
      const groups = await svc.stores.groups.list();
      const chosen = groupFilter.value;
      put(groupFilter, h('option', { value: '' }, ctx.t('nodes.allGroups')),
        groups.map((g) => h('option', { value: g.id, selected: g.id === chosen }, `${g.id} (${g.members.length})`)));
      groupField.hidden = !groups.length;
      const q = search.value.trim().toLowerCase();
      const g = groups.find((x) => x.id === groupFilter.value);
      const shown = all.filter((d) => (!g || g.members.includes(d.node))
        && (!q || [d.name, d.node, d.ver, d.notes].some((v) => String(v || '').toLowerCase().includes(q))));
      if (!all.length) {
        put(listSlot, h('p', {}, ctx.t('nodes.empty')));
      } else if (!shown.length) {
        put(listSlot, h('p', { role: 'status' }, ctx.t('nodes.noMatch')));
      } else {
        put(listSlot, 
          h('p', { class: 'muted small', role: 'status' }, ctx.t('nodes.count', { n: shown.length, of: all.length })),
          table(ctx, svc, shown, release));
      }
      put(tools, ...toolButtons(all));
    }

    function toolButtons(all) {
      if (!all.length) return [];
      const versions = h('button', { type: 'button', class: 'tool' }, ctx.t('nodes.refreshVersions'));
      const fleet = h('button', { type: 'button', class: 'tool' }, ctx.t('nodes.refreshFleet'));
      const status = h('span', { class: 'muted small', 'aria-live': 'polite' });
      versions.addEventListener('click', async () => {
        versions.disabled = true;
        try {
          const r = await svc.jobs.refresh({
            nodes: all.map((d) => d.node), signal: ctx.signal,
            onProgress: (s) => { status.textContent = ctx.t('nodes.refreshing', { name: s.name, i: (s.index ?? 0) + 1, of: s.count ?? all.length }); },
          });
          ctx.notify(ctx.t('nodes.refreshed', { versions: r.versioned, named: r.named, of: all.length }));
          await draw();
        } catch (err) {
          ctx.notify(err.code === 'locked' ? ctx.t('send.locked') : err.message, { kind: 'error' });
        }
        finally { versions.disabled = false; status.textContent = ''; }
      });
      fleet.addEventListener('click', async () => {
        fleet.disabled = true;
        status.textContent = ctx.t('nodes.asking');
        try {
          const r = await svc.fleet();
          ctx.notify(ctx.t('nodes.fleetDone', { n: r.updated, failed: r.failed }));
          await draw();
        } catch (err) { ctx.notify(err.message, { kind: 'error' }); }
        finally { fleet.disabled = false; status.textContent = ''; }
      });
      return [versions, h('span', { class: 'muted small' }, ctx.t('nodes.versionsCost', { n: all.length * 2 })), fleet, status];
    }

    search.addEventListener('input', draw, { signal: ctx.signal });
    groupFilter.addEventListener('change', draw, { signal: ctx.signal });
    put(body, 
      h('div', { class: 'filters' }, field(ctx.t('nodes.search'), search), groupField),
      listSlot,
      tools,
      h('h2', {}, ctx.t('nodes.addTitle')),
      // Open from the start for someone with no nodes or one or two: finding them is why they came.
      h('details', { class: 'block', open: (await svc.stores.devices.list()).length <= FEW_NODES }, h('summary', {}, ctx.t('nodes.discoverTitle')), discoverForm(ctx, svc, draw)),
      h('details', { class: 'block', id: 'add-by-key' }, h('summary', {}, ctx.t('nodes.addByKey')), addForm(ctx, svc, draw)));
    await draw();
    svc.releases().then((r) => { release = r; if (r && !ctx.signal.aborted) draw(); });
  });
  return el;
}
