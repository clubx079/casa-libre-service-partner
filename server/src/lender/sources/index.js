// discoverLenders(): runs the lender directories, merges their entries into one lender record per
// company (root domain, else slug(company)+state), resolves missing websites and applies the blocklist.
import { newLender, normCompany, lenderId, rootDomainOf, mergeLenders } from '../schema.js';
import { normalizePhone, NON_OWNED_HOSTS } from '../../extract.js';
import { applyBlocklist, bigLenderMatch, bankOrCreditUnionByName, nonLenderByName, sizeVerdict } from '../blocklist.js';
import { createFetcher } from './fetch.js';
import { resolveStates } from './states.js';
import { discoverSfra } from './sfranalytics.js';
import { discoverPll } from './privatelenderlink.js';
import { discoverFlipperforce } from './flipperforce.js';
import { discoverAapl } from './aapl.js';
import { discoverBiggerpockets } from './biggerpockets.js';
import { discoverMaps } from './maps.js';
import { resolveWebsite } from './resolveWebsite.js';

export const DEFAULT_SOURCES = ['sfranalytics', 'privatelenderlink', 'flipperforce', 'aapl', 'biggerpockets'];
// Order = trust for names/websites when sources disagree.
const SOURCE_RANK = { privatelenderlink: 1, flipperforce: 2, aapl: 3, sfranalytics: 4, biggerpockets: 5, google_maps: 6 };

const GENERIC_TAIL = /^(capital|lending|lender|loans?|financial|finance|funding|mortgage|investments?|partners|services|group|company|holdings|fund|private lending|real estate)( |$)/;

/** Grouping key for a company name ("Easy Street Capital LLC" -> "easy street capital"). */
export const nameKey = (name) => normCompany(String(name || '').replace(/\(.*?\)/g, ' ')).replace(/^the /, '');

/** "LENDYX LLC" -> "Lendyx LLC"; mixed-case names are kept. */
export function displayName(name) {
  const s = String(name || '').replace(/\s+/g, ' ').trim();
  if (!s || /[a-z]/.test(s)) return s;
  return s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\b(Llc|Lp|Llp|Inc|Spv|Usa|Ii|Iii|Iv|Dscr|Fl|Tx|Ny|Ca)\b/g, (m) => m.toUpperCase());
}

/** Strip a name down to its core when everything after it is generic ("easy street capital" -> "easy street"). */
function coreKey(key) {
  const words = key.split(' ');
  for (let i = 1; i < words.length; i++) {
    let rest = words.slice(i).join(' ');
    while (rest && GENERIC_TAIL.test(rest)) rest = rest.replace(GENERIC_TAIL, '').trim();
    const head = words.slice(0, i);
    if (!rest && head.join('').length >= 5 && head.some((w) => !GENERIC_TAIL.test(w))) return head.join(' ');
  }
  return key;
}

/** Numbered vehicles of one sponsor ("atab 5", "atab 16", "snap home funding i") -> "atab" / "snap home funding". */
function seriesKey(key) {
  const head = key.replace(/(?: (?:series|fund|trust|spv|reit))?(?: (?:[0-9]{1,4}|[ivx]{1,4}|[a-h]))+$/, '').trim();
  if (head === key || head.replace(/ /g, '').length < 4) return null;
  if (head.split(' ').every((w) => GENERIC_TAIL.test(w))) return null;
  return head;
}

function ownDomain(website) {
  if (!website) return null;
  const d = rootDomainOf(website);
  if (!d || NON_OWNED_HOSTS.test(d)) return null;
  return d;
}

/** Union-find grouping of raw entries by name key, core name and own domain. */
export function groupEntries(entries) {
  const parent = entries.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => { const x = find(a); const y = find(b); if (x !== y) parent[Math.max(x, y)] = Math.min(x, y); };
  const byKey = new Map();
  const link = (k, i) => { if (!k) return; if (byKey.has(k)) union(byKey.get(k), i); else byKey.set(k, i); };
  entries.forEach((e, i) => {
    const k = nameKey(e.company);
    link('n:' + k, i);
    link('c:' + coreKey(k), i);
    const sk = seriesKey(k);
    if (sk) { link('n:' + sk, i); link('c:' + coreKey(sk), i); }
    for (const a of e.aliases || []) link('n:' + nameKey(a), i);
    if (e.sourceProfileUrl) link('p:' + e.sourceProfileUrl, i);
    const d = ownDomain(e.website);
    if (d) link('d:' + d, i);
  });
  const groups = new Map();
  entries.forEach((e, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(e); });
  return [...groups.values()];
}

