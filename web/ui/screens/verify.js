// "Verify settings" for one node (W-40), in the node's Settings tab (standard layout) and its details
// (retro): choose the county, read eight settings over MQTT, see per setting what was found, what is
// expected and whether a difference is a fault or advice, then Mend what is ticked: the commands are
// shown, one confirmation sends them one at a time (stopping at the first that fails), and the
// settings are read again. The rules: lib/jobs/verify.js, from the national site's rule set.
//
// Over MQTT only, for a node on the sealed plane (operator 2026-11-30: lou-21 checks over MQTT, not
// over the mesh or a relay). The radio and the Observer's map code are shown but never mended.
import { h } from '../dom.js';
import { confirm, put } from './node-kit.js';
import { uid } from './key-kit.js';
import { scheme } from '../../lib/jobs/scheme.js';
import { READS, countyFor, findings, loadRules, mendCommands, readValues } from '../../lib/jobs/verify.js';

const failed = (o) => !o?.result || !o.result.ok || /^(err|error)\b/i.test(String(o.result.reply || '').trim());

export function verifyBlock(ctx, svc, device) {
  const { t } = ctx;
  const root = h('section', { class: 'verify', 'aria-labelledby': `verify-${device.node}` },
    h('h2', { id: `verify-${device.node}` }, t('verify.title')));
  if (svc.rules.deviceMeshOnly(device) || scheme(svc.rules, device) !== 'mcc3') {
    root.append(h('p', { class: 'muted' }, t('verify.mqttOnly')));
    return root;
  }
  const body = h('div', {});
  root.append(h('p', {}, t('verify.lede')), body);

  let rules = null;
  let report = null;            // the findings of the last read
  let busy = false;
  const picked = new Set();
  const status = h('p', { class: 'hint-line', role: 'status' });
  const table = h('div', {});
  const mendArea = h('div', {});
  const countyId = uid('verify-county');
  const county = h('select', { id: countyId });
  const read = h('button', { type: 'button', class: 'button' }, t('verify.read'));

  const word = (v) => t(`verify.verdict.${v}`);
  const setBusy = (on) => { busy = on; read.disabled = on || !county.value; for (const b of mendArea.querySelectorAll('button')) b.disabled = on; };

  async function sendOne(command) {
    const out = await svc.jobs.send({ command, nodes: [device.node], road: 'mqtt', signal: ctx.signal });
    return out.outcomes[0];
  }

  async function readAll() {
    const replies = {};
    for (const [i, { command }] of READS.entries()) {
      if (ctx.signal?.aborted) break;
      status.textContent = t('verify.reading', { n: i + 1, of: READS.length, command });
      const o = await sendOne(command);
      replies[command] = o?.result ? o.result.reply ?? '' : null;
    }
    return replies;
  }

  function drawReport() {
    if (!report) { put(table, []); put(mendArea, []); return; }
    picked.clear();
    for (const f of report) if (f.ticked) picked.add(f.id);
    const nameInput = h('input', { type: 'text', id: uid('verify-name'), maxlength: '31', spellcheck: 'false', autocomplete: 'off' });
    const nameFinding = report.find((f) => f.id === 'name');
    if (nameFinding?.mend) nameInput.value = nameFinding.mend[0].replace(/^set name /, '');
    const rows = report.map((f) => {
      const box = f.mend ? h('input', { type: 'checkbox', id: uid('verify-mend'), checked: f.ticked, 'aria-label': t('verify.mendLabel', { setting: t(`verify.setting.${f.id}`) }) }) : null;
      box?.addEventListener('change', () => { if (box.checked) picked.add(f.id); else picked.delete(f.id); drawMend(); });
      const note = f.id === 'radio' || f.id === 'observer_iata' ? (f.verdict === 'ok' ? null : h('span', { class: 'muted' }, ' ', t(`verify.notMended.${f.id}`))) : null;
      return h('tr', { class: `verify-${f.verdict}` },
        h('th', { scope: 'row' }, t(`verify.setting.${f.id}`)),
        h('td', { 'data-label': t('verify.col.found') }, h('code', {}, f.found === '' ? '–' : String(f.found))),
        h('td', { 'data-label': t('verify.col.expected') }, h('code', {}, String(f.expected))),
        h('td', { class: 'verify-verdict', 'data-label': t('verify.col.verdict') }, word(f.verdict), note,
          f.id === 'regions' && f.extra?.length ? h('span', { class: 'muted' }, ' ', t('verify.extra', { list: f.extra.join(' ') })) : null),
        h('td', { 'data-label': f.mend ? t('verify.col.mend') : null }, box, f.id === 'name' && f.mend ? [' ', h('label', { class: 'visually-hidden', for: nameInput.id }, t('verify.newName')), nameInput] : null));
    });
    put(table, h('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': t('verify.title') },
      h('table', { class: 'verify-table' },
        h('thead', {}, h('tr', {}, ['setting', 'found', 'expected', 'verdict', 'mend'].map((c) => h('th', { scope: 'col' }, t(`verify.col.${c}`))))),
        h('tbody', {}, rows))));
    nameInput.addEventListener('input', () => drawMend());
    drawMend = () => drawMendWith(nameInput);
    drawMend();
  }

  let drawMend = () => {};
  function drawMendWith(nameInput) {
    const cmds = mendCommands(report, { picked, name: picked.has('name') ? nameInput.value : null });
    if (!cmds.length) { put(mendArea, report.some((f) => f.mend) ? h('p', { class: 'muted' }, t('verify.nothingTicked')) : null); return; }
    const go = h('button', { type: 'button', class: 'button' }, t('verify.mend', { n: cmds.length }));
    go.addEventListener('click', () => mend(cmds));
    put(mendArea, h('p', { class: 'row wrap' }, go, h('span', { class: 'muted' }, t('verify.mendAir', { n: cmds.length }))));
  }

  async function mend(cmds) {
    if (busy) return;
    if (cmds.some((c) => /^set name\s*$/.test(c))) { status.textContent = t('verify.emptyName'); return; }
    const ok = await confirm(ctx, {
      title: t('verify.confirmTitle', { name: device.name || device.node }),
      lines: [t('verify.confirmBody'), h('ol', { class: 'verify-cmds' }, cmds.map((c) => h('li', {}, h('code', {}, c))))],
      confirmLabel: t('verify.send', { n: cmds.length }),
    });
    if (!ok) return;
    setBusy(true);
    try {
      for (const [i, command] of cmds.entries()) {
        status.textContent = t('verify.sending', { n: i + 1, of: cmds.length, command });
        const o = await sendOne(command);
        if (failed(o)) {
          status.textContent = t('verify.stopped', { command, reply: o?.result?.reply || t('verify.noAnswer') });
          return;
        }
      }
      status.textContent = t('verify.rereading');
      report = findings(rules, county.value, readValues(await readAll()));
      drawReport();
      status.textContent = t('verify.mended');
    } catch (e) {
      status.textContent = e?.message || String(e);
    } finally { setBusy(false); }
  }

  read.addEventListener('click', async () => {
    if (busy || !rules || !county.value) return;
    setBusy(true);
    try {
      report = findings(rules, county.value, readValues(await readAll()));
      drawReport();
      const faults = report.filter((f) => f.verdict === 'fault').length;
      const advice = report.filter((f) => f.verdict === 'advice').length;
      status.textContent = t('verify.summary', { faults, advice });
    } catch (e) {
      status.textContent = e?.message || String(e);
    } finally { setBusy(false); }
  });

  county.addEventListener('change', async () => {
    report = null;
    drawReport();
    read.disabled = busy || !county.value;
    try { await svc.stores.devices.update(device.node, { verifyCounty: county.value }); } catch { /* kept for this view */ }
  });

  (async () => {
    const r = await loadRules();
    rules = r.rules;
    if (!rules) { put(body, h('p', { class: 'err' }, t('verify.noRules', { error: r.error }))); return; }
    const start = device.verifyCounty && rules.counties[device.verifyCounty] ? device.verifyCounty : countyFor(rules, device.alive?.region) || '';
    put(county, h('option', { value: '' }, t('verify.pickCounty')),
      Object.entries(rules.counties).sort((a, b) => a[1].name.localeCompare(b[1].name, ctx.lang)).map(([scb, c]) => h('option', { value: scb }, c.name)));
    county.value = start;
    read.disabled = !county.value;
    const when = new Date(r.at).toISOString().slice(0, 10);
    put(body,
      h('div', { class: 'field' }, h('label', { for: countyId }, t('verify.county')), county,
        h('p', { class: 'hint-line' }, t('verify.countyHint'))),
      h('p', { class: 'row wrap' }, read, h('span', { class: 'muted' }, t('verify.readAir', { n: READS.length }))),
      h('p', { class: 'hint-line' }, r.stale ? t('verify.rulesStale', { when, error: r.error }) : t('verify.rulesFrom', { when })),
      status, table, mendArea);
  })().catch((e) => put(body, h('p', { class: 'err' }, e?.message || String(e))));

  return root;
}
