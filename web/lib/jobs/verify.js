// "Verify settings" (W-40): read a node's vital settings over MQTT, hold them against the rule set the
// national site publishes (meshcoresverige.se/data/node-rules.json, B-381 (a); made by its
// scripts/node-rules.mjs), and say per setting what was found, what is expected and whether a
// difference is a fault or only advice. "Mend" then writes what the owner left ticked, except the radio
// and the Observer's map code, which stay out of remote mending (operator 2026-11-30); the deny list is
// not touched. No DOM.
//
//   loadRules({ fetch, storage, now, url })   -> { rules, at, stale, error }   fetched, kept a day, the copy kept
//   countyFor(rules, region)               the county (SCB code) a region home lies in, or null
//   READS                                  the commands that read the settings, in order
//   readValues(replies)                    { id: value | undefined } from { command: reply | null }
//   findings(rules, scb, values)           [{ id, found, expected, verdict, mend, ticked, fixed }]
//   mendCommands(findings, { picked, name })   the commands for the ticked findings, in the order to send
//
// verdict: 'ok' | 'fault' | 'advice' | 'unread' (no answer) | 'version' (this firmware lacks the setting).

const parseNumber = (x) => (/^\s*-?\d+(\.\d+)?\s*$/.test(String(x ?? '')) ? Number(x) : NaN);

// The rule set's address is data, not code (node-rules-source.json), like Beacon's and GitHub's.
export const RULES_PATH = '/data/node-rules.json';
let source = null;
export const rulesUrl = (read = async (u) => (await fetch(u)).json()) => {
  if (!source) source = Promise.resolve(read(new URL('./node-rules-source.json', import.meta.url).href)).then((j) => j.url);
  return source;
};
export const RULES_FORMAT = 1;
export const RULES_KEY = 'mccontrol.nodeRules';
export const RULES_FRESH_MS = 24 * 3600 * 1000;

// The reads, in the order they are sent: 8 commands over MQTT, all admitted by the deny list.
export const READS = Object.freeze([
  { id: 'radio', command: 'get radio' },
  { id: 'path_hash_mode', command: 'get path.hash.mode' },
  { id: 'regions', command: 'region list allowed' },
  { id: 'home_region', command: 'region home' },
  { id: 'default_region', command: 'region default' },
  { id: 'flood_max_unscoped', command: 'get flood.max.unscoped' },
  { id: 'name', command: 'get name' },
  { id: 'observer_iata', command: 'get mqtt.iata' },
]);

// Settings the page never writes from afar, whatever the rule set says (operator 2026-11-30).
export const NOT_MENDED = Object.freeze(['radio', 'observer_iata']);

export function validRules(r) {
  return Boolean(r && r.format === RULES_FORMAT && r.national?.radio && r.checks && r.counties && typeof r.counties === 'object'
    && Object.values(r.counties).every((c) => /^se[0-9a-z-]*$/.test(c?.scope || '') && Array.isArray(c.home_regions)));
}

const readCache = (storage) => {
  try { const c = JSON.parse(storage?.getItem(RULES_KEY) || 'null'); return c && validRules(c.rules) ? c : null; } catch { return null; }
};

