// The page's one debug log and the report built from it (planning/mccontrol/debug-report-plan-20261219.md).
// The log (lib/debug/log.js) hears page errors, toasts, status line changes and the road switch's
// decisions; it is sealed with the unlocked key (handle.sealLocal) into the meta store, at most every
// 10 s while something changed, and opened again at the next unlock. While the key is locked it
// waits in memory. In the demo (W-39) it is never stored: a demo page leaves nothing behind.
//
//   startDebug()                       once, by the shell, after the key session
//   debugDecide(scope, option, value)  a UI decision: { disabled, why }
//   debugLog                           the log (count, size, clear, on)
//   collectReport()                    the report as an object (needs the key unlocked)
import { createDebugLog, openLog, sealLog } from '../lib/debug/log.js';
import { buildReport, scrubText } from '../lib/debug/report.js';
import { isDemo } from './demo/mode.js';
import { onNotify } from './notify.js';
import { setDecideTap } from './debug-tap.js';
import { onStatusChange, statusItems } from './statusline.js';
import { currentPrefs } from './prefs.js';
import { readVersion } from './update.js';
import { currentHandle, keyStatus, onKeyStatus } from './screens/key-session.js';
import { services } from './screens/node-services.js';
import { companionKind, lowBatteryVolts, meshAfterMins, notHeardHours, regionBrokers } from './screens/settings-store.js';

export const META_ID = 'debug.log';
const SAVE_AFTER_MS = 10000;

export const debugLog = createDebugLog();
export const debugDecide = (scope, option, value) => debugLog.decide(scope, option, value);

let started = false;
let owner = null;          // the key whose log is open (loaded), or null
let timer = null;

async function storesOf(key) {
  return (await services(key)).stores;
}

async function save() {
  timer = null;
  const handle = currentHandle();
  if (isDemo() || !handle || !owner || owner !== handle.publicKeyHex || !debugLog.dirty) return;
  try {
    await (await storesOf(owner)).meta.set(META_ID, sealLog(handle, debugLog.snapshot()));
    debugLog.saved();
  } catch (err) {
    console.warn('the debug log was not saved:', err);
  }
}

function later() {
  if (!timer) timer = setTimeout(save, SAVE_AFTER_MS);
}

// At unlock: the saved log of this key under what this page heard since.
async function open() {
  const handle = currentHandle();
  if (!handle || owner === handle.publicKeyHex) return;
  owner = handle.publicKeyHex;
  if (isDemo()) return;
  try {
    const sealed = await (await storesOf(owner)).meta.get(META_ID);
    if (sealed) debugLog.restore(openLog(handle, sealed instanceof Uint8Array ? sealed : new Uint8Array(sealed)));
  } catch (err) {
    debugLog.add('error', { message: `the saved debug log did not open: ${scrubText(err?.message || String(err), 160)}` });
  }
  if (debugLog.dirty) later();
}

export function startDebug() {
  if (started) return;
  started = true;
  const g = globalThis;
  g.addEventListener?.('error', (e) => debugLog.add('error', {
    message: scrubText(e.message || String(e.error || e), 300), where: scrubText(`${e.filename || ''}:${e.lineno || ''}`, 160),
    stack: scrubText(String(e.error?.stack || '').split('\n').slice(0, 8).join('\n'), 1200) }));
  g.addEventListener?.('unhandledrejection', (e) => debugLog.add('error', {
    message: scrubText(e.reason?.message || String(e.reason), 300),
    stack: scrubText(String(e.reason?.stack || '').split('\n').slice(0, 8).join('\n'), 1200) }));
  onNotify((text, kind) => debugLog.add('toast', { level: kind, text: scrubText(text, 300) }));
  let last = {};
  onStatusChange(() => {
    for (const s of statusItems()) {
      if (s.name === 'clock') continue;
      const now = `${s.state}|${s.word}`;
      if (last[s.name] !== now) debugLog.add('status', { name: s.name, state: s.state, word: scrubText(s.word, 60) });
      last[s.name] = now;
    }
  });
  setDecideTap(debugDecide);
  debugLog.on(later);
  onKeyStatus(() => { open().catch(() => {}); });
  open().catch(() => {});
  g.document?.addEventListener('visibilitychange', () => { if (g.document.visibilityState === 'hidden') save(); });
}

// The controls on the page now, enabled or not, and why (a disabled road option carries its reason
// as its label's title). Values are never read: only what a control says and whether it can be used.
export function visibleControls(doc = globalThis.document) {
  if (!doc) return [];
  const rows = [];
  for (const el of doc.querySelectorAll('button, select, input[type="radio"], input[type="checkbox"], a.button')) {
    if (el.closest('[hidden], .visually-hidden') || el.closest('.debug-report')) continue;
    const label = el.closest('label');
    const text = (el.getAttribute('aria-label') || (label || el).textContent || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const why = el.title || label?.title || '';
    rows.push({ control: scrubText(text, 60), disabled: Boolean(el.disabled), ...(why ? { why: scrubText(why, 200) } : {}),
      ...(el.type === 'radio' || el.type === 'checkbox' ? { checked: el.checked } : {}) });
    if (rows.length >= 150) break;
  }
  return rows;
}

async function browserFacts() {
  const n = globalThis.navigator || {};
  let persisted = null;
  let estimate = null;
  try { persisted = await n.storage?.persisted?.(); } catch { /* unknown */ }
  try { const e = await n.storage?.estimate?.(); estimate = e ? { usage: e.usage ?? null, quota: e.quota ?? null } : null; } catch { /* unknown */ }
  return {
    browser: { userAgent: n.userAgent || null, languages: n.languages || null, online: n.onLine ?? null,
      installed: Boolean(globalThis.matchMedia?.('(display-mode: standalone)').matches),
      webSerial: Boolean(n.serial), webBluetooth: Boolean(n.bluetooth), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    storage: { persisted, ...estimate, demo: isDemo() },
  };
}

export async function collectReport() {
  const handle = currentHandle();
  if (!handle) throw new Error('The key is locked.');
  const svc = await services(handle.publicKeyHex);
  const devices = await svc.stores.devices.list();
  const history = await svc.stores.history.list({ limit: 2000 });
  const version = await readVersion().catch(() => ({ version: 'unknown' }));
  const { browser, storage } = await browserFacts();
  const snap = debugLog.snapshot();
  // A decision's scope names a node by its first 8 hex: in the report, by the node's id like elsewhere.
  const byNode = new Map(devices.map((d) => [d.node, d]));
  const report = buildReport({
    rules: svc.rules, devices, history, browser, storage,
    app: { version: version.version || null, commit: version.commit || null, lang: currentPrefs().lang ?? null },
    settings: { prefs: currentPrefs(), lowBatteryVolts: lowBatteryVolts(), notHeardHours: notHeardHours(),
      meshAfterMins: meshAfterMins(), companionKind: companionKind(),
      commandServers: regionBrokers() },
    key: keyStatus(),
    status: statusItems().filter((s) => s.name !== 'clock'),
    log: snap,
    controls: visibleControls(),
  });
  const decisions = {};
  for (const [scope, opts] of Object.entries(report.ui.decisions)) {
    const m = /^road:([0-9A-F]{8})$/.exec(scope);
    const d = m ? byNode.get(m[1]) : null;
    decisions[m ? `road:${(d && report.nodes[devices.indexOf(d)]?.id) || 'unknown'}` : scope] = opts;
  }
  report.ui.decisions = decisions;
  report.log = { events: snap.events.length, bytes: debugLog.size() };
  return report;
}
