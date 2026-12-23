// The newest firmware release per lineage, from the GitHub releases of each lou repository
// (MeshCore-lou-core, -observer, -gdpr) and of the old MeshCore-lou, which holds core and
// Observer up to the move. The URLs are in releases.json, so the third-party origin is data, not
// code; it must be in the CSP's connect-src. Asked at most once an hour per key: the answer is
// kept in the meta store. A failure (offline, rate limit, CSP) gives the last cached answer or
// null: the screens then show no "update available" mark, never a wrong one. A repository with no
// releases, or one that fails, adds nothing; a release without images (an update pointer) is skipped.
const CACHE_ID = 'releases';

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

let conf = null;
export const releaseSource = (read = fetchJson) => {
  if (!conf) conf = read(new URL('./releases.json', import.meta.url).href);
  return conf;
};

// A firmware image among a release's assets; a list given without assets counts as having them.
const IMAGE = /\.(bin|uf2|hex|zip)$/i;
const hasImages = (r) => !Array.isArray(r.assets) || r.assets.some((a) => IMAGE.test(a?.name || ''));

// The newest release that is neither a draft nor a pre-release and carries images:
// { tag, name, url, published }, plus repo, page and lineages when `src` (a releases.json row) is given.
export function newestRelease(list, src = null) {
  const r = (Array.isArray(list) ? list : []).find((x) => x && !x.draft && !x.prerelease && x.tag_name && hasImages(x));
  if (!r) return null;
  const out = { tag: r.tag_name, name: r.name || r.tag_name, url: r.html_url || null, published: r.published_at || null };
  return src ? { ...out, repo: src.repo || null, page: src.page || null, lineages: src.lineages || null } : out;
}

// Which lou repository a version belongs to: 'gdpr', 'observer', 'core', or null when it says
// none. A gdpr image of today still says -observer (L24-69) and reads as Observer; an Observer's
// alive starts `o-lou-`.
export function lineageOf(version) {
  const text = (version || '').toLowerCase();
  if (text.includes('-gdpr')) return 'gdpr';
  if (text.startsWith('o-lou-') || text.includes('-observer')) return 'observer';
  if (text.startsWith('lou-') || text.includes('-lou-')) return 'core';
  return null;
}

const roughRevision = (tag) => Number((/-(?:lou|ar)-(\d+)/i.exec(tag || '') || [])[1] ?? -1);

// `meta` is stores.meta; `read(url)` fetches JSON (tests pass a fake); `source` the parsed
// releases.json (tests pass their own). The answer is the newest release over all repositories,
// with `sources`, the newest of each, for releaseFor.
export async function latestRelease({ meta = null, read = fetchJson, now = () => Date.now(), source = null } = {}) {
  const where = source || await releaseSource();
  const cached = meta ? await meta.get(CACHE_ID) : null;
  if (cached && now() - cached.fetched < where.cache_secs * 1000) return cached.release;
  const repos = where.repos || [{ api: where.api, page: where.page, repo: null, lineages: null }];
  const got = await Promise.allSettled(repos.map(async (src) => newestRelease(await read(src.api), src)));
  if (got.every((g) => g.status === 'rejected')) return cached?.release ?? null;
  const sources = got.filter((g) => g.status === 'fulfilled' && g.value).map((g) => g.value);
  if (!sources.length) return null;
  const best = sources.reduce((a, b) => (roughRevision(b.tag) > roughRevision(a.tag) ? b : a));
  const release = { ...best, sources };
  if (meta) await meta.set(CACHE_ID, { fetched: now(), release });
  return release;
}

// The release a node on `version` updates to: the newest by revision among the repositories of
// its lineage (any repository when the version names none; a tie goes to the one listed first,
// the lineage's own). An answer without `sources` (cached before the move) is taken as it is.
export function releaseFor(rules, version, release) {
  if (!release || !Array.isArray(release.sources)) return release || null;
  const lin = lineageOf(version);
  let best = null; let bestRev = null;
  for (const s of release.sources) {
    if (lin && s.lineages && !s.lineages.includes(lin)) continue;
    const rev = rules.revision(s.tag);
    if (rev === null) continue;
    if (best === null || rev > bestRev) { best = s; bestRev = rev; }
  }
  return best;
}

// Is the release for this node newer than what it runs? null when either is unknown.
export function updateAvailable(rules, version, release) {
  const rel = releaseFor(rules, version, release);
  if (!version || !rel) return null;
  const mine = rules.revision(version);
  const theirs = rules.revision(rel.tag);
  if (mine === null || theirs === null) return null;
  return theirs > mine;
}