// The rule set: the copy kept here while it is under a day old, else fetched; when the fetch fails the
// kept copy is used however old (stale: true), and with none the error is said.
export async function loadRules({ fetch: get = globalThis.fetch, storage = globalThis.localStorage, now = Date.now(), force = false, url = null } = {}) {
  const kept = readCache(storage);
  if (kept && !force && now - kept.at < RULES_FRESH_MS) return { rules: kept.rules, at: kept.at, stale: false, error: null };
  try {
    const res = await get(url || await rulesUrl(), { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rules = await res.json();
    if (!validRules(rules)) throw new Error(`not a rule set of format ${RULES_FORMAT}`);
    try { storage?.setItem(RULES_KEY, JSON.stringify({ at: now, rules })); } catch { /* kept for this page only */ }
    return { rules, at: now, stale: false, error: null };
  } catch (e) {
    const error = e?.message || String(e);
    return kept ? { rules: kept.rules, at: kept.at, stale: true, error } : { rules: null, at: null, stale: false, error };
  }
}

const lower = (s) => String(s || '').trim().toLowerCase();

// The county whose region, local regions or municipality regions hold `region`.
export function countyFor(rules, region) {
  const r = lower(region);
  if (!r || !rules?.counties) return null;
  for (const [scb, c] of Object.entries(rules.counties)) if (c.scope === r || c.home_regions.includes(r)) return scb;
  for (const [scb, c] of Object.entries(rules.counties)) if (c.municipality_prefix && r.startsWith(c.municipality_prefix) && r.length > c.municipality_prefix.length) return scb;
  return null;
}

// -- the answers ---------------------------------------------------------------------------------

// An answer that says the firmware does not have the setting: unknown command or config, `??: x`.
export const lacks = (reply) => /^(\?\?|unknown (command|config)|err - \?\?|error, unknown)/i.test(String(reply || '').trim());

const strip = (reply) => String(reply ?? '').replace(/^\s*>\s?/, '').trim();

// { command: reply | null } -> { id: value }: undefined when not answered, null when this firmware lacks
// it, else the value as the check wants it.
export function readValues(replies) {
  const out = {};
  for (const { id, command } of READS) {
    const raw = replies[command];
    if (raw === undefined || raw === null) { out[id] = undefined; continue; }
    if (lacks(raw)) { out[id] = null; continue; }
    const v = strip(raw);
    if (id === 'radio') {
      const [freq, bw, sf, cr] = v.split(',').map((x) => parseNumber(x));
      out[id] = [freq, bw, sf, cr].every(Number.isFinite) ? { freq, bw, sf, cr } : undefined;
    } else if (id === 'path_hash_mode' || id === 'flood_max_unscoped') {
      const n = parseNumber(v);
      out[id] = Number.isInteger(n) ? n : undefined;
    } else if (id === 'regions') {
      out[id] = v === '-none-' ? [] : v.split(',').map((x) => lower(x)).filter(Boolean);
    } else if (id === 'home_region') {
      const m = /home is (\S+)/i.exec(v);
      out[id] = m ? (m[1] === '*' ? '' : lower(m[1])) : undefined;
    } else if (id === 'default_region') {
      const m = /default scope is (\S+)/i.exec(v);
      out[id] = m ? (m[1] === '<null>' ? '' : lower(m[1])) : undefined;
    } else if (id === 'observer_iata') {
      out[id] = v.toUpperCase();
    } else {
      out[id] = v;
    }
  }
  return out;
}

// -- the check -----------------------------------------------------------------------------------

const sameRadio = (a, b) => Math.abs(a.freq - b.freq) < 0.0005 && Math.abs(a.bw - b.bw) < 0.0005 && a.sf === b.sf && a.cr === b.cr;
export const radioText = (r) => (r ? `${r.freq},${r.bw},${r.sf},${r.cr}` : '');

// The parents the guides build the regions with (`region def eu|* europe|eu se <county>`).
// `region put <name>` with no parent puts it under the wildcard.
const regionParent = (name) => ({ eu: '', europe: 'eu', se: 'eu' }[name] ?? 'se');
const put = (r) => (r === '*' ? 'region allowf *' : `region put ${r} ${regionParent(r)}`.trim());

export function nameOk(county, name) {
  const n = String(name || '').toUpperCase();
  return county.name_prefixes.some((p) => n.startsWith(`${p}-`) && n.length > p.length + 1);
}

// A suggestion for a name off the pattern: the county's first prefix in front of the place part.
export function suggestName(county, name) {
  const n = String(name || '').trim();
  const place = n.replace(/^SE[^-]*-(?:[A-ZÅÄÖ0-9]{2,4}-)?/i, '') || n;
  return `${county.name_prefixes[0]}-${place}`.slice(0, 31);
}

export function findings(rules, scb, values) {
  const county = rules.counties[scb];
  if (!county) throw new Error(`no county ${scb} in the rule set`);
  const nat = rules.national;
  const verdictFor = (id, key) => rules.checks?.[id]?.[key] || 'advice';
  const out = [];
  const add = (id, found, expected, verdict, mend = null) => {
    const v = values[id] === undefined ? 'unread' : values[id] === null ? 'version' : verdict;
    const mendable = !NOT_MENDED.includes(id) && v !== 'ok' && v !== 'unread' && v !== 'version' && Boolean(mend?.length);
    out.push({ id, found, expected, verdict: v, mend: mendable ? mend : null, ticked: mendable && v === 'fault' });
  };

  const radio = values.radio;
  add('radio', radioText(radio), radioText(nat.radio), radio && sameRadio(radio, nat.radio) ? 'ok' : verdictFor('radio', 'differs'));

  const ph = values.path_hash_mode;
  add('path_hash_mode', ph ?? '', nat.path_hash_mode,
    ph === nat.path_hash_mode ? 'ok' : verdictFor('path_hash_mode', String(ph)),
    [`set path.hash.mode ${nat.path_hash_mode}`]);

  const want = [...nat.regions, county.scope];
  const have = values.regions || [];
  const missing = want.filter((r) => !have.includes(r));
  const allowedHere = new Set([...want, ...county.home_regions]);
  const extra = have.filter((r) => !allowedHere.has(r) && !(county.municipality_prefix && r.startsWith(county.municipality_prefix)));
  add('regions', have.join(' '), want.join(' '),
    missing.length ? verdictFor('regions', 'missing') : extra.length ? verdictFor('regions', 'extra') : 'ok',
    missing.length ? [...missing.map(put), 'region save'] : null);
  out[out.length - 1].missing = missing;
  out[out.length - 1].extra = extra;

  const home = values.home_region;
  const homeOk = home && (county.home_regions.includes(home)
    || (county.municipality_prefix && home.startsWith(county.municipality_prefix) && home.length > county.municipality_prefix.length));
  add('home_region', home ?? '', county.scope, homeOk ? 'ok' : verdictFor('home_region', home ? 'outside' : 'missing'),
    // the county's region and the ones above it, when missing, before it can be the home
    [...(missing.includes(county.scope) ? missing.filter((r) => r === 'eu' || r === 'se' || r === county.scope).map(put) : []),
      `region home ${county.scope}`, 'region save']);

  const def = values.default_region;
  add('default_region', def ?? '', nat.default_region, def === nat.default_region ? 'ok' : verdictFor('default_region', 'differs'),
    [`region default ${nat.default_region}`]);

  const fl = values.flood_max_unscoped;
  add('flood_max_unscoped', fl ?? '', nat.flood_max_unscoped, fl === nat.flood_max_unscoped ? 'ok' : verdictFor('flood_max_unscoped', 'differs'),
    [`set flood.max.unscoped ${nat.flood_max_unscoped}`]);

  const name = values.name;
  add('name', name ?? '', `${county.name_prefixes[0]}-<…>`, name && nameOk(county, name) ? 'ok' : verdictFor('name', 'pattern'),
    name ? [`set name ${suggestName(county, name)}`] : null);

  const iata = values.observer_iata;
  add('observer_iata', iata ?? '', county.iata, iata === county.iata ? 'ok' : verdictFor('observer_iata', 'differs'));
  return out;
}

// The commands for the ticked findings, each once, in the findings' order, which the firmware takes:
// the regions before the home region (a home region must exist), `region save` once after the region commands, then the rest. `name`
// replaces the suggested `set name` with the owner's own text.
export function mendCommands(list, { picked = null, name = null } = {}) {
  const ticked = list.filter((f) => f.mend && (picked ? picked.has(f.id) : f.ticked));
  const regions = [];
  const rest = [];
  for (const f of ticked) {
    for (const c of f.mend) {
      if (c === 'region save') continue;
      const cmd = f.id === 'name' && name !== null ? `set name ${String(name).trim()}` : c;
      const into = /^region /.test(cmd) ? regions : rest;
      if (!into.includes(cmd)) into.push(cmd);
    }
  }
  const needsSave = regions.some((c) => /^region (put|allowf|home) /.test(c));
  return [...regions, ...(needsSave ? ['region save'] : []), ...rest];
}
