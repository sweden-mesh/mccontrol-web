// Setup's "Debug report" tab (planning/mccontrol/debug-report-plan-20261219.md): build the report,
// read it, copy or download it, clear the log. The app never sends it anywhere.
import { h } from '../dom.js';
import { tabScreen } from './key-kit.js';
import { collectReport, debugLog } from '../debug.js';
import { keyText } from '../key-errors.js';

export function render(ctx) {
  const { t } = ctx;
  const out = h('textarea', { class: 'debug-report-text', readonly: true, rows: 14, spellcheck: 'false',
    'aria-label': t('debug.reportLabel'), hidden: true });
  const status = h('p', { role: 'status' });
  const counts = h('p', { class: 'muted' });
  const drawCounts = () => { counts.textContent = t('debug.counts', { n: debugLog.count(), kb: Math.max(1, Math.round(debugLog.size() / 1024)) }); };
  drawCounts();
  const off = debugLog.on(drawCounts);
  ctx.signal?.addEventListener('abort', off);

  const build = h('button', { type: 'button', class: 'button' }, t('debug.build'));
  const copy = h('button', { type: 'button', class: 'button', disabled: true }, t('debug.copy'));
  const download = h('button', { type: 'button', class: 'button', disabled: true }, t('debug.download'));
  const clear = h('button', { type: 'button', class: 'button' }, t('debug.clear'));
  let text = '';

  build.addEventListener('click', async () => {
    build.disabled = true;
    status.textContent = t('debug.building');
    try {
      text = JSON.stringify(await collectReport(), null, 1);
      out.value = text;
      out.hidden = false;
      copy.disabled = false;
      download.disabled = false;
      status.textContent = t('debug.built', { kb: Math.max(1, Math.round(text.length / 1024)) });
    } catch (err) {
      status.textContent = t('debug.failed', { reason: keyText(t, err) });
    } finally {
      build.disabled = false;
    }
  });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      ctx.notify(t('debug.copied'));
    } catch {
      out.focus();
      out.select();
      ctx.notify(t('report.refused'), { kind: 'warning' });
    }
  });
  download.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = h('a', { href: url, download: `mccontrol-debug-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });
  clear.addEventListener('click', () => {
    debugLog.clear();
    status.textContent = t('debug.cleared');
  });

  return tabScreen('debug', t('setup.tab.debug'),
    h('div', { class: 'debug-report' },
      h('p', {}, t('debug.body')),
      h('p', { class: 'muted' }, t('debug.privacy')),
      counts,
      h('div', { class: 'row' }, build, copy, download, clear),
      status, out));
}