const srcOf = (e) => e.discoveredFrom?.source || 'unknown';
const byRank = (a, b) => (SOURCE_RANK[srcOf(a)] || 9) - (SOURCE_RANK[srcOf(b)] || 9);

/** Build one lender record from a group of raw entries (no network). */
export function buildLender(group, now = new Date().toISOString()) {
  const g = group.slice().sort(byRank);
  const withSite = g.find((e) => ownDomain(e.website));
  const company = displayName((withSite || g[0]).company);
  const aliases = [...new Set(g.flatMap((e) => [e.company, ...(e.aliases || [])]).map(displayName).filter((n) => n && n !== company))];
  const hqEntry = g.find((e) => e.hq?.city || e.hq?.state || e.hq?.address);
  const hq = { city: hqEntry?.hq?.city || null, state: hqEntry?.hq?.state || null, address: hqEntry?.hq?.address || null };
  const regionState = g.map((e) => e.regionState).find(Boolean) || null;

  // Activity: every region/scope we saw; the headline is the largest 12-month count in a state/metro.
  const byRegion = [];
  for (const e of g) {
    const a = e.activity;
    if (!a || a.loans == null) continue;
    if (byRegion.some((r) => r.url === a.url && r.scope === a.scope)) continue;
    byRegion.push({ loans: a.loans, period: a.period, source: a.source, url: a.url, scope: a.scope, state: a.state || null, last90: a.last90 ?? null, lastLoan: a.lastLoan || null, detail: e.discoveredFrom?.detail || null });
  }
  const twelve = byRegion.filter((r) => /12 months/.test(r.period) && !/national/i.test(r.scope || ''));
  const head = (twelve.length ? twelve : byRegion).slice().sort((a, b) => b.loans - a.loans)[0] || null;
  const activity = head ? { loans: head.loans, period: head.period, source: head.source, url: head.url, scope: head.scope, byRegion } : null;

  const phones = [];
  for (const e of g) {
    if (!e.phone?.value) continue;
    const p = normalizePhone(e.phone.value, 'US');
    if (p && !phones.some((x) => x.e164 === p.e164)) phones.push({ value: e.phone.value, e164: p.e164, type: p.type || null, source: e.phone.source, url: e.phone.url });
  }
  const people = [];
  for (const e of g) for (const p of e.people || []) {
    const ex = people.find((x) => nameKey(x.name) === nameKey(p.name));
    if (ex) ex.sources.push(...p.sources.filter((s) => !ex.sources.some((y) => y.url === s.url)));
    else people.push({ name: p.name, title: p.title ?? null, sources: [...p.sources] });
  }
  const size = {};
  for (const e of g) for (const [k, v] of Object.entries(e.size || {})) if (v != null && size[k] == null) size[k] = v;
  const li = g.find((e) => e.linkedinCompany);
  const gbp = g.find((e) => e.gbp)?.gbp || null;

  const website = withSite ? withSite.website : null;
  const domain = ownDomain(website);
  const lender = newLender({
    id: lenderId({ domain, company, state: hq.state || regionState }),
    company,
    domain,
    website,
    hq,
    discoveredFrom: g.map((e) => e.discoveredFrom).filter(Boolean),
    products: [...new Set(g.flatMap((e) => e.products || []))],
    activity,
    people,
    contacts: { business: { emails: [], phones, whatsapp: [] }, owner: { email: null, phone: null } },
    linkedin: li ? { company: { url: li.linkedinCompany, confidence: 'likely', source: srcOf(li) }, owner: null } : undefined,
    signals: gbp ? { gbp } : undefined,
    stages: { discover: now },
  });
  // Dedupe provenance (same page may list the lender twice).
  const seen = new Set();
  lender.discoveredFrom = lender.discoveredFrom.filter((p) => { const k = `${p.source}|${p.url}|${p.detail || ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
  lender.discovery = {
    aliases,
    regionState,
    nmls: g.map((e) => e.nmls).find(Boolean) || null,
    size,
    topStates: g.map((e) => e.topStates).find((t) => t?.length) || [],
    sourceProfiles: [...new Set(g.map((e) => e.sourceProfileUrl).filter(Boolean))],
    descriptions: [...new Set(g.map((e) => e.description).filter(Boolean))].slice(0, 3),
    websiteFrom: withSite ? srcOf(withSite) : null,
  };
  return lender;
}

/** Cheap pre-check before spending a search on the website: big by name, bank/CU by name, size rule. */
function preBlocked(lender, thresholds) {
  for (const n of [lender.company, ...(lender.discovery?.aliases || [])]) if (bigLenderMatch(n, lender.domain)) return true;
  if (bankOrCreditUnionByName(lender.company) || nonLenderByName(lender.company)) return true;
  return sizeVerdict(lender, thresholds).big;
}

// Rank candidates: real businesses that market to borrowers (directory listings, a website) with
// recorded small-to-mid activity first; anonymous single-purpose LLCs from the recordings last.
const DIRECTORY_SOURCES = new Set(['privatelenderlink', 'flipperforce', 'aapl', 'biggerpockets', 'google_maps']);
function priority(l) {
  const srcs = new Set(l.discoveredFrom.map((d) => d.source));
  const loans = l.activity?.loans ?? 0;
  let p = Math.min(srcs.size, 4);
  if ([...srcs].some((s) => DIRECTORY_SOURCES.has(s))) p += 6;
  if (l.website) p += 3;
  if (loans >= 10) p += 6; else if (loans >= 3) p += 3; else if (l.activity) p += 1;
  if (/\d/.test(l.company) && !l.website) p -= 2; // "Con2444 LLC", "Atab 5 LLC"
  if (/\b(?:lend|lending|lender|loans?|funding|capital|financ|mortgage|credit)/i.test(l.company)) p += 1;
  return p;
}

async function collect(gen, out, log, name) {
  try {
    for await (const e of gen) out.push(e);
  } catch (e) {
    log?.(`${name}: failed: ${e.message}`);
  }
}

/**
 * discoverLenders({ states, counties, limit, onLender, log, ... }) -> Promise<lender[]>
 *
 * Options:
 *  states       ['FL','Texas',...] (empty = all states)
 *  counties     ['Miami-Dade', 'Harris'] — narrows metro pages (city/county words matched to metro names)
 *  limit        max non-blocked lenders to return (default 200)
 *  onLender     async (lender) => void, called once per returned lender, in priority order
 *  log          (msg) => void
 *  sources      default DEFAULT_SOURCES; add 'maps' for the Google Maps backup
 *  mapsCities   ['Miami, FL'] for the maps source; mapsQueries; mapsPerQuery
 *  sfraProfiles 'listed' (default) | 'all' | 'none'; pllProfiles (default true); maxProfiles
 *  resolveWebsites (default true): search the web for missing websites (free ddgs helper)
 *  includeBlocked (default false): also return blocked lenders (with lender.blocked set)
 *  thresholds   size-rule overrides (see blocklist.SIZE_DEFAULTS)
 *  shouldStop   () => boolean, checked between lenders
 *  resolveConcurrency (default 4): parallel website lookups
 *  fetcher, search: injectable for tests
 *  stats        object filled with counters
 */
export async function discoverLenders(opts = {}) {
  const {
    counties = [], limit = 200, onLender, log, sources = DEFAULT_SOURCES, resolveWebsites = true,
    includeBlocked = false, thresholds, shouldStop = () => false, search, stats = {},
  } = opts;
  const states = resolveStates(opts.states);
  const fetcher = opts.fetcher || createFetcher({ namespace: 'lender-src', minIntervalMs: opts.minIntervalMs ?? 1500, log });
  const raw = { sfranalytics: [], privatelenderlink: [], flipperforce: [], aapl: [], biggerpockets: [], maps: [] };
  const jobs = [];
  if (sources.includes('sfranalytics')) jobs.push(collect(discoverSfra({ states, counties, fetcher, log, profiles: opts.sfraProfiles || 'listed', maxProfiles: opts.maxProfiles || 2000 }), raw.sfranalytics, log, 'sfranalytics'));
  if (sources.includes('privatelenderlink')) jobs.push(collect(discoverPll({ states, counties, fetcher, log, profiles: opts.pllProfiles !== false, maxProfiles: opts.maxProfiles || 200 }), raw.privatelenderlink, log, 'privatelenderlink'));
  if (sources.includes('flipperforce')) jobs.push(collect(discoverFlipperforce({ states, fetcher, log }), raw.flipperforce, log, 'flipperforce'));
  if (sources.includes('aapl')) jobs.push(collect(discoverAapl({ states, fetcher, log }), raw.aapl, log, 'aapl'));
  if (sources.includes('biggerpockets')) jobs.push(collect(discoverBiggerpockets({ states, fetcher, log, maxPages: opts.bpMaxPages || 25 }), raw.biggerpockets, log, 'biggerpockets'));
  if (sources.includes('maps')) jobs.push(collect(discoverMaps({ cities: opts.mapsCities || [], queries: opts.mapsQueries, perQuery: opts.mapsPerQuery || 20, log, scrape: opts.mapsScrape }), raw.maps, log, 'maps'));
  await Promise.all(jobs);

  const entries = Object.values(raw).flat().filter((e) => e.company);
  stats.rawEntries = entries.length;
  stats.bySource = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.length]));
  const now = new Date().toISOString();
  const candidates = groupEntries(entries).map((g) => buildLender(g, now));
  stats.candidates = candidates.length;
  log?.(`discover: ${entries.length} entries → ${candidates.length} candidate lenders`);

  // Pre-blocked ones (big, bank/CU, non-lender names) go last; they still get a record when includeBlocked.
  const ranked = candidates.map((l) => ({ l, pre: preBlocked(l, thresholds), p: priority(l) }))
    .sort((a, b) => (a.pre - b.pre) || (b.p - a.p) || ((b.l.activity?.loans ?? 0) - (a.l.activity?.loans ?? 0)));

  const out = [];
  const byDomain = new Map();
  stats.blocked = {}; stats.websiteResolved = 0; stats.websiteMissing = 0; stats.duplicates = 0;
  // Website lookups run in small parallel windows (the free search helper allows ~4 at once).
  const conc = Math.max(1, opts.resolveConcurrency || 4);
  const lookups = new Map();
  const lookup = (i) => {
    const { l, pre } = ranked[i] || {};
    if (!l || l.website || !resolveWebsites || pre || lookups.has(i)) return;
    lookups.set(i, resolveWebsite({ company: l.company, state: l.hq.state || l.discovery.regionState, city: l.hq.city }, { search, log }).catch(() => null));
  };
  for (let i = 0; i < ranked.length; i++) {
    const { l } = ranked[i];
    if (shouldStop()) break;
    if (out.filter((x) => !x.blocked).length >= limit) break;
    for (let j = i; j < i + conc; j++) lookup(j);
    if (lookups.has(i)) {
      const r = await lookups.get(i);
      lookups.delete(i);
      if (r) {
        l.website = r.website; l.domain = r.domain; l.id = r.domain;
        l.discovery.websiteFrom = `search (${r.method} match)`;
        l.discoveredFrom.push({ source: 'website_search', url: r.url, detail: `website matched by ${r.method}: "${(r.title || '').slice(0, 80)}"` });
        stats.websiteResolved++;
      }
    }
    if (!l.website) { stats.websiteMissing++; l.notes.push('discover: website not found'); }
    if (l.domain && byDomain.has(l.domain)) {
      const keep = byDomain.get(l.domain);
      Object.assign(keep, mergeLenders(keep, l));
      keep.discovery = { ...l.discovery, ...keep.discovery, aliases: [...new Set([...(keep.discovery?.aliases || []), l.company, ...(l.discovery?.aliases || [])])] };
      stats.duplicates++;
      continue;
    }
    applyBlocklist(l, { thresholds });
    if (l.blocked) stats.blocked[l.blocked] = (stats.blocked[l.blocked] || 0) + 1;
    if (l.domain) byDomain.set(l.domain, l);
    if (l.blocked && !includeBlocked) continue;
    out.push(l);
    if (onLender) await onLender(l);
  }
  stats.returned = out.length;
  stats.fetch = { ...fetcher.stats };
  log?.(`discover: returned ${out.length} lenders (${stats.websiteResolved} websites found by search, ${stats.websiteMissing} without website, blocked ${JSON.stringify(stats.blocked)})`);
  return out;
}

export { createFetcher } from './fetch.js';
export { resolveWebsite } from './resolveWebsite.js';
